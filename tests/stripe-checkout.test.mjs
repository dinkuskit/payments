import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import { storeReturnPages } from "../src/checkout/return-pages.ts";
import { NotCreatedError, createCheckoutSessionService, requestFingerprint, STRIPE_MIN_EXPIRES_AT_SECONDS } from "../src/checkout/sessions.ts";
import { createStripeCheckout, TEST_MODE_CARD_MESSAGE } from "../src/stripe/checkout.ts";

test("storeReturnPages builds /checkout/success and /checkout from principal.siteOrigin across providers", () => {
  const principal = { accountId: "issuer:merchant-a", siteId: "store-a", siteOrigin: "https://store.example.invalid" };
  assert.deepEqual(storeReturnPages(principal, "stripe"), {
    successUrl: "https://store.example.invalid/checkout/success?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://store.example.invalid/checkout",
  });
  assert.deepEqual(storeReturnPages(principal, "authorize_net"), {
    successUrl: "https://store.example.invalid/checkout/success",
    cancelUrl: "https://store.example.invalid/checkout",
  });
  assert.throws(
    () => storeReturnPages({ accountId: "issuer:merchant-a", siteId: "store-a" }, "stripe"),
    /store_origin_missing/,
  );
});

test("official Stripe checkout transport pins idempotency, connected account, card, and expires_at", async () => {
  const calls = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: new Headers(init.headers), body: String(init.body ?? "") });
    const path = new URL(url).pathname;
    if (path === "/v1/checkout/sessions" && init.method === "POST") {
      return new Response(JSON.stringify({
        object: "checkout.session",
        id: "cs_fixture",
        url: "https://checkout.stripe.com/c/pay/cs_fixture",
        status: "open",
        payment_status: "unpaid",
        amount_total: 1200,
        currency: "usd",
        created: 1800000000,
        expires_at: 1800001860,
        livemode: false,
        payment_intent: null,
        metadata: { dinkus_attempt: "attempt-one", dinkus_binding: "bind-one", dinkus_site: "store-a" },
        payment_method_types: ["card"],
      }), { headers: { "content-type": "application/json" } });
    }
    if (path === "/v1/checkout/sessions/cs_fixture") {
      return new Response(JSON.stringify({
        object: "checkout.session",
        id: "cs_fixture",
        url: null,
        status: "expired",
        payment_status: "unpaid",
        amount_total: 1200,
        currency: "usd",
        created: 1800000000,
        expires_at: 1800001860,
        livemode: false,
        payment_intent: "pi_fixture",
        metadata: { dinkus_attempt: "attempt-one", dinkus_binding: "bind-one", dinkus_site: "store-a" },
        payment_method_types: ["card"],
      }), { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      object: "payment_intent",
      id: "pi_fixture",
      status: "canceled",
      amount: 1200,
      currency: "usd",
      latest_charge: { object: "charge", id: "ch_fixture", status: "failed" },
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "test", httpClient });
  const created = await provider.createSession({
    attemptId: "attempt-one",
    bindingRef: "bind-one",
    siteId: "store-a",
    stripeAccountId: "acct_one",
    lines: [{ catalogItemId: "sku-1", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "1200" } }],
    total: { currency: "USD", minor: "1200" },
    expiresAtSeconds: 1800001860,
    successUrl: "https://store.example.invalid/checkout/return",
    cancelUrl: "https://store.example.invalid/checkout",
    idempotencyKey: "dinkus-checkout:attempt-one",
    testCardMessage: true,
  });
  assert.equal(created.id, "cs_fixture");
  assert.equal(calls[0].headers.get("idempotency-key"), "dinkus-checkout:attempt-one");
  assert.equal(calls[0].headers.get("stripe-account"), "acct_one");
  assert.equal(calls[0].headers.get("stripe-version"), "2026-08-26.dahlia");
  const params = new URLSearchParams(calls[0].body);
  assert.equal(params.get("mode"), "payment");
  assert.equal(params.get("expires_at"), "1800001860");
  assert.equal(params.get("payment_method_types[0]"), "card");
  assert.equal(params.get("line_items[0][price_data][currency]"), "usd");
  assert.equal(params.get("line_items[0][price_data][unit_amount]"), "1200");
  assert.equal(params.get("cancel_url"), "https://store.example.invalid/checkout");
  assert.equal(params.has("allow_promotion_codes"), false);
  assert.equal(params.has("coupon"), false);
  assert.equal(params.has("promotion_code"), false);
  assert.equal(params.has("discounts[0][coupon]"), false);
  assert.equal(params.get("metadata[dinkus_attempt]"), "attempt-one");
  assert.equal(params.get("custom_text[submit][message]"), TEST_MODE_CARD_MESSAGE);
  const retrieved = await provider.retrieveSession("cs_fixture", "acct_one");
  assert.equal(retrieved.url, null);
  assert.equal(calls[1].headers.get("stripe-account"), "acct_one");
  const intent = await provider.retrievePaymentIntent("pi_fixture", "acct_one");
  assert.equal(intent.status, "canceled");
  assert.deepEqual(intent.latestCharge, { state: "known", status: "failed" });
});

