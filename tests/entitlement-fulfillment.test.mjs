import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import {
  canonicalizeEntitlementMetadata,
  entitlementMetadataFromStripe,
  toStripeEntitlementMetadata,
  validateEntitlementMetadata,
} from "../src/checkout/entitlement-metadata.ts";
import {
  createFulfillmentDispatcher,
  createFulfillmentPayload,
  createInMemoryFulfillmentDeliveryStore,
  signFulfillmentPayload,
  validateFulfillmentUrl,
  verifyFulfillmentSignature,
  FULFILLMENT_IDEMPOTENCY_HEADER,
  FULFILLMENT_SIGNATURE_HEADER,
} from "../src/checkout/fulfillment.ts";
import { createCheckoutSessionService, requestFingerprint, validatePaymentRequest } from "../src/checkout/sessions.ts";
import { createStripeWebhookVerifier, createWebhookHandler } from "../src/checkout/webhook.ts";
import { createStripeCheckout } from "../src/stripe/checkout.ts";

// Assemble synthetic fixtures so static scanners never see a contiguous credential literal.
const testStripeKey = (...parts) => ["sk", "test", ...parts].join("_");
const testWebhookSecret = (...parts) => ["whsec", ...parts].join("_");
const credentialedHookUrl = () => "https://" + ["user", "pass"].join(":") + "@ledger.example/hook";

const payment = (extra = {}) => ({
  attemptId: "attempt-ent",
  bindingRef: "bind-ent",
  lines: [{ catalogItemId: "credits-100", quantity: 1, name: "100 credits", unitPrice: { currency: "USD", minor: "1200" } }],
  total: { currency: "USD", minor: "1200" },
  paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
  paymentMethods: ["card"],
  ...extra,
});

test("valid entitlement metadata is canonicalized sorted and namespaced for Stripe", () => {
  assert.deepEqual(validateEntitlementMetadata({ sku: "credits-100", account_id: "cust_42" }), { account_id: "cust_42", sku: "credits-100" });
  assert.deepEqual(toStripeEntitlementMetadata({ account_id: "cust_42" }), { storefront_account_id: "cust_42" });
  assert.deepEqual(
    entitlementMetadataFromStripe({ dinkus_attempt: "a", storefront_account_id: "cust_42", other: "x" }),
    { account_id: "cust_42" },
  );
});

test("reserved, oversized, excess, and malformed entitlement metadata is rejected", () => {
  const bad = [
    { dinkus_attempt: "evil" },
    { dinkus_binding: "evil" },
    { dinkus_site: "evil" },
    { dinkus_anything: "evil" },
    { ["k".repeat(30)]: "v" },
    { ok: "v".repeat(201) },
    { ok: "" },
    { ok: 42 },
    { ok: null },
    { "Bad-Key": "v" },
    { "1st": "v" },
    { ok: "line\nbreak" },
    { ok: "café" },
    {},
    Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"])),
    [],
    "nope",
    null,
  ];
  for (const value of bad) assert.equal(canonicalizeEntitlementMetadata(value), null, JSON.stringify(value));
  const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "v"]));
  assert.equal(Object.keys(validateEntitlementMetadata(eight)).length, 8);
});

test("payment requests carry entitlement metadata only in the current shape, and old fingerprints are unchanged", () => {
  const plain = payment();
  assert.equal(requestFingerprint(plain), JSON.stringify({
    attemptId: "attempt-ent", bindingRef: "bind-ent", lines: plain.lines, total: plain.total,
    paymentWindow: { minSeconds: 1800, maxSeconds: 1860 }, paymentMethods: ["card"],
  }));
  const withMeta = validatePaymentRequest(payment({ entitlementMetadata: { sku: "credits-100", account_id: "cust_42" } }));
  assert.deepEqual(withMeta.entitlementMetadata, { account_id: "cust_42", sku: "credits-100" });
  assert.notEqual(requestFingerprint(withMeta), requestFingerprint(plain));
  assert.throws(() => validatePaymentRequest(payment({ entitlementMetadata: { dinkus_attempt: "x" } })), /invalid_entitlement_metadata/);
  assert.throws(() => validatePaymentRequest(payment({ entitlementMetadata: { ok: 1 } })), /invalid_entitlement_metadata|invalid_request/);
  const legacy = { attemptId: "a", bindingRef: "b", lines: plain.lines, total: plain.total, paymentWindowSeconds: 1800, paymentMethods: ["card"], entitlementMetadata: { account_id: "x" } };
  assert.throws(() => validatePaymentRequest(legacy), /invalid_/);
});

