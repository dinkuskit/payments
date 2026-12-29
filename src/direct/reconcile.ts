import type { PluginContext } from "emdash/plugin";
import { createAnetClient, createAnetService, ANET_WEBHOOK_PATH } from "./anet.js";
import { BudgetError, createBudget, rethrowBudget, type Budget } from "./budget.js";
import { afterItsBeginning, backoff, iso, LEASE_MS, signEvent, type AttemptResult, type SignedEvent } from "./core.js";
import { HOST_PROOF_KEY_SETTING, parseHostProofKeyRing } from "./evidence.js";
import {
  keyIdentity, PROVIDER_KEYS_SETTING, readProviderKeys, sameAccountIdentity, serializeProviderKeys,
  type AnetKeys, type DirectKey, type StripeKeys,
} from "./keys.js";
import {
  claimDueAttempts, claimDueLedgerEvents, claimDueOperations, directStorage, QUERY_VALUES, rescheduleDue, saveCursor, unfinishedWorkFor,
  type DirectStorage, type RowStore,
} from "./ledger.js";
import { createDirectService } from "./service.js";
import {
  createStripeClient, disputeKinds, isRecord, publicWebhookUrl, StripeError, STRIPE_WEBHOOK_PATH,
  type JsonRecord, type StripeClient, type StripeFetch,
} from "./stripe.js";
import { createSweep, newSweepCursor, problemCode, SWEEP_VERSION, type SweepCursor, type WebhookHealth } from "./sweep.js";
import type { DirectAttemptRecord, DirectProvider, HostProofKeyRing, LeasedRecord } from "./types.js";

/*
 * One bounded tick of the store's schedule, meant for every minute. It finds what
 * no notice and no returning shopper told: from the provider's own lists, never by
 * asking about each abandoned cart. Then it hands out what Commerce has not
 * confirmed yet.
 *
 * It may die or be cut short anywhere, and two may run at once. Whatever it finds
 * is written to the attempt or the ledger first; its own cursor is saved last.
 */

const HOUR_MS = 60 * 60 * 1000;
const MAX_PROOFS = 4;
/** One query and a write for each proof. */
const FLUSH_CALLS = MAX_PROOFS + 1;
const SAVE_CALLS = 1;
const CURSOR_VERSION = 2;
/** What a further unit of work of each kind needs at most in ordinary cases. The first one of a tick gets nearly everything. */
const NEEDS = { poll: 9, attempts: 12, reversals: 18 };
type Lane = keyof typeof NEEDS;
const LANES: Lane[] = ["poll", "attempts", "reversals"];

export interface EndedAttempt {
  attemptId: string;
  orderId: string;
  lockVersion: number;
  outcome: "expired-unpaid" | "not-created";
}

export interface ReconcileResult {
  /** `degraded`: something failed and is tried again; `summary.problem` says what. */
  status: "ok" | "degraded" | "not_connected";
  /** Give each to Commerce, then its `ledgerId` to `settlement/ack`. One that is not acknowledged comes again. */
  proofs: SignedEvent[];
  /** More work is waiting: call again now rather than in a minute. */
  more: boolean;
  /** Authorize.net only: the last daily look at its webhook. */
  webhookHealth?: { status: WebhookHealth; checkedAt: string };
  summary: {
    provider: DirectProvider | null;
    /** Checkouts found over and unpaid. Only a hint, told once: ask `settlement/verify` whenever needed: it answers the same. */
    ended: EndedAttempt[];
    attempts: number;
    reversals: number;
    /** Settings, storage and network calls made, at most 30. */
    calls: number;
    problem: string | null;
  };
}

/** What the parts of one tick share. */
export interface Tick {
  budget: Budget;
  storage: DirectStorage;
  now: () => number;
  more: boolean;
  problem: string | null;
  ended: EndedAttempt[];
  /** Make an attempt due now. False when another call holds it: that one may have read the provider too early. */
  wake(row: { id: string }): Promise<boolean>;
  /** End an open checkout that its provider's own lists show was not paid. One write, only if nothing changed meanwhile. */
  close(row: DirectAttemptRecord, review?: boolean): Promise<boolean>;
}

