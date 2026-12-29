import { createPricedChargeLines } from "../checkout/charge-lines.js";
import type { PaymentRequest } from "../commerce/checkout-port.js";
import { perCall } from "./budget.js";
import {
  backoff, createDirectCore, iso, isPositive, isStoreUrl, isText, LEASE_MS, refundType, refuse, RETRY_MS,
  type AttemptResult, type CoreOptions, type Fact, type ReversalResult,
} from "./core.js";
import { sha256Hex, type StripeKeys } from "./keys.js";
import { createAttempt, releaseLease, saveProgress } from "./ledger.js";
import {
  disputeKinds, encodeForm, hasInFlightIntent, isRecord, readAll, readCheckout, StripeError, type JsonRecord, type StripeClient,
} from "./stripe.js";
import type {
  DirectAttemptRecord, FinancialOperationType, ReversalOperationRecord, SettlementLedgerRecord, StripeRecoveryState,
} from "./types.js";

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
const MAX_CONTINUATION_STALLS = 10;
const TEST_CARD_MESSAGE = "Test mode, no real charge: pay with card 4242 4242 4242 4242, a future expiry date and three digits for the CVC.";

const metadataOf = (value: JsonRecord): JsonRecord => (isRecord(value.metadata) ? value.metadata : {});
/** Stripe's code for a failed call. Another kind of error is a defect and goes on. */
function stripeCode(error: unknown): string {
  if (error instanceof StripeError) return error.code;
  throw error;
}

type BoundAttempt = DirectAttemptRecord & { sessionId: string };

