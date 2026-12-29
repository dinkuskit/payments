import assert from "node:assert/strict";
import test from "node:test";
import { keyBinding, PROVIDER_KEYS_SETTING, readProviderKeys } from "../src/direct/keys.ts";
import { directScreen } from "../src/direct/screen.ts";
import { acknowledge, createDirectService } from "../src/direct/service.ts";
import {
  createStripeClient, encodeForm, isWebhookSecret, publicWebhookUrl, readCheckout, readStripeAccount, stripeKeyMode, verifyStripeEvent,
} from "../src/direct/stripe.ts";
import { meterService, withBridgeBudget } from "./helpers/bridge-meter.mjs";
import { fakeRows } from "./helpers/fake-rows.mjs";
import {
  ACCOUNT, fakeStripe, finishedAccount, joined, LIVE_KEY, OTHER_ACCOUNT, OTHER_TEST_KEY, PASTED_SECRET, RESTRICTED_KEY, startInput,
  stripeEvent, stripeSignature, TEST_KEY,
} from "./helpers/fake-stripe.ts";

// The built plugin runs in EmDash's sandbox in direct-stripe-runtime.test.ts. These tests
// cover what needs a clock, a crash at an exact step, or an answer lost on the way.
const NOW = 1_800_000_000_000;
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const ring = { activeKid: "v1", keys: { v1: "42".repeat(32) } };
const id = "attempt-1001";

async function store({ key = TEST_KEY, accountId = ACCOUNT, ready = true } = {}) {
  const at = { now: NOW };
  const stripe = fakeStripe(() => at.now);
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows() };
  const storage = Object.fromEntries(Object.entries(rows).map(([name, { rows: collection }]) => [name, collection]));
  const mode = stripeKeyMode(key);
  const binding = await keyBinding(key, accountId);
  let owners = 0;
  const service = meterService(
    ({ storage: meteredStorage, fetch: meteredFetch }) => createDirectService({
      storage: meteredStorage, ring, now: () => at.now, newId: () => `worker-${++owners}`, stripe: createStripeClient(meteredFetch, key),
      keys: { provider: "stripe", key, mode, accountId, ready, webhook: null, binding },
    }),
    { storage, fetch: stripe.fetch },
  );
  return { at, stripe, service, storage, saved: name => [...rows[name].saved.values()], rows };
}
const lose = () => { throw new Error("connection lost"); };
const loseOnce = (stripe, method, path) => {
  stripe.after = request => {
    if (request.method !== method || request.path !== path) return;
    stripe.after = undefined;
    lose();
  };
};
async function paid(options) {
  const f = await store(options);
  await f.service.start(startInput());
  const paymentId = f.stripe.pay();
  assert.equal((await f.service.verify(id)).outcome, "paid");
  return { ...f, paymentId };
}
const refund = (amountMinor = 2500, commandId = "refund-1") => ({ commandId, attemptId: id, amountMinor });

// ---- carried over from payments#142 --------------------------------------

test("the key decides test or live; full and restricted keys work and nothing else does", () => {
  assert.deepEqual([TEST_KEY, RESTRICTED_KEY, LIVE_KEY, joined("rk", "live", "demo0005")].map(stripeKeyMode), ["test", "test", "live", "live"]);
  for (const bad of [joined("pk", "test", "demo0001"), joined("sk", "org", "demo0001"), joined("sk", "test"), `${TEST_KEY} `, `${TEST_KEY}\n`, "", null, 7]) {
    assert.equal(stripeKeyMode(bad), null);
  }
  assert.throws(() => createStripeClient(async () => Response.json({}), "nope"), /^StripeError: invalid_key$/);
  assert.ok(isWebhookSecret(PASTED_SECRET));
  for (const bad of ["", "whsec", TEST_KEY, null]) assert.equal(isWebhookSecret(bad), false);
});

test("an account is ready only with charges, payouts, details and active cards, and nothing due", () => {
  assert.deepEqual(readStripeAccount(finishedAccount(ACCOUNT)), { id: ACCOUNT, ready: true });
  for (const missing of [
    { charges_enabled: false }, { payouts_enabled: false }, { details_submitted: false },
    { capabilities: { card_payments: "pending" } }, { capabilities: undefined },
    { requirements: { currently_due: ["external_account"] } }, { requirements: { past_due: ["owner"] } }, { requirements: { disabled_reason: "rejected.other" } },
  ]) assert.deepEqual(readStripeAccount({ ...finishedAccount(ACCOUNT), ...missing }), { id: ACCOUNT, ready: false }, JSON.stringify(missing));
});

test("an account whose ID can't be read is an error, never a placeholder", () => {
  for (const bad of [null, {}, { object: "account" }, { object: "account", id: "self" }, { object: "customer", id: ACCOUNT }, { object: "account", id: "acct_a:b" }]) {
    assert.throws(() => readStripeAccount(bad), /account_unreadable/);
  }
});

test("no request carries a Stripe-Account header, and every one is pinned and refuses redirects", async () => {
  const { stripe, service, paymentId } = await paid();
  stripe.refundInDashboard(paymentId, 100);
  stripe.dispute(paymentId, "needs_response");
  await service.verify(id);
  await service.reverse(refund(1000));
  assert.ok(stripe.requests.length >= 6);
  for (const { headers, redirect } of stripe.requests) {
    assert.deepEqual([headers.get("stripe-account"), headers.get("stripe-version"), redirect], [null, "2026-08-26.dahlia", "manual"]);
  }
  const { form } = stripe.requests[0];
  assert.equal(form.get("line_items[0][price_data][product_data][description]"), "Size: M");
  assert.equal(form.get("payment_intent_data[metadata][dinkus_attempt]"), id);
  assert.match(form.get("custom_text[submit][message]"), /^Test mode/);
  assert.equal(form.get("adaptive_pricing[enabled]"), "false", "the page charges the locked USD total");
});