export interface ReconcileOptions {
  budget: Budget;
  /** Already counted by `budget`, as is `fetch`. */
  storage: DirectStorage;
  fetch: StripeFetch | null;
  ring: HostProofKeyRing;
  keys: StripeKeys | AnetKeys | null;
  /** Outgoing keys retained while draining open attempts, operations, or ledger rows (D18). */
  draining?: DirectKey[];
  /** Remove a draining key whose open work reached zero (and delete its webhook if owned and not shared with `active`). */
  retireDraining?: (key: DirectKey) => Promise<void>;
  siteUrl: string;
  /** Save a replaced or lost webhook with the keys. False if the keys were changed meanwhile. */
  saveWebhook: (webhook: AnetKeys["webhook"]) => Promise<boolean>;
  now?: () => number;
  newId?: () => string;
}

interface SavedState {
  v?: number;
  /** Which kind of work goes first. It changes every tick, so none can be crowded out for good. */
  turn: number;
  events: EventCursor | null;
  sweep: SweepCursor | null;
  unsupported?: boolean;
}

function readState(value: string | null | undefined): SavedState {
  let saved: unknown = null;
  try { saved = JSON.parse(value ?? "null"); } catch { /* Start over: every step is safe to repeat. */ }
  const { v, turn, events, sweep } = isRecord(saved) ? saved : {} as JsonRecord;
  const sw = isRecord(sweep) ? sweep as unknown as SweepCursor : null;
  const unsupported = (typeof v === "number" && v > CURSOR_VERSION) || (typeof sw?.v === "number" && sw.v > SWEEP_VERSION);
  return {
    v: CURSOR_VERSION, turn: Number.isSafeInteger(turn) ? turn as number : 0,
    events: isRecord(events) ? events as unknown as EventCursor : null, sweep: sw,
    ...(unsupported ? { unsupported: true } : {}),
  };
}

