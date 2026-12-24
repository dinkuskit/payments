/*
 * Stripe, standing in: the few endpoints Payments uses, with Stripe's rules that
 * matter here (idempotency keys, a session's PaymentIntent only once a card is
 * tried, signing secrets shown once). Every value is synthetic, and prefixes are
 * joined at run time so no scanner takes them for real credentials.
 */
import { STRIPE_API_VERSION } from "../../src/direct/stripe.js";

const API = "https://api.stripe.com";
export const joined = (...parts: string[]) => parts.join("_");
export const TEST_KEY = joined("sk", "test", "demo0001");
export const OTHER_TEST_KEY = joined("sk", "test", "demo0002");
export const RESTRICTED_KEY = joined("rk", "test", "demo0003");
export const LIVE_KEY = joined("sk", "live", "demo0004");
export const PASTED_SECRET = joined("whsec", "pastedbyowner1");
export const ACCOUNT = "acct_demo001";
export const OTHER_ACCOUNT = "acct_demo002";

type Item = Record<string, unknown>;
export interface StripeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  form: URLSearchParams;
  headers: Headers;
  redirect: string | undefined;
}

export const finishedAccount = (id: string): Item => ({
  object: "account", id, charges_enabled: true, payouts_enabled: true, details_submitted: true,
  capabilities: { card_payments: "active" }, requirements: { currently_due: [], past_due: [], disabled_reason: null },
});

/** Read `metadata[a]=1` style fields back into an object. */
function nested(form: URLSearchParams, name: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [key, value] of form) {
    const match = new RegExp(`^${name}\\[([^\\]]+)\\]$`).exec(key);
    if (match) found[match[1]] = value;
  }
  return found;
}

