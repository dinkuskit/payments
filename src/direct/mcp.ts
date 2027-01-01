import type { RouteEntry } from "emdash/plugin";
import { createBudget } from "./budget.js";
import { isPlainRecord, isPositive, requireInput } from "./core.js";
import { financialEventEvidence, settlementIdentity } from "./evidence.js";
import { directStorage, ledgerEventId, QUERY_VALUES, type DirectStorage } from "./ledger.js";
import { DIRECT_ATTEMPT_STATUSES } from "./types.js";
import { isString, type JsonRecord } from "./validation.js";

export const LOOKUP_ID = /^[A-Za-z0-9_.:-]{1,500}$/;
const validId = (value: unknown): value is string => isString(value) && LOOKUP_ID.test(value);

type Reads = { [K in "attempts" | "ledger"]: Pick<DirectStorage[K], "query"> };

// MCP metadata is stripped at build time. Enforce the same boundary on direct POSTs.
const read = (hint: string, run: (input: JsonRecord, rows: Reads) => Promise<object | null>): RouteEntry => ({
  public: false, permission: "plugins:read", methods: ["POST"],
  async handler({ user, input }, ctx) {
    if (!user?.id || (user.role !== 40 && user.role !== 50)) throw new Error("Not authorized");
    try {
      requireInput(isPlainRecord(input));
      const result = await run(input, directStorage(ctx.storage));
      if (result !== null) return result;
    } catch {
      // Never forward storage exceptions, provider data or caller input.
      throw new Error("Payment read unavailable");
    }
    // Only a local pagination refusal returns null. EmDash 1.8 recognizes this
    // shape natively; its sandbox forwards the message with HTTP 400.
    throw Object.assign(new Error(hint), { name: "PluginRouteError", code: "READ_LIMIT", status: 422 });
  },
});

export const paymentReads = {
  "mcp/status": read("Too many matches. Look up a specific paymentId.", async (input, { attempts }) => {
    const keys = Object.keys(input), [key] = keys;
    requireInput(keys.length === 1 && (key === "orderId" || key === "paymentId") && validId(input[key]));
    const page = await attempts.query({ where: { [key]: input[key] }, limit: 20 });
    if (page.cursor) return null;
    // Pre-creation cancellation fences use placeholder money and account fields.
    return { attempts: page.items.filter(({ data }) => !data.cancelTombstone).map(({ data }) => {
      const { status } = data;
      const { provider, mode, amountMinor, currency } = settlementIdentity(data);
      requireInput(DIRECT_ATTEMPT_STATUSES.includes(status) && currency === "USD" && isPositive(amountMinor));
      return { status, provider, mode, amountMinor, currency };
    }) };
  }),
  "mcp/sales": read("Sales request too broad. Retry with fewer orderIds.", async (input, { ledger }) => {
    const ids = input.orderIds;
    requireInput(Object.keys(input).every(key => key === "orderIds"));
    requireInput(ids === undefined || (Array.isArray(ids) && ids.length > 0 && ids.length <= QUERY_VALUES && ids.every(validId)));
    const totals = { live: { count: 0, grossMinor: 0 }, test: { count: 0, grossMinor: 0 } };
    const budget = createBudget(), rows = budget.wrap(ledger);
    let cursor: string | undefined;
    // One immutable capture per provider operation, including standalone sales.
    // Never expose a storage cursor or return a partial sum as the store total.
    do {
      if (!budget.left()) return null;
      requireInput(budget.room(1));
      const page = await rows.query({
        where: { operationType: "capture", ...(ids ? { orderId: { in: ids } } : {}) }, limit: 100, cursor,
      });
      for (const { id, data } of page.items) {
        const fact = financialEventEvidence(data);
        requireInput(fact.operationType === "capture" && id === data.id && id === ledgerEventId(fact) &&
          fact.currency === "USD" && isPositive(fact.amountMinor));
        const total = totals[fact.mode];
        total.count++;
        total.grossMinor += fact.amountMinor;
        requireInput(isPositive(total.grossMinor));
      }
      cursor = page.cursor;
    } while (cursor);
    return { currency: "USD", ...totals };
  }),
};