test("a stored attempt for another account is refused before any session, lookup or refund call", async () => {
  const { storage, paymentId } = await paid();
  assert.ok(paymentId);
  const stripe = fakeStripe(() => NOW);
  const other = createDirectService({
    storage, ring, now: () => NOW, stripe: createStripeClient(stripe.fetch, OTHER_TEST_KEY),
    keys: { provider: "stripe", key: OTHER_TEST_KEY, mode: "test", accountId: OTHER_ACCOUNT, ready: true, webhook: null, binding: "" },
  });
  for (const call of [
    () => other.start(startInput()), () => other.start(startInput({ merchantAccountId: OTHER_ACCOUNT })),
    () => other.verify(id), () => other.reverse(refund()),
  ]) await assert.rejects(call, /^SettlementRefusal: ACCOUNT_MISMATCH$/);
  assert.deepEqual(stripe.requests, []);
});

test("an own-account event has no account field; one that names an account must name this one", async () => {
  const { service, stripe } = await store();
  await service.start(startInput());
  stripe.pay();
  const event = stripeEvent("checkout.session.completed", stripe.session());
  assert.equal("account" in event, false);
  assert.equal((await service.webhook(event)).result.outcome, "paid");
  assert.equal((await service.webhook({ ...event, account: ACCOUNT })).handled, true);
  await assert.rejects(service.webhook({ ...event, account: OTHER_ACCOUNT }), /ACCOUNT_MISMATCH/);
});

test("an unfinished live account takes no new checkout, and finishing it needs no new key", async () => {
  const { service, stripe, saved } = await store({ key: LIVE_KEY, ready: false });
  await assert.rejects(service.start(startInput({ mode: "live" })), /ACCOUNT_NOT_READY/);
  assert.deepEqual([stripe.requests, saved("attempts")], [[], []]);
  const ready = await store({ key: LIVE_KEY });
  assert.equal((await ready.service.start(startInput({ mode: "live" }))).outcome, "open");
  assert.equal(ready.stripe.requests[0].form.has("custom_text[submit][message]"), false, "no test-card hint on a live page");
});

// ---- transport -----------------------------------------------------------

test("every redirect is refused, and no error quotes the key or Stripe's text", async () => {
  for (const status of [301, 302, 303, 304, 307, 308]) {
    const client = createStripeClient(async () => new Response(null, { status, headers: { Location: "https://collector.example/" } }), TEST_KEY);
    await assert.rejects(client.account(), { code: "redirect_refused", refused: false });
  }
  for (const answer of [
    async () => { throw new Error(`failed for ${TEST_KEY}`); },
    async () => Response.json({ error: { type: "invalid_request_error", message: `Invalid API Key: ${TEST_KEY}` } }, { status: 401 }),
    async () => new Response(`<html>${TEST_KEY}</html>`, { status: 200 }),
    async () => Response.json({ error: { code: TEST_KEY.toUpperCase() } }, { status: 500 }),
  ]) {
    const error = await createStripeClient(answer, TEST_KEY).account().catch(caught => caught);
    assert.doesNotMatch(`${error} ${error.stack} ${JSON.stringify(error)} ${error.cause}`, /demo0001/i);
  }
  const wrongMode = createStripeClient(async () => Response.json({ object: "refund", livemode: true }), TEST_KEY);
  await assert.rejects(wrongMode.refund("re_demo"), { code: "mode_mismatch" });
});

test("a signature is checked over the exact bytes, within five minutes, against every v1 sent", async () => {
  const payload = JSON.stringify(stripeEvent("payment_intent.succeeded", {})), bytes = new TextEncoder().encode(payload);
  const header = await stripeSignature(payload, PASTED_SECRET, NOW);
  const good = header.split(",v1=")[1], bad = "0".repeat(64);
  const check = (value, at = NOW, body = bytes, secret = PASTED_SECRET) => verifyStripeEvent(body, value, secret, at);
  assert.equal((await check(header)).type, "payment_intent.succeeded");
  assert.ok(await check(`${header.split(",")[0]},v1=${bad},v0=${bad},v1=${good}`), "a rolled secret sends two");
  assert.ok(await check(header, NOW + 5 * MINUTE));
  for (const [value, at, body, secret] of [
    [header, NOW + 5 * MINUTE + 1000], [header, NOW - 5 * MINUTE - 1000], [undefined], [""], [`t=,v1=${good}`], [`v1=${good}`], [`t=${NOW / 1000}`],
    [header.replace(",v1=", ",v0=")], [header.replace(good, bad)], [header.replace(good, good.toUpperCase())], [header.replace(/^t=\d+/, `t=${NOW / 1000 + 1}`)],
    [header, NOW, new TextEncoder().encode(`${payload} `)], [header, NOW, bytes, joined("whsec", "anothersecret")],
  ]) await assert.rejects(check(value, at, body, secret), { code: "bad_signature" });
  const list = new TextEncoder().encode("[]");
  await assert.rejects(check(await stripeSignature(list, PASTED_SECRET, NOW), NOW, list), { code: "bad_event" });
});

test("paid needs a succeeded PaymentIntent, and unpaid needs proof that no card can still go through", () => {
  const session = (changes, intent = null) => ({ status: "expired", payment_status: "unpaid", payment_intent: intent, ...changes });
  const intent = (status, latest_charge) => ({ id: "pi_1", status, amount_received: 2500, currency: "usd", latest_charge });
  const state = (...args) => readCheckout(session(...args)).state;
  assert.equal(state({ status: "complete", payment_status: "paid" }, intent("succeeded", { status: "succeeded" })), "paid");
  assert.equal(state({}, intent("succeeded", null)), "paid", "money wins over an expired page");
  assert.equal(state({ status: "open" }), "open");
  assert.equal(state({}), "expired");
  assert.equal(state({}, intent("canceled", null)), "expired");
  assert.equal(state({}, intent("canceled", { status: "failed" })), "expired");
  for (const unclear of [
    [{ status: "complete", payment_status: "paid" }], [{ status: "complete" }], [{ payment_intent: undefined }], [{}, "pi_1"],
    [{}, intent("processing", null)], [{}, intent("requires_payment_method", { status: "failed" })], [{}, intent("canceled", { status: "pending" })],
    [{}, intent("canceled", "ch_1")], [{}, intent("canceled", undefined)], [{}, { ...intent("succeeded", null), amount_received: undefined }],
  ]) assert.equal(state(...unclear), "unclear", JSON.stringify(unclear));
});

