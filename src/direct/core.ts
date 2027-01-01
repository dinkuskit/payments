import { validatePaymentRequest } from "../checkout/sessions.js";
import { isCurrentPaymentRequest, type CurrentPaymentRequest } from "../commerce/checkout-port.js";
import { createBudget, rethrowBudget, type Budget } from "./budget.js";
import { financialEventEvidence, settlementIdentity, signFinancialEvent } from "./evidence.js";
import { sha256Hex } from "./keys.js";
import {
  acknowledgeLedgerEvent, buildLedgerRecord, claimById, createReversalOperation, emptyAttemptFields, IDENTITY_FIELDS, insertLedgerEvent, isCount, iso, newLease, QUERY_VALUES,
  releaseLease, rescheduleDue, sameSettlement, saveCursor, saveProgress, type CreateResult, type DirectStorage, type LedgerFacts, type Progress, type RowStore,
} from "./ledger.js";
export { isCount as isPositive, iso };
import { isRecord } from "./stripe.js";
import type {
  DirectAttemptRecord, DirectAttemptStatus, DirectMode, DirectProvider, FinancialEventEvidence, FinancialOperationType,
  HostProofKeyRing, LeasedRecord, OrderScanState, PendingFact, ReversalOperationRecord, SettlementIdentity,
  SettlementLedgerRecord, SignedFinancialProof,
} from "./types.js";

export const LEASE_MS = 35_000;
export const RETRY_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;
export const backoff = (attempts: number) => Math.min(RETRY_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 6), HOUR_MS);
export const PAGE_SECONDS = 1845;
const MAX_INSERTS = 2;
const MAX_VOID_CAPTURE_ATTEMPTS = 5;
export const MAX_ACKS = 8;
export const LEDGER_KINDS = ["capture", "void", "full_refund", "partial_refund", "dispute_opened", "dispute_won"] as const;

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
  acknowledged: boolean;
  evidence: FinancialEventEvidence;
  proof: SignedFinancialProof;
}

export const signEvent = async (row: SettlementLedgerRecord, ring: HostProofKeyRing): Promise<SignedEvent> => {
  const evidence = financialEventEvidence(row);
  return { ledgerId: row.id, acknowledged: row.ackedAt !== null, evidence, proof: await signFinancialEvent(evidence, ring) };
};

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
  outcome: "open" | "paid" | "expired-unpaid" | "not-created" | "review" | "unknown";
  session: AttemptSession | null;
  reason: string | null;
  more: boolean;
  events: SignedEvent[];
}

export interface ReversalResult {
  commandId: string;
  attemptId: string;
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

export type ResolvedKey = SettlementLedgerRecord | "absent" | "unresolved" | "conflict";

export interface OrderTotals {
  complete: boolean;
  captures: number;
  kept: number;
  conflict: boolean;
  scan: OrderScanState;
}

export const afterItsBeginning = ({ operationType }: Pick<Fact, "operationType">) => Number(operationType === "dispute_lost");
export const MAX_ATTEMPT_ID = 500;
export const isText = (value: unknown, max = MAX_ATTEMPT_ID): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
export const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
};
export const isSafeText = (value: unknown, max = MAX_ATTEMPT_ID): value is string => isText(value, max) && !hasControlChars(value);
export const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false;
  const p = Object.getPrototypeOf(value);
  return p === Object.prototype || p === null;
};
export const SETTLEMENT_PROTOCOL_VERSION = 1 as const;
export const SETTLEMENT_CAPABILITIES_SCHEMA = "dinkuskit.payments.settlement-capabilities/v1" as const;
export const CANCEL_TOMBSTONE_SCHEMA = "dinkuskit.payments.cancel-tombstone/v1" as const;
export function settlementCapabilities(input: unknown) {
  const base = {
    protocolVersion: SETTLEMENT_PROTOCOL_VERSION,
    schema: SETTLEMENT_CAPABILITIES_SCHEMA,
    tombstoneSchema: CANCEL_TOMBSTONE_SCHEMA,
  } as const;
  if (input !== undefined) {
    requireInput(isPlainRecord(input));
    for (const [k, v] of Object.entries(input)) {
      requireInput(Object.hasOwn(base, k));
      if (v !== undefined && v !== base[k as keyof typeof base]) refuse("PROTOCOL_VERSION_MISMATCH");
    }
  }
  return {
    ok: true as const,
    ...base,
    capabilities: {
      preCreationCancelTombstone: true as const,
      idempotentCancelTombstone: true as const,
      submitTotalVerification: true as const,
      submitIdempotencyValidation: true as const,
      terminalUnpaidOutcomes: ["expired-unpaid", "not-created"] as const,
    },
  };
}
const isPositive = isCount;

