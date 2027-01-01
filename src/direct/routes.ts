import type { SandboxedPlugin } from "emdash/plugin";
import { AuthorizeNetError } from "../authorize-net/checkout.js";
import { AuthorizeNetWebhookError } from "../authorize-net/webhook.js";
import { anetCode, createAnetClient, createAnetService, verifyAnetEvent } from "./anet.js";
import { createBudget, type Budget } from "./budget.js";
import {
  cancelPreCreationTombstone, isPlainRecord, isSafeText, MAX_ATTEMPT_ID, refuse, settlementCapabilities, tombstoneResult,
} from "./core.js";
import { HOST_PROOF_KEY_SETTING, HostProofError, parseHostProofKeyRing } from "./evidence.js";
import {
  allSavedKeys, findKeyForIdentity, keyIdentity, PROVIDER_KEYS_SETTING, readProviderKeys, serializeProviderKeys,
  type AnetKeys, type DirectKey, type SavedKeys,
} from "./keys.js";
import { DirectLedgerError, directStorage } from "./ledger.js";
import { runReconcile } from "./reconcile.js";
import { acknowledge, createDirectService, SettlementRefusal } from "./service.js";
import { createStripeClient, isRecord, StripeError, verifyStripeEvent, type StripeFetch } from "./stripe.js";

type Routes = NonNullable<SandboxedPlugin["routes"]>;
type RouteHandler = Extract<Routes[string], (...args: never[]) => unknown>;
type RouteContext = Parameters<RouteHandler>[0];
type Context = Parameters<RouteHandler>[1];

/** Every provider's signature header, then Authorize.net's notification ID. EmDash drops a header the route does not declare. */
export const WEBHOOK_HEADERS = ["stripe-signature", "x-anet-signature", "x-anet-notification-id"] as const;

/** EmDash passes on only a sandboxed error's message, so it starts with the code and holds nothing private. */
function publicError(error: unknown): Error {
  const ref = ": the request was refused.", sig = ": this is not a signed ", un = " gave no usable answer (";
  return new Error(
    error instanceof SettlementRefusal ? `${error.code}${ref}`
      : error instanceof HostProofError ? "HOST_KEY_MISSING: the store has no usable proof key."
      : error instanceof StripeError ? (error.code === "bad_signature" || error.code === "bad_event"
        ? `BAD_SIGNATURE${sig}Stripe event for this store.`
        : `STRIPE_UNAVAILABLE: Stripe${un}${error.code}).`)
      : error instanceof AuthorizeNetWebhookError ? `BAD_SIGNATURE${sig}Authorize.net notice for this store.`
      : error instanceof AuthorizeNetError ? `AUTHORIZE_NET_UNAVAILABLE: Authorize.net${un}${anetCode(error)}).`
      : error instanceof DirectLedgerError && error.code === "invalid_record" ? `BAD_REQUEST${ref}`
      : "SETTLEMENT_UNAVAILABLE: the request could not be finished. It is safe to send again.",
  );
}

/** The caller has to be the store's own code. EmDash would also let a signed-in Administrator or their API token through. */
const store = (ctx: Context) => directStorage(ctx.storage);
const storeOnly = (work: (routeCtx: RouteContext, ctx: Context, budget: Budget) => Promise<unknown>, meter = true): RouteHandler =>
  async (routeCtx, ctx) => {
    if (routeCtx.user) throw new Error("STORE_ONLY: only the store's own code may call this.");
    const budget = meter ? createBudget() : undefined;
    const metered: Context = budget ? {
      ...ctx,
      settings: budget.wrap(ctx.settings),
      storage: budget.storage(store(ctx)) as unknown as Context["storage"],
      http: ctx.http ? { ...ctx.http, fetch: budget.fetch((url, init) => ctx.http!.fetch(url, init)) } : ctx.http,
    } : ctx;
    try { return await work(routeCtx, metered, budget!); } catch (error) { throw publicError(error); }
  };