export async function reconcile(options: ReconcileOptions): Promise<ReconcileResult> {
  const { budget, storage, ring, keys, fetch } = options;
  const { attempts, ledger, operations, cursors } = storage;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID() as string);
  const counts = { attempts: 0, reversals: 0 };
  let looked = false;
  const tick: Tick = {
    budget, storage, now, more: false, problem: null, ended: [],
    async wake({ id }) {
      const at = iso(now());
      const { applied } = await attempts.updateIf(id, { where: { leaseUntil: { lt: now() } }, set: { dueAt: at, updatedAt: at } });
      // This tick is past the attempts already, so the next one should not wait a minute.
      if (applied && looked) tick.more = true;
      return applied;
    },
    async close(row, review) {
      const { applied } = await attempts.updateIf(row.id, {
        where: { status: "open", sessionId: row.sessionId, paymentId: null, leaseUntil: { lt: now() } },
        set: { status: review ? "review" : "expired", dueAt: null, reason: review ? "lookup_incomplete" : null, updatedAt: iso(now()) },
      });
      if (applied && !review) tick.ended.push({ attemptId: row.id, orderId: row.orderId, lockVersion: row.lockVersion, outcome: "expired-unpaid" });
      return applied;
    },
  };

  let webhookHealth: ReconcileResult["webhookHealth"];
  const drainingList = options.draining ?? [];
  if ((keys || drainingList.length > 0) && fetch) {
    // With no calls left, the one refused here looks like an unreachable provider to whoever made it. Nothing failed: the next tick makes it.
    const onFailure = (code: string) => { if (!budget.exhausted()) tick.problem ??= code; };
    const makeServiceFor = (k: DirectKey) => k.provider === "stripe"
      ? { ...createDirectService({ storage, budget, ring, now, newId, onFailure, keys: k, stripe: createStripeClient(fetch, k.key) }), provider: "stripe" as const }
      : { ...createAnetService({ storage, budget, ring, now, newId, onFailure, keys: k, anet: createAnetClient(fetch, k) }), provider: "authorize_net" as const };
    const sameAcct = (a: DirectKey, r: { provider: string; mode: string; merchantAccountId: string }) =>
      sameAccountIdentity(keyIdentity(a), r as never);
    const drainingMatch = (row: { provider: string; mode: string; merchantAccountId: string }) => drainingList.find(k => sameAcct(k, row));
    const service = keys ? makeServiceFor(keys) : null, account = service?.core.account ?? null;
    const d0 = drainingList[0] && keyIdentity(drainingList[0]);
    const cursorKey = account ? `${account.provider}:${account.accountId}:${account.mode}` : `draining:${d0.provider}:${d0.merchantAccountId}:${d0.mode}`;
    const saved = await cursors.getVersioned(cursorKey), state = readState(saved?.value.value);

    const carefully = async <T extends LeasedRecord & { id: string; provider: string; mode: string; merchantAccountId: string }>(
      rows: RowStore<T>, held: T, work: (svc: ReturnType<typeof makeServiceFor>) => Promise<void>,
    ) => {
      const sameActive = service?.core.isOurs(held);
      const d = sameActive ? null : drainingMatch(held);
      const targetSvc = sameActive ? service : d ? makeServiceFor(d) : null;
      if (!targetSvc) return void await rescheduleDue(rows, held, now() + HOUR_MS, now());
      try { await work(targetSvc); } catch (error) {
        rethrowBudget(error);
        tick.problem ??= problemCode(error);
        await rows.updateIf(held.id, { where: { attempts: held.attempts, leaseUntil: { lt: now() } } as never, set: { dueAt: iso(now() + HOUR_MS) } as Partial<T> });
      }
    };
    const claim = () => ({ now: now(), limit: 1, leaseMs: LEASE_MS, leaseOwner: newId() });

    const lanes: Record<Lane, () => Promise<void>> = {
      async poll() {
        if (!service) return;
        if (service.provider === "stripe") {
          state.events ??= newEventCursor(now());
          await pollEvents(tick, state.events, service.stripe, service.core);
        } else {
          state.sweep ??= newSweepCursor(now());
          await createSweep(tick, state.sweep, service, cursorKey).run({ keys: keys as AnetKeys, siteUrl: options.siteUrl, saveWebhook: options.saveWebhook });
        }
      },
      async attempts() {
        looked = true;
        do {
          const [held] = await claimDueAttempts(attempts, claim());
          if (!held) return;
          await carefully(attempts, held, async svc => {
            const { outcome, attemptId, orderId, lockVersion }: AttemptResult = await svc.resumeAttempt(held);
            counts.attempts += 1;
            if (outcome === "expired-unpaid" || outcome === "not-created") tick.ended.push({ attemptId, orderId, lockVersion, outcome });
          });
        } while (budget.room(NEEDS.attempts));
        tick.more = true;
      },
      async reversals() {
        const [held] = await claimDueOperations(operations, claim());
        if (!held) return;
        // One a tick; another may be due.
        tick.more = true;
        await carefully(operations, held, async svc => {
          const attempt = await attempts.get(held.attemptId);
          if (!attempt) throw new Error("attempt_missing");
          await svc.resumeReversal(held, attempt);
          counts.reversals += 1;
        });
      },
    };

    /** Whether a lane there is no room for has work waiting: calling again for nothing would never end. */
    const waits = async (lane: Lane) => {
      if (lane === "poll") return service !== null;
      if (!budget.room(1)) return true;
      const query = { where: { dueAt: { lte: iso(now()) } }, orderBy: { dueAt: "asc" as const }, limit: 5 };
      const { items } = await (lane === "attempts" ? attempts : operations).query(query);
      return items.some(({ data }) => data.leaseUntil < now());
    };

    if (state.unsupported) {
      tick.problem = "cursor_version_unsupported";
    } else {
      // Preserve reconcile's 6-call reserve (SAVE_CALLS + FLUSH_CALLS) leaving <= 24 calls for work (`D9`).
      budget.reserve(SAVE_CALLS + FLUSH_CALLS);
      for (let place = 0; place < LANES.length; place += 1) {
        const lane = LANES[(state.turn + place) % LANES.length];
        if (lane === "poll" && !service) continue;
        try {
          if (place === 0 || budget.room(NEEDS[lane])) await lanes[lane]();
          else tick.more ||= await waits(lane);
        } catch (error) {
          if (error instanceof BudgetError) tick.more = true;
          else tick.problem ??= problemCode(error);
        }
      }
      if (state.sweep?.health) webhookHealth = { status: state.sweep.health.status, checkedAt: iso(state.sweep.health.at) };

      state.v = CURSOR_VERSION;
      state.turn = (state.turn + 1) % 12;
      // Keep FLUSH_CALLS reserved across cursor save so proof flush never gets starved.
      budget.reserve(FLUSH_CALLS);
      try {
        await saveCursor(cursors, cursorKey, saved?.revision ?? null, state, now());
      } catch (error) { tick.problem ??= problemCode(error); }
    }
  }

  // Auto-retire any draining key with zero open work remaining (D18), preserving FLUSH_CALLS.
  if (drainingList.length && options.retireDraining) {
    for (const drainKey of drainingList) {
      if (!budget.room(5)) { tick.more = true; break; }
      try { if (!await unfinishedWorkFor(storage, keyIdentity(drainKey))) await options.retireDraining(drainKey); }
      catch (error) { if (error instanceof BudgetError) { tick.more = true; break; } tick.problem ??= problemCode(error); }
    }
  }

  budget.reserve(0);

  const proofs: SignedEvent[] = [];
  // Last, so an event found just now goes out at once. Needs no provider key: the rows may be from an account since disconnected.
  const limit = Math.min(MAX_PROOFS, budget.left() - 1);
  if (limit < 1) tick.more = true;
  else {
    try {
      // Due again a little before the tick a minute from now, and then less and less often.
      const rows = await claimDueLedgerEvents(ledger, { now: now(), limit, again: row => now() + backoff(row.attempts + 1) - 10_000 + afterItsBeginning(row) });
      for (const row of rows) proofs.push(await signEvent(row, ring));
      if (rows.length === limit) tick.more = true;
    } catch (error) {
      if (!(error instanceof BudgetError)) throw error;
      tick.more = true;
    }
  }

  return {
    status: !keys || !fetch ? "not_connected" : tick.problem ? "degraded" : "ok",
    proofs, more: tick.more, ...(webhookHealth ? { webhookHealth } : {}),
    summary: { provider: keys?.provider ?? null, ended: tick.ended, ...counts, calls: budget.used(), problem: tick.problem },
  };
}