test("live Checkout sessions carry no test-card message", async () => {
  const bodies = [];
  const httpClient = Stripe.createFetchHttpClient(async (_url, init) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_live_fixture", url: null, status: "open", payment_status: "unpaid",
      amount_total: 1200, currency: "usd", created: 1800000000, expires_at: 1800001860, livemode: true,
      payment_intent: null, metadata: {}, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_live_synthetic_fixture", mode: "live", httpClient });
  await provider.createSession({
    attemptId: "attempt-live",
    bindingRef: "bind-live",
    siteId: "store-live",
    stripeAccountId: "acct_live",
    lines: [{ catalogItemId: "sku-1", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "1200" } }],
    total: { currency: "USD", minor: "1200" },
    expiresAtSeconds: 1800001860,
    successUrl: "https://store.example.invalid/checkout/return",
    cancelUrl: "https://store.example.invalid/checkout",
    idempotencyKey: "dinkus-checkout:attempt-live",
    testCardMessage: true,
  });
  const params = new URLSearchParams(bodies[0]);
  assert.equal(params.get("mode"), "payment");
  assert.equal([...params.keys()].some(key => key.startsWith("custom_text")), false);
});

test("a TEST session without the pinned message sends no custom text", async () => {
  const bodies = [];
  const httpClient = Stripe.createFetchHttpClient(async (_url, init) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_test_fixture", url: null, status: "open", payment_status: "unpaid",
      amount_total: 1200, currency: "usd", created: 1800000000, expires_at: 1800001860, livemode: false,
      payment_intent: null, metadata: {}, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "test", httpClient });
  await provider.createSession({
    attemptId: "attempt-older",
    bindingRef: "bind-older",
    siteId: "store-older",
    stripeAccountId: "acct_older",
    lines: [{ catalogItemId: "sku-1", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "1200" } }],
    total: { currency: "USD", minor: "1200" },
    expiresAtSeconds: 1800001860,
    successUrl: "https://store.example.invalid/checkout/return",
    cancelUrl: "https://store.example.invalid/checkout",
    idempotencyKey: "dinkus-checkout:attempt-older",
  });
  const params = new URLSearchParams(bodies[0]);
  assert.equal([...params.keys()].some(key => key.startsWith("custom_text")), false);
});

test("unexpanded latest_charge is unknown and is not treated as absent", async () => {
  const httpClient = Stripe.createFetchHttpClient(async (url) => {
    const path = new URL(url).pathname;
    if (path === "/v1/payment_intents/pi_unexpanded") {
      return new Response(JSON.stringify({
        object: "payment_intent",
        id: "pi_unexpanded",
        status: "canceled",
        amount: 1200,
        currency: "usd",
        latest_charge: "ch_unexpanded",
      }), { headers: { "content-type": "application/json" } });
    }
    if (path === "/v1/payment_intents/pi_omitted") {
      return new Response(JSON.stringify({
        object: "payment_intent",
        id: "pi_omitted",
        status: "canceled",
        amount: 1200,
        currency: "usd",
      }), { headers: { "content-type": "application/json" } });
    }
    return new Response("missing", { status: 404 });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "test", httpClient });
  assert.deepEqual((await provider.retrievePaymentIntent("pi_unexpanded", "acct_one")).latestCharge, { state: "unknown" });
  assert.deepEqual((await provider.retrievePaymentIntent("pi_omitted", "acct_one")).latestCharge, { state: "unknown" });
});

test("mode mismatch fails before checkout transport", () => {
  assert.throws(() => createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "live" }), /mode_mismatch/);
});

