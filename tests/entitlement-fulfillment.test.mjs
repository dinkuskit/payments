import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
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
  createSiteBoundFulfillmentPort,
  createSqlFulfillmentDeliveryStore,
  FulfillmentError,
  signFulfillmentPayload,
  validateFulfillmentUrl,
  verifyFulfillmentSignature,
  FULFILLMENT_CLAIM_LEASE_MS,
  FULFILLMENT_IDEMPOTENCY_HEADER,
  FULFILLMENT_SIGNATURE_HEADER,
} from "../src/checkout/fulfillment.ts";
import { createCheckoutSessionService, requestFingerprint, validatePaymentRequest } from "../src/checkout/sessions.ts";
import { createStripeWebhookVerifier, createWebhookHandler } from "../src/checkout/webhook.ts";
import { createHostedHandler } from "../src/hosted/http.ts";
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
    url: "https://ledger.example/hook", secret: "fulfillment-secret", siteId: "store-a", store: createInMemoryFulfillmentDeliveryStore(),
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

test("verified paid completion wakes, confirms, then fulfills once; repeats and unpaid events send nothing more", async () => {
  const secret = testWebhookSecret("synthetic", "fixture");
  const verifier = createStripeWebhookVerifier({ apiKey: testStripeKey("synthetic", "fixture"), webhookSecret: secret });
  const record = {
    attemptId: "attempt-ent", bindingRef: "bind-ent", stripeAccountId: "acct_one", mode: "test", siteId: "store-a",
    amountMinor: "1200", stripeSessionId: "cs_ent", entitlementMetadata: { account_id: "cust_42" },
  };
  const order = [];
  const ledgerCalls = [];
  const dispatcher = createFulfillmentDispatcher({
    url: "https://ledger.example/hook", secret: "fulfillment-secret", siteId: "store-a", store: createInMemoryFulfillmentDeliveryStore(),
    fetch: async (_url, init) => { ledgerCalls.push(init); return new Response("ok"); },
  });
  const handle = createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => record,
    retrieveAndMatch: async () => { order.push("retrieve"); },
    confirmPaid: async () => { order.push("confirm"); return true; },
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
  assert.deepEqual(order.slice(0, 4), ["retrieve", "wake", "confirm", "fulfill"]);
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

const payloadForSite = (siteId, providerEventId) => createFulfillmentPayload({
  providerEventId, attemptId: "attempt-ent", bindingRef: "bind-ent", siteId,
  amountMinor: "1200", mode: "test", entitlementMetadata: { account_id: "cust_42" },
});

test("fulfillment is bound to the opted-in site before claiming, signing, or sending, including after authorization is withdrawn", async () => {
  const calls = [];
  let authorized = true;
  const store = createInMemoryFulfillmentDeliveryStore();
  const dispatcher = createFulfillmentDispatcher({
    url: "https://ledger.example/hook", secret: "fulfillment-secret", siteId: "store-a",
    authorizeSite: () => authorized, store, now: () => 1800000000000,
    fetch: async (url, init) => { calls.push({ url, init }); return new Response("ok"); },
  });
  // Store B's paid event is refused with zero requests to store A's endpoint.
  await assert.rejects(dispatcher.deliver(payloadForSite("store-b", "evt_siteb1")), /fulfillment_site_not_authorized/);
  assert.equal(calls.length, 0);
  // The refusal happened before claiming: the key was never claimed.
  assert.deepEqual(await store.claim("stripe:evt_siteb1", "probe-token", 1800000000000, FULFILLMENT_CLAIM_LEASE_MS), { state: "claimed" });
  // Store A's event is delivered with a valid signature.
  assert.equal((await dispatcher.deliver(payloadForSite("store-a", "evt_sitea1"))).delivered, true);
  assert.equal(calls.length, 1);
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get(FULFILLMENT_IDEMPOTENCY_HEADER.toLowerCase()), "stripe:evt_sitea1");
  assert.equal(await verifyFulfillmentSignature(calls[0].init.body, headers.get(FULFILLMENT_SIGNATURE_HEADER.toLowerCase()), "fulfillment-secret", { nowSeconds: 1800000000 }), true);
  assert.equal(JSON.parse(calls[0].init.body).siteId, "store-a");
  // A retry after store A's authorization is withdrawn sends nothing.
  authorized = false;
  await assert.rejects(dispatcher.deliver(payloadForSite("store-a", "evt_sitea2")), /fulfillment_site_not_authorized/);
  assert.equal(calls.length, 1);
  // The site-bound port keeps other stores wake-only: zero requests, no error.
  authorized = true;
  const port = createSiteBoundFulfillmentPort(dispatcher, "store-a");
  assert.equal(await port.deliver(payloadForSite("store-b", "evt_siteb2")), undefined);
  assert.equal(calls.length, 1);
  assert.equal((await port.deliver(payloadForSite("store-a", "evt_sitea3"))).delivered, true);
  assert.equal(calls.length, 2);
});

test("an unfinished claim blocks retryably inside its lease, then is taken over under the same idempotency key", async () => {
  const store = createInMemoryFulfillmentDeliveryStore();
  const t0 = 1800000000000;
  let clock = t0;
  const calls = [];
  // A crashed Worker: the claim committed, complete and release never ran.
  assert.deepEqual(await store.claim("stripe:evt_paid1", "crashed-token", t0, FULFILLMENT_CLAIM_LEASE_MS), { state: "claimed" });
  const dispatcher = createFulfillmentDispatcher({
    url: "https://ledger.example/hook", secret: "fulfillment-secret", siteId: "store-a", store,
    now: () => clock, newClaimToken: () => "retry-token",
    fetch: async (_url, init) => { calls.push(init); return new Response("ok"); },
  });
  // Inside the lease the retry fails retryably instead of claiming success.
  clock = t0 + 1000;
  await assert.rejects(dispatcher.deliver(payload()), /fulfillment_in_flight/);
  assert.equal(calls.length, 0);
  // After the lease lapses the retry takes the claim over and delivers.
  clock = t0 + FULFILLMENT_CLAIM_LEASE_MS;
  assert.deepEqual(await dispatcher.deliver(payload()), { delivered: true, idempotencyKey: "stripe:evt_paid1", status: 200 });
  assert.equal(calls.length, 1);
  assert.equal(new Headers(calls[0].headers).get(FULFILLMENT_IDEMPOTENCY_HEADER.toLowerCase()), "stripe:evt_paid1");
  // A completed delivery is final: later repeats are clean duplicates.
  assert.deepEqual(await dispatcher.deliver(payload()), { delivered: false, duplicate: true, idempotencyKey: "stripe:evt_paid1" });
  assert.equal(calls.length, 1);
});

test("a stale claim token cannot release or complete a newer claim", async () => {
  const store = createInMemoryFulfillmentDeliveryStore();
  const t0 = 1800000000000, lease = FULFILLMENT_CLAIM_LEASE_MS, key = "stripe:evt_paid1";
  assert.deepEqual(await store.claim(key, "old-token", t0, lease), { state: "claimed" });
  assert.deepEqual(await store.claim(key, "new-token", t0 + lease, lease), { state: "claimed" });
  await store.release(key, "old-token");
  assert.deepEqual(await store.claim(key, "third-token", t0 + lease + 1, lease), { state: "in_flight" });
  await store.complete(key, "old-token");
  assert.deepEqual(await store.claim(key, "third-token", t0 + lease + 2, lease), { state: "in_flight" });
  await store.complete(key, "new-token");
  assert.deepEqual(await store.claim(key, "third-token", t0 + lease + 3, lease), { state: "already_delivered" });
});

function sqlDeliveryStore() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE fulfillment_deliveries (idempotency_key TEXT PRIMARY KEY, claim_token TEXT, claimed_at INTEGER NOT NULL, delivered_at INTEGER)");
  const sql = {
    exec(query, ...binds) {
      const statement = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = statement.all(...binds);
        return { rowsWritten: 0, toArray: () => rows };
      }
      return { rowsWritten: Number(statement.run(...binds).changes), toArray: () => [] };
    },
  };
  return { db, store: createSqlFulfillmentDeliveryStore(sql) };
}

