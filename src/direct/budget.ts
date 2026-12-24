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
  const rows = <T>(from: RowStore<T>): RowStore<T> => ({
    get: counted(id => from.get(id)),
    getMany: counted(ids => from.getMany(ids)),
    compareAndSet: counted((id, revision, data) => from.compareAndSet(id, revision, data)),
    updateIf: counted((id, args) => from.updateIf(id, args)),
    query: counted(options => from.query(options)),
  });

  return {
    counted,
    used: () => used,
    /** Calls left for work, beyond those kept back. */
    left: () => CALL_LIMIT - reserved - used,
    /** Whether a call or deadline was actually refused in this request. */
    exhausted: () => spentOut,
    /** Keep this many calls back for the end of the request. */
    reserve(calls: number) { reserved = calls; },
    /** Whether work of up to this many calls may still begin. */
    room: (calls: number) => used + reserved + calls <= CALL_LIMIT && clock() - startedAt < BEGIN_MS,
    storage: ({ attempts, ledger, operations, cursors }: DirectStorage): DirectStorage => ({
      attempts: rows(attempts), ledger: rows(ledger), operations: rows(operations),
      cursors: {
        getVersioned: counted(id => cursors.getVersioned(id)),
        compareAndSet: counted((id, revision, data) => cursors.compareAndSet(id, revision, data)),
      },
    }),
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
