import { assertAcceptHostedFormUrl, assertAcceptHostedToken } from "../authorize-net/accept-hosted-guard.js";
import {
  AUTHORIZE_NET_FORM_TOKEN_SECONDS, AUTHORIZE_NET_SETTLE_MARGIN_SECONDS, authorizeNetEndpoints, AuthorizeNetError,
  buildAuthorizeNetInvoiceReference, createAuthorizeNetFetchTransport, createAuthorizeNetGateway, generateAuthorizeNetShortRef,
  responseBody, transactionOutcome, type AuthorizeNetTransaction,
} from "../authorize-net/checkout.js";
import { verifyAuthorizeNetWebhook, type AuthorizeNetWebhookEvent } from "../authorize-net/webhook.js";
import {
  createDirectCore, iso, isText, LEASE_MS, refundType, refuse, RETRY_MS,
  type AttemptResult, type CoreOptions, type Fact, type ReversalResult,
} from "./core.js";
import type { AnetKeys } from "./keys.js";
import { createAttempt, releaseLease, saveProgress } from "./ledger.js";
import { isRecord, type JsonRecord, type StripeFetch } from "./stripe.js";
import type { DirectAttemptRecord, DirectAttemptStatus, DirectMode, ReversalOperationRecord } from "./types.js";

/*
 * Authorize.net payments with the store's own keys: Accept Hosted, its
 * transaction reports, voids and refunds. It has no idempotency keys, so:
 *
 * - A payment is found again by its own `invoiceRef`, a refund by its `refundRef`.
 * - A form token charges nothing and a void can happen only once, so both may be
 *   asked for again. A refund is sent once and from then on only looked for.
 * - "Not found" counts only when every list was read to its end.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A held payment waits for the owner, so it is read again only this often. */
const HELD_MS = 15 * 60 * 1000;
/** A refund without an answer that is still not listed after this goes to payment review. */
const REFUND_SEARCH_MS = 15 * 60 * 1000;
/** Authorize.net refunds a payment for 180 days after it settled. */
const REFUND_DAYS = 180;
/** A payment normally settles within a day or two. Past this, a reversal still waiting needs a person. */
const GIVE_UP_MS = 7 * DAY_MS;
/** The longest range of settled batches Authorize.net lists. A held payment can settle weeks after it was made. */
const BATCH_RANGE_MS = 30 * DAY_MS;
/** Authorize.net's clock and ours can differ. */
const CLOCK_MS = 10 * 60 * 1000;
const PAGE = 1000;
/** Calls spent on settled batches, and payments read in full, per lookup. EmDash allows 30 calls in all. */
const MAX_BATCH_PAGES = 5;
const MAX_READS = 2;

const HELD = ["FDSPendingReview", "FDSAuthorizedPendingReview"];
const CAPTURED = ["capturedPendingSettlement", "settledSuccessfully"];
/** On its way from captured to settled: neither a void nor a refund can be made. */
const SETTLING = ["updatingSettlement", "pendingSettlement", "pendingFinalSettlement"];
/** Took no money and never will. Authorize.net reports a settled amount of 0 for these. */
const DEAD = ["voided", "declined", "failed", "errored", "error", "settlementError", "expired", "failedReview", "generalError", "communicationError"];
const REFUNDED = ["refundPendingSettlement", "refundSettledSuccessfully"];

const recordOf = (value: unknown): JsonRecord => (isRecord(value) ? value : {});
const isHeld = (tx: AuthorizeNetTransaction) => HELD.includes(tx.status ?? "") || (tx.responseCode === 4 && !DEAD.includes(tx.status ?? ""));
const isRefund = (tx: AuthorizeNetTransaction) => tx.transactionType === "refundTransaction" || REFUNDED.includes(tx.status ?? "");

const fact = (operationType: Fact["operationType"], providerOpId: string, amountMinor: number): Fact =>
  ({ operationType, providerOpId, amountMinor, currency: "USD" });
/** Money really on its way back, not only asked for. */
const isRefunded = (tx: AuthorizeNetTransaction) => isRefund(tx) && REFUNDED.includes(tx.status ?? "") && tx.responseCode === 1;
/** Transaction numbers only grow, so the shortest and lowest is the first. */
const byNumber = (a: string, b: string) => a.length - b.length || (a < b ? -1 : 1);
const refundedMinor = (tx: AuthorizeNetTransaction) => tx.settleAmountMinor || tx.authAmountMinor;

/** Authorize.net's own code for a refused call, or ours. Another kind of error is a defect and goes on. */
export function anetCode(error: unknown): string {
  if (!(error instanceof AuthorizeNetError)) throw error;
  const code = error.providerDiagnostic?.code;
  return code && /^[A-Z]?\d{1,6}$/.test(code) ? code : error.message;
}

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------