test("the durable SQL claim store recovers a crashed Worker's unfinished row and fences stale tokens", async () => {
  const { db, store } = sqlDeliveryStore();
  const t0 = 1800000000000, lease = FULFILLMENT_CLAIM_LEASE_MS, key = "stripe:evt_paid1";
  // Crash after INSERT OR IGNORE commits, before complete or release.
  assert.deepEqual(await store.claim(key, "crashed-token", t0, lease), { state: "claimed" });
  const row = () => db.prepare("SELECT claim_token AS token, claimed_at AS claimedAt, delivered_at AS deliveredAt FROM fulfillment_deliveries WHERE idempotency_key=?").get(key);
  assert.equal(row().deliveredAt, null);
  // A fresh retry inside the lease sees in_flight, never a false duplicate.
  assert.deepEqual(await store.claim(key, "retry-token", t0 + 1000, lease), { state: "in_flight" });
  // After the lease the conditional UPDATE hands the row to the fresh token.
  assert.deepEqual(await store.claim(key, "retry-token", t0 + lease, lease), { state: "claimed" });
  assert.equal(row().token, "retry-token");
  assert.equal(row().claimedAt, t0 + lease);
  // The crashed Worker's token can no longer release or complete the row.
  await store.release(key, "crashed-token");
  assert.equal(row().token, "retry-token");
  await store.complete(key, "crashed-token");
  assert.equal(row().deliveredAt, null);
  await store.complete(key, "retry-token");
  assert.equal(typeof row().deliveredAt, "number");
  assert.deepEqual(await store.claim(key, "later-token", t0 + lease + 1, lease), { state: "already_delivered" });
  db.close();
});

