import { createPricedChargeLines } from "../checkout/charge-lines.js";
import type { PaymentRequest } from "../commerce/checkout-port.js";
import {
  backoff, createDirectCore, iso, isPositive, isStoreUrl, isText, LEASE_MS, refundType, refuse, RETRY_MS,
  type AttemptResult, type CoreOptions, type Fact, type ReversalResult,
} from "./core.js";
import { sha256Hex, type StripeKeys } from "./keys.js";
import { createAttempt, releaseLease, saveProgress } from "./ledger.js";
import {
  disputeKinds, encodeForm, hasInFlightIntent, isRecord, readAll, readCheckout, StripeError, type JsonRecord, type StripeClient,
} from "./stripe.js";
import type { DirectAttemptRecord, FinancialOperationType, ReversalOperationRecord } from "./types.js";

export { acknowledge, MAX_ACKS, SettlementRefusal, type AttemptResult, type ReversalResult, type SignedEvent } from "./core.js";

/*
 * Stripe payments with the store's own key. Two rules hold everywhere:
 *
 * - Facts come from Stripe, read here and now. A webhook or a returning shopper
 *   only says when to look.
 * - A step is saved before the call it describes, so a crash at every point leaves
 *   a row that the next call can finish without charging or refunding twice.
 */

/** Stripe forgets an idempotency key after 24 hours. Past this, look the call up and never send it again. */
const RESEND_MS = 23 * 60 * 60 * 1000;
const STRIPE_MIN_PAGE_SECONDS = 1800;
/** The schedule learns from Stripe's events that a page was paid or ran out. Only a page they never told of is asked about by itself, this long after its end. */
const PAGE_OVERDUE_MS = 10 * 60 * 1000;
const TEST_CARD_MESSAGE = "Test mode, no real charge: pay with card 4242 4242 4242 4242, a future expiry date and three digits for the CVC.";

const metadataOf = (value: JsonRecord): JsonRecord => (isRecord(value.metadata) ? value.metadata : {});
/** Stripe's code for a failed call. Another kind of error is a defect and goes on. */
function stripeCode(error: unknown): string {
  if (error instanceof StripeError) return error.code;
  throw error;
}

type BoundAttempt = DirectAttemptRecord & { sessionId: string };

