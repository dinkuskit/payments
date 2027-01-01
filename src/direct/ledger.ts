import type { PluginContext, UpdateIfArgs, UpdateIfResult } from "emdash/plugin";
import { financialEventEvidence, settlementIdentity } from "./evidence.js";
import {
  DIRECT_ATTEMPT_FLOWS,
  DIRECT_ATTEMPT_STATUSES,
  REVERSAL_OPERATION_STATUSES,
  REVERSAL_OPERATION_TYPES,
  type CursorRecord,
  type DirectAttemptFlow,
  type DirectAttemptRecord,
  type DirectMode,
  type DirectProvider,
  type FinancialEventEvidence,
  type LeasedRecord,
  type ReversalOperationRecord,
  type ReversalOperationType,
  type SettlementIdentity,
  type SettlementLedgerRecord,
} from "./types.js";

/*
 * Plugin storage has no transaction across rows, so each write here is one
 * atomic statement and every step is safe to stop after.
 *
 * One rule holds for every collection: `compareAndSet(id, null, row)` creates a
 * row, and `updateIf` is the only way it changes afterwards. Whole-row writes
 * (`put`, or `compareAndSet` with a revision) could undo another worker's lease.
 *
 * `cursors` is the exception. Nobody leases a cursor: the schedule reads one with its
 * revision and saves it whole with `compareAndSet`, so the slower of two ticks loses its save.
 */

/** EmDash returns at most this many rows from one query. */
const PAGE = 100;
const MAX_PAGES = 3;
/** D1 takes 100 values in one query, some of which EmDash needs itself. */
export const QUERY_VALUES = 50;
/** EmDash allows a sandboxed request 30 calls, and a claim is only the start of the work. */
const MAX_CLAIM = 20;
/** EmDash's longest storage ID. */
const MAX_ID_LENGTH = 1024;

/** The part of EmDash's storage collection this module uses. */
export interface RowStore<T> {
  get(id: string): Promise<T | null>;
  /** One call, however many IDs. */
  getMany(ids: string[]): Promise<Map<string, T>>;
  compareAndSet(id: string, expectedRevision: null, data: T): Promise<{ applied: boolean }>;
  updateIf(id: string, args: UpdateIfArgs<T>): Promise<UpdateIfResult<T>>;
  query(options: {
    where: Record<string, string | { lte: string } | { gte: string } | { in: string[] }>;
    orderBy?: Record<string, "asc" | "desc">;
    limit: number;
    cursor?: string;
  }): Promise<{ items: Array<{ id: string; data: T }>; cursor?: string }>;
}

export interface CursorStore {
  getVersioned(id: string): Promise<{ value: CursorRecord; revision: string } | null>;
  compareAndSet(id: string, expectedRevision: string | null, data: CursorRecord): Promise<{ applied: boolean }>;
}

export interface DirectStorage {
  attempts: RowStore<DirectAttemptRecord>;
  ledger: RowStore<SettlementLedgerRecord>;
  operations: RowStore<ReversalOperationRecord>;
  cursors: CursorStore;
}

/** Give the manifest's collections their row types. */
export const directStorage = (storage: PluginContext["storage"]): DirectStorage => ({
  attempts: storage.attempts as RowStore<DirectAttemptRecord>,
  ledger: storage.ledger as RowStore<SettlementLedgerRecord>,
  operations: storage.operations as RowStore<ReversalOperationRecord>,
  cursors: storage.cursors as CursorStore,
});

export class DirectLedgerError extends Error {
  constructor(readonly code: "invalid_record" | "invalid_claim" | "duplicate_reference" | "row_missing") {
    super(code);
    this.name = "DirectLedgerError";
  }
}

export type CreateResult<T> =
  | { created: true; record: T }
  /** `conflict`: the saved row disagrees on the order or the money, so this is not a harmless repeat. */
  | { created: false; existing: T; conflict: boolean };

