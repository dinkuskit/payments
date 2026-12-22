import { AUTHORIZE_NET_HOSTED_PRODUCTION_URL, AUTHORIZE_NET_HOSTED_SANDBOX_URL } from "./checkout.js";

/**
 * SAQ A boundary checks for Authorize.net Accept Hosted (full-page redirect) and its webhooks.
 *
 * - The card form is only ever reached by a full-page POST to one of Authorize.net's two canonical Accept Hosted
 *   URLs; Payments never frames it and never sends card data itself.
 * - Return and cancel pages are the store's own HTTPS pages. A browser arriving there is a navigation hint only:
 *   paid is decided by a verified webhook plus a server-side transaction lookup.
 * - `X-ANET-Signature` is `sha512=<HMAC-SHA512 hex>` over the original request bytes, compared in constant time.
 */
export class AcceptHostedGuardError extends Error {}

export type AuthorizeNetMode = "test" | "live";

const HOSTED_FORM_URLS: Readonly<Record<AuthorizeNetMode, string>> = {
  test: AUTHORIZE_NET_HOSTED_SANDBOX_URL,
  live: AUTHORIZE_NET_HOSTED_PRODUCTION_URL,
};

/** Return pages stay printable ASCII: no spaces, controls, backslashes or raw Unicode the URL parser would rewrite. */
const URL_TEXT = /^[\x21-\x5b\x5d-\x7e]+$/;
export const MERCHANT_RETURN_URL_MAX_LENGTH = 2048;

/** Request fields that would carry card or bank data. A SAQ A hosted-page request names none of them. */
const PAYMENT_DATA_KEYS = new Set(["payment", "creditCard", "cardNumber", "cardCode", "expirationDate", "bankAccount", "opaqueData", "trackData"]);

function fail(reason: string): never {
  throw new AcceptHostedGuardError(reason);
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The exact canonical Accept Hosted form URL for the mode; a live store never posts to the sandbox or vice versa. */
export function assertAcceptHostedFormUrl(value: unknown, mode: AuthorizeNetMode): string {
  if (mode !== "test" && mode !== "live") fail("invalid_mode");
  if (typeof value !== "string" || value !== HOSTED_FORM_URLS[mode]) fail("untrusted_hosted_form_url");
  return value;
}

/** A form token is opaque base64-style text; anything that could break out of an HTML attribute is refused. */
export function assertAcceptHostedToken(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/=._-]{16,8192}$/.test(value)) fail("invalid_hosted_token");
  return value;
}

function allowedOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return fail("invalid_allowed_origin"); }
  if (url.protocol !== "https:" || url.origin !== value || !/^[a-z0-9.-]+$/.test(url.hostname)) fail("invalid_allowed_origin");
  return url.origin;
}

/**
 * A store return or cancel page: HTTPS, no credentials or fragment, on one of the store's own origins. Rejects
 * `javascript:`/`data:` schemes, lookalike or gateway hosts, protocol-relative and backslash tricks.
 */
export function assertMerchantReturnUrl(value: unknown, allowedOrigins: readonly string[]): URL {
  if (allowedOrigins.length === 0) fail("no_allowed_return_origins");
  const origins = new Set(allowedOrigins.map(allowedOrigin));
  if (typeof value !== "string" || value.length > MERCHANT_RETURN_URL_MAX_LENGTH || !URL_TEXT.test(value)) {
    fail("invalid_return_url");
  }
  let url: URL;
  try { url = new URL(value); } catch { return fail("invalid_return_url"); }
  if (url.protocol !== "https:" || url.username || url.password || value.includes("#")) fail("invalid_return_url");
  if (!origins.has(url.origin)) fail("untrusted_return_origin");
  return url;
}

function containsPaymentData(value: unknown, depth = 0): boolean {
  if (depth > 32) return true;
  if (Array.isArray(value)) return value.some(item => containsPaymentData(item, depth + 1));
  const fields = objectOf(value);
  if (!fields) return false;
  return Object.entries(fields).some(([key, item]) => PAYMENT_DATA_KEYS.has(key) || containsPaymentData(item, depth + 1));
}

/**
 * Checks a `getHostedPaymentPageRequest` body before it leaves the server: full-page redirect only (no iframe
 * communicator), exactly one return options setting whose pages are on the store's origins, and no card data.
 */