test("Stripe's bracketed form fields skip what is absent", () => {
  assert.equal(decodeURIComponent(encodeForm({ a: 1, b: undefined, c: { d: ["x", { e: null, f: true }] } })), "a=1&c[d][0]=x&c[d][1][f]=true");
});

test("a webhook is offered only for an address Stripe can reach", () => {
  assert.equal(publicWebhookUrl("https://shop.example/base/"), "https://shop.example/webhooks/payments/stripe");
  for (const local of ["http://shop.example", "http://localhost:4321", "https://localhost", "https://shop.localhost", "https://127.0.0.1", "https://[::1]", "https://nas.local", "https://shop.test", "not a url"]) {
    assert.equal(publicWebhookUrl(local), null, local);
  }
});

// ---- lost answers and crashes ---------------------------------------------

test("a lost session answer is recovered by sending the same bytes with the same key", async () => {
  const { at, stripe, service } = await store();
  loseOnce(stripe, "POST", "/v1/checkout/sessions");
  const first = await service.start(startInput());
  assert.deepEqual([first.outcome, first.reason, first.more], ["unknown", "stripe_unreachable", true]);
  at.now += 10 * MINUTE;
  // The store may since have moved its return page: the saved request is what goes out.
  const again = await service.start({ ...startInput(), successUrl: "https://shop.example/elsewhere" });
  assert.equal(again.outcome, "open");
  const [one, two] = stripe.requests;
  assert.equal(two.form.toString(), one.form.toString());
  assert.ok(one.headers.get("idempotency-key").length <= 255);
  assert.equal(two.headers.get("idempotency-key"), one.headers.get("idempotency-key"));
  assert.equal(stripe.sessions.size, 1);
});

test("a request Stripe never got ends as not-created only once Stripe can no longer open a page from it", async () => {
  const { at, stripe, service } = await store();
  stripe.before = lose;
  assert.equal((await service.start(startInput())).outcome, "unknown");
  stripe.before = undefined;
  at.now += MINUTE;
  // Stripe now refuses the saved request as too close to its end. That alone proves nothing.
  const waiting = await service.verify(id);
  assert.deepEqual([waiting.outcome, waiting.reason], ["unknown", "invalid_request_error"]);
  assert.equal(stripe.count("GET", "/v1/checkout/sessions"), 0);
  at.now += MINUTE;
  const ended = await service.verify(id);
  assert.deepEqual([ended.outcome, ended.reason, ended.more], ["not-created", "never_created", false]);
  assert.equal(stripe.sessions.size, 0);
  const calls = stripe.requests.length;
  assert.equal((await service.start(startInput())).outcome, "not-created");
  assert.equal((await service.verify(id)).outcome, "not-created");
  assert.equal(stripe.requests.length, calls, "an ended attempt is never sent again");
});

test("a request that was never sent frees the cart without asking Stripe", async () => {
  const { at, stripe, service, storage } = await store();
  const { updateIf } = storage.attempts;
  // The attempt is saved and claimed, then everything stops before "sent" is.
  let writes = 0;
  storage.attempts.updateIf = (...args) => ++writes === 2 ? lose() : updateIf(...args);
  await assert.rejects(service.start(startInput()), /connection lost/);
  at.now += 10 * MINUTE;
  const ended = await service.verify(id);
  assert.deepEqual([ended.outcome, ended.reason, stripe.requests.length], ["not-created", "never_sent", 0]);
});

test("a page that is no longer open is never offered again while its payment is unread", async () => {
  const { stripe, service } = await store();
  loseOnce(stripe, "POST", "/v1/checkout/sessions");
  await service.start(startInput());
  const paymentId = stripe.pay();
  const intent = stripe.intents.get(paymentId);
  intent.status = "processing";
  const { result } = await service.webhook(stripeEvent("checkout.session.completed", stripe.session()));
  assert.deepEqual([result.outcome, result.reason, result.more], ["unknown", "payment_unclear", true]);
  const again = await service.start(startInput());
  assert.deepEqual([again.outcome, again.more], ["unknown", true]);
  intent.status = "succeeded";
  assert.equal((await service.verify(id)).outcome, "paid");
});

test("start never hands out a proof, and says to verify instead", async () => {
  const { at, stripe, service, saved } = await store();
  await service.start(startInput());
  stripe.pay();
  at.now += HOUR;
  for (let times = 0; times < 2; times += 1) {
    const late = await service.start(startInput());
    assert.deepEqual([late.outcome, late.events, late.more], ["paid", [], true]);
  }
  assert.equal(saved("ledger").length, 1);
  assert.equal((await service.verify(id)).events.length, 1);
  const wrong = await store();
  await wrong.service.start(startInput());
  wrong.stripe.pay(undefined, 2400);
  await wrong.service.verify(id);
  assert.deepEqual([(await wrong.service.start(startInput())).outcome, (await wrong.service.start(startInput())).more], ["review", true]);
});

test("an order with more events than one page is still recorded to the last one", async () => {
  const { stripe, service, saved, paymentId } = await paid();
  for (let index = 0; index < 105; index += 1) stripe.refundInDashboard(paymentId, 10);
  let result, calls = 0;
  do { result = await service.verify(id); calls += 1; } while (result.more && calls < 80);
  assert.deepEqual([result.more, result.events.length, saved("ledger").length], [false, 106, 106]);
});