export function createDirectService(options: CoreOptions & { stripe: StripeClient; keys: StripeKeys }) {
  return perCall(options, "stripe", opts => {
  const { stripe, keys } = opts;
  const core = createDirectCore(opts, keys, ({ sessionId, sessionUrl: redirectUrl, sessionCreatedAt: createdAt, sessionExpiresAt: expiresAt }) =>
    sessionId && createdAt && expiresAt ? { sessionId, redirectUrl, createdAt, expiresAt } : null);
  const { attempts, operations, budget, now, claim, holding, assertBinding, resolveKeys, record, result, finish, defer, scanCont, beginCancel, reread, withoutProofs } = core;
  /** The code of a failed call that is tried again, told to whoever runs the schedule. */
  const failure = (error: unknown): string => {
    const code = stripeCode(error);
    opts.onFailure?.(code);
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
      await finish(held, null, { status: "review", reason: "session_mismatch", continuation: null });
      return null;
    }
    const piId = typeof session.payment_intent === "string" ? session.payment_intent : isRecord(session.payment_intent) && typeof session.payment_intent.id === "string" ? session.payment_intent.id : undefined;
    const progress = {
      // A page that is no longer open must not be offered to a shopper while its payment is still unread.
      status: session.status === "open" ? "open" : "held", sessionId: id, sessionUrl, sessionCreatedAt: created, sessionExpiresAt: expiresAt,
      ...(piId ? { continuation: { phase: "lookup" as const, stripe: { pi: piId } } } : {}),
      reason: null,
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
    const doneNull = async (due: number | null, progress: Parameters<typeof finish>[2]) => { await finish(held, due, progress); return null; };
    if (held.cancelRequested) {
      if (!held.sentAt) return doneNull(null, { status: "not_created", cancelRequested: true, reason: "cancelled_before_send" });
      let session: JsonRecord | null = null, reason = "create_unconfirmed";
      try {
        session = await findSession(held, held.sentAt);
        if (!session && tooLate) return doneNull(null, { status: "not_created", cancelRequested: true, reason: "never_created" });
      } catch (error) { reason = failure(error); }
      return session ? saveSession(held, session) : doneNull(now() + RETRY_MS, { cancelRequested: true, reason });
    }
    if (tooLate && !held.sentAt) return doneNull(null, { status: "not_created", reason: "never_sent" });
    const sentAt = held.sentAt ?? iso(now());
    let session: JsonRecord | null = null, reason = "create_unconfirmed";
    if (now() - Date.parse(sentAt) < RESEND_MS) {
      if (!await saveProgress(attempts, held, { sentAt }, { now: now(), leaseMs: LEASE_MS })) return null;
      try {
        session = await stripe.createSession(held.request, await idempotencyKey("session", held.storeId, held.id));
      } catch (error) {
        reason = stripeCode(error);
        if (reason === "amount_too_small" && (error as StripeError).refused) return doneNull(null, { status: "not_created", reason });
        failure(error);
      }
    }
    if (!session && tooLate) {
      try {
        session = await findSession(held, sentAt);
        if (!session) return doneNull(null, { status: "not_created", reason: "never_created" });
      } catch (error) { reason = failure(error); }
    }
    return session ? saveSession(held, session) : doneNull(now() + RETRY_MS, { reason });
  }

  /** Read one payment from Stripe and record all of it: the capture, its refunds and its disputes. */
  async function sync(row: BoundAttempt, held: boolean, read?: JsonRecord): Promise<AttemptResult> {
    const prior = row.continuation;
    const ps = prior?.stripe;
    const canResume = !read && held && Boolean(ps?.pi && ps.pi === row.paymentId && typeof ps.amt === "number" && typeof ps.cur === "string");
    const rl = canResume && (row.reason === "budget_spent" || prior?.phase === "facts" || prior?.phase === "order_scan" || Boolean(ps?.ra || ps?.da));
    let paymentId: string, amountMinor: number, currency: string, charge: JsonRecord | null = null, chId = ps?.ch;

    if (canResume) {
      paymentId = ps!.pi!; amountMinor = ps!.amt!; currency = ps!.cur!;
    } else {
      if (held && !read && !budget.room(2)) return defer(held, row, "budget_spent", now() + RETRY_MS, { continuation: prior ?? { phase: "lookup" } });
      let session: JsonRecord;
      try { session = read ?? await stripe.session(row.sessionId); } catch (error) {
        return defer(held, row, failure(error), now() + RETRY_MS, {}, { more: row.paymentId !== null });
      }
      const matches = session.id === row.sessionId && names(session, row), reading = readCheckout(session);
      if (!matches || reading.state !== "paid") {
        const status = !matches ? "review" : reading.state !== "unclear" ? reading.state : row.status === "paid" ? "paid" : "held";
        const reason = !matches ? "session_mismatch" : reading.state === "unclear" ? "payment_unclear" : null;
        const saved = held && await finish(row, status === "open" ? overdue(row) : status === "held" ? now() + backoff(row.attempts) : null, {
          status, reason, continuation: null,
        });
        return !saved && status !== "open" ? core.unk(row, reason ?? "busy")
          : result({ ...row, status, reason }, reading.state === "unclear" && matches ? { outcome: "unknown" } : {});
      }
      ({ paymentId, amountMinor, currency, charge } = reading);
      if (typeof charge?.id === "string") chId = charge.id;
    }

    const known = new Map<string, SettlementLedgerRecord>();
    const facts: Fact[] = canResume && prior?.pendingFacts?.length
      ? [...prior.pendingFacts]
      : canResume && (prior?.phase === "facts" || prior?.phase === "order_scan") ? []
      : [{ operationType: "capture", providerOpId: paymentId, amountMinor, currency }];
    let { ra, da } = rl && ps ? ps : {}, rd = Boolean(rl && ps?.rd), dd = rl ? Boolean(ps?.dd) : charge?.disputed === false,
      bounced = Boolean(rl && ps?.b), unread: string | null = null, conflict = Boolean(rl && ps?.c);

    async function paginate(done: boolean, after: string | undefined, list: (p: JsonRecord) => Promise<{ items: JsonRecord[]; more: boolean }>, onPage: (items: JsonRecord[]) => Promise<boolean>) {
      if (!done) try {
        while (!done) {
          if (held && !budget.room(4)) { unread ??= "budget_spent"; break; }
          const page = await list({ payment_intent: paymentId, ...(after ? { starting_after: after } : {}) });
          if (!await onPage(page.items)) { unread ??= "budget_spent"; break; }
          const lastId = page.items.at(-1)?.id;
          if (!page.more || !page.items.length || typeof lastId !== "string" || lastId === after) done = true; else after = lastId;
        }
      } catch (error) { unread = failure(error); }
      return { done, after };
    }

    const needRefunds = charge?.amount_refunded !== 0 || !charge || row.status === "paid" || row.status === "review" || row.reason === "refund_failed";
    if (!needRefunds) rd = true;
    else ({ done: rd, after: ra } = await paginate(rd, ra, stripe.refunds, async items => {
      const failedIds = items.flatMap(r => (r.status === "failed" || r.status === "canceled") && typeof r.id === "string" ? [r.id] : []);
      if (failedIds.length) {
        const res = await resolveKeys(row, failedIds.flatMap(id => [{ operationType: "full_refund" as const, providerOpId: id }, { operationType: "partial_refund" as const, providerOpId: id }]), known, 1);
        for (const v of res.values()) { if (v === "conflict") conflict = true; else if (v === "unresolved") return false; else if (typeof v === "object") bounced = true; }
      }
      for (const r of items) if (r.status === "succeeded") facts.push(readFact(r, paymentId, refundType(Number(r.amount), amountMinor)));
      return true;
    }));

    ({ done: dd, after: da } = await paginate(dd, da, stripe.disputes, async items => {
      for (const d of items) for (const kind of disputeKinds(d.status)) facts.push(readFact(d, paymentId, kind));
      return true;
    }));

    const { events, more: unsaved, conflict: recConflict, pendingFacts, orderTotals } = await record(row, facts, known,
      Boolean(canResume && rd && dd && (facts.length <= 2 || prior?.phase === "order_scan")), { reserve: 1, orderScan: prior?.orderScan });
    conflict ||= recConflict;
    const os = scanCont(orderTotals), incomplete = unsaved || unread !== null || !rd || !dd || Boolean(os);
    const snap = (s?: StripeRecoveryState, pf = 0, c?: string | null) => `${s?.ra}|${s?.da}|${s?.rd}|${s?.dd}|${pf}|${c}`;
    const progressed = !canResume || snap(ps, prior?.pendingFacts?.length, prior?.orderScan?.c) !== snap({ ra, da, rd, dd }, pendingFacts.length, orderTotals?.scan.c);
    const stalls = incomplete ? (progressed ? 0 : (prior?.stalls ?? 0) + 1) : 0, stalledOut = incomplete && stalls >= MAX_CONTINUATION_STALLS;
    const problem = conflict ? "ledger_conflict" : amountMinor !== row.amountMinor || currency !== row.currency ? "amount_mismatch"
      : bounced || (unread && row.reason === "refund_failed") ? "refund_failed" : stalledOut ? "lookup_incomplete" : null;
    const status = problem ? "review" : "paid", reason = problem ?? unread, again = !stalledOut && incomplete;
    const continuation = again ? {
      phase: !rd || !dd ? "lookup" as const : pendingFacts.length ? "facts" as const : "order_scan" as const,
      stripe: { pi: paymentId, ch: chId, amt: amountMinor, cur: currency, ra, rd, da, dd, b: bounced, c: conflict } satisfies StripeRecoveryState,
      ...(pendingFacts.length ? { pendingFacts } : {}),
      ...(os ? { orderScan: os.orderScan } : {}),
      stalls,
    } : null;
    const saved = held && await finish(row, again ? now() + RETRY_MS : null, { status, paymentId, reason, continuation });
    return result({ ...row, status, paymentId, reason }, { events, more: again || !saved });
  }

  function readFact(item: JsonRecord, paymentId: string, operationType: FinancialOperationType): Fact {
    const { id, amount, currency } = item;
    if (item.payment_intent !== paymentId || typeof id !== "string" || !isPositive(amount) || typeof currency !== "string") {
      throw new StripeError("stripe_unreadable");
    }
    return { operationType, providerOpId: id, amountMinor: amount, currency: currency.toUpperCase() };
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
        if (!held) return core.unk(row);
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
        // Split recovery cleanly after obtaining/recovering a session if budget is now tight (`D4`/`D9`).
        if (!read && !budget.room(7)) {
          return defer(true, current, current.reason, now() + RETRY_MS, { continuation: current.continuation ?? { phase: "lookup" } }, { outcome: current.status === "held" ? "unknown" : "open" });
        }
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
    const complete = (opId: string) => core.completeReversal(held, attemptId, opId);
    if (held.externalSettled && held.providerOpId) return complete(held.providerOpId);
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
    return complete(id);
  }

  /**
   * Idempotent 0s Stripe session cancel (D5). CAS-fences `cancelRequested = true` before
   * calling Stripe, reads the session first, only calls `/expire` when `open` and no
   * PaymentIntent is `processing` or `requires_action`, and re-reads to confirm terminal
   * unpaid (`status === "expired" && payment_status === "unpaid" && noChargeCanFollow`).
   */
  const cancel = (attemptId: unknown): Promise<AttemptResult & { cancelOutcome: "expired-unpaid" | "not-created" | "in_flight" | "paid-observed" }> =>
    beginCancel(attemptId, held => (held.sessionId ? sync(held as BoundAttempt, true) : Promise.resolve(result(held))), row => reread(row.id), async fenced => {
      const end = async (rowUpdate: Partial<DirectAttemptRecord>, due: number | null, cancelOutcome: "expired-unpaid" | "not-created" | "in_flight", extra: Partial<AttemptResult> = {}) => {
        await finish(fenced, due, { cancelRequested: true, ...rowUpdate });
        return { ...result({ ...fenced, cancelRequested: true, ...rowUpdate }, extra), cancelOutcome };
      };
      if (!fenced.sessionId) {
        return !fenced.sentAt
          ? end({ status: "not_created", reason: "cancelled_before_send" }, null, "not-created")
          : end({ status: "creating", reason: "create_unconfirmed" }, now() + RETRY_MS, "in_flight", { outcome: "unknown" });
      }
      let session: JsonRecord;
      try { session = await stripe.session(fenced.sessionId); }
      catch (error) { return end({ reason: failure(error) }, now() + RETRY_MS, "in_flight", { outcome: "unknown" }); }
      const initial = readCheckout(session);
      if (initial.state === "paid") return { ...(await sync(fenced as BoundAttempt, true, session)), cancelOutcome: "paid-observed" };
      const holdCancel = (reason: string) => end({ status: "held", reason }, now() + RETRY_MS, "in_flight", { outcome: "unknown" });
      if (hasInFlightIntent(session) || session.payment_status !== "unpaid") return holdCancel("payment_in_flight");
      if (initial.state === "open") {
        try { await stripe.expireSession(fenced.sessionId, `dinkus-expire-${await sha256Hex(`${fenced.storeId}\n${fenced.id}`)}`); }
        catch (error) { return holdCancel(failure(error)); }
        try { session = await stripe.session(fenced.sessionId); }
        catch (error) { return holdCancel(failure(error)); }
      }
      const finalReading = readCheckout(session);
      if (finalReading.state === "paid") return { ...(await sync(fenced as BoundAttempt, true, session)), cancelOutcome: "paid-observed" };
      if (finalReading.state === "expired") {
        const saved = await finish(fenced, null, { status: "expired", cancelRequested: true, reason: "cancelled" });
        if (!saved) return { ...core.unk(fenced), cancelOutcome: "in_flight" };
        const endRes = result({ ...fenced, status: "expired", reason: "cancelled" });
        return { ...endRes, more: false, cancelOutcome: endRes.outcome === "not-created" ? "not-created" : "expired-unpaid" };
      }
      return holdCancel("payment_in_flight");
    });

  return {
    start, verify, cancel, webhook, reverse, core, stripe,
    /** Go on with work the schedule claimed. */
    resumeAttempt: (held: DirectAttemptRecord) => look(held, held),
    resumeReversal: (held: ReversalOperationRecord, attempt: DirectAttemptRecord) => core.advance(held, attempt, () => refundOnce(held, attempt.id)),
  };
  }, { start: 2, verify: 3, cancel: 3, webhook: 2, reverse: 3 });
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
