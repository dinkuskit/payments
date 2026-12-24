import { AUTHORIZE_NET_HOSTED_PRODUCTION_URL, AUTHORIZE_NET_HOSTED_SANDBOX_URL, type AuthorizeNetPayPage } from "../authorize-net/checkout.js";
import { AuthorizeNetWebhookError } from "../authorize-net/webhook.js";
import { CheckoutError, validatePaymentRequest } from "../checkout/sessions.js";
import { isPlayground, PLAYGROUND_IP_LIMIT, PLAYGROUND_RATE_LIMIT_ERROR } from "../checkout/playground.js";
import { WebhookError } from "../checkout/webhook.js";
import { assertCommercePaymentWake, decodeWakeListCursor, WAKE_PAGE_HEADER, WakeError, type CommercePaymentWake, type WakeListPage } from "../checkout/wakes.js";
import type { PaymentOutcome, PaymentRequest } from "../commerce/checkout-port.js";
import type { Principal, createConnectionService } from "./connection.js";
import { BUSINESS_COUNTRY_HEADER, businessCountry } from "../business-country.js";
import { PAID_TWICE_HEADER, type PaidTwiceNotice } from "../paid-twice.js";
import { clientIpRateKey } from "./client-ip.js";
import { hostedHttpRoutes, hostedPayRoutes, hostedWebhookRoutes, matchAuthorizeNetPaySession, matchAuthorizeNetWebhookSite } from "./manifest.js";

type ConnectionApi = Pick<ReturnType<typeof createConnectionService>, "connect" | "status" | "checkoutBinding" | "existingBinding"> & {
  diagnostics?(principal: Principal): ReturnType<ReturnType<typeof createConnectionService>["diagnostics"]> | Promise<ReturnType<ReturnType<typeof createConnectionService>["diagnostics"]>>;
  providerIdentityDiagnostic?(principal: Principal): Promise<unknown>;
  businessCountry?(principal: Principal): string | null | undefined | Promise<string | null | undefined>;
  paidTwice?(principal: Principal): readonly PaidTwiceNotice[] | undefined | Promise<readonly PaidTwiceNotice[] | undefined>;
};
type CheckoutApi = {
  ensureSession(request: PaymentRequest): Promise<PaymentOutcome>;
  lookup(request: PaymentRequest): Promise<PaymentOutcome>;
  /** Playground only: confirm a payment by Checkout Session id on the store's success page. */
  receipt?(sessionId: string): Promise<PaymentOutcome>;
};
/** Request facts a checkout may need beyond the validated body. */
export type CheckoutContext = { clientIp?: string; origin?: string };

/** Only these routes are open to the playground's narrow pass. */
const PLAYGROUND_ROUTES = new Set(["/v1/checkout/session", "/v1/checkout/lookup", "/v1/checkout/receipt"]);
const PLAYGROUND_SESSION_ID = /^cs_test_[A-Za-z0-9]{1,200}$/;
type WakeApi = {
  list(bindingRef: string, limit: number, cursor?: string): Promise<WakeListPage>;
  acknowledge(wake: CommercePaymentWake): Promise<boolean>;
};

const MAX_CHECKOUT_BODY_BYTES = 128 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

class WebhookBodyTooLargeError extends Error {
  constructor() {
    super("payload_too_large");
  }
}

async function readRawBodyBounded(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length")?.trim();
  if (declared && /^\d+$/.test(declared)) {
    const declaredBytes = Number(declared);
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
      if (request.body) {
        try { await request.body.cancel(); } catch { /* ignore already-locked or errored streams */ }
      }
      throw new WebhookBodyTooLargeError();
    }
  }
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new WebhookBodyTooLargeError();
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const PAY_PAGE_SCRIPT = "document.forms[0].submit();";
const PAY_PAGE_STYLE = `
:root { color-scheme: light dark; background: Canvas; color: CanvasText; font: 100%/1.5 system-ui, sans-serif; }
body { margin: 0; padding: clamp(2rem, 8vw, 5rem) 1.5rem; }
main { max-inline-size: 30rem; margin-inline: auto; }
h1 { margin: 0; font-size: clamp(1.5rem, 4vw, 2rem); line-height: 1.25; }
p { margin: 0.75rem 0 1.5rem; }
button {
  min-block-size: 44px; max-inline-size: 100%; padding: 0.5rem 1rem;
  font: inherit; font-weight: 600; color: ButtonText; background: ButtonFace;
  border: 1px solid ButtonText; border-radius: 0.375rem; cursor: pointer;
}
button:focus-visible { outline: 2px solid CanvasText; outline-offset: 3px; }`;