export function assertFullPageHostedPaymentRequest(body: unknown, allowedReturnOrigins: readonly string[]): { returnUrl: URL; cancelUrl: URL } {
  const request = objectOf(objectOf(body)?.getHostedPaymentPageRequest);
  if (!request) fail("invalid_hosted_request");
  if (containsPaymentData(request)) fail("payment_data_in_request");
  const settings = objectOf(request.hostedPaymentSettings)?.setting;
  if (!Array.isArray(settings)) fail("invalid_hosted_request");
  const names = new Set<string>();
  let returnOptions: Record<string, unknown> | null = null;
  for (const entry of settings) {
    const setting = objectOf(entry);
    if (!setting || typeof setting.settingName !== "string" || typeof setting.settingValue !== "string") fail("invalid_hosted_request");
    if (names.has(setting.settingName)) fail("duplicate_hosted_setting");
    names.add(setting.settingName);
    if (setting.settingName === "hostedPaymentIFrameCommunicatorOptions") fail("iframe_mode_not_allowed");
    if (setting.settingName === "hostedPaymentReturnOptions") {
      try { returnOptions = objectOf(JSON.parse(setting.settingValue)); } catch { fail("invalid_return_options"); }
    }
  }
  if (!returnOptions) fail("missing_return_options");
  return {
    returnUrl: assertMerchantReturnUrl(returnOptions.url, allowedReturnOrigins),
    cancelUrl: assertMerchantReturnUrl(returnOptions.cancelUrl, allowedReturnOrigins),
  };
}

/** Authorize.net's documented header shape. Prefix is exact; hex is uniformly upper- or lower-case. */
const SIGNATURE_HEADER = /^sha512=(?:[0-9a-f]{128}|[0-9A-F]{128})$/;

/** Decodes `X-ANET-Signature` to its 64 HMAC bytes, or null when missing, truncated, padded or oddly cased. */
export function parseAnetSignature(header: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof header !== "string" || !SIGNATURE_HEADER.test(header)) return null;
  const bytes = new Uint8Array(64);
  for (let index = 0; index < 64; index++) bytes[index] = Number.parseInt(header.slice(7 + index * 2, 9 + index * 2), 16);
  return bytes;
}

/**
 * Verifies `X-ANET-Signature` over the raw body bytes. WebCrypto HMAC verify compares in constant time, so neither
 * the position nor the count of matching bytes leaks. Parsing the body happens only after this returns true.
 */
export async function verifyAnetSignature(rawBody: Uint8Array, header: unknown, signatureKey: string): Promise<boolean> {
  if (!(rawBody instanceof Uint8Array) || typeof signatureKey !== "string" || signatureKey.length === 0) return false;
  const signature = parseAnetSignature(header);
  if (!signature) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signatureKey), { name: "HMAC", hash: "SHA-512" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, rawBody as Uint8Array<ArrayBuffer>);
}

/** Authorize.net's `eventDate`, UTC with up to seven fractional digits (for example `2017-03-29T20:48:02.0080187Z`). */
const EVENT_DATE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?Z$/;

export function parseAnetEventDate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = EVENT_DATE.exec(value);
  if (!match) return null;
  const milliseconds = Date.parse(`${match[1]}.${(match[2] ?? "").padEnd(3, "0").slice(0, 3)}Z`);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 19) !== match[1]) return null;
  return milliseconds;
}

export type AnetEventFreshness = "fresh" | "stale" | "future" | "invalid_event_date";

/**
 * Opt-in drift check on a verified body's signed `eventDate`. Replay identity stays the signed `notificationId`;
 * this only bounds how old or how far ahead a notice may be. Callers pick windows that cover Authorize.net retries.
 */
export function checkAnetEventFreshness(
  verifiedBody: unknown,
  policy: { now: number; maxAgeSeconds: number; maxFutureSkewSeconds: number },
): AnetEventFreshness {
  if (!Number.isFinite(policy.now) || !(policy.maxAgeSeconds >= 0) || !(policy.maxFutureSkewSeconds >= 0)) fail("invalid_freshness_policy");
  const at = parseAnetEventDate(objectOf(verifiedBody)?.eventDate);
  if (at === null) return "invalid_event_date";
  if (at - policy.now > policy.maxFutureSkewSeconds * 1000) return "future";
  if (policy.now - at > policy.maxAgeSeconds * 1000) return "stale";
  return "fresh";
}
