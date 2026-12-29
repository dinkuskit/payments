import assert from "node:assert/strict";
import test from "node:test";
import { createBudget, BudgetError, CALL_LIMIT } from "../src/direct/budget.ts";
import { verifyFinancialEvent } from "../src/direct/evidence.ts";
import { reconcile } from "../src/direct/reconcile.ts";
import { acknowledge } from "../src/direct/service.ts";
import { settlesAt } from "../src/direct/anet.ts";
import { ANET_WEBHOOK_URL, anetInput, MERCHANT } from "./helpers/fake-anet.ts";
import { startInput } from "./helpers/fake-stripe.ts";
import { DAY, HOUR, MINUTE, reconcileStore, ring } from "./helpers/reconcile-store.mjs";

// Every path here runs without a single webhook or returning shopper: only the schedule looks.
// direct-reconcile-runtime.test.ts runs the built plugin in EmDash's sandbox, and
// direct-fault-sim.test.mjs crashes and races all of it at random.

const id = "attempt-1001";
const inputFor = provider => (provider === "stripe" ? startInput : anetInput);
const cart = (provider, number) => inputFor(provider)({ orderId: `order:${number}` }, { attemptId: `attempt-${number}` });
async function open(provider, options) {
  const f = await reconcileStore(provider, options);
  await f.service().start(cart(provider, 1001));
  return f;
}
async function paid(provider, options) {
  const f = await open(provider, options);
  const payment = f.fake.pay();
  await f.minutes(3);
  assert.deepEqual([f.kinds(), f.saved("attempts")[0].status], [["capture"], "paid"]);
  f.fake.requests.length = 0;
  return { ...f, payment, paymentId: provider === "stripe" ? payment : payment.transId };
}
const within = answers => { for (const { summary } of answers) assert.ok(summary.calls <= CALL_LIMIT, `${summary.calls} calls`); };
const lists = f => f.fake.requests.filter(({ name, method, path }) =>
  (name ? /List/.test(name) : method === "GET" && /\/(?:events|sessions|refunds|disputes)$/.test(path))).length;
const attempt = f => f.saved("attempts")[0];

for (const provider of ["stripe", "authorize_net"]) {
  test(`${provider}: a payment nobody told of is found, proven and handed out until it is acknowledged`, async () => {
    const f = await open(provider);
    f.fake.pay();
    const [first] = await f.minutes(1, { ack: false });
    assert.deepEqual([first.status, first.proofs.length, first.proofs[0].evidence.operationType, attempt(f).status], ["ok", 1, "capture", "paid"]);
    assert.equal(await verifyFinancialEvent(first.proofs[0].evidence, first.proofs[0].proof, ring), true);
    // Commerce was down: the same event comes again with the next tick, then less and less often.
    const again = await f.minutes(8, { ack: false });
    assert.deepEqual(again.map(({ proofs }) => proofs.length), [1, 0, 1, 0, 0, 0, 1, 0]);
    assert.equal(new Set([...f.told].map(({ ledgerId }) => ledgerId)).size, 1);
    // An acknowledgement works right after a hand-out: nobody holds the row.
    f.at.now += 10 * MINUTE;
    const [last] = await f.minutes(1, { ack: false });
    assert.deepEqual(await acknowledge(f.storage, { ledgerIds: last.proofs.map(({ ledgerId }) => ledgerId) }, f.at.now), { acknowledged: [first.proofs[0].ledgerId], waiting: [] });
    assert.deepEqual((await f.minutes(90)).flatMap(({ proofs }) => proofs), []);
  });

  test(`${provider}: hundreds of abandoned carts end without one call each`, async () => {
    const f = await reconcileStore(provider);
    const carts = 120;
    for (let number = 1; number <= carts; number += 1) await f.service().start(cart(provider, number));
    // One is paid at the last moment and one holds a declined card. Neither may be mistaken for the rest.
    if (provider === "stripe") {
      f.at.now += 31 * MINUTE;
      const sessions = [...f.fake.sessions.keys()];
      for (const sessionId of sessions.slice(1)) f.fake.expire(sessionId);
      f.fake.pay(sessions[0]);
    } else {
      f.at.now += 30 * MINUTE;
      f.fake.add({ invoice: f.fake.tokens[0].invoice });
      f.fake.add({ invoice: f.fake.tokens[1].invoice, status: "declined", code: 2 });
      f.at.now += 10 * MINUTE;
    }
    f.fake.requests.length = 0;
    const answers = await f.minutes(12);
    within(answers);
    const count = status => f.saved("attempts").filter(row => row.status === status).length;
    assert.deepEqual([count("paid"), count("expired"), count("open")], [1, carts - 1, 0]);
    assert.equal(answers.flatMap(({ summary }) => summary.ended).length, carts - 1);
    assert.deepEqual(f.kinds(), ["capture"]);
    assert.ok(f.fake.requests.length <= 40, `${f.fake.requests.length} calls for ${carts} carts`);
    assert.ok(lists(f) <= 2 * answers.length + 2);
  });

  test(`${provider}: refunds made by hand are found, whole and in part`, async () => {
    const f = await paid(provider);
    if (provider === "stripe") {
      f.fake.refundInDashboard(f.paymentId, 700);
      await f.minutes(2);
      f.fake.refundInDashboard(f.paymentId, 1800);
    } else {
      f.fake.settle();
      f.fake.refundInInterface(f.paymentId, 700);
      await f.minutes(4);
      // Settled before anyone looked, so only its batch shows it.
      f.fake.refundInInterface(f.paymentId, 1800);
      f.fake.settle();
    }
    within(await f.minutes(8));
    assert.deepEqual(f.kinds(), ["capture", "partial_refund", "partial_refund"]);
    assert.deepEqual(f.saved("ledger").map(row => [row.amountMinor, row.ackedAt !== null]), [[2500, true], [700, true], [1800, true]]);
  });

  test(`${provider}: a refund that came back after it was recorded puts the order in front of the owner`, async () => {
    const f = await paid(provider);
    if (provider === "authorize_net") f.fake.settle();
    const refund = provider === "stripe" ? f.fake.refundInDashboard(f.paymentId, 2500) : f.fake.refundInInterface(f.paymentId, 2500);
    await f.minutes(6);
    assert.deepEqual([f.kinds(), attempt(f).status], [["capture", "full_refund"], "paid"]);
    if (provider === "stripe") f.fake.settleRefund(refund, "failed"); else f.fake.voidInInterface(refund.transId);
    within(await f.minutes(6));
    const wanted = provider === "stripe" ? "refund_failed" : "refund_voided";
    assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", wanted]);
    // It stays so whoever looks next, and no event was made up for it.
    await f.service().verify(id);
    assert.deepEqual([attempt(f).reason, f.kinds().length], [wanted, 2]);
  });

  test(`${provider}: a dispute and its end are found`, async () => {
    const f = await paid(provider);
    if (provider === "stripe") {
      const dispute = f.fake.dispute(f.paymentId, "needs_response");
      await f.minutes(2);
      f.fake.closeDispute(dispute, "won");
      await f.minutes(2);
      f.fake.closeDispute(f.fake.dispute(f.paymentId, "needs_response"), "lost");
      within(await f.minutes(4));
      assert.deepEqual(f.kinds(), ["capture", "dispute_opened", "dispute_won", "dispute_opened", "dispute_lost"]);
    } else {
      f.fake.settle();
      await f.minutes(6);
      // Weeks later the settled payment turns into a dispute. Only the daily look over old batches shows it.
      f.at.now += 40 * DAY;
      f.payment.status = "chargeback";
      within(await f.minutes(20));
      assert.deepEqual([f.kinds(), attempt(f).reason], [["capture", "dispute_opened"], "payment_chargeback"]);
      f.at.now += DAY;
      f.payment.status = "chargebackReversal";
      within(await f.minutes(20));
      assert.deepEqual(f.kinds(), ["capture", "dispute_opened", "dispute_won"]);
      assert.deepEqual(f.saved("ledger").map(row => row.providerOpId), Array(3).fill(f.paymentId));
      assert.deepEqual([attempt(f).status, attempt(f).reason], ["paid", null], "the money is back");
    }
  });

  test(`${provider}: events of an account this store no longer uses are still handed out, and its work never blocks the queue`, async () => {
    const f = await open(provider);
    f.fake.pay();
    f.at.now += MINUTE;
    await f.service().verify(id);
    const budget = createBudget();
    const answer = await reconcile({ budget, storage: budget.storage(f.storage), fetch: null, ring, keys: null, siteUrl: "", now: f.now, saveWebhook: async () => true });
    assert.deepEqual([answer.status, answer.proofs.length, answer.summary.provider], ["not_connected", 1, null]);

    const other = await open(provider);
    const row = attempt(other);
    for (let number = 0; number < 5; number += 1) {
      const old = `old-${number}`;
      other.rows.attempts.saved.set(old, { ...row, id: old, invoiceRef: old, merchantAccountId: "another", dueAt: new Date(1).toISOString() });
    }
    other.fake.pay();
    within(await other.minutes(3));
    assert.deepEqual([other.kinds(), other.saved("attempts")[0].status], [["capture"], "paid"]);
    for (const { dueAt } of other.saved("attempts").slice(1)) assert.ok(dueAt === new Date(1).toISOString() || Date.parse(dueAt) > other.at.now);
  });

  test(`${provider}: while the provider is down nothing is lost, and the answer says what is wrong`, async () => {
    const f = await open(provider);
    f.fake.pay();
    f.fake.before = () => { throw new Error("synthetic private text"); };
    const answers = await f.minutes(5);
    within(answers);
    for (const answer of answers) {
      assert.equal(answer.status, "degraded");
      assert.match(answer.summary.problem, /unreachable/);
      assert.doesNotMatch(JSON.stringify(answer), /synthetic private/);
    }
    f.fake.before = undefined;
    await f.minutes(3);
    assert.deepEqual(f.kinds(), ["capture"]);
  });

  test(`${provider}: two ticks at once record everything once`, async () => {
    const f = await open(provider);
    f.fake.pay();
    f.at.now += MINUTE;
    await Promise.all([f.tick(), f.tick(), f.tick()]);
    await f.minutes(2);
    assert.deepEqual([f.saved("ledger").length, attempt(f).status], [1, "paid"]);
  });

  test(`${provider}: with everything waiting at once, no tick passes 30 calls and all of it is done in the end`, async () => {
    const f = await reconcileStore(provider);
    for (let number = 1; number <= 30; number += 1) {
      await f.service().start(cart(provider, number));
      const payment = f.fake.pay();
      if (number % 3 === 0) {
        const paymentId = provider === "stripe" ? payment : payment.transId;
        if (provider === "stripe") f.fake.refundInDashboard(paymentId, 500);
        else { f.fake.settle(); f.fake.refundInInterface(paymentId, 500); }
      }
      f.at.now += 1000;
    }
    const answers = await f.minutes(60);
    within(answers);
    assert.ok(answers.slice(0, 3).some(({ more }) => more));
    assert.equal(answers.at(-1).more, false);
    assert.deepEqual([f.saved("ledger").length, f.saved("ledger").every(row => row.ackedAt), new Set(f.told.map(({ ledgerId }) => ledgerId)).size], [40, true, 40]);
  });
}

