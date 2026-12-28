import { requestFingerprint, validatePaymentRequest } from "../checkout/sessions.js";
import { isCurrentPaymentRequest, type CurrentPaymentRequest } from "../commerce/checkout-port.js";
import { financialEventEvidence, signFinancialEvent } from "./evidence.js";
import { sha256Hex } from "./keys.js";
import {
  acknowledgeLedgerEvent, buildLedgerRecord, claimById, createReversalOperation, insertLedgerEvent, releaseLease,
  rescheduleDue, sameSettlement, type DirectStorage, type Progress, type RowStore,
} from "./ledger.js";
import { isRecord } from "./stripe.js";
import type {
  DirectAttemptRecord, DirectAttemptStatus, DirectMode, DirectProvider, FinancialEventEvidence, FinancialOperationType,
  HostProofKeyRing, LeasedRecord, ReversalOperationRecord, SettlementLedgerRecord, SignedFinancialProof,
} from "./types.js";

/*
 * What paying with the store's own keys has in common, whichever provider it is:
 * leases, the ledger, signed answers, and the shape of each request.
 */

/** Just over the 30 seconds EmDash lets a request run, so a live lease means a live worker. */
export const LEASE_MS = 35_000;
export const RETRY_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;
/** 1, 2, 4 and so on up to 60 minutes, so work that keeps failing leaves room for the rest. */
export const backoff = (attempts: number) => Math.min(RETRY_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 6), HOUR_MS);
/** Commerce takes a payment page that lasts 1,800 to 1,860 seconds by the provider's clock. */
export const PAGE_SECONDS = 1845;
/**
 * New ledger rows per call; `more` asks for the rest. A Stripe webhook for a lost page, with every list at its
 * longest, makes 25 calls before these, and a row someone else just saved costs two. EmDash allows 30.
 */
const MAX_INSERTS = 2;
/** The capture and as many refunds as `readAll` reads. Authorize.net's few rows never fill one. */
const LEDGER_PAGES = { stripe: 4, authorize_net: 2 };
export const MAX_ACKS = 8;

/** A request this plugin will not carry out. The message is only its code. */
export class SettlementRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SettlementRefusal";
  }
}
export const refuse = (code: string): never => { throw new SettlementRefusal(code); };
export function requireInput(valid: unknown): asserts valid {
  if (!valid) refuse("BAD_REQUEST");
}

export interface SignedEvent {
  ledgerId: string;
  /** Commerce already confirmed it saved this event. */
  acknowledged: boolean;
  evidence: FinancialEventEvidence;
  proof: SignedFinancialProof;
}

/** Proofs are made here, when they are sent, and never stored. */
export const signEvent = async (row: SettlementLedgerRecord, ring: HostProofKeyRing): Promise<SignedEvent> => ({
  ledgerId: row.id,
  acknowledged: row.ackedAt !== null,
  evidence: financialEventEvidence(row),
  proof: await signFinancialEvent(financialEventEvidence(row), ring),
});

export interface AttemptSession {
  sessionId: string;
  redirectUrl: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface AttemptResult {
  attemptId: string;
  orderId: string;
  lockVersion: number;
  /** The first four are Commerce's words. `unknown` is never an ending: ask again. */
  outcome: "open" | "paid" | "expired-unpaid" | "not-created" | "review" | "unknown";
  session: AttemptSession | null;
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

export interface Fact {
  operationType: FinancialOperationType;
  providerOpId: string;
  amountMinor: number;
  currency: string;
}

/** Events go out by time, then by ID. Of two saved in one moment, the end of a dispute has to come after its beginning. */
export const afterItsBeginning = ({ operationType }: Pick<Fact, "operationType">) => Number(operationType === "dispute_lost");
export const iso = (time: number) => new Date(time).toISOString();
export const isText = (value: unknown, max = 500): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
export const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
/** Judged on this refund alone, never on the running total, so every path names one refund the same way. */
export const refundType = (amountMinor: number, capturedMinor: number) =>
  amountMinor === capturedMinor ? "full_refund" as const : "partial_refund" as const;

export function isStoreUrl(value: unknown): value is string {
  if (!isText(value, 2000)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password &&
      (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)));
  } catch { return false; }
}