export function createAnetClient(fetch: StripeFetch, keys: Pick<AnetKeys, "mode" | "apiLoginId" | "transactionKey">) {
  const { api, hosted } = authorizeNetEndpoints(keys.mode);
  const safeFetch: StripeFetch = async (url, init) => {
    let response: Response;
    // The cause could quote the request, which holds the keys, so it is not kept.
    try { response = await fetch(url, init); } catch { throw new AuthorizeNetError("authorize_net_unreachable"); }
    if (response.status >= 300 && response.status < 400) throw new AuthorizeNetError("redirect_refused");
    return response;
  };
  const transport = createAuthorizeNetFetchTransport({ endpoint: api, fetch: safeFetch });
  const gateway = createAuthorizeNetGateway({ ...keys, merchantCurrency: "USD", transport });
  const merchantAuthentication = { name: keys.apiLoginId, transactionKey: keys.transactionKey };
  // Authorize.net checks the order of fields: sign-in first, then as its schema lists them.
  const call = async (name: string, fields: JsonRecord = {}) => {
    const body = responseBody(await transport.request({ [name]: { merchantAuthentication, ...fields } }));
    // An answer without its result would read as an empty list, and an empty list means "never paid".
    if (recordOf(body.messages).resultCode !== "Ok") throw new AuthorizeNetError("invalid_provider_response");
    return body;
  };
  async function list(name: string, field: string, params: JsonRecord): Promise<{ items: JsonRecord[]; total: number }> {
    const { [field]: items = [], totalNumInResultSet } = await call(name, params);
    if (!Array.isArray(items) || !items.every(isRecord)) throw new AuthorizeNetError("invalid_provider_response");
    return { items, total: Number(totalNumInResultSet) || 0 };
  }

  return {
    hosted,
    createHostedPayment: gateway.createHostedPayment,
    transaction: gateway.getTransaction,
    merchant: () => call("getMerchantDetailsRequest"),
    /** One page, newest first. Without a `batchId`, the payments that have not settled yet. */
    transactions: (params: JsonRecord, offset = 1, limit = PAGE) => {
      const page = { sorting: { orderBy: "submitTimeUTC", orderDescending: true }, paging: { limit, offset } };
      return list(params.batchId ? "getTransactionListRequest" : "getUnsettledTransactionListRequest", "transactions", { ...params, ...page });
    },
    batches: async (firstSettlementDate: string, lastSettlementDate: string) =>
      (await list("getSettledBatchListRequest", "batchList", { firstSettlementDate, lastSettlementDate })).items,
    /** Move money back. Answers only when Authorize.net clearly did or clearly refused; anything else is an error. */
    async reverse(transactionRequest: JsonRecord, refId?: string): Promise<{ transId: string } | { refused: string }> {
      const body = await transport.request({ createTransactionRequest: { merchantAuthentication, refId, transactionRequest } });
      const { responseCode, transId, errors } = recordOf(recordOf(body).transactionResponse);
      const code = String(responseCode);
      if (code === "1" && /^[1-9]\d*$/.test(String(transId))) return { transId: String(transId) };
      if (code !== "2" && code !== "3") throw new AuthorizeNetError("transaction_unclear");
      const refused = String(recordOf(Array.isArray(errors) ? errors[0] : null).errorCode);
      return { refused: /^\d{1,6}$/.test(refused) ? refused : "declined" };
    },
    webhooks: (method: "GET" | "POST" | "PUT" | "DELETE", id = "", body?: JsonRecord) => createAuthorizeNetFetchTransport({
      endpoint: `${new URL(api).origin}/rest/v1/webhooks${id && `/${encodeURIComponent(id)}`}`, method, fetch: safeFetch,
      headers: { authorization: `Basic ${btoa(`${keys.apiLoginId}:${keys.transactionKey}`)}` },
    }).request(body),
  };
}
export type AnetClient = ReturnType<typeof createAnetClient>;

export const ANET_WEBHOOK_PATH = "/webhooks/payments/authorize-net";
export const ANET_WEBHOOK_EVENTS = [
  "authcapture.created", "capture.created", "priorAuthCapture.created", "void.created", "refund.created",
  "fraud.held", "fraud.approved", "fraud.declined",
].map(name => `net.authorize.payment.${name}`);

/**
 * Keep the webhook Authorize.net has for this address, turn it back on, or make
 * one. Null when none delivers and that could not be repaired. It throws when
 * the list can't be read, which says nothing about a saved webhook.
 */