test("pricing maps whole-line net amounts, the quantity in the name, and frozen shipping exactly", async () => {
  const calls = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    calls.push({ body: String(init.body ?? ""), headers: new Headers(init.headers) });
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_priced", url: "https://checkout.stripe.com/c/pay/cs_priced",
      status: "open", payment_status: "unpaid", amount_total: 200, currency: "usd",
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: { dinkus_attempt: "priced", dinkus_binding: "bind", dinkus_site: "site" }, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_priced", mode: "test", httpClient });
  await provider.createSession({
    attemptId: "priced", bindingRef: "bind", siteId: "site", stripeAccountId: "acct",
    lines: [{ catalogItemId: "sku", quantity: 2, name: "Hat", unitPrice: { currency: "USD", minor: "125" } }],
    total: { currency: "USD", minor: "200" }, expiresAtSeconds: 1800001860,
    successUrl: "https://store.example/return", cancelUrl: "https://store.example/cancel", idempotencyKey: "key",
    pricing: {
      schema: "dinkuskit.commerce.checkout-pricing/v1",
      merchandiseSubtotal: { currency: "USD", minor: "250" }, couponDiscount: { currency: "USD", minor: "100" },
      netMerchandise: { currency: "USD", minor: "150" },
      shipping: { configurationId: "ship", revision: 4, mode: "flat", charge: { currency: "USD", minor: "50" } },
      finalTotal: { currency: "USD", minor: "200" },
      lines: [{ catalogItemId: "sku", quantity: 2, unitPrice: { currency: "USD", minor: "125" }, lineSubtotal: { currency: "USD", minor: "250" }, discount: { currency: "USD", minor: "100" }, netAmount: { currency: "USD", minor: "150" } }],
    },
  });
  const params = new URLSearchParams(calls[0].body);
  assert.equal(params.get("line_items[0][quantity]"), "1");
  assert.equal(params.get("line_items[0][price_data][unit_amount]"), "150");
  assert.equal(params.get("line_items[0][price_data][product_data][name]"), "Hat × 2");
  // A line without options gets no grey description line.
  assert.equal(params.has("line_items[0][price_data][product_data][description]"), false);
  assert.equal(params.get("line_items[1][price_data][unit_amount]"), "50");
  assert.equal(params.get("line_items[1][price_data][product_data][name]"), "Shipping");
});

test("each size shows under its own name, and one of an item carries no quantity", async () => {
  const calls = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    calls.push(String(init.body ?? ""));
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_sizes", url: "https://checkout.stripe.com/c/pay/cs_sizes",
      status: "open", payment_status: "unpaid", amount_total: 7500, currency: "usd",
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: { dinkus_attempt: "sizes", dinkus_binding: "bind", dinkus_site: "site" }, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_sizes", mode: "test", httpClient });
  const usd = minor => ({ currency: "USD", minor });
  const priced = (catalogItemId, quantity, net) => ({ catalogItemId, quantity, unitPrice: usd("2500"),
    lineSubtotal: usd(net), discount: usd("0"), netAmount: usd(net) });
  await provider.createSession({
    attemptId: "sizes", bindingRef: "bind", siteId: "site", stripeAccountId: "acct",
    lines: [
      { catalogItemId: "tee-m", quantity: 1, name: "Wrong Turn Tee", unitPrice: usd("2500"), options: "Size: M" },
      { catalogItemId: "tee-l", quantity: 2, name: "Wrong Turn Tee", unitPrice: usd("2500"), options: "Size: L · Colour: Red" },
    ],
    total: usd("7500"), expiresAtSeconds: 1800001860,
    successUrl: "https://store.example/return", cancelUrl: "https://store.example/cancel", idempotencyKey: "key",
    pricing: {
      schema: "dinkuskit.commerce.checkout-pricing/v1",
      merchandiseSubtotal: usd("7500"), couponDiscount: usd("0"), netMerchandise: usd("7500"),
      shipping: { configurationId: "ship", revision: 1, mode: "free", charge: usd("0") },
      finalTotal: usd("7500"), lines: [priced("tee-m", 1, "2500"), priced("tee-l", 2, "5000")],
    },
  });
  const params = new URLSearchParams(calls[0]);
  assert.equal(params.get("line_items[0][price_data][product_data][name]"), "Wrong Turn Tee");
  assert.equal(params.get("line_items[0][price_data][product_data][description]"), "Size: M");
  assert.equal(params.get("line_items[1][price_data][product_data][name]"), "Wrong Turn Tee × 2");
  assert.equal(params.get("line_items[1][price_data][product_data][description]"), "Size: L · Colour: Red");
  assert.equal(params.has("line_items[2][quantity]"), false);
  assert.doesNotMatch(calls[0], /Original(\+|%20)catalog/);
});