test("the counter refuses call 31 and begins nothing late", async () => {
  let clock = 0;
  const budget = createBudget(() => clock);
  const call = budget.counted(async () => "done");
  budget.reserve(6);
  for (let calls = 0; calls < 24; calls += 1) await call();
  await assert.rejects(call(), BudgetError);
  assert.deepEqual([budget.room(1), budget.left()], [false, 0]);
  budget.reserve(0);
  for (let calls = 0; calls < 6; calls += 1) await call();
  await assert.rejects(call(), BudgetError);
  assert.equal(budget.used(), CALL_LIMIT);

  const slow = createBudget(() => clock);
  assert.equal(slow.room(1), true);
  clock += 10_000;
  assert.equal(slow.room(1), false);
  clock += 14_000;
  await assert.rejects(slow.fetch(async () => Response.json({}))("https://api.stripe.com/"), BudgetError);
});

test("stripe: a pending refund is followed to its end, asked about less and less often", async () => {
  const f = await paid("stripe");
  f.fake.refundStatus = "pending";
  assert.equal((await f.service().reverse({ commandId: "refund-1", attemptId: id, amountMinor: 2500 })).outcome, "pending");
  f.fake.requests.length = 0;
  within(await f.minutes(60));
  assert.ok(f.fake.requests.filter(({ path }) => path.startsWith("/v1/refunds/")).length <= 6);
  f.fake.settleRefund(f.fake.refunds[0], "succeeded");
  await f.minutes(70);
  assert.deepEqual([f.kinds(), f.saved("operations")[0].status, f.fake.count("POST", "/v1/refunds")], [["capture", "full_refund"], "done", 0]);
});

test("stripe: a refund that crashed after it was sent is finished by the schedule alone", async () => {
  const f = await paid("stripe");
  f.fake.after = request => { if (request.path === "/v1/refunds" && request.method === "POST") { f.fake.after = undefined; throw new Error("lost"); } };
  assert.equal((await f.service().reverse({ commandId: "refund-1", attemptId: id, amountMinor: 2500 })).outcome, "pending");
  await f.minutes(3);
  assert.deepEqual([f.saved("operations")[0].status, f.fake.refunds.length, f.kinds()], ["done", 1, ["capture", "full_refund"]]);
});

test("stripe: a key that may not read events still ends and records every checkout, one by one", async () => {
  const f = await reconcileStore("stripe");
  f.fake.eventsAllowed = false;
  for (const number of [1, 2, 3]) await f.service().start(cart("stripe", number));
  const [first] = f.fake.sessions.keys();
  f.fake.pay(first);
  f.at.now += 31 * MINUTE;
  for (const sessionId of [...f.fake.sessions.keys()].slice(1)) f.fake.expire(sessionId);
  const answers = await f.minutes(15);
  assert.deepEqual([answers[0].status, answers[0].summary.problem], ["degraded", "more_permissions_required"]);
  assert.deepEqual(f.saved("attempts").map(({ status }) => status), ["paid", "expired", "expired"]);
});

test("stripe: an event about an attempt another call holds is kept until that call is done", async () => {
  const f = await paid("stripe");
  f.fake.refundInDashboard(f.paymentId, 700);
  const row = f.rows.attempts.saved.get(id);
  // Whoever holds it read Stripe before the refund, and will say there is nothing left to do.
  Object.assign(row, { leaseUntil: f.at.now + 10 * MINUTE, leaseOwner: "slow" });
  await f.minutes(3);
  assert.deepEqual(f.kinds(), ["capture"]);
  Object.assign(row, { leaseUntil: 0, leaseOwner: null, dueAt: null });
  // Long after the event has left the window that is read again.
  f.at.now += HOUR;
  await f.minutes(2);
  assert.deepEqual(f.kinds(), ["capture", "partial_refund"]);
});

test("stripe: an expired page is over only as Stripe tells it: with a card tried, it is asked about", async () => {
  const f = await open("stripe");
  const session = f.fake.session();
  f.fake.intents.set("pi_tried", { id: "pi_tried", status: "processing", latest_charge: null });
  session.payment_intent = "pi_tried";
  f.at.now += 31 * MINUTE;
  f.fake.expire();
  const answers = await f.minutes(2);
  assert.deepEqual([attempt(f).status, answers.flatMap(({ summary }) => summary.ended)], ["held", []]);
  Object.assign(f.fake.intents.get("pi_tried"), { status: "succeeded", amount_received: 2500, currency: "usd", latest_charge: { status: "succeeded", amount_refunded: 0, disputed: false } });
  f.fake.emit("payment_intent.succeeded", { ...f.fake.intents.get("pi_tried"), metadata: session.metadata });
  await f.minutes(2);
  assert.deepEqual([attempt(f).status, f.kinds()], ["paid", ["capture"]]);
});

test("stripe: more events than one tick can read are all read, and another store's cost nothing", async () => {
  const f = await open("stripe");
  const theirs = structuredClone(f.fake.session());
  theirs.metadata.dinkus_store = "store_copy";
  for (let number = 0; number < 450; number += 1) f.fake.emit("checkout.session.expired", { ...theirs, id: `cs_theirs${number}`, status: "expired" });
  f.fake.pay();
  for (let number = 0; number < 150; number += 1) f.fake.emit("refund.created", { id: `re_theirs${number}`, payment_intent: `pi_theirs${number}`, status: "succeeded", amount: 1 });
  const answers = await f.minutes(12);
  within(answers);
  assert.deepEqual([f.kinds(), attempt(f).status], [["capture"], "paid"]);
  assert.equal(answers.at(-1).more, false);
  // The session and its payment, once. Nothing was asked about the other store's.
  assert.deepEqual(f.fake.calls().filter(call => !call.endsWith("/v1/events")).slice(1), [`GET /v1/checkout/sessions/${f.fake.session().id}`]);
});

test("the lease holder's crash never leaves an ending that was told but not saved", async () => {
  for (const provider of ["stripe", "authorize_net"]) {
    const f = await open(provider);
    f.at.now += HOUR;
    if (provider === "stripe") f.fake.expire();
    // Another call holds the attempt, and dies.
    Object.assign(f.rows.attempts.saved.get(id), { leaseUntil: f.at.now + 35_000, leaseOwner: "dead", attempts: 9 });
    const answer = await f.service().verify(id);
    assert.deepEqual([answer.outcome, answer.reason, answer.more, attempt(f).status], ["unknown", "busy", true, "open"], provider);
    f.at.now += MINUTE;
    const ended = await f.service().verify(id);
    assert.deepEqual([ended.outcome, ended.more, attempt(f).status], ["expired-unpaid", false, "expired"], provider);
  }
});

test("authorize.net: a capture written by a call that died before the attempt was is never ended as unpaid", async () => {
  const f = await open("authorize_net");
  f.fake.pay();
  f.at.now += MINUTE;
  await f.service().verify(id);
  Object.assign(f.rows.attempts.saved.get(id), { status: "open", paymentId: null, dueAt: new Date(f.at.now + DAY).toISOString() });
  f.at.now += 2 * HOUR;
  await f.minutes(6);
  assert.deepEqual([attempt(f).status, f.saved("ledger").length], ["paid", 1]);
});

test("authorize.net: nothing ends while a list is cut short, longer than one page, or can't be read whole", async () => {
  for (const spoil of ["short", "long"]) {
    const f = await open("authorize_net");
    f.at.now += HOUR;
    if (spoil === "long") for (let number = 0; number < 1001; number += 1) f.fake.add({ invoice: `other-${number}` });
    f.fake.before = request => {
      if (spoil !== "short" || request.name !== "getUnsettledTransactionListRequest") return undefined;
      return Response.json({ messages: { resultCode: "Ok" }, transactions: [], totalNumInResultSet: 1 });
    };
    within(await f.minutes(30));
    assert.equal(attempt(f).status, "open", spoil);
    // Made shorter again, the next whole pass ends it.
    f.fake.before = undefined;
    if (spoil === "long") f.fake.transactions.length = 0;
    await f.minutes(6);
    assert.equal(attempt(f).status, "expired", spoil);
  }
});

test("authorize.net: money that arrives after the checkout ended is still recorded", async () => {
  const f = await open("authorize_net");
  f.at.now += HOUR;
  await f.minutes(6);
  assert.equal(attempt(f).status, "expired");
  f.fake.pay();
  await f.minutes(4);
  assert.deepEqual([attempt(f).status, f.kinds()], ["paid", ["capture"]]);
});

test("authorize.net: a held payment is found without its notice, read alone every 15 minutes, and followed to its end", async () => {
  for (const end of ["approved", "declined"]) {
    const f = await open("authorize_net");
    const held = f.fake.hold();
    await f.minutes(3);
    assert.deepEqual([attempt(f).status, attempt(f).reason, f.kinds()], ["held", "held_for_review", []]);
    f.fake.requests.length = 0;
    await f.minutes(60);
    assert.ok(f.fake.count("getTransactionDetailsRequest") <= 5, String(f.fake.count("getTransactionDetailsRequest")));
    Object.assign(held, end === "approved" ? { status: "capturedPendingSettlement", code: 1 } : { status: "declined", code: 2 });
    within(await f.minutes(25));
    assert.deepEqual([attempt(f).status, f.kinds()], end === "approved" ? ["paid", ["capture"]] : ["expired", []]);
  }
});

test("authorize.net: a payment captured, settled and voided out of sight is found in its batch or list", async () => {
  const f = await open("authorize_net");
  f.fake.pay();
  f.fake.settle();
  within(await f.minutes(4));
  assert.deepEqual(f.kinds(), ["capture"]);

  const voided = await paid("authorize_net");
  voided.fake.voidInInterface(voided.paymentId);
  await voided.minutes(4);
  assert.deepEqual(voided.kinds(), ["capture", "void"]);
});

