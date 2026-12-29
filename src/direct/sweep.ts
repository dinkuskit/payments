import { AuthorizeNetError } from "../authorize-net/checkout.js";
import {
  anetCode, ANET_WEBHOOK_PATH, BATCH_RANGE_MS, CAPTURED, CLOCK_MS, DAY_MS, DEAD, DISPUTED, ensureAnetWebhook, OVERDUE_MS, PAGE, REFUNDED, RETURNED,
  settlesAt, UNSETTLED, type createAnetService,
} from "./anet.js";
import { rethrowBudget } from "./budget.js";
import { backoff, iso, LEDGER_KINDS, RETRY_MS } from "./core.js";
import type { AnetKeys } from "./keys.js";
import { QUERY_VALUES, saveCursor } from "./ledger.js";
import type { Tick } from "./reconcile.js";
import { isRecord, publicWebhookUrl, StripeError, type JsonRecord } from "./stripe.js";
import type { CursorRecord } from "./types.js";

const HOUR_MS = 60 * 60 * 1000, DISPUTE_DAYS = 210, FIRST_DAYS = 7;
const OUR_REFERENCE = /^[0-9a-f]{8}\.[0-9A-Za-z]{11}$/;
export const SWEEP_VERSION = 2;
const MAX_LISTS = 2, MAX_UNSETTLED_PAGES = 10, MAX_WAITING = 200, WAITING_SOFT_CAP = 160, MAX_SEEN = 3000;
const MAX_MISSING = 30, MAX_GAP_TRIES = 30, MAX_UNREF_WINDOWS = 16, MAX_UNREF_TRIES = 60, MAX_UNREF_AGE_MS = 24 * HOUR_MS;
const SHARD_CAP = 50, MAX_TWICE = 5, FOLLOW_CALLS = 14, LIST_CALLS = 3;

export type WebhookHealth = "active" | "repaired" | "broken" | "none" | "unknown";
export interface WaitingItem { id: string; status: string; ref: string; tries: number; at: number; m?: number; ta?: number; a?: number }
export interface BatchGap { id: string; sa: number; wf: number; p: number; tr: number; at: number; sk?: string[]; rv?: boolean }
export type RingMeta = [number, number, number, number, number, number];
export type UnrefTuple = [number, number, number, number, number];
export interface SweepSpill { m: RingMeta; g: RingMeta; gs: [number, number, number]; bm: number; u: UnrefTuple[] }

export interface SweepCursor {
  v?: number;
  since: number;
  settledTo: number;
  discoverTo?: number;
  cuts: number;
  seen: string[];
  returnedRescanned?: boolean;
  waiting: WaitingItem[];
  spill?: SweepSpill;
    pass: null | {
    at: number;
    stage: "held" | "unsettled" | "batches" | "close";
    page: number;
    whole: boolean;
    queue: string[] | null;
    bm?: Record<string, number>;
    until: number;
    last: boolean;
    cut: boolean;
    skip?: string[];
    after?: string;
  };
  scan: { at: number; from: number | null; queue: string[]; page: number; skip?: string[]; tries?: number };
  health: { status: WebhookHealth; at: number; next: number } | null;
}

const zRing = (): RingMeta => [0, 0, 0, 0, 0, 0];
const emptySpill = (): SweepSpill => ({ m: zRing(), g: zRing(), gs: [0, 0, 0], bm: 0, u: [] });
export const newSweepCursor = (now: number): SweepCursor => {
  const since = now - FIRST_DAYS * DAY_MS;
  return {
    v: SWEEP_VERSION, since, settledTo: since, discoverTo: since,
    cuts: 0, seen: [], returnedRescanned: true, waiting: [], spill: emptySpill(), pass: null,
    scan: { at: now, from: null, queue: [], page: 1 }, health: null,
  };
};

export function problemCode(error: unknown): string {
  return error instanceof StripeError ? error.code : error instanceof AuthorizeNetError ? anetCode(error) : "internal";
}

const refBucket = (ref: string) => [...ref].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) & 31;
const parseJson = (raw: CursorRecord | undefined) => { try { return raw?.value ? JSON.parse(raw.value) : null; } catch { return null; } };