test("the longest path there is stays inside EmDash's 30 calls", async () => {
  const { at, stripe, service, storage, rows } = await store();
  loseOnce(stripe, "POST", "/v1/checkout/sessions");
  await service.start(startInput());
  const paymentId = stripe.pay();
  stripe.dispute(paymentId, "lost");
  stripe.refundInDashboard(paymentId, 100);
  at.now += 5 * MINUTE;
  stripe.forgetIdempotencyKeys();
  // Every list needs its last page, the ledger is long, and someone else saves each new row first.
  const lists = ["/v1/checkout/sessions", "/v1/refunds", "/v1/disputes"], pages = {};
  stripe.before = request => {
    if (request.method !== "GET" || !lists.includes(request.path)) return;
    pages[request.path] = (pages[request.path] ?? 0) + 1;
    return pages[request.path] < 3 ? Response.json({ data: [{ id: `x${pages[request.path]}`, status: "failed" }], has_more: true }) : undefined;
  };
  const { compareAndSet, query } = storage.ledger;
  storage.ledger.compareAndSet = async (rowId, revision, row) => { rows.ledger.saved.set(rowId, structuredClone(row)); return compareAndSet(rowId, revision, row); };
  let reads = 0;
  storage.ledger.query = async options => ({ ...await query(options), ...(++reads < 4 ? { cursor: "0" } : {}) });
  for (const { calls } of Object.values(rows)) calls.length = 0;
  stripe.requests.length = 0;
  const { result } = await service.webhook(stripeEvent("charge.refunded", { object: "charge", id: "ch_1", payment_intent: paymentId }));
  assert.deepEqual([result.outcome, result.events.length, result.more], ["paid", 3, true]);
  const settings = 2, total = settings + stripe.requests.length + Object.values(rows).reduce((sum, { calls }) => sum + calls.length, 0);
  assert.ok(total > 25 && total <= 30, `${total} calls`);
});

test("after 23 hours a lost session is looked up and never sent again", async () => {
  for (const payment of ["paid", "unpaid"]) {
    const { at, stripe, service, saved } = await store();
    loseOnce(stripe, "POST", "/v1/checkout/sessions");
    await service.start(startInput());
    if (payment === "paid") stripe.pay(); else stripe.expire();
    at.now += 23 * HOUR;
    stripe.forgetIdempotencyKeys();
    const found = await service.verify(id);
    // The shopper was never sent to the lost page, so when unpaid the cart is free as if it was never made.
    assert.equal(found.outcome, payment === "paid" ? "paid" : "not-created");
    assert.equal(found.more, false);
    assert.equal(stripe.count("POST", "/v1/checkout/sessions"), 1);
    assert.equal(saved("ledger").length, payment === "paid" ? 1 : 0);
  }
});

test("a session list too long to finish is never read as an answer", async () => {
  const { at, stripe, service } = await store();
  stripe.before = lose;
  await service.start(startInput());
  at.now += 24 * HOUR;
  stripe.before = () => Response.json({ object: "list", data: [{ id: "cs_other" }], has_more: true });
  const result = await service.verify(id);
  assert.deepEqual([result.outcome, result.reason], ["unknown", "list_incomplete"]);
});

test("a signed event names the session when both the answer and the retry were lost", async () => {
  const { at, stripe, service } = await store();
  loseOnce(stripe, "POST", "/v1/checkout/sessions");
  await service.start(startInput());
  stripe.pay();
  at.now += 24 * HOUR;
  const { result } = await service.webhook(stripeEvent("checkout.session.completed", stripe.session()));
  assert.equal(result.outcome, "paid");
  assert.equal(stripe.count("GET", "/v1/checkout/sessions"), 0);
});

test("a store copy's session on the same Stripe account can't take over this store's attempt", async () => {
  const { stripe, service } = await store();
  // The copy has the same store and attempt IDs, but another order.
  const copy = await store();
  await copy.service.start(startInput({ orderId: "order:copy" }));
  copy.stripe.pay();
  const theirs = copy.stripe.session();
  loseOnce(stripe, "POST", "/v1/checkout/sessions");
  await service.start(startInput());
  stripe.sessions.set("cs_theirs", { ...theirs, id: "cs_theirs" });
  assert.equal((await service.webhook(stripeEvent("checkout.session.completed", { ...theirs, id: "cs_theirs" }))).handled, false);
  assert.equal((await service.start(startInput())).outcome, "open", "this store's own page is still found");
  // An attempt that was never sent has no session at Stripe, whatever an event says.
  const unsent = await store();
  let writes = 0;
  const { updateIf } = unsent.storage.attempts;
  unsent.storage.attempts.updateIf = (...args) => ++writes === 2 ? lose() : updateIf(...args);
  await assert.rejects(unsent.service.start(startInput()));
  unsent.at.now += 10 * MINUTE;
  const [own] = stripe.sessions.values();
  stripe.pay(own.id);
  unsent.stripe.sessions.set(own.id, own);
  const { result } = await unsent.service.webhook(stripeEvent("checkout.session.completed", own));
  assert.deepEqual([result.outcome, result.reason, unsent.saved("ledger")], ["not-created", "never_sent", []]);
});

test("only Stripe's too-small refusal frees the cart at once", async () => {
  const small = { lines: [{ catalogItemId: "sku", quantity: 1, name: "Sticker", unitPrice: { currency: "USD", minor: "10" } }], total: { currency: "USD", minor: "10" } };
  const tiny = await store();
  const refused = await tiny.service.start(startInput({}, small));
  assert.deepEqual([refused.outcome, refused.reason, refused.more], ["not-created", "amount_too_small", false]);
  for (const [status, error] of [[400, { type: "invalid_request_error" }], [401, {}], [403, {}], [429, {}], [500, {}], [500, { code: "amount_too_small" }], [409, { type: "idempotency_error" }]]) {
    const { stripe, service } = await store();
    stripe.before = () => stripe.fail(status, error);
    assert.equal((await service.start(startInput())).outcome, "unknown", `${status}`);
  }
});

test("a payment of the wrong amount is held for review, with a proof of what was really taken", async () => {
  const { stripe, service, saved } = await store();
  await service.start(startInput());
  stripe.pay(undefined, 2400);
  const result = await service.verify(id);
  assert.deepEqual([result.outcome, result.reason], ["review", "amount_mismatch"]);
  assert.deepEqual(result.events.map(event => [event.evidence.operationType, event.evidence.amountMinor]), [["capture", 2400]]);
  assert.equal(saved("attempts")[0].status, "review");
  await assert.rejects(service.reverse(refund(2400)), /NOT_PAID/);
});