export const IDENTITY_FIELDS = [
  "provider", "merchantAccountId", "mode", "storeId", "orderId", "lockVersion", "amountMinor", "currency",
] as const satisfies ReadonlyArray<keyof SettlementIdentity>;

const hasText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isId = (value: unknown): value is string => hasText(value) && value.length <= MAX_ID_LENGTH;
export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
/** Epoch ms before the year 10000, after which ISO strings no longer sort by time. */
const isTime = (value: unknown): value is number => isCount(value) && value < 253_402_300_800_000;
export const iso = (time: number) => new Date(time).toISOString();

export const emptyAttemptFields = (id: string, invoiceRef: string, fingerprint: string, request: string, requestExpiresAt: number) => ({
  id, invoiceRef, fingerprint, request, requestExpiresAt,
  sentAt: null, sessionId: null, sessionUrl: null, sessionCreatedAt: null, sessionExpiresAt: null, paymentId: null,
});

function requireRecord(valid: boolean): asserts valid {
  if (!valid) throw new DirectLedgerError("invalid_record");
}

/**
 * Checked on attempts and reversals as well as ledger rows, so facts the ledger
 * could not record are refused before money moves.
 */
function checkedIdentity(facts: SettlementIdentity): SettlementIdentity {
  const identity = settlementIdentity(facts);
  // A colon here could make two different ledger events share one ID.
  requireRecord(!identity.merchantAccountId.includes(":"));
  return identity;
}

/** Money this plugin will ask a provider to move: a positive USD amount. */
function chargeIdentity(facts: SettlementIdentity): SettlementIdentity {
  const identity = checkedIdentity(facts);
  requireRecord(identity.currency === "USD" && identity.amountMinor > 0);
  return identity;
}

export function newLease(dueAt: number, now: number): LeasedRecord {
  requireRecord(isTime(dueAt) && isTime(now));
  const at = iso(now);
  return { dueAt: iso(dueAt), leaseUntil: 0, leaseOwner: null, attempts: 0, createdAt: at, updatedAt: at };
}

/**
 * Create-only. A repeat returns the saved row and never overwrites it. The
 * caller must go on with the saved row's reference, not the one it just made up.
 *
 * A repeat of a row with a unique reference can break both the ID and the
 * reference constraint, and the database may report either, so an error is
 * settled by reading back what was saved.
 */
async function createOnce<T extends { id: string }>(
  rows: RowStore<T>,
  record: T,
  facts: ReadonlyArray<keyof T & string>,
  uniqueField?: keyof T & string,
): Promise<CreateResult<T>> {
  const repeat = (existing: T): CreateResult<T> =>
    ({ created: false, existing, conflict: facts.some(field => existing[field] !== record[field]) });
  try {
    if ((await rows.compareAndSet(record.id, null, record)).applied) return { created: true, record };
  } catch (error) {
    const existing = await rows.get(record.id);
    if (existing) return repeat(existing);
    if (uniqueField) {
      const holder = await rows.query({ where: { [uniqueField]: String(record[uniqueField]) }, limit: 1 });
      if (holder.items.length > 0) throw new DirectLedgerError("duplicate_reference");
    }
    throw error;
  }
  const existing = await rows.get(record.id);
  if (!existing) throw new DirectLedgerError("row_missing");
  return repeat(existing);
}

export interface NewAttempt extends SettlementIdentity {
  id: string;
  invoiceRef: string;
  fingerprint: string;
  request: string;
  /** Unix seconds. */
  requestExpiresAt: number;
  /** Epoch ms of the first check with the provider. */
  dueAt: number;
  /** Optional flow selector (`accept_ui` for AcceptUI.js SAQ-A lightbox attempts). */
  flow?: DirectAttemptFlow;
}