interface Run { keys: AnetKeys; siteUrl: string; saveWebhook: (webhook: AnetKeys["webhook"]) => Promise<boolean> }

export function createSweep(
  tick: Tick,
  cursor: SweepCursor,
  { anet, core, follow }: Pick<ReturnType<typeof createAnetService>, "anet" | "core" | "follow">,
  cursorKey = `authorize_net:${core.account.accountId}:${core.account.mode}`,
) {
  const { budget, now, storage: { attempts, ledger, cursors } } = tick;
  const sp = (cursor.spill ??= emptySpill());
  sp.bm ??= 0;
  cursor.discoverTo ??= cursor.settledTo;
  cursor.v = SWEEP_VERSION;
  const discover = () => cursor.discoverTo!;

  if (!cursor.returnedRescanned) {
    const kept = cursor.seen.filter(entry => !entry.endsWith(`:${RETURNED}`));
    if (kept.length !== cursor.seen.length && cursor.scan.from === null) cursor.scan.at = Math.min(cursor.scan.at, now());
    cursor.seen = kept;
    cursor.returnedRescanned = true;
  }
  const seen = new Set(cursor.seen), DONE_SET = [...DEAD, ...REFUNDED, ...DISPUTED], REFS = LEDGER_KINDS.slice(2, 4), DISP = LEDGER_KINDS.slice(4);
  const isCap = (s: string) => CAPTURED.includes(s), isDisp = (s: string) => DISPUTED.includes(s), isRef = (s: string) => REFUNDED.includes(s);
  const shardKey = (pfx: string, idx: number | string) => `${cursorKey}:${pfx}:${idx}`;
  const bCache = new Map<number, Record<string, number>>();
  const idKey = ({ id, status }: { id: string; status: string }) => `${id}:${status}`;
  const nextAt = (tries: number) => now() + backoff(tries) - 10_000;
  const unrefOf = (ta: number, a = 0, first = ta, rv = 0): UnrefTuple => [ta - CLOCK_MS, ta + CLOCK_MS, a, first, rv];
  const dropWait = (keep: (w: WaitingItem) => boolean) => { cursor.waiting = cursor.waiting.filter(keep); };
  const readCur = async <D>(key: string) => {
    const s = await cursors.getVersioned(key);
    return [parseJson(s?.value) as D | null, s?.revision ?? null] as const;
  };
  const rwCursor = async <D>(key: string, fn: (cur: D | null) => D | null) => {
    const [cur, rev] = await readCur<D>(key), n = fn(cur);
    return n ? (await saveCursor(cursors, key, rev, n, now())).applied : true;
  };
  const getBucket = async (b: number, need = 2) => {
    if (!(sp.bm & (1 << b))) return {};
    if (!bCache.has(b)) {
      if (!budget.room(need)) return null;
      bCache.set(b, (await readCur<{ m?: Record<string, number> }>(shardKey("r", b)))[0]?.m ?? {});
    }
    return bCache.get(b)!;
  };

  const addUnref = (txAt: number, amt: number, firstAt: number, rev = 0) => {
    const u = unrefOf(txAt, amt, firstAt, rev);
    const hit = sp.u.find(w => u[0] <= w[1] && u[1] >= w[0] && w[2] === amt) ?? (sp.u.length >= MAX_UNREF_WINDOWS ? sp.u[0] : undefined);
    if (hit) {
      hit[0] = Math.min(hit[0], u[0]); hit[1] = Math.max(hit[1], u[1]);
      if (hit[2] !== amt) hit[2] = 0; hit[3] = Math.min(hit[3], firstAt); hit[4] ||= rev;
    } else sp.u.push(u);
  };

  /** Updates flat bucket keys `"r:"+ref` (refcount) and `"q:"+id+":"+status` (1=active spill, 2=retired). */
  async function touchBuckets(changes: Array<[string, number, boolean]>, extra = 0): Promise<boolean> {
    const byB = new Map<number, Array<[string, number, boolean]>>();
    for (const c of changes) { const b = refBucket(c[0].slice(2)); (byB.get(b) ?? byB.set(b, []).get(b)!).push(c); }
    if (!budget.room(byB.size * 2 + extra)) return false;
    for (const [b, list] of byB) {
      if (!await rwCursor<{ m?: Record<string, number> }>(shardKey("r", b), d => {
        const m = isRecord(d?.m) ? { ...d!.m } : {};
        for (const [k, v, add] of list) {
          const nv = add ? (Number(m[k]) || 0) + v : v;
          if (nv > 0) m[k] = nv; else delete m[k];
        }
        if (Object.keys(m).length) sp.bm |= 1 << b; else sp.bm &= ~(1 << b);
        bCache.set(b, m);
        return { m };
      })) return false;
    }
    return true;
  }

  async function appendRing<T extends { at: number }>(ring: RingMeta, pfx: string, items: T[]): Promise<number> {
    let moved = 0;
    while (moved < items.length && budget.room(2)) {
      const left = ring[2] < SHARD_CAP ? SHARD_CAP - ring[2] : 0, target = left ? ring[1] : ring[1] + 1, chunk = items.slice(moved, moved + (left || SHARD_CAP));
      let nextLen = 0;
      if (!await rwCursor<{ i?: T[] }>(shardKey(pfx, target), d => {
        const next = [...(d?.i ?? []), ...chunk]; nextLen = next.length; return { i: next };
      })) break;
      ring[1] = target; ring[2] = nextLen; ring[4] += chunk.length;
      for (const it of chunk) if (!ring[5] || it.at < ring[5]) ring[5] = it.at;
      moved += chunk.length;
    }
    return moved;
  }

  async function stepRing<T extends { at: number }>(
    ring: RingMeta, pfx: string, minCalls: number, onItems: (items: T[]) => Promise<{ next: T[]; changed: boolean; drop?: number }>, onDone?: (next: T[], empty: boolean) => void,
  ) {
    if (!ring[4] || ring[5] > now() || !budget.room(minCalls + 2)) return;
    const key = shardKey(pfx, ring[3]), [cur, rev] = await readCur<{ i?: T[] }>(key), items = cur?.i ?? [];
    let next = items;
    if (items.length) {
      const r = await onItems(items); next = r.next;
      if (r.changed && !(await saveCursor(cursors, key, rev, { i: next }, now())).applied) return;
      if (r.drop) ring[4] = Math.max(0, ring[4] - r.drop);
    }
    if (ring[0] === ring[1]) ring[2] = ring[4] = next.length;
    else if (!next.length) {
      if (ring[3] === ring[0]) ring[0] += 1;
      else if (ring[3] === ring[1]) { ring[1] -= 1; ring[2] = SHARD_CAP; }
    }
    onDone?.(next, !items.length);
    ring[3] = ring[3] >= ring[1] ? ring[0] : ring[3] + 1;
    const t = now(), minAt = next.length ? Math.min(...next.map(i => i.at)) : t;
    if (ring[4] && minAt <= t) tick.more = true;
    ring[5] = !ring[4] ? 0 : minAt <= t ? t : Math.min(minAt, ring[0] === ring[1] ? 9e15 : t + RETRY_MS);
  }

  /** Returns 1 = done, 2 = missing, -1 = failed, 0 = retry. */
  async function followOne(item: WaitingItem): Promise<number> {
    try {
      const f = await follow(item.id);
      if (f === "done") { seen.add(idKey(item)); return 1; }
      item.tries += 1; item.at = nextAt(item.tries);
      if (f !== "missing") return 0;
      tick.problem ??= "transaction_not_found"; item.m = (item.m ?? 0) + 1;
      return 2;
    } catch (error) {
      rethrowBudget(error);
      tick.problem ??= problemCode(error); item.tries += 1; item.at = nextAt(item.tries);
      return -1;
    }
  }

  async function spillItems(items: WaitingItem[]): Promise<boolean> {
    const ch: Array<[string, number, boolean]> = [], fit: WaitingItem[] = [], bs = new Set<number>();
    const cap = sp.m[2] < SHARD_CAP ? SHARD_CAP - sp.m[2] : SHARD_CAP;
    for (const i of items) {
      if (fit.length >= cap) break;
      const k = idKey(i), add = [i.ref ? refBucket(i.ref) : -1, refBucket(k)].filter(b => b >= 0 && !bs.has(b));
      if (!budget.room((bs.size + add.length) * 2 + 2)) break;
      for (const b of add) bs.add(b);
      fit.push(i);
      if (i.ref) ch.push([`r:${i.ref}`, 1, true]);
      ch.push([`q:${k}`, 1, false]);
    }
    if (!fit.length || !await appendRing(sp.m, "ms", fit) || !await touchBuckets(ch)) return false;
    const movedSet = new Set(fit);
    for (const it of fit) if (!it.ref) addUnref(it.ta ?? it.at, it.a ?? 0, it.ta ?? now());
    dropWait(it => !movedSet.has(it));
    return fit.length === items.length;
  }

  const spillOverflow = async (limit: number) => {
    const pick = cursor.waiting.filter(i => i.tries > 0).sort((a, b) => (b.m ?? 0) - (a.m ?? 0) || b.tries - a.tries || a.at - b.at).slice(0, limit);
    if (pick.length) await spillItems(pick);
  };
  const ensureCapacity = async () => (cursor.waiting.length >= WAITING_SOFT_CAP && await spillOverflow(SHARD_CAP), cursor.waiting.length < MAX_WAITING);
  const advanceSettledTo = () => {
    const t = sp.g[4] > 0 && sp.gs[0] > 0 ? Math.min(discover(), sp.gs[0]) : discover();
    if (t > cursor.settledTo) cursor.settledTo = t;
  };
  async function recordGap(gap: BatchGap) {
    if (await appendRing(sp.g, "gs", [gap]) !== 1) return false;
    sp.gs[0] = sp.gs[0] ? Math.min(sp.gs[0], gap.wf) : gap.wf;
    sp.gs[1] = Math.max(sp.gs[1], gap.sa);
    if (gap.rv) sp.gs[2] = 1;
    return true;
  }

  const keepSkip = <T>(h: { skip?: string[] }, items: T[], f: (x: T) => string) => {
    const p = h.skip;
    if (!p?.length) return new Set<string>();
    const a = new Set(items.map(f));
    return new Set(p.filter(k => a.has(k)));
  };
  const setSkip = (h: { skip?: string[] }, s: Set<string>) => { if (s.size) h.skip = [...s]; else delete h.skip; };

  async function readPage(params: JsonRecord, page: number, settled: boolean, holder: { skip?: string[] }, filter?: (i: JsonRecord) => boolean, save = 0) {
    if (cursor.waiting.length >= MAX_WAITING && !await ensureCapacity()) { tick.more = true; return "pause" as const; }
    const { items, total } = await anet.transactions(params, page), skip = keepSkip(holder, items, i => `${String(i.transId)}:${String(i.transactionStatus)}`);
    const done = await take(items, settled, skip, filter, save), full = items.length === PAGE;
    if (!done) { setSkip(holder, skip); tick.more = true; return "pause" as const; }
    delete holder.skip;
    return full ? "next" as const : (page - 1) * PAGE + items.length < total ? "short" as const : "done" as const;
  }

  async function drain(again = false): Promise<boolean> {
    const toSpill: WaitingItem[] = [];
    let ok = true;
    for (const item of cursor.waiting.filter(({ at, tries }) => at <= now() && again === tries > 0).sort((a, b) => a.at - b.at)) {
      if (!budget.room(FOLLOW_CALLS)) { ok = !(tick.more = true); break; }
      const r = await followOne(item);
      if (r === 1) dropWait(other => other !== item);
      else if (r === 2 && (item.m ?? 0) >= MAX_MISSING) toSpill.push(item);
      if (r < 0) { ok = false; break; }
    }
    if (toSpill.length) await spillItems(toSpill);
    if (ok && again && cursor.waiting.length > WAITING_SOFT_CAP) await spillOverflow(Math.min(SHARD_CAP, cursor.waiting.length - WAITING_SOFT_CAP));
    return ok;
  }

  async function take(items: JsonRecord[], settled = false, skip?: Set<string>, filterItem?: (item: JsonRecord) => boolean, save = 0): Promise<boolean> {
    if (!await ensureCapacity()) return false;
    const waiting = new Set(cursor.waiting.map(idKey)), seenInPage = new Set<string>();
    const fresh: Array<[string, string, string, number, number | undefined, string, boolean, boolean]> = [];
    let full = true;
    for (const item of items) {
      if (filterItem && !filterItem(item)) continue;
      const id = String(item.transId), status = String(item.transactionStatus), ref = String(item.invoiceNumber ?? "");
      const at = Date.parse(String(item.submitTimeUTC)), sNum = Number(item.settleAmount);
      const amt = Number.isFinite(sNum) && sNum > 0 ? Math.round(sNum * 100) : undefined, key = `${id}:${status}`;
      if (seenInPage.has(key)) continue;
      seenInPage.add(key);
      const live = !DONE_SET.includes(status), ours = OUR_REFERENCE.test(ref);
      const relevant = live && status !== RETURNED ? ours : settled || !DEAD.includes(status) || ["voided", "settlementError"].includes(status);
      if (!relevant || seen.has(key) || waiting.has(key) || skip?.has(key)) continue;
      const m = await getBucket(refBucket(key), 3 + save);
      if (!m) { full = false; break; }
      if (m[`q:${key}`]) { skip?.add(key); continue; }
      fresh.push([id, status, ref, at, amt, key, live, ours]);
    }
    if (!fresh.length) return full;

    const ledgerIds = new Set<string>();
    for (const [id, status, , , , , live] of fresh) {
      const kinds = status === "voided" || UNSETTLED.includes(status) ? LEDGER_KINDS.slice(0, 4)
        : isRef(status) ? REFS
        : status === "chargeback" ? [DISP[0]]
        : status === "chargebackReversal" ? [DISP[1]]
        : live && isCap(status) ? [LEDGER_KINDS[0]] : [];
      for (const k of kinds) ledgerIds.add(core.ledgerId(k, id));
    }
    if (ledgerIds.size > 0 && !budget.room(1 + save)) return false;
    const saved = ledgerIds.size === 0 ? new Map() : await ledger.getMany([...ledgerIds]);
    type LK = (typeof LEDGER_KINDS)[number];
    const has = (id: string, ...of: LK[]) => of.some(kind => saved.has(core.ledgerId(kind, id)));

    for (let index = 0; index < fresh.length;) {
      const batch: typeof fresh = [], batchRefs = new Set<string>();
      while (index < fresh.length) {
        const c = fresh[index], needRef = c[6] || (c[7] && isDisp(c[1]));
        if (needRef && !batchRefs.has(c[2]) && batchRefs.size >= QUERY_VALUES) break;
        if (needRef) batchRefs.add(c[2]);
        batch.push(c); index += 1;
      }
      if (batchRefs.size > 0 && !budget.room(1 + save)) return false;
      const rows = batchRefs.size === 0 ? [] : (await attempts.query({ where: { invoiceRef: { in: [...batchRefs] } }, limit: 100 })).items.map(({ data }) => data);
      const rowByRef = new Map(rows.map(row => [row.invoiceRef, row]));

      for (const [id, status, ref, at, amt, key, live] of batch) {
        if (cursor.waiting.length >= MAX_WAITING && !await ensureCapacity()) return false;
        const row = rowByRef.get(ref);
        const known = row && (row.status === "paid" || row.status === "review" || (row.status === "held" && !isCap(status)));
        const undone = (status === "voided" || UNSETTLED.includes(status)) && (has(id, ...REFS) || (has(id, "capture") && !has(id, "void")));
        const recovered = isCap(status) && row?.paymentId === id && UNSETTLED.some(failed => row.reason === `payment_${failed}`);
        const news = undone || recovered || (live ? row !== undefined && !(known && (!isCap(status) || has(id, "capture")))
          : isRef(status) ? !has(id, ...REFS)
          : status === "chargeback" ? !has(id, DISP[0]) || (row?.paymentId === id && row.status === "paid")
          : status === "chargebackReversal" ? !has(id, DISP[1]) || (row?.paymentId === id && row.reason === "payment_chargeback")
          : false);
        const unpaid = (live || isDisp(status)) && row && (!row.paymentId || row.status === "held") && core.isOurs(row);
        if (news) { cursor.waiting.push({ id, status, ref: unpaid ? ref : "", tries: 0, at: now(), ta: Number.isFinite(at) ? at : undefined, a: amt }); waiting.add(key); }
        else if (status !== "voided" || !(now() - at < HOUR_MS)) seen.add(key);
        else skip?.add(key);
      }
    }
    return full;
  }

  const advanceBatch = async (q: string[], st: "pause" | "next" | "short" | "done", onNext: () => void, onShort: () => Promise<boolean> | boolean, onDone: () => void) => {
    if (st === "pause" || (st === "short" && !await onShort())) return false;
    if (st === "next") onNext();
    else { q.shift(); onDone(); }
    return true;
  };

  async function step(pass: NonNullable<SweepCursor["pass"]>): Promise<void> {
    if (pass.stage === "batches" && pass.queue === null) {
      const from = discover(), at = now(), until = Math.min(at, from + BATCH_RANGE_MS), batches = await anet.batches(from - CLOCK_MS, until);
      Object.assign(pass, { queue: batches.map(b => b.batchId), bm: Object.fromEntries(batches.map(b => [b.batchId, b.settledAt])), until, last: until === at, page: 1 });
      delete pass.skip;
    } else {
      const batchId = pass.stage === "batches" ? pass.queue![0] : undefined;
      const st = await readPage(batchId ? { batchId } : pass.stage === "held" ? { status: "pendingApproval" } : {}, pass.page, batchId !== undefined, pass);
      if (st === "short") pass.whole = false;
      if (batchId) {
        pass.cut ||= st === "short";
        if (!await advanceBatch(pass.queue!, st, () => { pass.page += 1; }, async () => {
          const sa = pass.bm?.[batchId] ?? pass.until;
          return await recordGap({ id: batchId, sa, wf: Math.max(cursor.settledTo, sa - CLOCK_MS), p: pass.page, tr: 1, at: nextAt(1) }) || (tick.more = true, false);
        }, () => { pass.page = 1; })) return;
      } else {
        if (st === "pause") return;
        if (st === "next") pass.whole = false;
        if (st === "next" && pass.page < MAX_UNSETTLED_PAGES) pass.page += 1;
        else { pass.stage = pass.stage === "held" ? "unsettled" : "batches"; pass.page = 1; }
      }
    }
    if (pass.stage !== "batches" || pass.queue === null || pass.queue.length > 0) return;
    cursor.discoverTo = pass.until; cursor.cuts = 0; delete pass.bm;
    advanceSettledTo();
    if (pass.last || pass.cut) pass.stage = "close"; else pass.queue = null;
  }

  async function close(pass: NonNullable<SweepCursor["pass"]>): Promise<boolean> {
    if (!pass.whole) return true;
    const traces = new Set(cursor.waiting.map(({ ref }) => ref).filter(Boolean));
    const unrefs: UnrefTuple[] = [...cursor.waiting.filter(w => !w.ref).map(u => unrefOf(u.ta ?? u.at, u.a)), ...sp.u];
    do {
      if (!budget.room(2)) return false;
      const { items, cursor: rest } = await attempts.query({
        where: { dueAt: { lte: iso(pass.at + OVERDUE_MS) } }, orderBy: { dueAt: "asc" }, limit: 100, ...(pass.after ? { cursor: pass.after } : {}),
      });
      const skip = keepSkip(pass, items, ({ id }) => id), pause = () => (setSkip(pass, skip), false);
      for (const { data: row } of items) {
        const rc = Date.parse(row.createdAt), rs = settlesAt(row);
        if (skip.has(row.id) || row.status !== "open" || row.sessionId === null || rs > pass.at || rc < cursor.since ||
          row.leaseUntil >= now() || !core.isOurs(row) || traces.has(row.invoiceRef)) continue;
        try {
          const m = await getBucket(refBucket(row.invoiceRef));
          if (!m) return pause();
          if ((m[`r:${row.invoiceRef}`] ?? 0) > 0) { skip.add(row.id); continue; }
        } catch (error) { pause(); rethrowBudget(error); return false; }
        const bu = unrefs.find(w => rc <= w[1] && rs >= w[0] && (!w[2] || row.amountMinor === w[2]));
        const bg = !bu && sp.g[4] > 0 && rc <= sp.gs[1] + CLOCK_MS;
        const rev = bu ? bu[4] : bg ? sp.gs[2] : -1;
        if (rev < 0 || (rev > 0 && now() > rs + DAY_MS)) {
          if (!budget.room(1)) return pause();
          if (await tick.close(row, rev > 0)) continue;
        }
        skip.add(row.id);
      }
      delete pass.skip;
      pass.after = rest;
    } while (pass.after);
    return true;
  }

  const markGapRv = (g?: BatchGap) => { if (g) g.rv = true; tick.problem ??= "sweep_gap_review"; };
  async function scanStep(): Promise<void> {
    const { scan } = cursor, clear = () => { scan.page = 1; delete scan.tries; };
    if (!scan.queue.length) {
      const until = Math.min(scan.from! + BATCH_RANGE_MS, scan.at);
      scan.queue = (await anet.batches(scan.from!, until)).map(({ batchId }) => batchId);
      scan.from = until; delete scan.skip; clear();
    } else {
      const st = await readPage({ batchId: scan.queue[0] }, scan.page, false, scan, ({ transactionStatus: s }) => isDisp(String(s)) || s === RETURNED);
      if (!await advanceBatch(scan.queue, st, () => { scan.page += 1; delete scan.tries; }, async () => {
        scan.tries = (scan.tries ?? 0) + 1;
        if (scan.tries < MAX_GAP_TRIES || !await recordGap({ id: scan.queue[0], sa: scan.at, wf: cursor.settledTo, p: scan.page, tr: scan.tries, at: nextAt(scan.tries), rv: true })) {
          tick.more = true; return false;
        }
        markGapRv(); return true;
      }, clear)) return;
    }
    if (!scan.queue.length && scan.from! >= scan.at) scan.from = null;
  }

  async function checkWebhook({ keys, siteUrl, saveWebhook }: Run): Promise<void> {
    if ((cursor.health && cursor.health.next > now()) || !budget.room(4)) return;
    const is = (status: WebhookHealth, wait = DAY_MS) => { cursor.health = { status, at: now(), next: now() + wait }; };
    const url = publicWebhookUrl(siteUrl, ANET_WEBHOOK_PATH);
    if (!url) return is("none");
    try {
      const { webhook, changed } = await ensureAnetWebhook(anet, url);
      if ((webhook?.webhookId !== keys.webhook?.webhookId || webhook?.url !== keys.webhook?.url) && !await saveWebhook(webhook)) return;
      is(!webhook ? "broken" : changed ? "repaired" : "active");
    } catch (error) {
      rethrowBudget(error);
      tick.problem ??= problemCode(error); is("unknown", HOUR_MS);
    }
  }

  const tryClose = async () => {
    if (cursor.pass?.stage !== "close") return true;
    if (await close(cursor.pass)) { cursor.pass = null; return true; }
    return !(tick.more = true);
  };

  const retrySpill = () => {
    const unrefDone: Array<[number, number, number]> = [];
    return stepRing<WaitingItem>(sp.m, "ms", FOLLOW_CALLS + 5, async items => {
      const next: WaitingItem[] = [], ch: Array<[string, number, boolean]> = []; let changed = false, drop = 0;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.at <= now() && ch.length <= 2 && budget.room(FOLLOW_CALLS + 5 + ch.length * 2)) {
          changed = true;
          const r = await followOne(item);
          if (r === 1) { drop += 1; if (item.ref) ch.push([`r:${item.ref}`, -1, true]); ch.push([`q:${idKey(item)}`, 0, false]); continue; }
          const ta = item.ta ?? now();
          if (r === 2 && !item.ref && (item.tries >= MAX_UNREF_TRIES || now() - ta >= MAX_UNREF_AGE_MS)) {
            unrefDone.push([item.ta ?? item.at, item.a ?? 0, ta]); drop += 1; ch.push([`q:${idKey(item)}`, 2, false]); continue;
          }
          next.push(item);
          if (r < 0) { next.push(...items.slice(i + 1)); break; }
        } else next.push(item);
      }
      if (changed && ch.length && !await touchBuckets(ch, 1)) return { next: items, changed: false };
      return { next, changed, drop };
    }, () => {
      for (const [at, a, ta] of unrefDone) addUnref(at, a, ta, 1);
      sp.u = sp.u.filter(w => sp.m[4] > 0 || now() <= w[1] + OVERDUE_MS + DAY_MS);
    });
  };

  async function run(options: Run): Promise<void> {
    try {
      if (await drain()) {
        if (sp.m[4] > 0 && sp.m[5] <= now()) await retrySpill();
        if (cursor.waiting.length >= WAITING_SOFT_CAP) await drain(true);
        await checkWebhook(options);
        const { scan } = cursor;
        if (scan.from === null && now() - scan.at >= DAY_MS && budget.room(1 + MAX_TWICE)) {
          cursor.scan = { at: now(), from: now() - DISPUTE_DAYS * DAY_MS, queue: [], page: 1 };
          const twice = (await attempts.query({ where: { reason: "paid_twice" }, limit: 100 })).items.map(({ data }) => data);
          for (const row of twice.sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1)).slice(0, MAX_TWICE)) await tick.wake(row);
        }
        cursor.pass ??= { at: now(), stage: "held", page: 1, whole: true, queue: null, until: 0, last: false, cut: false };
        for (let lists = 0; lists < MAX_LISTS; lists += 1) {
          if (!await tryClose()) break;
          if (!budget.room(LIST_CALLS)) { tick.more = true; break; }
          if (cursor.scan.from !== null && lists === 1 && cursor.pass?.stage !== "unsettled") await scanStep();
          else if (cursor.pass) await step(cursor.pass);
          else break;
          if (!await drain()) break;
        }
        await tryClose();
        if (cursor.pass?.queue?.length || cursor.pass?.skip?.length || cursor.scan.skip?.length) tick.more = true;
      }
      await stepRing<BatchGap>(sp.g, "gs", LIST_CALLS, async gaps => {
        const next: BatchGap[] = []; let changed = false, drop = 0;
        for (const g of gaps) {
          if (g.at <= now() && budget.room(LIST_CALLS + 2)) {
            changed = true;
            const holder = { skip: g.sk };
            let st: Awaited<ReturnType<typeof readPage>>;
            try { st = await readPage({ batchId: g.id }, g.p, true, holder, undefined, 1); } catch (error) {
              rethrowBudget(error);
              tick.problem ??= problemCode(error); st = "short";
            }
            if (holder.skip) g.sk = holder.skip; else delete g.sk;
            if (st === "done") { drop += 1; continue; }
            if (st === "next") { g.p += 1; g.tr = 0; g.at = now(); tick.more = true; }
            else if (st === "short") { g.tr += 1; g.at = nextAt(g.tr); if (g.tr >= MAX_GAP_TRIES) markGapRv(g); }
            else tick.more = true;
          }
          next.push(g);
        }
        return { next, changed, drop };
      }, next => {
        if (!sp.g[4]) sp.gs = [0, 0, 0];
        else if (sp.g[0] === sp.g[1] && next.length) sp.gs = [Math.min(...next.map(g => g.wf)), Math.max(...next.map(g => g.sa)), next.some(g => g.rv) ? 1 : 0];
        else if (next.some(g => g.rv)) sp.gs[2] = 1;
        advanceSettledTo();
      });
      await drain(true);
      await retrySpill();
    } finally { cursor.seen = [...seen].slice(-MAX_SEEN); }
  }

  return { run };
}