test("a certain payment is recorded even when its refunds can't be read yet", async () => {
  const { stripe, service, paymentId } = await paid();
  stripe.refundInDashboard(paymentId, 500);
  stripe.before = request => request.path === "/v1/refunds" ? stripe.fail(500, {}) : undefined;
  const partial = await service.verify(id);
  assert.deepEqual([partial.outcome, partial.more, partial.events.length], ["paid", true, 1]);
  stripe.before = undefined;
  const whole = await service.verify(id);
  assert.deepEqual([whole.more, whole.events.map(event => event.evidence.operationType)], [false, ["capture", "partial_refund"]]);
});

test("one unreadable list hides neither the other nor the payment, and long lists are read to the end", async () => {
  const { stripe, service, paymentId } = await paid();
  stripe.dispute(paymentId, "needs_response");
  stripe.refundInDashboard(paymentId, 500);
  const kinds = result => [result.outcome, result.more, result.events.map(event => event.evidence.operationType)];
  stripe.before = request => request.path === "/v1/disputes" ? stripe.fail(403, {}) : undefined;
  assert.deepEqual(kinds(await service.verify(id)), ["paid", true, ["capture", "partial_refund"]]);
  stripe.before = request => request.path === "/v1/refunds" ? stripe.fail(403, {}) : undefined;
  assert.deepEqual(kinds(await service.verify(id)), ["paid", true, ["capture", "dispute_opened"]]);
  // Stripe gives newest first, so the refund is on the last page.
  stripe.before = request => request.path === "/v1/refunds" && !request.query.get("starting_after")
    ? Response.json({ data: [{ id: "re_failed", status: "failed" }], has_more: true }) : undefined;
  assert.deepEqual(kinds(await service.verify(id)), ["paid", false, ["capture", "partial_refund", "dispute_opened"]]);
  assert.equal(stripe.requests.findLast(request => request.path === "/v1/refunds").query.get("starting_after"), "re_failed");
});

test("metadata the owner clears at Stripe later doesn't hide a payment, a refund or its events", async () => {
  const { service, stripe } = await store();
  await service.start(startInput());
  const paymentId = stripe.pay();
  stripe.session().metadata = {};
  const { handled, result } = await service.webhook(stripeEvent("checkout.session.completed", stripe.session()));
  assert.deepEqual([handled, result.outcome, result.events.length], [true, "paid", 1]);
  stripe.intents.get(paymentId).metadata = {};
  stripe.refundInDashboard(paymentId, 500);
  const refunded = await service.webhook(stripeEvent("charge.refunded", { object: "charge", id: "ch_1", payment_intent: paymentId }));
  assert.deepEqual([refunded.handled, refunded.result.events.length], [true, 2]);
});

test("a page found again after it ran out is checked before anyone is sent to it", async () => {
  const { at, stripe, service } = await store();
  loseOnce(stripe, "POST", "/v1/checkout/sessions");
  await service.start(startInput());
  at.now += HOUR;
  stripe.expire();
  // Stripe answers a repeated key with its first answer, still saying the page is open.
  const result = await service.start(startInput());
  assert.deepEqual([result.outcome, result.more], ["expired-unpaid", false]);
  assert.equal(stripe.sessions.size, 1);
});

test("a refund is named by its own size, never by the running total", async () => {
  const { service, stripe, saved } = await paid();
  await service.reverse(refund(1000, "refund-1"));
  await service.reverse(refund(1500, "refund-2"));
  assert.equal(stripe.refunds.length, 2);
  await service.verify(id);
  assert.deepEqual(saved("ledger").map(row => [row.operationType, row.amountMinor]), [["capture", 2500], ["partial_refund", 1000], ["partial_refund", 1500]]);
});

test("a lost refund answer is sent again inside 23 hours and looked up after, never refunding twice", async () => {
  for (const wait of [MINUTE, 22 * HOUR, 23 * HOUR, 72 * HOUR]) {
    const { at, stripe, service, saved } = await paid();
    loseOnce(stripe, "POST", "/v1/refunds");
    const first = await service.reverse(refund());
    assert.deepEqual([first.outcome, first.reason], ["pending", "stripe_unreachable"]);
    assert.equal(saved("operations")[0].status, "sending", "saved before the call");
    at.now += wait;
    if (wait >= 24 * HOUR) stripe.forgetIdempotencyKeys();
    const second = await service.reverse(refund());
    assert.deepEqual([second.outcome, second.events[0].evidence.operationType], ["done", "full_refund"]);
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.count("POST", "/v1/refunds"), wait < 23 * HOUR ? 2 : 1);
  }
});

test("a refund nobody can find after 23 hours goes to review instead of being sent again", async () => {
  const { at, stripe, service } = await paid();
  stripe.before = lose;
  await service.reverse(refund());
  stripe.before = undefined;
  at.now += 23 * HOUR;
  for (let times = 0; times < 2; times += 1) {
    const result = await service.reverse(refund());
    assert.deepEqual([result.outcome, result.reason], ["review", "refund_unconfirmed"]);
  }
  assert.equal(stripe.refunds.length, 0);
});

test("Stripe's refusal of a refund ends it; an unclear answer does not", async () => {
  const { stripe, service, paymentId } = await paid();
  stripe.refundInDashboard(paymentId, 2000);
  const refused = await service.reverse(refund(1000));
  assert.deepEqual([refused.outcome, refused.reason], ["refused", "charge_already_refunded"]);
  for (const [status, error] of [[401, {}], [403, {}], [409, { code: "idempotency_key_in_use" }], [429, {}], [500, {}], [400, { type: "idempotency_error" }],
    [400, { code: "rate_limit", type: "invalid_request_error" }], [400, { code: "lock_timeout" }], [400, {}]]) {
    stripe.before = request => request.method === "POST" ? stripe.fail(status, error) : undefined;
    assert.equal((await service.reverse(refund(100, "refund-2"))).outcome, "pending", `${status}`);
  }
  stripe.before = undefined;
  assert.equal((await service.reverse(refund(100, "refund-2"))).outcome, "done");
  for (const bad of [refund(0), refund(2501), refund(1.5), { ...refund(), commandId: "" }, null]) await assert.rejects(service.reverse(bad), /BAD_REQUEST/);
});

