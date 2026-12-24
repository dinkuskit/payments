import { AuthorizeNetError } from "../authorize-net/checkout.js";
import {
  anetCode, ANET_WEBHOOK_PATH, BATCH_RANGE_MS, CAPTURED, CLOCK_MS, DAY_MS, DEAD, DISPUTED, ensureAnetWebhook, OVERDUE_MS, PAGE, REFUNDED, RETURNED,
  settlesAt, UNSETTLED, type createAnetService,
} from "./anet.js";
import { BudgetError } from "./budget.js";
import { backoff, iso } from "./core.js";
import type { AnetKeys } from "./keys.js";
import { QUERY_VALUES } from "./ledger.js";
import type { Tick } from "./reconcile.js";
import { publicWebhookUrl, StripeError, type JsonRecord } from "./stripe.js";

/*
 * Authorize.net has no list of events, only lists of transactions. So the schedule
 * goes round them again and again: held, unsettled, then the batches settled since.
 * A payment moves in that order, so one pass misses none that moves meanwhile.
 *
 * What a list shows and the ledger does not say yet goes to `waiting`, and stays
 * there until it is recorded. A checkout ends unpaid only after a whole pass
 * without a trace of it.
 */

const HOUR_MS = 60 * 60 * 1000;
/** How far back the daily look for disputes goes: 120 days to dispute a card payment, and 90 more until that is decided. */
const DISPUTE_DAYS = 210;
/** How far back the very first pass goes, for a store that took payments before its schedule ran. */
const FIRST_DAYS = 7;
/** Our own invoice references, among those of other software on the same account. */
const OUR_REFERENCE = /^[0-9a-f]{8}\.[0-9A-Za-z]{11}$/;
const MAX_LISTS = 2;
const MAX_UNSETTLED_PAGES = 10;
const MAX_WAITING = 200;
const MAX_SEEN = 3000;
/** A batch that never shows all it promises is let go after this many passes. */
const MAX_CUTS = 5;
/** A refund or dispute that a list shows and Authorize.net can't read is let go after this many tries, which take about a day. */
const MAX_MISSING = 30;
/** Checkouts paid twice that are looked at again each day, in case the call that saw the extra payment given back died. */
const MAX_TWICE = 5;
/** Read two transactions, find their attempt, and record what they say. */
const FOLLOW_CALLS = 14;
/** A list, and the ledger and attempts of its first rows. */
const LIST_CALLS = 3;

/** `active`: it delivers. `repaired`: it had stopped, and was turned back on or made again. `broken`: it doesn't and couldn't be. `none`: this store has no public address. */
export type WebhookHealth = "active" | "repaired" | "broken" | "none" | "unknown";

export interface SweepCursor {
  /** Checkouts begun before this were not covered by every pass since, so no pass may end them. Times are Epoch ms. */
  since: number;
  /** Every batch settled up to here was read. */
  settledTo: number;
  cuts: number;
  /** `transaction:status`, for what needs no second look. */
  seen: string[];
  /** Whether `:returnedItem` entries saved by older versions have been cleared for one re-evaluation. */
  returnedRescanned?: boolean;
  /** Transactions still to be recorded. `ref` is that of the checkout, if no payment of it is on record yet: such a one is never let go. */
  waiting: Array<{ id: string; status: string; ref: string; tries: number; at: number }>;
  pass: null | {
    at: number;
    stage: "held" | "unsettled" | "batches" | "close";
    page: number;
    /** Nothing was missed so far. Two pages of a list that changes are no proof of that. */
    whole: boolean;
    /** Batches still to read. Null until they are listed. */
    queue: string[] | null;
    /** The time up to which they were listed, and whether that was all of them. */
    until: number;
    last: boolean;
    cut: boolean;
    /** Where the search for checkouts to end goes on. */
    after?: string;
  };
  /** The daily look for disputes: done when `from` is null. */
  scan: { at: number; from: number | null; queue: string[]; page: number };
  health: { status: WebhookHealth; at: number; next: number } | null;
}

export const newSweepCursor = (now: number): SweepCursor => ({
  since: now - FIRST_DAYS * DAY_MS, settledTo: now - FIRST_DAYS * DAY_MS, cuts: 0, seen: [], returnedRescanned: true, waiting: [], pass: null,
  scan: { at: now, from: null, queue: [], page: 1 }, health: null,
});