test("authorize.net: a second payment is found and told, and its notice ends once the extra one is given back", async () => {
  const f = await paid("authorize_net");
  const second = f.fake.pay();
  await f.minutes(4);
  assert.deepEqual([f.kinds(), attempt(f).status, attempt(f).reason], [["capture", "capture"], "paid", "paid_twice"]);
  f.fake.settle();
  await f.minutes(4);
  assert.equal(attempt(f).reason, "paid_twice");
  f.fake.refundInInterface(second.transId, 2500);
  await f.minutes(6);
  assert.deepEqual([f.kinds(), attempt(f).status, attempt(f).reason], [["capture", "capture", "full_refund"], "paid", null]);
});

test("authorize.net: a refund seen before its payment can be confirmed waits, and is not forgotten", async () => {
  const f = await open("authorize_net");
  const payment = f.fake.pay();
  f.fake.settle();
  payment.status = "updatingSettlement";
  const refund = f.fake.refundInInterface(payment.transId, 700);
  await f.minutes(6);
  assert.deepEqual([f.kinds(), attempt(f).status], [[], "held"]);
  payment.status = "settledSuccessfully";
  f.fake.settle();
  within(await f.minutes(70));
  assert.deepEqual([f.kinds(), f.saved("ledger")[1].providerOpId], [["capture", "partial_refund"], refund.transId]);
});

test("authorize.net: other software's payments and refunds are read once at most", async () => {
  const f = await open("authorize_net");
  const theirs = [f.fake.add({ invoice: "INV-1" }), f.fake.add({ invoice: undefined }), f.fake.add({ invoice: "0a1b2c3d.AAAAAAAAAAA" })];
  f.fake.settle();
  f.fake.refundInInterface(theirs[0].transId, 100);
  f.fake.add({ invoice: "INV-9", status: "voided" });
  await f.minutes(40);
  // The refund and the payment it names. The lists alone show that nothing else is this store's.
  assert.equal(f.fake.count("getTransactionDetailsRequest"), 2);
  assert.equal(f.saved("ledger").length, 0);
});

test("authorize.net: a refund answered 54 and a lost one are finished by the schedule, never sent twice", async () => {
  const f = await paid("authorize_net");
  assert.deepEqual((await f.service().reverse({ commandId: "refund-1", attemptId: id, amountMinor: 700 })).reason, "not_settled");
  f.fake.settle();
  f.fake.before = request => (request.body?.transactionRequest?.transactionType === "refundTransaction"
    ? Response.json({ transactionResponse: { responseCode: "3", transId: "0", errors: [{ errorCode: "54" }] }, messages: { resultCode: "Error" } }) : undefined);
  await f.minutes(65);
  assert.deepEqual([f.saved("operations")[0].status, f.saved("operations")[0].reason], ["waiting_settlement", "refund_54"]);
  f.fake.before = undefined;
  // This time it goes through and its answer is lost.
  f.fake.after = request => { if (request.body?.transactionRequest?.transactionType === "refundTransaction") { f.fake.after = undefined; throw new Error("lost"); } };
  within(await f.minutes(70));
  assert.deepEqual([f.saved("operations")[0].status, f.fake.transactions.filter(tx => tx.refTransId).length, f.kinds()], ["done", 1, ["capture", "partial_refund"]]);
});

test("authorize.net: a refund made by hand while ours waited for settlement stops ours for a person", async () => {
  const f = await paid("authorize_net");
  const command = { commandId: "refund-1", attemptId: id, amountMinor: 700 };
  assert.equal((await f.service().reverse(command)).outcome, "pending");
  // Another refund this store sent itself is no reason to stop.
  assert.equal((await f.service().reverse({ ...command, commandId: "refund-2", amountMinor: 300 })).outcome, "pending");
  f.fake.settle();
  f.fake.refundInInterface(f.paymentId, 700);
  within(await f.minutes(130));
  assert.equal(f.fake.sent("refundTransaction"), 0);
  assert.deepEqual(f.saved("operations").map(({ status, reason }) => [status, reason]), Array(2).fill(["review", "refunded_by_hand"]));
  assert.deepEqual(f.kinds(), ["capture", "partial_refund"]);

  const alone = await paid("authorize_net");
  await alone.service().reverse(command);
  await alone.service().reverse({ ...command, commandId: "refund-2", amountMinor: 300 });
  alone.fake.settle();
  await alone.minutes(130);
  assert.deepEqual([alone.fake.sent("refundTransaction"), alone.saved("operations").map(({ status }) => status)], [2, ["done", "done"]]);
});

test("authorize.net: once a day the webhook is turned back on or made again, and a broken one is said to be broken", async () => {
  const f = await reconcileStore("authorize_net");
  const health = async () => { f.at.now += DAY; const answers = await f.minutes(1); within(answers); return answers[0].webhookHealth?.status; };
  assert.equal(await health(), "repaired");
  assert.deepEqual([f.fake.webhooks.length, f.settings.keys.webhook], [1, { webhookId: f.fake.webhooks[0].webhookId, url: ANET_WEBHOOK_URL }]);
  assert.equal(await health(), "active");
  // Ten failed deliveries.
  f.fake.webhooks[0].status = "inactive";
  f.fake.requests.length = 0;
  await f.minutes(5);
  assert.equal(f.fake.count("GET webhooks"), 0, "not before a day has passed");
  assert.equal(await health(), "repaired");
  assert.equal(f.fake.webhooks[0].status, "active");
  f.fake.webhooks[0].status = "inactive";
  f.fake.before = request => (request.name === "PUT webhooks" ? new Response("", { status: 500 }) : undefined);
  assert.equal(await health(), "broken");
  assert.equal(f.settings.keys.webhook, null, "the page then stops saying that updates arrive");
  f.fake.before = request => (request.name === "GET webhooks" ? new Response("", { status: 500 }) : undefined);
  assert.equal(await health(), "unknown");
  f.fake.before = undefined;
  assert.equal(await health(), "repaired");

  const local = await reconcileStore("authorize_net", { siteUrl: "http://localhost:4321" });
  const [answer] = await local.minutes(1);
  assert.deepEqual([answer.webhookHealth.status, local.fake.count("POST webhooks")], ["none", 0]);
});

// ---- what the schedule and another call can do to each other -------------

/** Run `during` once, right after the provider carried out the request `when` picks and before its answer arrives. */
function interrupt(f, when, during) {
  let done = false;
  return { fetch: async (url, init) => {
    const response = await f.fake.fetch(url, init);
    if (!done && when(f.fake.requests.at(-1))) { done = true; await during(); }
    return response;
  } };
}

test("stripe: a refund, a dispute or a failed refund that arrives while another call is still writing is not lost", async () => {
  // The payment itself is being recorded: nothing here knows its ID yet.
  const f = await open("stripe");
  const paymentId = f.fake.pay();
  f.fake.before = ({ path }) => (path.startsWith("/v1/checkout/sessions/") ? f.fake.fail(500, { type: "api_error" }) : undefined);
  await f.minutes(1);
  f.fake.before = undefined;
  await f.service(interrupt(f, ({ path }) => path.startsWith("/v1/checkout/sessions/"), async () => {
    f.fake.refundInDashboard(paymentId, 700);
    f.fake.dispute(paymentId, "needs_response");
    await f.tick();
  })).verify(id);
  await f.minutes(5);
  assert.deepEqual(f.saved("ledger").map(row => row.operationType), ["capture", "partial_refund", "dispute_opened"]);

  // Our own refund succeeded, then failed, before it was on record.
  const own = await paid("stripe");
  const answer = await own.service(interrupt(own, ({ method, path }) => method === "POST" && path === "/v1/refunds", async () => {
    own.fake.settleRefund(own.fake.refunds[0], "failed");
    await own.tick();
  })).reverse({ commandId: "refund-1", attemptId: id, amountMinor: 700 });
  assert.equal(answer.outcome, "done", "as Stripe answered");
  await own.minutes(6);
  assert.deepEqual([attempt(own).status, attempt(own).reason], ["review", "refund_failed"]);
});

test("stripe: an outage does not take back what the owner has to be told", async () => {
  const f = await paid("stripe");
  const refund = f.fake.refundInDashboard(f.paymentId, 700);
  await f.minutes(2);
  f.fake.settleRefund(refund, "failed");
  await f.minutes(2);
  f.fake.before = ({ path }) => (path.startsWith("/v1/checkout/sessions/") ? f.fake.fail(500, { type: "api_error" }) : undefined);
  assert.equal((await f.service().verify(id)).outcome, "unknown");
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", "refund_failed"]);
  f.fake.before = ({ path }) => (path === "/v1/refunds" ? f.fake.fail(403, { type: "invalid_request_error", code: "more_permissions_required" }) : undefined);
  await f.minutes(4);
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", "refund_failed"]);
});

test("stripe: attempts that other calls keep hold of never stop the list of events from being read", async () => {
  const f = await reconcileStore("stripe");
  for (let number = 1; number <= 30; number += 1) { await f.service().start(cart("stripe", number)); f.fake.pay(); }
  const rows = [...f.rows.attempts.saved.values()];
  for (let minute = 0; minute < 10; minute += 1) {
    for (const row of rows) Object.assign(row, { leaseUntil: f.at.now + 10 * MINUTE, leaseOwner: "slow" });
    const before = f.fake.count("GET", "/v1/events");
    await f.minutes(1);
    assert.ok(f.fake.count("GET", "/v1/events") > before);
  }
  for (const row of rows) Object.assign(row, { leaseUntil: 0, leaseOwner: null });
  within(await f.minutes(30));
  assert.ok(f.saved("attempts").every(({ status }) => status === "paid"));
});

test("authorize.net: after a failed payment lookup, check for a refund by hand before retrying", async () => {
  const command = { commandId: "refund-1", attemptId: id, amountMinor: 700 };
  for (const manual of [false, true]) {
    const f = await paid("authorize_net");
    f.fake.settle();
    f.fake.before = ({ name }) => { if (name === "getTransactionDetailsRequest") throw new Error("offline"); };
    assert.equal((await f.service().reverse(command)).outcome, "pending");
    assert.equal(f.fake.sent("refundTransaction"), 0);
    f.fake.before = undefined;
    if (manual) f.fake.refundInInterface(f.paymentId, 700);

    within(await f.minutes(6));
    assert.equal(f.fake.sent("refundTransaction"), manual ? 0 : 1);
    const again = await f.service().reverse(command);
    assert.deepEqual([again.outcome, again.reason], manual ? ["review", "refunded_by_hand"] : ["done", null]);
    assert.deepEqual(f.fake.transactions.filter(tx => tx.refTransId === f.paymentId).map(tx => tx.amount), [700]);
  }
});

