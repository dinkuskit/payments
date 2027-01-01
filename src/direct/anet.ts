import { assertAcceptHostedFormUrl, assertAcceptHostedToken } from "../authorize-net/accept-hosted-guard.js";
import {
  AUTHORIZE_NET_FORM_TOKEN_SECONDS, AUTHORIZE_NET_SETTLE_MARGIN_SECONDS, authorizeNetEndpoints, AuthorizeNetError,
  buildAuthorizeNetInvoiceReference, createAuthorizeNetFetchTransport, createAuthorizeNetGateway, generateAuthorizeNetShortRef,
  responseBody, transactionOutcome, type AuthorizeNetTransaction,
} from "../authorize-net/checkout.js";
import { verifyAuthorizeNetWebhook, type AuthorizeNetWebhookEvent } from "../authorize-net/webhook.js";
import { perCall, rethrowBudget } from "./budget.js";
import {
  backoff, createDirectCore, iso, isPlainRecord, isSafeText, isText, LEDGER_KINDS, MAX_ATTEMPT_ID, refundType, refuse, requireInput, RETRY_MS,
  type AttemptResult, type CoreOptions, type Fact, type ReversalResult,
} from "./core.js";
import { parseClientKey, type AnetKeys } from "./keys.js";
import { createAttempt, releaseLease, saveProgress } from "./ledger.js";
import type { StripeFetch } from "./stripe.js";
import type { DirectAttemptRecord, DirectAttemptStatus, DirectMode, InFlightSubmission, ReversalOperationRecord, SettlementLedgerRecord } from "./types.js";
import { isRecord, isString, recordOf, type JsonRecord } from "./validation.js";

/*
 * Authorize.net payments with the store's own keys: Accept Hosted, its
 * transaction reports, voids and refunds. It has no idempotency keys, so:
 *
 * - A payment is found again by its own `invoiceRef`, a refund by its `refundRef`.
 * - A form token charges nothing and a void can happen only once, so both may be
 *   asked for again. A refund or an AcceptUI.js charge is sent once and from then
 *   on only looked for.
 * - "Not found" counts only when every list was read to its end (and, for an
 *   uncertain charge submission, only past its safe settlement boundary).
 */

const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
/** A held payment waits for the owner, so it is read again only this often. */
const HELD_MS = 15 * 60 * 1000;
/** The schedule ends unpaid checkouts from the lists. One it could not is looked up by itself, this long after its end. */
export const OVERDUE_MS = 6 * HOUR_MS;
/** A refund without an answer that is still not listed after this goes to payment review. */
const REFUND_SEARCH_MS = 15 * 60 * 1000;
/** Authorize.net refunds a payment for 180 days after it settled. */
const REFUND_DAYS = 180;
/** A payment normally settles within a day or two. Past this, a reversal still waiting needs a person. */
const GIVE_UP_MS = 7 * DAY_MS;
/** The longest range of settled batches Authorize.net lists. A held payment can settle weeks after it was made. */
export const BATCH_RANGE_MS = 30 * DAY_MS;
/** Authorize.net's clock and ours can differ. */
export const CLOCK_MS = 10 * 60 * 1000;
export const PAGE = 1000;
/** Calls spent on settled batches, and payments read in full, per lookup. EmDash allows 30 calls in all. */
const MAX_BATCH_PAGES = 5;
const MAX_READS = 2;

const HELD = ["FDSPendingReview", "FDSAuthorizedPendingReview"];
export const ACCEPT_UI_DESCRIPTORS = new Set(["COMMON.ACCEPT.INAPP.PAYMENT", "COMMON.APPLE.INAPP.PAYMENT"]);
export const acceptUiScriptUrl = (mode: DirectMode): string =>
  mode === "live" ? "https://js.authorize.net/v3/AcceptUI.js" : "https://jstest.authorize.net/v3/AcceptUI.js";
export function extractPublicClientKey(merchant: JsonRecord): string | null {
  return parseClientKey(merchant.publicClientKey) ?? null;
}
export const CAPTURED = ["capturedPendingSettlement", "settledSuccessfully"];
/** On its way from captured to settled: neither a void nor a refund can be made. */
const SETTLING = ["updatingSettlement", "pendingSettlement", "pendingFinalSettlement"];
/** Took no money and never will. Authorize.net reports a settled amount of 0 for these. */
export const DEAD = ["voided", "declined", "failed", "errored", "error", "settlementError", "expired", "failedReview", "generalError", "communicationError"];
/** What a payment or refund that was approved turns into when its money never moves after all, without anyone having voided it. */
export const RETURNED = "returnedItem";
export const UNSETTLED = [...DEAD.filter(status => status !== "voided"), RETURNED];
export const REFUNDED = ["refundPendingSettlement", "refundSettledSuccessfully"];

/**
 * In Authorize.net's schema, but not in its guides, so how reliably a card dispute shows up here is unproven.
 * The money is gone at the first and back at the second.
 */
export const DISPUTED = ["chargeback", "chargebackReversal"];

const hasStatus = (list: readonly string[], tx: AuthorizeNetTransaction) => list.includes(tx.status ?? "");
const isHeld = (tx: AuthorizeNetTransaction) => hasStatus(HELD, tx) || (tx.responseCode === 4 && !hasStatus(DEAD, tx));
const isDead = (tx: AuthorizeNetTransaction) => hasStatus(DEAD, tx);
const isRefund = (tx: AuthorizeNetTransaction) => tx.transactionType === "refundTransaction" || hasStatus(REFUNDED, tx);
const isDisp = (tx: AuthorizeNetTransaction) => hasStatus(DISPUTED, tx);
const openTx = ({ state }: { state: string }) => state === "held" || state === "unclear";

const fact = (operationType: Fact["operationType"], providerOpId: string, amountMinor: number): Fact =>
  ({ operationType, providerOpId, amountMinor, currency: "USD" });
/** Money really on its way back, not only asked for. */
const isRefunded = (tx: AuthorizeNetTransaction) => isRefund(tx) && hasStatus(REFUNDED, tx) && tx.responseCode === 1;
const listedRefund = (item: JsonRecord) => REFUNDED.includes(String(item.transactionStatus));
/** Transaction numbers only grow, so the shortest and lowest is the first. */
const byNumber = (a: string, b: string) => a.length - b.length || (a < b ? -1 : 1);
/** When the last card form of a checkout can no longer be used, and a payment made in it at the last moment is listed. */
export const settlesAt = (row: DirectAttemptRecord) =>
  (Math.max(row.requestExpiresAt, row.sessionExpiresAt ?? 0) + AUTHORIZE_NET_SETTLE_MARGIN_SECONDS) * 1000;
/** When an open checkout is looked up by itself. */
const overdueAt = (row: DirectAttemptRecord) => settlesAt(row) + OVERDUE_MS;
const refundedMinor = (tx: AuthorizeNetTransaction) => tx.settleAmountMinor || tx.authAmountMinor;
const toDollars = (minor: number) => (minor / 100).toFixed(2);

// Declines accept only numeric codes. Other diagnostics may have one uppercase prefix.
const DIAGNOSTIC_CODE = /^[A-Z]?\d{1,6}$/;
const declineCode = (code: string) => /^\d{1,6}$/.test(code) ? code : "declined";