test("shipping-only priced carts include the zero-dollar item and 100 merchandise plus shipping rejects before contact", async () => {
  const bodies = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    bodies.push(String(init.body ?? ""));
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_shipping", url: "https://checkout.stripe.com/c/pay/cs_shipping",
      status: "open", payment_status: "unpaid", amount_total: 500, currency: "usd",
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: { dinkus_attempt: "shipping-only", dinkus_binding: "bind", dinkus_site: "site" }, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_limits", mode: "test", httpClient });
  const base = {
    attemptId: "shipping-only", bindingRef: "bind", siteId: "site", stripeAccountId: "acct",
    lines: [{ catalogItemId: "sku", quantity: 1, name: "Free", unitPrice: { currency: "USD", minor: "0" } }],
    total: { currency: "USD", minor: "500" }, expiresAtSeconds: 1800001860,
    successUrl: "https://store.example/return", cancelUrl: "https://store.example/cancel", idempotencyKey: "shipping-key",
  };
  const pricing = (lines, total = "500") => ({
    schema: "dinkuskit.commerce.checkout-pricing/v1", merchandiseSubtotal: { currency: "USD", minor: "0" },
    couponDiscount: { currency: "USD", minor: "0" }, netMerchandise: { currency: "USD", minor: "0" },
    shipping: { configurationId: "ship", revision: 1, mode: "flat", charge: { currency: "USD", minor: total } },
    finalTotal: { currency: "USD", minor: total }, lines,
  });
  await provider.createSession({ ...base, pricing: pricing([{ catalogItemId: "sku", quantity: 1, unitPrice: { currency: "USD", minor: "0" }, lineSubtotal: { currency: "USD", minor: "0" }, discount: { currency: "USD", minor: "0" }, netAmount: { currency: "USD", minor: "0" } }]) });
  assert.equal(bodies.length, 1);
  const shippingOnly = new URLSearchParams(bodies[0]);
  assert.deepEqual([0, 1].map(i => [shippingOnly.get(`line_items[${i}][price_data][product_data][name]`), shippingOnly.get(`line_items[${i}][price_data][unit_amount]`)]),
    [["Free", "0"], ["Shipping", "500"]]);
  assert.equal(shippingOnly.has("line_items[2][quantity]"), false);
  const many = Array.from({ length: 100 }, (_, i) => ({ catalogItemId: `sku-${i}`, quantity: 1, name: "Item", unitPrice: { currency: "USD", minor: "1" } }));
  const manyPricing = pricing(many.map((line, i) => ({
    catalogItemId: line.catalogItemId, quantity: 1, unitPrice: line.unitPrice,
    lineSubtotal: { currency: "USD", minor: "1" },
    discount: { currency: "USD", minor: i === 0 ? "1" : "0" },
    netAmount: { currency: "USD", minor: i === 0 ? "0" : "1" },
  })), "500");
  manyPricing.merchandiseSubtotal = { currency: "USD", minor: "100" };
  manyPricing.couponDiscount = { currency: "USD", minor: "1" };
  manyPricing.netMerchandise = { currency: "USD", minor: "99" };
  manyPricing.finalTotal = { currency: "USD", minor: "599" };
  await assert.rejects(provider.createSession({ ...base, attemptId: "too-many", lines: many, total: { currency: "USD", minor: "599" }, pricing: manyPricing }), /stripe_line_item_limit/);
  assert.equal(bodies.length, 1);
});