export async function ensureAnetWebhook(anet: AnetClient, url: string): Promise<AnetKeys["webhook"]> {
  const items = await anet.webhooks("GET");
  if (!Array.isArray(items)) throw new AuthorizeNetError("invalid_provider_response");
  // Only ever by address: a copy of this store's database must not take over the original store's webhook.
  const mine = items.filter(isRecord).filter(item => item.url === url);
  const eventsOf = (item: JsonRecord) => (Array.isArray(item.eventTypes) ? item.eventTypes : []);
  const delivering = (value: unknown) => {
    const item = recordOf(value), events = eventsOf(item);
    return item.status === "active" && item.url === url && isText(item.webhookId) && ANET_WEBHOOK_EVENTS.every(event => events.includes(event))
      ? { webhookId: item.webhookId, url } : null;
  };
  for (const item of mine) if (delivering(item)) return delivering(item);
  const old = mine.find(item => isText(item.webhookId));
  const wanted = { url, eventTypes: [...new Set([...(old ? eventsOf(old) : []), ...ANET_WEBHOOK_EVENTS])], status: "active" };
  try {
    return delivering(old ? await anet.webhooks("PUT", String(old.webhookId), wanted)
      : await anet.webhooks("POST", "", { name: "DinkusKit Payments", ...wanted }));
  } catch (error) {
    anetCode(error);
    return null;
  }
}

/** Check `X-ANET-Signature` over the exact bytes received, before anything in them is read. */
export const verifyAnetEvent = (payload: Uint8Array, headers: Record<string, string | undefined>, signatureKey: string): Promise<AuthorizeNetWebhookEvent> =>
  verifyAuthorizeNetWebhook(payload, headers["x-anet-signature"] ?? "", signatureKey, headers["x-anet-notification-id"] || undefined, new Set());

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export interface AnetStartResult extends AttemptResult {
  provider: "authorize_net";
  mode: DirectMode;
  /** The store's pay page posts this to `hostedUrl` as `token`. Null when there is nothing to pay. */
  formToken: string | null;
  hostedUrl: string | null;
}

/** `next` is the settlement time to go on from, when batches are left that another call can read. `cut`: a list changed while it was read. */
type Found = { matches: JsonRecord[]; complete: boolean; next?: number; cut?: boolean };
const INCOMPLETE = "lookup_incomplete";