test("authorize.net: a refund by hand that nobody has recorded yet still stops ours", async () => {
  const f = await paid("authorize_net");
  const command = { commandId: "refund-1", attemptId: id, amountMinor: 700 };
  await f.service().reverse(command);
  f.fake.settle();
  f.at.now += 61 * MINUTE;
  f.fake.refundInInterface(f.paymentId, 700);
  // The same command again, before the schedule has seen the other refund.
  assert.deepEqual([(await f.service().reverse(command)).reason, f.fake.sent("refundTransaction")], ["refunded_by_hand", 0]);

  // Another customer's refund to a card with the same last digits is no reason to stop.
  const other = await paid("authorize_net");
  await other.service().reverse(command);
  other.fake.settle();
  other.at.now += 61 * MINUTE;
  other.fake.refundInInterface(other.fake.add({ invoice: "INV-1" }).transId, 700);
  assert.deepEqual([(await other.service().reverse(command)).outcome, other.fake.sent("refundTransaction")], ["done", 1]);

  // Nor does it matter that it settled since, whoever asks.
  const batch = await paid("authorize_net");
  await batch.service().reverse(command);
  batch.fake.settle();
  batch.at.now += 30 * MINUTE;
  batch.fake.refundInInterface(batch.paymentId, 700);
  batch.fake.settle();
  batch.at.now += 31 * MINUTE;
  assert.deepEqual([(await batch.service().reverse(command)).reason, batch.fake.sent("refundTransaction")], ["refunded_by_hand", 0]);

  // Or that the schedule stood still for days.
  const late = await paid("authorize_net");
  await late.service().reverse(command);
  late.fake.settle();
  late.fake.refundInInterface(late.paymentId, 700);
  late.at.now += DAY;
  late.fake.settle();
  late.at.now += 2 * DAY;
  within(await late.minutes(20));
  assert.deepEqual([late.fake.sent("refundTransaction"), late.saved("operations")[0].reason, late.kinds()], [0, "refunded_by_hand", ["capture", "partial_refund"]]);
});

test("authorize.net: a refund is kept until the payment it names can be read, and let go only after a day", async () => {
  const f = await paid("authorize_net");
  f.fake.settle();
  // This payment was never recorded here, and for now its details can't be read.
  Object.assign(f.rows.attempts.saved.get(id), { status: "open", paymentId: null });
  f.rows.ledger.saved.clear();
  const refund = f.fake.refundInInterface(f.paymentId, 700);
  f.fake.before = ({ name, body }) => (name === "getTransactionDetailsRequest" && body.transId === f.paymentId ? f.fake.error("E00040") : undefined);
  await f.minutes(10);
  f.fake.before = undefined;
  await f.minutes(30);
  assert.deepEqual(f.saved("ledger").map(row => [row.operationType, row.providerOpId]), [["capture", f.paymentId], ["partial_refund", refund.transId]]);

  // Ones that can never be read do not stop the rest, and are not asked about for ever.
  const stuck = await open("authorize_net");
  // Half of them carry a reference like ours, as those of another store on the same account do.
  for (let number = 0; number < 40; number += 1) {
    stuck.fake.add({ type: "refundTransaction", status: "refundPendingSettlement", refTransId: "10000", ...(number % 2 ? { invoice: `0a1b2c3d.AAAAAAAAA${number + 10}` } : {}) });
  }
  await stuck.minutes(10);
  stuck.fake.pay();
  within(await stuck.minutes(8));
  assert.deepEqual(stuck.kinds(), ["capture"]);
  await stuck.minutes(48 * 60);
  // But a payment of one of our checkouts is: ended as unpaid, its order would be lost.
  const listed = await open("authorize_net");
  listed.fake.pay();
  listed.fake.before = ({ name }) => (name === "getTransactionDetailsRequest" ? listed.fake.error("E00040") : undefined);
  await listed.minutes(72 * 60);
  assert.notEqual(attempt(listed).status, "expired");
  listed.fake.before = undefined;
  await listed.minutes(90);
  assert.deepEqual([attempt(listed).status, listed.kinds()], ["paid", ["capture"]]);

  const asked = stuck.fake.count("getTransactionDetailsRequest");
  await stuck.minutes(120);
  assert.equal(stuck.fake.count("getTransactionDetailsRequest"), asked);
  assert.equal((await stuck.minutes(1))[0].status, "ok");
});

test("authorize.net: a refund voided in the moment before it was on record is still noticed", async () => {
  const f = await paid("authorize_net");
  f.fake.settle();
  const answer = await f.service(interrupt(f, ({ body }) => body?.transactionRequest?.transactionType === "refundTransaction", async () => {
    f.fake.voidInInterface(f.fake.transactions.at(-1).transId);
    for (let ticks = 0; ticks < 4; ticks += 1) await f.tick();
  })).reverse({ commandId: "refund-1", attemptId: id, amountMinor: 700 });
  assert.equal(answer.outcome, "done", "as Authorize.net answered");
  within(await f.minutes(10));
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", "refund_voided"]);
});

test("authorize.net: a payment first seen as a chargeback is proven as taken, and then as disputed", async () => {
  const f = await open("authorize_net");
  const payment = f.fake.pay();
  f.fake.settle();
  payment.status = "chargeback";
  f.at.now += 2 * DAY;
  within(await f.minutes(30));
  assert.deepEqual([f.kinds(), attempt(f).status, attempt(f).reason], [["capture", "dispute_opened"], "review", "payment_chargeback"]);
});

test("authorize.net: a dispute at the last moment and its end months later are both found", async () => {
  const f = await paid("authorize_net");
  f.fake.settle();
  await f.minutes(5);
  f.at.now += 118 * DAY;
  f.payment.status = "chargeback";
  await f.minutes(30);
  f.at.now += 80 * DAY;
  f.payment.status = "chargebackReversal";
  within(await f.minutes(30));
  assert.deepEqual([f.kinds(), attempt(f).status, attempt(f).reason], [["capture", "dispute_opened", "dispute_won"], "paid", null]);
});

test("authorize.net: a list read before the checkout was over says nothing about its last moment", async () => {
  const f = await open("authorize_net");
  // The answer takes longer than what is left of the checkout.
  f.at.now = settlesAt(attempt(f)) - 1000;
  f.fake.before = ({ name }) => { if (name === "getSettledBatchListRequest") f.at.now += 5000; };
  assert.notEqual((await f.service().verify(id)).outcome, "expired-unpaid");
  f.fake.before = undefined;
  assert.equal((await f.service().verify(id)).outcome, "expired-unpaid");
});

test("authorize.net: a refund that waited stays within 30 calls with every list at its longest, by itself and in a tick", async () => {
  for (const how of ["reverse", "tick"]) {
    const f = await paid("authorize_net");
    const command = { commandId: "refund-1", attemptId: id, amountMinor: 700 };
    await f.service().reverse(command);
    f.fake.settle();
    // Two pages of this order's records, 1,500 unsettled payments, five batches, and two refunds to the same card.
    for (let number = 0; number < 150; number += 1) f.rows.ledger.saved.set(`old-${number}`, { orderId: "order:1001", dueAt: "", operationType: "capture", providerOpId: `old-${number}`, createdAt: "" });
    for (let number = 0; number < 1500; number += 1) f.fake.add({ invoice: `other-${number}` });
    for (let batch = 1; batch <= 4; batch += 1) { f.at.now += 14 * MINUTE; f.fake.add({ invoice: "other", batchId: `b${batch}`, status: "settledSuccessfully", settledAt: f.at.now }); }
    for (const payment of f.fake.transactions.slice(-2)) f.fake.refundInInterface(payment.transId, 100);
    f.at.now += 10 * MINUTE;
    let calls = 2;
    const count = work => (...args) => { calls += 1; return work(...args); };
    if (how === "reverse") {
      const storage = Object.fromEntries(Object.entries(f.storage).map(([name, rows]) => [name, Object.fromEntries(Object.entries(rows).map(([method, call]) => [method, count(call)]))]));
      assert.equal((await f.service({ storage, fetch: count(f.fake.fetch) }).reverse(command)).outcome, "done");
      assert.ok(calls <= 30, `${calls} calls`);
      assert.ok(calls >= 22, `${calls}: this was meant to be the longest path`);
    } else {
      within(await f.minutes(12));
      assert.equal(f.saved("operations")[0].status, "done", "the schedule has room for it as well");
    }
    assert.equal(f.fake.sent("refundTransaction"), 1);
  }
});

test("authorize.net: a second payment that was charged back before anyone read it is proven as well", async () => {
  const f = await paid("authorize_net");
  const second = f.fake.pay();
  f.fake.settle();
  second.status = "chargeback";
  within(await f.minutes(30));
  assert.deepEqual(f.saved("ledger").map(row => [row.operationType, row.providerOpId]).slice(1), [["capture", second.transId], ["dispute_opened", second.transId]]);
  assert.deepEqual([attempt(f).status, attempt(f).reason, attempt(f).paymentId], ["paid", null, f.paymentId]);
});

test("authorize.net: a call that died between the ledger and the attempt is made good", async () => {
  // It had written the dispute.
  const f = await paid("authorize_net");
  f.fake.settle();
  await f.minutes(5);
  f.payment.status = "chargeback";
  const { updateIf } = f.storage.attempts;
  let claimed = false;
  const dying = { ...f.storage, attempts: { ...f.storage.attempts, updateIf: (...args) => {
    if (claimed) throw new Error("died");
    claimed = true;
    return updateIf(...args);
  } } };
  await assert.rejects(f.service({ storage: dying }).verify(id), /died/);
  assert.deepEqual([f.saved("ledger").at(-1).operationType, attempt(f).status], ["dispute_opened", "paid"]);
  f.at.now += DAY;
  within(await f.minutes(30));
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", "payment_chargeback"]);
});

