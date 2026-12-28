import assert from "node:assert/strict";
import test from "node:test";
import { buyButton, buyLock, sales } from "../src/direct/standalone.ts";
import { QUERY_VALUES } from "../src/direct/ledger.ts";
import { DAY, reconcileStore } from "./helpers/reconcile-store.mjs";
import { anetInput } from "./helpers/fake-anet.ts";
import { startInput } from "./helpers/fake-stripe.ts";

const offer = { id: "workshop", revision: 3, name: "Workshop", price: { currency: "USD", minor: "2500" } };
function fixture(provider = "stripe") {
  const { lock, successUrl, cancelUrl } = provider === "stripe" ? startInput() : anetInput();
  const { storeId, merchantAccountId, mode } = lock;
  const site = { storeId, merchantAccountId, provider, mode, commerce: "absent" };
  return { site, successUrl, cancelUrl };
}

for (const provider of ["stripe", "authorize_net"]) {
  test(provider + " — one click and a retry produce one gross sale, only after verification", async () => {
    const f = await reconcileStore(provider);
    const { site, successUrl, cancelUrl } = fixture(provider);
    const button = buyButton(site, offer);
    assert.equal(button.label, "Buy Workshop for $25.00");
    const lock = buyLock(site, offer, "first", button.value);
    assert.equal(lock.payment.lines.length, 1);
    assert.equal(lock.payment.lines[0].quantity, 1);
    assert.deepEqual(lock.payment.total, offer.price);
    const start = () => f.service().start({ lock, successUrl, cancelUrl });
    await start();
    await start();
    assert.equal(f.saved("attempts").length, 1);
    const list = () => sales(site, f.storage, ["first", "first", "missing"]);
    assert.deepEqual(await list(), []);
    f.fake.pay();
    assert.deepEqual(await list(), []);
    await f.minutes(3);
    const count = f.fake.requests.length;
    const [capture] = f.saved("ledger");
    assert.deepEqual(await list(), [
      { id: "sale-first", grossMinor: 2500, currency: "USD", recordedAt: capture.createdAt },
    ]);
    assert.equal(f.fake.requests.length, count);
    for (const change of [{ storeId: "other" }, { merchantAccountId: "other" },
      { provider: provider === "stripe" ? "authorize_net" : "stripe" }]) {
      assert.deepEqual(await sales({ ...site, ...change }, f.storage, ["first"]), []);
    }
    const [attempt] = f.saved("attempts");
    for (const change of [{ paymentId: null }, { currency: "EUR" }, { amountMinor: 0 }]) {
      f.rows.attempts.saved.set(attempt.id, { ...attempt, ...change });
      assert.equal(await list(), null);
    }
    f.rows.attempts.saved.set(attempt.id, { ...attempt, orderId: "order:1001" });
    assert.deepEqual(await list(), []);
    f.rows.attempts.saved.set(attempt.id, attempt);
    for (const change of [{ amountMinor: 1 }, { orderId: "other" }, { operationType: "authorization" },
      { mode: "live" }, { providerOpId: "other" }]) {
      f.rows.ledger.saved.set(capture.id, { ...capture, ...change });
      assert.equal(await list(), null);
    }
    f.rows.ledger.saved.delete(capture.id);
    assert.equal(await list(), null);
  });

  test(provider + " — post-capture returned refund keeps gross sale across review transition", async () => {
    const f = await reconcileStore(provider);
    const { site, successUrl, cancelUrl } = fixture(provider);
    const lock = buyLock(site, offer, "refunded", buyButton(site, offer).value);
    await f.service().start({ lock, successUrl, cancelUrl });
    f.fake.pay();
    await f.minutes(3);
    const [paid] = f.saved("attempts");
    assert.equal(paid.status, "paid");
    const [capture] = f.saved("ledger");
    if (provider === "authorize_net") f.fake.settle();
    const refund = provider === "stripe"
      ? f.fake.refundInDashboard(paid.paymentId, 2500)
      : f.fake.refundInInterface(paid.paymentId, 2500);
    await f.minutes(6);
    if (provider === "stripe") f.fake.settleRefund(refund, "failed");
    else f.fake.voidInInterface(refund.transId);
    await f.minutes(6);
    const [attempt] = f.saved("attempts");
    assert.equal(attempt.status, "review");
    assert.equal(attempt.reason, provider === "stripe" ? "refund_failed" : "refund_voided");
    const expected = [{ id: "sale-refunded", grossMinor: 2500, currency: "USD", recordedAt: capture.createdAt }];
    assert.deepEqual(await sales(site, f.storage, ["refunded"]), expected);
    // Inconsistent evidence on a review attempt with paymentId still fails closed.
    for (const change of [{ paymentId: "" }, { currency: "EUR" }, { amountMinor: 0 }]) {
      f.rows.attempts.saved.set(attempt.id, { ...attempt, ...change });
      assert.equal(await sales(site, f.storage, ["refunded"]), null);
    }
    f.rows.attempts.saved.set(attempt.id, attempt);
    f.rows.ledger.saved.set(capture.id, { ...capture, amountMinor: 1 });
    assert.equal(await sales(site, f.storage, ["refunded"]), null);
    f.rows.ledger.saved.delete(capture.id);
    assert.equal(await sales(site, f.storage, ["refunded"]), null);
    // Unconfirmed review attempt with no paymentId stays excluded.
    f.rows.attempts.saved.set(attempt.id, { ...attempt, paymentId: null, reason: "session_mismatch" });
    assert.deepEqual(await sales(site, f.storage, ["refunded"]), []);
  });
}