export function fakeStripe(now: () => number = Date.now) {
  let serial = 0;
  const seconds = () => Math.floor(now() / 1000);
  const id = (prefix: string) => `${prefix}_demo${String(++serial).padStart(4, "0")}`;
  const replies = new Map<string, { status: number; body: Item; request: string }>();

  const stripe = {
    accounts: new Map<string, Item>([
      [TEST_KEY, finishedAccount(ACCOUNT)], [RESTRICTED_KEY, finishedAccount(ACCOUNT)],
      [OTHER_TEST_KEY, finishedAccount(OTHER_ACCOUNT)], [LIVE_KEY, finishedAccount(ACCOUNT)],
    ]),
    requests: [] as StripeRequest[],
    /** Calls to another address. They fail, but a page could hide that, so they are kept. */
    elsewhere: [] as string[],
    sessions: new Map<string, Item>(),
    intents: new Map<string, Item>(),
    refunds: [] as Item[],
    disputes: [] as Item[],
    webhooks: [] as Item[],
    refundStatus: "succeeded",
    /** Newest first, each with the object as it was at the time. */
    events: [] as Item[],
    /** False for a restricted key that may not read events. */
    eventsAllowed: true,
    /** What else a restricted key may not read: `sessions`, `payment_intents`, `refunds` or `disputes`. */
    unreadable: [] as string[],
    emit(type: string, object: Item) {
      stripe.events.unshift({ object: "event", id: id("evt"), type, created: seconds(), livemode: false, data: { object: structuredClone(object) } });
    },
    /** Runs before a request is served. An answer replaces Stripe's own; a throw is a lost connection. */
    before: undefined as undefined | ((request: StripeRequest) => Response | undefined | Promise<Response | undefined>),
    /** Runs after a request took effect. A throw loses the answer. */
    after: undefined as undefined | ((request: StripeRequest) => void | Promise<void>),
    calls: () => stripe.requests.map(request => `${request.method} ${request.path}`),
    count: (method: string, path: string) => stripe.calls().filter(call => call === `${method} ${path}`).length,
    fail: (status: number, error: Item) => Response.json({ error }, { status }),
    session: (sessionId?: string) => {
      const session = sessionId ? stripe.sessions.get(sessionId) : [...stripe.sessions.values()].at(-1);
      if (!session) throw new Error("no such session");
      return session;
    },
    /** The shopper pays on Stripe's page. */
    pay(sessionId?: string, amount?: number) {
      const session = stripe.session(sessionId);
      const intent: Item = {
        object: "payment_intent", id: id("pi"), livemode: session.livemode, status: "succeeded", currency: "usd",
        amount: session.amount_total, amount_received: amount ?? session.amount_total, metadata: session.metadata,
        latest_charge: { object: "charge", id: id("ch"), status: "succeeded", amount_refunded: 0, disputed: false },
      };
      stripe.intents.set(String(intent.id), intent);
      Object.assign(session, { status: "complete", payment_status: "paid", url: null, payment_intent: intent.id });
      stripe.emit("payment_intent.succeeded", { ...intent, latest_charge: (intent.latest_charge as Item).id });
      stripe.emit("checkout.session.completed", session);
      return String(intent.id);
    },
    expire(sessionId?: string) {
      const session = stripe.session(sessionId);
      Object.assign(session, { status: "expired", url: null });
      stripe.emit("checkout.session.expired", session);
    },
    refundInDashboard(paymentId: string, amount: number, status = "succeeded", metadata: Item = {}) {
      const intent = stripe.intents.get(paymentId)!;
      const refund: Item = { object: "refund", id: id("re"), payment_intent: paymentId, amount, currency: "usd", status, metadata };
      stripe.refunds.unshift(refund);
      const charge = intent.latest_charge as Item;
      charge.amount_refunded = Number(charge.amount_refunded) + amount;
      stripe.emit("refund.created", refund);
      return refund;
    },
    /** A bank can send a refund back days after Stripe said it succeeded. Stripe then counts it as never made. */
    settleRefund(refund: Item, status: string) {
      refund.status = status;
      if (status === "failed") {
        const charge = stripe.intents.get(String(refund.payment_intent))!.latest_charge as Item;
        charge.amount_refunded = Number(charge.amount_refunded) - Number(refund.amount);
        stripe.emit("refund.failed", refund);
      }
      stripe.emit("refund.updated", refund);
    },
    dispute(paymentId: string, status: string, amount = 2500) {
      (stripe.intents.get(paymentId)!.latest_charge as Item).disputed = true;
      const dispute: Item = { object: "dispute", id: id("dp"), payment_intent: paymentId, amount, currency: "usd", status };
      stripe.disputes.unshift(dispute);
      stripe.emit("charge.dispute.created", dispute);
      return dispute;
    },
    closeDispute(dispute: Item, status: string) {
      dispute.status = status;
      stripe.emit("charge.dispute.closed", dispute);
    },
    async fetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== API) {
        stripe.elsewhere.push(url.origin);
        throw new Error(`reached ${url.origin}`);
      }
      const body = init.body === undefined || init.body === null ? "" : await new Response(init.body).text();
      const request: StripeRequest = {
        method: init.method ?? "GET", path: url.pathname, query: url.searchParams, form: new URLSearchParams(body),
        headers: new Headers(init.headers), redirect: init.redirect,
      };
      stripe.requests.push(request);
      const early = await stripe.before?.(request);
      if (early) return early;
      const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      const idempotencyKey = request.headers.get("idempotency-key");
      const slot = `${key}|${idempotencyKey}`;
      const kept = idempotencyKey ? replies.get(slot) : undefined;
      if (kept && kept.request !== body) return stripe.fail(400, { type: "idempotency_error" });
      const reply = kept ?? serve(request, key);
      // Stripe keeps an answer only for a request it accepted.
      if (idempotencyKey && !kept && reply.status < 400) replies.set(slot, { ...structuredClone(reply), request: body });
      await stripe.after?.(request);
      return Response.json(reply.body, { status: reply.status });
    },
    forgetIdempotencyKeys: () => replies.clear(),
  };

  function serve({ method, path, query, form }: StripeRequest, key: string): { status: number; body: Item } {
    const ok = (body: Item) => ({ status: 200, body });
    const refuse = (status: number, error: Item) => ({ status, body: { error } });
    const list = (data: Item[]) => ok({ object: "list", data, has_more: false });
    const account = stripe.accounts.get(key);
    if (!account) return refuse(401, { type: "invalid_request_error", message: "synthetic private text" });
    const livemode = key.split("_")[1] === "live";
    const [, , resource, one] = path.replace("checkout/sessions", "sessions").split("/");
    if (method === "GET" && stripe.unreadable.includes(resource)) return refuse(403, { type: "invalid_request_error", code: "more_permissions_required" });
    switch (`${method} ${resource}${one ? "/:id" : ""}`) {
      case "GET account": return ok(account);
      case "POST sessions": {
        const lines = [...form.keys()].filter(name => name.endsWith("[unit_amount]")).map(name => name.match(/\d+/)![0]);
        const amount = lines.reduce((sum, line) =>
          sum + Number(form.get(`line_items[${line}][quantity]`)) * Number(form.get(`line_items[${line}][price_data][unit_amount]`)), 0);
        if (amount < 50) return refuse(400, { type: "invalid_request_error", code: "amount_too_small" });
        const expiresAt = Number(form.get("expires_at"));
        if (expiresAt < seconds() + 1800) return refuse(400, { type: "invalid_request_error", param: "expires_at" });
        const sessionId = `cs_test_demo${String(++serial).padStart(4, "0")}`;
        const session: Item = {
          object: "checkout.session", id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}`, livemode,
          status: "open", payment_status: "unpaid", amount_total: amount, currency: "usd", created: seconds(), expires_at: expiresAt,
          client_reference_id: form.get("client_reference_id"), metadata: nested(form, "metadata"), payment_intent: null,
        };
        stripe.sessions.set(sessionId, session);
        return ok(structuredClone(session));
      }
      case "GET sessions": return list([...stripe.sessions.values()].reverse().filter(session =>
        Number(session.created) >= Number(query.get("created[gte]")) && Number(session.created) <= Number(query.get("created[lte]"))));
      case "GET sessions/:id": {
        const session = stripe.sessions.get(one);
        if (!session) return refuse(404, { type: "invalid_request_error", code: "resource_missing" });
        const intent = stripe.intents.get(String(session.payment_intent)) ?? null;
        return ok({ ...session, payment_intent: query.get("expand[0]") ? intent : session.payment_intent });
      }
      case "GET payment_intents": return list([...stripe.intents.values()].reverse());
      case "GET payment_intents/:id": {
        const intent = stripe.intents.get(one);
        return intent ? ok(intent) : refuse(404, { type: "invalid_request_error", code: "resource_missing" });
      }
      case "POST refunds": {
        const paymentId = String(form.get("payment_intent")), amount = Number(form.get("amount"));
        const charge = stripe.intents.get(paymentId)?.latest_charge as Item | undefined;
        const taken = Number(stripe.intents.get(paymentId)?.amount_received);
        if (!charge || Number(charge.amount_refunded) + amount > taken) return refuse(400, { type: "invalid_request_error", code: "charge_already_refunded" });
        return ok(structuredClone(stripe.refundInDashboard(paymentId, amount, stripe.refundStatus, nested(form, "metadata"))));
      }
      case "GET refunds/:id": {
        const refund = stripe.refunds.find(item => item.id === one);
        return refund ? ok(refund) : refuse(404, { type: "invalid_request_error", code: "resource_missing" });
      }
      case "GET refunds": return list(stripe.refunds.filter(item => item.payment_intent === query.get("payment_intent")));
      case "GET disputes": return list(stripe.disputes.filter(item => item.payment_intent === query.get("payment_intent")));
      case "GET events": {
        if (!stripe.eventsAllowed) return refuse(403, { type: "invalid_request_error", code: "more_permissions_required" });
        const types = [...query].filter(([name]) => name.startsWith("types[")).map(([, value]) => value);
        if (types.length > 20) return refuse(400, { type: "invalid_request_error", param: "types" });
        const all = stripe.events.filter(item => (types.length === 0 || types.includes(String(item.type))) &&
          Number(item.created) >= Number(query.get("created[gte]")) && Number(item.created) <= Number(query.get("created[lte]") ?? Infinity));
        const after = query.get("starting_after");
        const start = after ? stripe.events.findIndex(item => item.id === after) : -1;
        if (after && start < 0) return refuse(400, { type: "invalid_request_error", code: "resource_missing" });
        const rest = after ? all.filter(item => stripe.events.indexOf(item) > start) : all;
        const limit = Number(query.get("limit"));
        return ok({ object: "list", data: rest.slice(0, limit), has_more: rest.length > limit });
      }
      case "GET webhook_endpoints": return list(stripe.webhooks);
      case "POST webhook_endpoints": {
        const endpoint: Item = {
          object: "webhook_endpoint", id: id("we"), url: form.get("url"), status: "enabled", api_version: form.get("api_version"), livemode,
          enabled_events: [...form].filter(([name]) => name.startsWith("enabled_events")).map(([, value]) => value), metadata: nested(form, "metadata"),
        };
        stripe.webhooks.unshift(endpoint);
        return ok({ ...endpoint, secret: joined("whsec", `made${endpoint.id}`.replaceAll("_", "")) });
      }
      case "DELETE webhook_endpoints/:id": {
        const index = stripe.webhooks.findIndex(item => item.id === one);
        if (index < 0) return refuse(404, { type: "invalid_request_error", code: "resource_missing" });
        stripe.webhooks.splice(index, 1);
        return ok({ id: one, object: "webhook_endpoint", deleted: true });
      }
      default: return refuse(404, { type: "invalid_request_error", code: "unexpected_test_request" });
    }
  }
  return stripe;
}
export type FakeStripe = ReturnType<typeof fakeStripe>;

let events = 0;
export function stripeEvent(type: string, object: Item, changes: Item = {}): Item {
  return {
    id: `evt_demo${String(++events).padStart(4, "0")}`, object: "event", type, livemode: false, api_version: STRIPE_API_VERSION,
    data: { object }, ...changes,
  };
}

/** Sign bytes the way Stripe documents it, without this plugin's own code. */
export async function stripeSignature(payload: string | Uint8Array, secret: string, at = Date.now()): Promise<string> {
  const timestamp = Math.floor(at / 1000), encoder = new TextEncoder();
  const bytes = typeof payload === "string" ? encoder.encode(payload) : payload;
  const signed = new Uint8Array([...encoder.encode(`${timestamp}.`), ...bytes]);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const hex = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, signed))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}

/** What Commerce hands over for one locked order (its docs/contracts/host-seam.md). */
export function lock(changes: Item = {}, payment: Item = {}) {
  return {
    orderId: "order:1001", lockVersion: 1, provider: "stripe", mode: "test", merchantAccountId: ACCOUNT, storeId: "store_demo_001",
    payment: {
      attemptId: "attempt-1001", bindingRef: "binding-demo",
      lines: [{ catalogItemId: "sku-mug", quantity: 2, name: "Demo mug", unitPrice: { currency: "USD", minor: "1250" }, options: "Size: M" }],
      total: { currency: "USD", minor: "2500" }, paymentWindow: { minSeconds: 1800, maxSeconds: 1860 }, paymentMethods: ["card"],
      ...payment,
    },
    ...changes,
  };
}
export const startInput = (changes: Item = {}, payment: Item = {}) => ({
  lock: lock(changes, payment), successUrl: "https://shop.example/checkout/return", cancelUrl: "https://shop.example/checkout",
});
