import type { SandboxedPlugin } from "emdash/plugin";
import { AuthorizeNetError } from "../authorize-net/checkout.js";
import { AuthorizeNetWebhookError } from "../authorize-net/webhook.js";
import { anetCode, createAnetClient, createAnetService, verifyAnetEvent } from "./anet.js";
import { createBudget, type Budget } from "./budget.js";
import { refuse } from "./core.js";
import { HOST_PROOF_KEY_SETTING, HostProofError, parseHostProofKeyRing } from "./evidence.js";
import {
  allSavedKeys, findKeyForIdentity, PROVIDER_KEYS_SETTING, readProviderKeys, serializeProviderKeys,
  type AnetKeys, type DirectKey, type SavedKeys,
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
const storeOnly = (work: (routeCtx: RouteContext, ctx: Context, budget: Budget) => Promise<unknown>, meter = true): RouteHandler =>
  async (routeCtx, ctx) => {
    if (routeCtx.user) throw new Error("STORE_ONLY: only the store's own code may call this.");
    const budget = meter ? createBudget() : undefined;
    const metered: Context = budget ? {
      ...ctx,
      settings: budget.wrap(ctx.settings),
      storage: budget.storage(directStorage(ctx.storage)) as unknown as Context["storage"],
      http: ctx.http ? { ...ctx.http, fetch: budget.fetch((url, init) => ctx.http!.fetch(url, init)) } : ctx.http,
    } : ctx;
    try { return await work(routeCtx, metered, budget!); } catch (error) { throw publicError(error); }
  };

const deny: (code: string) => never = refuse;
async function readSaved(ctx: Context): Promise<Extract<SavedKeys, { state: "saved" | "draining" }>> {
  const saved = await readProviderKeys(ctx.settings);
  if (saved.state === "none") deny("NOT_CONNECTED");
  if (saved.state === "invalid") deny("KEYS_UNREADABLE");
  return saved;
}

async function activeKeys(ctx: Context): Promise<{ saved: Extract<SavedKeys, { state: "saved" }>; keys: DirectKey }> {
  const saved = await readSaved(ctx);
  if (saved.state !== "saved") deny("NOT_CONNECTED");
  return { saved, keys: saved.active };
}

async function serviceFor(ctx: Context, budget: Budget, keys: DirectKey, saved?: Extract<SavedKeys, { state: "saved" | "draining" }>) {
  const ring = parseHostProofKeyRing(await ctx.settings.get<string>(HOST_PROOF_KEY_SETTING) ?? "");
  const { http } = ctx;
  if (!http) deny("NOT_CONNECTED");
  const fetch: StripeFetch = (url, init) => http.fetch(url, init);
  const options = { storage: directStorage(ctx.storage), ring, budget };
  if (keys.provider !== "authorize_net") return createDirectService({ ...options, keys, stripe: createStripeClient(fetch, keys.key) });
  const onSaveClientKey = saved ? async (clientKey: string) => {
    const updated: AnetKeys = { ...keys, clientKey };
    const isActive = saved.state === "saved" && saved.active.binding === keys.binding;
    await ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, saved.revision, serializeProviderKeys(
      isActive ? updated : saved.active,
      isActive ? saved.draining : saved.draining.map(item => item.binding === keys.binding ? updated : item),
    ));
  } : undefined;
  return createAnetService({ ...options, keys, anet: createAnetClient(fetch, keys), onSaveClientKey });
}

/** Resolve key across `active` and `draining` matching the target attempt/operation identity (D18). */
async function serviceForAttempt(ctx: Context, budget: Budget, attemptId: unknown) {
  const saved = await readSaved(ctx);
  if (typeof attemptId !== "string" || !attemptId.trim()) {
    if (saved.state !== "saved") deny("NOT_CONNECTED");
    return serviceFor(ctx, budget, saved.active, saved);
  }
  const attempt = await directStorage(ctx.storage).attempts.get(attemptId);
  if (!attempt) {
    if (saved.state !== "saved") deny("UNKNOWN_ATTEMPT");
    return serviceFor(ctx, budget, saved.active, saved);
  }
  const matched = findKeyForIdentity(saved, attempt);
  if (!matched) deny(saved.state === "saved" ? "ACCOUNT_MISMATCH" : "NOT_CONNECTED");
  return serviceFor(ctx, budget, matched, saved);
}

