import { rethrowBudget } from "./budget.js";
import type { DirectMode, FinancialOperationType } from "./types.js";

/*
 * Stripe over plain `fetch`, with the merchant's own key. The official SDK is
 * larger than a whole plugin may be.
 *
 * The key belongs to the receiving account, so no request ever carries a
 * `Stripe-Account` header.
 */

const API = "https://api.stripe.com";
/** Pinned with the hosted checkout, so both keep card-only sessions. */
export const STRIPE_API_VERSION = "2026-08-26.dahlia";
/** Below EmDash's 30-second limit on a whole request, so a slow Stripe still leaves time to give a lease back. */
const TIMEOUT_MS = 12_000;
const SIGNATURE_TOLERANCE_SECONDS = 300;

export type JsonRecord = Record<string, unknown>;
export type StripeFetch = (url: string, init?: RequestInit) => Promise<Response>;

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): JsonRecord => (isRecord(value) ? value : {});

/** The message is a short code. It never contains the key, Stripe's text or order data. */
export class StripeError extends Error {
  constructor(
    readonly code: string,
    /** Stripe's HTTP status, or 0 when no usable answer came back. */
    readonly status = 0,
  ) {
    super(code);
    this.name = "StripeError";
  }

  /** Stripe looked at this exact request and turned it down. Anything else may have gone through. */
  get refused(): boolean {
    return [400, 402, 404].includes(this.status) &&
      !["stripe_error", "idempotency_error", "rate_limit", "rate_limit_error", "lock_timeout"].includes(this.code);
  }
}

/** Test or live, from the key itself. Null for anything that is not a full or restricted secret key. */
export function stripeKeyMode(key: unknown): DirectMode | null {
  const match = typeof key === "string" ? /^(?:sk|rk)_(test|live)_[A-Za-z0-9_]{6,240}$/.exec(key) : null;
  return match ? (match[1] as DirectMode) : null;
}

export function isWebhookSecret(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 255) return false;
  const [prefix, ...rest] = value.split("_");
  return prefix === "whsec" && /^[A-Za-z0-9+/=_-]{6,}$/.test(rest.join("_"));
}

/** Stripe's bracketed form fields: `line_items[0][quantity]=1`. */
export function encodeForm(params: JsonRecord): string {
  const form = new URLSearchParams();
  const add = (value: unknown, name: string): void => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((item, index) => add(item, `${name}[${index}]`));
    else if (isRecord(value)) for (const [key, item] of Object.entries(value)) add(item, name ? `${name}[${key}]` : key);
    else form.append(name, String(value));
  };
  add(params, "");
  return form.toString();
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StripeError("stripe_timeout")), TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface StripeAccount {
  id: string;
  /** Can take card payments and pay them out, with nothing left to do. */
  ready: boolean;
}

/**
 * The account a key belongs to. Its ID is part of every ledger ID, so an
 * unreadable one is an error and never a placeholder.
 */
export function readStripeAccount(value: unknown): StripeAccount {
  const account = recordOf(value);
  if (account.object !== "account" || typeof account.id !== "string" || !/^acct_[A-Za-z0-9]{1,200}$/.test(account.id)) {
    throw new StripeError("account_unreadable");
  }
  const requirements = recordOf(account.requirements);
  const due = [requirements.currently_due, requirements.past_due].some(list => Array.isArray(list) && list.length > 0);
  return {
    id: account.id,
    ready: account.charges_enabled === true && account.payouts_enabled === true && account.details_submitted === true &&
      recordOf(account.capabilities).card_payments === "active" && !requirements.disabled_reason && !due,
  };
}

/** Everything Payments reads to see what became of a payment. Refunds have no permission of their own: they are read with Charges. */
const NEEDED_READS = [
  ["Checkout Sessions (checkout_session_read)", "/v1/checkout/sessions"],
  ["PaymentIntents (payment_intent_read)", "/v1/payment_intents"],
  ["Charges and Refunds (charge_read)", "/v1/refunds"],
  ["Disputes (dispute_read)", "/v1/disputes"],
  ["Events (event_read)", "/v1/events"],
] as const;