test("confirmPaid proves paid only from a succeeded PaymentIntent, not the session snapshot", async () => {
  const attempts = new Map();
  let session = {
    id: "cs_ent", url: "https://checkout.stripe.com/c/pay/cs_ent", status: "open", paymentStatus: "unpaid",
    amountTotal: 1200, currency: "usd", created: 1800000000, expiresAt: 1800001860, livemode: false, paymentIntentId: null,
    metadata: { dinkus_attempt: "attempt-ent", dinkus_binding: "bind-ent", dinkus_site: "store-a", storefront_account_id: "cust_42" },
    paymentMethodTypes: ["card"],
  };
  let intentStatus = "processing", intentFails = false;
  const service = createCheckoutSessionService({
    store: { transaction: fn => fn({ read: id => structuredClone(attempts.get(id) ?? null), write: v => attempts.set(v.attemptId, structuredClone(v)) }) },
    readyBinding: async () => ({ bindingRef: "bind-ent", providerId: "stripe", stripeAccountId: "acct_one", mode: "test" }),
    existingBinding: () => ({ bindingRef: "bind-ent", providerId: "stripe", stripeAccountId: "acct_one", mode: "test" }),
    provider: {
      createSession: async () => session,
      retrieveSession: async () => session,
      retrievePaymentIntent: async () => {
        if (intentFails) throw new Error("stripe_unavailable");
        return { id: "pi_ent", status: intentStatus, amount: 1200, currency: "usd", latestCharge: { state: "known", status: "succeeded" } };
      },
    },
    mode: "test",
    successUrl: "https://store.example/return",
    cancelUrl: "https://store.example/cancel",
    now: () => 1800000000000,
  });
  const principal = { accountId: "issuer:merchant-a", siteId: "store-a" };
  await service.ensureSessionFor(principal, payment({ entitlementMetadata: { account_id: "cust_42" } }));
  // The webhook snapshot now says complete/paid; the PaymentIntent decides.
  session = { ...session, status: "complete", paymentStatus: "paid", paymentIntentId: "pi_ent" };
  assert.equal(await service.confirmPaid(service.readAttempt("attempt-ent")), false);
  intentFails = true;
  assert.equal(await service.confirmPaid(service.readAttempt("attempt-ent")), false);
  intentFails = false;
  intentStatus = "succeeded";
  assert.equal(await service.confirmPaid(service.readAttempt("attempt-ent")), true);
});

