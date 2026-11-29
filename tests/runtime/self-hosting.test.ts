import { env, exports } from "cloudflare:workers";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { createAccountAuthenticator } from "../../src/hosted/auth.js";
import Stripe from "stripe";
import { afterEach, expect, test, vi } from "vitest";

// Self-hosted runtime: the owner's pass-service issuer verifies passes,
// a direct Stripe key binds its own account (no Connect platform calls),
// and a TEST checkout + webhook complete with no platform credentials.
const ISSUER = "https://pass.example.invalid";
const AUDIENCE = "self-host-payments";
const HOSTED_ISSUER = "https://dinkuskit.com/account";

const keypair = await generateKeyPair("ES256");
const publicJwk = await exportJWK(keypair.publicKey);
const JWKS = { keys: [{ ...publicJwk, kid: "test-key", use: "sig", alg: "ES256" }] };

async function sign(issuer = ISSUER, key = keypair.privateKey) {
  return new SignJWT({ site_id: siteId, scope: "payments:admin payments:checkout" })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" }).setIssuer(issuer).setAudience(AUDIENCE)
    .setSubject("owner-a").setIssuedAt().setExpirationTime("5m").sign(key);
}

async function checkoutSign() {
  return new SignJWT({ site_id: siteId, scope: "payments:checkout", site_origin: "https://store.example.invalid" })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" }).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setSubject("owner-a").setIssuedAt().setExpirationTime("5m").sign(keypair.privateKey);
}

const siteId = crypto.randomUUID();
const stripePaths: string[] = [];
let sessionBody: Record<string, unknown> | null = null;

afterEach(() => vi.restoreAllMocks());

function mockProvider() {
  stripePaths.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.href === "https://pass.example.invalid/.well-known/jwks.json") {
      return new Response(JSON.stringify(JWKS), { headers: { "content-type": "application/json" } });
    }
    stripePaths.push(url.pathname);
    if (url.pathname === "/v1/account") return Response.json({ object: "account", id: "acct_direct" });
    if (url.pathname === "/v1/accounts/acct_direct") return Response.json({
      object: "account", id: "acct_direct", charges_enabled: true, payouts_enabled: true,
      details_submitted: true, capabilities: { card_payments: "active" },
      requirements: { currently_due: [], past_due: [], disabled_reason: null },
    });
    if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
      const params = new URLSearchParams(String(init.body ?? ""));
      const expiresAt = Number(params.get("expires_at"));
      sessionBody = {
        object: "checkout.session", id: "cs_direct",
        url: "https://checkout.stripe.com/c/pay/cs_direct",
        status: "open", payment_status: "unpaid", amount_total: 1200, currency: "usd",
        created: expiresAt - 1860, expires_at: expiresAt, livemode: false, payment_intent: null,
        metadata: { dinkus_attempt: params.get("metadata[dinkus_attempt]"), dinkus_binding: params.get("metadata[dinkus_binding]"), dinkus_site: params.get("metadata[dinkus_site]") },
        payment_method_types: ["card"],
      };
      expect(new Headers(init.headers).get("stripe-account")).toBeNull();
      return new Response(JSON.stringify(sessionBody), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/v1/checkout/sessions/cs_direct") {
      return new Response(JSON.stringify(sessionBody), { headers: { "content-type": "application/json" } });
    }
    return new Response("missing fixture", { status: 404 });
  });
}

async function fetchAs(path: string, init: RequestInit & { token?: string } = {}) {
  const url = `https://payments.example.invalid${path}`;
  const headers = new Headers(init.headers ?? {});
  const token = init.token ?? (await sign());
  if (token) headers.set("authorization", `Bearer ${token}`);
  headers.set("x-dinkus-site", siteId);
  return exports.default.fetch(new Request(url, { ...init, headers }), env);
}

test("self-hosted worker is healthy without any Connect platform configuration", async () => {
  const response = await exports.default.fetch("https://payments.example.invalid/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok", mode: "test" });
});

test("invalid issuer configuration fails closed with a clear code", () => {
  // The Worker constructs its authenticator from the configured issuer;
  // a non-HTTPS issuer is rejected with the coded error before any pass
  // can be trusted, and the Worker answers 503 invalid_identity_configuration.
  expect(() => createAccountAuthenticator({
    issuer: "http://pass.example.invalid", audience: AUDIENCE, jwksUrl: "https://pass.example.invalid/.well-known/jwks.json",
  })).toThrow("invalid_identity_configuration");
  expect(() => createAccountAuthenticator({
    issuer: "not a url", audience: AUDIENCE, jwksUrl: "https://pass.example.invalid/.well-known/jwks.json",
  })).toThrow("invalid_identity_configuration");
});

test("custom issuer passes verify; hosted-issuer and wrong-key passes are rejected", async () => {
  mockProvider();
  expect((await fetchAs("/v1/status")).status).toBe(200);
  expect((await fetchAs("/v1/status", { token: await sign(HOSTED_ISSUER) })).status).toBe(401);
  const other = await generateKeyPair("ES256");
  expect((await fetchAs("/v1/status", { token: await sign(ISSUER, other.privateKey) })).status).toBe(401);
});

test("direct stripe binds its own account, checks out, and wakes from a TEST webhook", async () => {
  mockProvider();
  const connected = await fetchAs("/v1/connect", { method: "POST" });
  expect(connected.status).toBe(200);
  const connectedBody = await connected.json() as { state: string; bindingRef: string };
  expect(connectedBody.state).toBe("ready");
  // No Connect platform account was ever created or linked.
  expect(stripePaths.filter(path => path.startsWith("/v2/core/"))).toEqual([]);

  const status = await fetchAs("/v1/status");
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ state: "ready", mode: "test" });

  const payment = {
    attemptId: "attempt-direct",
    bindingRef: connectedBody.bindingRef,
    lines: [{ catalogItemId: "sku-1", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "1200" } }],
    total: { currency: "USD", minor: "1200" },
    paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
    paymentMethods: ["card"],
  };
  const created = await fetchAs("/v1/checkout/session", {
    method: "POST", token: await checkoutSign(),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payment),
  });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ outcome: "open" });

  // The webhook carries no `account` field on a direct account's own events.
  const payload = JSON.stringify({
    id: "evt_direct", object: "event", type: "checkout.session.completed", livemode: false,
    data: { object: { ...sessionBody, metadata: { dinkus_attempt: "attempt-direct", dinkus_binding: connectedBody.bindingRef, dinkus_site: siteId } } },
  });
  const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload, secret: ["whsec", "synthetic", "fixture"].join("_"), cryptoProvider: Stripe.createSubtleCryptoProvider(),
  });
  const webhook = await exports.default.fetch(new Request("https://payments.example.invalid/v1/webhooks/stripe", {
    method: "POST", headers: { "stripe-signature": signature },
    body: payload,
  }), env);
  expect(webhook.status).toBe(200);
  expect(await webhook.json()).toEqual({ received: true });

  const wakes = await fetchAs(`/v1/checkout/wakes?bindingRef=${encodeURIComponent(connectedBody.bindingRef)}&limit=10`, { token: await checkoutSign() });
  expect(wakes.status).toBe(200);
  expect(await wakes.json()).toEqual([expect.objectContaining({
    eventId: "evt_direct", attemptId: "attempt-direct",
    bindingRef: connectedBody.bindingRef, deliveryGeneration: 1,
  })]);
});

test("the Connect-only provider-identity diagnostic fails closed in direct mode", async () => {
  mockProvider();
  const response = await fetchAs("/v1/connect/provider-identity");
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "diagnostic_unavailable" });
});
