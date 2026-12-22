import { createPricedChargeLines } from "../checkout/charge-lines.js";
import { requestFingerprint, validatePaymentRequest } from "../checkout/sessions.js";
import { isCurrentPaymentRequest, type PaymentRequest } from "../commerce/checkout-port.js";
import { financialEventEvidence, signFinancialEvent } from "./evidence.js";
import { sha256Hex, type StripeKeys } from "./keys.js";
import {
  acknowledgeLedgerEvent, buildLedgerRecord, claimById, createAttempt, createReversalOperation, insertLedgerEvent,
  releaseLease, rescheduleDue, sameSettlement, saveProgress, type DirectStorage, type Progress, type RowStore,
} from "./ledger.js";
import {
  encodeForm, isRecord, readAll, readCheckout, StripeError, type JsonRecord, type StripeClient,
} from "./stripe.js";
import type {
  DirectAttemptRecord, FinancialEventEvidence, FinancialOperationType, HostProofKeyRing, LeasedRecord,
  ReversalOperationRecord, SettlementLedgerRecord, SignedFinancialProof,
} from "./types.js";

/*
 * Stripe payments with the store's own key. Two rules hold everywhere:
 *
 * - Facts come from Stripe, read here and now. A webhook or a returning shopper
 *   only says when to look.
 * - A step is saved before the call it describes, so a crash at every point leaves
 *   a row that the next call can finish without charging or refunding twice.
 */

/** Just over the 30 seconds EmDash lets a request run, so a live lease means a live worker. */
const LEASE_MS = 35_000;
const RETRY_MS = 60_000;
/** Stripe forgets an idempotency key after 24 hours. Past this, look the call up and never send it again. */
const RESEND_MS = 23 * 60 * 60 * 1000;
/** Commerce takes a payment page that lasts 1,800 to 1,860 seconds by Stripe's clock. */
const PAGE_SECONDS = 1845;
const STRIPE_MIN_PAGE_SECONDS = 1800;
/**
 * New ledger rows per call; `more` asks for the rest. A webhook for a lost page, with every list at its longest,
 * makes 25 calls before these, and a row someone else just saved costs two. EmDash allows 30.
 */
const MAX_INSERTS = 2;
/** The capture and as many refunds as `readAll` reads. */
const LEDGER_PAGES = 4;
export const MAX_ACKS = 8;
const TEST_CARD_MESSAGE = "Test mode, no real charge: pay with card 4242 4242 4242 4242, a future expiry date and three digits for the CVC.";

/** A request this plugin will not carry out. The message is only its code. */
export class SettlementRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SettlementRefusal";
  }
}
const refuse = (code: string): never => { throw new SettlementRefusal(code); };
function requireInput(valid: unknown): asserts valid {
  if (!valid) refuse("BAD_REQUEST");
}

export interface SignedEvent {
  ledgerId: string;
  /** Commerce already confirmed it saved this event. */
  acknowledged: boolean;
  evidence: FinancialEventEvidence;
  proof: SignedFinancialProof;
}

export interface AttemptResult {
  attemptId: string;
  orderId: string;
  lockVersion: number;
  /** The first four are Commerce's words. `unknown` is never an ending: ask again. */
  outcome: "open" | "paid" | "expired-unpaid" | "not-created" | "review" | "unknown";
  session: { sessionId: string; redirectUrl: string | null; createdAt: number; expiresAt: number } | null;
  reason: string | null;
  /** Something is still to be read or recorded: call `settlement/verify` again. */
  more: boolean;
  events: SignedEvent[];
}

export interface ReversalResult {
  commandId: string;
  attemptId: string;
  /** `pending` is not an ending: send the same command again. */
  outcome: "done" | "pending" | "refused" | "review";
  reason: string | null;
  events: SignedEvent[];
}

const iso = (time: number) => new Date(time).toISOString();
const isText = (value: unknown, max = 500): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const metadataOf = (value: JsonRecord): JsonRecord => (isRecord(value.metadata) ? value.metadata : {});
/** Judged on this refund alone, never on the running total, so every path names one refund the same way. */
const refundType = (amountMinor: number, capturedMinor: number) =>
  amountMinor === capturedMinor ? "full_refund" as const : "partial_refund" as const;

function isStoreUrl(value: unknown): value is string {
  if (!isText(value, 2000)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password &&
      (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)));
  } catch { return false; }
}