test("fully discounted merchandise items appear at unit_amount 0 alongside paid items and shipping while v2 retries stay unchanged", async () => {
  const bodies = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    bodies.push(String(init.body ?? ""));
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_promo", url: "https://checkout.stripe.com/c/pay/cs_promo",
      status: "open", payment_status: "unpaid", amount_total: 2500, currency: "usd",
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: { dinkus_attempt: "promo", dinkus_binding: "bind", dinkus_site: "site" }, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_promo", mode: "test", httpClient });
  const usd = minor => ({ currency: "USD", minor });
  const input = {
    attemptId: "promo", bindingRef: "bind", siteId: "site", stripeAccountId: "acct", expiresAtSeconds: 1800001860,
    successUrl: "https://store.example/return", cancelUrl: "https://store.example/cancel", idempotencyKey: "dinkus-checkout:promo",
    lines: [
      { catalogItemId: "shirt", quantity: 1, name: "Shirt", unitPrice: usd("2000") },
      { catalogItemId: "stickers", quantity: 2, name: "Sticker Pack", unitPrice: usd("500"), options: "Finish: Matte" },
    ],
    total: usd("2500"),
    pricing: {
      schema: "dinkuskit.commerce.checkout-pricing/v1",
      merchandiseSubtotal: usd("3000"), couponDiscount: usd("1000"), netMerchandise: usd("2000"),
      shipping: { configurationId: "ship", revision: 1, mode: "flat", charge: usd("500") },
      finalTotal: usd("2500"),
      lines: [
        { catalogItemId: "shirt", quantity: 1, unitPrice: usd("2000"), lineSubtotal: usd("2000"), discount: usd("0"), netAmount: usd("2000") },
        { catalogItemId: "stickers", quantity: 2, unitPrice: usd("500"), lineSubtotal: usd("1000"), discount: usd("1000"), netAmount: usd("0") },
      ],
    },
  };
  await provider.createSession(input);
  const v3 = new URLSearchParams(bodies[0]);
  assert.deepEqual([0, 1, 2].map(i => [v3.get(`line_items[${i}][price_data][product_data][name]`), v3.get(`line_items[${i}][price_data][unit_amount]`), v3.get(`line_items[${i}][quantity]`)]),
    [["Shirt", "2000", "1"], ["Sticker Pack × 2", "0", "1"], ["Shipping", "500", "1"]]);
  assert.equal(v3.get("line_items[1][price_data][product_data][description]"), "Finish: Matte");
  assert.equal(v3.has("line_items[3][quantity]"), false);

  // Free shipping and zero tax remain omitted even when a $0 merchandise line is included.
  const freeShip = structuredClone(input);
  freeShip.total = usd("2000");
  freeShip.pricing.shipping = { configurationId: "ship", revision: 1, mode: "free", charge: usd("0") };
  freeShip.pricing.tax = usd("0");
  freeShip.pricing.lines[0].tax = usd("0");
  freeShip.pricing.lines[1].tax = usd("0");
  freeShip.pricing.finalTotal = usd("2000");
  await provider.createSession(freeShip);
  const noExtra = new URLSearchParams(bodies[1]);
  assert.deepEqual([0, 1].map(i => [noExtra.get(`line_items[${i}][price_data][product_data][name]`), noExtra.get(`line_items[${i}][price_data][unit_amount]`)]),
    [["Shirt", "2000"], ["Sticker Pack × 2", "0"]]);
  assert.equal(noExtra.has("line_items[2][quantity]"), false);

  // Pre-upgrade v2 retries keep omitting the $0 merchandise line so Stripe's idempotency parameters match.
  const v2ChargeLines = [
    { quantity: 1, amountMinor: "2000", name: "Shirt" },
    { quantity: 1, amountMinor: "500", name: "Shipping", description: "Flat shipping" },
  ];
  await provider.createSession({ ...input, chargeLines: v2ChargeLines, mappingVersion: "stripe-whole-line-v2" });
  const v2 = new URLSearchParams(bodies[2]);
  assert.deepEqual([0, 1].map(i => [v2.get(`line_items[${i}][price_data][product_data][name]`), v2.get(`line_items[${i}][price_data][unit_amount]`)]),
    [["Shirt", "2000"], ["Shipping", "500"]]);
  assert.equal(v2.has("line_items[2][quantity]"), false);
  await assert.rejects(provider.createSession({ ...input, chargeLines: v2ChargeLines }), /invalid_pricing_mapping/);
  assert.equal(bodies.length, 3);
});

