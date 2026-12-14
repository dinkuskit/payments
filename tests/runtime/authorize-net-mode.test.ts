import { env, runInDurableObject } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, expect, test, vi } from "vitest";
import worker from "../../src/cloudflare/worker";

const service = "https://payments.example.invalid";
const issuer = "https://accounts.example.invalid";
const audience = "payments-runtime";
const live = {
  PAYMENT_PROVIDER: "authorize_net",
  AUTHORIZE_NET_MODE: "live",
  AUTHORIZE_NET_API_LOGIN_ID: "fixture-login",
  AUTHORIZE_NET_TRANSACTION_KEY: "fixture-transaction",
  AUTHORIZE_NET_SIGNATURE_KEY: "fixture-signature",
  AUTHORIZE_NET_MERCHANT_ID: "fixture-merchant",
};

// Wrangler generates literal types from local defaults; simulate a different deployment.
function configured(overrides: Record<string, unknown> = {}): Env {
  return { ...env, ...live, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: audience,
    ACCOUNT_JWKS_URL: `${issuer}/jwks`, ...overrides } as unknown as Env;
}

afterEach(() => vi.restoreAllMocks());

test("invalid mode and incomplete live bindings refuse all entry points before authentication or transport", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected_fetch"));
  for (const overrides of [
    { AUTHORIZE_NET_MODE: "LIVE" }, { AUTHORIZE_NET_MODE: "" }, { AUTHORIZE_NET_MODE: "production" },
    { AUTHORIZE_NET_API_LOGIN_ID: undefined }, { AUTHORIZE_NET_TRANSACTION_KEY: " " },
    { AUTHORIZE_NET_SIGNATURE_KEY: "" }, { AUTHORIZE_NET_MERCHANT_ID: undefined },
    { PAYMENT_PROVIDER: "unknown" },
  ]) {
    for (const path of ["/health", "/v1/status", "/v1/checkout/session", "/v1/checkout/lookup",
      `/v1/pay/authorize-net/store/${"a".repeat(32)}.attempt`, "/v1/webhooks/authorize-net/store"]) {
      const method = path.includes("/checkout/") || path.includes("/webhooks/") ? "POST" : "GET";
      const response = await worker.fetch(new Request(service + path, { method }), configured(overrides));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "payments_service_unconfigured" });
    }
  }
  expect(network).not.toHaveBeenCalled();
});

test("sandbox defaults and the legacy alias report TEST; Authorize.net mode never enables Stripe live", async () => {
  for (const overrides of [{ AUTHORIZE_NET_MODE: undefined }, { AUTHORIZE_NET_MODE: "sandbox" },
    { AUTHORIZE_NET_MODE: "test" }, { PAYMENT_PROVIDER: "stripe" }]) {
    const response = await worker.fetch(new Request(`${service}/health`), configured(overrides));
    expect(await response.json()).toEqual({ status: "ok", mode: "test" });
  }
});