export function createDirectService(options: CoreOptions & { stripe: StripeClient; keys: StripeKeys }) {
  const { stripe, keys } = options;
  const core = createDirectCore(options, keys, ({ sessionId, sessionUrl: redirectUrl, sessionCreatedAt: createdAt, sessionExpiresAt: expiresAt }) =>
    sessionId && createdAt && expiresAt ? { sessionId, redirectUrl, createdAt, expiresAt } : null);
  const { attempts, operations, now, claim, holding, assertBinding, record, result, finish, reread, withoutProofs } = core;
  /** The code of a failed call that is tried again, told to whoever runs the schedule. */
  const failure = (error: unknown): string => {
    const code = stripeCode(error);
    options.onFailure?.(code);
    return code;
  };
  const idempotencyKey = async (kind: "session" | "refund", storeId: string, id: string) =>
    `dinkus-${kind}-${await sha256Hex(`${storeId}\n${id}`)}`;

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
    if (held.cancelRequested) {
      if (!held.sentAt) {
        await finish(held, null, { status: "not_created", cancelRequested: true, reason: "cancelled_before_send" });
        return null;
      }
      // Read-only recovery of a lost creation response: NEVER call `createSession` after cancellation.
      let session: JsonRecord | null = null;
      let reason = "create_unconfirmed";
      try {
        session = await findSession(held, held.sentAt);
        if (!session && tooLate) {
          await finish(held, null, { status: "not_created", cancelRequested: true, reason: "never_created" });
          return null;
        }
      } catch (error) {
        reason = failure(error);
      }
      if (session) return saveSession(held, session);
      await finish(held, now() + RETRY_MS, { cancelRequested: true, reason });
      return null;
    }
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
        failure(error);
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
        reason = failure(error);
      }
    }
    if (session) return saveSession(held, session);
    await finish(held, now() + RETRY_MS, { reason });
    return null;
  }

  /** Read one payment from Stripe and record all of it: the capture, its refunds and its disputes. */
  async function sync(row: BoundAttempt, held: boolean, read?: JsonRecord): Promise<AttemptResult> {
    let session: JsonRecord;
    try {
      session = read ?? await stripe.session(row.sessionId);
    } catch (error) {
      const reason = failure(error);
      // Why it is in review is still needed.
      if (held) await finish(row, now() + RETRY_MS, row.status === "review" ? {} : { reason });
      return result(row, { outcome: "unknown", reason });
    }
    const matches = session.id === row.sessionId && names(session, row);
    const reading = readCheckout(session);
    if (!matches || reading.state !== "paid") {
      const status = !matches ? "review" : reading.state !== "unclear" ? reading.state : row.status === "paid" ? "paid" : "held";
      const reason = !matches ? "session_mismatch" : reading.state === "unclear" ? "payment_unclear" : null;
      const saved = held && await finish(row, status === "open" ? overdue(row) : status === "held" ? now() + backoff(row.attempts) : null, { status, reason });
      // An ending that was not saved is not one yet: whoever holds the lease may have died with it.
      if (!saved && status !== "open") return result(row, { outcome: "unknown", reason: reason ?? "busy", more: true });
      return result({ ...row, status, reason }, reading.state === "unclear" && matches ? { outcome: "unknown" } : {});
    }

    const { paymentId, amountMinor, currency, charge } = reading;
    const facts: Fact[] = [{ operationType: "capture", providerOpId: paymentId, amountMinor, currency }];
    const known = await core.savedRows(row);
    const recordedRefund = (id: unknown) => known.get(core.ledgerId("full_refund", String(id))) ?? known.get(core.ledgerId("partial_refund", String(id)));
    let unread: string | null = null, bounced = false;
    // Without the charge there is no telling, so ask.
    for (const [due, read] of [
      // Stripe may count a failed refund as never made, so one that is on record is read again as well.
      [charge?.amount_refunded !== 0 || [...known.values()].some(item => item.operationType.endsWith("refund")), async () => {
        const refunds = (await readAll(stripe.refunds, { payment_intent: paymentId })).reverse();
        // Commerce was told this money went back, and it did not. Whether another refund makes up for it, only the owner knows.
        bounced = refunds.some(({ id, status }) => (status === "failed" || status === "canceled") && recordedRefund(id));
        return refunds.filter(refund => refund.status === "succeeded")
          .map(refund => readFact(refund, paymentId, refundType(Number(refund.amount), amountMinor)));
      }],
      [charge?.disputed !== false, () => disputeFacts(paymentId)],
    ] as const) {
      if (!due) continue;
      // What is certain is recorded, even when the key may not read the rest or Stripe is down.
      try { facts.push(...await read()); } catch (error) { unread = failure(error); }
    }
    const { events, more, conflict } = await record(row, facts, known);
    // An amount Commerce did not ask for is still money taken: it gets a proof too, and Commerce holds the order.
    const problem = conflict ? "ledger_conflict" : amountMinor !== row.amountMinor || currency !== row.currency ? "amount_mismatch"
      : bounced || (unread && row.reason === "refund_failed") ? "refund_failed" : null;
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

  async function disputeFacts(paymentId: string): Promise<Fact[]> {
    const disputes = await readAll(stripe.disputes, { payment_intent: paymentId });
    return disputes.reverse().flatMap(dispute => disputeKinds(dispute.status).map(kind => readFact(dispute, paymentId, kind)));
  }

  const overdue = (row: DirectAttemptRecord) => Math.max(row.sessionExpiresAt! * 1000 + PAGE_OVERDUE_MS, now() + RETRY_MS);

  async function verify(attemptId: unknown): Promise<AttemptResult> {
    return check(await core.readAttempt(attemptId));
  }

  /** `signedSessionId` comes from a verified event, for an attempt whose own answer was lost. */
  async function check(row: DirectAttemptRecord, signedSessionId?: string): Promise<AttemptResult> {
    assertBinding(row);
    return look(row, await claim(attempts, row.id), signedSessionId);
  }
  /** `held` is the same attempt with its lease, or null when another call has it. */
  function look(row: DirectAttemptRecord, held: DirectAttemptRecord | null, signedSessionId?: string): Promise<AttemptResult> {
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
          // It ended without a page, so nothing is left to do.
          await finish(held, null, {});
          return result(held);
        }
        if (!current) return reread(row.id);
      }
      return sync(current as BoundAttempt, held !== null, read);
    });
  }

  async function start(input: unknown): Promise<AttemptResult> {
    const { payment, successUrl, cancelUrl, startedAt, facts } = await core.readStart(input);
    const { id, storeId, orderId, lockVersion, requestExpiresAt } = facts;
    let lines: JsonRecord[];
    try { lines = chargeLines(payment); } catch { return refuse("BAD_REQUEST"); }
    // A test key works before Stripe has activated the account; a live one takes real money.
    if (keys.mode === "live" && !keys.ready && !await attempts.get(id)) refuse("ACCOUNT_NOT_READY");

    const metadata = { dinkus_attempt: id, dinkus_store: storeId, dinkus_order: orderId, dinkus_lock: lockVersion };
    const saved = await createAttempt(attempts, {
      ...facts,
      // Stripe finds a lost page by its attempt, so it needs no reference of its own.
      invoiceRef: id,
      request: encodeForm({
        mode: "payment", payment_method_types: ["card"], expires_at: requestExpiresAt,
        success_url: successUrl, cancel_url: cancelUrl, client_reference_id: id,
        metadata, payment_intent_data: { metadata }, line_items: lines,
        // Shoppers pay the USD total Commerce locked, never a converted one.
        adaptive_pricing: { enabled: false },
        ...(keys.mode === "test" ? { custom_text: { submit: { message: TEST_CARD_MESSAGE } } } : {}),
      }),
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
      await finish(open, overdue(open), {});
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

  const reverse = (input: unknown): Promise<ReversalResult> =>
    core.reverse(input, ["paid"], (_attempt, commandId) => commandId, (held, attempt) => refundOnce(held, attempt.id));

  async function refundOnce(held: ReversalOperationRecord, attemptId: string): Promise<ReversalResult> {
    const settle = (dueAt: number | null, progress: Parameters<typeof core.settleReversal>[3]) =>
      core.settleReversal(held, attemptId, dueAt, progress);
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
            return core.reversalResult(held, attemptId, { reason: "busy" });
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
      return settle(now() + RETRY_MS, { reason: failure(error) });
    }

    const { id, status } = refund;
    if (typeof id !== "string" || !id || refund.payment_intent !== held.paymentId || refund.amount !== held.amountMinor || refund.currency !== "usd") {
      return settle(null, { status: "review", reason: "refund_mismatch" });
    }
    if (status === "failed" || status === "canceled") return settle(null, { status: "refused", providerOpId: id, reason: `refund_${status}` });
    if (status !== "succeeded") return settle(now() + backoff(held.attempts), { status: "sending", providerOpId: id, reason: null });
    return core.completeReversal(held, attemptId, id);
  }

  /**
   * Idempotent 0s Stripe session cancel (D5). CAS-sets `cancelRequested = true` before
   * calling Stripe, reads the session first, only calls `/expire` when `open` and no
   * PaymentIntent is `processing` or `requires_action`, and re-reads to confirm terminal
   * unpaid (`status === "expired" && payment_status === "unpaid" && noChargeCanFollow`).
   */
  async function cancel(attemptId: unknown): Promise<AttemptResult & { cancelOutcome: "expired-unpaid" | "not-created" | "in_flight" | "paid-observed" }> {
    const row = await core.readAttempt(attemptId);
    assertBinding(row);
    const held = await claim(attempts, row.id);
    if (!held) return { ...result(row, { outcome: "unknown", reason: "busy" }), cancelOutcome: "in_flight" };
    return holding(attempts, held, async () => {
      if (held.status === "paid") {
        const synced = held.sessionId ? await sync(held as BoundAttempt, true) : result(held);
        return { ...synced, cancelOutcome: "paid-observed" };
      }
      if (held.status === "expired" || held.status === "not_created") {
        await finish(held, null, { cancelRequested: true });
        const outcome = held.status === "not_created" || !held.sessionUrl ? "not-created" : "expired-unpaid";
        return { ...result({ ...held, cancelRequested: true }), cancelOutcome: outcome };
      }
      // Fence re-minting durably before any external Stripe call.
      if (!await saveProgress(attempts, held, { cancelRequested: true }, { now: now(), leaseMs: LEASE_MS })) {
        return { ...(await reread(row.id)), cancelOutcome: "in_flight" };
      }
      const fenced: DirectAttemptRecord = { ...held, cancelRequested: true };
      if (!fenced.sessionId) {
        if (!fenced.sentAt) {
          await finish(fenced, null, { status: "not_created", cancelRequested: true, reason: "cancelled_before_send" });
          return { ...result({ ...fenced, status: "not_created", reason: "cancelled_before_send" }), cancelOutcome: "not-created" };
        }
        // Keep `status: "creating"` so verify/reconcile recover via read-only `findSession` while `cancelRequested` blocks any new mint.
        await finish(fenced, now() + RETRY_MS, { status: "creating", cancelRequested: true, reason: "create_unconfirmed" });
        return { ...result({ ...fenced, status: "creating", reason: "create_unconfirmed" }, { outcome: "unknown" }), cancelOutcome: "in_flight" };
      }

      let session: JsonRecord;
      try {
        session = await stripe.session(fenced.sessionId);
      } catch (error) {
        const reason = failure(error);
        await finish(fenced, now() + RETRY_MS, { cancelRequested: true, reason });
        return { ...result({ ...fenced, reason }, { outcome: "unknown" }), cancelOutcome: "in_flight" };
      }
      const initial = readCheckout(session);
      if (initial.state === "paid") {
        return { ...(await sync(fenced as BoundAttempt, true, session)), cancelOutcome: "paid-observed" };
      }
      if (hasInFlightIntent(session) || session.payment_status !== "unpaid") {
        await finish(fenced, now() + RETRY_MS, { status: "held", cancelRequested: true, reason: "payment_in_flight" });
        return { ...result({ ...fenced, status: "held", reason: "payment_in_flight" }, { outcome: "unknown" }), cancelOutcome: "in_flight" };
      }
      if (initial.state === "open") {
        try {
          await stripe.expireSession(fenced.sessionId, `dinkus-expire-${await sha256Hex(`${fenced.storeId}\n${fenced.id}`)}`);
        } catch (error) {
          const reason = failure(error);
          await finish(fenced, now() + RETRY_MS, { status: "held", cancelRequested: true, reason });
          return { ...result({ ...fenced, status: "held", reason }, { outcome: "unknown" }), cancelOutcome: "in_flight" };
        }
        try {
          session = await stripe.session(fenced.sessionId);
        } catch (error) {
          const reason = failure(error);
          await finish(fenced, now() + RETRY_MS, { status: "held", cancelRequested: true, reason });
          return { ...result({ ...fenced, status: "held", reason }, { outcome: "unknown" }), cancelOutcome: "in_flight" };
        }
      }
      const finalReading = readCheckout(session);
      if (finalReading.state === "paid") {
        return { ...(await sync(fenced as BoundAttempt, true, session)), cancelOutcome: "paid-observed" };
      }
      if (finalReading.state === "expired") {
        const saved = await finish(fenced, null, { status: "expired", cancelRequested: true, reason: "cancelled" });
        if (!saved) return { ...result(fenced, { outcome: "unknown", reason: "busy", more: true }), cancelOutcome: "in_flight" };
        const end = result({ ...fenced, status: "expired", reason: "cancelled" });
        return { ...end, more: false, cancelOutcome: end.outcome === "not-created" ? "not-created" : "expired-unpaid" };
      }
      await finish(fenced, now() + RETRY_MS, { status: "held", cancelRequested: true, reason: "payment_in_flight" });
      return { ...result({ ...fenced, status: "held", reason: "payment_in_flight" }, { outcome: "unknown" }), cancelOutcome: "in_flight" };
    });
  }

  return {
    start, verify, cancel, webhook, reverse, core, stripe,
    /** Go on with work the schedule claimed. */
    resumeAttempt: (held: DirectAttemptRecord) => look(held, held),
    resumeReversal: (held: ReversalOperationRecord, attempt: DirectAttemptRecord) => core.advance(held, attempt, () => refundOnce(held, attempt.id)),
  };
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
