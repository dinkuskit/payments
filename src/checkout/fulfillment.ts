/**
 * Signed post-payment fulfillment delivery (dinkuskit/payments#125).
 *
 * When one store opts in, Payments POSTs one JSON payload per verified paid
 * Stripe Checkout completion for that store only, so an external digital
 * ledger can credit the entitlement named by the attempt's entitlement
 * metadata. The recipient is bound to the single site that opted in: a
 * payload for a different site is refused before claiming, signing, or
 * network I/O, so one store's endpoint never receives another store's paid
 * events. Deliveries are signed with HMAC-SHA256 in the Stripe-style
 * `t=<unix seconds>,v1=<hex>` header over `<timestamp>.<body>` and carry the
 * deterministic idempotency key `stripe:<provider event id>`.
 *
 * Delivery is at-least-once. Sender-side claiming stops a duplicate
 * provider event from being sent twice in the normal path, but a receiver
 * can commit a credit and then lose its response (or exceed the delivery
 * timeout), after which the same notice is sent again. Receivers MUST
 * therefore atomically deduplicate on `X-Dinkus-Idempotency-Key` — record
 * the key in the same transaction as the credit and treat a repeat key as
 * already credited. Commerce reconciliation stays authoritative for
 * orders; this hook only notifies.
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
/**
 * How long one delivery claim owns its idempotency key. A Worker that dies
 * after claiming but before completing or releasing leaves the claim
 * recoverable: once the lease lapses, a provider retry atomically takes the
 * claim over and delivers under the same stable idempotency key.
 */
export const FULFILLMENT_CLAIM_LEASE_MS = 60000;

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
 * The outcome of one atomic claim attempt. `already_delivered` is final.
 * `in_flight` means a live claim inside its lease owns the key: the caller
 * must fail retryably, never report the notice as delivered. `claimed`
 * covers a fresh claim and the takeover of a claim whose lease lapsed
 * (its Worker died before completing or releasing).
 */
export type FulfillmentClaimResult =
  | { state: "claimed" }
  | { state: "already_delivered" }
  | { state: "in_flight" };

/**
 * Delivery claim store. Each claim carries a unique per-attempt
 * `claimToken` and a lease: `claim` must be atomic, must report a completed
 * delivery as `already_delivered`, a live in-flight claim as `in_flight`,
 * and must hand a stale claim (claimed at or before `nowMs - leaseMs`)
 * over to the new token. `release` and `complete` are fenced on the token
 * so a slow earlier Worker cannot release or finish a newer claim.
 */
export interface FulfillmentDeliveryStore {
  claim(idempotencyKey: string, claimToken: string, nowMs: number, leaseMs: number): FulfillmentClaimResult | Promise<FulfillmentClaimResult>;
  release(idempotencyKey: string, claimToken: string): void | Promise<void>;
  complete(idempotencyKey: string, claimToken: string): void | Promise<void>;
}

export function createInMemoryFulfillmentDeliveryStore(): FulfillmentDeliveryStore {
  const rows = new Map<string, { claimToken: string; claimedAt: number; deliveredAt: number | null }>();
  return {
    claim(key, claimToken, nowMs, leaseMs) {
      const row = rows.get(key);
      if (!row) {
        rows.set(key, { claimToken, claimedAt: nowMs, deliveredAt: null });
        return { state: "claimed" };
      }
      if (row.deliveredAt !== null) return { state: "already_delivered" };
      if (nowMs - row.claimedAt < leaseMs) return { state: "in_flight" };
      row.claimToken = claimToken;
      row.claimedAt = nowMs;
      return { state: "claimed" };
    },
    release(key, claimToken) {
      const row = rows.get(key);
      if (row && row.deliveredAt === null && row.claimToken === claimToken) rows.delete(key);
    },
    complete(key, claimToken) {
      const row = rows.get(key);
      if (row && row.deliveredAt === null && row.claimToken === claimToken) row.deliveredAt = Date.now();
    },
  };
}

export type FulfillmentDeliveryRow = Record<string, string | number | null> & {
  claimedAt: number;
  deliveredAt: number | null;
};

/** The slice of Durable Object SQLite the durable claim store needs. */
export interface FulfillmentSqlStorage {
  exec(query: string, ...binds: Array<string | number | null>): { rowsWritten: number; toArray(): FulfillmentDeliveryRow[] };
}

/**
 * Durable claim store over the `fulfillment_deliveries` table
 * (`idempotency_key` primary key, `claim_token`, `claimed_at`,
 * `delivered_at`). Takeover is one conditional UPDATE keyed on the lapsed
 * lease, and `complete`/`release` match the claim token, so a crashed
 * Worker's unfinished row is recovered by the provider's retry instead of
 * swallowing every later delivery as a false duplicate.
 */
