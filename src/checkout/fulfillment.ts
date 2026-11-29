/**
 * Signed, idempotent post-payment fulfillment delivery (dinkuskit/payments#125).
 *
 * When a store configures a fulfillment endpoint, Payments POSTs one JSON
 * payload per verified paid Stripe Checkout completion so an external
 * digital ledger can credit the entitlement named by the attempt's
 * entitlement metadata. Deliveries are signed with HMAC-SHA256 in the
 * Stripe-style `t=<unix seconds>,v1=<hex>` header over `<timestamp>.<body>`,
 * carry the deterministic idempotency key `stripe:<provider event id>`, and
 * are claimed before sending so a duplicate provider event never
 * double-credits. Commerce reconciliation stays authoritative for orders;
 * this hook only notifies.
 */
import { canonicalizeEntitlementMetadata, type EntitlementMetadata } from "./entitlement-metadata.js";
import type { Mode } from "../hosted/connection.js";

export class FulfillmentError extends Error {}

export const FULFILLMENT_SIGNATURE_HEADER = "X-Dinkus-Fulfillment-Signature";
export const FULFILLMENT_IDEMPOTENCY_HEADER = "X-Dinkus-Idempotency-Key";
export const FULFILLMENT_EVENT_TYPE = "payments.fulfillment.paid";
export const FULFILLMENT_SIGNATURE_TOLERANCE_SECONDS = 300;
export const FULFILLMENT_TIMEOUT_MS = 5000;
export const FULFILLMENT_MAX_BODY_BYTES = 16 * 1024;

export interface FulfillmentPayload {
  readonly type: typeof FULFILLMENT_EVENT_TYPE;
  readonly idempotencyKey: string;
  readonly provider: "stripe";
  readonly providerEventId: string;
  readonly attemptId: string;
  readonly bindingRef: string;
  readonly siteId: string;
  readonly amount: { readonly currency: "USD"; readonly minor: string };
  readonly mode: Mode;
  readonly testMode: boolean;
  readonly entitlementMetadata: EntitlementMetadata;
}

export function fulfillmentIdempotencyKey(providerEventId: string): string {
  if (!/^evt_[A-Za-z0-9]+$/.test(providerEventId)) throw new FulfillmentError("invalid_event_id");
  return `stripe:${providerEventId}`;
}

export function createFulfillmentPayload(input: {
  providerEventId: string;
  attemptId: string;
  bindingRef: string;
  siteId: string;
  amountMinor: string;
  mode: Mode;
  entitlementMetadata?: EntitlementMetadata;
}): FulfillmentPayload {
  for (const value of [input.attemptId, input.bindingRef, input.siteId]) {
    if (typeof value !== "string" || value.length === 0 || value.length > 200) throw new FulfillmentError("invalid_fulfillment_payload");
  }
  if (!/^(0|[1-9][0-9]*)$/.test(input.amountMinor)) throw new FulfillmentError("invalid_fulfillment_payload");
  if (input.mode !== "test" && input.mode !== "live") throw new FulfillmentError("invalid_fulfillment_payload");
  const entitlementMetadata = input.entitlementMetadata === undefined ? {} : canonicalizeEntitlementMetadata(input.entitlementMetadata);
  if (entitlementMetadata === null) throw new FulfillmentError("invalid_entitlement_metadata");
  return {
    type: FULFILLMENT_EVENT_TYPE,
    idempotencyKey: fulfillmentIdempotencyKey(input.providerEventId),
    provider: "stripe",
    providerEventId: input.providerEventId,
    attemptId: input.attemptId,
    bindingRef: input.bindingRef,
    siteId: input.siteId,
    amount: { currency: "USD", minor: input.amountMinor },
    mode: input.mode,
    testMode: input.mode === "test",
    entitlementMetadata,
  };
}

/** Deterministic wire body: the payload's own key order, bounded before signing or sending. */
export function serializeFulfillmentPayload(payload: FulfillmentPayload): string {
  const body = JSON.stringify(payload);
  if (new TextEncoder().encode(body).byteLength > FULFILLMENT_MAX_BODY_BYTES) throw new FulfillmentError("fulfillment_payload_too_large");
  return body;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

async function hmacHex(secret: string, signed: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed)));
}

function bodyText(body: string | Uint8Array): string {
  return typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body);
}

export async function signFulfillmentPayload(body: string | Uint8Array, secret: string, timestampSeconds: number): Promise<string> {
  if (!secret) throw new FulfillmentError("fulfillment_secret_missing");
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) throw new FulfillmentError("invalid_fulfillment_timestamp");
  return `t=${timestampSeconds},v1=${await hmacHex(secret, `${timestampSeconds}.${bodyText(body)}`)}`;
}

/**
 * Timing-safe verification for fulfillment consumers. Returns false (never
 * throws) for a malformed header, a tampered body, or a timestamp outside
 * the tolerance window, so a replayed capture cannot be reused later.
 */