test("authorize.net: our own void or refund of one of two payments ends the owner's alert, and so does the daily look", async () => {
  for (const settled of [false, true]) {
    const f = await paid("authorize_net");
    f.fake.pay();
    if (settled) f.fake.settle();
    await f.minutes(5);
    assert.equal(attempt(f).reason, "paid_twice");
    assert.equal((await f.service().reverse({ commandId: "refund-1", attemptId: id, amountMinor: 2500 })).outcome, "done");
    await f.minutes(2);
    assert.deepEqual([attempt(f).status, attempt(f).reason], ["paid", null], settled ? "refund" : "void");
  }
  // The call that recorded it died before it said so.
  const stale = await paid("authorize_net");
  Object.assign(stale.rows.attempts.saved.get(id), { reason: "paid_twice" });
  stale.at.now += DAY;
  within(await stale.minutes(3));
  assert.equal(attempt(stale).reason, null);
});

test("a store with nothing to do is never told to call again at once", async () => {
  for (const provider of ["stripe", "authorize_net"]) {
    const f = await paid(provider);
    await f.minutes(10);
    // Long enough for every order of the work.
    const answers = await f.minutes(24);
    assert.deepEqual([answers.filter(({ more }) => more).length, answers.filter(({ status }) => status !== "ok").length], [0, 0], provider);
    assert.ok(Math.max(...answers.map(({ summary }) => summary.calls)) <= 12, provider);
  }
});

test("authorize.net: rows that can't be ended never hide abandoned carts behind them", async () => {
  const f = await open("authorize_net");
  const row = attempt(f);
  for (let number = 0; number < 250; number += 1) {
    f.rows.attempts.saved.set(`later-${number}`, { ...row, id: `later-${number}`, invoiceRef: `later-${number}`, status: "paid", paymentId: `${number}`, dueAt: new Date(f.at.now + 2 * HOUR + number).toISOString() });
  }
  f.at.now += 40 * MINUTE;
  within(await f.minutes(8));
  assert.equal(attempt(f).status, "expired");
});

test("authorize.net: a second card used while the first is held keeps its checkout from ending as unpaid, however long it can't be read", async () => {
  const f = await open("authorize_net");
  const held = f.fake.hold();
  await f.minutes(3);
  assert.equal(attempt(f).status, "held");
  const second = f.fake.pay();
  f.fake.before = ({ name, body }) => (name === "getTransactionDetailsRequest" && body.transId === second.transId ? f.fake.error("E00040") : undefined);
  await f.minutes(4);
  // The first one is declined, and a lookup too long to finish puts the checkout back to open.
  Object.assign(held, { status: "declined", code: 2 });
  Object.assign(f.rows.attempts.saved.get(id), { status: "open", paymentId: null, dueAt: new Date(settlesAt(attempt(f)) + 6 * HOUR).toISOString() });
  within(await f.minutes(5 * 60));
  assert.equal(attempt(f).status, "open");
  f.fake.before = undefined;
  await f.minutes(70);
  assert.deepEqual([attempt(f).status, f.kinds()], ["paid", ["capture"]]);
});

test("authorize.net: a dispute that was won ends the review even if the call that recorded it died", async () => {
  const f = await paid("authorize_net");
  f.fake.settle();
  await f.minutes(5);
  f.payment.status = "chargebackReversal";
  f.at.now += DAY;
  await f.minutes(10);
  assert.equal(f.saved("ledger").at(-1).operationType, "dispute_won");
  Object.assign(f.rows.attempts.saved.get(id), { status: "review", reason: "payment_chargeback", dueAt: null });
  // The tick that read it died before it saved its place.
  const [[key, { value }]] = f.rows.cursors.saved;
  const state = JSON.parse(value.value);
  state.sweep.seen = [];
  f.rows.cursors.saved.set(key, { value: { ...value, value: JSON.stringify(state) }, revision: "x" });
  f.at.now += DAY;
  within(await f.minutes(10));
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["paid", null]);
});

test("stripe: the end of a dispute is never handed out before its beginning, however few events fit", async () => {
  const f = await paid("stripe");
  // Three others are due first, so the two of one dispute do not both fit.
  const [capture] = f.saved("ledger");
  for (let number = 0; number < 3; number += 1) {
    f.rows.ledger.saved.set(`older-${number}`, { ...capture, id: `older-${number}`, providerOpId: `older-${number}`, orderId: `order:old-${number}`, ackedAt: null, dueAt: new Date(f.at.now).toISOString() });
  }
  f.fake.closeDispute(f.fake.dispute(f.paymentId, "needs_response"), "lost");
  for (const { proofs } of await f.minutes(12, { ack: false })) {
    const kinds = proofs.map(({ evidence }) => evidence.operationType);
    assert.ok(!kinds.includes("dispute_lost") || f.told.some(({ evidence }) => evidence.operationType === "dispute_opened"), kinds.join());
  }
  const order = f.kinds().filter(kind => kind.startsWith("dispute"));
  assert.deepEqual([order[0], order.includes("dispute_lost")], ["dispute_opened", true]);
});

// ---- a schedule that can't see is not ok, and money that never arrived is not paid ------

test("stripe: a key that reads events but not payments makes the schedule say so, until it may", async () => {
  const f = await open("stripe");
  f.fake.pay();
  f.fake.unreadable = ["sessions", "payment_intents", "refunds", "disputes"];
  const [first, ...rest] = await f.minutes(4);
  assert.deepEqual([first.status, first.summary.problem], ["degraded", "more_permissions_required"]);
  // Said with every try, and nothing is made up meanwhile.
  assert.ok(rest.some(({ status }) => status === "degraded"));
  assert.deepEqual([f.kinds(), attempt(f).status, attempt(f).reason], [[], "open", "more_permissions_required"]);
  f.fake.unreadable = [];
  const answers = await f.minutes(4);
  assert.deepEqual([f.kinds(), attempt(f).status, answers.at(-1).status, answers.at(-1).summary.problem], [["capture"], "paid", "ok", null]);
});

test("stripe: refunds that can't be read are reported, though the payment itself was", async () => {
  const f = await paid("stripe");
  f.fake.refundInDashboard(f.paymentId, 700);
  f.fake.unreadable = ["refunds"];
  const [answer] = await f.minutes(1);
  assert.deepEqual([answer.status, answer.summary.problem, f.kinds()], ["degraded", "more_permissions_required", ["capture"]]);
  f.fake.unreadable = [];
  assert.equal((await f.minutes(4)).at(-1).status, "ok");
  assert.deepEqual(f.kinds(), ["capture", "partial_refund"]);
});

test("stripe: a refund of ours that Stripe can't take right now is reported, and made later", async () => {
  const f = await paid("stripe");
  f.fake.before = ({ method, path }) => (method === "POST" && path === "/v1/refunds" ? f.fake.fail(500, { type: "api_error" }) : undefined);
  assert.equal((await f.service().reverse({ commandId: "refund-1", attemptId: id, amountMinor: 700 })).outcome, "pending");
  const [answer] = await f.minutes(1);
  assert.equal(answer.status, "degraded");
  f.fake.before = undefined;
  await f.minutes(4);
  assert.deepEqual([f.saved("operations")[0].status, f.kinds()], ["done", ["capture", "partial_refund"]]);
});

test("authorize.net: details that can't be read for a held payment are reported", async () => {
  const f = await open("authorize_net");
  f.fake.hold();
  await f.minutes(3);
  assert.equal(attempt(f).status, "held");
  f.fake.before = ({ name }) => (name === "getTransactionDetailsRequest" ? f.fake.error("E00011") : undefined);
  assert.ok((await f.minutes(16)).some(({ status, summary }) => status === "degraded" && summary.problem === "E00011"));
  f.fake.before = undefined;
  assert.equal((await f.minutes(20)).at(-1).status, "ok");
});

test("a tick that runs out of calls has more to do, and nothing has failed", async () => {
  for (const provider of ["stripe", "authorize_net"]) {
    // Wherever the calls end, and whichever kind of work goes first.
    for (let calls = 9; calls <= CALL_LIMIT; calls += 1) {
      for (let turn = 0; turn < 3; turn += 1) {
        const f = await open(provider);
        f.fake.pay();
        f.at.now += MINUTE;
        const row = f.rows.attempts.saved.get(id);
        Object.assign(row, { dueAt: new Date(f.at.now).toISOString() });
        f.rows.cursors.saved.set(`${provider}:${row.merchantAccountId}:test`, { value: { value: JSON.stringify({ turn }), updatedAt: "" }, revision: "x" });
        const budget = createBudget();
        for (let used = calls; used < CALL_LIMIT; used += 1) await budget.counted(async () => {})();
        const answer = await reconcile({
          budget, storage: budget.storage(f.storage), fetch: budget.fetch(f.fake.fetch), ring, keys: f.settings.keys, siteUrl: "", now: f.now,
          newId: () => "short", saveWebhook: async () => true,
        });
        assert.deepEqual([answer.status, answer.summary.problem], ["ok", null], `${provider}, ${calls} calls, turn ${turn}`);
      }
    }
  }
});