test("live checkout, form, signed notification, lookup and wake acknowledgement stay in the live object", async () => {
  const siteId = crypto.randomUUID();
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...await exportJWK(publicKey), kid: "fixture", alg: "ES256", use: "sig" };
  const pass = await new SignJWT({ site_id: siteId, site_origin: "https://store.example.invalid", scope: "payments:admin payments:checkout" })
    .setProtectedHeader({ alg: "ES256", kid: "fixture" }).setIssuer(issuer).setAudience(audience)
    .setSubject("fixture-owner").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const calls: string[] = [];
  let invoice = "";
  // Intercept every fetch, including unexpected URLs. Never delegate to the network.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    calls.push(request.url);
    if (request.url !== "https://api.authorize.net/xml/v1/request.api" || request.redirect !== "manual") throw new Error("unexpected_fetch");
    const body = await request.json() as {
      getHostedPaymentPageRequest?: { refId: string };
      getTransactionDetailsRequest?: { transId: string };
    };
    if (body.getHostedPaymentPageRequest) {
      invoice = body.getHostedPaymentPageRequest.refId;
      return Response.json({ token: "fixture-form" });
    }
    return Response.json({ transaction: { transId: body.getTransactionDetailsRequest?.transId, responseCode: 1,
      transactionStatus: "settledSuccessfully", authAmount: "12.00", order: { invoiceNumber: invoice } } });
  });
  const config = configured();
  const call = (path: string, body?: unknown) => worker.fetch(new Request(service + path, {
    method: body !== undefined || path === "/v1/connect" ? "POST" : "GET",
    headers: { authorization: `Bearer ${pass}`, "x-dinkus-site": siteId }, body: JSON.stringify(body),
  }), config);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["live", siteId]));
  const saved = await runInDurableObject(stub, instance => {
    const bindings = (instance as unknown as { env: Record<string, unknown> }).env;
    const original = Object.fromEntries(Object.keys(live).map(key => [key, bindings[key]]));
    Object.assign(bindings, live);
    return original;
  });
  try {
    expect(await (await call("/health")).json()).toEqual({ status: "ok", mode: "live" });
    const connected = await (await call("/v1/connect")).json<{ bindingRef: string }>();
    expect(connected).toMatchObject({ state: "ready", mode: "live" });
    const { bindingRef } = connected;
    expect(await (await call(`/v1/checkout-binding?bindingRef=${bindingRef}`)).json()).toEqual({
      providerId: "authorize_net", mode: "live", bindingRef, authorizeNetMerchantId: "fixture-merchant",
    });
    const total = { currency: "USD", minor: "1200" };
    const payment = { attemptId: "attempt-one", bindingRef, total, paymentMethods: ["card"],
      paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
      lines: [{ catalogItemId: "sku", quantity: 1, name: "Item", unitPrice: total }] };
    expect((await call("/v1/checkout/session", { ...payment, mode: "test" })).status).toBe(400);
    expect(calls).toHaveLength(0);
    const opened = await (await call("/v1/checkout/session", payment)).json<{ session: { redirectUrl: string } }>();
    expect(opened).toMatchObject({ outcome: "open" });
    const page = await worker.fetch(new Request(opened.session.redirectUrl), config);
    expect(page.headers.get("content-security-policy")).toContain("form-action https://accept.authorize.net;");
    expect(await page.text()).toContain('<form method="post" action="https://accept.authorize.net/payment/payment">');
    const sandbox = configured({ AUTHORIZE_NET_MODE: undefined });
    expect((await worker.fetch(new Request(opened.session.redirectUrl), sandbox)).status).toBe(404);

    const notificationId = crypto.randomUUID();
    const payload = JSON.stringify({ notificationId, payload: { entityName: "transaction", id: "101", merchantReferenceId: invoice } });
    const notify = async (secret: string) => {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
      const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
      const signature = `sha512=${[...digest].map(byte => byte.toString(16).padStart(2, "0")).join("")}`;
      return worker.fetch(new Request(`${service}/v1/webhooks/authorize-net/${siteId}`, {
        method: "POST", body: payload, headers: { "x-anet-signature": signature, "x-anet-notification-id": notificationId },
      }), config);
    };
    const wakes = `/v1/checkout/wakes?bindingRef=${bindingRef}`;
    expect((await notify("wrong-key")).status).toBe(400);
    expect(await (await call(wakes)).json()).toEqual([]);
    expect((await notify(live.AUTHORIZE_NET_SIGNATURE_KEY)).status).toBe(200);
    expect(calls).toHaveLength(1);
    const notices = await (await call(wakes)).json<unknown[]>();
    expect(notices).toHaveLength(1);
    expect(await (await call("/v1/checkout/lookup", payment)).json()).toMatchObject({ outcome: "paid", paymentId: "101" });
    expect(await (await call("/v1/checkout/wakes/ack", notices[0])).json()).toEqual({ acknowledged: true });
    expect(await (await call(wakes)).json()).toEqual([]);
    const status = await (await call("/v1/status")).json();
    expect(status).toMatchObject({ mode: "live", connectionEvidence: { mode: "live", provider: "authorize_net", result: "unsupported" } });
    expect(status).not.toHaveProperty("testOrder");
    expect(calls).toEqual(Array(2).fill("https://api.authorize.net/xml/v1/request.api"));
  } finally {
    await runInDurableObject(stub, instance => {
      Object.assign((instance as unknown as { env: Record<string, unknown> }).env, saved);
    });
  }
});
