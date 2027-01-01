import type { SandboxedPlugin } from "emdash/plugin";
import { z } from "zod";
import { QUERY_VALUES } from "./direct/ledger.js";
import { LOOKUP_ID, paymentReads } from "./direct/mcp.js";
import { DIRECT_ATTEMPT_STATUSES, DIRECT_MODES, DIRECT_PROVIDERS } from "./direct/types.js";
import { settlementRoutes } from "./direct/routes.js";
import { directScreen, UNREADABLE } from "./direct/screen.js";

// Build-only schemas: EmDash emits these in the manifest, not the sandbox.
const id = z.string().regex(LOOKUP_ID);
const total = z.strictObject({ count: z.int().nonnegative(), grossMinor: z.int().nonnegative() });

/**
 * Payments talks to Stripe or Authorize.net with the store's own keys and to nobody
 * else. A store that used hosted Connect (up to v0.6.1) still has its encrypted
 * `registry_session` setting; nothing here reads, needs or removes it.
 */
const plugin: SandboxedPlugin = {
  routes: {
    admin: {
      public: false,
      permission: "plugins:manage",
      methods: ["POST"],
      handler: async (routeCtx, ctx) => {
        if (!routeCtx.user) return UNREADABLE;
        const input = routeCtx.input && typeof routeCtx.input === "object" ? routeCtx.input as Record<string, unknown> : {};
        try { return await directScreen(ctx, input); } catch { return UNREADABLE; }
      },
    },
    ...settlementRoutes,
    ...paymentReads,
  },
  mcp: { tools: {
    payments_status_show: {
      description: "Read locally recorded payment attempts by exactly one provider paymentId or store orderId. No provider refresh.",
      route: "mcp/status", destructive: false,
      input: z.strictObject({ paymentId: id.optional(), orderId: id.optional() }),
      output: z.strictObject({ attempts: z.array(z.strictObject({
        status: z.enum(DIRECT_ATTEMPT_STATUSES), provider: z.enum(DIRECT_PROVIDERS), mode: z.enum(DIRECT_MODES),
        amountMinor: z.int().positive(), currency: z.literal("USD"),
      })) }),
    },
    payments_sales_summary: {
      description: "Read recorded gross USD captures in cents and counts, before refunds, separately for live and test. For large stores narrow to orderIds.",
      route: "mcp/sales", destructive: false,
      input: z.strictObject({ orderIds: z.array(id).min(1).max(QUERY_VALUES).optional() }),
      output: z.strictObject({ currency: z.literal("USD"), live: total, test: total }),
    },
  } },
};
export default plugin;
