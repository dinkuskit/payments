import type { SandboxedPlugin } from "emdash/plugin";
import { HOST_PROOF_KEY_SETTING, HostProofError, parseHostProofKeyRing } from "./evidence.js";
import { readProviderKeys } from "./keys.js";
import { DirectLedgerError, directStorage } from "./ledger.js";
import { acknowledge, createDirectService, SettlementRefusal } from "./service.js";
import { createStripeClient, StripeError, verifyStripeEvent, type StripeFetch } from "./stripe.js";

type Routes = NonNullable<SandboxedPlugin["routes"]>;
type RouteHandler = Extract<Routes[string], (...args: never[]) => unknown>;
type RouteContext = Parameters<RouteHandler>[0];
type Context = Parameters<RouteHandler>[1];

/** Every provider's signature header. EmDash drops a header the route does not declare. */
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

async function open(ctx: Context) {
  const saved = await readProviderKeys(ctx.settings);
  if (saved.state !== "saved") throw new SettlementRefusal(saved.state === "none" ? "NOT_CONNECTED" : "KEYS_UNREADABLE");
  if (!ctx.http) throw new SettlementRefusal("NOT_CONNECTED");
  const { http } = ctx;
  const fetch: StripeFetch = (url, init) => http.fetch(url, init);
  return { keys: saved.keys, stripe: createStripeClient(fetch, saved.keys.key) };
}

async function service(ctx: Context, opened?: Awaited<ReturnType<typeof open>>) {
  const { keys, stripe } = opened ?? await open(ctx);
  // Without a proof key a payment could be taken but never handed to Commerce, so nothing starts.
  const ring = parseHostProofKeyRing(await ctx.settings.get<string>(HOST_PROOF_KEY_SETTING) ?? "");
  return createDirectService({ storage: directStorage(ctx.storage), stripe, keys, ring });
}

const inputField = (input: unknown, field: string) =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>)[field] : undefined;

const privatePost = (handler: RouteHandler) =>
  ({ public: false, permission: "plugins:manage" as const, methods: ["POST" as const], handler });

/** Private routes for the store's own server code (docs/direct-stripe.md). */
export const settlementRoutes = {
  "settlement/start": privatePost(storeOnly(async (routeCtx, ctx) => (await service(ctx)).start(routeCtx.input))),
  "settlement/verify": privatePost(storeOnly(async (routeCtx, ctx) =>
    (await service(ctx)).verify(inputField(routeCtx.input, "attemptId")))),
  "settlement/webhook": {
    ...privatePost(storeOnly(async (routeCtx, ctx) => {
      const opened = await open(ctx);
      const { webhook } = opened.keys;
      if (!webhook) throw new SettlementRefusal("WEBHOOK_NOT_SET_UP");
      if (!(routeCtx.input instanceof Uint8Array)) throw new SettlementRefusal("BAD_REQUEST");
      const signature = routeCtx.request.headers["stripe-signature"];
      const event = await verifyStripeEvent(routeCtx.input, signature, webhook.secret, Date.now());
      return (await service(ctx, opened)).webhook(event);
    })),
    request: { body: "bytes" as const, headers: [...WEBHOOK_HEADERS] },
  },
  "settlement/reverse": privatePost(storeOnly(async (routeCtx, ctx) => (await service(ctx)).reverse(routeCtx.input))),
  "settlement/ack": privatePost(storeOnly((routeCtx, ctx) => acknowledge(directStorage(ctx.storage), routeCtx.input))),
} satisfies Routes;