// ---------------------------------------------------------------------------
// Stripe: its list of events
// ---------------------------------------------------------------------------

/** At most 20. */
const POLL_EVENTS = [
  "checkout.session.completed", "checkout.session.expired", "payment_intent.succeeded",
  "refund.created", "refund.updated", "refund.failed", "charge.refund.updated",
  "charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed",
];
const DAY_SECONDS = 24 * 60 * 60;
/** Stripe can list an event a little after its own time, so each window begins this long before the last one ended. */
const OVERLAP_SECONDS = 300;
const MAX_SEEN = 1000;
const MAX_LISTS = 2;
/** One list, one ledger read, two attempt reads and a write. */
const PAGE_CALLS = 5;
const MAX_AGAIN = 8;

/** A window of time, in Unix seconds, read newest first. */
interface EventCursor {
  from: number;
  /** Null until the window is begun. */
  to: number | null;
  /** The last event of the pages done. */
  after: string | null;
  /** Events already dealt with, and when they happened. */
  seen: Record<string, number>;
  /** Attempts to make due that another call held at the time. */
  again: string[];
}
const newEventCursor = (now: number): EventCursor =>
  ({ from: Math.floor(now / 1000) - DAY_SECONDS, to: null, after: null, seen: {}, again: [] });

type Core = ReturnType<typeof createDirectService>["core"];

