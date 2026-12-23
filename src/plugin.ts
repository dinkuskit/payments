import type { SandboxedPlugin } from "emdash/plugin";
import { settlementRoutes } from "./direct/routes.js";
import { directScreen, UNREADABLE } from "./direct/screen.js";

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
  },
};
export default plugin;