export function createSqlFulfillmentDeliveryStore(sql: FulfillmentSqlStorage): FulfillmentDeliveryStore {
  return {
    claim(key, claimToken, nowMs, leaseMs) {
      // Durable Object SQLite counts index writes in rowsWritten, so one
      // inserted row reports more than 1 there; zero still means ignored.
      const inserted = sql.exec(
        "INSERT OR IGNORE INTO fulfillment_deliveries (idempotency_key,claim_token,claimed_at,delivered_at) VALUES (?,?,?,NULL)",
        key, claimToken, nowMs,
      ).rowsWritten >= 1;
      if (inserted) return { state: "claimed" };
      const row = sql.exec(
        "SELECT claimed_at AS claimedAt, delivered_at AS deliveredAt FROM fulfillment_deliveries WHERE idempotency_key=?",
        key,
      ).toArray()[0];
      // A missing row here lost a release race; fail retryably, not delivered.
      if (!row) return { state: "in_flight" };
      if (row.deliveredAt !== null) return { state: "already_delivered" };
      if (nowMs - row.claimedAt < leaseMs) return { state: "in_flight" };
      const taken = sql.exec(
        "UPDATE fulfillment_deliveries SET claim_token=?, claimed_at=? WHERE idempotency_key=? AND delivered_at IS NULL AND claimed_at<=?",
        claimToken, nowMs, key, nowMs - leaseMs,
      ).rowsWritten >= 1;
      return taken ? { state: "claimed" } : { state: "in_flight" };
    },
    release(key, claimToken) {
      sql.exec("DELETE FROM fulfillment_deliveries WHERE idempotency_key=? AND claim_token=? AND delivered_at IS NULL", key, claimToken);
    },
    complete(key, claimToken) {
      sql.exec("UPDATE fulfillment_deliveries SET delivered_at=? WHERE idempotency_key=? AND claim_token=? AND delivered_at IS NULL", Date.now(), key, claimToken);
    },
  };
}

export type FulfillmentDeliveryResult =
  | { delivered: true; idempotencyKey: string; status: number }
  | { delivered: false; duplicate: true; idempotencyKey: string };

export function createFulfillmentDispatcher(options: {
  url: string;
  secret: string;
  /** The one site whose store opted in to this endpoint; every other site is refused before claiming, signing, or network I/O. */
  siteId: string;
  /** Re-checked on each delivery, so a retry after authorization is withdrawn is refused before network I/O. */
  authorizeSite?: (siteId: string) => boolean | Promise<boolean>;
  store: FulfillmentDeliveryStore;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  timeoutMs?: number;
  leaseMs?: number;
  newClaimToken?: () => string;
  allowLocalhost?: boolean;
}): { deliver(payload: FulfillmentPayload): Promise<FulfillmentDeliveryResult> } {
  const url = validateFulfillmentUrl(options.url, { allowLocalhost: options.allowLocalhost });
  if (!options.secret) throw new FulfillmentError("fulfillment_secret_missing");
  if (typeof options.siteId !== "string" || options.siteId.length === 0 || options.siteId.length > 200) {
    throw new FulfillmentError("invalid_fulfillment_site");
  }
  const timeoutMs = options.timeoutMs ?? FULFILLMENT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new FulfillmentError("invalid_fulfillment_timeout");
  const leaseMs = options.leaseMs ?? FULFILLMENT_CLAIM_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 600000) throw new FulfillmentError("invalid_fulfillment_lease");
  const doFetch = options.fetch ?? ((target: string, init: RequestInit) => fetch(target, init));
  const now = options.now ?? Date.now;
  const newClaimToken = options.newClaimToken ?? (() => crypto.randomUUID());
  return {
    async deliver(payload) {
      if (payload.idempotencyKey !== fulfillmentIdempotencyKey(payload.providerEventId)) throw new FulfillmentError("invalid_fulfillment_payload");
      const body = serializeFulfillmentPayload(payload);
      // Recipient binding is decided before the claim, the signature, and
      // the request: another store's event is never signed or sent here.
      const authorized = payload.siteId === options.siteId &&
        (options.authorizeSite ? await options.authorizeSite(payload.siteId) : true);
      if (!authorized) throw new FulfillmentError("fulfillment_site_not_authorized");
      const claimToken = newClaimToken();
      if (typeof claimToken !== "string" || claimToken.length === 0 || claimToken.length > 200) throw new FulfillmentError("invalid_fulfillment_claim");
      const claim = await options.store.claim(payload.idempotencyKey, claimToken, now(), leaseMs);
      if (claim.state === "already_delivered") {
        return { delivered: false, duplicate: true, idempotencyKey: payload.idempotencyKey };
      }
      // A live claim owns this key; its outcome is not known yet, so the
      // provider must retry rather than record a false success.
      if (claim.state === "in_flight") throw new FulfillmentError("fulfillment_in_flight");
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
        await options.store.complete(payload.idempotencyKey, claimToken);
        return { delivered: true, idempotencyKey: payload.idempotencyKey, status: response.status };
      } catch (error) {
        await options.store.release(payload.idempotencyKey, claimToken);
        throw error instanceof FulfillmentError ? error : new FulfillmentError("fulfillment_delivery_failed");
      }
    },
  };
}

/**
 * The fulfillment port for one opted-in site: payloads for every other
 * site resolve without touching the dispatcher, so stores that did not
 * opt in keep wake-only behavior and their events are never signed or
 * sent to the opted-in store's endpoint.
 */
export function createSiteBoundFulfillmentPort(
  dispatcher: { deliver(payload: FulfillmentPayload): Promise<FulfillmentDeliveryResult> },
  siteId: string,
): { deliver(payload: FulfillmentPayload): Promise<FulfillmentDeliveryResult | undefined> } {
  if (typeof siteId !== "string" || siteId.length === 0 || siteId.length > 200) throw new FulfillmentError("invalid_fulfillment_site");
  return {
    deliver: payload => payload.siteId === siteId ? dispatcher.deliver(payload) : Promise.resolve(undefined),
  };
}