/** Read what happened since the last tick. An event only says which attempt to look at, except that an expired page nobody paid on is simply over. */
async function pollEvents(tick: Tick, cursor: EventCursor, stripe: StripeClient, core: Core): Promise<void> {
  const { budget, now } = tick;
  for (const id of cursor.again.slice(0, MAX_AGAIN)) {
    if (!budget.room(1)) return;
    const woken = await tick.wake({ id });
    // One that is still held goes to the end, so it keeps neither the others nor the list waiting.
    cursor.again = [...cursor.again.filter(item => item !== id), ...(woken ? [] : [id])];
  }
  for (let lists = 0; lists < MAX_LISTS; lists += 1) {
    if (!budget.room(PAGE_CALLS)) { tick.more = true; return; }
    const to = cursor.to ?? Math.floor(now() / 1000);
    let page: Awaited<ReturnType<StripeClient["events"]>>;
    try {
      page = await stripe.events({ types: POLL_EVENTS, created: { gte: cursor.from, lte: to }, starting_after: cursor.after });
    } catch (error) {
      // Stripe forgets events after 30 days, and then can't go on from one. Read the window again from its start.
      if (cursor.after && error instanceof StripeError && error.refused) cursor.to = cursor.after = null;
      throw error;
    }
    cursor.to = to;
    if (!await readEvents(tick, cursor, page.items, core, to - OVERLAP_SECONDS)) { tick.more = true; return; }
    const last = page.items.at(-1)?.id;
    if (!page.more || typeof last !== "string") {
      cursor.from = Math.max(cursor.from, to - OVERLAP_SECONDS);
      cursor.to = cursor.after = null;
      remember(cursor, cursor.from);
      return;
    }
    cursor.after = last;
    // Of the pages done, only what the next window will show again has to be remembered.
    remember(cursor, to - OVERLAP_SECONDS);
  }
  tick.more = true;
}

const remember = (cursor: EventCursor, since: number) => {
  cursor.seen = Object.fromEntries(Object.entries(cursor.seen).filter(([, created]) => created >= since).slice(0, MAX_SEEN));
};
const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/** False when it had to stop before the end of the page. What happened from `shownAgain` on is in the next window as well. */
async function readEvents(tick: Tick, cursor: EventCursor, items: JsonRecord[], core: Core, shownAgain: number): Promise<boolean> {
  const { budget, storage: { attempts, ledger }, now } = tick;
  const fresh = items.filter(item => typeof item.id === "string" && !Object.hasOwn(cursor.seen, item.id)).map(item => {
    const type = String(item.type), obj = isRecord(item.data) && isRecord(item.data.object) ? item.data.object : {};
    const meta = isRecord(obj.metadata) ? obj.metadata : {}, id = text(obj.id) ?? "", status = text(obj.status) ?? "";
    const aboutAttempt = /^(?:checkout\.session|payment_intent)\./.test(type);
    const exp = type === "checkout.session.expired";
    return {
      eventId: item.id as string, created: Number(item.created) || 0, id,
      attemptId: aboutAttempt ? text(meta.dinkus_attempt) : null, storeId: meta.dinkus_store,
      paymentId: aboutAttempt ? null : text(obj.payment_intent),
      expired: exp && status === "expired" && obj.payment_status === "unpaid" && obj.payment_intent === null ? 2 : exp ? 1 : 0,
      refund: type.includes("refund") ? [core.ledgerId("full_refund", id), core.ledgerId("partial_refund", id)] : null,
      dispute: disputeKinds(status).map(kind => core.ledgerId(kind, id)),
      succeeded: status === "succeeded", failed: status === "failed" || status === "canceled",
    };
  });
  const wanted = [...new Set(fresh.filter(item => item.paymentId).flatMap(item => item.refund ?? item.dispute))];
  const recorded = wanted.length > 0 ? await ledger.getMany(wanted) : new Map<string, unknown>(), has = (id: string) => recorded.has(id);
  const news = (item: typeof fresh[number]) => item.refund ? (item.succeeded && !item.refund.some(has)) || (item.failed && item.refund.some(has)) : item.dispute.some(id => !has(id));

  const rows = new Map<string, DirectAttemptRecord>();
  const named = [...new Set(fresh.map(i => i.attemptId).filter(id => id !== null))];
  if (named.length > 0) for (const [id, row] of await attempts.getMany(named)) rows.set(id, row);
  const payments = [...new Set(fresh.filter(i => i.paymentId && news(i)).map(i => i.paymentId!))];
  for (let start = 0; start < payments.length; start += QUERY_VALUES) {
    for (const { data } of (await attempts.query({ where: { paymentId: { in: payments.slice(start, start + QUERY_VALUES) } }, limit: 100 })).items) rows.set(data.paymentId!, data);
  }

  for (const item of fresh) {
    if (!budget.room(1)) return false;
    const row = rows.get(item.attemptId ?? item.paymentId ?? "");
    const ours = row && core.isOurs(row) && (item.paymentId !== null || item.storeId === row.storeId);
    const settled = row?.status === "paid" || row?.status === "review";
    const matters = ours && (item.paymentId !== null ? news(item) && !(item.failed && row.reason === "refund_failed")
      : !settled && !(item.expired > 0 && (row.status === "expired" || row.status === "not_created")));
    if (matters) {
      const over = item.expired === 2 && row.status === "open" && row.sessionId === item.id;
      const due = row.dueAt !== null && row.dueAt <= iso(now()) && row.leaseUntil < now();
      if (!(over && await tick.close(row)) && !due && !await tick.wake(row)) {
        if (cursor.again.length >= QUERY_VALUES) return false;
        if (!cursor.again.includes(row.id)) cursor.again.push(row.id);
      }
    }
    if (item.paymentId === null || matters || (row && !item.failed && !news(item)) || item.created < shownAgain) cursor.seen[item.eventId] = item.created;
  }
  return true;
}