test("stored 1799-second remaining expiry is replayed on the official Stripe wire and never omitted or increased", async (t) => {
  const claimMs = 1_600_000_000_000;
  const claimBaseSeconds = Math.floor(claimMs / 1000);
  const pinnedExpires = claimBaseSeconds + 1860;
  const clocks = { provider: claimBaseSeconds + 61, service: claimMs + 65_000 };
  t.mock.method(Date, "now", () => clocks.provider * 1000);
  const payment = {
    attemptId: "attempt-short-deadline",
    bindingRef: "bind-short",
    lines: [{ catalogItemId: "sku-1", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "1200" } }],
    total: { currency: "USD", minor: "1200" },
    paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
    paymentMethods: ["card"],
  };
  const owner = { accountId: "issuer:merchant-a", siteId: "store-a" };
  const successUrl = "https://store.example.invalid/checkout/return";
  const cancelUrl = "https://store.example.invalid/checkout";
  const attempts = new Map();
  attempts.set(payment.attemptId, {
    attemptId: payment.attemptId,
    bindingRef: payment.bindingRef,
    stripeAccountId: "acct_short",
    mode: "test",
    siteId: owner.siteId,
    requestFingerprint: requestFingerprint(payment),
    lines: payment.lines.map(line => ({ ...line, unitPrice: { ...line.unitPrice } })),
    amountMinor: payment.total.minor,
    currency: "USD",
    claimedAtMs: claimMs,
    requestedExpiresAtSeconds: pinnedExpires,
    providerCreatedAtSeconds: null,
    providerExpiresAtSeconds: null,
    idempotencyKey: "dinkus-checkout:attempt-short-deadline",
    successUrl,
    cancelUrl,
    stripeSessionId: null,
    redirectUrl: null,
    policyKind: "current-bounded-1800-1860",
  });
  let omissionTrapTaken = false;
  const creates = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/v1/checkout/sessions" && init.method === "POST") {
      const headers = new Headers(init.headers);
      const body = String(init.body ?? "");
      const params = new URLSearchParams(body);
      const requestedExpires = Number(params.get("expires_at"));
      const remaining = params.has("expires_at") ? requestedExpires - Math.floor(Date.now() / 1000) : null;
      creates.push({ body, headers, params, remaining });
      if (!params.has("expires_at")) {
        omissionTrapTaken = true;
        return new Response(JSON.stringify({
          object: "checkout.session",
          id: "cs_omission_trap",
          url: "https://checkout.stripe.com/c/pay/cs_omission_trap",
          status: "open",
          payment_status: "unpaid",
          amount_total: 1200,
          currency: "usd",
          created: clocks.provider,
          expires_at: clocks.provider + 86400,
          livemode: false,
          payment_intent: null,
          metadata: {
            dinkus_attempt: params.get("metadata[dinkus_attempt]"),
            dinkus_binding: params.get("metadata[dinkus_binding]"),
            dinkus_site: params.get("metadata[dinkus_site]"),
          },
          payment_method_types: ["card"],
        }), { headers: { "content-type": "application/json" } });
      }
      if (remaining < STRIPE_MIN_EXPIRES_AT_SECONDS || remaining > 86400) {
        return new Response(JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "parameter_invalid_integer",
            message: "Expires at must be between 30 minutes and 24 hours in the future.",
            param: "expires_at",
          },
        }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        object: "checkout.session",
        id: "cs_short_deadline",
        url: "https://checkout.stripe.com/c/pay/cs_short_deadline",
        status: "open",
        payment_status: "unpaid",
        amount_total: 1200,
        currency: "usd",
        created: clocks.provider,
        expires_at: requestedExpires,
        livemode: false,
        payment_intent: null,
        metadata: {
          dinkus_attempt: params.get("metadata[dinkus_attempt]"),
          dinkus_binding: params.get("metadata[dinkus_binding]"),
          dinkus_site: params.get("metadata[dinkus_site]"),
        },
        payment_method_types: ["card"],
      }), { headers: { "content-type": "application/json" } });
    }
    return new Response("missing", { status: 404 });
  });
  const service = createCheckoutSessionService({
    store: { transaction: fn => fn({
      read: id => structuredClone(attempts.get(id) ?? null),
      write: value => { attempts.set(value.attemptId, structuredClone(value)); },
    }) },
    readyBinding: async () => { throw new Error("stored attempt must not reclaim readiness"); },
    existingBinding: () => ({ bindingRef: payment.bindingRef, providerId: "stripe", stripeAccountId: "acct_short", mode: "test" }),
    provider: createStripeCheckout({ apiKey: "sk_test_synthetic_short_deadline", mode: "test", httpClient }),
    mode: "test",
    successUrl,
    cancelUrl,
    now: () => clocks.service,
  });
  function assertPinnedCreate(call) {
    assert.equal(call.params.has("expires_at"), true);
    assert.equal(call.params.get("expires_at"), String(pinnedExpires));
    assert.equal(call.headers.get("idempotency-key"), "dinkus-checkout:attempt-short-deadline");
    assert.equal(call.headers.get("stripe-account"), "acct_short");
  }
  const first = await service.ensureSessionFor(owner, payment);
  assert.equal(first.outcome, "unknown");
  assert.equal(omissionTrapTaken, false);
  assert.equal(creates.length, 1);
  assertPinnedCreate(creates[0]);
  assert.equal(creates[0].remaining, 1799);
  const second = await service.ensureSessionFor(owner, payment);
  assert.equal(second.outcome, "unknown");
  assert.equal(creates.length, 2);
  assertPinnedCreate(creates[1]);
  assert.equal(creates[1].remaining, 1799);
  assert.equal(creates[1].body, creates[0].body);
  assert.equal(creates[1].headers.get("idempotency-key"), creates[0].headers.get("idempotency-key"));
  assert.equal(creates[1].headers.get("stripe-account"), creates[0].headers.get("stripe-account"));
  clocks.provider = claimBaseSeconds + 1860;
  clocks.service = claimMs + 1_860_000;
  const zero = await service.ensureSessionFor(owner, payment);
  assert.equal(zero.outcome, "unknown");
  assert.equal(creates.length, 3);
  assertPinnedCreate(creates[2]);
  assert.equal(creates[2].remaining, 0);
  assert.equal(creates[2].body, creates[0].body);
  assert.equal(omissionTrapTaken, false);
  assert.equal(attempts.get(payment.attemptId).requestedExpiresAtSeconds, pinnedExpires);
  assert.equal(attempts.get(payment.attemptId).stripeSessionId, null);
});