/** Authorize.net's own code for a refused call, or ours. Another kind of error is a defect and goes on. */
export function anetCode(error: unknown): string {
  if (!(error instanceof AuthorizeNetError)) throw error;
  const code = error.providerDiagnostic?.code;
  return code && DIAGNOSTIC_CODE.test(code) ? code : error.message;
}

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------

export function createAnetClient(fetch: StripeFetch, keys: Pick<AnetKeys, "mode" | "apiLoginId" | "transactionKey">) {
  const { api, hosted } = authorizeNetEndpoints(keys.mode);
  const safeFetch: StripeFetch = async (url, init) => {
    let response: Response;
    // The cause could quote the request, which holds the keys, so it is not kept.
    try { response = await fetch(url, init); } catch (error) { rethrowBudget(error); throw new AuthorizeNetError("authorize_net_unreachable"); }
    if (response.status >= 300 && response.status < 400) throw new AuthorizeNetError("redirect_refused");
    return response;
  };
  const transport = createAuthorizeNetFetchTransport({ endpoint: api, fetch: safeFetch });
  const gateway = createAuthorizeNetGateway({ ...keys, merchantCurrency: "USD", transport });
  const merchantAuthentication = { name: keys.apiLoginId, transactionKey: keys.transactionKey };
  const badResp = (): never => { throw new AuthorizeNetError("invalid_provider_response"); };
  // Authorize.net checks the order of fields: sign-in first, then as its schema lists them.
  const call = async (name: string, fields: JsonRecord = {}) => {
    const body = responseBody(await transport.request({ [name]: { merchantAuthentication, ...fields } }));
    // An answer without its result would read as an empty list, and an empty list means "never paid".
    if (recordOf(body.messages).resultCode !== "Ok") badResp();
    return body;
  };
  async function list(name: string, field: string, params: JsonRecord): Promise<{ items: JsonRecord[]; total: number }> {
    const { [field]: items = [], totalNumInResultSet } = await call(name, params);
    if (!Array.isArray(items) || !items.every(isRecord)) return badResp();
    return { items, total: Number(totalNumInResultSet) || 0 };
  }

  const parseTx = (body: unknown) => {
    const r = recordOf(recordOf(body).transactionResponse), c = String(r.responseCode ?? ""), id = String(r.transId ?? "");
    return { c, id, okId: /^[1-9]\d*$/.test(id), err: String(recordOf(Array.isArray(r.errors) ? r.errors[0] : null).errorCode ?? "") };
  };
  const txReq = (transactionRequest: JsonRecord, refId?: string) =>
    transport.request({ createTransactionRequest: { merchantAuthentication, refId, transactionRequest } });
  return {
    hosted,
    createHostedPayment: gateway.createHostedPayment,
    transaction: gateway.getTransaction,
    merchant: () => call("getMerchantDetailsRequest"),
    /** One page, newest first. Without a `batchId`, the payments that have not settled yet. */
    transactions: (params: JsonRecord, offset = 1, limit = PAGE) => {
      // A batch never changes, so ordered by number its pages always fit together. Two payments can share a time.
      const page = { sorting: { orderBy: params.batchId ? "id" : "submitTimeUTC", orderDescending: true }, paging: { limit, offset } };
      return list(params.batchId ? "getTransactionListRequest" : "getUnsettledTransactionListRequest", "transactions", { ...params, ...page });
    },
    /** Batches settled in this time, in Epoch ms and at most `BATCH_RANGE_MS` long, oldest first. */
    batches: async (from: number, to: number) => {
      const seconds = (time: number) => `${iso(time).slice(0, 19)}Z`;
      // From a second before: a batch can settle in this very second, and an empty range is refused.
      const { items } = await list("getSettledBatchListRequest", "batchList", { firstSettlementDate: seconds(from - 1000), lastSettlementDate: seconds(to) });
      return items.map(({ batchId, settlementTimeUTC }) => ({ batchId: String(batchId), settledAt: Date.parse(String(settlementTimeUTC)) }))
        .sort((a, b) => a.settledAt - b.settledAt);
    },
    /** Move money back. Answers only when Authorize.net clearly did or clearly refused; anything else is an error. */
    async reverse(transactionRequest: JsonRecord, refId?: string): Promise<{ transId: string } | { refused: string }> {
      const { c, id, okId, err } = parseTx(await txReq(transactionRequest, refId));
      if (c === "1" && okId) return { transId: id };
      if (c !== "2" && c !== "3") throw new AuthorizeNetError("transaction_unclear");
      return { refused: declineCode(err) };
    },
    /** Charge a tokenized AcceptUI.js SAQ-A payment (`duplicateWindow = 0` so declined retries succeed immediately). */
    async chargeAcceptUi(input: {
      opaqueData: { dataDescriptor: string; dataValue: string };
      amountMinor: number;
      invoiceRef: string;
      taxMinor?: number;
    }): Promise<
      | { outcome: "approved"; transId: string }
      | { outcome: "held"; transId: string }
      | { outcome: "declined"; code: string }
      | { outcome: "unclear"; code: string }
    > {
      const transactionRequest: JsonRecord = {
        transactionType: "authCaptureTransaction",
        amount: toDollars(input.amountMinor),
        payment: { opaqueData: input.opaqueData },
        order: { invoiceNumber: input.invoiceRef },
        ...(input.taxMinor && input.taxMinor > 0 ? { tax: { amount: toDollars(input.taxMinor) } } : {}),
        transactionSettings: { setting: [{ settingName: "duplicateWindow", settingValue: "0" }] },
      };
      let body: unknown;
      try { body = await txReq(transactionRequest, input.invoiceRef); } catch (error) {
        rethrowBudget(error);
        return { outcome: "unclear", code: anetCode(error) };
      }
      const { c, id, okId, err } = parseTx(body);
      if ((c === "1" || c === "4") && okId) return { outcome: c === "1" ? "approved" : "held", transId: id };
      return c === "2"
        ? { outcome: "declined", code: declineCode(err) }
        : { outcome: "unclear", code: DIAGNOSTIC_CODE.test(err) ? err : "transaction_unclear" };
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
 * one; `changed` says it was one of the last two. Null when none delivers and that
 * could not be repaired. It throws when the list can't be read, which says nothing
 * about a saved webhook.
 */
export async function ensureAnetWebhook(anet: AnetClient, url: string): Promise<{ webhook: AnetKeys["webhook"]; changed: boolean }> {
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
  for (const item of mine) {
    const hit = delivering(item);
    if (hit) return { webhook: hit, changed: false };
  }
  const old = mine.find(item => isText(item.webhookId));
  const wanted = { url, eventTypes: [...new Set([...(old ? eventsOf(old) : []), ...ANET_WEBHOOK_EVENTS])], status: "active" };
  try {
    const webhook = delivering(old ? await anet.webhooks("PUT", String(old.webhookId), wanted)
      : await anet.webhooks("POST", "", { name: "DinkusKit Payments", ...wanted }));
    return { webhook, changed: true };
  } catch (error) {
    anetCode(error);
    return { webhook: null, changed: true };
  }
}

/** Check `X-ANET-Signature` over the exact bytes received, before anything in them is read. */
export const verifyAnetEvent = (payload: Uint8Array, headers: Record<string, string | undefined>, signatureKey: string): Promise<AuthorizeNetWebhookEvent> =>
  verifyAuthorizeNetWebhook(payload, headers["x-anet-signature"] ?? "", signatureKey, headers["x-anet-notification-id"] || undefined, new Set());

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export interface AcceptUiInfo {
  apiLoginId: string;
  clientKey: string;
  scriptUrl: string;
}

export interface AnetStartResult extends AttemptResult {
  provider: "authorize_net";
  mode: DirectMode;
  /** Legacy Accept Hosted token for draining pre-upgrade records only. Always null for AcceptUI.js attempts. */
  formToken: string | null;
  hostedUrl: string | null;
  /** AcceptUI.js SAQ-A lightbox config returned for new attempts when `clientKey` is available. */
  acceptUi: AcceptUiInfo | null;
}

/** `next` is the settlement time to go on from, when batches are left that another call can read. `cut`: a list changed while it was read. */
type Found = { matches: JsonRecord[]; complete: boolean; /** When the first list was asked for. */ at: number; next?: number; cut?: boolean };
const INCOMPLETE = "lookup_incomplete";

export function createAnetService(options: CoreOptions & {
  anet: AnetClient;
  keys: AnetKeys;
  /** Persists a lazily discovered `publicClientKey` onto `AnetKeys` without changing `binding`. */
  onSaveClientKey?: (clientKey: string) => Promise<void>;
}) {
  let knownClientKey: string | null = options.keys.clientKey ?? null;
  return perCall(options, "anet", opts => {
  const { anet, keys } = opts;
  // Commerce refuses a session that changes, and the form token does. The payment's own reference does not.
  const core = createDirectCore(opts, { ...keys, accountId: keys.merchantId }, row => row.sessionId
    ? { sessionId: row.invoiceRef, redirectUrl: null, createdAt: Math.floor(Date.parse(row.createdAt) / 1000), expiresAt: row.requestExpiresAt }
    : null);
  const { attempts, operations, ledger, budget, now, claim, holding, assertBinding, resolveKeys, record, result, unk, finish, defer, scanCont, beginCancel, withoutProofs, saveHeld } = core;
  /** The code of a failed call that is tried again, told to whoever runs the schedule. */
  const failure = core.trackFailure(anetCode);
  const ended = (row: DirectAttemptRecord) => now() >= row.requestExpiresAt * 1000;

  /**
   * Find what carries this reference in the held list, the unsettled list and the
   * batches settled since. A payment moves in that order, so reading in it misses
   * none that moves meanwhile. Every list is read, because one checkout can be paid
   * more than once; only what there can be one of may stop at the first `wanted`.
   * A settled batch never changes, so those before `from` need no second look.
   * What is looked for can also be told by a test, for transactions that were never held.
   */
  async function lookup(what: string | ((item: JsonRecord) => boolean), sentAt: string, wanted: (item: JsonRecord) => boolean = () => false, from?: number): Promise<Found> {
    const at = now(), since = Date.parse(sentAt) - CLOCK_MS;
    const matches: JsonRecord[] = [];
    const is = isString(what) ? (item: JsonRecord) => item.invoiceNumber === what : what;
    let complete = true, cut = false;
    const noRoom = () => !budget.room(2) && (complete = false, cut = true);
    const read = async (params: JsonRecord, pages: number): Promise<number> => {
      let promised = 0;
      for (let page = 1; page <= pages; page += 1) {
        if (noRoom()) return Infinity;
        const { items, total } = await anet.transactions(params, page);
        promised = Math.max(promised, total);
        matches.push(...items.filter(is));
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
    if (isString(what)) await read({ status: "pendingApproval" }, 1);
    await read({}, 2);
    const start = from ?? since;
    let next = 0;
    if (!matches.some(wanted) && !noRoom()) {
      const upTo = now(), until = Math.min(upTo, start + BATCH_RANGE_MS);
      if (until < upTo) {
        complete = false;
        next = until;
      }
      let left = MAX_BATCH_PAGES;
      for (const { batchId, settledAt } of await anet.batches(start, until)) {
        if (matches.some(wanted)) break;
        if (settledAt < start) continue;
        if (noRoom()) { next = settledAt; break; }
        left -= await read({ batchId }, left);
        if (left < 0) {
          next = settledAt;
          break;
        }
      }
    }
    // A batch too long for a whole call would get no further next time either.
    return { matches, complete, at, cut, ...(next > start ? { next } : {}) };
  }

  const fits = ({ responseCode, settleAmountMinor, authAmountMinor, currency }: AuthorizeNetTransaction) =>
    currency === "USD" && responseCode === 1 &&
    typeof authAmountMinor === "number" && Number.isSafeInteger(authAmountMinor) && authAmountMinor > 0 &&
    typeof settleAmountMinor === "number" && Number.isSafeInteger(settleAmountMinor) && settleAmountMinor > 0 &&
    settleAmountMinor <= authAmountMinor;
  /** Only a payment that was taken can be disputed. A dispute can also be a transaction of its own, which names the payment. */
  const wasTaken = (tx: AuthorizeNetTransaction) => isDisp(tx) && !tx.refTransId && fits(tx);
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
    } catch (error) {
      if (!(error instanceof AuthorizeNetError) || error.message !== "amount_or_currency_mismatch") throw error;
      outcome = "partial";
    }
    // Another amount than was asked for is still money taken, if the two amounts Authorize.net gives fit each other.
    const paid = outcome === "paid" || (outcome === "partial" && CAPTURED.includes(status) && fits(tx));
    return as(paid ? "paid" : "unclear");
  }

  async function sync(row: DirectAttemptRecord, held: boolean, hints: AuthorizeNetTransaction[] = [], found?: Found, search = true): Promise<AttemptResult> {
    const seen = new Map(hints.map(tx => [tx.id, tx])), checked = new Set<string>(), known = new Map<string, SettlementLedgerRecord>();
    let settledId = row.status === "held" ? null : row.paymentId;
    const readings = () => [...seen.values()].filter(tx => !isRefund(tx) && tx.invoiceNumber === row.invoiceRef).map(tx => reading(tx, row));
    let unread = false, partial = false, keyConflict = false, unresolvedKeys = false;
    const resolveIds = async (ids: Iterable<string>) => {
      const specs = [...new Set(ids)].filter(Boolean).flatMap(providerOpId =>
        LEDGER_KINDS.filter(op => { const id = core.ledgerId(op, providerOpId); return !checked.has(id) && (checked.add(id), true); })
          .map(operationType => ({ operationType, providerOpId })));
      if (specs.length) for (const [, v] of await resolveKeys(row, specs, known, 2)) {
        keyConflict ||= v === "conflict"; unresolvedKeys ||= v === "unresolved";
      }
    };
    const captured = (id: string) => core.captureOf(known, id);
    const has = (op: Fact["operationType"], id: string) => known.has(core.ledgerId(op, id));
    const deferBudget = () => defer(held, row, "budget_spent");

    try {
      if (row.paymentId && !seen.has(row.paymentId)) {
        if (!budget.room(3)) return deferBudget();
        seen.set(row.paymentId, await anet.transaction(row.paymentId));
      }
      if (search && (settledId ? hints.length === 0 || row.dueAt : !readings().some(({ state }) => state === "paid"))) {
        found ??= await lookup(row.invoiceRef, row.createdAt, undefined, row.scannedTo).catch((error: unknown) => {
          failure(error);
          if (!settledId) throw error;
          unread = true;
          return undefined;
        });
      }
      partial = found?.complete === false;
      unread ||= found?.cut === true;
      const matches = new Map((found?.matches ?? []).map(item => [String(item.transId), String(item.transactionStatus)]));
      await resolveIds([...(row.paymentId ? [row.paymentId] : []), ...seen.keys(), ...matches.keys(), ...[...seen.values()].map(tx => tx.refTransId ?? "")]);
      if (unresolvedKeys) unread = true;

      settledId ??= [...seen.keys(), ...matches.keys()].filter(captured).sort(byNumber)[0] ?? null;
      const rank = (id: string, status: string) => (id === settledId ? 0 : CAPTURED.includes(status) ? 1 : REFUNDED.includes(status) || status === "voided" ? 2 : 3);
      const wanted = [...matches].filter(([id, status]) => !seen.has(id) && (id === settledId ||
        (DEAD.includes(status) ? status === "voided" && captured(id) && !has("void", id)
          : REFUNDED.includes(status) ? !has("full_refund", id) && !has("partial_refund", id)
          : DISPUTED.includes(status) ? !has(status === "chargeback" ? "dispute_opened" : "dispute_won", id)
          : !has("capture", id))))
        .sort(([a, one], [b, two]) => rank(a, one) - rank(b, two) || byNumber(a, b)).map(([id]) => id);
      let fetchedCount = 0;
      for (const id of wanted.slice(0, MAX_READS)) {
        if (!budget.room(3)) { unread = true; break; }
        seen.set(id, await anet.transaction(id));
        fetchedCount += 1;
      }
      const newRefs = [...seen.values()].map(tx => tx.refTransId ?? "").filter(Boolean);
      if (newRefs.length) { await resolveIds(newRefs); if (unresolvedKeys) unread = true; }
      const rest = wanted.slice(fetchedCount);
      unread ||= rest.some(id => rank(id, matches.get(id)!) < 3);
      if (rest.length > 0 && found) found.complete = false;
    } catch (error) {
      return defer(held, row, failure(error));
    }

    const all = readings().sort((a, b) => byNumber(a.tx.id, b.tx.id));
    const paid = [...all.filter(({ state }) => state === "paid"), ...all.filter(({ tx }) => wasTaken(tx) && !captured(tx.id))];
    const main = settledId ? all.find(({ tx }) => tx.id === settledId) : paid[0];
    if (!settledId && !main) {
      if (unresolvedKeys) return deferBudget();
      if (search || all.some(openTx)) return unpaid(row, held, all, found);
      if (held) await releaseLease(attempts, row, now());
      return result(row);
    }

    const paymentId = settledId ?? main!.tx.id, taken = (id: string) => captured(id)?.amountMinor ?? paid.find(({ tx }) => tx.id === id)?.amountMinor;
    const facts: Fact[] = [...paid].sort((a, b) => Number(b === main) - Number(a === main)).map(({ tx, amountMinor }) => fact("capture", tx.id, amountMinor));
    let bounced = row.reason === "refund_voided";
    for (const { tx, state } of all) if (state === "voided" && taken(tx.id)) facts.push(fact("void", tx.id, taken(tx.id)!));
    for (const tx of seen.values()) {
      const amountMinor = refundedMinor(tx), capMinor = taken(tx.refTransId ?? "");
      if (isRefunded(tx) && amountMinor && capMinor) facts.push(fact(refundType(amountMinor, capMinor), tx.id, amountMinor));
      bounced ||= isRefund(tx) && (isDead(tx) || tx.status === RETURNED) && (has("full_refund", tx.id) || has("partial_refund", tx.id));
      const disputed = isDisp(tx) && (taken(tx.id) ?? (capMinor && (amountMinor || capMinor)));
      if (disputed) { facts.push(fact("dispute_opened", tx.id, disputed)); if (tx.status === "chargebackReversal") facts.push(fact("dispute_won", tx.id, disputed)); }
    }
    const { events, more: unsaved, conflict: recConflict, orderTotals } = await record(row, facts, known, true, {
      reserve: 1, orderScan: row.continuation?.phase === "order_scan" ? row.continuation.orderScan : undefined,
    });
    const conflict = keyConflict || recConflict, os = scanCont(orderTotals);
    const next = !unsaved && !unread && !os && found?.next, more = unsaved || unread || Boolean(os) || Boolean(next);
    const problem = conflict ? "ledger_conflict" : !main ? "payment_mismatch"
      : main.state === "dead" || main.tx.status === "chargeback" || main.tx.status === RETURNED ? `payment_${main.tx.status}`
      : (taken(paymentId) ?? row.amountMinor) !== row.amountMinor ? "amount_mismatch" : bounced ? "refund_voided"
      : row.status === "review" && row.reason !== INCOMPLETE && main.state === "unclear" && !(row.reason === "payment_chargeback" && main.tx.status === "chargebackReversal") ? row.reason
      : partial && !more ? INCOMPLETE : null;
    const status = problem ? "review" : "paid", twice = (orderTotals?.captures ?? 0) > 1 && (orderTotals?.kept ?? 0) > row.amountMinor;
    const reason = problem ?? (twice || (Boolean(os) && row.reason === "paid_twice") ? "paid_twice" : null);
    const later = found?.complete === false || all.some(r => r.tx.id !== paymentId && openTx(r));
    const pending = !search && row.paymentId && row.status !== "held" && row.dueAt ? Date.parse(row.dueAt) : null;
    const saved = held && await finish(row, more ? now() + RETRY_MS : later ? now() + DAY_MS : pending,
      { status, paymentId, reason, continuation: os, ...(next ? { scannedTo: next } : {}) });
    return result({ ...row, status, paymentId, reason }, { events, more: more || !saved });
  }

  /** No captured payment: still open, held for the owner, or over. */
  async function unpaid(row: DirectAttemptRecord, held: boolean, all: Array<ReturnType<typeof reading>>, found?: Found): Promise<AttemptResult> {
    const waiting = all.find(({ state }) => state === "held") ?? all.find(({ state }) => state === "unclear");
    const tried = all.length > 0 || Boolean(found?.matches.length), ifs = row.inFlightSubmission;
    const sentAtMs = ifs ? Date.parse(ifs.sentAt) : NaN;
    const horizon = ifs
      ? Math.max(settlesAt(row), Number.isFinite(sentAtMs) ? sentAtMs + AUTHORIZE_NET_SETTLE_MARGIN_SECONDS * 1000 : settlesAt(row))
      : settlesAt(row);
    // An uncertain submission stays locked until every list is read to its end past the safe settlement boundary.
    const clearInFlight = Boolean(ifs) && found?.complete === true && !found.cut && !waiting && found.at >= horizon;
    const lockedSubmission = Boolean(ifs) && !clearInFlight;
    // Counted from before the lists were read: they say nothing about what came after.
    const late = !waiting && (found?.at ?? now()) >= horizon;
    const over = !waiting && !lockedSubmission && (row.status === "expired" || row.status === "not_created" || (late && found?.complete === true));
    const status: DirectAttemptStatus = waiting ? "held"
      : lockedSubmission ? (late && !found?.cut && found?.complete === false ? "review" : "held")
      : over ? (row.sessionId ? "expired" : "not_created")
      // Too much has settled since to read it all, so a person has to look.
      : late ? "review" : "open";
    const paymentId = waiting?.tx.id ?? null;
    const reason = waiting ? (waiting.state === "held" ? "held_for_review" : "payment_unclear")
      : lockedSubmission ? (status === "review" ? INCOMPLETE : "payment_unclear")
      : !over && found?.complete === false ? INCOMPLETE : tried ? "declined" : null;
    const nextDue = over || (status === "review" && !lockedSubmission) ? null
      : waiting ? now() + HELD_MS
      : lockedSubmission ? now() + (status === "review" ? HELD_MS : RETRY_MS)
      : overdueAt(row);
    const clear = clearInFlight ? { inFlightSubmission: null } : {};
    const saved = held && await finish(row, nextDue, { status, paymentId, reason, ...clear });
    // An ending that was not saved is not one yet: whoever holds the lease may have died with it.
    if (!saved && (over || late)) return unk(row);
    return result({ ...row, status, paymentId, reason, ...clear }, {
      // Everything there is to know was read, so nobody has to send this again. A held payment waits for the owner.
      more: !saved || (lockedSubmission && status === "held"), ...(status === "open" && ended(row) ? { outcome: "unknown" as const } : {}),
    });
  }

  async function check(row: DirectAttemptRecord, hints: AuthorizeNetTransaction[] = []): Promise<AttemptResult> {
    if (row.cancelTombstone) return result(row, { more: false });
    assertBinding(row);
    return look(row, await claim(attempts, row.id), hints);
  }
  /** `held` is the same attempt with its lease, or null when another call has it. */
  function look(row: DirectAttemptRecord, held: DirectAttemptRecord | null, hints: AuthorizeNetTransaction[] = []): Promise<AttemptResult> {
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

  const isLegacyHosted = (row: DirectAttemptRecord) =>
    row.flow !== "accept_ui" && row.sessionUrl !== null;
  const usable = (row: DirectAttemptRecord) =>
    keys.ready && row.status === "open" && row.sessionId !== null && row.sessionExpiresAt !== null && now() < row.sessionExpiresAt * 1000 && !ended(row);
  const acceptUiOf = (): AcceptUiInfo | null =>
    knownClientKey ? { apiLoginId: keys.apiLoginId, clientKey: knownClientKey, scriptUrl: acceptUiScriptUrl(keys.mode) } : null;
  /** What the store's pay page needs. New attempts return AcceptUI.js config; legacy draining rows retain their existing token without re-minting. */
  const page = (row: DirectAttemptRecord | null, answer: AttemptResult): AnetStartResult => {
    const legacy = row !== null && isLegacyHosted(row);
    const active = row !== null && usable(row) && !row.cancelRequested;
    return {
      ...withoutProofs(answer), provider: "authorize_net", mode: keys.mode,
      formToken: legacy && active ? row.sessionId : null,
      hostedUrl: legacy && active ? row.sessionUrl : null,
      acceptUi: !legacy && active && row.flow === "accept_ui" ? acceptUiOf() : null,
    };
  };

  async function ensureClientKey(): Promise<void> {
    if (knownClientKey) return;
    try {
      const discovered = extractPublicClientKey(await anet.merchant());
      if (discovered) {
        knownClientKey = discovered;
        await options.onSaveClientKey?.(discovered).catch(() => {});
      }
    } catch (error) {
      rethrowBudget(error);
      // Discovery failure never crashes start; caller observes `acceptUi: null` and retries on Check/Save.
    }
  }

  async function start(input: unknown): Promise<AnetStartResult> {
    const { payment, successUrl: returnUrl, cancelUrl, startedAt, facts } = await core.readStart(input);
    const { id, storeId } = facts;
    const { flow, instrument } = input as { flow?: unknown; instrument?: unknown };
    // Preserve the released v0.7.0 Accept Hosted contract unless the caller opts in to AcceptUI.js.
    const wantAcceptUi = flow === "accept_ui" || instrument === "accept_ui";
    // Authorize.net's page sends the shopper back, and this plugin sends it only HTTPS addresses.
    if (![returnUrl, cancelUrl].every(url => url.startsWith("https:") && !url.includes("#"))) refuse("BAD_RETURN_URL");
    if (!keys.ready && !await attempts.get(id)) refuse("ACCOUNT_NOT_READY");

    const shortRef = generateAuthorizeNetShortRef();
    const saved = await createAttempt(attempts, {
      ...facts,
      flow: wantAcceptUi ? "accept_ui" : "accept_hosted",
      invoiceRef: await buildAuthorizeNetInvoiceReference(storeId, shortRef).catch(() => refuse("BAD_REQUEST")),
      // Everything the charge/form needs except the keys, which are added when it is sent.
      request: JSON.stringify({
        attemptId: id, siteId: storeId, shortRef, total: payment.total, tax: payment.pricing?.tax?.minor, returnUrl, cancelUrl, cardOnly: true,
      }),
    }, startedAt);
    const { row, fenced } = core.resolveStartRow(saved, facts);
    if (fenced) return page(null, fenced);
    // D8/D16: pre-upgrade legacy Accept Hosted rows (no `flow`) NEVER mint a replacement form token.
    const isPreUpgradeLegacy = row.flow === undefined && row.sessionUrl !== null;
    if (!isPreUpgradeLegacy && row.status !== "creating" && row.status !== "open") return page(row, result(row));
    if (ended(row)) return page(null, await check(row));
    if (isPreUpgradeLegacy) return page(row, result(row));
    if (usable(row) || !keys.ready) {
      if (row.flow === "accept_ui" && !row.cancelRequested && keys.ready) await ensureClientKey();
      return page(row, result(row));
    }

    const saveOpen = async (held: DirectAttemptRecord, progress: Partial<DirectAttemptRecord>) => {
      const open = { ...held, ...progress };
      return !await finish(held, overdueAt(open), progress) ? reread(id) : page(open, result(open));
    };
    const held = await claim(attempts, id);
    if (!held) return reread(id);
    return holding(attempts, held, async () => {
      if (held.cancelRequested || (held.status !== "creating" && held.status !== "open") || usable(held) || ended(held)) {
        await releaseLease(attempts, held, now());
        return current(held);
      }
      if (held.flow === "accept_ui") {
        await ensureClientKey();
        return saveOpen(held, {
          status: "open", flow: "accept_ui", sessionId: held.invoiceRef, sessionUrl: null,
          sessionCreatedAt: Math.ceil(now() / 1000), sessionExpiresAt: held.requestExpiresAt, reason: null,
        });
      }
      // Released v0.7.0 Accept Hosted path for consumers that do not pass `flow: "accept_ui"`.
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
      const sessionCreatedAt = Math.ceil(now() / 1000);
      return saveOpen(held, {
        status: "open", flow: "accept_hosted", sentAt: held.sentAt ?? iso(now()), sessionId, sessionUrl, sessionCreatedAt,
        sessionExpiresAt: sessionCreatedAt + AUTHORIZE_NET_FORM_TOKEN_SECONDS, reason: null,
      });
    });
  }

  /**
   * Submit an AcceptUI.js `opaqueData` payment token (D7). CAS-acquires a durable
   * `inFlightSubmission` lease BEFORE calling `createTransactionRequest` (`duplicateWindow = 0`).
   * Declines (`responseCode = 2`) clear the lease and stay `open`; fraud holds (`responseCode = 4`)
   * transition to `held`; timeouts keep the lease until 3-list reconciliation clears or confirms it.
   */
  async function submit(input: unknown): Promise<AttemptResult> {
    requireInput(isPlainRecord(input) && isSafeText(input.attemptId, MAX_ATTEMPT_ID) && isSafeText(input.submissionId, 200) &&
      isPlainRecord(input.opaqueData) && isString(input.opaqueData.dataDescriptor) &&
      ACCEPT_UI_DESCRIPTORS.has(input.opaqueData.dataDescriptor) && isSafeText(input.opaqueData.dataValue, 4096) &&
      (input.idempotencyKey === undefined || (isSafeText(input.idempotencyKey, 200) && input.idempotencyKey.trim() === input.idempotencyKey)) &&
      (input.displayedTotal === undefined || (isString(input.displayedTotal) && /^(0|[1-9]\d{0,15})$/.test(input.displayedTotal))));
    const { attemptId, submissionId, opaqueData: { dataDescriptor, dataValue }, idempotencyKey, displayedTotal } = input as {
      attemptId: string; submissionId: string; opaqueData: { dataDescriptor: string; dataValue: string }; idempotencyKey?: string; displayedTotal?: string;
    };
    const row = await core.readAttempt(attemptId);
    if (row.cancelTombstone) refuse("CANCELLED");
    assertBinding(row);
    requireInput(row.flow === "accept_ui" && row.currency === "USD");
    const abortIf = (r: DirectAttemptRecord) =>
      r.status === "paid" ? "ALREADY_PAID"
      : r.cancelRequested ? "CANCELLED"
      : (displayedTotal && displayedTotal !== String(r.amountMinor)) ? "ATTEMPT_MISMATCH"
      : null;
    const inFlightReply = (r: DirectAttemptRecord) => {
      const inf = r.inFlightSubmission!, sameSub = inf.id === submissionId;
      if (sameSub ? inf.idempotencyKey !== idempotencyKey : (inf.idempotencyKey && inf.idempotencyKey === idempotencyKey)) {
        refuse("REQUEST_CHANGED");
      }
      return unk(r, sameSub ? "payment_unclear" : "payment_in_flight");
    };
    const preErr = abortIf(row);
    if (preErr) refuse(preErr);
    if (row.inFlightSubmission) return inFlightReply(row);
    if (row.status !== "open") return result(row);
    if (ended(row)) return check(row);
    if (!keys.ready) refuse("ACCOUNT_NOT_READY");
    const held = await claim(attempts, row.id);
    if (!held) return unk(row);
    return holding(attempts, held, async () => {
      const heldErr = abortIf(held) ?? (!keys.ready ? "ACCOUNT_NOT_READY" : null);
      if (heldErr) refuse(heldErr);
      if (held.status !== "open" || held.inFlightSubmission) {
        const reply = held.inFlightSubmission ? inFlightReply(held) : result(held);
        await releaseLease(attempts, held, now());
        return reply;
      }
      const lease: InFlightSubmission = { id: submissionId, sentAt: iso(now()), ...(idempotencyKey ? { idempotencyKey } : {}) };
      if (!await saveHeld(attempts, held, { sentAt: held.sentAt ?? lease.sentAt, inFlightSubmission: lease })) {
        return unk(held);
      }
      const taxMinor = Number((JSON.parse(held.request) as { tax?: string }).tax);
      const charge = await anet.chargeAcceptUi({
        opaqueData: { dataDescriptor, dataValue },
        amountMinor: held.amountMinor,
        invoiceRef: held.invoiceRef,
        taxMinor: Number.isSafeInteger(taxMinor) && taxMinor > 0 ? taxMinor : undefined,
      });
      const done = async (due: number | null, up: Partial<DirectAttemptRecord>, extra: Partial<AttemptResult>) => {
        await finish(held, due, up);
        return result({ ...held, ...up }, extra);
      };
      if (charge.outcome === "approved") {
        const { events, conflict, more: unsaved, orderTotals } = await record(held, [fact("capture", charge.transId, held.amountMinor)], undefined, true, { reserve: 1 });
        const os = scanCont(orderTotals), more = unsaved || Boolean(os), status = conflict ? "review" : "paid", reason = conflict ? "ledger_conflict" : null;
        return done(more ? now() + RETRY_MS : null, { status, paymentId: charge.transId, inFlightSubmission: null, continuation: os, reason }, { events, more });
      }
      if (charge.outcome === "declined") return done(overdueAt(held), { status: "open", inFlightSubmission: null, reason: "declined" }, { more: false });
      if (charge.outcome === "held") return done(now() + HELD_MS, { status: "held", paymentId: charge.transId, inFlightSubmission: null, reason: "held_for_review" }, { more: false });
      return done(now() + RETRY_MS, { status: "held", reason: "payment_unclear" }, { outcome: "unknown", more: true });
    });
  }

  /**
   * Cancel an Authorize.net attempt (D7/D8/D16).
   * - `accept_ui`: instant `0s` release whenever no submission is in-flight, held, or captured.
   * - Legacy `accept_hosted`: enforces `20m` (`max(requestExpiresAt, sessionExpiresAt) + 300s`) + complete untruncated 3-list clean scan.
   */
  const cancel = (attemptId: unknown, meta?: unknown): Promise<AttemptResult & { cancelOutcome: "expired-unpaid" | "not-created" | "in_flight" | "held" | "paid-observed"; earliestVerificationAt?: string }> =>
    beginCancel(attemptId, held => sync(held, true), held => unk(held), async fenced => {
      const end = async (up: Partial<DirectAttemptRecord>, due: number | null, cancelOutcome: "expired-unpaid" | "not-created" | "in_flight" | "held", extra: Partial<AttemptResult> = {}) => {
        const next = { cancelRequested: true, ...up }, ok = await finish(fenced, due, next);
        return !ok && due === null ? { ...unk(fenced), cancelOutcome: "in_flight" as const } : { ...result({ ...fenced, ...next }, extra), cancelOutcome };
      };
      if (fenced.flow === "accept_ui") {
        if (fenced.inFlightSubmission || fenced.status === "held" || fenced.paymentId !== null) {
          return end({}, now() + (fenced.status === "held" && !fenced.inFlightSubmission ? HELD_MS : RETRY_MS), "in_flight",
            { outcome: "unknown", reason: fenced.reason ?? "payment_in_flight" });
        }
        return end({ status: "expired", reason: "cancelled" }, null, "expired-unpaid");
      }
      if (!fenced.sessionId && !fenced.sentAt) {
        return end({ status: "not_created", reason: "cancelled_before_send" }, null, "not-created");
      }
      const earliestMs = settlesAt(fenced);
      if (now() < earliestMs) {
        return { ...(await end({}, earliestMs, "held", { outcome: "unknown", reason: "PAYMENT_HELD" })), earliestVerificationAt: iso(earliestMs) };
      }
      const synced = await sync(fenced, true);
      return {
        ...synced,
        cancelOutcome: synced.outcome === "paid" ? "paid-observed" : (synced.outcome === "expired-unpaid" || synced.outcome === "not-created") ? synced.outcome
          : synced.reason === "held_for_review" ? "held" : "in_flight",
      };
    }, meta);
  /** Open without a usable session, or `creating` with an active lease, means another call is working right now. */
  const current = (row: DirectAttemptRecord) =>
    page(row, (row.status === "open" && !usable(row)) || (row.status === "creating" && row.leaseUntil >= now()) ? unk(row) : result(row));
  const reread = async (id: string): Promise<AnetStartResult> => current(await core.readAttempt(id));
  const tryLater = async (held: DirectAttemptRecord, error: unknown): Promise<AnetStartResult> => {
    rethrowBudget(error);
    return page(null, await defer(true, held, error instanceof AuthorizeNetError ? anetCode(error) : "invalid_provider_response"));
  };

  /** Null for a transaction this account does not have, such as the one in Authorize.net's own test notice. */
  const readOrNull = (transactionId: string) => anet.transaction(transactionId).catch((error: unknown) => {
    if (anetCode(error) === "E00040") return null;
    throw error;
  });
  /** Read one transaction and find the attempt it is about. `hints` is what was read on the way. */
  async function locate(id: string, reference?: string | null) {
    const find = async (where: { paymentId: string } | { invoiceRef: string }) => (await attempts.query({ where, limit: 1 })).items[0]?.data;
    const tx = await readOrNull(id);
    const hints = tx ? [tx] : [];
    reference = tx?.invoiceNumber ?? reference;
    let row: DirectAttemptRecord | undefined, missing = !tx;
    if (tx && (isRefund(tx) || isDisp(tx)) && tx.refTransId) {
      // A refund made in the Merchant Interface names the payment, not the checkout.
      row = await find({ paymentId: tx.refTransId });
      if (!row) {
        const original = await readOrNull(tx.refTransId);
        if (original) hints.push(original);
        else missing = true;
        reference = original?.invoiceNumber;
      }
    } else if (tx && isRefund(tx)) reference = null;
    if (!row && reference) row = await find({ invoiceRef: reference });
    return { tx, hints, row, missing: missing && !row };
  }

  /** A signed notice says which transaction to read. Everything recorded comes from that read. */
  async function webhook(event: AuthorizeNetWebhookEvent) {
    const type = String(recordOf(event.payload).eventType);
    const answer = { eventId: event.id, type };
    const ignored = { ...answer, handled: false, result: null };
    const id = event.transactionId;
    if (!id || !type.startsWith("net.authorize.payment.")) return ignored;
    const { tx, hints, row } = await locate(id, event.invoiceReference);
    // Its own reports can lag behind its notices. An error makes it send this one again.
    if (!tx && (row || type.endsWith("refund.created"))) throw new AuthorizeNetError("transaction_not_found");
    // One Authorize.net account can serve other stores and other software: their payments are not an error.
    if (!row) return ignored;
    const checked = await check(row, hints);
    // The lists may never name this refund, so only its notice can bring it back.
    if (tx && isRefunded(tx) && !tells(checked, tx)) checked.more = true;
    return { ...answer, handled: true, result: checked };
  }
  const tells = (checked: AttemptResult, tx: AuthorizeNetTransaction) => checked.events.some(({ evidence }) => evidence.providerOpId === tx.id);

  /**
   * Record one transaction a list showed, as its notice would have. `done` once
   * nothing about it is left to do: it is saved, waits on its own attempt, or is
   * not this store's. `missing`: it, or the payment it names, can't be read.
   */
  async function follow(id: string): Promise<"done" | "later" | "missing"> {
    const { tx, hints, row, missing } = await locate(id);
    if (!tx || missing) return "missing";
    if (!row || row.merchantAccountId !== keys.merchantId || row.mode !== keys.mode) return "done";
    const held = await claim(attempts, row.id);
    if (!held) return "later";
    const checked = await holding(attempts, held, () => sync(held, true, hints, undefined, false));
    // A refund or a dispute names itself nowhere else, so it has to be on record before it is let go.
    return !checked.more && (tells(checked, tx) || !(isRefunded(tx) || isDisp(tx))) ? "done" : "later";
  }

  // -------------------------------------------------------------------------
  // Voids and refunds
  // -------------------------------------------------------------------------

  const reverse = (input: unknown): Promise<ReversalResult> => core.reverse(
    input, ["paid", "held"],
    attempt => buildAuthorizeNetInvoiceReference(attempt.storeId, generateAuthorizeNetShortRef()),
    reverseStep,
  );
  const settle = (held: ReversalOperationRecord, attemptId: string, dueAt: number | null, progress: Parameters<typeof core.settleReversal>[3]) =>
    core.settleReversal(held, attemptId, dueAt, progress);
  const complete = (held: ReversalOperationRecord, attemptId: string, opId: string) => core.completeReversal(held, attemptId, opId);
  const revBusy = (held: ReversalOperationRecord, attemptId: string) => core.reversalResult(held, attemptId, { reason: "busy" });
  async function reverseStep(held: ReversalOperationRecord, attempt: DirectAttemptRecord): Promise<ReversalResult> {
    if (held.externalSettled && held.providerOpId) return complete(held, attempt.id, held.providerOpId);
    try {
      return await (held.status === "sending" ? findRefund(held, attempt) : reverseOnce(held, attempt));
    } catch (error) {
      // After `sending` was saved this leaves it so, and the next call looks for the refund instead of repeating it.
      const reason = failure(error);
      return held.status === "sending" && now() - Date.parse(held.sentAt ?? held.createdAt) > GIVE_UP_MS ? review(held, attempt, reason)
        : settle(held, attempt.id, now() + RETRY_MS, { reason });
    }
  }
  const review = (held: ReversalOperationRecord, attempt: DirectAttemptRecord, reason: string) =>
    settle(held, attempt.id, null, { status: "review", reason });

  /** Nothing was sent, or Authorize.net refused it outright: read the payment's status again in an hour. */
  const wait = (held: ReversalOperationRecord, attempt: DirectAttemptRecord, reason: string) =>
    now() - Date.parse(held.createdAt) > GIVE_UP_MS ? review(held, attempt, reason)
      : settle(held, attempt.id, now() + HOUR_MS, { status: "waiting_settlement", sentAt: null, reason });

  /**
   * Whoever got tired of waiting may have refunded in the Merchant Interface.
   * Sending this one as well could give the money back twice. That refund may not be
   * on record yet, so everything since the command is looked through as well.
   */
  async function refundedByHand(held: ReversalOperationRecord, tx: AuthorizeNetTransaction): Promise<"yes" | "no" | "unclear"> {
    const pages = async <T>(s: { query: (o: { where: { orderId: string }; limit: number; cursor?: string }) => Promise<{ items: Array<{ data: T }>; cursor?: string }> }, fn: (items: T[]) => boolean) => {
      for (let cursor: string | undefined; ;) {
        if (!budget.room(4)) return false;
        const page = await s.query({ where: { orderId: held.orderId }, limit: 100, ...(cursor ? { cursor } : {}) });
        if (!fn(page.items.map(i => i.data))) return "hit" as const;
        if (!(cursor = page.cursor)) return true;
      }
    };
    const ours: ReversalOperationRecord[] = [], recorded = new Set<string>();
    if (!await pages(operations, items => (ours.push(...items), true))) return "unclear";
    const hit = await pages(ledger, items => !items.some(i =>
      core.isOurs(i) && i.storeId === held.storeId && i.lockVersion === held.lockVersion &&
      (recorded.add(i.providerOpId), i.operationType.endsWith("_refund") && i.createdAt >= held.createdAt && !ours.some(o => o.providerOpId === i.providerOpId))));
    if (hit === "hit") return "yes";
    if (!hit || !budget.room(4)) return "unclear";
    const { matches, complete, cut } = await lookup(item => listedRefund(item) && !recorded.has(String(item.transId)) &&
      String(item.accountNumber).endsWith(tx.cardLast4 ?? "") && !ours.some(({ refundRef }) => refundRef === item.invoiceNumber), held.createdAt);
    for (const item of matches.slice(0, MAX_READS)) {
      if (!budget.room(2)) return "unclear";
      if ((await anet.transaction(String(item.transId))).refTransId === held.paymentId) return "yes";
    }
    return complete && !cut && matches.length <= MAX_READS ? "no" : "unclear";
  }

  async function reverseOnce(held: ReversalOperationRecord, attempt: DirectAttemptRecord): Promise<ReversalResult> {
    const rev = (r: string) => review(held, attempt, r), hold = (r: string) => wait(held, attempt, r), aId = attempt.id;
    if (held.status === "waiting_settlement" && held.dueAt !== null && held.dueAt > iso(now())) {
      await releaseLease(operations, held, now());
      return core.reversalResult(held, aId);
    }
    // Read before anything is marked as sent: a crash up to there is harmless.
    const tx = await anet.transaction(held.paymentId);
    const status = tx.status ?? "";
    if (isRefund(tx) || tx.invoiceNumber !== attempt.invoiceRef || tx.authAmountMinor !== attempt.amountMinor) return rev("payment_mismatch");
    const whole = held.amountMinor === attempt.amountMinor;
    const { state, amountMinor } = reading(tx, attempt);
    if (state === "paid") {
      if (amountMinor !== attempt.amountMinor) return rev("amount_mismatch");
      // Approved since it was last read as held: Commerce has to hear of the payment before it hears it was given back.
      const known = new Map<string, SettlementLedgerRecord>();
      const capState = (await resolveKeys(attempt, [{ operationType: "capture", providerOpId: tx.id }], known, 2)).get(core.ledgerId("capture", tx.id));
      if (capState === "conflict") return rev("ledger_conflict");
      if (capState === "unresolved") return settle(held, aId, now() + RETRY_MS, { reason: "budget_spent" });
      if (capState === "absent") {
        const rec = await record(attempt, [fact("capture", tx.id, amountMinor)], known, false, { reserve: 2 });
        if (rec.conflict) return rev("ledger_conflict");
      }
      // Each claim increments attempts. A failed payment lookup leaves the command at intent, but the owner
      // could have refunded by hand during that wait just as while waiting for settlement.
      if (held.attempts > 1 && status === "settledSuccessfully") {
        const byHand = await refundedByHand(held, tx);
        if (byHand !== "no") return byHand === "yes" ? rev("refunded_by_hand") : hold("refunds_unread");
      }
    }
    if (status === "voided" && whole) return complete(held, aId, held.paymentId);

    if (status === "capturedPendingSettlement" || status === "authorizedPendingCapture" || isHeld(tx)) {
      if (!whole) return hold("not_settled");
      if ((status === "authorizedPendingCapture" || isHeld(tx)) && !held.uncapturedHold) {
        if (!await saveHeld(operations, held, { uncapturedHold: true })) {
          return revBusy(held, aId);
        }
        held = { ...held, uncapturedHold: true };
      }
      // Safe to lose: a void can happen only once, and the next call reads `voided` above.
      const answer = await anet.reverse({ transactionType: "voidTransaction", refTransId: held.paymentId });
      return "transId" in answer ? complete(held, aId, held.paymentId) : hold(`void_${answer.refused}`);
    }
    if (SETTLING.includes(status)) return hold("not_settled");
    if (status !== "settledSuccessfully" || tx.responseCode !== 1) return rev(`payment_${/^\w{1,40}$/.test(status) ? status : "unknown"}`);
    // Written so that a missing date is too late as well.
    if (!(now() - Date.parse(tx.settledAt ?? "") <= REFUND_DAYS * DAY_MS)) return rev("refund_too_late");
    if (!tx.cardLast4) return rev("card_unknown");

    // From here on, a crash means Authorize.net may have the refund. It is never sent a second time.
    const sending = { status: "sending", sentAt: iso(now()), reason: null } as const;
    if (!await saveHeld(operations, held, sending)) {
      return revBusy(held, aId);
    }
    const answer = await anet.reverse({
      transactionType: "refundTransaction", amount: toDollars(held.amountMinor),
      payment: { creditCard: { cardNumber: tx.cardLast4, expirationDate: "XXXX" } },
      refTransId: held.paymentId, order: { invoiceNumber: held.refundRef },
    }, held.refundRef);
    if ("transId" in answer) return complete(held, aId, answer.transId);
    // 54: "does not meet the criteria for issuing a credit", mostly because it has not settled yet.
    return answer.refused === "54" ? hold("refund_54") : rev(`refund_${answer.refused}`);
  }

  /** A refund was sent and its answer lost. Look for it, and never send it again. */
  async function findRefund(held: ReversalOperationRecord, attempt: DirectAttemptRecord): Promise<ReversalResult> {
    const sentAt = held.sentAt ?? held.createdAt;
    const { matches } = await lookup(held.refundRef, sentAt, listedRefund);
    const match = matches.find(listedRefund) ?? matches[0];
    if (match) {
      const tx = await anet.transaction(String(match.transId));
      const ours = isRefunded(tx) && tx.refTransId === held.paymentId &&
        tx.invoiceNumber === held.refundRef && refundedMinor(tx) === held.amountMinor;
      return ours ? complete(held, attempt.id, tx.id) : review(held, attempt, "refund_mismatch");
    }
    return now() - Date.parse(sentAt) < REFUND_SEARCH_MS
      ? settle(held, attempt.id, now() + RETRY_MS, { reason: "refund_unconfirmed" })
      : review(held, attempt, "refund_unconfirmed");
  }

  /** Go on with an attempt the schedule claimed. */
  async function resumeAttempt(held: DirectAttemptRecord): Promise<AttemptResult> {
    if (held.status !== "held" || !held.paymentId) return look(held, held);
    // Most often it still waits for the owner, and one read says so. The lists are only needed if it came to nothing.
    return holding(attempts, held, async () => {
      let tx: AuthorizeNetTransaction;
      try { tx = await anet.transaction(held.paymentId!); } catch (error) {
        const reason = failure(error);
        await finish(held, now() + backoff(held.attempts), {});
        return result(held, { reason });
      }
      if (!isHeld(tx)) return sync(held, true, [tx]);
      await finish(held, now() + HELD_MS, {});
      return result(held, { more: false });
    });
  }

  return {
    start, submit, cancel, verify, webhook, reverse, core, anet, follow, resumeAttempt,
    resumeReversal: (held: ReversalOperationRecord, attempt: DirectAttemptRecord) => core.advance(held, attempt, reverseStep),
  };
  }, { start: 2, submit: 3, cancel: 3, verify: 3, webhook: 2, reverse: 3 });
}