/** Stripe's code for a failed call. Another kind of error is a defect and goes on. */
function stripeCode(error: unknown): string {
  if (error instanceof StripeError) return error.code;
  throw error;
}

type BoundAttempt = DirectAttemptRecord & { sessionId: string };
interface Fact {
  operationType: FinancialOperationType;
  providerOpId: string;
  amountMinor: number;
  currency: string;
}

export function createDirectService(options: {
  storage: DirectStorage;
  stripe: StripeClient;
  keys: StripeKeys;
  ring: HostProofKeyRing;
  now?: () => number;
  newId?: () => string;
}) {
  const { stripe, keys, ring } = options;
  const { attempts, ledger, operations } = options.storage;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());

  const claim = <T extends LeasedRecord>(rows: RowStore<T>, id: string) =>
    claimById(rows, id, { now: now(), leaseMs: LEASE_MS, leaseOwner: newId() });
  /** Give the lease back when `work` fails, so the next caller need not wait for it to run out. */
  async function holding<T extends LeasedRecord & { id: string }, R>(rows: RowStore<T>, held: T | null, work: () => Promise<R>): Promise<R> {
    try {
      return await work();
    } catch (error) {
      if (held) await releaseLease(rows, held, now()).catch(() => false);
      throw error;
    }
  }
  const idempotencyKey = async (kind: "session" | "refund", storeId: string, id: string) =>
    `dinkus-${kind}-${await sha256Hex(`${storeId}\n${id}`)}`;

  /**
   * Refuse a row that belongs to another account or mode, before Stripe is asked
   * anything: this key would look in the wrong account.
   */
  function assertBinding(row: { provider: unknown; mode: unknown; merchantAccountId: unknown }): void {
    if (row.provider !== keys.provider || row.mode !== keys.mode || row.merchantAccountId !== keys.accountId) {
      refuse("ACCOUNT_MISMATCH");
    }
  }

  const signed = async (row: SettlementLedgerRecord): Promise<SignedEvent> => ({
    ledgerId: row.id,
    acknowledged: row.ackedAt !== null,
    evidence: financialEventEvidence(row),
    proof: await signFinancialEvent(financialEventEvidence(row), ring),
  });

  /** Record what Stripe confirmed about one order. Rows already saved are read, not written. */
  async function record(row: DirectAttemptRecord | ReversalOperationRecord, facts: Fact[]) {
    const known = new Map<string, SettlementLedgerRecord>();
    let cursor: string | undefined;
    for (let page = 0; page < LEDGER_PAGES; page += 1) {
      const found = await ledger.query({ where: { orderId: row.orderId }, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const item of found.items) known.set(item.id, item.data);
      cursor = found.cursor;
      if (!cursor) break;
    }
    const events: SignedEvent[] = [];
    let inserts = 0, more = false, conflict = false;
    for (const fact of facts) {
      const { provider, merchantAccountId, mode, storeId, orderId, lockVersion } = row;
      const event = { provider, merchantAccountId, mode, storeId, orderId, lockVersion, ...fact, observedAt: now() };
      const wanted = buildLedgerRecord(event);
      let saved = known.get(wanted.id);
      if (!saved) {
        if (inserts === MAX_INSERTS) { more = true; continue; }
        inserts += 1;
        const result = await insertLedgerEvent(ledger, event);
        saved = result.created ? result.record : result.existing;
      }
      if (sameSettlement(saved, wanted)) events.push(await signed(saved));
      else conflict = true;
    }
    return { events, more, conflict };
  }

  function result(row: DirectAttemptRecord, changes: Partial<AttemptResult> = {}): AttemptResult {
    const { sessionId, sessionUrl: redirectUrl, sessionCreatedAt: createdAt, sessionExpiresAt: expiresAt } = row;
    const outcome = changes.outcome ?? ({
      creating: "unknown", held: "unknown", open: "open", paid: "paid", expired: "expired-unpaid",
      not_created: "not-created", review: "review",
    } as const)[row.status];
    return {
      attemptId: row.id, orderId: row.orderId, lockVersion: row.lockVersion,
      session: sessionId && createdAt && expiresAt ? { sessionId, redirectUrl, createdAt, expiresAt } : null,
      reason: row.reason,
      // `start` hands out no proofs, so a payment, even one in review, still needs `verify`.
      more: outcome === "unknown" || row.paymentId !== null,
      events: [],
      ...changes,
      // A page whose address was lost never reached a shopper. Expired, it is as if it was never made.
      outcome: outcome === "expired-unpaid" && !redirectUrl ? "not-created" : outcome,
    };
  }

  const finish = (held: DirectAttemptRecord, dueAt: number | null, progress: Progress<DirectAttemptRecord>) =>
    rescheduleDue(attempts, held, dueAt, now(), progress);

  /** Save the session Stripe answered with. Null when it is not this attempt's, or the lease was lost. */
  async function saveSession(held: DirectAttemptRecord, session: JsonRecord): Promise<DirectAttemptRecord | null> {
    const { id, url, created, expires_at: expiresAt } = session;
    const sessionUrl = typeof url === "string" && isStoreUrl(url) ? url : null;
    if (typeof id !== "string" || !/^cs_[A-Za-z0-9_]{1,200}$/.test(id) || !isPositive(created) || !isPositive(expiresAt) ||
        !names(session, held) || !describes(session, held) || session.amount_total !== held.amountMinor || session.currency !== "usd" ||
        (session.status === "open" && !sessionUrl)) {
      await finish(held, null, { status: "review", reason: "session_mismatch" });
      return null;
    }
    const progress = {
      // A page that is no longer open must not be offered to a shopper while its payment is still unread.
      status: session.status === "open" ? "open" : "held", sessionId: id, sessionUrl, sessionCreatedAt: created, sessionExpiresAt: expiresAt, reason: null,
    } as const;
    return await saveProgress(attempts, held, progress, { now: now(), leaseMs: LEASE_MS }) ? { ...held, ...progress } : null;
  }

  const names = (session: JsonRecord, row: DirectAttemptRecord) => session.client_reference_id === row.id;
  /** Checked once, when the session is bound to its attempt. The owner can edit metadata at Stripe later. */
  const describes = (session: JsonRecord, row: DirectAttemptRecord) => {
    const metadata = metadataOf(session);
    return metadata.dinkus_attempt === row.id && metadata.dinkus_store === row.storeId &&
      metadata.dinkus_order === row.orderId && metadata.dinkus_lock === String(row.lockVersion);
  };

  /** Look for a session whose answer was lost. Null only after reading every session it could be. */
  async function findSession(row: DirectAttemptRecord, sentAt: string): Promise<JsonRecord | null> {
    const created = { gte: Math.floor(Date.parse(sentAt) / 1000) - 60, lte: row.requestExpiresAt - STRIPE_MIN_PAGE_SECONDS + 120 };
    return (await readAll(stripe.sessions, { created })).find(item => names(item, row) && describes(item, row)) ?? null;
  }

  /**
   * Get the payment page for a claimed attempt that has none. Sending the saved
   * request again with its own key returns the first page if there was one.
   * Returns the attempt, still claimed, or null once it was given back.
   */
  async function obtainSession(held: DirectAttemptRecord): Promise<DirectAttemptRecord | null> {
    // From here on the saved request ends too soon for Stripe to open a page from it.
    const tooLate = now() > (held.requestExpiresAt - STRIPE_MIN_PAGE_SECONDS) * 1000 + RETRY_MS;
    if (tooLate && !held.sentAt) {
      await finish(held, null, { status: "not_created", reason: "never_sent" });
      return null;
    }
    const sentAt = held.sentAt ?? iso(now());
    let session: JsonRecord | null = null;
    let reason = "create_unconfirmed";
    if (now() - Date.parse(sentAt) < RESEND_MS) {
      if (!await saveProgress(attempts, held, { sentAt }, { now: now(), leaseMs: LEASE_MS })) return null;
      try {
        session = await stripe.createSession(held.request, await idempotencyKey("session", held.storeId, held.id));
      } catch (error) {
        reason = stripeCode(error);
        // The one refusal that proves no page was made and none will be (docs/checkout-sessions.md).
        if (reason === "amount_too_small" && (error as StripeError).refused) {
          await finish(held, null, { status: "not_created", reason });
          return null;
        }
      }
    }
    // A page opened earlier is either in this list, or nobody ever had its address: it is saved here before
    // anyone gets it.
    if (!session && tooLate) {
      try {
        session = await findSession(held, sentAt);
        if (!session) {
          await finish(held, null, { status: "not_created", reason: "never_created" });
          return null;
        }
      } catch (error) {
        reason = stripeCode(error);
      }
    }
    if (session) return saveSession(held, session);
    await finish(held, now() + RETRY_MS, { reason });
    return null;
  }

  async function reread(id: string): Promise<AttemptResult> {
    return result(await attempts.get(id) ?? refuse("UNKNOWN_ATTEMPT"));
  }

  /** Read one payment from Stripe and record all of it: the capture, its refunds and its disputes. */
  async function sync(row: BoundAttempt, held: boolean, read?: JsonRecord): Promise<AttemptResult> {
    let session: JsonRecord;
    try {
      session = read ?? await stripe.session(row.sessionId);
    } catch (error) {
      const reason = stripeCode(error);
      if (held) await finish(row, now() + RETRY_MS, { reason });
      return result(row, { outcome: "unknown", reason });
    }
    const matches = session.id === row.sessionId && names(session, row);
    const reading = readCheckout(session);
    if (!matches || reading.state !== "paid") {
      const status = !matches ? "review" : reading.state !== "unclear" ? reading.state : row.status === "paid" ? "paid" : "held";
      const reason = !matches ? "session_mismatch" : reading.state === "unclear" ? "payment_unclear" : null;
      if (held) await finish(row, status === "open" || status === "held" ? now() + RETRY_MS : null, { status, reason });
      return result({ ...row, status, reason }, reading.state === "unclear" && matches ? { outcome: "unknown" } : {});
    }

    const { paymentId, amountMinor, currency, charge } = reading;
    const facts: Fact[] = [{ operationType: "capture", providerOpId: paymentId, amountMinor, currency }];
    let unread: string | null = null;
    // Without the charge there is no telling, so ask.
    for (const [due, read] of [
      [charge?.amount_refunded !== 0, () => refundFacts(paymentId, amountMinor)],
      [charge?.disputed !== false, () => disputeFacts(paymentId)],
    ] as const) {
      if (!due) continue;
      // What is certain is recorded, even when the key may not read the rest or Stripe is down.
      try { facts.push(...await read()); } catch (error) { unread = stripeCode(error); }
    }
    const { events, more, conflict } = await record(row, facts);
    // An amount Commerce did not ask for is still money taken: it gets a proof too, and Commerce holds the order.
    const problem = conflict ? "ledger_conflict" : amountMinor !== row.amountMinor || currency !== row.currency ? "amount_mismatch" : null;
    const status = problem ? "review" : "paid";
    const reason = problem ?? unread;
    const again = more || unread !== null;
    // Without the lease the proofs are just as good, but the attempt still has to be marked paid.
    const saved = held && await finish(row, again ? now() + RETRY_MS : null, { status, paymentId, reason });
    return result({ ...row, status, paymentId, reason }, { events, more: again || !saved });
  }

  function readFact(item: JsonRecord, paymentId: string, operationType: FinancialOperationType): Fact {
    const { id, amount, currency } = item;
    if (item.payment_intent !== paymentId || typeof id !== "string" || !isPositive(amount) || typeof currency !== "string") {
      throw new StripeError("stripe_unreadable");
    }
    return { operationType, providerOpId: id, amountMinor: amount, currency: currency.toUpperCase() };
  }

  async function refundFacts(paymentId: string, capturedMinor: number): Promise<Fact[]> {
    const refunds = await readAll(stripe.refunds, { payment_intent: paymentId });
    return refunds.reverse().filter(refund => refund.status === "succeeded")
      .map(refund => readFact(refund, paymentId, refundType(Number(refund.amount), capturedMinor)));
  }

  async function disputeFacts(paymentId: string): Promise<Fact[]> {
    const disputes = await readAll(stripe.disputes, { payment_intent: paymentId });
    return disputes.reverse().flatMap(dispute => {
      // An inquiry (`warning_*`) or a prevented dispute takes no money.
      const kinds: FinancialOperationType[] = dispute.status === "won" ? ["dispute_opened", "dispute_won"]
        : dispute.status === "lost" ? ["dispute_opened", "dispute_lost"]
        : dispute.status === "needs_response" || dispute.status === "under_review" ? ["dispute_opened"] : [];
      return kinds.map(kind => readFact(dispute, paymentId, kind));
    });
  }

  async function verify(attemptId: unknown): Promise<AttemptResult> {
    requireInput(isText(attemptId));
    return check(await attempts.get(attemptId) ?? refuse("UNKNOWN_ATTEMPT"));
  }

  /** `signedSessionId` comes from a verified event, for an attempt whose own answer was lost. */
  async function check(row: DirectAttemptRecord, signedSessionId?: string): Promise<AttemptResult> {
    assertBinding(row);
    const held = await claim(attempts, row.id);
    return holding(attempts, held, async () => {
      let current: DirectAttemptRecord | null = held ?? row;
      let read: JsonRecord | undefined;
      if (!current.sessionId) {
        // Someone else is asking Stripe for the page right now.
        if (!held) return result(row, { outcome: "unknown", reason: "busy" });
        // Without `sentAt` nothing was ever sent, so the session is a store copy's. With it, even an attempt that
        // ended as not created takes a session Stripe turns out to have: that money is real.
        if (signedSessionId && held.sentAt) current = await saveSession(held, read = await stripe.session(signedSessionId));
        else if (held.status === "creating") current = await obtainSession(held);
        else {
          await releaseLease(attempts, held, now());
          return result(held);
        }
        if (!current) return reread(row.id);
      }
      return sync(current as BoundAttempt, held !== null, read);
    });
  }

  /** `start` answers the same way every time: proofs come from `verify` alone, so nobody can miss one here. */
  const withoutProofs = (checked: AttemptResult): AttemptResult =>
    checked.events.length > 0 ? { ...checked, events: [], more: true } : checked;

  async function start(input: unknown): Promise<AttemptResult> {
    requireInput(isRecord(input) && isRecord(input.lock) && isStoreUrl(input.successUrl) && isStoreUrl(input.cancelUrl));
    const { lock } = input;
    const { orderId, lockVersion, storeId } = lock;
    requireInput(isText(orderId) && isText(storeId) && isPositive(lockVersion));
    assertBinding({ provider: lock.provider, mode: lock.mode, merchantAccountId: lock.merchantAccountId });
    let payment: PaymentRequest;
    let lines: JsonRecord[];
    try {
      payment = validatePaymentRequest(lock.payment as PaymentRequest);
      if (!isCurrentPaymentRequest(payment)) return refuse("BAD_REQUEST");
      lines = chargeLines(payment);
    } catch {
      return refuse("BAD_REQUEST");
    }
    const id = payment.attemptId;
    // A test key works before Stripe has activated the account; a live one takes real money.
    if (keys.mode === "live" && !keys.ready && !await attempts.get(id)) refuse("ACCOUNT_NOT_READY");

    const startedAt = now();
    const requestExpiresAt = Math.floor(startedAt / 1000) + PAGE_SECONDS;
    const metadata = { dinkus_attempt: id, dinkus_store: storeId, dinkus_order: orderId, dinkus_lock: lockVersion };
    const saved = await createAttempt(attempts, {
      id, provider: "stripe", merchantAccountId: keys.accountId, mode: keys.mode, storeId, orderId, lockVersion,
      amountMinor: Number(payment.total.minor), currency: "USD",
      // Stripe finds a lost page by its attempt, so it needs no reference of its own.
      invoiceRef: id,
      fingerprint: await sha256Hex(requestFingerprint(payment)),
      request: encodeForm({
        mode: "payment", payment_method_types: ["card"], expires_at: requestExpiresAt,
        success_url: input.successUrl, cancel_url: input.cancelUrl, client_reference_id: id,
        metadata, payment_intent_data: { metadata }, line_items: lines,
        // Shoppers pay the USD total Commerce locked, never a converted one.
        adaptive_pricing: { enabled: false },
        ...(keys.mode === "test" ? { custom_text: { submit: { message: TEST_CARD_MESSAGE } } } : {}),
      }),
      requestExpiresAt, dueAt: startedAt + RETRY_MS,
    }, startedAt);
    const row = saved.created ? saved.record : saved.existing;
    if (!saved.created) {
      assertBinding(row);
      if (saved.conflict) refuse("REQUEST_CHANGED");
    }
    // A page that has run out may have been paid at the last moment, so ask before saying anything.
    const ranOut = (attempt: DirectAttemptRecord) => attempt.sessionExpiresAt !== null && now() >= attempt.sessionExpiresAt * 1000;
    if (row.status === "open" && ranOut(row)) return withoutProofs(await check(row));
    if (row.status !== "creating") return result(row);

    const held = await claim(attempts, id);
    if (!held) return reread(id);
    return holding(attempts, held, async () => {
      if (held.status !== "creating") {
        await releaseLease(attempts, held, now());
        return result(held);
      }
      const open = await obtainSession(held);
      if (!open) return reread(id);
      if (open.status === "held" || ranOut(open)) return withoutProofs(await sync(open as BoundAttempt, true));
      await finish(open, now() + RETRY_MS, {});
      return result(open);
    });
  }

  /** A signed event says when to look. Everything recorded comes from `verify`. */
  async function webhook(event: JsonRecord) {
    if (event.livemode !== (keys.mode === "live")) refuse("MODE_MISMATCH");
    // Events for the key's own account carry no `account`; one that names another account is not ours.
    if (event.account !== undefined && event.account !== null && event.account !== keys.accountId) refuse("ACCOUNT_MISMATCH");
    const type = String(event.type);
    const object = isRecord(event.data) && isRecord(event.data.object) ? event.data.object : {};
    const answer = { eventId: String(event.id), type };
    const { id } = object;
    const isSession = type.startsWith("checkout.session.") && typeof id === "string";
    const paymentId = type.startsWith("payment_intent.") ? id : /^(?:charge|refund)\./.test(type) ? object.payment_intent : null;

    // A payment already recorded is known by its own ID. One that isn't yet carries its attempt's.
    let row = isText(paymentId) ? (await attempts.query({ where: { paymentId }, limit: 1 })).items[0]?.data ?? null : null;
    if (!row && (isSession || isText(paymentId))) {
      const source = isSession || paymentId === id ? object : await stripe.paymentIntent(String(paymentId));
      const attemptId = metadataOf(source).dinkus_attempt ?? object.client_reference_id;
      const named = isText(attemptId) ? await attempts.get(attemptId) : null;
      const ours = named && (named.sessionId
        ? metadataOf(source).dinkus_store === named.storeId || (isSession && named.sessionId === id)
        : describes(source, named));
      if (ours) row = named;
    }
    // One Stripe account can serve other stores and other software: their payments are not an error.
    if (!row) return { ...answer, handled: false, result: null };
    return { ...answer, handled: true, result: await check(row, isSession ? id : undefined) };
  }

  async function reversalResult(op: ReversalOperationRecord, attemptId: string, extra: Partial<ReversalResult> = {}): Promise<ReversalResult> {
    const outcome = op.status === "done" || op.status === "refused" || op.status === "review" ? op.status : "pending";
    return { commandId: op.id, attemptId, outcome, reason: op.reason, events: [], ...extra };
  }

  async function reverse(input: unknown): Promise<ReversalResult> {
    requireInput(isRecord(input));
    const { commandId, attemptId, amountMinor } = input;
    requireInput(isText(commandId, 200) && isText(attemptId) && isPositive(amountMinor));
    const attempt = await attempts.get(attemptId) ?? refuse("UNKNOWN_ATTEMPT");
    assertBinding(attempt);
    const { paymentId, provider, merchantAccountId, mode, storeId, orderId, lockVersion, currency } = attempt;
    if (attempt.status !== "paid" || !paymentId) return refuse("NOT_PAID");
    requireInput(amountMinor <= attempt.amountMinor);

    const saved = await createReversalOperation(operations, {
      id: commandId, provider, merchantAccountId, mode, storeId, orderId, lockVersion, amountMinor, currency,
      operationType: refundType(amountMinor, attempt.amountMinor), paymentId, refundRef: commandId, dueAt: now(),
    }, now());
    if (!saved.created && saved.conflict) refuse("REQUEST_CHANGED");
    const row = saved.created ? saved.record : saved.existing;
    if (row.status === "done") return recordRefund(row, attemptId);
    if (row.status === "refused" || row.status === "review") return reversalResult(row, attemptId);
    const held = await claim(operations, commandId);
    if (!held) return reversalResult(row, attemptId, { reason: "busy" });
    return holding(operations, held, () => refundOnce(held, attemptId));
  }

  const recordRefund = async (op: ReversalOperationRecord, attemptId: string): Promise<ReversalResult> => {
    const { operationType, amountMinor, currency } = op;
    const { events, conflict } = await record(op, [{ operationType, providerOpId: op.providerOpId!, amountMinor, currency }]);
    return reversalResult(op, attemptId, conflict ? { outcome: "review", reason: "ledger_conflict" } : { events });
  };

  async function refundOnce(held: ReversalOperationRecord, attemptId: string): Promise<ReversalResult> {
    const settle = async (dueAt: number | null, progress: Progress<ReversalOperationRecord>) => {
      await rescheduleDue(operations, held, dueAt, now(), progress);
      return reversalResult({ ...held, ...progress }, attemptId);
    };
    if (held.status === "done") {
      await releaseLease(operations, held, now());
      return recordRefund(held, attemptId);
    }
    if (held.status === "refused" || held.status === "review") {
      await releaseLease(operations, held, now());
      return reversalResult(held, attemptId);
    }

    const sentAt = held.sentAt ?? iso(now());
    let refund: JsonRecord | undefined;
    try {
      if (held.providerOpId) {
        refund = await stripe.refund(held.providerOpId);
      } else {
        let refusal: string | null = null;
        if (now() - Date.parse(sentAt) < RESEND_MS) {
          // Saved first: from here on, a crash means Stripe may have the refund.
          if (!await saveProgress(operations, held, { status: "sending", sentAt }, { now: now(), leaseMs: LEASE_MS })) {
            return reversalResult(held, attemptId, { reason: "busy" });
          }
          try {
            refund = await stripe.createRefund(encodeForm({
              payment_intent: held.paymentId, amount: held.amountMinor,
              metadata: { dinkus_command: held.id, dinkus_store: held.storeId, dinkus_order: held.orderId },
            }), await idempotencyKey("refund", held.storeId, held.id));
          } catch (error) {
            if (!(error instanceof StripeError && error.refused)) throw error;
            refusal = error.code;
          }
        }
        if (!refund) {
          refund = (await readAll(stripe.refunds, { payment_intent: held.paymentId }))
            .find(item => metadataOf(item).dinkus_command === held.id && metadataOf(item).dinkus_store === held.storeId);
          if (!refund) return settle(null, refusal ? { status: "refused", reason: refusal } : { status: "review", reason: "refund_unconfirmed" });
        }
      }
    } catch (error) {
      return settle(now() + RETRY_MS, { reason: stripeCode(error) });
    }

    const { id, status } = refund;
    if (typeof id !== "string" || !id || refund.payment_intent !== held.paymentId || refund.amount !== held.amountMinor || refund.currency !== "usd") {
      return settle(null, { status: "review", reason: "refund_mismatch" });
    }
    if (status === "failed" || status === "canceled") return settle(null, { status: "refused", providerOpId: id, reason: `refund_${status}` });
    if (status !== "succeeded") return settle(now() + RETRY_MS, { status: "sending", providerOpId: id, reason: null });
    const done = { status: "done", providerOpId: id, reason: null } as const;
    // The ledger row comes first: a crash in between only repeats it.
    const recorded = await recordRefund({ ...held, ...done }, attemptId);
    await rescheduleDue(operations, held, null, now(), done);
    return recorded;
  }

  return { start, verify, webhook, reverse };
}