/** A short code. It never holds a key, a provider's text or order data. */
export function problemCode(error: unknown): string {
  if (error instanceof StripeError) return error.code;
  return error instanceof AuthorizeNetError ? anetCode(error) : "internal";
}

interface Run {
  keys: AnetKeys;
  siteUrl: string;
  saveWebhook: (webhook: AnetKeys["webhook"]) => Promise<boolean>;
}

export function createSweep(tick: Tick, cursor: SweepCursor, { anet, core, follow }: Pick<ReturnType<typeof createAnetService>, "anet" | "core" | "follow">) {
  const { budget, now, storage: { attempts, ledger } } = tick;
  if (!cursor.returnedRescanned) {
    const kept = cursor.seen.filter(entry => !entry.endsWith(`:${RETURNED}`));
    if (kept.length !== cursor.seen.length && cursor.scan.from === null) cursor.scan.at = Math.min(cursor.scan.at, now());
    cursor.seen = kept;
    cursor.returnedRescanned = true;
  }
  const seen = new Set(cursor.seen);

  /** Record what a list just showed, or with `again` what could not be recorded before, oldest first. False when it stopped early. */
  async function drain(again = false): Promise<boolean> {
    for (const item of cursor.waiting.filter(({ at, tries }) => at <= now() && again === tries > 0).sort((a, b) => a.at - b.at)) {
      if (!budget.room(FOLLOW_CALLS)) { tick.more = true; return false; }
      let followed: Awaited<ReturnType<typeof follow>> = "later", failed = false;
      try { followed = await follow(item.id); } catch (error) {
        if (error instanceof BudgetError) throw error;
        tick.problem ??= problemCode(error);
        failed = true;
      }
      // One with a checkout's own reference is kept: letting it go would let that checkout end as unpaid.
      if (followed === "missing") tick.problem ??= "transaction_not_found";
      if (followed === "done" || (followed === "missing" && !item.ref && item.tries >= MAX_MISSING)) {
        seen.add(`${item.id}:${item.status}`);
        cursor.waiting = cursor.waiting.filter(other => other !== item);
      } else {
        item.tries += 1;
        item.at = now() + backoff(item.tries) - 10_000;
      }
      // Whatever went wrong would most likely go wrong again right away.
      if (failed) return false;
    }
    return true;
  }

  /**
   * Put everything on a page that is news in `waiting`. False when it had to stop before the end of the page.
   * Most declined cards never were a payment, and the unsettled list shows them again with every pass. So only in a
   * settled batch, which is read once, is each of them held against the ledger.
   */
  async function take(items: JsonRecord[], settled = false): Promise<boolean> {
    const waiting = new Set(cursor.waiting.map(({ id, status }) => `${id}:${status}`));
    const fresh = items.map(item => ({
      id: String(item.transId), status: String(item.transactionStatus), ref: String(item.invoiceNumber ?? ""), at: Date.parse(String(item.submitTimeUTC)),
    }))
      .map(item => ({ ...item, key: `${item.id}:${item.status}`, live: ![...DEAD, ...REFUNDED, ...DISPUTED].includes(item.status), ours: OUR_REFERENCE.test(item.ref) }))
      .filter(item => !seen.has(item.key) && !waiting.has(item.key) && (item.live && item.status !== RETURNED ? item.ours
        : settled || !DEAD.includes(item.status) || ["voided", "settlementError"].includes(item.status)));
    for (let start = 0; start < fresh.length; start += QUERY_VALUES) {
      if (!budget.room(2) || cursor.waiting.length >= MAX_WAITING) return false;
      const some = fresh.slice(start, start + QUERY_VALUES);
      const kinds = ["capture", "void", "full_refund", "partial_refund", "dispute_opened", "dispute_won"] as const;
      const saved = await ledger.getMany(some.flatMap(({ id }) => kinds.map(kind => core.ledgerId(kind, id))));
      const has = (id: string, ...of: Array<typeof kinds[number]>) => of.some(kind => saved.has(core.ledgerId(kind, id)));
      const refs = some.filter(({ live, ours, status }) => live || (ours && DISPUTED.includes(status))).map(({ ref }) => ref);
      const rows = refs.length === 0 ? [] : (await attempts.query({ where: { invoiceRef: { in: refs } }, limit: 100 })).items.map(({ data }) => data);
      for (const { id, status, ref, at, key, live, ours } of some) {
        const row = rows.find(({ invoiceRef }) => invoiceRef === ref);
        // The attempt is asked as well: a call can die between writing the ledger and the attempt.
        const known = row && (row.status === "paid" || row.status === "review" || (row.status === "held" && !CAPTURED.includes(status)));
        // Voided, or never settled: a payment that was recorded, or a refund that was, which then never reached the shopper.
        const undone = (status === "voided" || UNSETTLED.includes(status)) &&
          (has(id, "full_refund", "partial_refund") || (has(id, "capture") && !has(id, "void")));
        // Authorize.net can settle in a later batch what failed to settle in an earlier one.
        const recovered = CAPTURED.includes(status) && row?.paymentId === id && UNSETTLED.some(failed => row.reason === `payment_${failed}`);
        const news = undone || recovered || (live ? row !== undefined && !(known && (!CAPTURED.includes(status) || has(id, "capture")))
          : REFUNDED.includes(status) ? !has(id, "full_refund", "partial_refund")
          : status === "chargeback" ? !has(id, "dispute_opened") || (row?.paymentId === id && row.status === "paid")
          : status === "chargebackReversal" ? !has(id, "dispute_won") || (row?.paymentId === id && row.reason === "payment_chargeback")
          : false);
        // A held payment is no payment yet, and another card may have been used since.
        const unpaid = (live || DISPUTED.includes(status)) && row && (!row.paymentId || row.status === "held") && row.merchantAccountId === core.account.accountId && row.mode === core.account.mode;
        if (news) cursor.waiting.push({ id, status, ref: unpaid ? ref : "", tries: 0, at: now() });
        // A refund can be voided in the moment before the call that made it has put it on record.
        else if (status !== "voided" || !(now() - at < HOUR_MS)) seen.add(key);
      }
    }
    return true;
  }

  /** One list call further along the pass. */
  async function step(pass: NonNullable<SweepCursor["pass"]>): Promise<void> {
    if (pass.stage === "batches" && pass.queue === null) {
      // Read once: by the time the list is here, "now" is later.
      const at = now(), until = Math.min(at, cursor.settledTo + BATCH_RANGE_MS);
      const batches = await anet.batches(cursor.settledTo - CLOCK_MS, until);
      Object.assign(pass, { queue: batches.map(({ batchId }) => batchId), until, last: until === at, page: 1 });
    } else {
      const batchId = pass.stage === "batches" ? pass.queue![0] : undefined;
      const { items, total } = await anet.transactions(batchId ? { batchId } : pass.stage === "held" ? { status: "pendingApproval" } : {}, pass.page);
      if (!await take(items, batchId !== undefined)) { tick.more = true; return; }
      const full = items.length === PAGE;
      const short = !full && (pass.page - 1) * PAGE + items.length < total;
      if (short) pass.whole = false;
      if (batchId) {
        pass.cut ||= short;
        if (full) pass.page += 1;
        else { pass.queue!.shift(); pass.page = 1; }
      } else {
        // Read in one piece it is a picture of one moment. In two, a payment can slip from one to the other.
        if (full) pass.whole = false;
        if (full && pass.stage === "unsettled" && pass.page < MAX_UNSETTLED_PAGES) pass.page += 1;
        else { pass.stage = pass.stage === "held" ? "unsettled" : "batches"; pass.page = 1; }
      }
    }
    if (pass.stage !== "batches" || pass.queue === null || pass.queue.length > 0) return;
    // All batches listed so far were read.
    if (!pass.cut || (cursor.cuts += 1) >= MAX_CUTS) {
      cursor.settledTo = pass.until;
      cursor.cuts = 0;
      if (pass.cut) cursor.since = pass.at;
    }
    if (pass.last || pass.cut) pass.stage = "close";
    else pass.queue = null;
  }

  /** End the checkouts a whole pass showed no trace of. True when none is left. */
  async function close(pass: NonNullable<SweepCursor["pass"]>): Promise<boolean> {
    if (!pass.whole) return true;
    const traces = new Set(cursor.waiting.map(({ ref }) => ref));
    do {
      if (!budget.room(2)) return false;
      // An open checkout is due by itself only hours after its end. Those are the ones to end now.
      const { items, cursor: rest } = await attempts.query({
        where: { dueAt: { lte: iso(pass.at + OVERDUE_MS) } }, orderBy: { dueAt: "asc" }, limit: 100, ...(pass.after ? { cursor: pass.after } : {}),
      });
      for (const { data: row } of items) {
        if (row.status !== "open" || row.sessionId === null || settlesAt(row) > pass.at || Date.parse(row.createdAt) < cursor.since ||
          row.leaseUntil >= now() || traces.has(row.invoiceRef) || row.provider !== core.account.provider || row.mode !== core.account.mode ||
          row.merchantAccountId !== core.account.accountId) continue;
        if (!budget.room(1)) return false;
        await tick.close(row);
      }
      // Rows that can't be ended may fill whole pages, and must not hide the ones behind them.
      pass.after = rest;
    } while (pass.after);
    return true;
  }

  /** One list call further in the daily look for disputes and returned payments: both change a batch that was read long ago. */
  async function scanStep(): Promise<void> {
    const { scan } = cursor;
    if (scan.queue.length === 0) {
      const until = Math.min(scan.from! + BATCH_RANGE_MS, scan.at);
      scan.queue = (await anet.batches(scan.from!, until)).map(({ batchId }) => batchId);
      scan.from = until;
      scan.page = 1;
    } else {
      const { items } = await anet.transactions({ batchId: scan.queue[0] }, scan.page);
      if (!await take(items.filter(({ transactionStatus }) => [...DISPUTED, RETURNED].includes(String(transactionStatus))))) { tick.more = true; return; }
      if (items.length === PAGE) scan.page += 1;
      else { scan.queue.shift(); scan.page = 1; }
    }
    if (scan.queue.length === 0 && scan.from! >= scan.at) scan.from = null;
  }

  /** Authorize.net turns a webhook off by itself after ten failed deliveries, and tells nobody. */
  async function checkWebhook({ keys, siteUrl, saveWebhook }: Run): Promise<void> {
    if ((cursor.health && cursor.health.next > now()) || !budget.room(4)) return;
    const is = (status: WebhookHealth, wait = DAY_MS) => { cursor.health = { status, at: now(), next: now() + wait }; };
    const url = publicWebhookUrl(siteUrl, ANET_WEBHOOK_PATH);
    if (!url) return is("none");
    try {
      const { webhook, changed } = await ensureAnetWebhook(anet, url);
      if (webhook?.webhookId !== keys.webhook?.webhookId || webhook?.url !== keys.webhook?.url) {
        // The settings page goes by what is saved. Changed keys are checked with the next tick.
        if (!await saveWebhook(webhook)) return;
      }
      is(!webhook ? "broken" : changed ? "repaired" : "active");
    } catch (error) {
      if (error instanceof BudgetError) throw error;
      // The list can't be read, which says nothing against the webhook.
      tick.problem ??= problemCode(error);
      is("unknown", HOUR_MS);
    }
  }

  async function run(options: Run): Promise<void> {
    try {
      await round(options);
      // Last, so what can't be recorded for now never keeps the lists from being read.
      await drain(true);
    } finally {
      // The oldest are let go first. One that is still listed is only looked at once more.
      cursor.seen = [...seen].slice(-MAX_SEEN);
    }
  }

  async function round(options: Run): Promise<void> {
    if (!await drain()) return;
    await checkWebhook(options);
    const { scan } = cursor;
    if (scan.from === null && now() - scan.at >= DAY_MS && budget.room(1 + MAX_TWICE)) {
      cursor.scan = { at: now(), from: now() - DISPUTE_DAYS * DAY_MS, queue: [], page: 1 };
      const twice = (await attempts.query({ where: { reason: "paid_twice" }, limit: 100 })).items.map(({ data }) => data);
      for (const row of twice.sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1)).slice(0, MAX_TWICE)) await tick.wake(row);
    }
    cursor.pass ??= { at: now(), stage: "held", page: 1, whole: true, queue: null, until: 0, last: false, cut: false };
    for (let lists = 0; lists < MAX_LISTS; lists += 1) {
      if (cursor.pass?.stage === "close") {
        if (!await close(cursor.pass)) { tick.more = true; return; }
        cursor.pass = null;
      }
      if (!budget.room(LIST_CALLS)) { tick.more = true; return; }
      // While there is a daily look, it gets the second list of a tick, except where a new payment shows up first.
      if (cursor.scan.from !== null && lists === 1 && cursor.pass?.stage !== "unsettled") await scanStep();
      else if (cursor.pass) await step(cursor.pass);
      else return;
      if (!await drain()) return;
    }
    if (cursor.pass?.stage === "close" && await close(cursor.pass)) cursor.pass = null;
    // What settled since the last pass is news. The rest of the round has time.
    if (cursor.pass?.queue?.length) tick.more = true;
  }

  return { run };
}