// ---------------------------------------------------------------------------
// The route's part
// ---------------------------------------------------------------------------

export async function deleteOwnedWebhook(fetch: StripeFetch, siteUrl: string, key: DirectKey): Promise<boolean> {
  const ours = (path: string) => key.webhook?.url && key.webhook.url === publicWebhookUrl(siteUrl, path);
  try {
    if (key.provider === "stripe" && key.webhook?.endpointId && ours(STRIPE_WEBHOOK_PATH)) {
      await createStripeClient(fetch, key.key).deleteWebhook(key.webhook.endpointId);
    } else if (key.provider === "authorize_net" && key.webhook && ours(ANET_WEBHOOK_PATH)) {
      await createAnetClient(fetch, key).webhooks("DELETE", key.webhook.webhookId);
    }
    return true;
  } catch { return false; }
}

/** Read the settings and run one tick, with every call counted from the first. */
export async function runReconcile(ctx: Pick<PluginContext, "settings" | "storage" | "http" | "site">): Promise<ReconcileResult> {
  const budget = createBudget(), { http } = ctx, settings = budget.wrap(ctx.settings);
  const saved = await readProviderKeys(settings);
  const ring = parseHostProofKeyRing(await settings.get<string>(HOST_PROOF_KEY_SETTING) ?? "");
  const active = saved.state === "saved" ? saved.active : null;
  const draining = saved.state === "saved" || saved.state === "draining" ? saved.draining : [];
  const countedFetch = http ? budget.fetch((url, init) => http.fetch(url, init)) : null;

  const casKeys = (nextActive: DirectKey | null, nextDraining: DirectKey[]) => saved.state === "saved" || saved.state === "draining"
    ? settings.compareAndSet(PROVIDER_KEYS_SETTING, saved.revision, serializeProviderKeys(nextActive, nextDraining))
    : Promise.resolve({ applied: false });

  const retireDraining = async (key: DirectKey) => {
    if (saved.state !== "saved" && saved.state !== "draining") return;
    const updated = await casKeys(active, draining.filter(item => item.binding !== key.binding));
    if (!updated.applied || !countedFetch) return;
    if (!active || !sameAccountIdentity(keyIdentity(active), keyIdentity(key))) {
      await deleteOwnedWebhook(countedFetch, ctx.site.url, key);
    }
  };

  return reconcile({
    budget, ring, keys: active, draining, retireDraining, siteUrl: ctx.site.url,
    storage: budget.storage(directStorage(ctx.storage)),
    fetch: countedFetch,
    saveWebhook: async webhook => saved.state === "saved" && (await casKeys({ ...saved.active, webhook } as DirectKey, draining)).applied,
  });
}