test("a complete/paid event whose authoritative check cannot confirm payment sends nothing and stays retryable", async () => {
  const secret = testWebhookSecret("synthetic", "fixture");
  const verifier = createStripeWebhookVerifier({ apiKey: testStripeKey("synthetic", "fixture"), webhookSecret: secret });
  const record = {
    attemptId: "attempt-ent", bindingRef: "bind-ent", stripeAccountId: "acct_one", mode: "test", siteId: "store-a",
    amountMinor: "1200", stripeSessionId: "cs_ent", entitlementMetadata: { account_id: "cust_42" },
  };
  const ledgerCalls = [];
  let wakes = 0, confirmed = false;
  const dispatcher = createFulfillmentDispatcher({
    url: "https://ledger.example/hook", secret: "fulfillment-secret", siteId: "store-a", store: createInMemoryFulfillmentDeliveryStore(),
    fetch: async (_url, init) => { ledgerCalls.push(init); return new Response("ok"); },
  });
  const handle = createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => record,
    retrieveAndMatch: async () => {},
    confirmPaid: async () => confirmed,
    wake: { async wake() { wakes++; } },
    fulfillment: dispatcher,
    mode: "test",
  });
  const body = JSON.stringify({
    id: "evt_paid7", object: "event", type: "checkout.session.completed", livemode: false, account: "acct_one",
    data: { object: {
      object: "checkout.session", id: "cs_ent", livemode: false, status: "complete", payment_status: "paid",
      metadata: { dinkus_attempt: "attempt-ent", dinkus_binding: "bind-ent", dinkus_site: "store-a", storefront_account_id: "cust_42" },
    } },
  });
  const send = () => handle(new TextEncoder().encode(body), Stripe.webhooks.generateTestHeaderString({ payload: body, secret }), "acct_one");
  // Still processing or unavailable upstream: zero fulfillment requests.
  await assert.rejects(send(), /payment_not_confirmed/);
  assert.equal(ledgerCalls.length, 0);
  assert.equal(wakes, 1);
  // Once the authoritative check confirms payment, the retry delivers.
  confirmed = true;
  await send();
  assert.equal(ledgerCalls.length, 1);
  // Fulfillment without an authoritative check wired fails closed too.
  const noConfirm = createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => record,
    retrieveAndMatch: async () => {},
    wake: { async wake() {} },
    fulfillment: dispatcher,
    mode: "test",
  });
  const other = body.replace("evt_paid7", "evt_paid8");
  await assert.rejects(
    noConfirm(new TextEncoder().encode(other), Stripe.webhooks.generateTestHeaderString({ payload: other, secret }), "acct_one"),
    /payment_not_confirmed/,
  );
  assert.equal(ledgerCalls.length, 1);
});

test("a paid event for a store that did not opt in only wakes and sends nothing to the opted-in endpoint", async () => {
  const secret = testWebhookSecret("synthetic", "fixture");
  const verifier = createStripeWebhookVerifier({ apiKey: testStripeKey("synthetic", "fixture"), webhookSecret: secret });
  const recordB = {
    attemptId: "attempt-ent", bindingRef: "bind-ent", stripeAccountId: "acct_one", mode: "test", siteId: "store-b",
    amountMinor: "1200", stripeSessionId: "cs_ent", entitlementMetadata: { account_id: "cust_42" },
  };
  const ledgerCalls = [];
  let wakes = 0;
  const dispatcher = createFulfillmentDispatcher({
    url: "https://ledger.example/hook", secret: "fulfillment-secret", siteId: "store-a", store: createInMemoryFulfillmentDeliveryStore(),
    fetch: async (_url, init) => { ledgerCalls.push(init); return new Response("ok"); },
  });
  const handle = createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => recordB,
    retrieveAndMatch: async () => {},
    confirmPaid: async () => true,
    wake: { async wake() { wakes++; } },
    fulfillment: createSiteBoundFulfillmentPort(dispatcher, "store-a"),
    mode: "test",
  });
  const body = JSON.stringify({
    id: "evt_paid9", object: "event", type: "checkout.session.completed", livemode: false, account: "acct_one",
    data: { object: {
      object: "checkout.session", id: "cs_ent", livemode: false, status: "complete", payment_status: "paid",
      metadata: { dinkus_attempt: "attempt-ent", dinkus_binding: "bind-ent", dinkus_site: "store-b", storefront_account_id: "cust_42" },
    } },
  });
  await handle(new TextEncoder().encode(body), Stripe.webhooks.generateTestHeaderString({ payload: body, secret }), "acct_one");
  assert.equal(wakes, 1);
  assert.equal(ledgerCalls.length, 0);
});

test("HTTP answers 503, not success, while fulfillment is in flight or payment is unconfirmed", async () => {
  let failure = "fulfillment_in_flight";
  const handle = createHostedHandler({
    authenticate: async () => { throw new Error("unused"); },
    service: () => { throw new Error("unused"); },
    webhook: async () => { throw new FulfillmentError(failure); },
  });
  const request = () => handle(new Request("https://service.invalid/v1/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": "t=1,v1=fixture", "stripe-account": "acct_one" },
    body: "{}",
  }));
  const inFlight = await request();
  assert.equal(inFlight.status, 503);
  assert.deepEqual(await inFlight.json(), { error: "fulfillment_in_flight" });
  failure = "payment_not_confirmed";
  const unconfirmed = await request();
  assert.equal(unconfirmed.status, 503);
  assert.deepEqual(await unconfirmed.json(), { error: "payment_not_confirmed" });
});