test("a provider that keeps a call waiting until the tick is over is reported", async t => {
  const f = await open("stripe");
  Object.assign(f.rows.attempts.saved.get(id), { dueAt: new Date(f.at.now).toISOString() });
  f.rows.cursors.saved.set(`stripe:${attempt(f).merchantAccountId}:test`, { value: { value: JSON.stringify({ turn: 1 }), updatedAt: "" }, revision: "x" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const budget = createBudget(f.now);
  const never = () => new Promise(() => { setImmediate(() => { f.at.now += 25_000; t.mock.timers.tick(25_000); }); });
  const answer = await reconcile({
    budget, storage: budget.storage(f.storage), fetch: budget.fetch(never), ring, keys: f.settings.keys, siteUrl: "", now: f.now,
    newId: () => "waiting", saveWebhook: async () => true,
  });
  assert.deepEqual([answer.status, answer.summary.problem], ["degraded", "stripe_timeout"]);
});

/** What becomes of a transaction in the batch it should have settled in. */
const unsettle = (f, tx, status) => {
  f.fake.settle();
  Object.assign(f.fake.find(tx.transId), { status });
};

test("authorize.net: a recorded payment that then fails to settle or is returned is put in front of the owner", async () => {
  for (const status of ["settlementError", "declined", "generalError", "returnedItem"]) {
    const f = await paid("authorize_net");
    unsettle(f, f.payment, status);
    within(await f.minutes(6));
    assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", `payment_${status}`], status);
    // It stays so whoever looks next, no event is made up for it, and it is not asked about for ever.
    await f.service().verify(id);
    assert.deepEqual([attempt(f).status, f.kinds()], ["review", ["capture"]], status);
    f.fake.requests.length = 0;
    await f.minutes(30);
    assert.equal(f.fake.count("getTransactionDetailsRequest"), 0, status);
  }
});

test("authorize.net: a settlement error is seen while its payment is still on the unsettled list", async () => {
  const f = await paid("authorize_net");
  f.payment.status = "settlementError";
  within(await f.minutes(4));
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", "payment_settlementError"]);
  // It settles after all, in a later batch.
  Object.assign(f.payment, { status: "settledSuccessfully", batchId: "late", settledAt: f.at.now });
  within(await f.minutes(6));
  assert.deepEqual([attempt(f).status, attempt(f).reason, f.kinds()], ["paid", null, ["capture"]]);
});

test("authorize.net: a payment returned weeks after it settled is found by the daily look", async () => {
  const f = await paid("authorize_net");
  f.fake.settle();
  await f.minutes(6);
  f.at.now += 20 * DAY;
  await f.minutes(30);
  assert.equal(attempt(f).status, "paid");
  f.payment.status = "returnedItem";
  f.at.now += DAY;
  within(await f.minutes(30));
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", "payment_returnedItem"]);
});

test("authorize.net: a recorded refund that then fails to settle is put in front of the owner, whoever made it", async () => {
  for (const status of ["settlementError", "declined", "returnedItem"]) {
    for (const how of ["by hand", "ours"]) {
      const f = await paid("authorize_net");
      f.fake.settle();
      if (how === "ours") assert.equal((await f.service().reverse({ commandId: "refund-1", attemptId: id, amountMinor: 2500 })).outcome, "done");
      else f.fake.refundInInterface(f.paymentId, 2500);
      await f.minutes(6);
      assert.deepEqual([f.kinds(), attempt(f).status], [["capture", "full_refund"], "paid"]);
      unsettle(f, f.fake.transactions.at(-1), status);
      within(await f.minutes(6));
      assert.deepEqual([attempt(f).status, attempt(f).reason, f.kinds().length], ["review", "refund_voided", 2], `${status}, ${how}`);
    }
  }
});

test("authorize.net: cards that were simply declined are never read one by one", async () => {
  const f = await open("authorize_net");
  for (let number = 0; number < 40; number += 1) f.fake.decline();
  f.fake.add({ status: "settlementError", invoice: "INV-1" });
  await f.minutes(6);
  f.fake.settle();
  within(await f.minutes(6));
  assert.deepEqual([f.fake.count("getTransactionDetailsRequest"), f.saved("ledger").length, attempt(f).status], [0, 0, "open"]);
});

test("authorize.net: a returned payment already marked seen by an older cursor is re-evaluated after upgrade", async () => {
  const f = await paid("authorize_net");
  f.fake.settle();
  await f.minutes(6);
  assert.equal(attempt(f).status, "paid");
  const cursorId = `authorize_net:${attempt(f).merchantAccountId}:test`;
  const saved = await f.storage.cursors.getVersioned(cursorId);
  assert.ok(saved, `missing cursor ${cursorId}`);
  const parsed = JSON.parse(saved.value.value);
  parsed.sweep.seen = [...parsed.sweep.seen, `${f.paymentId}:returnedItem`];
  delete parsed.sweep.returnedRescanned;
  parsed.sweep.scan = { at: f.at.now + 10 * DAY, from: null, queue: [], page: 1 };
  assert.equal((await f.storage.cursors.compareAndSet(cursorId, saved.revision, { ...saved.value, value: JSON.stringify(parsed) })).applied, true);
  f.payment.status = "returnedItem";
  within(await f.minutes(6));
  assert.deepEqual([attempt(f).status, attempt(f).reason], ["review", "payment_returnedItem"]);
});

test("stripe: a provider failure on the final permitted work call still reports degraded", async () => {
  const f = await open("stripe");
  Object.assign(f.rows.attempts.saved.get(id), { dueAt: new Date(f.at.now).toISOString() });
  f.rows.cursors.saved.set(`stripe:${attempt(f).merchantAccountId}:test`, { value: { value: JSON.stringify({ turn: 1 }), updatedAt: "" }, revision: "x" });
  let failedOnce = false;
  let exhaustedAtFailure = null;
  const budget = createBudget();
  const wrappedFetch = budget.fetch(async () => {
    failedOnce = true;
    budget.reserve(CALL_LIMIT - budget.used());
    exhaustedAtFailure = budget.exhausted();
    return new Response(JSON.stringify({ error: { message: "down", type: "api_error" } }), { status: 500, headers: { "content-type": "application/json" } });
  });
  const answer = await reconcile({
    budget, storage: budget.storage(f.storage), fetch: wrappedFetch, ring, keys: f.settings.keys, siteUrl: "", now: f.now,
    newId: () => "final-call", saveWebhook: async () => true,
  });
  assert.equal(failedOnce, true);
  assert.equal(exhaustedAtFailure, false);
  assert.equal(answer.status, "degraded");
  assert.ok(answer.summary.problem);
});

/** Strict 30-call EmDash sandbox bridge meter for Authorize.net sweep tests. Throws on call 31. */
function meteredTickRunner(f) {
  const seenInQueries = [];
  const ledgerGetManySizes = [];
  const tickBridgeCalls = [];
  let exhaustedCount = 0;

  async function runMeteredTick() {
    let calls = 0;
    const take = name => {
      if (calls >= CALL_LIMIT) {
        throw new Error(`SANDBOX_BRIDGE_LIMIT (${CALL_LIMIT}) exceeded on ${name}`);
      }
      calls += 1;
    };
    const meterRows = (name, rows) => ({
      get: async id => { take(`${name}.get`); return rows.get(id); },
      getMany: async ids => {
        take(`${name}.getMany`);
        if (name === "ledger") ledgerGetManySizes.push(ids.length);
        return rows.getMany(ids);
      },
      compareAndSet: async (id, rev, data) => { take(`${name}.compareAndSet`); return rows.compareAndSet(id, rev, data); },
      updateIf: async (id, args) => { take(`${name}.updateIf`); return rows.updateIf(id, args); },
      query: async opts => {
        take(`${name}.query`);
        const inRefs = opts?.where?.invoiceRef?.in;
        if (Array.isArray(inRefs)) seenInQueries.push(inRefs);
        return rows.query(opts);
      },
    });
    const meteredStorage = {
      attempts: meterRows("attempts", f.storage.attempts),
      ledger: meterRows("ledger", f.storage.ledger),
      operations: meterRows("operations", f.storage.operations),
      cursors: {
        getVersioned: async id => { take("cursors.getVersioned"); return f.storage.cursors.getVersioned(id); },
        compareAndSet: async (id, rev, data) => { take("cursors.compareAndSet"); return f.storage.cursors.compareAndSet(id, rev, data); },
      },
    };
    const meteredFetch = async (url, init) => {
      take("http.fetch");
      return f.fake.fetch(url, init);
    };
    const budget = createBudget(f.now);
    // Simulate the 2 settings bridge calls (`provider_keys` + `host_proof_key`) made by `runReconcile`.
    await budget.counted(async () => { take("settings.getVersioned"); })();
    await budget.counted(async () => { take("settings.get"); })();
    const answer = await reconcile({
      budget,
      storage: budget.storage(meteredStorage),
      fetch: budget.fetch(meteredFetch),
      ring,
      keys: f.settings.keys,
      siteUrl: "https://shop.example",
      now: f.now,
      newId: () => "metered-worker",
      saveWebhook: budget.counted(async webhook => {
        take("settings.compareAndSet");
        f.settings.keys = { ...f.settings.keys, webhook };
        return true;
      }),
    });
    if (budget.exhausted()) exhaustedCount += 1;
    assert.equal(answer.summary.calls, calls);
    assert.ok(calls <= CALL_LIMIT, `bridge calls ${calls} exceeded ${CALL_LIMIT}`);
    tickBridgeCalls.push(calls);
    return answer;
  }

  return {
    tickBridgeCalls,
    seenInQueries,
    ledgerGetManySizes,
    exhaustedCount: () => exhaustedCount,
    runMeteredTick,
    async drainAll({ maxTicks = 400 } = {}) {
      const answers = [];
      for (let i = 0; i < maxTicks; i += 1) {
        f.at.now += MINUTE;
        const answer = await runMeteredTick();
        answers.push(answer);
        if (answer.proofs.length > 0) {
          await acknowledge(f.storage, { ledgerIds: answer.proofs.map(({ ledgerId }) => ledgerId) }, f.at.now);
        }
        const cursorRow = [...f.rows.cursors.saved.values()][0];
        const sweep = cursorRow ? JSON.parse(cursorRow.value.value).sweep : null;
        if (!answer.more && sweep?.pass === null && sweep?.waiting?.length === 0 &&
          f.saved("ledger").every(row => row.ackedAt !== null) &&
          f.saved("attempts").every(row => row.dueAt === null || Date.parse(row.dueAt) > f.at.now)) {
          break;
        }
      }
      return answers;
    },
  };
}

test("authorize.net: 1,000-transaction settled page batches ledger.getMany, deduplicates invoiceRef queries, and stays within 30 bridge calls", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredTickRunner(f);
  const matchingCount = 25;
  for (let i = 1; i <= matchingCount; i += 1) {
    await f.service().start(cart("authorize_net", i));
    const tx = f.fake.pay();
    // Duplicate invoiceRef transactions (declined retries + voided) on the same checkout.
    f.fake.add({ invoice: tx.invoice, status: "declined", code: 2 });
    f.fake.add({ invoice: tx.invoice, status: "voided", code: 1 });
  }
  // Fill the rest of the 1,000-transaction page with shared-account OUR_REFERENCE-shaped settled transactions + settled voids.
  for (let i = f.fake.transactions.length; i < 600; i += 1) {
    f.fake.add({ invoice: `0a1b2c3d.other${String(i).padStart(6, "0")}` });
  }
  for (let i = f.fake.transactions.length; i < 1000; i += 1) {
    f.fake.add({ invoice: `other-${i}`, status: "voided", submittedAt: f.at.now - 2 * HOUR });
  }
  f.fake.settle();
  f.fake.requests.length = 0;

  const answers = await meter.drainAll({ maxTicks: 80 });
  assert.ok(answers.every(a => a.status === "ok" && a.summary.calls <= CALL_LIMIT));
  assert.equal(meter.exhaustedCount(), 0, "sweep should pause cleanly before exhausting the call budget");
  assert.ok(Math.max(...meter.tickBridgeCalls) <= CALL_LIMIT);
  for (const refs of meter.seenInQueries) {
    assert.equal(new Set(refs).size, refs.length, "attempts.query invoiceRef IN list must be deduplicated");
    assert.ok(refs.length <= 50);
  }
  // A 1,000-transaction page must batch ledger lookups instead of calling getMany per transaction or per 50 rows.
  assert.ok(meter.ledgerGetManySizes.some(size => size >= 1500), `expected batched ledger.getMany, got sizes ${meter.ledgerGetManySizes}`);
  assert.equal(f.saved("attempts").filter(r => r.status === "paid").length, matchingCount);
  assert.equal(f.saved("ledger").length, matchingCount);
  assert.ok(f.saved("ledger").every(r => r.ackedAt !== null));
});

test("authorize.net: large matching page (>200 waiting + recent voided) resumes mid-page across ticks within 30 bridge calls without dropping rows", async () => {
  for (const mode of ["unsettled", "settled"]) {
    const f = await reconcileStore("authorize_net");
    const meter = meteredTickRunner(f);
    const matchingCount = 240;
    for (let i = 1; i <= matchingCount; i += 1) {
      await f.service().start(cart("authorize_net", i));
      f.fake.pay();
    }
    // Add 550 recent voided transactions (< 1 hour old) so the page exceeds 750 items.
    for (let i = 0; i < 550; i += 1) {
      f.fake.add({ invoice: `void-${i}`, status: "voided", submittedAt: f.at.now - 5 * MINUTE });
    }
    if (mode === "settled") f.fake.settle();
    f.fake.requests.length = 0;

    const answers = await meter.drainAll({ maxTicks: 320 });
    assert.ok(answers.every(a => a.status === "ok" && a.summary.calls <= CALL_LIMIT), `${mode}: exceeded 30 calls`);
    assert.equal(meter.exhaustedCount(), 0, `${mode}: hit BudgetError mid-page`);
    for (const refs of meter.seenInQueries) {
      assert.equal(new Set(refs).size, refs.length);
    }
    const cursorRow = [...f.rows.cursors.saved.values()][0];
    const sweep = JSON.parse(cursorRow.value.value).sweep;
    assert.equal(sweep.waiting.length, 0, `${mode}: waiting queue must drain completely`);
    assert.equal(sweep.pass, null, `${mode}: pass should finish cleanly`);
    assert.equal(f.saved("attempts").filter(r => r.status === "paid").length, matchingCount, `${mode}: all rows settled`);
    assert.equal(f.saved("ledger").length, matchingCount, `${mode}: no duplicate or missing ledger rows`);
    assert.ok(f.saved("ledger").every(r => r.ackedAt !== null));
  }
});

test("authorize.net: pre-upgrade stored ledger, attempt, operation, and SweepCursor resume cleanly within 30 bridge calls", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredTickRunner(f);

  // Seed legacy attempts without post-upgrade optional fields (`flow`, `cancelRequested`, `inFlightSubmission`, `scannedTo`).
  await f.service().start(cart("authorize_net", 1001));
  const paidTx = f.fake.pay();
  await f.service().start(cart("authorize_net", 1002));
  const pendingTx = f.fake.pay();
  await f.service().start(cart("authorize_net", 1003));
  const batchId = f.fake.settle();

  const stripPostUpgradeFields = (row) => {
    const copy = structuredClone(row);
    delete copy.flow;
    delete copy.cancelRequested;
    delete copy.inFlightSubmission;
    delete copy.scannedTo;
    return copy;
  };
  const a1 = stripPostUpgradeFields(f.rows.attempts.saved.get("attempt-1001"));
  const a2 = stripPostUpgradeFields(f.rows.attempts.saved.get("attempt-1002"));
  const a3 = stripPostUpgradeFields(f.rows.attempts.saved.get("attempt-1003"));
  const legacyExpiredAt = new Date(f.at.now - 2 * HOUR).toISOString();
  Object.assign(a1, {
    status: "paid", paymentId: paidTx.transId, dueAt: null,
    sessionId: "legacy-token-1001", sessionUrl: "https://test.authorize.net/payment/payment",
  });
  Object.assign(a2, {
    status: "open", paymentId: null, dueAt: new Date(f.at.now + 6 * HOUR).toISOString(),
    sessionId: "legacy-token-1002", sessionUrl: "https://test.authorize.net/payment/payment",
  });
  Object.assign(a3, {
    status: "open", paymentId: null, createdAt: legacyExpiredAt,
    requestExpiresAt: Math.floor((f.at.now - 2 * HOUR) / 1000),
    sessionId: "legacy-token-1003", sessionUrl: "https://test.authorize.net/payment/payment",
    sessionExpiresAt: Math.floor((f.at.now - 2 * HOUR) / 1000),
    dueAt: new Date(f.at.now + 4 * HOUR).toISOString(),
  });
  f.rows.attempts.saved.set("attempt-1001", a1);
  f.rows.attempts.saved.set("attempt-1002", a2);
  f.rows.attempts.saved.set("attempt-1003", a3);

  // Pre-upgrade unacked ledger row for attempt-1001 and completed reversal record.
  const preLedgerId = `authorize_net:${MERCHANT}:test:capture:${paidTx.transId}`;
  f.rows.ledger.saved.set(preLedgerId, {
    id: preLedgerId,
    provider: "authorize_net",
    merchantAccountId: MERCHANT,
    mode: "test",
    storeId: "store_demo_001",
    orderId: "order:1001",
    lockVersion: 1,
    operationType: "capture",
    providerOpId: paidTx.transId,
    amountMinor: 2500,
    currency: "USD",
    dueAt: new Date(f.at.now).toISOString(),
    leaseUntil: 0,
    leaseOwner: null,
    attempts: 0,
    createdAt: new Date(f.at.now - MINUTE).toISOString(),
    updatedAt: new Date(f.at.now - MINUTE).toISOString(),
    ackedAt: null,
  });
  f.rows.operations.saved.set("rev-pre-1", {
    id: "rev-pre-1",
    provider: "authorize_net",
    merchantAccountId: MERCHANT,
    mode: "test",
    storeId: "store_demo_001",
    orderId: "order:1001",
    lockVersion: 1,
    amountMinor: 2500,
    currency: "USD",
    attemptId: "attempt-1001",
    operationType: "full_refund",
    paymentId: paidTx.transId,
    refundRef: "legacy-ref-1",
    status: "done",
    providerOpId: paidTx.transId,
    sentAt: new Date(f.at.now - MINUTE).toISOString(),
    reason: null,
    dueAt: null,
    leaseUntil: 0,
    leaseOwner: null,
    attempts: 1,
    createdAt: new Date(f.at.now - MINUTE).toISOString(),
    updatedAt: new Date(f.at.now - MINUTE).toISOString(),
  });

  // Pre-upgrade SweepCursor (no `returnedRescanned`, no `pass.skip`).
  const cursorId = `authorize_net:${MERCHANT}:test`;
  const preUpgradeCursor = {
    turn: 0,
    events: null,
    sweep: {
      since: f.at.now - 3 * DAY,
      settledTo: f.at.now - DAY,
      cuts: 0,
      seen: [`${paidTx.transId}:capture`, `${paidTx.transId}:returnedItem`],
      waiting: [],
      pass: {
        at: f.at.now,
        stage: "batches",
        page: 1,
        whole: true,
        queue: [batchId],
        until: f.at.now,
        last: true,
        cut: false,
      },
      scan: { at: f.at.now, from: null, queue: [], page: 1 },
      health: { status: "active", at: f.at.now, next: f.at.now + DAY },
    },
  };
  await f.storage.cursors.compareAndSet(cursorId, null, { value: JSON.stringify(preUpgradeCursor), updatedAt: new Date(f.at.now).toISOString() });

  const answers = await meter.drainAll({ maxTicks: 20 });
  assert.ok(answers.every(a => a.status === "ok" && a.summary.calls <= CALL_LIMIT));
  assert.equal(meter.exhaustedCount(), 0);
  assert.equal(f.rows.attempts.saved.get("attempt-1001").status, "paid");
  assert.equal(f.rows.attempts.saved.get("attempt-1002").status, "paid");
  assert.equal(f.rows.attempts.saved.get("attempt-1002").paymentId, pendingTx.transId);
  assert.equal(f.rows.attempts.saved.get("attempt-1003").status, "expired");
  assert.equal(f.saved("ledger").length, 2, "pre-upgrade capture preserved without duplication and new capture added");
  assert.ok(f.saved("ledger").every(row => row.ackedAt !== null));
  const upgradedSweep = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.equal(upgradedSweep.returnedRescanned, true);
  assert.equal(upgradedSweep.pass, null);
});