/** Save an attempt before asking the provider for anything. Throws `duplicate_reference` if another attempt has its `invoiceRef`. */
export async function createAttempt(
  attempts: RowStore<DirectAttemptRecord>,
  facts: NewAttempt,
  now: number,
): Promise<CreateResult<DirectAttemptRecord>> {
  const { id, invoiceRef, fingerprint, request, requestExpiresAt, dueAt, flow } = facts;
  requireRecord(isId(id) && hasText(invoiceRef) && hasText(fingerprint) && hasText(request) && isCount(requestExpiresAt));
  requireRecord(flow === undefined || DIRECT_ATTEMPT_FLOWS.includes(flow));
  const record: DirectAttemptRecord = {
    ...chargeIdentity(facts), ...newLease(dueAt, now), ...emptyAttemptFields(id, invoiceRef, fingerprint, request, requestExpiresAt),
    ...(flow ? { flow } : {}), status: "creating", reason: null,
  };
  return createOnce(attempts, record, [...IDENTITY_FIELDS, "fingerprint"], "invoiceRef");
}

export interface NewReversalOperation extends SettlementIdentity {
  /** The command ID, so repeating a command finds the same reversal. */
  id: string;
  attemptId: string;
  operationType: ReversalOperationType;
  paymentId: string;
  refundRef: string;
  dueAt: number;
}

/** Save the intent to refund or void before calling the provider. Throws `duplicate_reference` if another reversal has its `refundRef`. */
export async function createReversalOperation(
  operations: RowStore<ReversalOperationRecord>,
  facts: NewReversalOperation,
  now: number,
): Promise<CreateResult<ReversalOperationRecord>> {
  const { id, attemptId, operationType, paymentId, refundRef, dueAt } = facts;
  requireRecord(
    isId(id) && isId(attemptId) && hasText(paymentId) && hasText(refundRef) && REVERSAL_OPERATION_TYPES.includes(operationType),
  );
  const record: ReversalOperationRecord = {
    ...chargeIdentity(facts), ...newLease(dueAt, now), id, attemptId, operationType, paymentId, refundRef,
    status: "intent", providerOpId: null, sentAt: null, reason: null,
  };
  return createOnce(operations, record, [...IDENTITY_FIELDS, "attemptId", "operationType", "paymentId"], "refundRef");
}

export const ledgerEventId = ({ provider, merchantAccountId, mode, operationType, providerOpId }: FinancialEventEvidence) =>
  `${provider}:${merchantAccountId}:${mode}:${operationType}:${providerOpId}`;

export type LedgerFacts = FinancialEventEvidence & {
  /** Epoch ms this plugin first saw the event. */
  observedAt: number;
};

/**
 * The only place a ledger row is made. Returns, webhooks, reversals and the
 * reconciler all describe an event through here: two builders that described
 * one event differently would leave a row that never settles.
 */
export function buildLedgerRecord(facts: LedgerFacts): SettlementLedgerRecord {
  checkedIdentity(facts);
  const evidence = financialEventEvidence(facts);
  const id = ledgerEventId(evidence);
  requireRecord(isId(id));
  return {
    ...evidence,
    ...newLease(facts.observedAt, facts.observedAt),
    id,
    ackedAt: null,
  };
}

/** Record a provider-confirmed event once, however many times it is seen. */
export async function insertLedgerEvent(
  ledger: RowStore<SettlementLedgerRecord>,
  facts: LedgerFacts,
): Promise<CreateResult<SettlementLedgerRecord>> {
  return createOnce(ledger, buildLedgerRecord(facts), IDENTITY_FIELDS);
}

export interface ClaimOptions {
  now: number;
  /** Most rows to claim, 1 to 20. Costs at most this many writes, plus one query (three if leased rows crowd the front). */
  limit: number;
  leaseMs: number;
  leaseOwner: string;
}
/** Rows only passed on to someone else: each is due again at `again(row)` in case that fails, and nobody holds it meanwhile. */
type HandOut<T> = Pick<ClaimOptions, "now" | "limit"> & { again: (row: T) => number };