const inputField = (input: unknown, field: string) =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>)[field] : undefined;

const privatePost = (handler: RouteHandler) =>
  ({ public: false, permission: "plugins:manage" as const, methods: ["POST" as const], handler });
const postStore = (work: Parameters<typeof storeOnly>[0], meter = true) => privatePost(storeOnly(work, meter));

const forAttempt = (run: (svc: Awaited<ReturnType<typeof serviceForAttempt>>, attemptId: unknown, input: unknown) => Promise<unknown>) =>
  postStore(async (routeCtx, ctx, budget) => {
    const attemptId = inputField(routeCtx.input, "attemptId");
    return run(await serviceForAttempt(ctx, budget, attemptId), attemptId, routeCtx.input);
  });

/** Private routes for the store's own server code (docs/direct-stripe.md, docs/direct-authorize-net.md). */
export const settlementRoutes = {
  "settlement/start": postStore(async (routeCtx, ctx, budget) => {
    const { saved, keys } = await activeKeys(ctx);
    return (await serviceFor(ctx, budget, keys, saved)).start(routeCtx.input);
  }),
  "settlement/verify": forAttempt((svc, id) => svc.verify(id)),
  "settlement/cancel": forAttempt((svc, id) => svc.cancel(id)),
  "settlement/submit": forAttempt((svc, _id, input) => {
    if (!("submit" in svc)) deny("BAD_REQUEST");
    return svc.submit(input);
  }),
  "settlement/webhook": {
    ...postStore(async (routeCtx, ctx, budget) => {
      const saved = await readSaved(ctx);
      const { input, request: { headers } } = routeCtx;
      // The signature comes first: nothing else is read, asked or written for bytes the provider did not sign.
      if (!(input instanceof Uint8Array)) deny("BAD_REQUEST");
      const candidates = allSavedKeys(saved);
      const hasAnetSig = Boolean(headers["x-anet-signature"]);
      const hasStripeSig = Boolean(headers["stripe-signature"]);
      const wantProvider = hasAnetSig && !hasStripeSig ? "authorize_net"
        : hasStripeSig && !hasAnetSig ? "stripe"
        : saved.state === "saved" ? saved.active.provider : candidates[0]?.provider;
      const pool = (wantProvider === "stripe" ? (candidates.filter(k => k.provider === "stripe" && k.webhook !== null)) : candidates.filter(k => k.provider === wantProvider));
      if (pool.length === 0) deny(wantProvider === "stripe" && candidates.some(k => k.provider === "stripe") ? "WEBHOOK_NOT_SET_UP" : "BAD_SIGNATURE");
      let lastError: unknown;
      for (const keys of pool) {
        try {
          const event = keys.provider === "authorize_net"
            ? await verifyAnetEvent(input, headers, keys.signatureKey)
            : await verifyStripeEvent(input, headers["stripe-signature"], keys.webhook!.secret, Date.now());
          return (await serviceFor(ctx, budget, keys, saved)).webhook(event as never);
        } catch (error) {
          lastError = error;
          if (!(error instanceof AuthorizeNetWebhookError || (error instanceof StripeError && (error.code === "bad_signature" || error.code === "bad_event")))) throw error;
        }
      }
      throw lastError ?? new SettlementRefusal("BAD_SIGNATURE");
    }),
    request: { body: "bytes" as const, headers: [...WEBHOOK_HEADERS] },
  },
  "settlement/reverse": forAttempt((svc, _id, input) => svc.reverse(input)),
  "settlement/reconcile": postStore((_routeCtx, ctx) => runReconcile(ctx), false),
  "settlement/ack": postStore((routeCtx, ctx) => acknowledge(directStorage(ctx.storage), routeCtx.input)),
} satisfies Routes;