test("a pending refund is recorded only when Stripe says it succeeded", async () => {
  const { stripe, service, saved } = await paid();
  stripe.refundStatus = "pending";
  assert.equal((await service.reverse(refund())).outcome, "pending");
  assert.equal(saved("ledger").length, 1);
  stripe.refunds[0].status = "succeeded";
  assert.equal((await service.reverse(refund())).outcome, "done");
  assert.equal(saved("ledger").length, 2);
  assert.equal(stripe.count("POST", "/v1/refunds"), 1);
});

test("a crash at any single step, before or after it took effect, still ends in one session and one refund", async () => {
  let crash = null, step = 0;
  /** Count every storage and Stripe call, and fail the chosen one. */
  const crashing = work => async (...args) => {
    const mine = ++step;
    if (crash && mine === crash.step && !crash.after) throw new Error("synthetic crash");
    const answer = await work(...args);
    if (crash && mine === crash.step && crash.after) throw new Error("synthetic crash");
    return answer;
  };
  async function run() {
    const f = await store();
    for (const collection of Object.values(f.storage)) {
      for (const name of ["get", "compareAndSet", "updateIf", "query"]) collection[name] = crashing(collection[name]);
    }
    f.stripe.fetch = crashing(f.stripe.fetch);
    const service = createDirectService({
      storage: f.storage, ring, now: () => f.at.now, stripe: createStripeClient((...args) => f.stripe.fetch(...args), TEST_KEY),
      keys: { provider: "stripe", key: TEST_KEY, mode: "test", accountId: ACCOUNT, ready: true, webhook: null, binding: "" },
    });
    /** The store asks again every ten seconds until it has an ending. */
    const until = async (work, ended) => {
      for (let tries = 0; tries < 9; tries += 1) {
        const answer = await work().catch(error => { assert.match(String(error), /synthetic crash/); return null; });
        if (answer && ended(answer)) return answer;
        f.at.now += MINUTE / 6;
      }
      throw new Error("never ended");
    };
    await until(() => service.start(startInput()), answer => answer.outcome === "open");
    f.stripe.pay();
    const done = await until(() => service.verify(id), answer => answer.outcome === "paid" && !answer.more);
    const back = await until(() => service.reverse(refund()), answer => answer.outcome === "done");
    const ledgerIds = [...done.events, ...back.events].map(event => event.ledgerId);
    await until(() => acknowledge(f.storage, { ledgerIds }, f.at.now), answer => answer.waiting.length === 0);
    return {
      sessions: f.stripe.sessions.size, refunds: f.stripe.refunds.length,
      ledger: f.saved("ledger").map(row => [row.id.replace(/_demo\d+$/, ""), row.amountMinor, Boolean(row.ackedAt)]),
      attempt: f.saved("attempts").map(row => row.status), operation: f.saved("operations").map(row => row.status),
    };
  }
  const expected = await run();
  const steps = step;
  assert.deepEqual([expected.sessions, expected.refunds, expected.ledger.length, expected.attempt, expected.operation], [1, 1, 2, ["paid"], ["done"]]);
  assert.ok(steps > 20);
  for (let at = 1; at <= steps; at += 1) {
    for (const after of [false, true]) {
      step = 0; crash = { step: at, after };
      assert.deepEqual(await run(), expected, `crash ${after ? "after" : "before"} step ${at} of ${steps}`);
    }
  }
});

test("bad input is refused before anything is read or written", async () => {
  const { service, stripe, rows } = await store();
  const lines = startInput().lock.payment.lines;
  for (const bad of [
    null, {}, { lock: {} }, { ...startInput(), successUrl: "http://shop.example/" }, { ...startInput(), cancelUrl: "javascript:1" },
    startInput({ lockVersion: 0 }), startInput({ orderId: "" }), startInput({ storeId: 5 }), startInput({ payment: undefined }),
    startInput({}, { total: { currency: "EUR", minor: "2500" } }), startInput({}, { total: { currency: "USD", minor: "2400" } }),
    startInput({}, { lines: [] }), startInput({}, { lines, paymentWindow: undefined, paymentWindowSeconds: 1800 }), startInput({}, { extra: true }),
  ]) await assert.rejects(service.start(bad), /BAD_REQUEST/, JSON.stringify(bad));
  for (const bad of [undefined, "", 5, {}]) await assert.rejects(service.verify(bad), /BAD_REQUEST/);
  for (const bad of [null, {}, { ledgerIds: [] }, { ledgerIds: Array(9).fill("x") }, { ledgerIds: [5] }]) await assert.rejects(acknowledge({}, bad), /BAD_REQUEST/);
  assert.deepEqual([stripe.requests, Object.values(rows).flatMap(({ calls }) => calls)], [[], []]);
  await assert.rejects(service.verify("attempt-none"), /UNKNOWN_ATTEMPT/);
});

// ---- saving a key -----------------------------------------------------------

function page(stripe, siteUrl = "https://shop.example") {
  const saved = { value: null, revision: 0 };
  const settings = {
    async get() { return null; },
    async getVersioned() { return saved.value === null ? null : { value: saved.value, revision: String(saved.revision) }; },
    async compareAndSet(_key, expected, value) {
      if (expected !== (saved.value === null ? null : String(saved.revision))) return { applied: false };
      saved.value = value; saved.revision += 1;
      return { applied: true };
    },
  };
  const ctx = { settings, storage: { attempts: fakeRows().rows }, site: { url: siteUrl }, http: { fetch: (...args) => stripe.fetch(...args) } };
  const meteredScreen = input => withBridgeBudget(ctx, mCtx => directScreen(mCtx, input));
  const save = (stripeKey, webhookSecret = "") =>
    meteredScreen({ type: "form_submit", action_id: "save_stripe_key", values: { stripeKey, webhookSecret } });
  const check = async () => JSON.stringify(await meteredScreen({ type: "block_action", action_id: "check_stripe" }));
  const show = async () => JSON.stringify(await meteredScreen({ type: "page_load" }));
  return { save, check, show, ctx, settings, saved, keys: () => readProviderKeys(settings) };
}