export const tombstoneResult = (row: DirectAttemptRecord): AttemptResult => ({
  attemptId: row.id, orderId: row.orderId, lockVersion: row.lockVersion,
  outcome: "not-created", session: null, reason: row.reason, more: false, events: [],
});

const assertTombstoneMeta = (row: DirectAttemptRecord, orderId?: string, lockVersion?: number) => {
  const bound = row.tombstoneBound ?? 0;
  if (((bound & 1) && orderId && orderId !== row.orderId) ||
      ((bound & 2) && lockVersion && lockVersion !== row.lockVersion)) {
    refuse("ATTEMPT_MISMATCH");
  }
  return bound;
};

export async function cancelPreCreationTombstone(
  attempts: RowStore<DirectAttemptRecord>,
  attemptId: unknown,
  meta: unknown,
  account: { provider: DirectProvider; mode: DirectMode; merchantAccountId: string },
  now = Date.now,
): Promise<
  | { kind: "tombstone"; result: AttemptResult & { cancelOutcome: "not-created" } }
  | { kind: "attempt"; row: DirectAttemptRecord; orderId?: string; lockVersion?: number }
> {
  requireInput(isSafeText(attemptId, MAX_ATTEMPT_ID));
  const s200 = (v: unknown): v is string => isSafeText(v, 200);
  const m = meta === undefined ? undefined : (requireInput(isPlainRecord(meta)), meta);
  if (m) {
    requireInput([m.idempotencyKey, m.orderId, m.storeId].every(v => v === undefined || s200(v)) &&
      (m.lockVersion === undefined || isPositive(m.lockVersion)));
  }
  const orderId = m?.orderId as string | undefined;
  const lockVersion = m?.lockVersion as number | undefined;
  const storeId = m?.storeId as string | undefined;
  let row = await attempts.get(attemptId);
  if (!row) {
    const t = now(), tombstone: DirectAttemptRecord = {
      ...account,
      storeId: storeId ?? "tombstone", orderId: orderId ?? attemptId.slice(0, 200), lockVersion: lockVersion ?? 1,
      amountMinor: 1, currency: "USD", ...newLease(t, t), dueAt: null,
      ...emptyAttemptFields(attemptId, `tombstone:${await sha256Hex(attemptId)}`, "tombstone", "tombstone", Math.floor(t / 1000)),
      cancelRequested: true, cancelTombstone: true, tombstoneBound: (orderId ? 1 : 0) | (lockVersion ? 2 : 0),
      status: "not_created", reason: "cancelled_before_create",
    };
    let applied = false;
    try { ({ applied } = await attempts.compareAndSet(attemptId, null, tombstone)); } catch (error) { rethrowBudget(error); }
    row = applied ? tombstone : await attempts.get(attemptId) ?? refuse("SETTLEMENT_UNAVAILABLE");
  }
  if (!row.cancelTombstone) return { kind: "attempt", row, orderId, lockVersion };
  for (let tries = 0; tries < 2; tries += 1) {
    const bound = assertTombstoneMeta(row, orderId, lockVersion);
    const nextBound = bound | (orderId ? 1 : 0) | (lockVersion ? 2 : 0);
    if (nextBound === bound) break;
    const updated = await attempts.updateIf(row.id, {
      where: { cancelTombstone: true, tombstoneBound: bound },
      set: {
        ...(orderId && !(bound & 1) ? { orderId } : {}),
        ...(lockVersion && !(bound & 2) ? { lockVersion } : {}),
        tombstoneBound: nextBound, updatedAt: iso(now()),
      },
    });
    if (updated.applied) { row = updated.data; break; }
    row = await attempts.get(attemptId) ?? refuse("SETTLEMENT_UNAVAILABLE");
  }
  return { kind: "tombstone", result: { ...tombstoneResult(row), cancelOutcome: "not-created" } };
}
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
  budget?: Budget;
  now?: () => number;
  newId?: () => string;
  onFailure?: (code: string) => void;
}

type ReversalWork = (held: ReversalOperationRecord, attempt: DirectAttemptRecord) => Promise<ReversalResult>;