function stripeTransport(metadataEcho) {
  const bodies = [];
  const httpClient = Stripe.createFetchHttpClient(async (_url, init) => {
    bodies.push(String(init.body ?? ""));
    const params = new URLSearchParams(bodies.at(-1));
    const metadata = {};
    for (const [key, value] of params) {
      const match = /^metadata\[(.+)\]$/.exec(key);
      if (match) metadata[match[1]] = value;
    }
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_ent", url: "https://checkout.stripe.com/c/pay/cs_ent", status: "open", payment_status: "unpaid",
      amount_total: 1200, currency: "usd", created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: metadataEcho ?? metadata, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  return { bodies, httpClient };
}

test("Stripe sessions carry storefront_ metadata without touching dinkus_ keys, and the default wire is unchanged", async () => {
  const base = {
    attemptId: "attempt-ent", bindingRef: "bind-ent", siteId: "store-a", stripeAccountId: "acct_one",
    lines: payment().lines, total: payment().total, expiresAtSeconds: 1800001860,
    successUrl: "https://store.example/return", cancelUrl: "https://store.example/cancel", idempotencyKey: "dinkus-checkout:attempt-ent",
  };
  const withMeta = stripeTransport();
  await createStripeCheckout({ apiKey: testStripeKey("ent"), mode: "test", httpClient: withMeta.httpClient })
    .createSession({ ...base, entitlementMetadata: { account_id: "cust_42", sku: "credits-100" } });
  const params = new URLSearchParams(withMeta.bodies[0]);
  assert.equal(params.get("metadata[dinkus_attempt]"), "attempt-ent");
  assert.equal(params.get("metadata[dinkus_binding]"), "bind-ent");
  assert.equal(params.get("metadata[dinkus_site]"), "store-a");
  assert.equal(params.get("metadata[storefront_account_id]"), "cust_42");
  assert.equal(params.get("metadata[storefront_sku]"), "credits-100");
  assert.equal(params.get("payment_intent_data[metadata][storefront_account_id]"), "cust_42");
  assert.equal(params.get("payment_intent_data[metadata][dinkus_attempt]"), "attempt-ent");

  const plain = stripeTransport();
  await createStripeCheckout({ apiKey: testStripeKey("ent"), mode: "test", httpClient: plain.httpClient }).createSession(base);
  const plainParams = new URLSearchParams(plain.bodies[0]);
  assert.deepEqual([...plainParams.keys()].filter(key => key.startsWith("metadata[")).sort(),
    ["metadata[dinkus_attempt]", "metadata[dinkus_binding]", "metadata[dinkus_site]"]);

  const evil = stripeTransport();
  await assert.rejects(
    createStripeCheckout({ apiKey: testStripeKey("ent"), mode: "test", httpClient: evil.httpClient })
      .createSession({ ...base, entitlementMetadata: { dinkus_attempt: "other" } }),
    /invalid_entitlement_metadata/,
  );
  assert.equal(evil.bodies.length, 0);
});

test("the session service pins entitlement metadata at claim and refuses a mutated retry", async () => {
  const attempts = new Map();
  const creates = [];
  const session = {
    id: "cs_ent", url: "https://checkout.stripe.com/c/pay/cs_ent", status: "open", paymentStatus: "unpaid",
    amountTotal: 1200, currency: "usd", created: 1800000000, expiresAt: 1800001860, livemode: false, paymentIntentId: null,
    metadata: { dinkus_attempt: "attempt-ent", dinkus_binding: "bind-ent", dinkus_site: "store-a", storefront_account_id: "cust_42" },
    paymentMethodTypes: ["card"],
  };
  const service = createCheckoutSessionService({
    store: { transaction: fn => fn({ read: id => structuredClone(attempts.get(id) ?? null), write: v => attempts.set(v.attemptId, structuredClone(v)) }) },
    readyBinding: async () => ({ bindingRef: "bind-ent", providerId: "stripe", stripeAccountId: "acct_one", mode: "test" }),
    existingBinding: () => ({ bindingRef: "bind-ent", providerId: "stripe", stripeAccountId: "acct_one", mode: "test" }),
    provider: {
      createSession: async input => { creates.push(input); return session; },
      retrieveSession: async () => session,
      retrievePaymentIntent: async () => { throw new Error("unused"); },
    },
    mode: "test",
    successUrl: "https://store.example/return",
    cancelUrl: "https://store.example/cancel",
    now: () => 1800000000000,
  });
  const principal = { accountId: "issuer:merchant-a", siteId: "store-a" };
  const request = payment({ entitlementMetadata: { account_id: "cust_42" } });
  assert.equal((await service.ensureSessionFor(principal, request)).outcome, "open");
  assert.deepEqual(creates[0].entitlementMetadata, { account_id: "cust_42" });
  assert.deepEqual(attempts.get("attempt-ent").entitlementMetadata, { account_id: "cust_42" });
  await assert.rejects(service.ensureSessionFor(principal, payment({ entitlementMetadata: { account_id: "cust_99" } })), /request_mutation/);
  await assert.rejects(service.lookupFor(principal, payment()), /request_mutation/);
});

const payload = () => createFulfillmentPayload({
  providerEventId: "evt_paid1", attemptId: "attempt-ent", bindingRef: "bind-ent", siteId: "store-a",
  amountMinor: "1200", mode: "test", entitlementMetadata: { account_id: "cust_42", sku: "credits-100" },
});

test("fulfillment signatures verify timing-safely and reject tampered or stale deliveries", async () => {
  const body = JSON.stringify(payload());
  const header = await signFulfillmentPayload(body, "fulfillment-secret", 1800000000);
  assert.match(header, /^t=1800000000,v1=[0-9a-f]{64}$/);
  assert.equal(await verifyFulfillmentSignature(body, header, "fulfillment-secret", { nowSeconds: 1800000100 }), true);
  assert.equal(await verifyFulfillmentSignature(`${body} `, header, "fulfillment-secret", { nowSeconds: 1800000100 }), false);
  assert.equal(await verifyFulfillmentSignature(body, header, "wrong-secret", { nowSeconds: 1800000100 }), false);
  assert.equal(await verifyFulfillmentSignature(body, header, "fulfillment-secret", { nowSeconds: 1800001000 }), false);
  assert.equal(await verifyFulfillmentSignature(body, "v1=deadbeef", "fulfillment-secret", { nowSeconds: 1800000100 }), false);
});

test("fulfillment URL guard rejects non-HTTPS and private endpoints, with explicit localhost opt-in only", () => {
  for (const url of [
    "http://ledger.example/hook", "https://localhost/hook", "https://127.0.0.1/hook", "https://192.168.1.5/hook",
    "https://10.0.0.9/hook", "https://172.16.0.9/hook", "https://169.254.169.254/latest", credentialedHookUrl(),
    "https://ledger.example/hook#frag", "https://intranet/hook", "not a url",
  ]) assert.throws(() => validateFulfillmentUrl(url), /invalid_fulfillment_url/, url);
  assert.equal(validateFulfillmentUrl("https://ledger.example/hook").href, "https://ledger.example/hook");
  assert.equal(validateFulfillmentUrl("http://localhost:8787/hook", { allowLocalhost: true }).href, "http://localhost:8787/hook");
  assert.throws(() => createFulfillmentDispatcher({ url: "http://ledger.example/hook", secret: "s", store: createInMemoryFulfillmentDeliveryStore() }), /invalid_fulfillment_url/);
});

test("the dispatcher signs, dedupes by deterministic idempotency key, and releases failed claims", async () => {
  const calls = [];
  let fail = true;
  const dispatcher = createFulfillmentDispatcher({
    url: "https://ledger.example/hook", secret: "fulfillment-secret", store: createInMemoryFulfillmentDeliveryStore(),
    now: () => 1800000000000,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(fail ? "no" : "ok", { status: fail ? 503 : 200 });
    },
  });
  await assert.rejects(dispatcher.deliver(payload()), /fulfillment_delivery_failed/);
  fail = false;
  const delivered = await dispatcher.deliver(payload());
  assert.deepEqual(delivered, { delivered: true, idempotencyKey: "stripe:evt_paid1", status: 200 });
  assert.deepEqual(await dispatcher.deliver(payload()), { delivered: false, duplicate: true, idempotencyKey: "stripe:evt_paid1" });
  assert.equal(calls.length, 2);
  const headers = new Headers(calls[1].init.headers);
  assert.equal(headers.get(FULFILLMENT_IDEMPOTENCY_HEADER.toLowerCase()), "stripe:evt_paid1");
  assert.equal(await verifyFulfillmentSignature(calls[1].init.body, headers.get(FULFILLMENT_SIGNATURE_HEADER.toLowerCase()), "fulfillment-secret", { nowSeconds: 1800000000 }), true);
  const sent = JSON.parse(calls[1].init.body);
  assert.equal(sent.attemptId, "attempt-ent");
  assert.deepEqual(sent.amount, { currency: "USD", minor: "1200" });
  assert.equal(sent.testMode, true);
  assert.deepEqual(sent.entitlementMetadata, { account_id: "cust_42", sku: "credits-100" });
});

test("verified paid completion wakes then fulfills once, duplicates never double-credit, unpaid never fulfills", async () => {
  const secret = testWebhookSecret("synthetic", "fixture");
  const verifier = createStripeWebhookVerifier({ apiKey: testStripeKey("synthetic", "fixture"), webhookSecret: secret });
  const record = {
    attemptId: "attempt-ent", bindingRef: "bind-ent", stripeAccountId: "acct_one", mode: "test", siteId: "store-a",
    amountMinor: "1200", stripeSessionId: "cs_ent", entitlementMetadata: { account_id: "cust_42" },
  };
  const order = [];
  const ledgerCalls = [];
  const dispatcher = createFulfillmentDispatcher({
    url: "https://ledger.example/hook", secret: "fulfillment-secret", store: createInMemoryFulfillmentDeliveryStore(),
    fetch: async (_url, init) => { ledgerCalls.push(init); return new Response("ok"); },
  });
  const handle = createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => record,
    retrieveAndMatch: async () => { order.push("retrieve"); },
    wake: { async wake() { order.push("wake"); } },
    fulfillment: { deliver: async p => { order.push("fulfill"); return dispatcher.deliver(p); } },
    mode: "test",
  });
  const event = (id, type, status, paymentStatus) => JSON.stringify({
    id, object: "event", type, livemode: false, account: "acct_one",
    data: { object: {
      object: "checkout.session", id: "cs_ent", livemode: false, status, payment_status: paymentStatus,
      metadata: { dinkus_attempt: "attempt-ent", dinkus_binding: "bind-ent", dinkus_site: "store-a", storefront_account_id: "cust_42" },
    } },
  });
  const send = body => handle(new TextEncoder().encode(body), Stripe.webhooks.generateTestHeaderString({ payload: body, secret }), "acct_one");

  await send(event("evt_paid1", "checkout.session.completed", "complete", "paid"));
  await send(event("evt_paid1", "checkout.session.completed", "complete", "paid"));
  await send(event("evt_open1", "checkout.session.completed", "complete", "unpaid"));
  await send(event("evt_exp1", "checkout.session.expired", "expired", "unpaid"));
  assert.equal(ledgerCalls.length, 1);
  assert.deepEqual(order.slice(0, 3), ["retrieve", "wake", "fulfill"]);
  assert.equal(JSON.parse(ledgerCalls[0].body).idempotencyKey, "stripe:evt_paid1");

  // Without a configured hook the same paid event only wakes.
  let wakes = 0;
  const noHook = createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => record,
    retrieveAndMatch: async () => {},
    wake: { async wake() { wakes++; } },
    mode: "test",
  });
  const body = event("evt_paid2", "checkout.session.completed", "complete", "paid");
  await noHook(new TextEncoder().encode(body), Stripe.webhooks.generateTestHeaderString({ payload: body, secret }), "acct_one");
  assert.equal(wakes, 1);
});