export interface CoreOptions {
  storage: DirectStorage;
  ring: HostProofKeyRing;
  now?: () => number;
  newId?: () => string;
  /** Told the code of each provider call that failed and is tried again. The answers have it as `reason`, among others that are no failure. */
  onFailure?: (code: string) => void;
}

type ReversalWork = (held: ReversalOperationRecord, attempt: DirectAttemptRecord) => Promise<ReversalResult>;

export function createDirectCore(
  options: CoreOptions,
  account: { provider: DirectProvider; mode: DirectMode; accountId: string },
  sessionOf: (row: DirectAttemptRecord) => AttemptSession | null,
) {
  const { ring } = options;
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

  /**
   * Refuse a row that belongs to another account or mode, before the provider is
   * asked anything: this key would look in the wrong account.
   */
  function assertBinding(row: { provider: unknown; mode: unknown; merchantAccountId: unknown }): void {
    if (row.provider !== account.provider || row.mode !== account.mode || row.merchantAccountId !== account.accountId) {
      refuse("ACCOUNT_MISMATCH");
    }
  }

  const ledgerId = (operationType: FinancialOperationType, providerOpId: string) =>
    `${account.provider}:${account.accountId}:${account.mode}:${operationType}:${providerOpId}`;

  type Known = Map<string, SettlementLedgerRecord>;
  /** The rows already saved for an order, by ledger ID. */
  async function savedRows(row: { orderId: string }): Promise<Known> {
    const known: Known = new Map();
    let cursor: string | undefined;
    for (let page = 0; page < LEDGER_PAGES[account.provider]; page += 1) {
      const found = await ledger.query({ where: { orderId: row.orderId }, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const item of found.items) known.set(item.id, item.data);
      cursor = found.cursor;
      if (!cursor) break;
    }
    return known;
  }
  /** The saved capture of one payment. The attempt's own row is written after it, so it can miss one. */
  const captureOf = (known: Known, paymentId: string) => known.get(ledgerId("capture", paymentId));

  /**
   * Record what the provider confirmed about one order. Rows already saved are
   * read, not written. With `all`, every row this order version already has is
   * answered too, for a provider that cannot list an order's refunds again.
   */
  async function record(row: DirectAttemptRecord | ReversalOperationRecord, facts: Fact[], known?: Known, all = false) {
    known ??= await savedRows(row);
    const { provider, merchantAccountId, mode, storeId, orderId, lockVersion } = row;
    const rows: SettlementLedgerRecord[] = [];
    let inserts = 0, more = false, conflict = false;
    for (const fact of facts) {
      const event = { provider, merchantAccountId, mode, storeId, orderId, lockVersion, ...fact, observedAt: now() + afterItsBeginning(fact) };
      const wanted = buildLedgerRecord(event);
      let saved = known.get(wanted.id);
      if (!saved) {
        if (inserts === MAX_INSERTS) { more = true; continue; }
        inserts += 1;
        const result = await insertLedgerEvent(ledger, event);
        saved = result.created ? result.record : result.existing;
      }
      if (sameSettlement(saved, wanted)) rows.push(saved);
      else conflict = true;
    }
    if (all) {
      const told = new Set(rows.map(item => item.id));
      rows.push(...[...known.values()].filter(item => !told.has(item.id) && item.provider === provider && item.mode === mode &&
        item.merchantAccountId === merchantAccountId && item.storeId === storeId && item.lockVersion === lockVersion));
      const order = (item: SettlementLedgerRecord) => `${item.createdAt} ${item.operationType}`;
      rows.sort((a, b) => (order(a) < order(b) ? -1 : 1));
    }
    const events: SignedEvent[] = [];
    for (const item of rows) events.push(await signEvent(item, ring));
    return { events, more, conflict };
  }

  function result(row: DirectAttemptRecord, changes: Partial<AttemptResult> = {}): AttemptResult {
    const outcome = changes.outcome ?? ({
      creating: "unknown", held: "unknown", open: "open", paid: "paid", expired: "expired-unpaid",
      not_created: "not-created", review: "review",
    } as const)[row.status];
    return {
      attemptId: row.id, orderId: row.orderId, lockVersion: row.lockVersion,
      session: sessionOf(row),
      reason: row.reason,
      // `start` hands out no proofs, so a payment, even one in review, still needs `verify`.
      more: outcome === "unknown" || row.paymentId !== null,
      events: [],
      ...changes,
      // A page whose address was lost never reached a shopper. Expired, it is as if it was never made.
      // AcceptUI.js attempts have no hosted `sessionUrl` by design and still report `expired-unpaid`.
      outcome: outcome === "expired-unpaid" && !row.sessionUrl && row.flow !== "accept_ui" ? "not-created" : outcome,
    };
  }

  const finish = (held: DirectAttemptRecord, dueAt: number | null, progress: Progress<DirectAttemptRecord>) =>
    rescheduleDue(attempts, held, dueAt, now(), progress);

  const readAttempt = async (attemptId: unknown): Promise<DirectAttemptRecord> => {
    requireInput(isText(attemptId));
    return await attempts.get(attemptId) ?? refuse("UNKNOWN_ATTEMPT");
  };
  const reread = async (id: string): Promise<AttemptResult> => result(await readAttempt(id));

  /** `start` answers the same way every time: proofs come from `verify` alone, so nobody can miss one here. */
  const withoutProofs = (checked: AttemptResult): AttemptResult =>
    checked.events.length > 0 ? { ...checked, events: [], more: true } : checked;

  /** Check what `settlement/start` was sent, and describe the attempt it asks for. */
  async function readStart(input: unknown) {
    requireInput(isRecord(input) && isRecord(input.lock) && isStoreUrl(input.successUrl) && isStoreUrl(input.cancelUrl));
    const { lock, successUrl, cancelUrl } = input;
    const { orderId, lockVersion, storeId } = lock;
    requireInput(isText(orderId) && isText(storeId) && isPositive(lockVersion));
    assertBinding({ provider: lock.provider, mode: lock.mode, merchantAccountId: lock.merchantAccountId });
    let payment: CurrentPaymentRequest;
    try {
      const valid = validatePaymentRequest(lock.payment as CurrentPaymentRequest);
      if (!isCurrentPaymentRequest(valid)) return refuse("BAD_REQUEST");
      payment = valid;
    } catch {
      return refuse("BAD_REQUEST");
    }
    const startedAt = now();
    return {
      payment, successUrl, cancelUrl, startedAt,
      facts: {
        id: payment.attemptId, provider: account.provider, merchantAccountId: account.accountId, mode: account.mode,
        storeId, orderId, lockVersion, amountMinor: Number(payment.total.minor), currency: "USD",
        fingerprint: await sha256Hex(requestFingerprint(payment)),
        requestExpiresAt: Math.floor(startedAt / 1000) + PAGE_SECONDS, dueAt: startedAt + RETRY_MS,
      },
    };
  }

  const reversalResult = (op: ReversalOperationRecord, attemptId: string, extra: Partial<ReversalResult> = {}): ReversalResult => ({
    commandId: op.id, attemptId, reason: op.reason, events: [],
    outcome: op.status === "done" || op.status === "refused" || op.status === "review" ? op.status : "pending",
    ...extra,
  });

  const recordReversal = async (op: ReversalOperationRecord, attemptId: string): Promise<ReversalResult> => {
    const { amountMinor, currency, paymentId } = op;
    const providerOpId = op.providerOpId!;
    // Authorize.net gives a void no ID of its own: it is the payment itself, taken back before it settled.
    const operationType = providerOpId === paymentId ? "void" as const : op.operationType;
    const known = await savedRows(op);
    // Cancelling a payment that was only ever held gave no money back, because none was taken.
    if (operationType === "void" && !captureOf(known, paymentId)) return reversalResult(op, attemptId);
    const { events, conflict } = await record(op, [{ operationType, providerOpId, amountMinor, currency }], known);
    return reversalResult(op, attemptId, conflict ? { outcome: "review", reason: "ledger_conflict" } : { events });
  };

  /** Take a claimed operation one step further. One that another call finished meanwhile is only told again. */
  const advance = (held: ReversalOperationRecord, attempt: DirectAttemptRecord, work: ReversalWork) =>
    holding(operations, held, async () => {
      if (held.status !== "done" && held.status !== "refused" && held.status !== "review") return work(held, attempt);
      // Not only given back: a finished one must never come up again.
      await rescheduleDue(operations, held, null, now());
      return held.status === "done" ? recordReversal(held, attempt.id) : reversalResult(held, attempt.id);
    });

  /**
   * Take one `settlement/reverse` command as far as a claimed, unfinished
   * operation, and hand that to `work`. A finished command is only told again.
   */
  async function reverse(
    input: unknown,
    allowed: readonly DirectAttemptStatus[],
    newRef: (attempt: DirectAttemptRecord, commandId: string) => string | Promise<string>,
    work: ReversalWork,
  ): Promise<ReversalResult> {
    requireInput(isRecord(input));
    const { commandId, attemptId, amountMinor } = input;
    requireInput(isText(commandId, 200) && isText(attemptId) && isPositive(amountMinor));
    const attempt = await readAttempt(attemptId);
    assertBinding(attempt);
    const { paymentId, provider, merchantAccountId, mode, storeId, orderId, lockVersion, currency } = attempt;
    // A repeat is about the payment it was saved with, whatever became of the attempt since.
    let row = await operations.get(commandId);
    if (!row && (!allowed.includes(attempt.status) || !paymentId)) return refuse("NOT_PAID");
    requireInput(amountMinor <= attempt.amountMinor);
    if (row && (row.attemptId !== attemptId || !sameSettlement(row, { ...attempt, amountMinor }))) refuse("REQUEST_CHANGED");
    if (!row) {
      const saved = await createReversalOperation(operations, {
        id: commandId, attemptId, provider, merchantAccountId, mode, storeId, orderId, lockVersion, amountMinor, currency,
        operationType: refundType(amountMinor, attempt.amountMinor), paymentId: paymentId!, refundRef: await newRef(attempt, commandId), dueAt: now(),
      }, now());
      if (!saved.created && saved.conflict) refuse("REQUEST_CHANGED");
      row = saved.created ? saved.record : saved.existing;
    }
    if (row.status === "done") return recordReversal(row, attemptId);
    if (row.status === "refused" || row.status === "review") return reversalResult(row, attemptId);
    const held = await claim(operations, commandId);
    if (!held) return reversalResult(row, attemptId, { reason: "busy" });
    return advance(held, attempt, work);
  }

  /** Give the operation back with this progress, and say so. */
  async function settleReversal(held: ReversalOperationRecord, attemptId: string, dueAt: number | null, progress: Progress<ReversalOperationRecord>) {
    await rescheduleDue(operations, held, dueAt, now(), progress);
    return reversalResult({ ...held, ...progress }, attemptId);
  }

  async function completeReversal(held: ReversalOperationRecord, attemptId: string, providerOpId: string): Promise<ReversalResult> {
    const done = { status: "done", providerOpId, reason: null } as const;
    // The ledger row comes first: a crash in between only repeats it.
    const recorded = await recordReversal({ ...held, ...done }, attemptId);
    // This may have ended what the owner is told about a second payment, so the attempt is looked at again.
    await attempts.updateIf(attemptId, { where: { reason: "paid_twice", leaseUntil: { lt: now() } }, set: { dueAt: iso(now()) } });
    await rescheduleDue(operations, held, null, now(), done);
    return recorded;
  }

  return {
    attempts, operations, now, claim, holding, account, assertBinding, record, savedRows, ledgerId, captureOf, result, finish, readAttempt, reread, withoutProofs, readStart,
    reverse, advance, reversalResult, settleReversal, completeReversal,
  };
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