export function createStripeClient(fetch: StripeFetch, key: string) {
  const mode = stripeKeyMode(key);
  if (!mode) throw new StripeError("invalid_key");

  async function call(method: "GET" | "POST" | "DELETE", path: string, form = "", idempotencyKey?: string): Promise<JsonRecord> {
    let response: Response;
    let body: unknown;
    try {
      response = await withTimeout(fetch(`${API}${path}${method === "GET" && form ? `?${form}` : ""}`, {
        method,
        // workerd refuses `redirect: "error"`, so a redirect is returned here and refused below.
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${key}`,
          "Stripe-Version": STRIPE_API_VERSION,
          ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        ...(method === "POST" ? { body: form } : {}),
      }));
    } catch (error) {
      // The cause could quote the request, so it is not kept.
      rethrowBudget(error);
      throw error instanceof StripeError ? error : new StripeError("stripe_unreachable");
    }
    if (response.status >= 300 && response.status < 400) throw new StripeError("redirect_refused");
    try {
      body = await withTimeout(response.json());
    } catch {
      throw new StripeError("stripe_unreadable");
    }
    if (!response.ok) {
      const error = recordOf(recordOf(body).error);
      const code = [error.type === "idempotency_error" ? error.type : error.code, error.type]
        .find(value => typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value));
      throw new StripeError(typeof code === "string" ? code : "stripe_error", response.status);
    }
    if (!isRecord(body)) throw new StripeError("stripe_unreadable");
    if (typeof body.livemode === "boolean" && body.livemode !== (mode === "live")) throw new StripeError("mode_mismatch");
    return body;
  }

  /** One page of a list, and whether Stripe has more. */
  async function list(path: string, params: JsonRecord): Promise<{ items: JsonRecord[]; more: boolean }> {
    const page = await call("GET", path, encodeForm({ limit: 100, ...params }));
    if (!Array.isArray(page.data) || !page.data.every(isRecord)) throw new StripeError("stripe_unreadable");
    return { items: page.data, more: page.has_more === true };
  }

  const byId = (path: string, id: string) => `${path}/${encodeURIComponent(id)}`;
  return {
    mode,
    account: async () => readStripeAccount(await call("GET", "/v1/account")),
    /** The read permissions this key lacks, by name. Only a restricted key can lack one. Any answer but a clear yes or no is an error. */
    missingReads: async (): Promise<string[]> => !key.startsWith("rk_") ? [] : (await Promise.all(NEEDED_READS.map(async ([name, path]) => {
      try { await list(path, { limit: 1 }); } catch (error) {
        if (error instanceof StripeError && error.status === 403) return [name];
        throw error;
      }
      return [];
    }))).flat(),
    createSession: (form: string, idempotencyKey: string) => call("POST", "/v1/checkout/sessions", form, idempotencyKey),
    expireSession: (id: string, idempotencyKey?: string) => call("POST", `${byId("/v1/checkout/sessions", id)}/expire`, "", idempotencyKey),
    session: (id: string) =>
      call("GET", byId("/v1/checkout/sessions", id), encodeForm({ expand: ["payment_intent.latest_charge"] })),
    sessions: (params: JsonRecord) => list("/v1/checkout/sessions", params),
    paymentIntent: (id: string) => call("GET", byId("/v1/payment_intents", id)),
    createRefund: (form: string, idempotencyKey: string) => call("POST", "/v1/refunds", form, idempotencyKey),
    refund: (id: string) => call("GET", byId("/v1/refunds", id)),
    refunds: (params: JsonRecord) => list("/v1/refunds", params),
    disputes: (params: JsonRecord) => list("/v1/disputes", params),
    events: (params: JsonRecord) => list("/v1/events", params),
    webhooks: () => list("/v1/webhook_endpoints", {}),
    createWebhook: (form: string, idempotencyKey: string) => call("POST", "/v1/webhook_endpoints", form, idempotencyKey),
    deleteWebhook: (id: string) => call("DELETE", byId("/v1/webhook_endpoints", id)),
  };
}
export type StripeClient = ReturnType<typeof createStripeClient>;

const LIST_PAGES = 3;
/** Every item of a list, newest first. A list too long to finish is an error: a missing item would look like an answer. */
export async function readAll(
  list: (params: JsonRecord) => Promise<{ items: JsonRecord[]; more: boolean }>,
  params: JsonRecord,
): Promise<JsonRecord[]> {
  const all: JsonRecord[] = [];
  for (let page = 0; page < LIST_PAGES; page += 1) {
    const { items, more } = await list({ ...params, starting_after: all.at(-1)?.id });
    all.push(...items);
    if (!more || items.length === 0) return all;
  }
  throw new StripeError("list_incomplete");
}

export type CheckoutReading =
  | { state: "open" | "expired" | "unclear" }
  | { state: "paid"; paymentId: string; amountMinor: number; currency: string; charge: JsonRecord | null };

/**
 * What a session, read with its PaymentIntent and latest charge expanded, proves.
 * The rules are the hosted checkout's: only a succeeded PaymentIntent is paid,
 * and an expired page is unpaid only once no card try can still go through.
 */
/** True when a Stripe PaymentIntent is actively processing or awaiting shopper authentication. */
export function hasInFlightIntent(session: JsonRecord): boolean {
  const intent = session.payment_intent;
  return isRecord(intent) && (intent.status === "processing" || intent.status === "requires_action");
}

export function readCheckout(session: JsonRecord): CheckoutReading {
  const intent = session.payment_intent;
  const charge = isRecord(intent) && isRecord(intent.latest_charge) ? intent.latest_charge : null;
  if (isRecord(intent) && intent.status === "succeeded") {
    const { id, amount_received: amount, currency } = intent;
    return typeof id === "string" && id && typeof amount === "number" && Number.isSafeInteger(amount) &&
      typeof currency === "string" && /^[a-z]{3}$/.test(currency)
      ? { state: "paid", paymentId: id, amountMinor: amount, currency: currency.toUpperCase(), charge }
      : { state: "unclear" };
  }
  if (session.payment_status !== "unpaid") return { state: "unclear" };
  if (session.status === "open") return { state: "open" };
  // Stripe makes the PaymentIntent when a card is submitted: null means nobody tried one.
  const noChargeCanFollow = intent === null ||
    (isRecord(intent) && intent.status === "canceled" && (intent.latest_charge === null || charge?.status === "failed"));
  return { state: session.status === "expired" && noChargeCanFollow ? "expired" : "unclear" };
}

/** What a dispute with this status did to the money. An inquiry (`warning_*`) or a prevented dispute takes none. */
export const disputeKinds = (status: unknown): FinancialOperationType[] =>
  status === "won" ? ["dispute_opened", "dispute_won"]
    : status === "lost" ? ["dispute_opened", "dispute_lost"]
    : status === "needs_response" || status === "under_review" ? ["dispute_opened"] : [];

// ---------------------------------------------------------------------------
// The store's webhook endpoint
// ---------------------------------------------------------------------------

export const STRIPE_WEBHOOK_PATH = "/webhooks/payments/stripe";
/** `charge.dispute.closed` carries both won and lost; Stripe has no event of its own for either. */
export const STRIPE_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "payment_intent.succeeded",
  "payment_intent.canceled",
  "charge.refunded",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
] as const;
const OWNER_TAG = "dinkus-payments";
/** Keeps the cleanup after a save inside the request's call limit. */
const MAX_REMOVALS = 8;

/** Null when a provider could not deliver to this site: no HTTPS, an IP address, or a name that is only local. */
export function publicWebhookUrl(siteUrl: string, path: string = STRIPE_WEBHOOK_PATH): string | null {
  let url: URL;
  try { url = new URL(siteUrl); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host) ||
      /\.(?:localhost|local|internal|test|invalid)\.?$/.test(host)) return null;
  return `${url.origin}${path}`;
}

export interface SavedWebhook {
  secret: string;
  /** Null for a secret the owner pasted. */
  endpointId: string | null;
  url: string | null;
}

export interface WebhookSetup {
  /** Null when Stripe showed that the saved endpoint can't deliver, and no new one could be made. */
  webhook: SavedWebhook | null;
  created: boolean;
  /** This plugin's other endpoints for the same address. Remove them only once `webhook` is saved. */
  stale: string[];
}

/**
 * Keep the saved endpoint if Stripe still has it as this version needs it;
 * otherwise make one. Stripe shows an endpoint's signing secret only when it is
 * made, so one whose secret is not saved cannot be reused.
 *
 * It throws when nothing can be said against the saved endpoint: Stripe's list
 * could not be read, or shows that it still delivers.
 */
export async function ensureStripeWebhook(
  stripe: StripeClient,
  url: string,
  saved: SavedWebhook | null,
  idempotencyKey: string,
): Promise<WebhookSetup> {
  const { items, more } = await stripe.webhooks();
  if (saved && more && !items.some(item => item.id === saved.endpointId)) throw new StripeError("list_incomplete");
  // The saved one is known by its ID: an owner can edit our tag, or choose all events, and it still delivers.
  const mine = items.filter(item => item.url === url && typeof item.id === "string" &&
    (item.id === saved?.endpointId || recordOf(item.metadata).managed_by === OWNER_TAG));
  const delivering = mine.find(({ id, status, enabled_events: events }) =>
    saved !== null && saved.url === url && id === saved.endpointId && status === "enabled" &&
    Array.isArray(events) && (events.includes("*") || STRIPE_WEBHOOK_EVENTS.every(event => events.includes(event))));
  const others = (keep: unknown) => mine.map(item => item.id as string).filter(id => id !== keep).slice(0, MAX_REMOVALS);
  if (saved && delivering?.api_version === STRIPE_API_VERSION) {
    return { webhook: saved, created: false, stale: others(saved.endpointId) };
  }

  const form = encodeForm({
    url, enabled_events: [...STRIPE_WEBHOOK_EVENTS], api_version: STRIPE_API_VERSION,
    description: "DinkusKit Payments", metadata: { managed_by: OWNER_TAG },
  });
  const make = () => stripe.createWebhook(form, idempotencyKey);
  // A lost answer would lose the secret with it, so ask once more with the same key.
  try {
    const made = await make().catch(error => {
      if (error instanceof StripeError && error.status === 0 && error.code !== "redirect_refused") return make();
      throw error;
    });
    if (typeof made.id !== "string" || !isWebhookSecret(made.secret)) throw new StripeError("webhook_unreadable");
    return { webhook: { secret: made.secret, endpointId: made.id, url }, created: true, stale: others(made.id) };
  } catch (error) {
    if (!(error instanceof StripeError) || !saved || delivering) throw error;
    return { webhook: null, created: false, stale: others(null) };
  }
}

// ---------------------------------------------------------------------------
// Webhook signatures
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

/**
 * Check Stripe's signature over the exact bytes received and return the event.
 * `crypto.subtle.verify` compares in constant time.
 */
export async function verifyStripeEvent(
  payload: Uint8Array,
  header: string | undefined,
  secret: string,
  now: number,
): Promise<JsonRecord> {
  const parts = (header ?? "").split(",").map(part => part.trim().split("=", 2));
  const timestamp = parts.find(([name]) => name === "t")?.[1] ?? "";
  const signatures = parts.filter(([name, value]) => name === "v1" && /^[0-9a-f]{64}$/.test(value ?? "")).slice(0, 5);
  if (!/^\d{1,12}$/.test(timestamp) || signatures.length === 0) throw new StripeError("bad_signature");
  if (Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) throw new StripeError("bad_signature");

  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + payload.length);
  signed.set(prefix);
  signed.set(payload, prefix.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  let valid = false;
  for (const [, hex] of signatures) {
    const signature = Uint8Array.from({ length: 32 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
    if (await crypto.subtle.verify("HMAC", key, signature, signed)) valid = true;
  }
  if (!valid) throw new StripeError("bad_signature");
  let event: unknown;
  try { event = JSON.parse(new TextDecoder().decode(payload)); } catch { throw new StripeError("bad_event"); }
  if (!isRecord(event) || typeof event.id !== "string" || typeof event.type !== "string") throw new StripeError("bad_event");
  return event;
}