function newClaim({ now, leaseMs, leaseOwner }: Omit<ClaimOptions, "limit">): Partial<LeasedRecord> {
  if (!isTime(now) || !isCount(leaseMs) || !isTime(now + leaseMs) || !hasText(leaseOwner)) {
    throw new DirectLedgerError("invalid_claim");
  }
  return { leaseUntil: now + leaseMs, leaseOwner, updatedAt: iso(now) };
}

/**
 * Lease up to `limit` due rows, oldest first. Another worker's live lease is
 * never taken. A worker can crash after its provider or Commerce call, so the
 * same work can be claimed again: whatever it does must be safe to repeat.
 */
async function claimDue<T extends LeasedRecord>(rows: RowStore<T>, options: ClaimOptions | HandOut<T>): Promise<T[]> {
  const { now, limit } = options;
  if (!isCount(limit) || limit > MAX_CLAIM) throw new DirectLedgerError("invalid_claim");
  const lease = "again" in options ? null : newClaim(options);
  const change = (row: T): Partial<LeasedRecord> => lease ?? { ...unleased(now), dueAt: iso((options as HandOut<T>).again(row)) };
  // Leased rows stay due, so read past them: they must not hide the unleased rows behind.
  const due = { dueAt: { lte: iso(now) } };
  const free: Array<{ id: string; data: T }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && free.length < limit; page += 1) {
    const found = await rows.query({ where: due, orderBy: { dueAt: "asc" }, limit: PAGE, ...(cursor ? { cursor } : {}) });
    free.push(...found.items.filter(item => item.data.leaseUntil < now));
    cursor = found.cursor;
    if (!cursor) break;
  }
  const claimed: T[] = [];
  for (const { id, data } of free.slice(0, limit)) {
    try {
      const result = await rows.updateIf(id, {
        where: { ...due, leaseUntil: { lt: now } },
        set: change(data) as Partial<T>,
        delta: { attempts: { inc: 1 } } as UpdateIfArgs<T>["delta"],
      });
      if (result.applied) claimed.push(result.data);
    } catch (error) {
      // Rows already leased would sit idle until expiry if the caller never saw them.
      if (claimed.length === 0) throw error;
      break;
    }
  }
  return claimed;
}

export const claimDueAttempts = (attempts: RowStore<DirectAttemptRecord>, options: ClaimOptions) =>
  claimDue(attempts, options);
export const claimDueLedgerEvents = (ledger: RowStore<SettlementLedgerRecord>, options: ClaimOptions | HandOut<SettlementLedgerRecord>) =>
  claimDue(ledger, options);
export const claimDueOperations = (operations: RowStore<ReversalOperationRecord>, options: ClaimOptions) =>
  claimDue(operations, options);

/**
 * Lease one named row, due or not, for work someone asked for by its ID. Null
 * when it does not exist or another worker's lease is live. One write.
 */
export async function claimById<T extends LeasedRecord>(
  rows: RowStore<T>,
  id: string,
  options: Omit<ClaimOptions, "limit">,
  where: { ackedAt?: null } = {},
): Promise<T | null> {
  const lease = newClaim(options);
  requireRecord(isId(id));
  const result = await rows.updateIf(id, {
    where: { ...where, leaseUntil: { lt: options.now } },
    set: lease as Partial<T>,
    delta: { attempts: { inc: 1 } } as UpdateIfArgs<T>["delta"],
  });
  return result.applied ? result.data : null;
}

/** True when both rows say the same about the order and the money. */
export const sameSettlement = (a: SettlementIdentity, b: SettlementIdentity): boolean =>
  IDENTITY_FIELDS.every(field => a[field] === b[field]);

/** A row as returned by a claim. */
export type HeldLease = Pick<LeasedRecord, "leaseOwner" | "attempts"> & { id: string };

/**
 * Write only while this exact claim is still on the row. Every claim raises
 * `attempts`, so matching it as well as the owner stops a stale worker even when
 * owner names are reused. Finishing work on an expired lease is fine until
 * someone takes it over; starting more is not, so `saveProgress` checks the time.
 */