async function cspHash(source: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}

/**
 * Authorize.net opens its card form only for a POST carrying the form token, so this page posts it at once.
 * The token stays out of every URL; the button covers a browser without scripts.
 */
async function payPageResponse(page: AuthorizeNetPayPage): Promise<Response> {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
  if (page.action === "redirect") return new Response(null, { status: 303, headers: { ...headers, Location: page.url } });
  if (page.action === "not_found") {
    return new Response("This checkout link is not valid.", { status: 404, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (page.hostedUrl !== AUTHORIZE_NET_HOSTED_SANDBOX_URL && page.hostedUrl !== AUTHORIZE_NET_HOSTED_PRODUCTION_URL) {
    throw new Error("invalid_hosted_url");
  }
  const [scriptHash, styleHash] = await Promise.all([cspHash(PAY_PAGE_SCRIPT), cspHash(PAY_PAGE_STYLE)]);
  const body = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\">" +
    `<title>Secure payment</title><style>${PAY_PAGE_STYLE}</style></head><body><main>` +
    "<h1>Secure payment</h1><p>If the page does not redirect, continue to Authorize.net to enter your payment details.</p>" +
    `<form method="post" action="${escapeHtml(page.hostedUrl)}"><input type="hidden" name="token" value="${escapeHtml(page.token)}">` +
    "<button type=\"submit\">Continue to payment</button></form></main>" +
    `<script>${PAY_PAGE_SCRIPT}</script></body></html>`;
  return new Response(body, {
    status: 200,
    headers: {
      ...headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src ${scriptHash}; style-src ${styleHash}; form-action ${new URL(page.hostedUrl).origin}; ` +
        "base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

async function readCheckoutRequest(request: Request): Promise<PaymentRequest> {
  if (!request.body) throw new CheckoutError("invalid_request");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_CHECKOUT_BODY_BYTES) throw new CheckoutError("request_too_large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as PaymentRequest;
    return validatePaymentRequest(body);
  } catch (error) {
    if (error instanceof CheckoutError) throw error;
    throw new CheckoutError("invalid_request");
  }
}

async function hasBodyBytes(request: Request): Promise<boolean> {
  if (request.body === null) return false;
  // workerd can represent a bodyless POST as an exhausted stream. Reject
  // content on the first byte rather than buffering caller input.
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value.byteLength > 0) return true;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

const MAX_CONNECT_BODY_BYTES = 64;

/**
 * Set up Stripe may carry only the owner's business country:
 * {"country":"US"}. A bodyless POST is still accepted.
 */
async function connectCountry(request: Request): Promise<string | undefined | null> {
  if (request.body === null) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // Refuse anything but a JSON object on its first byte, without waiting for more.
      if (!size && value.byteLength && value[0] !== 0x7b) return null;
      size += value.byteLength;
      if (size > MAX_CONNECT_BODY_BYTES) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (!size) return undefined;
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join() !== "country") return null;
    const country = (body as { country: unknown }).country;
    return businessCountry(country) ? country : null;
  } catch { return null; }
}

function checkoutErrorStatus(error: unknown): number {
  if (!(error instanceof Error)) return 503;
  // Thrown inside the playground Durable Object; only the message survives RPC.
  if (error.message === PLAYGROUND_RATE_LIMIT_ERROR) return 429;
  if (error.message === "stripe_mode_mismatch" || error.message === "playground_unconfigured" || error.message === "diagnostic_unavailable") return 503;
  if (error.message === "connection_owner_mismatch") return 403;
  if (error.message === "invalid_wake_cursor") return 400;
  // Thrown inside the store's Durable Object; only the message survives RPC.
  if (error.message === "store_origin_missing" || error.message === "stripe_line_item_limit") return 409;
  if (error instanceof WakeError && error.message === "invalid_wake") return 400;
  if (error instanceof WakeError && error.message === "invalid_batch_limit") return 400;
  if (error instanceof WakeError) return 409;
  if (error instanceof CheckoutError &&
      (error.message === "invalid_request" || error.message === "invalid_amount" ||
       error.message === "invalid_attempt_id" || error.message === "request_too_large")) return 400;
  if (error instanceof CheckoutError) return 409;
  return 503;
}

export function createHostedHandler(options: {
  authenticate(request: Request, scope: "payments:admin" | "payments:checkout" | readonly ("payments:admin" | "payments:checkout")[]): Promise<Principal>;
  service(principal: Principal): ConnectionApi;
  checkout?(principal: Principal, context: CheckoutContext): CheckoutApi;
  wakes?(principal: Principal): WakeApi;
  webhook?(payload: Uint8Array, signature: string, stripeAccount: string | null): Promise<void>;
  authorizeNetWebhook?(payload: Uint8Array, signature: string, eventId: string, siteId: string): Promise<{ readonly ignored?: boolean } | void>;
  authorizeNetPayPage?(siteId: string, sessionId: string): Promise<AuthorizeNetPayPage>;
}) {
  const respond = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  return async (request: Request): Promise<Response> => {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === hostedWebhookRoutes.stripe.path) {
      if (request.method !== hostedWebhookRoutes.stripe.method) return respond({ error: "method_not_allowed" }, 405);
      if (!options.webhook) return respond({ error: "not_found" }, 404);
      const signature = request.headers.get("stripe-signature");
      if (!signature) return respond({ error: "missing_signature" }, 400);
      try {
        // Verify the original bytes. Do not JSON.parse before signature use.
        const rawBody = await readRawBodyBounded(request, MAX_WEBHOOK_BODY_BYTES);
        await options.webhook(rawBody, signature, request.headers.get("stripe-account"));
        return respond({ received: true });
      } catch (error) {
        if (error instanceof WebhookBodyTooLargeError) return respond({ error: "payload_too_large" }, 413);
        if (error instanceof WebhookError) return respond({ error: error.message }, error.message === "raw_payload_required" || error.message === "missing_signature" ? 400 : 409);
        if (error instanceof CheckoutError) return respond({ error: error.message }, 409);
        if (error instanceof Error && /signature/i.test(error.message)) return respond({ error: "invalid_signature" }, 400);
        return respond({ error: "wake_failed" }, 500);
      }
    }
    const authorizeNetSite = matchAuthorizeNetWebhookSite(pathname);
    if (authorizeNetSite) {
      if (request.method !== hostedWebhookRoutes.authorizeNet.method) return respond({ error: "method_not_allowed" }, 405);
      if (!options.authorizeNetWebhook || searchParams.size) return respond({ error: "not_found" }, 404);
      const signature = request.headers.get("x-anet-signature");
      const eventId = request.headers.get("x-anet-notification-id");
      if (!signature || !eventId) return respond({ error: "missing_signature" }, 400);
      try {
        const rawBody = await readRawBodyBounded(request, MAX_WEBHOOK_BODY_BYTES);
        const result = await options.authorizeNetWebhook(rawBody, signature, eventId, authorizeNetSite);
        return respond(result?.ignored ? { received: true, ignored: true } : { received: true });
      } catch (error) {
        if (error instanceof WebhookBodyTooLargeError) return respond({ error: "payload_too_large" }, 413);
        if (error instanceof AuthorizeNetWebhookError || error instanceof WebhookError ||
            (error instanceof Error && (error.message === "site_mismatch" || error.message === "invalid_invoice_reference"))) {
          return respond({ error: error instanceof Error ? error.message : "site_mismatch" }, 400);
        }
        if (error instanceof Error && /signature/i.test(error.message)) return respond({ error: "invalid_signature" }, 400);
        return respond({ error: "wake_failed" }, 500);
      }
    }
    const paySession = matchAuthorizeNetPaySession(pathname);
    if (paySession) {
      if (request.method !== hostedPayRoutes.authorizeNet.method) return respond({ error: "method_not_allowed" }, 405);
      if (!options.authorizeNetPayPage || searchParams.size) return payPageResponse({ action: "not_found" });
      try { return await payPageResponse(await options.authorizeNetPayPage(paySession.siteId, paySession.sessionId)); }
      catch { return respond({ error: "service_unavailable" }, 503); }
    }
    const route = Object.hasOwn(hostedHttpRoutes, pathname)
      ? hostedHttpRoutes[pathname as keyof typeof hostedHttpRoutes] : undefined;
    if (!route) return respond({ error: "not_found" }, 404);
    if (request.method !== route.method) return respond({ error: "method_not_allowed" }, 405);
    let principal: Principal;
    try { principal = await options.authenticate(request, route.scope); }
    catch { return respond({ error: "unauthorized" }, 401); }
    const playground = isPlayground(principal);
    if (playground && !PLAYGROUND_ROUTES.has(pathname)) return respond({ error: "forbidden" }, 403);
    if (!playground && pathname === "/v1/checkout/receipt") return respond({ error: "not_found" }, 404);
    try {
      if (pathname === "/v1/connect") {
        const service = options.service(principal);
        // No caller-controlled account, mode, return URL, or provider selection;
        // the owner's business country is the only accepted input.
        const country = searchParams.size ? null : await connectCountry(request);
        if (country === null) return respond({ error: "unexpected_input" }, 400);
        return respond(await service.connect(principal, country));
      }
      if (pathname === "/v1/connect/diagnostics") {
        if (searchParams.size || await hasBodyBytes(request)) return respond({ error: "unexpected_input" }, 400);
        const service = options.service(principal);
        if (!service.diagnostics) return respond({ error: "not_found" }, 404);
        return respond(await service.diagnostics(principal));
      }
      if (pathname === "/v1/connect/provider-identity") {
        if (searchParams.size || await hasBodyBytes(request)) return respond({ error: "unexpected_input" }, 400);
        const service = options.service(principal);
        if (!service.providerIdentityDiagnostic) return respond({ error: "not_found" }, 404);
        return respond(await service.providerIdentityDiagnostic(principal));
      }
      if (pathname === "/v1/status") {
        const service = options.service(principal);
        if (searchParams.size) return respond({ error: "unexpected_input" }, 400);
        let status: object = await service.status(principal);
        // Only a plugin that asks gets these fields; older plugins decode
        // status strictly and never send the headers.
        if (request.headers.get(BUSINESS_COUNTRY_HEADER.name) === BUSINESS_COUNTRY_HEADER.value && service.businessCountry) {
          const businessCountry = await service.businessCountry(principal);
          if (businessCountry !== undefined) status = { ...status, businessCountry };
        }
        if (request.headers.get(PAID_TWICE_HEADER.name) === PAID_TWICE_HEADER.value && service.paidTwice) {
          const paidTwice = await service.paidTwice(principal);
          if (paidTwice?.length) status = { ...status, paidTwice };
        }
        return respond(status);
      }
      if (pathname === "/v1/checkout-binding" || pathname === "/v1/existing-binding") {
        const service = options.service(principal);
        const refs = searchParams.getAll("bindingRef");
        if (refs.length !== 1 || searchParams.size !== 1 || refs[0].length < 1 || refs[0].length > 200) return respond({ error: "invalid_binding" }, 400);
        const binding = pathname === "/v1/existing-binding"
          ? await service.existingBinding(principal, refs[0])
          : await service.checkoutBinding(principal, refs[0]);
        return binding ? respond(binding) : respond({ error: pathname === "/v1/existing-binding" ? "binding_not_found" : "payments_not_ready" }, 409);
      }
      if (pathname === "/v1/checkout/wakes") {
        if (!options.wakes) return respond({ error: "not_found" }, 404);
        const refs = searchParams.getAll("bindingRef");
        const limits = searchParams.getAll("limit");
        const cursors = searchParams.getAll("cursor");
        const queryKeys = [...searchParams.keys()];
        if (queryKeys.some(key => key !== "bindingRef" && key !== "limit" && key !== "cursor") ||
            refs.length !== 1 || refs[0].length < 1 || refs[0].length > 200 || limits.length > 1 || cursors.length > 1) {
          return respond({ error: "invalid_wake_query" }, 400);
        }
        const limit = limits.length === 0 ? 25 : /^(?:[1-9][0-9]?|100)$/.test(limits[0]) ? Number(limits[0]) : NaN;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return respond({ error: "invalid_batch_limit" }, 400);
        // Refuse a bad cursor before wake storage. A continuation must not acknowledge or rewrite older rows.
        let cursor: string | undefined;
        if (cursors.length === 1) {
          cursor = cursors[0];
          try { decodeWakeListCursor(cursor, refs[0]); }
          catch { return respond({ error: "invalid_wake_cursor" }, 400); }
        }
        const page = await options.wakes(principal).list(refs[0], limit, cursor);
        const paged = cursor !== undefined || request.headers.get(WAKE_PAGE_HEADER.name) === WAKE_PAGE_HEADER.value;
        return respond(paged ? page : page.wakes);
      }
      if (pathname === "/v1/checkout/wakes/ack") {
        if (!options.wakes || searchParams.size) return respond({ error: "unexpected_input" }, 400);
        let wake: CommercePaymentWake;
        try {
          wake = await request.json() as CommercePaymentWake;
          assertCommercePaymentWake(wake);
        } catch {
          return respond({ error: "invalid_wake" }, 400);
        }
        return respond({ acknowledged: await options.wakes(principal).acknowledge(wake) });
      }
      if (!options.checkout) return respond({ error: "not_found" }, 404);
      if (pathname === "/v1/checkout/receipt") {
        // Validated before any Durable Object is touched.
        const ids = searchParams.getAll("session_id");
        if (searchParams.size !== 1 || ids.length !== 1 || !PLAYGROUND_SESSION_ID.test(ids[0])) return respond({ error: "invalid_session_id" }, 400);
        const checkout = options.checkout(principal, {});
        if (!checkout.receipt) return respond({ error: "not_found" }, 404);
        return respond(await checkout.receipt(ids[0]));
      }
      if (searchParams.size) return respond({ error: "unexpected_input" }, 400);
      const requestBody = await readCheckoutRequest(request);
      // A new Authorize.net checkout links shoppers to this service's own pay page.
      const context: CheckoutContext = { origin: new URL(request.url).origin };
      if (playground && pathname === "/v1/checkout/session") {
        // The playground Worker calls server-to-server, so it forwards the
        // shopper's IP. Without one, the per-IP limit cannot apply: fail closed.
        const clientIp = request.headers.get("x-dinkus-client-ip")?.trim();
        if (!clientIp) return respond({ error: "client_ip_required" }, 400);
        // Strictly parsed and normalized (lowercase, IPv6 by /64) so malformed
        // or rotated values cannot mint fresh per-IP buckets.
        const clientIpKey = clientIpRateKey(clientIp);
        if (!clientIpKey) return respond({ error: "invalid_client_ip", message: "x-dinkus-client-ip must be a valid IPv4 or IPv6 address." }, 400);
        context.clientIp = clientIpKey;
      }
      const checkout = options.checkout(principal, context);
      return respond(pathname === "/v1/checkout/session" ? await checkout.ensureSession(requestBody) : await checkout.lookup(requestBody));
    } catch (error) {
      const status = checkoutErrorStatus(error);
      if (status === 429) {
        return Response.json({ error: PLAYGROUND_RATE_LIMIT_ERROR, message: "Too many playground checkouts. Please wait a few minutes and try again." }, {
          status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Retry-After": String(PLAYGROUND_IP_LIMIT.windowMs / 1000) },
        });
      }
      // Answer only our own snake_case codes; any other message (a runtime or platform error) stays private.
      return respond({ error: error instanceof Error && /^[a-z][a-z0-9_]{0,79}$/.test(error.message) ? error.message : "service_unavailable" }, status);
    }
  };
}