test("authorize_net — post-capture chargeback keeps gross sale across review transition", async () => {
  const f = await reconcileStore("authorize_net");
  const { site, successUrl, cancelUrl } = fixture("authorize_net");
  const lock = buyLock(site, offer, "disputed", buyButton(site, offer).value);
  await f.service().start({ lock, successUrl, cancelUrl });
  const payment = f.fake.pay();
  await f.minutes(3);
  const [capture] = f.saved("ledger");
  f.fake.settle();
  await f.minutes(6);
  f.at.now += 40 * DAY;
  payment.status = "chargeback";
  await f.minutes(20);
  const [attempt] = f.saved("attempts");
  assert.equal(attempt.status, "review");
  assert.equal(attempt.reason, "payment_chargeback");
  assert.deepEqual(await sales(site, f.storage, ["disputed"]), [
    { id: "sale-disputed", grossMinor: 2500, currency: "USD", recordedAt: capture.createdAt },
  ]);
});

test("Commerce connecting after render disables both paths before any storage read", async () => {
  const { site } = fixture();
  const { value } = buyButton(site, offer);
  for (const unavailable of [null, ...[{ commerce: "connected" }, { commerce: "unknown" },
    { commerce: undefined }, { provider: "unknown" }, { mode: "live" }, { storeId: "" },
    { merchantAccountId: "" }].map(change => ({ ...site, ...change }))]) {
    assert.equal(buyButton(unavailable, offer), null);
    assert.equal(buyLock(unavailable, offer, "first", value), null);
    assert.equal(await sales(unavailable, {}, ["first"]), null);
  }
});

test("a stale or altered button cannot choose a price, quantity, provider or attempt", () => {
  const { site } = fixture();
  const { value } = buyButton(site, offer);
  for (const candidate of [null, "", "workshop.3.1", { value, amount: 1, provider: "stripe", quantity: 2 }]) {
    assert.equal(buyLock(site, offer, "first", candidate), null);
  }
  for (const changed of [null, { ...offer, revision: 4 }, { ...offer, id: "ticket" },
    { ...offer, price: { currency: "USD", minor: "5000" } }]) {
    assert.equal(buyLock(site, changed, "first", value), null);
  }
  assert.notEqual(buyLock(site, offer, "first", value).payment.attemptId,
    buyLock(site, offer, "second", value).payment.attemptId);
});

test("only a positive USD amount in exact cents can be displayed or started", () => {
  const { site } = fixture();
  for (const minor of ["0", "-1", "01", "0.1", "25.00", 100, "9007199254740992"]) {
    assert.equal(buyButton(site, { ...offer, price: { currency: "USD", minor } }), null);
  }
  assert.equal(buyButton(site, { ...offer, price: { currency: "EUR", minor: "2500" } }), null);
  assert.equal(buyButton(site, { ...offer, price: { currency: "USD", minor: "5" } }).label, "Buy Workshop for $0.05");
});

test("invalid or oversized pages require no storage access", async () => {
  const { site } = fixture();
  assert.equal(await sales(site, {}, Array(QUERY_VALUES + 1).fill("first")), null);
  assert.deepEqual(await sales(site, {}, []), []);
  for (const id of ["", "a:b", undefined, "x".repeat(101)]) {
    assert.equal(buyLock(site, offer, id, buyButton(site, offer).value), null);
    assert.equal(await sales(site, {}, [id]), null);
  }
});