function chargeLines(payment: PaymentRequest): JsonRecord[] {
  const lines = payment.pricing
    ? createPricedChargeLines(payment.lines, payment.pricing, payment.total.minor)
    : payment.lines.map(line => ({
      quantity: line.quantity, amountMinor: line.unitPrice.minor, name: line.name, description: line.options,
    }));
  return lines.map(line => ({
    quantity: line.quantity,
    price_data: { currency: "usd", unit_amount: line.amountMinor, product_data: { name: line.name, description: line.description } },
  }));
}

/**
 * Mark events Commerce has saved. Needs no key and no provider: the rows may
 * belong to an account the store no longer uses.
 */
export async function acknowledge(
  { ledger }: Pick<DirectStorage, "ledger">,
  input: unknown,
  now = Date.now(),
  newId = () => crypto.randomUUID() as string,
): Promise<{ acknowledged: string[]; waiting: string[] }> {
  const ids = isRecord(input) ? input.ledgerIds : undefined;
  requireInput(Array.isArray(ids) && ids.length > 0 && ids.length <= MAX_ACKS && ids.every(id => isText(id, 1024)));
  const acknowledged: string[] = [], waiting: string[] = [];
  for (const id of new Set(ids as string[])) {
    const held = await claimById(ledger, id, { now, leaseMs: LEASE_MS, leaseOwner: newId() }, { ackedAt: null });
    const done = held ? await acknowledgeLedgerEvent(ledger, held, now) : Boolean((await ledger.get(id))?.ackedAt);
    (done ? acknowledged : waiting).push(id);
  }
  return { acknowledged, waiting };
}