test("authorize.net: 1,000-transaction page with 1,000 unique references pauses across ticks within 30 bridge calls without re-querying unmatched refs", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredTickRunner(f);
  const matchingCount = 20;
  for (let i = 1; i <= matchingCount; i += 1) {
    await f.service().start(cart("authorize_net", i));
    f.fake.pay();
  }
  for (let i = f.fake.transactions.length; i < 1000; i += 1) {
    f.fake.add({ invoice: `0a1b2c3d.uniq${String(i).padStart(7, "0")}` });
  }
  f.fake.settle();
  f.fake.requests.length = 0;

  const answers = await meter.drainAll({ maxTicks: 80 });
  assert.ok(answers.every(a => a.status === "ok" && a.summary.calls <= CALL_LIMIT));
  assert.equal(meter.exhaustedCount(), 0);
  assert.ok(f.fake.count("getTransactionListRequest") >= 2, "expected multi-tick pause on 1,000 unique refs");
  const allQueried = meter.seenInQueries.flat();
  assert.equal(allQueried.length, 1000, "every unique ref queried exactly once");
  assert.equal(new Set(allQueried).size, allQueried.length, "no already-checked unmatched ref may be re-queried across ticks");
  assert.equal(f.saved("attempts").filter(r => r.status === "paid").length, matchingCount);
  assert.equal(f.saved("ledger").length, matchingCount);
  assert.ok(f.saved("ledger").every(r => r.ackedAt !== null));
});

