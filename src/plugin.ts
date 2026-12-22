import type { SandboxedPlugin } from "emdash/plugin";
import { businessCountry } from "./business-country.js";
import { settlementRoutes } from "./direct/routes.js";
import { directScreen, withKeyForm, type Notice } from "./direct/screen.js";
import { createRegistryConnection, type RegistryConfig, safeResponse } from "./registry/connection.js";
import { renderSetupScreen } from "./registry/setup.js";

export type PaymentsPluginConfig = RegistryConfig;
export const PRODUCTION_STATUS_ENDPOINT = "https://payments.dinkuskit.com/v1/status";
const DEFAULT_CONFIG: PaymentsPluginConfig = Object.freeze({
  endpoint: { status: PRODUCTION_STATUS_ENDPOINT },
});

function buildConnection(ctx: {
  kv: Parameters<typeof createRegistryConnection>[0]["kv"];
  settings: Parameters<typeof createRegistryConnection>[0]["settings"];
  http?: Parameters<typeof createRegistryConnection>[0]["http"];
  site: Parameters<typeof createRegistryConnection>[0]["site"];
  plugin?: Parameters<typeof createRegistryConnection>[0]["plugin"];
}, config: RegistryConfig) {
  return createRegistryConnection({ ...ctx, config });
}

// A saved sign-in whose status could not be read in the same request.
function authorizedOr(result: Awaited<ReturnType<ReturnType<typeof createRegistryConnection>["exchange"]>>) {
  return result.state === "ready" && result.status === undefined ? { state: "authorized" } : result;
}

export function createPaymentsPlugin(config: PaymentsPluginConfig = DEFAULT_CONFIG): SandboxedPlugin {
  return {
  hooks: {
    // Uninstall cancels only this plugin's DinkusKit key (connect-uninstall-cancels-key-134).
    // The store, Commerce's and Ship's keys and the Stripe account stay as they are.
    "plugin:uninstall": async (_event, ctx) => {
      await buildConnection(ctx, config).cancelKey();
    },
  },
  routes: {
    admin: {
      public: false,
      permission: "plugins:manage",
      methods: ["POST"],
      handler: async (routeCtx, ctx) => {
        if (!routeCtx.user) return renderSetupScreen({ state: "failed", message: "connection_unavailable" });
        const input = routeCtx.input && typeof routeCtx.input === "object" ? routeCtx.input as Record<string, unknown> : {};
        const user = routeCtx.user;
        // A store with its own Stripe key never asks DinkusKit.com anything from this page.
        let notice: Notice | undefined;
        try {
          const direct = await directScreen(ctx, input);
          if (direct.screen) return direct.screen;
          notice = direct.notice;
          if (direct.handled) input.type = "page_load";
        } catch {
          return { blocks: [
            { type: "header", text: "Payment setup" },
            { type: "banner", variant: "error", title: "Payment settings couldn't be read", description: "Reload this page to see what is saved before trying again." },
          ] };
        }
        const connection = buildConnection(ctx, config);
        const show = (...args: Parameters<typeof renderSetupScreen>) => withKeyForm(renderSetupScreen(...args), notice);
        const type = input.type;
        const actionId = input.action_id;
        try {
          // The business-country form sends the owner's choice with Set up Stripe.
          if (type === "form_submit" && actionId === "setup_processor") {
            const values = input.values && typeof input.values === "object" ? input.values as Record<string, unknown> : {};
            // Refresh the current state for an invalid form, without starting Stripe setup.
            if (!businessCountry(values.businessCountry)) {
              return show(await connection.status(user), { invalidCountry: true });
            }
            return show(await connection.setupProcessor(user, values.businessCountry));
          }
          if (type === "block_action" && typeof actionId === "string") {
            if (actionId === "check_provider_identity") return show(await connection.providerIdentity(routeCtx.user));
            if (actionId === "setup_processor") return show(await connection.setupProcessor(routeCtx.user));
            if (actionId === "connect") return show(await connection.start(routeCtx.user));
            // Approve once (store-connect-approve-once-125): join the store DinkusKit.com already knows.
            if (actionId === "finish_setup") return show(await connection.finishSetup(routeCtx.user));
            if (actionId === "continue" || actionId === "check") return show(authorizedOr(await connection.exchange(user)));
          }
          // DinkusKit's Approve sends the owner back to this page, so a pending
          // sign-in is checked on load; anything else is the usual status read.
          return show(authorizedOr(await connection.exchange(user, { wait: false })));
        } catch {
          return show({ state: "failed", message: "connection_unavailable" });
        }
      },
    },
    "store-proof": {
      public: true,
      methods: ["GET"],
      response: "raw",
      request: { body: "none" },
      handler: async (routeCtx, ctx) => {
        const query = routeCtx.input && typeof routeCtx.input === "object" ? routeCtx.input as Record<string, unknown> : {};
        if (Object.keys(query).length !== 1 || typeof query.connection_id !== "string") return safeResponse(400, { error: "invalid_request" });
        try {
          const receipt = await buildConnection(ctx, config).receipt(query.connection_id);
          return receipt ? safeResponse(200, receipt) : safeResponse(404, { error: "not_found" });
        } catch {
          return safeResponse(503, { error: "connection_unavailable" });
        }
      },
    },
    ...settlementRoutes,
  },
  };
}

const plugin: SandboxedPlugin = createPaymentsPlugin();
export default plugin;