async function writeHeld<T extends LeasedRecord>(
  rows: RowStore<T>,
  held: HeldLease,
  set: Partial<T>,
  where: { ackedAt?: null; leaseUntil?: { gte: number } } = {},
): Promise<boolean> {
  const { id, leaseOwner, attempts } = held;
  if (!hasText(leaseOwner) || !isCount(attempts)) return false;
  return (await rows.updateIf(id, { where: { ...where, leaseOwner, attempts }, set })).applied;
}

const unleased = (now: number): Partial<LeasedRecord> => {
  requireRecord(isTime(now));
  return { leaseUntil: 0, leaseOwner: null, updatedAt: iso(now) };
};

/** What a worker may change on a row it holds. Order and money facts never change. */
export type Progress<T> =
  T extends ReversalOperationRecord ? Partial<Pick<ReversalOperationRecord, "status" | "providerOpId" | "sentAt" | "uncapturedHold" | "externalSettled" | "paidTwiceWake" | "reason">>
  : T extends DirectAttemptRecord ? Partial<Pick<DirectAttemptRecord,
      "status" | "paymentId" | "sentAt" | "sessionId" | "sessionUrl" | "sessionCreatedAt" | "sessionExpiresAt" | "scannedTo" | "cancelRequested" | "flow" | "inFlightSubmission" | "continuation" | "reason">>
  : Record<string, never>;

type FieldChecks = Record<string, (value: unknown) => boolean>;
const isTextOrNull = (value: unknown) => value === null || hasText(value);
const isStatusIn = (statuses: readonly string[]) => (value: unknown) => hasText(value) && statuses.includes(value);
const isCountOrNull = (value: unknown) => value === null || isCount(value);
const isSubmissionOrNull = (value: unknown) => value === null || (
  typeof value === "object" && hasText((value as { id?: unknown }).id) && hasText((value as { sentAt?: unknown }).sentAt) &&
  ((value as { idempotencyKey?: unknown }).idempotencyKey === undefined || hasText((value as { idempotencyKey?: unknown }).idempotencyKey))
);
const isContinuationOrNull = (value: unknown) => value === null || (
  typeof value === "object" && !Array.isArray(value) &&
  isStatusIn(["session", "lookup", "facts", "order_scan"])((value as { phase?: unknown }).phase)
);
const isBool = (value: unknown) => typeof value === "boolean";
const ATTEMPT_PROGRESS: FieldChecks = {
  status: isStatusIn(DIRECT_ATTEMPT_STATUSES), paymentId: isTextOrNull, sentAt: isTextOrNull, sessionId: isTextOrNull,
  sessionUrl: isTextOrNull, sessionCreatedAt: isCountOrNull, sessionExpiresAt: isCountOrNull, scannedTo: isCount,
  cancelRequested: isBool, flow: isStatusIn(DIRECT_ATTEMPT_FLOWS), inFlightSubmission: isSubmissionOrNull, continuation: isContinuationOrNull,
  reason: isTextOrNull,
};

/**
 * Account-scoped check for open attempts, reversal operations, or unacked ledger
 * rows matching `{ provider, merchantAccountId, mode }` with `dueAt <= "9999"`.
 */
export async function unfinishedWorkFor(
  storage: Pick<DirectStorage, "attempts" | "operations" | "ledger">,
  identity?: { provider: DirectProvider; merchantAccountId: string; mode: DirectMode },
): Promise<boolean> {
  const matches = (row: SettlementIdentity) => !identity ||
    (row.provider === identity.provider && row.merchantAccountId === identity.merchantAccountId && row.mode === identity.mode);
  for (const rows of [storage.attempts, storage.operations, storage.ledger] as Array<RowStore<SettlementIdentity & LeasedRecord>>) {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const { items, cursor: next } = await rows.query({ where: { dueAt: { lte: "9999" } }, limit: identity ? PAGE : 1, ...(cursor ? { cursor } : {}) });
      if (items.some(({ data }) => matches(data))) return true;
      cursor = next;
      if (!cursor) break;
    }
    // Fail closed: if rows remain past the bounded scan window, treat the account as still having unfinished work.
    if (cursor && identity) return true;
  }
  return false;
}
const REVERSAL_PROGRESS: FieldChecks = {
  status: isStatusIn(REVERSAL_OPERATION_STATUSES), providerOpId: isTextOrNull, sentAt: isTextOrNull,
  uncapturedHold: isBool, externalSettled: isBool,
  paidTwiceWake: value => value === null || isStatusIn(["pending", "done"])(value),
  reason: isTextOrNull,
};

