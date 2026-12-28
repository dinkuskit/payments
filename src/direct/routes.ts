import type { SandboxedPlugin } from "emdash/plugin";
import { AuthorizeNetError } from "../authorize-net/checkout.js";
import { AuthorizeNetWebhookError } from "../authorize-net/webhook.js";
import { anetCode, createAnetClient, createAnetService, verifyAnetEvent } from "./anet.js";
import { HOST_PROOF_KEY_SETTING, HostProofError, parseHostProofKeyRing } from "./evidence.js";
import {
  allSavedKeys, findKeyForIdentity, PROVIDER_KEYS_SETTING, readProviderKeys, serializeProviderKeys,
  type AnetKeys, type DirectKey, type SavedKeys, type StripeKeys,
} from "./keys.js";
import { DirectLedgerError, directStorage } from "./ledger.js";
import { runReconcile } from "./reconcile.js";
import { acknowledge, createDirectService, SettlementRefusal } from "./service.js";
import { createStripeClient, StripeError, verifyStripeEvent, type StripeFetch } from "./stripe.js";

type Routes = NonNullable<SandboxedPlugin["routes"]>;
type RouteHandler = Extract<Routes[string], (...args: never[]) => unknown>;
type RouteContext = Parameters<RouteHandler>[0];
type Context = Parameters<RouteHandler>[1];

/** Every provider's signature header, then Authorize.net's notification ID. EmDash drops a header the route does not declare. */
export const WEBHOOK_HEADERS = ["stripe-signature", "x-anet-signature", "x-anet-notification-id"] as const;

/** EmDash passes on only a sandboxed error's message, so it starts with the code and holds nothing private. */
function publicError(error: unknown): Error {
  if (error instanceof SettlementRefusal) return new Error(`${error.code}: the request was refused.`);
  if (error instanceof HostProofError) return new Error("HOST_KEY_MISSING: the store has no usable proof key.");
  if (error instanceof StripeError) {
    return error.code === "bad_signature" || error.code === "bad_event"
      ? new Error("BAD_SIGNATURE: this is not a signed Stripe event for this store.")
      : new Error(`STRIPE_UNAVAILABLE: Stripe gave no usable answer (${error.code}).`);
  }
  if (error instanceof AuthorizeNetWebhookError) return new Error("BAD_SIGNATURE: this is not a signed Authorize.net notice for this store.");
  if (error instanceof AuthorizeNetError) return new Error(`AUTHORIZE_NET_UNAVAILABLE: Authorize.net gave no usable answer (${anetCode(error)}).`);
  if (error instanceof DirectLedgerError && error.code === "invalid_record") return new Error("BAD_REQUEST: the request was refused.");
  return new Error("SETTLEMENT_UNAVAILABLE: the request could not be finished. It is safe to send again.");
}

/** The caller has to be the store's own code. EmDash would also let a signed-in Administrator or their API token through. */
const storeOnly = (work: (routeCtx: RouteContext, ctx: Context) => Promise<unknown>): RouteHandler =>
  async (routeCtx, ctx) => {
    if (routeCtx.user) throw new Error("STORE_ONLY: only the store's own code may call this.");
    try {
      return await work(routeCtx, ctx);
    } catch (error) {
      throw publicError(error);
    }
  };

async function readSaved(ctx: Context): Promise<Extract<SavedKeys, { state: "saved" | "draining" }>> {
  const saved = await readProviderKeys(ctx.settings);
  if (saved.state === "none") throw new SettlementRefusal("NOT_CONNECTED");
  if (saved.state === "invalid") throw new SettlementRefusal("KEYS_UNREADABLE");
  return saved;
}

async function activeKeys(ctx: Context): Promise<{ saved: Extract<SavedKeys, { state: "saved" }>; keys: DirectKey }> {
  const saved = await readSaved(ctx);
  if (saved.state !== "saved") throw new SettlementRefusal("NOT_CONNECTED");
  return { saved, keys: saved.active };
}

async function parts(ctx: Context) {
  // Without a proof key a payment could be taken but never handed to Commerce, so nothing starts.
  const ring = parseHostProofKeyRing(await ctx.settings.get<string>(HOST_PROOF_KEY_SETTING) ?? "");
  const { http } = ctx;
  if (!http) throw new SettlementRefusal("NOT_CONNECTED");
  const fetch: StripeFetch = (url, init) => http.fetch(url, init);
  return { options: { storage: directStorage(ctx.storage), ring }, fetch };
}
async function stripeService(ctx: Context, keys: StripeKeys) {
  const { options, fetch } = await parts(ctx);
  return createDirectService({ ...options, keys, stripe: createStripeClient(fetch, keys.key) });
}
async function anetService(ctx: Context, keys: AnetKeys, saved?: Extract<SavedKeys, { state: "saved" | "draining" }>) {
  const { options, fetch } = await parts(ctx);
  const onSaveClientKey = saved ? async (clientKey: string) => {
    const updated: AnetKeys = { ...keys, clientKey };
    const isActive = saved.state === "saved" && saved.active.binding === keys.binding;
    const nextActive = isActive ? updated : saved.active;
    const nextDraining = isActive ? saved.draining : saved.draining.map(item => item.binding === keys.binding ? updated : item);
    await ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, saved.revision, serializeProviderKeys(nextActive, nextDraining));
  } : undefined;
  return createAnetService({ ...options, keys, draining: saved?.active !== keys, anet: createAnetClient(fetch, keys), onSaveClientKey });
}
async function serviceFor(ctx: Context, keys: DirectKey, saved?: Extract<SavedKeys, { state: "saved" | "draining" }>) {
  return keys.provider === "authorize_net" ? anetService(ctx, keys, saved) : stripeService(ctx, keys);
}

