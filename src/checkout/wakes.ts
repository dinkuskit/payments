import type { Mode } from "../hosted/connection.js";

export interface WakeContext {
  readonly eventId: string;
  readonly attemptId: string;
  readonly siteId: string;
  readonly bindingRef: string;
  readonly mode: Mode;
  readonly stripeAccountId?: string;
  readonly authorizeNetMerchantId?: string;
}

export interface CommercePaymentWake {
  readonly eventId: string;
  readonly attemptId: string;
  readonly bindingRef: string;
  readonly deliveryGeneration: number;
  readonly wokeAt: number;
}

export type ReconciliationResult = true | "reconciled" | false | "pending" | "unknown";

export class WakeError extends Error {}

export function assertWakeContext(context: WakeContext): void {
  if (!context || typeof context !== "object") throw new WakeError("invalid_wake_context");
  const hasStripe = Object.prototype.hasOwnProperty.call(context, "stripeAccountId");
  const hasAuthorizeNet = Object.prototype.hasOwnProperty.call(context, "authorizeNetMerchantId");
  if (hasStripe === hasAuthorizeNet) throw new WakeError("invalid_wake_context");
  const identityKey = hasStripe ? "stripeAccountId" : "authorizeNetMerchantId";
  const required = ["eventId", "attemptId", "siteId", "bindingRef", identityKey, "mode"];
  const keys = Object.keys(context);
  if (keys.length !== required.length || required.some(key => !Object.prototype.hasOwnProperty.call(context, key))) {
    throw new WakeError("invalid_wake_context");
  }
  if (!/^evt_[A-Za-z0-9]+$/.test(context.eventId)) throw new WakeError("invalid_event_id");
  for (const [name, value] of Object.entries(context)) {
    if (name !== "mode" && (typeof value !== "string" || value.length === 0 || value.length > 200)) {
      throw new WakeError("invalid_wake_context");
    }
  }
  if (context.mode !== "test" && context.mode !== "live") throw new WakeError("invalid_wake_context");
}

export function assertCommercePaymentWake(value: unknown): asserts value is CommercePaymentWake {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WakeError("invalid_wake");
  const wake = value as Record<string, unknown>;
  const keys = Object.keys(wake).sort();
  if (keys.join() !== "attemptId,bindingRef,deliveryGeneration,eventId,wokeAt") throw new WakeError("invalid_wake");
  if (typeof wake.eventId !== "string" || !/^evt_[A-Za-z0-9]+$/.test(wake.eventId)) throw new WakeError("invalid_wake");
  for (const key of ["attemptId", "bindingRef"]) {
    const field = wake[key];
    if (typeof field !== "string" || field.length === 0 || field.length > 200) throw new WakeError("invalid_wake");
  }
  if (typeof wake.deliveryGeneration !== "number" || !Number.isSafeInteger(wake.deliveryGeneration) || wake.deliveryGeneration <= 0) throw new WakeError("invalid_wake");
  if (typeof wake.wokeAt !== "number" || !Number.isFinite(wake.wokeAt)) throw new WakeError("invalid_wake");
}

export interface WakeEventStore {
  pending(limit: number): WakeContext[];
  acknowledge(context: WakeContext): boolean;
  /** Takes a malformed row out of the pending queue without acknowledging it, so it cannot fill later batches. */
  setAside(eventId: unknown): void;
}

const consumptionTails = new WeakMap<object, Promise<void>>();

export async function consumeWakeBatch(
  store: WakeEventStore,
  reconcile: (context: Readonly<WakeContext>) => Promise<ReconciliationResult>,
  limit = 25,
): Promise<{ inspected: number; acknowledged: number }> {
  const previous = consumptionTails.get(store);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = (previous ?? Promise.resolve()).then(() => current);
  consumptionTails.set(store, tail);
  await previous;
  try {
    return await consumeWakeBatchSerial(store, reconcile, limit);
  } finally {
    release();
    if (consumptionTails.get(store) === tail) consumptionTails.delete(store);
  }
}

/** Maximum deferred wakes skipped in one batch call so a deep deferred prefix cannot exhaust a Worker. */
const MAX_DEFERRED_SCAN = 100;

async function consumeWakeBatchSerial(
  store: WakeEventStore,
  reconcile: (context: Readonly<WakeContext>) => Promise<ReconciliationResult>,
  limit: number,
): Promise<{ inspected: number; acknowledged: number }> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new WakeError("invalid_batch_limit");
  let inspected = 0;
  let acknowledged = 0;
  let settled = 0;
  let deferred = 0;
  const handled = new Set<unknown>();
  // A well-formed row that cannot advance yet stays at the head of the queue and
  // would refill every later batch. Widen the pending() prefix geometrically up
  // to a bounded deferred-scan budget so rows behind deferred ones still advance
  // with linear total reads instead of O(N^2) prefix rereads.
  let step = limit;
  for (;;) {
    const remainingDeferred = MAX_DEFERRED_SCAN - deferred;
    const window = deferred + Math.min(Math.max(limit - settled, step), remainingDeferred + (limit - settled));
    const batch = store.pending(window);
    const fresh = batch.filter(event => !handled.has(event?.eventId));
    if (fresh.length === 0) break;
    for (const event of fresh) {
      handled.add(event?.eventId);
      inspected++;
      // A malformed row is set aside on its own, so it cannot stop this batch or fill the next one.
      try { assertWakeContext(event); } catch { store.setAside(event?.eventId); settled++; if (settled >= limit) break; continue; }
      const acknowledgement = Object.freeze({ ...event });
      const callbackContext: Readonly<WakeContext> = Object.freeze({ ...acknowledgement });
      try {
        const result = await reconcile(callbackContext);
        if (result === true || result === "reconciled") {
          if (store.acknowledge(acknowledgement)) { acknowledged++; settled++; if (settled >= limit) break; continue; }
        }
      } catch {
        // A failed reconciliation is retryable; the event remains pending.
      }
      deferred++;
      if (deferred >= MAX_DEFERRED_SCAN) break;
    }
    if (settled >= limit || deferred >= MAX_DEFERRED_SCAN || batch.length < window) break;
    step = Math.min(MAX_DEFERRED_SCAN + limit, step * 2);
  }
  return { inspected, acknowledged };
}