/**
 * TypeScript lets a whole row, or another collection's fields, pass as progress.
 * Writing those would undo the lease or change order and money facts, so the
 * claimed row's own kind decides what may change. Ledger rows have no progress.
 */
function checkedProgress<T>(held: HeldLease, progress: Progress<T>): Progress<T> {
  const checks = "refundRef" in held ? REVERSAL_PROGRESS : "invoiceRef" in held ? ATTEMPT_PROGRESS : {};
  requireRecord(typeof progress === "object" && progress !== null);
  // EmDash leaves a field unchanged when its new value is undefined.
  requireRecord(Object.entries(progress).every(([field, value]) =>
    Object.hasOwn(checks, field) && (value === undefined || checks[field](value))));
  return progress;
}

/**
 * Save progress and renew the lease for `leaseMs`, such as `sending` before a
 * refund call. False if the lease ran out or was lost: do not make the call.
 */
export async function saveProgress<T extends DirectAttemptRecord | ReversalOperationRecord>(
  rows: RowStore<T>,
  held: T,
  progress: Progress<T>,
  { now, leaseMs }: Pick<ClaimOptions, "now" | "leaseMs">,
): Promise<boolean> {
  requireRecord(isTime(now) && isCount(leaseMs) && isTime(now + leaseMs));
  const next: Partial<LeasedRecord> = { ...checkedProgress(held, progress), leaseUntil: now + leaseMs, updatedAt: iso(now) };
  return writeHeld(rows, held, next as Partial<T>, { leaseUntil: { gte: now } });
}

/** Give the row back, still due. False if the lease was lost. */
export async function releaseLease<T extends LeasedRecord>(
  rows: RowStore<T>,
  held: HeldLease,
  now: number,
): Promise<boolean> {
  return writeHeld(rows, held, unleased(now) as Partial<T>);
}

/**
 * Give the row back, due again at `dueAt`, or never when null, with its final
 * progress in the same write. Progress needs the claimed row itself as `held`.
 * False if the lease was lost.
 */
export async function rescheduleDue<T extends LeasedRecord>(
  rows: RowStore<T>,
  held: HeldLease,
  dueAt: number | null,
  now: number,
  progress: Progress<T> = {} as Progress<T>,
): Promise<boolean> {
  requireRecord(dueAt === null || isTime(dueAt));
  const next: Partial<LeasedRecord> = { ...checkedProgress(held, progress), ...unleased(now), dueAt: dueAt === null ? null : iso(dueAt) };
  return writeHeld(rows, held, next as Partial<T>);
}

/**
 * Mark an event as recorded by Commerce. True if it is acknowledged, including by
 * an earlier call; false if the lease was lost first, so its new owner will deliver it.
 */
export async function acknowledgeLedgerEvent(
  ledger: RowStore<SettlementLedgerRecord>,
  held: HeldLease,
  now: number,
): Promise<boolean> {
  const done: Partial<SettlementLedgerRecord> = {
    ...unleased(now), dueAt: null, ackedAt: iso(now),
  };
  if (await writeHeld(ledger, held, done, { ackedAt: null })) return true;
  return hasText((await ledger.get(held.id))?.ackedAt);
}

export const saveCursor = (cursors: CursorStore, key: string, rev: string | null, data: unknown, now: number) =>
  cursors.compareAndSet(key, rev, { value: typeof data === "string" ? data : JSON.stringify(data), updatedAt: iso(now) });