/** Resolve key across `active` and `draining` matching the target attempt/operation identity (D18). */
async function serviceForAttempt(ctx: Context, attemptId: unknown) {
  const saved = await readSaved(ctx);
  if (typeof attemptId !== "string" || !attemptId.trim()) {
    if (saved.state !== "saved") throw new SettlementRefusal("NOT_CONNECTED");
    return serviceFor(ctx, saved.active, saved);
  }
  const attempt = await directStorage(ctx.storage).attempts.get(attemptId);
  if (!attempt) {
    if (saved.state !== "saved") throw new SettlementRefusal("UNKNOWN_ATTEMPT");
    return serviceFor(ctx, saved.active, saved);
  }
  const matched = findKeyForIdentity(saved, attempt);
  if (!matched) throw new SettlementRefusal(saved.state === "saved" ? "ACCOUNT_MISMATCH" : "NOT_CONNECTED");
  return serviceFor(ctx, matched, saved);
}

const inputField = (input: unknown, field: string) =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>)[field] : undefined;

const privatePost = (handler: RouteHandler) =>
  ({ public: false, permission: "plugins:manage" as const, methods: ["POST" as const], handler });

/** Private routes for the store's own server code (docs/direct-stripe.md, docs/direct-authorize-net.md). */
export const settlementRoutes = {
  "settlement/start": privatePost(storeOnly(async (routeCtx, ctx) => {
    const { saved, keys } = await activeKeys(ctx);
    return (await serviceFor(ctx, keys, saved)).start(routeCtx.input);
  })),
  "settlement/verify": privatePost(storeOnly(async (routeCtx, ctx) => {
    const attemptId = inputField(routeCtx.input, "attemptId");
    return (await serviceForAttempt(ctx, attemptId)).verify(attemptId);
  })),
  "settlement/cancel": privatePost(storeOnly(async (routeCtx, ctx) => {
    const attemptId = inputField(routeCtx.input, "attemptId");
    return (await serviceForAttempt(ctx, attemptId)).cancel(attemptId);
  })),
  "settlement/submit": privatePost(storeOnly(async (routeCtx, ctx) => {
    const attemptId = inputField(routeCtx.input, "attemptId");
    const svc = await serviceForAttempt(ctx, attemptId);
    if (!("submit" in svc)) throw new SettlementRefusal("BAD_REQUEST");
    return svc.submit(routeCtx.input);
  })),
  "settlement/webhook": {
    ...privatePost(storeOnly(async (routeCtx, ctx) => {
      const saved = await readSaved(ctx);
      const { input, request: { headers } } = routeCtx;
      // The signature comes first: nothing else is read, asked or written for bytes the provider did not sign.
      if (!(input instanceof Uint8Array)) throw new SettlementRefusal("BAD_REQUEST");
      const candidates = allSavedKeys(saved);
      const hasAnetSig = Boolean(headers["x-anet-signature"]);
      const hasStripeSig = Boolean(headers["stripe-signature"]);
      const wantProvider = hasAnetSig && !hasStripeSig ? "authorize_net"
        : hasStripeSig && !hasAnetSig ? "stripe"
        : saved.state === "saved" ? saved.active.provider : candidates[0]?.provider;
      const pool = candidates.filter(key => key.provider === wantProvider);
      if (pool.length === 0) throw new SettlementRefusal("BAD_SIGNATURE");

      if (wantProvider === "authorize_net") {
        let lastError: unknown;
        for (const keys of pool as AnetKeys[]) {
          try {
            const event = await verifyAnetEvent(input, headers, keys.signatureKey);
            return (await anetService(ctx, keys, saved)).webhook(event);
          } catch (error) {
            lastError = error;
            if (!(error instanceof AuthorizeNetWebhookError)) throw error;
          }
        }
        throw lastError ?? new SettlementRefusal("BAD_SIGNATURE");
      }

      const withHook = (pool as StripeKeys[]).filter(key => key.webhook !== null);
      if (withHook.length === 0) throw new SettlementRefusal("WEBHOOK_NOT_SET_UP");
      let lastError: unknown;
      for (const keys of withHook) {
        try {
          const event = await verifyStripeEvent(input, headers["stripe-signature"], keys.webhook!.secret, Date.now());
          return (await stripeService(ctx, keys)).webhook(event);
        } catch (error) {
          lastError = error;
          if (!(error instanceof StripeError && (error.code === "bad_signature" || error.code === "bad_event"))) throw error;
        }
      }
      throw lastError ?? new SettlementRefusal("BAD_SIGNATURE");
    })),
    request: { body: "bytes" as const, headers: [...WEBHOOK_HEADERS] },
  },
  "settlement/reverse": privatePost(storeOnly(async (routeCtx, ctx) => {
    const attemptId = inputField(routeCtx.input, "attemptId");
    return (await serviceForAttempt(ctx, attemptId)).reverse(routeCtx.input);
  })),
  "settlement/reconcile": privatePost(storeOnly((_routeCtx, ctx) => runReconcile(ctx))),
  "settlement/ack": privatePost(storeOnly((routeCtx, ctx) => acknowledge(directStorage(ctx.storage), routeCtx.input))),
} satisfies Routes;