test("authorize.net: paused settled page left-shift and index-0 insertion never skip or duplicate transactions", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredTickRunner(f);
  const readSweep = () => {
    const row = [...f.rows.cursors.saved.values()][0];
    return row ? JSON.parse(row.value.value).sweep : null;
  };
  const stepTick = async () => {
    f.at.now += MINUTE;
    const answer = await meter.runMeteredTick();
    assert.equal(answer.status, "ok");
    assert.ok(answer.summary.calls <= CALL_LIMIT);
    if (answer.proofs.length > 0) {
      await acknowledge(f.storage, { ledgerIds: answer.proofs.map(({ ledgerId }) => ledgerId) }, f.at.now);
    }
    return answer;
  };

  const baseTime = f.at.now;
  // Place 30 recent (< 1h) voids at the head, 940 unmatched OUR_REFERENCE txs in the middle (forcing a budget pause),
  // and 15 matching payments at the tail so tick 1 pauses before reaching the tail.
  const recentVoids = [];
  for (let i = 0; i < 30; i += 1) {
    recentVoids.push(f.fake.add({ invoice: `void-recent-${i}`, status: "voided", submittedAt: baseTime - 5 * MINUTE + i }));
  }
  for (let i = 0; i < 940; i += 1) {
    f.fake.add({ invoice: `0a1b2c3d.mid${String(i).padStart(8, "0")}`, submittedAt: baseTime - 15 * MINUTE - i });
  }
  const matchingCount = 15;
  const matchingTxs = [];
  for (let i = 1; i <= matchingCount; i += 1) {
    await f.service().start(cart("authorize_net", i));
    matchingTxs.push(f.fake.pay({ submittedAt: baseTime - 30 * MINUTE - i }));
  }
  const batchId = f.fake.settle();
  f.fake.requests.length = 0;

  // Advance until the first settled batch page read pauses mid-page.
  for (let i = 0; i < 10 && f.fake.count("getTransactionListRequest") < 1; i += 1) await stepTick();
  assert.equal(f.fake.count("getTransactionListRequest"), 1);
  const sweep1 = readSweep();
  assert.equal(sweep1.pass?.stage, "batches");
  assert.equal(sweep1.pass?.skip?.length, 30, "all 30 recent voided keys recorded in pass.skip");
  const tailUnprocessed = matchingTxs.at(-1);
  assert.ok(!sweep1.waiting.some(w => w.id === tailUnprocessed.transId) && !sweep1.seen.includes(`${tailUnprocessed.transId}:settledSuccessfully`));

  // Between tick 1 and tick 2: left-shift the page by removing 20 recent voids,
  // insert a brand-new settled matching payment at index 0, and move the unprocessed tail payment to index 1.
  const droppedIds = new Set(recentVoids.slice(0, 20).map(tx => tx.transId));
  f.fake.transactions = f.fake.transactions.filter(tx => !droppedIds.has(tx.transId));
  await f.service().start(cart("authorize_net", matchingCount + 1));
  const insertedTx = f.fake.pay({ status: "settledSuccessfully", batchId, submittedAt: f.at.now + 2000, settledAt: baseTime });
  tailUnprocessed.submittedAt = f.at.now + 1000;

  // Drain all remaining work and prove ZERO skipped transactions and ZERO duplicates.
  const rest = await meter.drainAll({ maxTicks: 80 });
  assert.ok(rest.every(a => a.status === "ok" && a.summary.calls <= CALL_LIMIT));
  assert.equal(meter.exhaustedCount(), 0);
  const finalSweep = readSweep();
  assert.equal(finalSweep.pass, null);
  assert.equal(finalSweep.waiting.length, 0);
  assert.equal(f.saved("attempts").filter(r => r.status === "paid").length, matchingCount + 1);
  assert.equal(f.rows.attempts.saved.get(`attempt-${matchingCount + 1}`).paymentId, insertedTx.transId);
  assert.equal(f.rows.attempts.saved.get(`attempt-${matchingCount}`).paymentId, tailUnprocessed.transId);
  assert.equal(f.saved("ledger").length, matchingCount + 1);
  assert.ok(f.saved("ledger").every(r => r.ackedAt !== null));
});

test("authorize.net: pass.skip prunes keys no longer present on a paused page under continuous churn", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredTickRunner(f);
  const readSweep = () => {
    const row = [...f.rows.cursors.saved.values()][0];
    return row ? JSON.parse(row.value.value).sweep : null;
  };
  const stepTick = async () => {
    f.at.now += MINUTE;
    const answer = await meter.runMeteredTick();
    assert.equal(answer.status, "ok");
    assert.ok(answer.summary.calls <= CALL_LIMIT);
    return answer;
  };

  const baseTime = f.at.now;
  // Seed an unsettled page with 30 recent (< 1h) voids at the head + 950 unmatched OUR_REFERENCE txs so tick 1 pauses.
  const recentVoids = [];
  for (let i = 0; i < 30; i += 1) {
    recentVoids.push(f.fake.add({ invoice: `void-churn-${i}`, status: "voided", submittedAt: baseTime - 5 * MINUTE + i }));
  }
  for (let i = 0; i < 950; i += 1) {
    f.fake.add({ invoice: `0a1b2c3d.ch1${String(i).padStart(8, "0")}`, submittedAt: baseTime - 15 * MINUTE - i });
  }
  f.fake.requests.length = 0;

  for (let i = 0; i < 5 && readSweep()?.pass?.stage !== "unsettled"; i += 1) await stepTick();
  const sweep1 = readSweep();
  assert.equal(sweep1.pass?.stage, "unsettled");
  assert.equal(sweep1.pass?.skip?.length, 30, "all 30 recent voided keys saved in pass.skip");

  // Drop 20 of the 30 voids and churn 950 new unmatched refs onto the page so the next read also pauses mid-page.
  const keptVoids = recentVoids.slice(20);
  const keptVoidKeys = new Set(keptVoids.map(tx => `${tx.transId}:voided`));
  f.fake.transactions = [...keptVoids];
  for (let i = 0; i < 950; i += 1) {
    f.fake.add({ invoice: `0a1b2c3d.ch2${String(i).padStart(8, "0")}`, submittedAt: baseTime - 15 * MINUTE - i });
  }
  await stepTick();
  const sweep2 = readSweep();
  assert.equal(sweep2.pass?.stage, "unsettled");
  assert.equal(sweep2.pass?.skip?.length, 10, "20 absent voided keys must be dropped immediately from pass.skip");
  assert.deepEqual(new Set(sweep2.pass.skip), keptVoidKeys);

  // Drop the remaining 10 voids while keeping the page paused; pass.skip must clear completely.
  f.fake.transactions = [];
  for (let i = 0; i < 950; i += 1) {
    f.fake.add({ invoice: `0a1b2c3d.ch3${String(i).padStart(8, "0")}`, submittedAt: baseTime - 15 * MINUTE - i });
  }
  await stepTick();
  const sweep3 = readSweep();
  assert.equal(sweep3.pass?.stage, "unsettled");
  assert.equal(sweep3.pass?.skip, undefined, "pass.skip must be deleted when no skipped keys remain on the page");
  assert.equal(meter.exhaustedCount(), 0);
});

test("authorize.net: paused daily scan catches earlier transactions that flip to chargeback or returnedItem between ticks without skips or duplicates", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredTickRunner(f);
  const readSweep = () => {
    const row = [...f.rows.cursors.saved.values()][0];
    return row ? JSON.parse(row.value.value).sweep : null;
  };
  const stepTick = async () => {
    f.at.now += MINUTE;
    const answer = await meter.runMeteredTick();
    assert.equal(answer.status, "ok");
    assert.ok(answer.summary.calls <= CALL_LIMIT);
    if (answer.proofs.length > 0) {
      await acknowledge(f.storage, { ledgerIds: answer.proofs.map(({ ledgerId }) => ledgerId) }, f.at.now);
    }
    return answer;
  };

  const baseTime = f.at.now;
  await f.service().start(cart("authorize_net", 1));
  const tx1 = f.fake.pay({ submittedAt: baseTime + 2000 });
  await f.service().start(cart("authorize_net", 2));
  const tx2 = f.fake.pay({ submittedAt: baseTime + 1000 });
  const otherTxs = [];
  for (let i = 0; i < 205; i += 1) {
    otherTxs.push(f.fake.add({ invoice: `other-${i}`, submittedAt: baseTime - 10 * MINUTE - i }));
  }
  const batchId = f.fake.settle();
  await meter.drainAll({ maxTicks: 30 });
  // Advance settledTo past batchId.settledAt + CLOCK_MS so only the daily scan reads batchId 40 days later.
  f.at.now += 20 * MINUTE;
  await meter.drainAll({ maxTicks: 15 });
  assert.deepEqual(
    [f.rows.attempts.saved.get("attempt-1").status, f.rows.attempts.saved.get("attempt-2").status],
    ["paid", "paid"],
  );

  // Trigger the daily dispute scan 40 days later with 205 chargebacks forcing scanStep to pause mid-page.
  f.at.now += 40 * DAY;
  for (const tx of otherTxs) tx.status = "chargeback";
  f.fake.requests.length = 0;

  for (let i = 0; i < 40 && f.fake.count("getTransactionListRequest") < 1; i += 1) await stepTick();
  assert.equal(f.fake.count("getTransactionListRequest"), 1);
  const paused = readSweep();
  assert.notEqual(paused.scan.from, null);
  assert.equal(paused.scan.queue[0], batchId);
  assert.ok(paused.waiting.length >= 195, `expected scanStep pause near MAX_WAITING, got ${paused.waiting.length}`);

  // Flip the two earliest transactions (indices 0 and 1 on the page) to chargeback and returnedItem between tick 1 and tick 2.
  tx1.status = "chargeback";
  tx2.status = "returnedItem";

  for (let i = 0; i < 400; i += 1) {
    await stepTick();
    const s = readSweep();
    if (s.scan.from === null && s.waiting.length === 0 && f.saved("ledger").every(r => r.ackedAt !== null)) break;
  }

  assert.equal(meter.exhaustedCount(), 0);
  const finalSweep = readSweep();
  assert.equal(finalSweep.scan.from, null);
  assert.equal(finalSweep.waiting.length, 0);
  assert.deepEqual(
    [f.rows.attempts.saved.get("attempt-1").status, f.rows.attempts.saved.get("attempt-1").reason],
    ["review", "payment_chargeback"],
  );
  assert.deepEqual(
    [f.rows.attempts.saved.get("attempt-2").status, f.rows.attempts.saved.get("attempt-2").reason],
    ["review", "payment_returnedItem"],
  );
  assert.equal(f.saved("ledger").filter(r => r.operationType === "capture").length, 2);
  assert.equal(f.saved("ledger").filter(r => r.operationType === "dispute_opened").length, 1);
  assert.ok(f.saved("ledger").every(r => r.ackedAt !== null));
});