export async function verifyFulfillmentSignature(
  body: string | Uint8Array,
  header: string,
  secret: string,
  options: { nowSeconds?: number; toleranceSeconds?: number } = {},
): Promise<boolean> {
  try {
    if (!secret || typeof header !== "string") return false;
    const match = /^t=([0-9]+),v1=([0-9a-f]{64})$/.exec(header);
    if (!match) return false;
    const timestamp = Number(match[1]);
    if (!Number.isSafeInteger(timestamp)) return false;
    const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    const tolerance = options.toleranceSeconds ?? FULFILLMENT_SIGNATURE_TOLERANCE_SECONDS;
    if (!Number.isSafeInteger(tolerance) || tolerance < 0 || Math.abs(now - timestamp) > tolerance) return false;
    const expected = await hmacHex(secret, `${timestamp}.${bodyText(body)}`);
    return timingSafeEqual(expected, match[2]);
  } catch {
    return false;
  }
}

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(?:1[6-9]|2[0-9]|3[01])\./,
  /^169\.254\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
  /^\[?fe[89ab][0-9a-f]:/i,
];

/**
 * SSRF guard for the configured endpoint: HTTPS only, no credentials, no
 * fragment, and no loopback/private/link-local host. Plain-HTTP loopback is
 * allowed only when the operator explicitly opts in for local development.
 */
export function validateFulfillmentUrl(raw: string, options: { allowLocalhost?: boolean } = {}): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FulfillmentError("invalid_fulfillment_url"); }
  if (url.username || url.password || url.hash) throw new FulfillmentError("invalid_fulfillment_url");
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1";
  if (options.allowLocalhost === true && local) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new FulfillmentError("invalid_fulfillment_url");
    return url;
  }
  if (url.protocol !== "https:") throw new FulfillmentError("invalid_fulfillment_url");
  if (PRIVATE_HOST_PATTERNS.some(pattern => pattern.test(url.hostname))) throw new FulfillmentError("invalid_fulfillment_url");
  if (!url.hostname.includes(".")) throw new FulfillmentError("invalid_fulfillment_url");
  return url;
}

/**
 * Delivery claim store. `claim` must be atomic: it returns true only for the
 * first caller for a key. A failed send `release`s the claim so the
 * provider's retry can deliver; a 2xx `complete`s it permanently.
 */
export interface FulfillmentDeliveryStore {
  claim(idempotencyKey: string): boolean | Promise<boolean>;
  release(idempotencyKey: string): void | Promise<void>;
  complete(idempotencyKey: string): void | Promise<void>;
}

export function createInMemoryFulfillmentDeliveryStore(): FulfillmentDeliveryStore {
  const claimed = new Set<string>();
  return {
    claim: key => claimed.has(key) ? false : (claimed.add(key), true),
    release: key => { claimed.delete(key); },
    complete: () => {},
  };
}

export type FulfillmentDeliveryResult =
  | { delivered: true; idempotencyKey: string; status: number }
  | { delivered: false; duplicate: true; idempotencyKey: string };

export function createFulfillmentDispatcher(options: {
  url: string;
  secret: string;
  store: FulfillmentDeliveryStore;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  timeoutMs?: number;
  allowLocalhost?: boolean;
}): { deliver(payload: FulfillmentPayload): Promise<FulfillmentDeliveryResult> } {
  const url = validateFulfillmentUrl(options.url, { allowLocalhost: options.allowLocalhost });
  if (!options.secret) throw new FulfillmentError("fulfillment_secret_missing");
  const timeoutMs = options.timeoutMs ?? FULFILLMENT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new FulfillmentError("invalid_fulfillment_timeout");
  const doFetch = options.fetch ?? ((target: string, init: RequestInit) => fetch(target, init));
  const now = options.now ?? Date.now;
  return {
    async deliver(payload) {
      if (payload.idempotencyKey !== fulfillmentIdempotencyKey(payload.providerEventId)) throw new FulfillmentError("invalid_fulfillment_payload");
      const body = serializeFulfillmentPayload(payload);
      if (!await options.store.claim(payload.idempotencyKey)) {
        return { delivered: false, duplicate: true, idempotencyKey: payload.idempotencyKey };
      }
      try {
        const signature = await signFulfillmentPayload(body, options.secret, Math.floor(now() / 1000));
        const response = await doFetch(url.href, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "Content-Type": "application/json",
            [FULFILLMENT_SIGNATURE_HEADER]: signature,
            [FULFILLMENT_IDEMPOTENCY_HEADER]: payload.idempotencyKey,
          },
          body,
        });
        if (response.status < 200 || response.status >= 300) throw new FulfillmentError("fulfillment_delivery_failed");
        await options.store.complete(payload.idempotencyKey);
        return { delivered: true, idempotencyKey: payload.idempotencyKey, status: response.status };
      } catch (error) {
        await options.store.release(payload.idempotencyKey);
        throw error instanceof FulfillmentError ? error : new FulfillmentError("fulfillment_delivery_failed");
      }
    },
  };
}