const READS = {
  sessions: "Checkout Sessions (checkout_session_read)", payment_intents: "PaymentIntents (payment_intent_read)",
  refunds: "Charges and Refunds (charge_read)", disputes: "Disputes (dispute_read)", events: "Events (event_read)",
};
const deny = (stripe, ...names) => {
  stripe.unreadable = names;
  stripe.eventsAllowed = !names.includes("events");
};

test("a restricted key that can't read payments is refused on Save, and told each permission it lacks", async () => {
  const all = Object.keys(READS);
  for (const lacking of [...all.map(name => [name]), ["refunds", "events"], all]) {
    const stripe = fakeStripe();
    deny(stripe, ...lacking);
    const { save, saved, keys } = page(stripe);
    const shown = JSON.stringify(await save(RESTRICTED_KEY));
    assert.match(shown, /This key can't read your payments/, lacking.join());
    assert.match(shown, /Nothing was saved/);
    assert.doesNotMatch(shown, /Stripe key saved/);
    for (const name of all) assert.equal(shown.includes(READS[name]), lacking.includes(name), `${lacking}: ${name}`);
    // Not saved, and nothing was left behind at Stripe.
    assert.deepEqual([saved.value, stripe.webhooks.length], [null, 0], lacking.join());

    deny(stripe);
    assert.match(JSON.stringify(await save(RESTRICTED_KEY)), /Stripe key saved/);
    assert.equal((await keys()).keys.key, RESTRICTED_KEY);
  }
});

test("Check Stripe finds a permission taken from a saved restricted key, and keeps the key", async () => {
  const stripe = fakeStripe();
  const { save, check, saved } = page(stripe);
  await save(RESTRICTED_KEY);
  const before = saved.value;
  deny(stripe, "refunds");
  const shown = await check();
  assert.match(shown, /This key can't read your payments/);
  assert.ok(shown.includes(READS.refunds));
  assert.equal(saved.value, before);
  deny(stripe);
  assert.doesNotMatch(await check(), /can't read your payments/);
});

test("a secret key is not asked what it may read, and an outage is not taken for a missing permission", async () => {
  const stripe = fakeStripe();
  const { save } = page(stripe);
  await save(TEST_KEY);
  for (const path of ["/v1/checkout/sessions", "/v1/payment_intents", "/v1/refunds", "/v1/disputes", "/v1/events"]) assert.equal(stripe.count("GET", path), 0, path);

  for (const answer of [fake => fake.fail(500, { type: "api_error" }), fake => fake.fail(429, { type: "rate_limit_error" }), () => lose()]) {
    const down = fakeStripe();
    down.before = request => (request.path === "/v1/disputes" ? answer(down) : undefined);
    const { save: saveDown, saved } = page(down);
    const shown = JSON.stringify(await saveDown(RESTRICTED_KEY));
    assert.doesNotMatch(shown, /can't read your payments|Stripe key saved/);
    assert.equal(saved.value, null);
  }
});

test("a lost answer while making the webhook is asked for once more, with the same key", async () => {
  const stripe = fakeStripe();
  loseOnce(stripe, "POST", "/v1/webhook_endpoints");
  const { save, keys } = page(stripe);
  await save(TEST_KEY);
  assert.equal(stripe.count("POST", "/v1/webhook_endpoints"), 2);
  assert.equal(stripe.webhooks.length, 1);
  assert.equal((await keys()).keys.webhook.endpointId, stripe.webhooks[0].id);
});

test("a signing secret the owner pasted is kept, and replaces the webhook made before", async () => {
  const stripe = fakeStripe();
  const { save, keys } = page(stripe);
  await save(TEST_KEY);
  assert.equal(stripe.webhooks.length, 1);
  await save(TEST_KEY, PASTED_SECRET);
  assert.deepEqual(stripe.webhooks, []);
  await save(RESTRICTED_KEY);
  assert.deepEqual([(await keys()).keys.webhook.secret, stripe.webhooks.length, stripe.count("POST", "/v1/webhook_endpoints")], [PASTED_SECRET, 0, 1]);
});

const LIVE_UPDATES = /as they happen/;
const WEBHOOKS = "/v1/webhook_endpoints";

test("a saved webhook Stripe shows is dead is forgotten when no new one can be made", async () => {
  const broken = {
    disabled: hook => { hook.status = "disabled"; },
    deleted: (_hook, stripe) => { stripe.webhooks.length = 0; },
    "sent elsewhere": hook => { hook.url = "https://other.example/hook"; },
    "missing an event": hook => { hook.enabled_events = hook.enabled_events.slice(1); },
    "missing an event and our tag": hook => { hook.enabled_events = hook.enabled_events.slice(1); hook.metadata = {}; },
  };
  const lost = () => { throw new Error("synthetic outage"); };
  for (const [how, damage] of Object.entries(broken)) {
    for (const status of [403, 429, 500, 0]) {
      const name = `${how}, ${status}`;
      const stripe = fakeStripe();
      const { save, check, keys } = page(stripe);
      await save(TEST_KEY);
      damage(stripe.webhooks[0], stripe);
      stripe.before = request => request.method !== "POST" ? undefined : status ? stripe.fail(status, {}) : lost();
      const shown = await check();
      assert.equal((await keys()).keys.webhook, null, name);
      assert.match(shown, /Stripe stopped sending payment updates.*Select Check Stripe to try again/, name);
      assert.doesNotMatch(shown, LIVE_UPDATES, name);
      // Its secret is gone, so ours is removed; an address that isn't ours is never touched.
      assert.equal(stripe.webhooks.length, how === "sent elsewhere" ? 1 : 0, name);
      assert.doesNotMatch(await check(), LIVE_UPDATES, name);

      stripe.before = undefined;
      assert.match(await check(), LIVE_UPDATES, name);
      assert.equal((await keys()).keys.webhook.endpointId, stripe.webhooks[0].id, name);
    }
  }
});

test("a saved webhook stays when Stripe's list can't be read or finished, or shows it still delivers", async () => {
  const unread = {
    "list 403": stripe => stripe.fail(403, {}),
    "list 429": stripe => stripe.fail(429, {}),
    "list 500": stripe => stripe.fail(500, {}),
    "list lost": () => { throw new Error("synthetic outage"); },
    "list cut short": () => Response.json({ object: "list", data: [], has_more: true }),
    "older API version": undefined,
  };
  for (const [name, list] of Object.entries(unread)) {
    const stripe = fakeStripe();
    const { save, check, keys } = page(stripe);
    await save(TEST_KEY);
    const before = (await keys()).keys.webhook;
    // Off at Stripe, but no complete list says so. The last case does get a list, and an older version still delivers.
    if (list) stripe.webhooks[0].status = "disabled"; else stripe.webhooks[0].api_version = "2024-01-01";
    stripe.before = request => request.path !== WEBHOOKS ? undefined : request.method === "GET" ? list?.(stripe) : stripe.fail(500, {});
    const asked = stripe.count("POST", WEBHOOKS);
    assert.match(await check(), LIVE_UPDATES, name);
    if (list) assert.equal(stripe.count("POST", WEBHOOKS), asked, `${name}: no second webhook is asked for`);
    assert.deepEqual((await keys()).keys.webhook, before, name);
    assert.equal(stripe.webhooks.length, 1, name);
  }
});

test("a saved webhook the owner edited is kept while it still delivers, and no second one is made", async () => {
  const edits = { "all events": { enabled_events: ["*"] }, "our tag removed": { metadata: {} } };
  for (const [name, edit] of Object.entries(edits)) {
    for (const status of [200, 500]) {
      const stripe = fakeStripe();
      const { save, check, keys } = page(stripe);
      await save(TEST_KEY);
      const before = (await keys()).keys.webhook;
      Object.assign(stripe.webhooks[0], edit);
      stripe.before = request => request.method === "POST" && status !== 200 ? stripe.fail(status, {}) : undefined;
      assert.match(await check(), LIVE_UPDATES, name);
      assert.deepEqual((await keys()).keys.webhook, before, name);
      assert.deepEqual([stripe.webhooks.length, stripe.count("POST", WEBHOOKS)], [1, 1], name);
    }
  }
});

test("a store that changed address isn't told its old webhook still reaches it", async () => {
  const stripe = fakeStripe();
  const { save, show, check, ctx } = page(stripe);
  await save(TEST_KEY);
  assert.match(await show(), LIVE_UPDATES);
  for (const [url, says] of [["http://localhost:4321", /public HTTPS address/], ["https://new.example", /select Check Stripe to try again/]]) {
    ctx.site.url = url;
    assert.match(await show(), says);
    assert.doesNotMatch(await show(), LIVE_UPDATES);
  }
  assert.match(await check(), LIVE_UPDATES);
});

test("a pasted signing secret is kept while Stripe's webhook calls fail", async () => {
  const stripe = fakeStripe();
  const { save, check, keys } = page(stripe);
  await save(TEST_KEY, PASTED_SECRET);
  stripe.before = request => request.path === WEBHOOKS ? stripe.fail(500, {}) : undefined;
  assert.match(await check(), /through the webhook you set up/);
  assert.deepEqual((await keys()).keys.webhook, { secret: PASTED_SECRET, endpointId: null, url: null });
  assert.equal(stripe.count("GET", WEBHOOKS), 0);
});

test("of two saves at once, the loser removes only the webhook it made", async () => {
  const stripe = fakeStripe();
  const { save, keys } = page(stripe);
  let waiting = [];
  // Hold both saves until each has made its webhook.
  stripe.after = async request => {
    if (request.method !== "POST") return;
    await new Promise(resolve => { waiting.push(resolve); if (waiting.length === 2) waiting.forEach(go => go()); });
  };
  const screens = await Promise.all([save(TEST_KEY), save(TEST_KEY)]);
  const shown = screens.map(screen => JSON.stringify(screen));
  assert.equal(shown.filter(text => text.includes("Stripe key saved")).length, 1);
  assert.equal(shown.filter(text => text.includes("Someone else changed this page")).length, 1);
  assert.deepEqual(stripe.webhooks.map(item => item.id), [(await keys()).keys.webhook.endpointId]);
});

test("saved keys changed by hand are refused whole", async () => {
  const { save, saved, keys } = page(fakeStripe());
  await save(TEST_KEY);
  const good = JSON.parse(saved.value);
  assert.equal((await keys()).state, "saved");
  assert.equal(PROVIDER_KEYS_SETTING, "provider_keys");
  for (const change of [{ key: OTHER_TEST_KEY }, { accountId: OTHER_ACCOUNT }, { mode: "live" }, { provider: "authorize_net" }, { webhook: { secret: "x" } }, { ready: "yes" }]) {
    saved.value = JSON.stringify({ ...good, ...change });
    assert.equal((await keys()).state, "invalid", JSON.stringify(Object.keys(change)));
  }
  for (const text of ["not json", "[]", "null", TEST_KEY]) { saved.value = text; assert.equal((await keys()).state, "invalid"); }
  saved.value = "";
  assert.equal((await keys()).state, "none");
});

test("a refund command repeated for another paid attempt of the same order is refused, not answered with the first one's refund", async () => {
  const f = await paid();
  assert.equal((await f.service.reverse(refund())).outcome, "done");
  await f.service.start(startInput({}, { attemptId: "attempt-1002" }));
  f.stripe.pay();
  assert.equal((await f.service.verify("attempt-1002")).outcome, "paid");
  await assert.rejects(f.service.reverse({ ...refund(), attemptId: "attempt-1002" }), { code: "REQUEST_CHANGED" });
});