const deny: (code: string) => never = refuse;
async function readSavedOrNone(ctx: Context): Promise<Exclude<SavedKeys, { state: "invalid" }>> {
  const saved = await readProviderKeys(ctx.settings);
  if (saved.state === "invalid") deny("KEYS_UNREADABLE");
  return saved;
}

async function readSaved(ctx: Context): Promise<Extract<SavedKeys, { state: "saved" | "draining" }>> {
  const saved = await readSavedOrNone(ctx);
  if (saved.state === "none") deny("NOT_CONNECTED");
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
  const fetch: StripeFetch = http.fetch.bind(http);
  const options = { storage: store(ctx), ring, budget };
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
async function serviceForAttempt(
  ctx: Context, budget: Budget, attemptId: unknown,
  saved?: Extract<SavedKeys, { state: "saved" | "draining" }>, preRead?: Awaited<ReturnType<ReturnType<typeof directStorage>["attempts"]["get"]>>,
) {
  saved ??= await readSaved(ctx);
  const hasId = isSafeText(attemptId, MAX_ATTEMPT_ID);
  const attempt = preRead !== undefined ? preRead : hasId ? await store(ctx).attempts.get(attemptId) : null;
  const key = attempt
    ? findKeyForIdentity(saved, attempt) ?? (attempt.cancelTombstone ? (saved.state === "saved" ? saved.active : saved.draining[0]) : null)
    : saved.state === "saved" ? saved.active : null;
  if (!key) deny(!attempt && saved.state === "draining" && hasId ? "UNKNOWN_ATTEMPT" : attempt && saved.state === "saved" ? "ACCOUNT_MISMATCH" : "NOT_CONNECTED");
  return serviceFor(ctx, budget, key, saved);
}

const inputField = (input: unknown, field: string) => (isRecord(input) ? input[field] : undefined);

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
  "settlement/capabilities": postStore(async routeCtx => settlementCapabilities(routeCtx.input), false),
  "settlement/start": postStore(async (routeCtx, ctx, budget) => {
    const { saved, keys } = await activeKeys(ctx);
    return (await serviceFor(ctx, budget, keys, saved)).start(routeCtx.input);
  }),
  "settlement/verify": postStore(async (routeCtx, ctx, budget) => {
    const id = inputField(routeCtx.input, "attemptId"), saved = await readSavedOrNone(ctx);
    const row = isSafeText(id, MAX_ATTEMPT_ID) ? await store(ctx).attempts.get(id) : null;
    if (row?.cancelTombstone) return tombstoneResult(row);
    if (saved.state === "none") deny("NOT_CONNECTED");
    return (await serviceForAttempt(ctx, budget, id, saved, row)).verify(id);
  }),
  "settlement/cancel": postStore(async (routeCtx, ctx, budget) => {
    const id = inputField(routeCtx.input, "attemptId"), { input } = routeCtx;
    if (input !== undefined && !isPlainRecord(input)) deny("BAD_REQUEST");
    const saved = await readSavedOrNone(ctx);
    const k = saved.state === "saved" ? saved.active : saved.state === "draining" ? saved.draining[0] : null;
    const acct = k ? keyIdentity(k) : { provider: "stripe" as const, mode: "test" as const, merchantAccountId: "none" };
    const res = await cancelPreCreationTombstone(store(ctx).attempts, id, input, acct);
    if (res.kind === "tombstone") return res.result;
    if (saved.state === "none") deny("NOT_CONNECTED");
    return (await serviceForAttempt(ctx, budget, id, saved, res.row)).cancel(id, input);
  }),
  "settlement/submit": forAttempt((svc, _id, input) => "submit" in svc ? svc.submit(input) : deny("BAD_REQUEST")),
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
      const pool = candidates.filter(k => k.provider === wantProvider && (wantProvider !== "stripe" || k.webhook !== null));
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
  "settlement/ack": postStore((routeCtx, ctx) => acknowledge(store(ctx), routeCtx.input)),
} satisfies Routes;
