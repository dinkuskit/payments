import type { DirectStorage, RowStore } from "./ledger.js";
import type { StripeFetch } from "./stripe.js";

/** EmDash ends a sandboxed request at its 31st settings, storage or network call. */
export const CALL_LIMIT = 30;
/** EmDash ends it after 30 seconds as well. Nothing new is begun after the first time, and no provider is waited for past the second. */
const BEGIN_MS = 10_000;
const DEADLINE_MS = 24_000;

/** The request has no calls or no time left. Every step is safe to stop after, so the next request goes on from here. */
export class BudgetError extends Error {
  constructor() {
    super("budget_spent");
    this.name = "BudgetError";
  }
}
export const rethrowBudget = (error: unknown) => { if (error instanceof BudgetError) throw error; };

/** Counts every call one request makes out of the sandbox, and refuses the one that would be too many. */
export function createBudget(clock: () => number = Date.now) {
  const startedAt = clock();
  let used = 0, reserved = 0, spentOut = false;
  const refuse = (): never => {
    spentOut = true;
    throw new BudgetError();
  };
  const spend = () => {
    if (used + reserved >= CALL_LIMIT) refuse();
    used += 1;
  };
  const counted = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    spend();
    return call(...args);
  };
  const wrap = <T extends object>(from: T): T => new Proxy(from, {
    get(o, k) {
      const v = Reflect.get(o, k, o);
      return typeof v === "function" ? counted((...a: unknown[]) => (v as (...x: unknown[]) => Promise<unknown>).apply(o, a)) : v;
    },
  });

  return {
    counted,
    wrap,
    used: () => used,
    /** Calls left for work, beyond those kept back. */
    left: () => CALL_LIMIT - reserved - used,
    /** Whether a call or deadline was actually refused in this request. */
    exhausted: () => spentOut,
    /** Keep this many calls back for the end of the request. */
    reserve(calls: number) { reserved = calls; },
    reserved: () => reserved,
    /** Whether work of up to this many calls may still begin. */
    room: (calls: number) => used + reserved + calls <= CALL_LIMIT && clock() - startedAt < BEGIN_MS,
    storage: (s: DirectStorage): DirectStorage => ({
      attempts: wrap(s.attempts), ledger: wrap(s.ledger), operations: wrap(s.operations),
      ...(s.cursors ? { cursors: wrap(s.cursors) } : {}),
    }) as DirectStorage,
    fetch: (from: StripeFetch): StripeFetch => async (url, init) => {
      const left = startedAt + DEADLINE_MS - clock();
      if (left <= 0) refuse();
      spend();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Cut short, it is an answer that was lost, which every caller has to expect anyway.
        return await Promise.race([from(url, init), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new BudgetError()), left); })]);
      } finally { clearTimeout(timer); }
    },
  };
}
export type Budget = ReturnType<typeof createBudget>;

export function perCall<O extends { budget?: Budget; storage: DirectStorage; now?: () => number }, T extends object>(
  options: O, clientKey: keyof O, make: (opts: O) => T, reserves: Record<string, number>,
): T {
  const base = make(options);
  if (options.budget) return base;
  return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, typeof v === "function" && reserves[k] ? (...a: never[]) => {
    const b = createBudget(options.now); b.reserve(reserves[k]);
    return (make({ ...options, budget: b, storage: b.storage(options.storage), [clientKey]: b.wrap(options[clientKey] as object) })[k as keyof T] as (...x: never[]) => unknown)(...a);
  } : v])) as T;
}