test("a session reports no PaymentIntent only when Stripe says null", async () => {
  let body = {};
  const httpClient = Stripe.createFetchHttpClient(async () => new Response(JSON.stringify({
    object: "checkout.session", id: "cs_no_pi", url: null, status: "expired", payment_status: "unpaid",
    amount_total: 1200, currency: "usd", created: 1800000000, expires_at: 1800001860, livemode: false,
    metadata: {}, payment_method_types: ["card"], ...body,
  }), { headers: { "content-type": "application/json" } }));
  const provider = createStripeCheckout({ apiKey: "sk_test_no_pi", mode: "test", httpClient });
  body = { payment_intent: null };
  assert.equal((await provider.retrieveSession("cs_no_pi", "acct_one")).paymentIntentId, null);
  body = {};
  assert.equal((await provider.retrieveSession("cs_no_pi", "acct_one")).paymentIntentId, undefined);
  body = { payment_intent: { object: "payment_intent", id: "pi_tried" } };
  assert.equal((await provider.retrieveSession("cs_no_pi", "acct_one")).paymentIntentId, "pi_tried");
});

test("a v1 attempt's retry sends Stripe its original wording, and v1 lines never pass as current", async () => {
  const bodies = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    bodies.push(String(init.body ?? ""));
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_v1", url: "https://checkout.stripe.com/c/pay/cs_v1", status: "open", payment_status: "unpaid",
      amount_total: 300, currency: "usd", created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: {}, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_v1", mode: "test", httpClient });
  const usd = minor => ({ currency: "USD", minor });
  const input = {
    attemptId: "v1", bindingRef: "bind", siteId: "site", stripeAccountId: "acct", expiresAtSeconds: 1800001860,
    successUrl: "https://store.example/r", cancelUrl: "https://store.example/c", idempotencyKey: "dinkus-checkout:v1",
    lines: [{ catalogItemId: "hat", quantity: 2, name: "Hat", unitPrice: usd("150") }], total: usd("300"),
    pricing: { schema: "dinkuskit.commerce.checkout-pricing/v1", merchandiseSubtotal: usd("300"), couponDiscount: usd("0"), netMerchandise: usd("300"),
      shipping: { configurationId: "ship", revision: 1, mode: "free", charge: usd("0") }, finalTotal: usd("300"),
      lines: [{ catalogItemId: "hat", quantity: 2, unitPrice: usd("150"), lineSubtotal: usd("300"), discount: usd("0"), netAmount: usd("300") }] },
    chargeLines: [{ quantity: 1, amountMinor: "300", name: "Hat (quantity 2)", description: "Original catalog quantity: 2" }],
  };
  await provider.createSession({ ...input, mappingVersion: "stripe-whole-line-v1" });
  const params = new URLSearchParams(bodies[0]);
  assert.equal(params.get("line_items[0][price_data][product_data][name]"), "Hat (quantity 2)");
  assert.equal(params.get("line_items[0][price_data][product_data][description]"), "Original catalog quantity: 2");
  await assert.rejects(provider.createSession(input), /invalid_pricing_mapping/);
  assert.equal(bodies.length, 1);
});