export function createDirectCore(
  options: CoreOptions,
  account: { provider: DirectProvider; mode: DirectMode; accountId: string },
  sessionOf: (row: DirectAttemptRecord) => AttemptSession | null,
) {
  const { ring } = options;
  const budget = options.budget ?? createBudget(options.now);
  const { attempts, ledger, operations, cursors } = options.budget ? options.storage : budget.storage(options.storage);
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());

  const claim = <T extends LeasedRecord>(rows: RowStore<T>, id: string) =>
    claimById(rows, id, { now: now(), leaseMs: LEASE_MS, leaseOwner: newId() });
  const saveHeld = <T extends DirectAttemptRecord | ReversalOperationRecord>(rows: RowStore<T>, held: T, progress: Progress<T>) =>
    saveProgress(rows, held, progress, { now: now(), leaseMs: LEASE_MS });

  async function holding<T extends LeasedRecord & { id: string }, R>(rows: RowStore<T>, held: T | null, work: () => Promise<R>): Promise<R> {
    try { return await work(); } catch (error) {
      if (held) await releaseLease(rows, held, now()).catch(() => false);
      throw error;
    }
  }

  const isOurs = (row: { provider: unknown; mode: unknown; merchantAccountId: unknown }) =>
    row.provider === account.provider && row.mode === account.mode && row.merchantAccountId === account.accountId;
  function assertBinding(row: { provider: unknown; mode: unknown; merchantAccountId: unknown }): void {
    if (!isOurs(row)) refuse("ACCOUNT_MISMATCH");
  }

  const ledgerId = (operationType: FinancialOperationType, providerOpId: string) =>
    `${account.provider}:${account.accountId}:${account.mode}:${operationType}:${providerOpId}`;
  const sameId = (a: SettlementIdentity, b: SettlementIdentity) => IDENTITY_FIELDS.every(f => f === "amountMinor" || a[f] === b[f]);
  const validKey = (saved: SettlementLedgerRecord, idObj: SettlementIdentity, op: FinancialOperationType, opId: string) =>
    sameId(saved, idObj) && saved.operationType === op && saved.providerOpId === opId && saved.id === ledgerId(op, opId);

  type Known = Map<string, SettlementLedgerRecord>;

  async function resolveKeys(
    identity: SettlementIdentity,
    candidates: ReadonlyArray<{ operationType: FinancialOperationType; providerOpId: string }>,
    known: Known = new Map(),
    reserve = 0,
  ): Promise<Map<string, ResolvedKey>> {
    const out = new Map<string, ResolvedKey>(), need: Array<[string, FinancialOperationType, string]> = [];
    for (const { operationType: op, providerOpId: pId } of candidates) {
      const id = ledgerId(op, pId);
      if (out.has(id)) continue;
      const c = known.get(id);
      if (c) out.set(id, validKey(c, identity, op, pId) ? c : "conflict");
      else { out.set(id, "unresolved"); need.push([id, op, pId]); }
    }
    for (let i = 0; i < need.length && budget.room(1 + reserve); i += QUERY_VALUES) {
      const chunk = need.slice(i, i + QUERY_VALUES), got = await ledger.getMany(chunk.map(x => x[0]));
      for (const [id, op, pId] of chunk) {
        const s = got.get(id);
        out.set(id, !s ? "absent" : validKey(s, identity, op, pId) ? (known.set(id, s), s) : "conflict");
      }
    }
    return out;
  }

  const captureOf = (known: Known, paymentId: string) => known.get(ledgerId("capture", paymentId));
  const tally = (t: { n: number; k: number }, { operationType: o, amountMinor: a }: SettlementLedgerRecord) => {
    if (o === "capture") t.n += 1;
    t.k += o === "capture" || o === "dispute_won" ? a : o === "dispute_lost" ? 0 : -a;
  };
  const orderEpoch = async (row: SettlementIdentity, mode: 0 | 1 | 2 = 0, reserve = 0): Promise<string | null> => {
    if (!cursors?.getVersioned) return null;
    const key = `ord:${row.provider}:${row.merchantAccountId}:${row.mode}:${row.orderId}`;
    for (let tries = 0; tries < 2; tries += 1) {
      if (!budget.room((mode ? 2 : 1) + reserve)) return null;
      const cur = await cursors.getVersioned(key).catch(() => null);
      if (mode === 0 || (mode === 1 && !cur)) return cur?.value.value ?? null;
      const next = String((Number(cur?.value.value) || 0) + 1);
      if ((await saveCursor(cursors, key, cur?.revision ?? null, next, now()).catch(() => ({ applied: false }))).applied) return next;
    }
    return null;
  };

  async function scanOrder(row: SettlementIdentity, prior: OrderScanState | null | undefined, localRows: SettlementLedgerRecord[], reserve: number) {
    const resumed = Boolean(prior && !prior.d);
    let scan: OrderScanState = resumed ? { ...prior! } : { c: null, n: 0, k: 0, d: false, e: null };
    const localById = new Map(localRows.map(item => [item.id, item])), extra: SettlementLedgerRecord[] = [], seen = new Set<string>();
    const reset = (e: string | null) => { scan = { c: null, n: 0, k: 0, d: false, e }; extra.length = 0; seen.clear(); };
    let canRun = true;
    if (resumed && cursors) {
      if (!budget.room(2 + reserve)) canRun = false;
      else { const ep = await orderEpoch(row, 0, reserve); if (ep !== (scan.e ?? null)) reset(ep); }
    }
    const needEp = () => (resumed || scan.e !== null) && Boolean(cursors);
    while (canRun && !scan.d && budget.room((needEp() ? 2 : 1) + reserve)) {
      const found = await ledger.query({ where: { orderId: row.orderId }, limit: 100, ...(scan.c ? { cursor: scan.c } : {}) });
      for (const { data: item } of found.items) {
        if (!sameId(item, row) || seen.has(item.id)) continue;
        seen.add(item.id);
        const local = localById.get(item.id);
        if (local) { if (!sameSettlement(item, local)) scan.x = true; }
        else extra.push(item);
        tally(scan, item);
      }
      if (!found.cursor) {
        if (needEp()) {
          const ep = await orderEpoch(row, 0, reserve);
          if (ep !== (scan.e ?? null)) { reset(ep); continue; }
        }
        scan.c = null; scan.d = true;
      } else if (!scan.e && cursors) {
        const ep = await orderEpoch(row, 2, reserve);
        reset(ep);
        if (!ep || !budget.room(2 + reserve)) break;
      } else scan.c = found.cursor;
    }
    return { extra, orderTotals: { complete: scan.d, captures: scan.n, kept: scan.k, conflict: Boolean(scan.x), scan } };
  }

  async function record(
    row: DirectAttemptRecord | ReversalOperationRecord, facts: Fact[], known: Known = new Map(), all = false,
    opts: { reserve?: number; orderScan?: OrderScanState | null } = {},
  ) {
    const reserve = opts.reserve ?? 1, todo = new Map<string, { fact: Fact; event: LedgerFacts; wanted: SettlementLedgerRecord }>();
    let conflict = false;
    for (const fact of facts) {
      const event = { ...settlementIdentity(row), ...fact, observedAt: now() + afterItsBeginning(fact) };
      const wanted = buildLedgerRecord(event), prev = todo.get(wanted.id);
      if (prev) { if (!sameSettlement(prev.wanted, wanted)) conflict = true; continue; }
      todo.set(wanted.id, { fact, event, wanted });
    }
    const resolved = await resolveKeys(row, [...todo.values()].map(c => c.fact), known, reserve);
    const rows: SettlementLedgerRecord[] = [], pendingFacts: PendingFact[] = [];
    let inserts = 0, more = false;
    for (const [id, { fact, event, wanted }] of todo) {
      const st = resolved.get(id)!;
      if (st === "conflict") { conflict = true; continue; }
      if (st === "unresolved") { more = true; pendingFacts.push(fact); continue; }
      if (st !== "absent") { if (sameSettlement(st, wanted)) rows.push(st); else conflict = true; continue; }
      if (inserts >= MAX_INSERTS || !budget.room(2 + (cursors ? 2 : 0) + reserve)) { more = true; pendingFacts.push(fact); continue; }
      const res = await insertLedgerEvent(ledger, event), saved = res.created ? res.record : res.existing;
      if (res.created || (!res.conflict && validKey(saved, row, fact.operationType, fact.providerOpId) && sameSettlement(saved, wanted))) {
        if (res.created) inserts += 1;
        known.set(id, saved); rows.push(saved);
      } else conflict = true;
    }
    if (inserts > 0 && cursors) await orderEpoch(row, 1, reserve);
    let orderTotals: OrderTotals | undefined;
    if (all) {
      const scanned = await scanOrder(row, opts.orderScan, rows, reserve);
      orderTotals = scanned.orderTotals; conflict ||= orderTotals.conflict;
      if (!orderTotals.complete) more = true;
      const told = new Set(rows.map(item => item.id));
      for (const item of scanned.extra) if (!told.has(item.id)) rows.push(item);
      const ord = (x: SettlementLedgerRecord) => `${x.createdAt} ${x.operationType}`;
      rows.sort((a, b) => (ord(a) < ord(b) ? -1 : 1));
    }
    return { events: await Promise.all(rows.map(item => signEvent(item, ring))), more, conflict, pendingFacts, orderTotals };
  }

  function result(row: DirectAttemptRecord, changes: Partial<AttemptResult> = {}): AttemptResult {
    const outcome = changes.outcome ?? ({
      creating: "unknown", held: "unknown", open: "open", paid: "paid", expired: "expired-unpaid",
      not_created: "not-created", review: "review",
    } as const)[row.status];
    return {
      attemptId: row.id, orderId: row.orderId, lockVersion: row.lockVersion,
      session: sessionOf(row), reason: row.reason, more: outcome === "unknown" || row.paymentId !== null, events: [], ...changes,
      outcome: outcome === "expired-unpaid" && !row.sessionUrl && row.flow !== "accept_ui" ? "not-created" : outcome,
    };
  }

  const finish = (held: DirectAttemptRecord, dueAt: number | null, progress: Progress<DirectAttemptRecord>) =>
    rescheduleDue(attempts, held, dueAt, now(), progress);
  const readAttempt = async (attemptId: unknown): Promise<DirectAttemptRecord> => {
    requireInput(isSafeText(attemptId, MAX_ATTEMPT_ID));
    return await attempts.get(attemptId) ?? refuse("UNKNOWN_ATTEMPT");
  };
  const reread = async (id: string): Promise<AttemptResult> => result(await readAttempt(id));
  const unk = (row: DirectAttemptRecord, reason: string | null = "busy", extra: Partial<AttemptResult> = {}) =>
    result(row, { outcome: "unknown", reason, more: true, ...extra });
  const defer = async (
    held: boolean, row: DirectAttemptRecord, reason: string | null, due = now() + RETRY_MS,
    set: Progress<DirectAttemptRecord> = {}, extra: Partial<AttemptResult> = {},
  ) => {
    if (held) await finish(row, due, row.status === "review" ? set : { reason, ...set });
    return unk(row, reason, extra);
  };
  const withoutProofs = (checked: AttemptResult): AttemptResult =>
    checked.events.length > 0 ? { ...checked, events: [], more: true } : checked;
  const scanCont = (ot?: OrderTotals) => ot && !ot.complete ? { phase: "order_scan" as const, orderScan: ot.scan } : null;
  const isClosed = (s: DirectAttemptStatus) => s === "expired" || s === "not_created";
  async function beginCancel<R extends AttemptResult & { cancelOutcome: "expired-unpaid" | "not-created" | "in_flight" | "held" | "paid-observed" }>(
    attemptId: unknown,
    onPaid: (held: DirectAttemptRecord) => Promise<AttemptResult>,
    onBusy: (held: DirectAttemptRecord) => Promise<AttemptResult> | AttemptResult,
    work: (fenced: DirectAttemptRecord) => Promise<R>,
    meta?: unknown,
  ): Promise<R> {
    const resolved = await cancelPreCreationTombstone(attempts, attemptId, meta, {
      provider: account.provider, mode: account.mode, merchantAccountId: account.accountId,
    }, now);
    if (resolved.kind === "tombstone") return resolved.result as R;
    const { row, orderId, lockVersion } = resolved;
    assertBinding(row);
    if ((orderId && orderId !== row.orderId) || (lockVersion && lockVersion !== row.lockVersion)) refuse("ATTEMPT_MISMATCH");
    const held = await claim(attempts, row.id);
    if (!held) return { ...unk(row), cancelOutcome: "in_flight" } as R;
    const cr = { cancelRequested: true };
    return holding(attempts, held, async () => {
      if (held.status === "paid") return { ...(await onPaid(held)), cancelOutcome: "paid-observed" } as R;
      if (isClosed(held.status)) {
        await finish(held, null, cr);
        const end = result({ ...held, ...cr });
        return { ...end, more: false, cancelOutcome: end.outcome } as R;
      }
      if (!await saveHeld(attempts, held, cr)) {
        return { ...(await onBusy(held)), cancelOutcome: "in_flight" } as R;
      }
      return work({ ...held, ...cr });
    });
  }

  async function readStart(input: unknown) {
    requireInput(isRecord(input) && isRecord(input.lock) && isStoreUrl(input.successUrl) && isStoreUrl(input.cancelUrl));
    const { lock, successUrl, cancelUrl } = input, { orderId, lockVersion, storeId } = lock;
    requireInput(isText(orderId) && isText(storeId) && isPositive(lockVersion));
    assertBinding(lock as unknown as SettlementIdentity);
    let payment: CurrentPaymentRequest;
    try {
      const valid = validatePaymentRequest(lock.payment as CurrentPaymentRequest);
      if (!isCurrentPaymentRequest(valid)) return refuse("BAD_REQUEST");
      payment = valid;
    } catch { return refuse("BAD_REQUEST"); }
    const startedAt = now();
    return {
      payment, successUrl, cancelUrl, startedAt,
      facts: {
        id: payment.attemptId, provider: account.provider, merchantAccountId: account.accountId, mode: account.mode,
        storeId, orderId, lockVersion, amountMinor: Number(payment.total.minor), currency: "USD",
        fingerprint: await sha256Hex(JSON.stringify(payment)),
        requestExpiresAt: Math.floor(startedAt / 1000) + PAGE_SECONDS, dueAt: startedAt + RETRY_MS,
      },
    };
  }

  const isTerm = (s: ReversalOperationRecord["status"]) => s === "done" || s === "refused" || s === "review";
  const reversalResult = (op: ReversalOperationRecord, attemptId: string, extra: Partial<ReversalResult> = {}): ReversalResult => ({
    commandId: op.id, attemptId, reason: op.reason, events: [], outcome: isTerm(op.status) ? op.status : "pending", ...extra,
  });

  const busy = (op: ReversalOperationRecord, id: string) => reversalResult(op, id, { outcome: "pending", reason: "busy" });
  const settleReversal = async (
    held: ReversalOperationRecord, attemptId: string, dueAt: number | null, progress: Progress<ReversalOperationRecord>,
    extra?: Partial<ReversalResult>,
  ) => await rescheduleDue(operations, held, dueAt, now(), progress)
    ? reversalResult({ ...held, ...progress }, attemptId, extra)
    : busy(held, attemptId);

  const deliverWake = async (id: string) => {
    const t = now(), due = iso(t);
    return budget.room(2) && ((await attempts.updateIf(id, { where: { leaseUntil: { lt: t } }, set: { dueAt: due } })).applied ||
      (budget.room(2) && await attempts.get(id).then(r => !r || (r.leaseUntil < t && (isClosed(r.status) || (r.dueAt !== null && r.dueAt <= due))))))
      ? "done" as const : "pending" as const;
  };

  async function finalizeReversal(op: ReversalOperationRecord, held: ReversalOperationRecord | null, attemptId: string): Promise<ReversalResult> {
    const providerOpId = op.providerOpId!, { paymentId, amountMinor, currency } = op;
    const operationType = providerOpId === paymentId ? "void" as const : op.operationType, known: Known = new Map();
    const fail = (outcome: "pending" | "review", reason: string, set?: Progress<ReversalOperationRecord>) => !held
      ? reversalResult(op, attemptId, { outcome, reason })
      : settleReversal(held, attemptId, outcome === "review" ? null : now() + (reason === "capture_pending" ? backoff(held.attempts) : RETRY_MS), { ...(set ?? {}), providerOpId, reason });
    const rev = (reason: string) => fail("review", reason, { status: "review", paidTwiceWake: null });
    let skip = false;
    if (operationType === "void") {
      if (!budget.room(held ? 3 : 2)) return fail("pending", "budget_spent");
      const cap = await ledger.get(ledgerId("capture", paymentId));
      if (!cap) {
        if (!op.uncapturedHold) return op.attempts >= MAX_VOID_CAPTURE_ATTEMPTS ? rev("capture_missing") : fail("pending", "capture_pending", { status: "waiting_settlement" });
        skip = true;
      } else if (!validKey(cap, op, "capture", paymentId) || cap.amountMinor !== amountMinor) return rev("ledger_conflict");
      else known.set(cap.id, cap);
    }
    const { events, conflict, more } = skip ? { events: [] as SignedEvent[], conflict: false, more: false }
      : await record(op, [{ operationType, providerOpId, amountMinor, currency }], known, false, { reserve: 1 });
    if (conflict) return rev("ledger_conflict");
    if (more || (!skip && !events.length)) return fail("pending", "budget_spent");
    if (!held) return reversalResult(op, attemptId, { events });
    const w = await deliverWake(attemptId);
    return settleReversal(held, attemptId, w === "done" ? null : now() + RETRY_MS, { status: "done", providerOpId, externalSettled: true, paidTwiceWake: w, reason: null }, { events });
  }

  const advance = (held: ReversalOperationRecord, attempt: DirectAttemptRecord, work: ReversalWork) =>
    holding(operations, held, async () => {
      if (!isTerm(held.status)) return work(held, attempt);
      const wake = held.status === "done" && held.paidTwiceWake === "pending" ? await deliverWake(attempt.id) : null;
      return !await rescheduleDue(operations, held, wake === "pending" ? now() + RETRY_MS : null, now(), wake ? { paidTwiceWake: wake } : {})
        ? busy(held, attempt.id) : held.status === "done" ? finalizeReversal(held, null, attempt.id) : reversalResult(held, attempt.id);
    });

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
    if (attempt.cancelTombstone) refuse("NOT_PAID");
    assertBinding(attempt);
    const { paymentId } = attempt;
    let row = await operations.get(commandId);
    if (!row && (!allowed.includes(attempt.status) || !paymentId)) return refuse("NOT_PAID");
    requireInput(amountMinor <= attempt.amountMinor);
    if (row && (row.attemptId !== attemptId || !sameSettlement(row, { ...attempt, amountMinor }))) refuse("REQUEST_CHANGED");
    if (!row) {
      const saved = await createReversalOperation(operations, {
        ...settlementIdentity(attempt), id: commandId, attemptId, amountMinor,
        operationType: refundType(amountMinor, attempt.amountMinor), paymentId: paymentId!, refundRef: await newRef(attempt, commandId), dueAt: now(),
      }, now());
      if (!saved.created && saved.conflict) refuse("REQUEST_CHANGED");
      row = saved.created ? saved.record : saved.existing;
    }
    if (row.status === "done") return finalizeReversal(row, null, attemptId);
    if (isTerm(row.status)) return reversalResult(row, attemptId);
    const held = await claim(operations, commandId);
    return held ? advance(held, attempt, work) : busy(row, attemptId);
  }

  async function completeReversal(held: ReversalOperationRecord, attemptId: string, providerOpId: string): Promise<ReversalResult> {
    if (held.status === "review" || held.status === "refused") return reversalResult(held, attemptId);
    const paidTwiceWake = held.paidTwiceWake ?? "pending", set = { providerOpId, externalSettled: true, paidTwiceWake, reason: null };
    return (await operations.updateIf(held.id, { where: { leaseOwner: held.leaseOwner, attempts: held.attempts }, set: { ...set, leaseUntil: now() + LEASE_MS, updatedAt: iso(now()) } })).applied
      ? finalizeReversal({ ...held, ...set }, held, attemptId) : busy(held, attemptId);
  }

  function resolveStartRow(saved: CreateResult<DirectAttemptRecord>, facts: { orderId: string; lockVersion: number }) {
    const row = saved.created ? saved.record : saved.existing;
    if (!saved.created) {
      if (row.cancelTombstone) {
        assertTombstoneMeta(row, facts.orderId, facts.lockVersion);
        return { row, fenced: result(row, { orderId: facts.orderId, lockVersion: facts.lockVersion, more: false }) };
      }
      assertBinding(row);
      if (saved.conflict) refuse("REQUEST_CHANGED");
    }
    return { row, fenced: null };
  }

  return {
    attempts, operations, ledger, cursors, budget, now, claim, holding, account, isOurs, assertBinding,
    trackFailure: (read: (error: unknown) => string) => (error: unknown): string => {
      const code = read(error);
      options.onFailure?.(code);
      return code;
    },
    resolveKeys, record, ledgerId, captureOf, result, unk, finish, defer, scanCont, beginCancel, readAttempt, reread, withoutProofs, readStart, resolveStartRow, saveHeld,
    reverse, advance, reversalResult, settleReversal, completeReversal,
  };
}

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
