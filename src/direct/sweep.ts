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
    /** Keys already evaluated on the current page while paused mid-page. */
    skip?: string[];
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
  async function take(
    items: JsonRecord[],
    settled = false,
    skip?: Set<string>,
    filterItem?: (item: JsonRecord) => boolean,
  ): Promise<boolean> {
    if (cursor.waiting.length >= MAX_WAITING) return false;
    const waiting = new Set(cursor.waiting.map(({ id, status }) => `${id}:${status}`));
    const seenInPage = new Set<string>();
    const fresh: Array<{
      id: string;
      status: string;
      ref: string;
      at: number;
      key: string;
      live: boolean;
      ours: boolean;
    }> = [];
    for (const item of items) {
      if (filterItem && !filterItem(item)) continue;
      const id = String(item.transId);
      const status = String(item.transactionStatus);
      const ref = String(item.invoiceNumber ?? "");
      const at = Date.parse(String(item.submitTimeUTC));
      const key = `${id}:${status}`;
      if (seenInPage.has(key)) continue;
      seenInPage.add(key);
      const live = ![...DEAD, ...REFUNDED, ...DISPUTED].includes(status);
      const ours = OUR_REFERENCE.test(ref);
      const relevant = live && status !== RETURNED
        ? ours
        : settled || !DEAD.includes(status) || ["voided", "settlementError"].includes(status);
      if (!relevant || seen.has(key) || waiting.has(key) || skip?.has(key)) continue;
      fresh.push({ id, status, ref, at, key, live, ours });
    }
    if (fresh.length === 0) return true;

    // Batch all ledger checks for the page into a single `getMany` call, asking only for kinds each status inspects.
    const ledgerIds = new Set<string>();
    for (const { id, status, live } of fresh) {
      if (status === "voided" || UNSETTLED.includes(status)) {
        for (const kind of ["capture", "void", "full_refund", "partial_refund"] as const) ledgerIds.add(core.ledgerId(kind, id));
      } else if (REFUNDED.includes(status)) {
        ledgerIds.add(core.ledgerId("full_refund", id));
        ledgerIds.add(core.ledgerId("partial_refund", id));
      } else if (status === "chargeback") {
        ledgerIds.add(core.ledgerId("dispute_opened", id));
      } else if (status === "chargebackReversal") {
        ledgerIds.add(core.ledgerId("dispute_won", id));
      } else if (live && CAPTURED.includes(status)) {
        ledgerIds.add(core.ledgerId("capture", id));
      }
    }
    if (ledgerIds.size > 0 && !budget.room(1)) return false;
    const saved = ledgerIds.size === 0 ? new Map() : await ledger.getMany([...ledgerIds]);
    type LedgerKind = "capture" | "void" | "full_refund" | "partial_refund" | "dispute_opened" | "dispute_won";
    const has = (id: string, ...of: LedgerKind[]) => of.some(kind => saved.has(core.ledgerId(kind, id)));

    let index = 0;
    while (index < fresh.length) {
      if (cursor.waiting.length >= MAX_WAITING) return false;
      const batch: typeof fresh = [];
      const batchRefs = new Set<string>();
      let batchEnd = index;
      while (batchEnd < fresh.length) {
        const candidate = fresh[batchEnd];
        const needRef = candidate.live || (candidate.ours && DISPUTED.includes(candidate.status));
        if (needRef && !batchRefs.has(candidate.ref) && batchRefs.size >= QUERY_VALUES) break;
        if (needRef) batchRefs.add(candidate.ref);
        batch.push(candidate);
        batchEnd += 1;
      }
      if (batchRefs.size > 0 && !budget.room(1)) return false;
      const rows = batchRefs.size === 0 ? [] : (await attempts.query({
        where: { invoiceRef: { in: [...batchRefs] } },
        limit: 100,
      })).items.map(({ data }) => data);
      const rowByRef = new Map(rows.map(row => [row.invoiceRef, row]));

      for (const item of batch) {
        if (cursor.waiting.length >= MAX_WAITING) return false;
        const { id, status, ref, at, key, live } = item;
        const row = rowByRef.get(ref);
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
        if (news) {
          cursor.waiting.push({ id, status, ref: unpaid ? ref : "", tries: 0, at: now() });
          waiting.add(key);
        // A refund can be voided in the moment before the call that made it has put it on record.
        } else if (status !== "voided" || !(now() - at < HOUR_MS)) {
          seen.add(key);
        } else {
          skip?.add(key);
        }
      }
      index = batchEnd;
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
      delete pass.skip;
    } else {
      if (cursor.waiting.length >= MAX_WAITING) { tick.more = true; return; }
      const batchId = pass.stage === "batches" ? pass.queue![0] : undefined;
      const { items, total } = await anet.transactions(batchId ? { batchId } : pass.stage === "held" ? { status: "pendingApproval" } : {}, pass.page);
      const skip = new Set<string>();
      if (pass.skip?.length) {
        const pageKeys = new Set(items.map(item => `${String(item.transId)}:${String(item.transactionStatus)}`));
        for (const key of pass.skip) if (pageKeys.has(key)) skip.add(key);
      }
      const done = await take(items, batchId !== undefined, skip);
      if (!done) {
        if (skip.size > 0) pass.skip = [...skip];
        else delete pass.skip;
        tick.more = true;
        return;
      }
      delete pass.skip;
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
      if (cursor.waiting.length >= MAX_WAITING) { tick.more = true; return; }
      const { items } = await anet.transactions({ batchId: scan.queue[0] }, scan.page);
      const done = await take(
        items,
        false,
        undefined,
        ({ transactionStatus }) => [...DISPUTED, RETURNED].includes(String(transactionStatus)),
      );
      if (!done) { tick.more = true; return; }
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
    if (cursor.pass?.stage === "close") {
      if (await close(cursor.pass)) cursor.pass = null;
      else tick.more = true;
    }
    // What settled since the last pass is news, as is a page paused mid-read.
    if (cursor.pass?.queue?.length || cursor.pass?.skip?.length) tick.more = true;
  }

  return { run };
}