// dinkuskit/tax ledger tax-picks-rate-commerce-does-math: Commerce's tax is one "Sales tax" line after shipping.
test("a taxed checkout charges its sales tax as one Sales tax line after shipping", async () => {
  const calls = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    calls.push({ body: String(init.body ?? "") });
    return new Response(JSON.stringify({
      object: "checkout.session", id: "cs_taxed", url: "https://checkout.stripe.com/c/pay/cs_taxed",
      status: "open", payment_status: "unpaid", amount_total: 710, currency: "usd",
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: { dinkus_attempt: "taxed", dinkus_binding: "bind", dinkus_site: "site" }, payment_method_types: ["card"],
    }), { headers: { "content-type": "application/json" } });
  });
  const provider = createStripeCheckout({ apiKey: "sk_test_taxed", mode: "test", httpClient });
  const usd = minor => ({ currency: "USD", minor });
  const input = {
    attemptId: "taxed", bindingRef: "bind", siteId: "site", stripeAccountId: "acct",
    lines: [{ catalogItemId: "hat", quantity: 1, name: "Hat", unitPrice: usd("250") }],
    total: usd("710"), expiresAtSeconds: 1800001860,
    successUrl: "https://store.example/return", cancelUrl: "https://store.example/cancel", idempotencyKey: "key",
    pricing: {
      schema: "dinkuskit.commerce.checkout-pricing/v1", merchandiseSubtotal: usd("250"), couponDiscount: usd("100"), netMerchandise: usd("150"),
      shipping: { configurationId: "ship", revision: 1, mode: "flat", charge: usd("500") }, tax: usd("60"), finalTotal: usd("710"),
      lines: [{ catalogItemId: "hat", quantity: 1, unitPrice: usd("250"), lineSubtotal: usd("250"), discount: usd("100"), netAmount: usd("150"), tax: usd("14") }],
    },
  };
  await provider.createSession(input);
  const params = new URLSearchParams(calls[0].body);
  assert.deepEqual([0, 1, 2].map(i => [params.get(`line_items[${i}][price_data][product_data][name]`), params.get(`line_items[${i}][price_data][unit_amount]`)]),
    [["Hat", "150"], ["Shipping", "500"], ["Sales tax", "60"]]);
  assert.equal(params.has("line_items[2][price_data][product_data][description]"), false);
  assert.equal(params.has("line_items[3][quantity]"), false);
  // Zero tax adds no line; a total that leaves the tax out is refused before Stripe is called.
  const zero = structuredClone(input);
  zero.pricing.tax = usd("0"); zero.pricing.lines[0].tax = usd("0"); zero.pricing.finalTotal = usd("650"); zero.total = usd("650"); zero.attemptId = "untaxed";
  await provider.createSession(zero);
  assert.equal(new URLSearchParams(calls[1].body).has("line_items[2][quantity]"), false);
  const short = structuredClone(input);
  short.pricing.finalTotal = usd("650"); short.total = usd("650"); short.attemptId = "short";
  await assert.rejects(provider.createSession(short), /invalid_pricing_mapping/);
  assert.equal(calls.length, 2);
});

function createInput(overrides = {}) {
  return {
    attemptId: "attempt-small",
    bindingRef: "bind",
    siteId: "site",
    stripeAccountId: "acct_one",
    lines: [{ catalogItemId: "sku-1", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "49" } }],
    total: { currency: "USD", minor: "49" },
    expiresAtSeconds: 1800001860,
    successUrl: "https://store.example.invalid/checkout/return",
    cancelUrl: "https://store.example.invalid/checkout",
    idempotencyKey: "dinkus-checkout:attempt-small",
    ...overrides,
  };
}

// Stripe validates deterministically BEFORE creating a Checkout Session, so
// HTTP 400 `amount_too_small` is the one conclusive pre-creation rejection.
test("HTTP 400 amount_too_small is conclusive: the adapter surfaces not-created", async () => {
  const httpClient = Stripe.createFetchHttpClient(async () => new Response(JSON.stringify({
    error: { message: "This amount is too small to make a charge.", type: "invalid_request_error", code: "amount_too_small", param: "amount" },
  }), { status: 400, headers: { "content-type": "application/json" } }));
  const provider = createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "test", httpClient });
  await assert.rejects(provider.createSession(createInput()),
    error => error instanceof NotCreatedError && error.code === "amount_too_small");
});

test("generic Stripe failures are never conclusive pre-creation rejections", async () => {
  // A generic 400 (any other code) stays ambiguous: the caller must keep the claim.
  const generic400 = Stripe.createFetchHttpClient(async () => new Response(JSON.stringify({
    error: { message: "Missing required param.", type: "invalid_request_error", code: "parameter_missing", param: "expires_at" },
  }), { status: 400, headers: { "content-type": "application/json" } }));
  await assert.rejects(
    createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "test", httpClient: generic400 }).createSession(createInput()),
    error => !(error instanceof NotCreatedError) && error instanceof Stripe.errors.StripeInvalidRequestError,
  );
  const api500 = Stripe.createFetchHttpClient(async () => new Response(JSON.stringify({
    error: { message: "Internal error.", type: "api_error" },
  }), { status: 500, headers: { "content-type": "application/json" } }));
  await assert.rejects(
    createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "test", httpClient: api500 }).createSession(createInput()),
    error => !(error instanceof NotCreatedError) && error instanceof Stripe.errors.StripeAPIError,
  );
  const down = Stripe.createFetchHttpClient(async () => { throw new Error("socket hang up"); });
  await assert.rejects(
    createStripeCheckout({ apiKey: "sk_test_synthetic_fixture", mode: "test", httpClient: down }).createSession(createInput()),
    error => !(error instanceof NotCreatedError) && error instanceof Stripe.errors.StripeConnectionError,
  );
});