export function createAnetService(options: CoreOptions & { anet: AnetClient; keys: AnetKeys }) {
  const { anet, keys } = options;
  // Commerce refuses a session that changes, and the form token does. The payment's own reference does not.
  const core = createDirectCore(options, { ...keys, accountId: keys.merchantId }, row => row.sessionId
    ? { sessionId: row.invoiceRef, redirectUrl: null, createdAt: Math.floor(Date.parse(row.createdAt) / 1000), expiresAt: row.requestExpiresAt }
    : null);
  const { attempts, operations, now, claim, holding, assertBinding, record, result, finish, withoutProofs } = core;
  const ended = (row: DirectAttemptRecord) => now() >= row.requestExpiresAt * 1000;

  /**
   * Find what carries this reference in the held list, the unsettled list and the
   * batches settled since. A payment moves in that order, so reading in it misses
   * none that moves meanwhile. Every list is read, because one checkout can be paid
   * more than once; only what there can be one of may stop at the first `wanted`.
   * A settled batch never changes, so those before `from` need no second look.
   */
  async function lookup(reference: string, sentAt: string, wanted: (item: JsonRecord) => boolean = () => false, from?: number): Promise<Found> {
    const since = Date.parse(sentAt) - CLOCK_MS;
    const matches: JsonRecord[] = [];
    let complete = true, cut = false;
    const read = async (params: JsonRecord, pages: number): Promise<number> => {
      let promised = 0;
      for (let page = 1; page <= pages; page += 1) {
        const { items, total } = await anet.transactions(params, page);
        promised = Math.max(promised, total);
        matches.push(...items.filter(item => item.invoiceNumber === reference));
        // It ended before all it promised, or promises less than before: cut short, or payments that settled between two
        // pages moved one past the page just read. With nothing but dead tries that would read as "never paid", so it is
        // all read again later. A payment that was found is still told.
        if ((items.length < PAGE ? (page - 1) * PAGE + items.length : total) < promised) {
          if (matches.every(item => DEAD.includes(String(item.transactionStatus)))) throw new AuthorizeNetError("list_incomplete");
          cut = true;
          break;
        }
        if (items.length < PAGE || Date.parse(String(items.at(-1)?.submitTimeUTC)) < since) return page;
      }
      complete = false;
      return Infinity;
    };
    await read({ status: "pendingApproval" }, 1);
    await read({}, 2);
    const start = from ?? since;
    let next = 0;
    if (!matches.some(wanted)) {
      const seconds = (time: number) => `${iso(time).slice(0, 19)}Z`;
      // From a second before: a batch can settle in this very second, and an empty range is refused.
      const until = Math.min(now(), start + BATCH_RANGE_MS);
      if (until < now()) {
        complete = false;
        next = until;
      }
      const batches = await anet.batches(seconds(start - 1000), seconds(until));
      const settled = (batch: JsonRecord) => String(batch.settlementTimeUTC);
      let left = MAX_BATCH_PAGES;
      for (const batch of batches.sort((a, b) => (settled(a) < settled(b) ? -1 : 1))) {
        if (matches.some(wanted)) break;
        if (Date.parse(settled(batch)) < start) continue;
        left -= await read({ batchId: batch.batchId }, left);
        if (left < 0) {
          next = Date.parse(settled(batch));
          break;
        }
      }
    }
    // A batch too long for a whole call would get no further next time either.
    return { matches, complete, cut, ...(next > start ? { next } : {}) };
  }

  /** What one payment proves. `amountMinor` is what was really taken. */
  function reading(tx: AuthorizeNetTransaction, row: DirectAttemptRecord) {
    const status = tx.status ?? "";
    const amountMinor = tx.settleAmountMinor ?? tx.authAmountMinor ?? 0;
    const as = (state: "voided" | "dead" | "held" | "paid" | "unclear") => ({ tx, state, amountMinor });
    if (DEAD.includes(status)) return as(status === "voided" ? "voided" : "dead");
    if (isHeld(tx)) return as("held");
    let outcome: string;
    try {
      outcome = transactionOutcome(tx, { minor: String(row.amountMinor), currency: "USD" });
    } catch { outcome = "partial"; }
    // Another amount than was asked for is still money taken, if the two amounts Authorize.net gives fit each other.
    const paid = outcome === "paid" || (outcome === "partial" && tx.responseCode === 1 && CAPTURED.includes(status) &&
      amountMinor > 0 && amountMinor <= (tx.authAmountMinor ?? 0));
    return as(paid ? "paid" : "unclear");
  }

  /**
   * Read an attempt's payments from Authorize.net and record them. `hints` are
   * transactions a signed notice led to, already read in full.
   */
  async function sync(row: DirectAttemptRecord, held: boolean, hints: AuthorizeNetTransaction[] = [], found?: Found): Promise<AttemptResult> {
    const seen = new Map(hints.map(tx => [tx.id, tx]));
    const known = await core.savedRows(row);
    const captured = (id: string) => core.captureOf(known, id);
    // From the first proof on, the attempt is about this one payment. A held one can still come to nothing.
    let settledId = row.status === "held" ? null : row.paymentId;
    const readings = () => [...seen.values()].filter(tx => !isRefund(tx) && tx.invoiceNumber === row.invoiceRef).map(tx => reading(tx, row));
    let unread = false, partial = false;
    try {
      if (row.paymentId && !seen.has(row.paymentId)) seen.set(row.paymentId, await anet.transaction(row.paymentId));
      // A paid checkout can be paid again in another tab, so without a notice to go by it is looked up as well,
      // and even with one while an earlier look is unfinished.
      if (settledId ? hints.length === 0 || row.dueAt : !readings().some(({ state }) => state === "paid")) {
        found ??= await lookup(row.invoiceRef, row.createdAt, undefined, row.scannedTo).catch((error: unknown) => {
          anetCode(error);
          if (!settledId) throw error;
          // What is known about a paid checkout, or just came in a notice, is told all the same.
          unread = true;
          return undefined;
        });
      }
      partial = found?.complete === false;
      unread ||= found?.cut === true;
      const matches = new Map((found?.matches ?? []).map(item => [String(item.transId), String(item.transactionStatus)]));
      // A payment recorded by a call that then died is this attempt's, even if it was voided since.
      settledId ??= [...seen.keys(), ...matches.keys()].filter(captured).sort(byNumber)[0] ?? null;
      const recorded = new Set([...known.values()].map(item => `${item.operationType === "void" ? "void" : ""}${item.providerOpId}`));
      const rank = (id: string, status: string) => (id === settledId ? 0 : CAPTURED.includes(status) ? 1 : REFUNDED.includes(status) || status === "voided" ? 2 : 3);
      // What the ledger does not say yet: a payment, a refund made by hand, or a void of a payment it has.
      const wanted = [...matches].filter(([id, status]) => !seen.has(id) && (id === settledId ||
        (DEAD.includes(status) ? status === "voided" && captured(id) && !recorded.has(`void${id}`) : !recorded.has(id))))
        .sort(([a, one], [b, two]) => rank(a, one) - rank(b, two) || byNumber(a, b)).map(([id]) => id);
      for (const id of wanted.slice(0, MAX_READS)) seen.set(id, await anet.transaction(id));
      const rest = wanted.slice(MAX_READS);
      // A hold, or a status that says nothing yet, can only be waited for, so it is no reason to ask again at once.
      unread ||= rest.some(id => rank(id, matches.get(id)!) < 3);
      if (rest.length > 0 && found) found.complete = false;
    } catch (error) {
      const reason = anetCode(error);
      // Why it is in review is still needed.
      if (held) await finish(row, now() + RETRY_MS, row.status === "review" ? {} : { reason });
      return result(row, { outcome: "unknown", reason, more: true });
    }

    const all = readings().sort((a, b) => byNumber(a.tx.id, b.tx.id));
    const paid = all.filter(({ state }) => state === "paid");
    const main = settledId ? all.find(({ tx }) => tx.id === settledId) : paid[0];
    if (!settledId && !main) return unpaid(row, held, all, found);

    const paymentId = settledId ?? main!.tx.id;
    const facts: Fact[] = [...paid].sort((a, b) => Number(b === main) - Number(a === main))
      .map(({ tx, amountMinor }) => fact("capture", tx.id, amountMinor));
    /** What a payment took: as recorded, or as just read. A voided one no longer says. */
    const taken = (id: string) => captured(id)?.amountMinor ?? paid.find(({ tx }) => tx.id === id)?.amountMinor;
    for (const { tx, state } of all) {
      const amountMinor = taken(tx.id);
      if (state === "voided" && amountMinor) facts.push(fact("void", tx.id, amountMinor));
    }
    for (const tx of seen.values()) {
      const amountMinor = refundedMinor(tx), capturedMinor = taken(tx.refTransId ?? "");
      if (isRefunded(tx) && amountMinor && capturedMinor) facts.push(fact(refundType(amountMinor, capturedMinor), tx.id, amountMinor));
    }
    const { events, more: unsaved, conflict } = await record(row, facts, known, true);
    // Batches are done with only once everything found in them is saved.
    const next = !unsaved && !unread && found?.next;
    const more = unsaved || unread || Boolean(next);
    const problem = conflict ? "ledger_conflict"
      : !main ? "payment_mismatch"
      : main.state === "dead" || main.tx.status === "chargeback" || main.tx.status === "returnedItem" ? `payment_${main.tx.status}`
      : (taken(paymentId) ?? row.amountMinor) !== row.amountMinor ? "amount_mismatch"
      // An unclear status is a payment on its way to settling, or in a dispute that already ended.
      : row.status === "review" && row.reason !== INCOMPLETE && main.state === "unclear" ? row.reason
      // Asking again at once gets no further, and what was not read could hold another payment.
      : partial && !more ? INCOMPLETE : null;
    const status = problem ? "review" : "paid";
    const captures = events.filter(({ evidence }) => evidence.operationType === "capture").length;
    const reason = problem ?? (captures > 1 ? "paid_twice" : null);
    // Within a day, what is unsettled now is in a batch. Another payment that is held or settling could still go through.
    const later = found?.complete === false || all.some(({ tx, state }) => tx.id !== paymentId && (state === "held" || state === "unclear"));
    const saved = held && await finish(row, more ? now() + RETRY_MS : later ? now() + DAY_MS : null,
      { status, paymentId, reason, ...(next ? { scannedTo: next } : {}) });
    return result({ ...row, status, paymentId, reason }, { events, more: more || !saved });
  }

  /** No captured payment: still open, held for the owner, or over. */
  async function unpaid(row: DirectAttemptRecord, held: boolean, all: Array<ReturnType<typeof reading>>, found?: Found): Promise<AttemptResult> {
    const waiting = all.find(({ state }) => state === "held") ?? all.find(({ state }) => state === "unclear");
    const tried = all.length > 0 || Boolean(found?.matches.length);
    // The last card form can outlive the checkout, and a payment made at its last moment takes time to be listed.
    const settlesAt = (Math.max(row.requestExpiresAt, row.sessionExpiresAt ?? 0) + AUTHORIZE_NET_SETTLE_MARGIN_SECONDS) * 1000;
    const late = !waiting && now() >= settlesAt;
    const over = !waiting && (row.status === "expired" || row.status === "not_created" || (late && found?.complete === true));
    const status: DirectAttemptStatus = waiting ? "held" : over ? (row.sessionId ? "expired" : "not_created")
      // Too much has settled since to read it all, so a person has to look.
      : late ? "review" : "open";
    const paymentId = waiting?.tx.id ?? null;
    const reason = waiting ? (waiting.state === "held" ? "held_for_review" : "payment_unclear")
      : !over && found?.complete === false ? INCOMPLETE : tried ? "declined" : null;
    const saved = held && await finish(row, over || late ? null : now() + (waiting ? HELD_MS : RETRY_MS), { status, paymentId, reason });
    return result({ ...row, status, paymentId, reason }, {
      // Everything there is to know was read, so nobody has to send this again. A held payment waits for the owner.
      more: !saved, ...(status === "open" && ended(row) ? { outcome: "unknown" as const } : {}),
    });
  }

  async function check(row: DirectAttemptRecord, hints: AuthorizeNetTransaction[] = []): Promise<AttemptResult> {
    assertBinding(row);
    const held = await claim(attempts, row.id);
    return holding(attempts, held, async () => {
      const current = held ?? row;
      // No form token was ever handed out, so nobody can have paid.
      if (!current.sessionId && hints.length === 0) {
        const over = current.status === "creating" && ended(current);
        const progress = over ? { status: "not_created", reason: "never_created" } as const : {};
        if (held) await finish(held, over || current.status !== "creating" ? null : current.requestExpiresAt * 1000, progress);
        return result({ ...current, ...progress });
      }
      return sync(current, held !== null, hints);
    });
  }

  const verify = async (attemptId: unknown): Promise<AttemptResult> => check(await core.readAttempt(attemptId));

  const usable = (row: DirectAttemptRecord) =>
    keys.ready && row.status === "open" && row.sessionId !== null && row.sessionExpiresAt !== null && now() < row.sessionExpiresAt * 1000 && !ended(row);
  /** What the store's pay page needs. Only an open checkout with a token that still works has it. */
  const page = (row: DirectAttemptRecord | null, answer: AttemptResult): AnetStartResult => ({
    ...withoutProofs(answer), provider: "authorize_net", mode: keys.mode,
    ...(row && usable(row) ? { formToken: row.sessionId, hostedUrl: row.sessionUrl } : { formToken: null, hostedUrl: null }),
  });

  async function start(input: unknown): Promise<AnetStartResult> {
    const { payment, successUrl: returnUrl, cancelUrl, startedAt, facts } = await core.readStart(input);
    const { id, storeId } = facts;
    // Authorize.net's page sends the shopper back, and this plugin sends it only HTTPS addresses.
    if (![returnUrl, cancelUrl].every(url => url.startsWith("https:") && !url.includes("#"))) refuse("BAD_RETURN_URL");
    if (!keys.ready && !await attempts.get(id)) refuse("ACCOUNT_NOT_READY");

    const shortRef = generateAuthorizeNetShortRef();
    const saved = await createAttempt(attempts, {
      ...facts,
      invoiceRef: await buildAuthorizeNetInvoiceReference(storeId, shortRef).catch(() => refuse("BAD_REQUEST")),
      // Everything the form needs except the keys, which are added when it is sent.
      request: JSON.stringify({
        attemptId: id, siteId: storeId, shortRef, total: payment.total, tax: payment.pricing?.tax?.minor, returnUrl, cancelUrl, cardOnly: true,
      }),
    }, startedAt);
    const row = saved.created ? saved.record : saved.existing;
    if (!saved.created) {
      assertBinding(row);
      if (saved.conflict) refuse("REQUEST_CHANGED");
    }
    if (row.status !== "creating" && row.status !== "open") return page(row, result(row));
    if (ended(row)) return page(null, await check(row));
    if (usable(row) || !keys.ready) return page(row, result(row));

    const held = await claim(attempts, id);
    if (!held) return reread(id);
    return holding(attempts, held, async () => {
      if ((held.status !== "creating" && held.status !== "open") || usable(held) || ended(held)) {
        await releaseLease(attempts, held, now());
        return current(held);
      }
      // A shopper may have used the form that ran out, so there is no second one until every list says nobody did.
      if (held.sessionId) {
        let found: Found | undefined;
        try { found = await lookup(held.invoiceRef, held.createdAt); } catch (error) { return tryLater(held, error); }
        if (found.matches.length > 0 || !found.complete) return page(null, await sync(held, true, [], found));
      }
      let sessionId: string, sessionUrl: string;
      try {
        const { token } = await anet.createHostedPayment(JSON.parse(held.request) as Parameters<AnetClient["createHostedPayment"]>[0]);
        sessionId = assertAcceptHostedToken(token);
        sessionUrl = assertAcceptHostedFormUrl(anet.hosted, keys.mode);
      } catch (error) { return tryLater(held, error); }
      // Counted from when the answer came, so a form that could still work is never taken for one that ran out.
      const sessionCreatedAt = Math.floor(now() / 1000);
      const progress = {
        status: "open", sentAt: held.sentAt ?? iso(now()), sessionId, sessionUrl, sessionCreatedAt,
        sessionExpiresAt: sessionCreatedAt + AUTHORIZE_NET_FORM_TOKEN_SECONDS, reason: null,
      } as const;
      // Saved before anyone gets it. A token that was not saved is never shown, and charges nothing.
      if (!await finish(held, now() + RETRY_MS, progress)) return reread(id);
      const open = { ...held, ...progress };
      return page(open, result(open));
    });
  }
  /** Open without a form that works means another call is getting one right now. */
  const current = (row: DirectAttemptRecord) =>
    page(row, result(row, row.status === "open" && !usable(row) ? { outcome: "unknown", reason: "busy", more: true } : {}));
  const reread = async (id: string): Promise<AnetStartResult> => current(await core.readAttempt(id));
  async function tryLater(held: DirectAttemptRecord, error: unknown): Promise<AnetStartResult> {
    const reason = error instanceof AuthorizeNetError ? anetCode(error) : "invalid_provider_response";
    await finish(held, now() + RETRY_MS, { reason });
    return page(null, result(held, { outcome: "unknown", reason, more: true }));
  }

  /** A signed notice says which transaction to read. Everything recorded comes from that read. */
  async function webhook(event: AuthorizeNetWebhookEvent) {
    const type = String(recordOf(event.payload).eventType);
    const answer = { eventId: event.id, type };
    const ignored = { ...answer, handled: false, result: null };
    const id = event.transactionId;
    if (!id || !type.startsWith("net.authorize.payment.")) return ignored;
    const find = async (where: { paymentId: string } | { invoiceRef: string }) => (await attempts.query({ where, limit: 1 })).items[0]?.data;
    /** Null for a transaction this account does not have, such as the one in Authorize.net's own test notice. */
    const readOrNull = (transactionId: string) => anet.transaction(transactionId).catch((error: unknown) => {
      if (anetCode(error) === "E00040") return null;
      throw error;
    });
    const hints: AuthorizeNetTransaction[] = [];
    const tx = await readOrNull(id);
    let reference = tx?.invoiceNumber ?? event.invoiceReference;
    if (tx) hints.push(tx);
    let row: DirectAttemptRecord | undefined;
    if (tx && isRefund(tx)) {
      // A refund made in the Merchant Interface names the payment, not the checkout.
      if (!tx.refTransId) return ignored;
      row = await find({ paymentId: tx.refTransId });
      if (!row) {
        const original = await anet.transaction(tx.refTransId);
        hints.push(original);
        reference = original.invoiceNumber ?? undefined;
      }
    }
    if (!row && reference) row = await find({ invoiceRef: reference });
    // Its own reports can lag behind its notices. An error makes it send this one again.
    if (!tx && (row || type.endsWith("refund.created"))) throw new AuthorizeNetError("transaction_not_found");
    // One Authorize.net account can serve other stores and other software: their payments are not an error.
    if (!row) return ignored;
    const checked = await check(row, hints);
    // The lists may never name this refund, so only its notice can bring it back.
    if (tx && isRefunded(tx) && !checked.events.some(({ evidence }) => evidence.providerOpId === tx.id)) checked.more = true;
    return { ...answer, handled: true, result: checked };
  }

  // -------------------------------------------------------------------------
  // Voids and refunds
  // -------------------------------------------------------------------------

  const reverse = (input: unknown): Promise<ReversalResult> => core.reverse(
    input, ["paid", "held"],
    attempt => buildAuthorizeNetInvoiceReference(attempt.storeId, generateAuthorizeNetShortRef()),
    async (held, attempt) => {
      try {
        return await (held.status === "sending" ? findRefund(held, attempt) : reverseOnce(held, attempt));
      } catch (error) {
        // After `sending` was saved this leaves it so, and the next call looks for the refund instead of repeating it.
        const reason = anetCode(error);
        return held.status === "sending" && now() - Date.parse(held.sentAt ?? held.createdAt) > GIVE_UP_MS ? review(held, attempt, reason)
          : core.settleReversal(held, attempt.id, now() + RETRY_MS, { reason });
      }
    },
  );
  const review = (held: ReversalOperationRecord, attempt: DirectAttemptRecord, reason: string) =>
    core.settleReversal(held, attempt.id, null, { status: "review", reason });

  /** Nothing was sent, or Authorize.net refused it outright: read the payment's status again in an hour. */
  const wait = (held: ReversalOperationRecord, attempt: DirectAttemptRecord, reason: string) =>
    now() - Date.parse(held.createdAt) > GIVE_UP_MS ? review(held, attempt, reason)
      : core.settleReversal(held, attempt.id, now() + HOUR_MS, { status: "waiting_settlement", sentAt: null, reason });

  async function reverseOnce(held: ReversalOperationRecord, attempt: DirectAttemptRecord): Promise<ReversalResult> {
    if (held.status === "waiting_settlement" && held.dueAt !== null && held.dueAt > iso(now())) {
      await releaseLease(operations, held, now());
      return core.reversalResult(held, attempt.id);
    }
    // Read before anything is marked as sent: a crash up to there is harmless.
    const tx = await anet.transaction(held.paymentId);
    const status = tx.status ?? "";
    if (isRefund(tx) || tx.invoiceNumber !== attempt.invoiceRef || tx.authAmountMinor !== attempt.amountMinor) return review(held, attempt, "payment_mismatch");
    const whole = held.amountMinor === attempt.amountMinor;
    const { state, amountMinor } = reading(tx, attempt);
    if (state === "paid") {
      if (amountMinor !== attempt.amountMinor) return review(held, attempt, "amount_mismatch");
      // Approved since it was last read as held: Commerce has to hear of the payment before it hears it was given back.
      const known = await core.savedRows(attempt);
      if (!core.captureOf(known, tx.id)) await record(attempt, [fact("capture", tx.id, amountMinor)], known);
    }
    if (status === "voided" && whole) return core.completeReversal(held, attempt.id, held.paymentId);

    if (status === "capturedPendingSettlement" || status === "authorizedPendingCapture" || isHeld(tx)) {
      if (!whole) return wait(held, attempt, "not_settled");
      // Safe to lose: a void can happen only once, and the next call reads `voided` above.
      const answer = await anet.reverse({ transactionType: "voidTransaction", refTransId: held.paymentId });
      return "transId" in answer ? core.completeReversal(held, attempt.id, held.paymentId) : wait(held, attempt, `void_${answer.refused}`);
    }
    if (SETTLING.includes(status)) return wait(held, attempt, "not_settled");
    if (status !== "settledSuccessfully" || tx.responseCode !== 1) return review(held, attempt, `payment_${/^\w{1,40}$/.test(status) ? status : "unknown"}`);
    // Written so that a missing date is too late as well.
    if (!(now() - Date.parse(tx.settledAt ?? "") <= REFUND_DAYS * DAY_MS)) return review(held, attempt, "refund_too_late");
    if (!tx.cardLast4) return review(held, attempt, "card_unknown");

    // From here on, a crash means Authorize.net may have the refund. It is never sent a second time.
    const sending = { status: "sending", sentAt: iso(now()), reason: null } as const;
    if (!await saveProgress(operations, held, sending, { now: now(), leaseMs: LEASE_MS })) {
      return core.reversalResult(held, attempt.id, { reason: "busy" });
    }
    const answer = await anet.reverse({
      transactionType: "refundTransaction", amount: (held.amountMinor / 100).toFixed(2),
      payment: { creditCard: { cardNumber: tx.cardLast4, expirationDate: "XXXX" } },
      refTransId: held.paymentId, order: { invoiceNumber: held.refundRef },
    }, held.refundRef);
    if ("transId" in answer) return core.completeReversal(held, attempt.id, answer.transId);
    // 54: "does not meet the criteria for issuing a credit", mostly because it has not settled yet.
    return answer.refused === "54" ? wait(held, attempt, "refund_54") : review(held, attempt, `refund_${answer.refused}`);
  }

  /** A refund was sent and its answer lost. Look for it, and never send it again. */
  async function findRefund(held: ReversalOperationRecord, attempt: DirectAttemptRecord): Promise<ReversalResult> {
    const sentAt = held.sentAt ?? held.createdAt;
    const refunded = (item: JsonRecord) => REFUNDED.includes(String(item.transactionStatus));
    const { matches } = await lookup(held.refundRef, sentAt, refunded);
    const match = matches.find(refunded) ?? matches[0];
    if (match) {
      const tx = await anet.transaction(String(match.transId));
      const ours = isRefunded(tx) && tx.refTransId === held.paymentId &&
        tx.invoiceNumber === held.refundRef && refundedMinor(tx) === held.amountMinor;
      return ours ? core.completeReversal(held, attempt.id, tx.id) : review(held, attempt, "refund_mismatch");
    }
    return now() - Date.parse(sentAt) < REFUND_SEARCH_MS
      ? core.settleReversal(held, attempt.id, now() + RETRY_MS, { reason: "refund_unconfirmed" })
      : review(held, attempt, "refund_unconfirmed");
  }

  return { start, verify, webhook, reverse };
}
