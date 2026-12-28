import assert from "node:assert/strict";
import test from "node:test";
import { anetBinding, PROVIDER_KEYS_SETTING, readProviderKeys } from "../src/direct/keys.ts";
import { createAnetClient, createAnetService, verifyAnetEvent } from "../src/direct/anet.ts";
import { AuthorizeNetWebhookError } from "../src/authorize-net/webhook.ts";
import { verifyFinancialEvent } from "../src/direct/evidence.ts";
import { meterService } from "./helpers/bridge-meter.mjs";
import { fakeRows } from "./helpers/fake-rows.mjs";
import {
  anetInput, anetNotice, anetSignature, fakeAnet, LOGIN, MERCHANT, OTHER_SIGNATURE_KEY, SIGNATURE_KEY, TRANSACTION_KEY,
} from "./helpers/fake-anet.ts";

// The built plugin runs in EmDash's sandbox in direct-anet-runtime.test.ts. These tests cover
// every row of the void, refund and crash tables, which need a clock and a crash at an exact step.
const NOW = 1_800_000_000_000;
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const ring = { activeKid: "v1", keys: { v1: "42".repeat(32) } };
const id = "attempt-1001";
const secrets = { apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY };

async function store({ mode = "test", ready = true, overrides = {} } = {}) {
  const at = { now: NOW };
  const anet = fakeAnet(() => at.now);
  const rows = { attempts: fakeRows(overrides.attempts), ledger: fakeRows(overrides.ledger), operations: fakeRows(overrides.operations) };
  const storage = Object.fromEntries(Object.entries(rows).map(([name, { rows: collection }]) => [name, collection]));
  const facts = { provider: "authorize_net", mode, merchantId: MERCHANT, ...secrets };
  let owners = 0;
  const make = ({ draining = false } = {}) => {
    const svc = meterService(
      ({ storage: meteredStorage, fetch: meteredFetch }) => createAnetService({
        draining,
        storage: meteredStorage, ring, now: () => at.now, newId: () => `worker-${++owners}`, anet: createAnetClient(meteredFetch, facts),
        keys: { ...facts, ready, webhook: null, binding: "" },
      }),
      { storage, fetch: anet.fetch },
    );
    const origStart = svc.start;
    svc.start = async input => {
      const answer = await origStart(input);
      if (answer.session?.sessionId && input?.lock?.payment?.total?.minor) {
        anet.lastAttempt = { invoice: answer.session.sessionId, amount: Number(input.lock.payment.total.minor) };
      }
      return answer;
    };
    return svc;
  };
  return { at, anet, service: make(), make, storage, rows, saved: name => [...rows[name].saved.values()] };
}
const lose = () => { throw new Error("connection lost"); };
/** The request takes effect and its answer never arrives, once. */
const loseOnce = (anet, wanted) => {
  anet.after = request => {
    if (request.name !== wanted && request.body?.transactionRequest?.transactionType !== wanted) return;
    anet.after = undefined;
    lose();
  };
};
const event = (type, tx, changes) => {
  const notice = anetNotice(type, tx, changes);
  return { id: notice.notificationId, payload: notice, transaction: null, transactionId: tx.transId, invoiceReference: tx.invoice };
};
const kinds = answer => answer.events.map(item => item.evidence.operationType);
const refund = (amountMinor = 2500, commandId = "refund-1") => ({ commandId, attemptId: id, amountMinor });
async function paid(options) {
  const f = await store(options);
  await f.service.start(anetInput());
  const payment = f.anet.pay();
  assert.equal((await f.service.verify(id)).outcome, "paid");
  f.anet.requests.length = 0;
  return { ...f, payment };
}
const settled = async options => {
  const f = await paid(options);
  f.at.now += DAY;
  f.anet.settle();
  return f;
};

// ---- checkout ------------------------------------------------------------

async function lostForm() {
  const f = await store();
  loseOnce(f.anet, "getHostedPaymentPageRequest");
  const first = await f.service.start(anetInput());
  assert.deepEqual([first.outcome, first.formToken, f.anet.tokens.length], ["unknown", null, 1]);
  return f;
}

test("checking a lost hosted form keeps its retry due; two workers recover one usable form without charging", async () => {
  const f = await lostForm();
  const { dueAt, invoiceRef } = f.saved("attempts")[0];
  f.at.now += MINUTE - 1;
  assert.equal((await f.service.verify(id)).outcome, "unknown");
  assert.equal(f.saved("attempts")[0].dueAt, dueAt);
  assert.equal(f.anet.tokens.length, 1);
  f.at.now++;
  const checks = await Promise.all([f.make().verify(id), f.make().verify(id)]);
  assert.ok(checks.some(answer => answer.outcome === "open" && answer.session.sessionId === invoiceRef));
  assert.ok(checks.every(answer => !("formToken" in answer) && !answer.events.length));
  const resumed = await f.make().start(anetInput());
  assert.equal(f.anet.tokens.length, 2);
  assert.equal(resumed.formToken, f.anet.tokens[1].token);
  assert.notEqual(resumed.formToken, f.anet.tokens[0].token);
  assert.deepEqual(f.anet.tokens[1].body, f.anet.tokens[0].body);
  assert.equal(f.anet.count("createTransactionRequest"), 0);
  f.anet.pay();
  assert.deepEqual(kinds(await f.service.verify(id)), ["capture"]);
});

test("the schedule can recover an unsaved pre-upgrade form after a second lost answer", async () => {
  const f = await lostForm();
  const row = f.rows.attempts.saved.get(id);
  delete row.flow;
  // An earlier verify postponed the retry all the way to expiry.
  row.dueAt = new Date(row.requestExpiresAt * 1000).toISOString();
  await f.service.verify(id);
  for (const outcome of ["unknown", "open"]) {
    f.at.now += MINUTE;
    assert.equal(f.saved("attempts")[0].dueAt, new Date(f.at.now).toISOString());
    if (outcome === "unknown") loseOnce(f.anet, "getHostedPaymentPageRequest");
    const held = await f.service.core.claim(f.storage.attempts, id);
    const answer = await f.service.resumeAttempt(held);
    assert.equal(answer.outcome, outcome);
    assert.equal("formToken" in answer, false);
  }
  assert.equal(f.anet.tokens.length, 3);
  assert.equal((await f.service.start(anetInput())).formToken, f.anet.tokens[2].token);
});

test("no form retry for draining keys, cancellation, AcceptUI, a refused request or an expired checkout", async () => {
  for (const { draining, ...changes } of [
    { draining: true }, { cancelRequested: true }, { flow: "accept_ui" }, { reason: "E00007" }, { requestExpiresAt: NOW / 1000 },
  ]) {
    const f = await lostForm();
    Object.assign(f.rows.attempts.saved.get(id), changes);
    f.at.now += MINUTE;
    const answer = await f.make({ draining }).verify(id);
    assert.equal(answer.outcome, changes.requestExpiresAt ? "not-created" : "unknown");
    assert.equal(f.anet.tokens.length, 1);
  }
});

test("starting with flow=accept_ui saves the attempt first, returns AcceptUI.js config without minting a hosted form token, and keeps session stable", async () => {
  const f = await store();
  let savedFirst;
  f.anet.before = request => { if (request.name === "getMerchantDetailsRequest") savedFirst = f.saved("attempts").length; };
  const answer = await f.service.start({ ...anetInput(), flow: "accept_ui" });
  assert.equal(savedFirst, 1);
  const [row] = f.saved("attempts");
  assert.match(row.invoiceRef, /^[0-9a-f]{8}\.[0-9A-Za-z]{11}$/);
  assert.deepEqual(
    [answer.provider, answer.mode, answer.outcome, answer.formToken, answer.hostedUrl, row.flow],
    ["authorize_net", "test", "open", null, null, "accept_ui"],
  );
  assert.deepEqual(answer.acceptUi, {
    apiLoginId: LOGIN,
    clientKey: "demo-public-client-key-01",
    scriptUrl: "https://jstest.authorize.net/v3/AcceptUI.js",
  });
  assert.equal(f.anet.tokens.length, 0);
  assert.deepEqual(answer.session, { sessionId: row.invoiceRef, redirectUrl: null, createdAt: NOW / 1000, expiresAt: NOW / 1000 + 1845 });
  // The saved request holds no key.
  for (const secret of Object.values(secrets)) assert.equal(JSON.stringify(row).includes(secret), false);
  assert.deepEqual(await f.service.start({ ...anetInput(), flow: "accept_ui" }), answer);
  assert.equal(f.anet.tokens.length, 0);
});

test("live mode uses only the live hosts and live AcceptUI.js script URL, and only the exact word turns it on", async () => {
  const f = await store({ mode: "live" });
  f.anet.accounts.set(LOGIN, { transactionKey: TRANSACTION_KEY, mode: "live", gatewayId: MERCHANT });
  const answer = await f.service.start({ ...anetInput({ mode: "live" }), flow: "accept_ui" });
  assert.equal(answer.acceptUi?.scriptUrl, "https://js.authorize.net/v3/AcceptUI.js");
  assert.ok(f.anet.requests.every(request => request.mode === "live"));
  const near = await store({ mode: "Live" });
  await near.service.start({ ...anetInput({ mode: "Live" }), flow: "accept_ui" }).catch(() => {});
  assert.ok(near.anet.requests.every(request => request.mode === "test"));
});

test("AcceptUI.js start never mints an external hosted form token even across revisits and list failures", async () => {
  const f = await store();
  const first = await f.service.start({ ...anetInput(), flow: "accept_ui" });
  assert.equal(first.formToken, null);
  assert.ok(first.acceptUi?.clientKey);

  f.at.now += 14 * MINUTE;
  const second = await f.service.start({ ...anetInput(), flow: "accept_ui" });
  assert.deepEqual(second.session, first.session);
  assert.deepEqual(second.acceptUi, first.acceptUi);
  assert.equal(f.anet.count("getHostedPaymentPageRequest"), 0);
  assert.equal(f.anet.count("getUnsettledTransactionListRequest"), 0);
});

test("once a payment has the reference, expired-window revisit never mints a hosted token", async () => {
  for (const [what, act, outcome] of [
    ["paid", f => f.anet.pay(), "paid"], ["held", f => f.anet.hold(), "unknown"], ["declined", f => f.anet.decline(), "unknown"],
    ["paid and settled", f => { f.anet.pay(); f.at.now += 1000; f.anet.settle(); }, "paid"],
  ]) {
    const f = await store();
    await f.service.start({ ...anetInput(), flow: "accept_ui" });
    act(f);
    f.at.now += 31 * MINUTE;
    const answer = await f.service.start({ ...anetInput(), flow: "accept_ui" });
    assert.deepEqual([answer.outcome, answer.formToken, answer.events, f.anet.tokens.length], [outcome, null, [], 0], what);
  }
});

test("an AcceptUI.js checkout nobody paid ends only after the request window and settle margin with every list read to its end", async () => {
  const f = await store();
  await f.service.start({ ...anetInput(), flow: "accept_ui" });
  f.at.now = NOW + 31 * MINUTE;
  // Still inside the 5-minute settle margin.
  assert.equal((await f.service.verify(id)).outcome, "unknown");
  f.at.now = NOW + 37 * MINUTE;
  f.anet.before = request => request.name === "getSettledBatchListRequest" ? f.anet.error("E00053") : undefined;
  assert.deepEqual([(await f.service.verify(id)).outcome, f.saved("attempts")[0].status], ["unknown", "open"]);
  f.anet.before = undefined;
  const over = await f.service.verify(id);
  assert.deepEqual([over.outcome, over.more, f.saved("attempts")[0].dueAt], ["expired-unpaid", false, null]);
  // Money that turns up after all is real, whatever was said before.
  f.anet.pay();
  assert.deepEqual([(await f.service.verify(id)).outcome, f.saved("ledger").length], ["paid", 1]);
});

test("an AcceptUI.js attempt whose merchant discovery fails still opens and expires cleanly without minting a hosted token", async () => {
  const f = await store();
  f.anet.before = lose;
  const first = await f.service.start({ ...anetInput(), flow: "accept_ui" });
  assert.deepEqual([first.outcome, first.formToken, first.acceptUi], ["open", null, null]);
  f.anet.before = undefined;
  f.at.now += 37 * MINUTE;
  assert.equal((await f.service.verify(id)).outcome, "expired-unpaid");
  assert.equal(f.anet.count("getHostedPaymentPageRequest"), 0);
});

test("return pages that aren't HTTPS, an account in Test Mode, a changed request and another account's lock are refused before any call", async () => {
  const f = await store();
  const refused = (input, code, service = f.service) => assert.rejects(service.start(input), { code });
  await refused({ ...anetInput(), successUrl: "http://localhost:4321/return" }, "BAD_RETURN_URL");
  await refused({ ...anetInput(), cancelUrl: "https://shop.example/checkout#top" }, "BAD_RETURN_URL");
  await refused(anetInput({ merchantAccountId: "100002" }), "ACCOUNT_MISMATCH");
  await refused(anetInput({ mode: "live" }), "ACCOUNT_MISMATCH");
  await refused(anetInput({ provider: "stripe" }), "ACCOUNT_MISMATCH");
  await refused(anetInput({}, { total: { currency: "EUR", minor: "2500" } }), "BAD_REQUEST");
  const off = await store({ ready: false });
  await refused(anetInput(), "ACCOUNT_NOT_READY", off.service);
  assert.deepEqual([f.anet.requests, off.anet.requests, f.saved("attempts")], [[], [], []]);
  await f.service.start(anetInput());
  const lines = anetInput().lock.payment.lines.map(line => ({ ...line, name: "Another mug" }));
  await refused(anetInput({}, { lines }), "REQUEST_CHANGED");
});

// ---- finding a payment ---------------------------------------------------

test("a payment is found by its reference: unsettled, on a later page, held, or settled since", async () => {
  const f = await store();
  await f.service.start(anetInput());
  assert.equal((await f.service.verify(id)).outcome, "open");
  const payment = f.anet.pay();
  // 1,500 newer payments for other software on the same account push it to the second page.
  for (let index = 0; index < 1500; index += 1) f.anet.add({ invoice: "other", submittedAt: f.at.now + 1000 });
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.more, kinds(answer)], ["paid", false, ["capture"]]);
  assert.deepEqual(answer.events[0].evidence, {
    amountMinor: 2500, currency: "USD", lockVersion: 1, merchantAccountId: MERCHANT, mode: "test", operationType: "capture",
    orderId: "order:1001", provider: "authorize_net", providerOpId: payment.transId, storeId: "store_demo_001",
  });
  assert.equal(await verifyFinancialEvent(answer.events[0].evidence, answer.events[0].proof, ring), true);
  assert.equal(f.saved("ledger")[0].id, `authorize_net:${MERCHANT}:test:capture:${payment.transId}`);

  const late = await store();
  await late.service.start(anetInput());
  late.anet.pay();
  late.at.now += DAY;
  late.anet.settle();
  assert.equal((await late.service.verify(id)).outcome, "paid");
});

test("a list too long to finish never reads as nobody paid", async () => {
  const f = await store();
  await f.service.start({ ...anetInput(), flow: "accept_ui" });
  for (let index = 0; index < 2100; index += 1) f.anet.add({ invoice: "other", submittedAt: f.at.now + 1000 });
  f.at.now += 20 * MINUTE;
  assert.deepEqual([(await f.service.start({ ...anetInput(), flow: "accept_ui" })).formToken, f.anet.tokens.length], [null, 0]);
  f.at.now += HOUR;
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.reason], ["review", "lookup_incomplete"], "a person has to look");

  // First looked at after ten batches settled: also not an answer.
  const old = await store();
  await old.service.start(anetInput());
  for (let day = 0; day < 10; day += 1) { old.at.now += DAY; old.anet.add({ invoice: "other" }); old.anet.settle(); }
  old.anet.requests.length = 0;
  assert.equal((await old.service.verify(id)).outcome, "review");
  assert.equal(old.anet.count("getTransactionListRequest"), 5);
});

test("an answer without its result is an error, not an empty list", async () => {
  const f = await store();
  await f.service.start(anetInput());
  f.at.now += HOUR;
  for (const answer of [() => Response.json({}), () => Response.json([]), () => new Response("busy", { status: 503 }), () => new Response("{")]) {
    f.anet.before = answer;
    assert.equal((await f.service.verify(id)).outcome, "unknown");
  }
  assert.equal(f.saved("attempts")[0].status, "open");
});

test("another amount than was asked for is recorded as what was taken, and goes to review", async () => {
  const f = await store();
  await f.service.start(anetInput());
  f.anet.pay({ amount: 2400 });
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.reason, answer.events[0].evidence.amountMinor], ["review", "amount_mismatch", 2400]);
});

test("one checkout paid twice records both payments and keeps the first", async () => {
  const f = await paid();
  const extra = f.anet.pay();
  // Found on the next look, even when its notice was lost.
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.reason, kinds(answer)], ["paid", "paid_twice", ["capture", "capture"]]);
  assert.equal(f.saved("attempts")[0].paymentId, f.payment.transId);
  assert.ok(answer.events.some(item => item.evidence.providerOpId === extra.transId));
});

// ---- held payments -------------------------------------------------------

test("a held payment never makes a proof; approved it is paid, declined it is not", async () => {
  for (const status of ["FDSPendingReview", "FDSAuthorizedPendingReview", "capturedPendingSettlement"]) {
    const f = await store();
    await f.service.start(anetInput());
    // Response code 4 means held, whatever the status says.
    const payment = f.anet.hold(status);
    const told = await f.service.webhook(event("fraud.held", payment));
    assert.deepEqual([told.result.outcome, told.result.reason, told.result.more, told.result.events], ["unknown", "held_for_review", false, []], status);
    const again = await f.service.verify(id);
    assert.deepEqual([again.outcome, again.events, f.saved("ledger")], ["unknown", [], []]);
    const [row] = f.saved("attempts");
    assert.deepEqual([row.status, row.paymentId, Date.parse(row.dueAt) - f.at.now], ["held", payment.transId, 15 * MINUTE]);

    f.at.now += 5 * DAY;
    if (status === "FDSPendingReview") {
      Object.assign(payment, { status: "capturedPendingSettlement", code: 1 });
      const approved = await f.service.webhook(event("fraud.approved", payment));
      assert.deepEqual([approved.result.outcome, kinds(approved.result)], ["paid", ["capture"]]);
    } else {
      Object.assign(payment, { status: "declined", code: 2 });
      const declined = await f.service.webhook(event("fraud.declined", payment));
      assert.deepEqual([declined.result.outcome, declined.result.reason, declined.result.events], ["expired-unpaid", "declined", []]);
      assert.equal(f.saved("ledger").length, 0);
    }
  }
});

test("a declined try leaves the checkout open for the next one", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const told = await f.service.webhook(event("authcapture.created", f.anet.decline()));
  assert.deepEqual([told.result.outcome, told.result.reason, told.result.more], ["open", "declined", false]);
  f.anet.pay();
  assert.equal((await f.service.verify(id)).outcome, "paid");
});

// ---- void or refund ------------------------------------------------------

test("a whole payment that has not settled is voided; part of one waits for settlement and is then refunded", async () => {
  const f = await paid();
  const answer = await f.service.reverse(refund());
  assert.deepEqual([answer.outcome, kinds(answer), f.payment.status], ["done", ["void"], "voided"]);
  assert.deepEqual(f.anet.calls(), ["getTransactionDetailsRequest", "createTransactionRequest"], "the status is read first");
  assert.equal(answer.events[0].evidence.providerOpId, f.payment.transId);
  assert.deepEqual(await f.service.reverse(refund()), answer);
  assert.equal(f.anet.sent("voidTransaction"), 1);
  // The notice, and the next look, describe the same void the same way.
  const told = await f.service.webhook(event("void.created", f.payment));
  assert.deepEqual([kinds(told.result), told.result.reason], [["capture", "void"], null]);
  assert.deepEqual([kinds(await f.service.verify(id)), f.saved("ledger").length], [["capture", "void"], 2]);

  const part = await paid();
  const waiting = await part.service.reverse(refund(1000));
  assert.deepEqual([waiting.outcome, waiting.reason, part.anet.sent("voidTransaction")], ["pending", "not_settled", 0]);
  assert.equal(Date.parse(part.saved("operations")[0].dueAt) - part.at.now, HOUR);
  part.anet.requests.length = 0;
  part.at.now += 59 * MINUTE;
  assert.equal((await part.service.reverse(refund(1000))).outcome, "pending");
  assert.deepEqual(part.anet.requests, [], "nobody is asked before the hour is over");
  part.anet.settle();
  part.at.now += 2 * MINUTE;
  assert.deepEqual(kinds(await part.service.reverse(refund(1000))), ["partial_refund"]);
});

test("authorized and held payments are voided whole", async () => {
  for (const [status, code] of [["authorizedPendingCapture", 1], ["FDSPendingReview", 4], ["FDSAuthorizedPendingReview", 4]]) {
    const f = await store();
    await f.service.start(anetInput());
    const payment = f.anet.hold();
    await f.service.verify(id);
    Object.assign(payment, { status, code });
    assert.equal((await f.service.reverse(refund(1000, "part"))).outcome, "pending", status);
    assert.deepEqual([(await f.service.reverse(refund())).outcome, payment.status], ["done", "voided"], status);
    assert.equal(f.anet.sent("refundTransaction"), 0);
    f.at.now += HOUR;
    assert.equal((await f.service.verify(id)).outcome, "expired-unpaid");
  }
});

test("a settled payment is refunded, whole or in part, by its number and last four digits", async () => {
  const f = await settled();
  const answer = await f.service.reverse(refund(1000));
  assert.deepEqual([answer.outcome, kinds(answer)], ["done", ["partial_refund"]]);
  const { body } = f.anet.requests.at(-1);
  const [operation] = f.saved("operations");
  assert.deepEqual(body.transactionRequest, {
    transactionType: "refundTransaction", amount: "10.00", payment: { creditCard: { cardNumber: "1111", expirationDate: "XXXX" } },
    refTransId: f.payment.transId, order: { invoiceNumber: operation.refundRef },
  });
  assert.equal(body.refId, operation.refundRef);
  assert.match(operation.refundRef, /^[0-9a-f]{8}\.[0-9A-Za-z]{11}$/);
  assert.notEqual(operation.refundRef, f.saved("attempts")[0].invoiceRef);
  assert.deepEqual(await f.service.reverse(refund(1000)), answer);
  // Its own notice is the same row.
  const made = f.anet.transactions.at(-1);
  assert.deepEqual(kinds((await f.service.webhook(event("refund.created", made))).result), ["capture", "partial_refund"]);
  assert.equal(f.saved("ledger").length, 2);

  const whole = await settled();
  assert.deepEqual(kinds(await whole.service.reverse(refund())), ["full_refund"]);
  // More than is left is Authorize.net's to refuse, and a person's to sort out.
  const over = await whole.service.reverse(refund(1000, "refund-2"));
  assert.deepEqual([over.outcome, over.reason], ["review", "refund_55"]);
});

test("a refund answered 54 waits an hour, reads the status again, and stops for a person after a week", async () => {
  const f = await settled();
  const refuse54 = request => {
    if (request.body?.transactionRequest?.transactionType !== "refundTransaction") return undefined;
    return Response.json({ transactionResponse: { responseCode: "3", transId: "0", errors: [{ errorCode: "54", errorText: "synthetic private text" }] }, messages: { resultCode: "Error", message: [{ code: "E00027" }] } });
  };
  f.anet.before = refuse54;
  const answer = await f.service.reverse(refund());
  f.anet.before = undefined;
  assert.deepEqual([answer.outcome, answer.reason], ["pending", "refund_54"]);
  const [row] = f.saved("operations");
  assert.deepEqual([row.status, row.sentAt, Date.parse(row.dueAt) - f.at.now], ["waiting_settlement", null, HOUR]);
  f.at.now += HOUR;
  f.anet.requests.length = 0;
  assert.equal((await f.service.reverse(refund())).outcome, "done");
  // An hour is long enough for somebody to have refunded by hand, so that is looked for right before.
  assert.deepEqual(f.anet.calls(), ["getTransactionDetailsRequest", "getUnsettledTransactionListRequest", "getSettledBatchListRequest", "getTransactionListRequest", "createTransactionRequest"]);

  const stuck = await settled();
  stuck.anet.before = refuse54;
  let last;
  for (let hours = 0; hours < 200 && last?.outcome !== "review"; hours += 1) { last = await stuck.service.reverse(refund()); stuck.at.now += HOUR; }
  assert.deepEqual([last.outcome, last.reason], ["review", "refund_54"]);
});

test("anything else goes to review, and no money is asked for", async () => {
  for (const [what, change, reason] of [
    ["an unknown status", { status: "chargeback" }, "payment_chargeback"],
    ["a payment that failed to settle", { status: "settlementError" }, "payment_settlementError"],
    ["a status this version never heard of", { status: "somethingNew" }, "payment_somethingNew"],
    ["settled more than 180 days ago", { settledAt: NOW - 181 * DAY }, "refund_too_late"],
    ["another amount", { amount: 2400 }, "payment_mismatch"],
    ["another checkout's payment", { invoice: "other" }, "payment_mismatch"],
    ["no card number", { card: undefined }, "card_unknown"],
    ["no settlement date", { settledAt: NaN }, "refund_too_late"],
  ]) {
    const f = await settled();
    Object.assign(f.payment, change);
    const answer = await f.service.reverse(refund());
    assert.deepEqual([answer.outcome, answer.reason, f.anet.count("createTransactionRequest")], ["review", reason, 0], what);
    assert.deepEqual(await f.service.reverse(refund()), answer, "review is an ending");
  }
  const part = await paid();
  part.payment.status = "voided";
  assert.deepEqual([(await part.service.reverse(refund(1000))).outcome, part.anet.count("createTransactionRequest")], ["review", 0]);
  const moving = await paid();
  moving.payment.status = "updatingSettlement";
  assert.deepEqual([(await moving.service.reverse(refund())).reason, moving.anet.count("createTransactionRequest")], ["not_settled", 0]);
  const unpaid = await store();
  await unpaid.service.start(anetInput());
  await assert.rejects(unpaid.service.reverse(refund()), { code: "NOT_PAID" });
});

// ---- lost answers --------------------------------------------------------

test("a void whose answer was lost is finished by reading the status, and one that never arrived is sent again", async () => {
  const f = await paid();
  loseOnce(f.anet, "voidTransaction");
  assert.equal((await f.service.reverse(refund())).outcome, "pending");
  assert.deepEqual([(await f.service.reverse(refund())).outcome, f.anet.sent("voidTransaction")], ["done", 1]);
  const never = await paid();
  never.anet.before = request => { if (request.name === "createTransactionRequest") { never.anet.before = undefined; lose(); } };
  assert.equal((await never.service.reverse(refund())).outcome, "pending");
  assert.deepEqual([(await never.service.reverse(refund())).outcome, never.anet.sent("voidTransaction")], ["done", 2]);
});

test("a refund whose answer was lost is found by its own reference, unsettled or settled, and never sent twice", async () => {
  for (const later of [0, 2 * DAY]) {
    const f = await settled();
    loseOnce(f.anet, "refundTransaction");
    const lost = await f.service.reverse(refund(1000));
    assert.deepEqual([lost.outcome, f.saved("operations")[0].status], ["pending", "sending"]);
    if (later) { f.at.now += later; f.anet.settle(); }
    const found = await f.service.reverse(refund(1000));
    assert.deepEqual([found.outcome, kinds(found), f.anet.sent("refundTransaction")], ["done", ["partial_refund"], 1]);
    assert.equal(found.events[0].evidence.providerOpId, f.anet.transactions.at(-1).transId);
  }
});

test("a refund that never arrived is looked for during 15 minutes, then goes to review and is never sent again", async () => {
  const f = await settled();
  f.anet.before = request => { if (request.name === "createTransactionRequest") lose(); };
  assert.equal((await f.service.reverse(refund())).outcome, "pending");
  f.anet.before = undefined;
  f.at.now += 14 * MINUTE;
  assert.deepEqual([(await f.service.reverse(refund())).outcome, (await f.service.reverse(refund())).reason], ["pending", "refund_unconfirmed"]);
  f.at.now += 2 * MINUTE;
  const over = await f.service.reverse(refund());
  assert.deepEqual([over.outcome, over.reason], ["review", "refund_unconfirmed"]);
  for (let again = 0; again < 3; again += 1) { f.at.now += DAY; assert.equal((await f.service.reverse(refund())).outcome, "review"); }
  assert.deepEqual([f.anet.sent("refundTransaction"), f.anet.transactions.length, f.saved("ledger").length], [1, 1, 1]);
});

test("a crash after any write or call ends with one refund, one void and the same ledger", async () => {
  const journey = async (whole, dieAt) => {
    let steps = 0;
    const die = () => { steps += 1; if (steps === dieAt) throw new Error("synthetic crash"); };
    const wrap = name => rows => Object.fromEntries(Object.entries(rows).map(([method, work]) => [method, async (...args) => {
      const answer = await work(...args);
      if (name === "write" && ["compareAndSet", "updateIf"].includes(method)) die();
      return answer;
    }]));
    const f = await store();
    for (const name of Object.keys(f.storage)) f.storage[name] = wrap("write")(f.storage[name]);
    f.anet.after = die;
    const service = f.make();
    const again = async work => {
      for (let tries = 0; tries < 30; tries += 1) {
        try { const answer = await work(); if (!["pending", "unknown"].includes(answer.outcome) || answer.reason === "not_settled") return answer; } catch (error) { assert.match(String(error), /synthetic crash/); }
        // The dead worker's lease runs out.
        f.at.now += 40_000;
      }
      return assert.fail("never finished");
    };
    await again(() => service.start(anetInput()));
    if (!f.anet.transactions.length) f.anet.pay();
    const read = await again(() => service.verify(id));
    if (!whole) f.anet.settle();
    const back = await again(() => service.reverse(refund(whole ? 2500 : 1000)));
    return { steps, f, read, back };
  };
  for (const whole of [true, false]) {
    const { steps } = await journey(whole, 0);
    assert.ok(steps > 12);
    let reviews = 0;
    for (let dieAt = 1; dieAt <= steps; dieAt += 1) {
      const { f, read, back } = await journey(whole, dieAt);
      const what = `${whole ? "void" : "refund"}, crash at step ${dieAt} of ${steps}`;
      assert.equal(read.outcome, "paid", what);
      assert.ok(f.anet.sent("refundTransaction") <= 1, what);
      // Only a crash between saving `sending` and asking for the refund leaves nothing to find.
      if (back.outcome === "pending" || back.outcome === "review") { reviews += 1; assert.equal(f.anet.sent("refundTransaction"), 0, what); continue; }
      assert.equal(back.outcome, "done", what);
      assert.deepEqual(f.saved("ledger").map(row => row.operationType), ["capture", whole ? "void" : "partial_refund"], what);
      assert.equal(f.anet.transactions.length, whole ? 1 : 2, what);
    }
    assert.ok(reviews <= 1);
  }
});

test("a payment recorded by a call that then died, and voided since, still counts as a payment", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const payment = f.anet.pay();
  const { attempts } = f.storage;
  f.storage.attempts = { ...attempts, updateIf: async (row, change) => { if (change.set.status === "paid") throw new Error("synthetic crash"); return attempts.updateIf(row, change); } };
  await assert.rejects(f.make().verify(id), /synthetic crash/);
  assert.deepEqual([f.saved("ledger").length, f.saved("attempts")[0].paymentId], [1, null]);
  payment.status = "voided";
  f.at.now += 2 * HOUR;
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, kinds(answer)], ["paid", ["capture", "void"]]);
});

// ---- found in review -----------------------------------------------------

test("response codes count the same as text and as numbers", async () => {
  const f = await store();
  f.anet.codesAsText = true;
  await f.service.start(anetInput());
  const payment = f.anet.hold("capturedPendingSettlement");
  assert.equal((await f.service.verify(id)).reason, "held_for_review");
  payment.code = 1;
  assert.equal((await f.service.verify(id)).outcome, "paid");
  f.anet.settle();
  assert.equal((await f.service.reverse(refund())).outcome, "done");
});

test("a refund made by hand with the checkout's own reference never hides the payment it refunds", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const payment = f.anet.pay();
  f.at.now += DAY;
  f.anet.settle();
  f.anet.refundInInterface(payment.transId, 700).invoice = payment.invoice;
  const answer = await f.service.verify(id);
  // The refund names this payment, so it is recorded as well, even if its notice was lost.
  assert.deepEqual([answer.outcome, kinds(answer)], ["paid", ["capture", "partial_refund"]]);
});

test("amounts that contradict each other prove nothing", async () => {
  for (const amounts of [{ authorized: 1000, amount: 2500 }, { authorized: 0, amount: 2500 }]) {
    const f = await store();
    await f.service.start(anetInput());
    f.anet.pay(amounts);
    const answer = await f.service.verify(id);
    assert.deepEqual([answer.outcome, answer.reason, f.saved("ledger")], ["unknown", "payment_unclear", []], JSON.stringify(amounts));
  }
});

test("a voided hold's command answers the same after its notice closed the attempt", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const payment = f.anet.hold();
  await f.service.verify(id);
  loseOnce(f.anet, "voidTransaction");
  assert.equal((await f.service.reverse(refund())).outcome, "pending");
  await f.service.webhook(event("void.created", payment));
  assert.deepEqual([f.saved("attempts")[0].status, f.saved("attempts")[0].paymentId], ["open", null]);
  const answer = await f.service.reverse(refund());
  assert.deepEqual([answer.outcome, f.anet.sent("voidTransaction")], ["done", 1]);
  assert.deepEqual([answer.events, f.saved("ledger")], [[], []], "nothing was taken, so nothing was given back");
  await assert.rejects(f.service.reverse(refund(1000)), { code: "REQUEST_CHANGED" });
  await assert.rejects(f.service.reverse(refund(2500, "refund-2")), { code: "NOT_PAID" });
});

test("a paid try is found behind a held one, three payments are all recorded, and a second one settled since is too", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const held = f.anet.hold();
  assert.equal((await f.service.webhook(event("fraud.held", held))).result.reason, "held_for_review");
  const payments = [f.anet.pay(), f.anet.pay(), f.anet.pay()];
  let answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.more, f.saved("attempts")[0].paymentId], ["paid", true, payments[0].transId]);
  answer = await f.service.verify(id);
  assert.deepEqual([answer.more, kinds(answer), answer.reason], [false, ["capture", "capture", "capture"], "paid_twice"]);

  const late = await paid();
  const extra = late.anet.pay();
  late.at.now += DAY;
  late.anet.settle();
  assert.deepEqual(kinds(await late.service.verify(id)), ["capture", "capture"]);
  // The second payment is taken back in the Merchant Interface.
  extra.status = "voided";
  assert.deepEqual(kinds((await late.service.webhook(event("void.created", extra))).result), ["capture", "capture", "void"]);
});

test("any number of payments, refunds and voids is recorded in the end, without a single notice", async () => {
  const f = await store();
  await f.service.start(anetInput());
  f.anet.hold(); f.anet.hold(); f.anet.hold();
  const payments = [1, 2, 3, 4, 5].map(() => f.anet.pay());
  const finish = async () => {
    let answer, calls = 0;
    do { answer = await f.service.verify(id); calls += 1; } while (answer.more && calls < 8);
    assert.ok(calls < 8, "it ends");
    return answer;
  };
  assert.equal(kinds(await finish()).length, 5);
  payments[3].status = "voided";
  const refunded = f.anet.refundInInterface(payments[0].transId, 100);
  refunded.invoice = payments[0].invoice;
  const answer = await finish();
  assert.deepEqual([answer.outcome, kinds(answer).slice(5)], ["paid", ["partial_refund", "void"]]);
  assert.equal(answer.events.find(item => item.evidence.operationType === "void").evidence.providerOpId, payments[3].transId);
});

test("a payment of another amount stays in review once voided, and its refund is named by what it took", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const payment = f.anet.pay({ amount: 2400 });
  await f.service.verify(id);
  const back = f.anet.refundInInterface(payment.transId, 2400);
  assert.deepEqual(kinds((await f.service.webhook(event("refund.created", back))).result), ["capture", "full_refund"]);
  payment.status = "voided";
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.reason], ["review", "amount_mismatch"]);
  assert.equal(answer.events.find(item => item.evidence.operationType === "void").evidence.amountMinor, 2400);
});

test("a second tab that asks while the first holds a creating attempt is told to ask again", async () => {
  const f = await store();
  await f.service.start({ ...anetInput(), flow: "accept_ui" });
  // Simulate a `creating` attempt still leased by another worker.
  Object.assign(f.rows.attempts.saved.get(id), { status: "creating", sessionId: null, sessionExpiresAt: null, leaseUntil: f.at.now + 30_000, leaseOwner: "worker-first" });
  const told = await f.service.start({ ...anetInput(), flow: "accept_ui" });
  assert.deepEqual([told.outcome, told.reason, told.formToken, told.more, f.anet.tokens.length], ["unknown", "busy", null, true, 0]);
  f.at.now += 31_000;
  assert.ok((await f.service.start({ ...anetInput(), flow: "accept_ui" })).acceptUi?.clientKey);
});

test("every list is read, held first, so no payment hides behind another or slips between two lists", async () => {
  // A contradictory try, unsettled, in front of a payment that has settled.
  const f = await store();
  await f.service.start(anetInput());
  const first = f.anet.pay();
  f.at.now += DAY;
  f.anet.settle();
  f.anet.pay({ authorized: 1000, amount: 2500 });
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.events[0].evidence.providerOpId], ["paid", first.transId]);

  // Approved while the lists are being read.
  const moved = await store();
  await moved.service.start(anetInput());
  const held = moved.anet.hold();
  moved.at.now += HOUR;
  let lists = 0;
  moved.anet.after = request => { if (request.name === "getUnsettledTransactionListRequest" && (lists += 1) === 1) Object.assign(held, { status: "capturedPendingSettlement", code: 1 }); };
  assert.equal((await moved.service.verify(id)).outcome, "paid");

  // Three payments, each settled in a batch of its own.
  const three = await store();
  await three.service.start(anetInput());
  for (let day = 0; day < 3; day += 1) { three.anet.pay(); three.at.now += DAY; three.anet.settle(); }
  let last;
  for (let calls = 0; calls < 3; calls += 1) last = await three.service.verify(id);
  assert.deepEqual([last.more, kinds(last)], [false, ["capture", "capture", "capture"]]);
});

test("a hold approved just before it is reversed is told as a payment first", async () => {
  for (const settles of [false, true]) {
    const f = await store();
    await f.service.start(anetInput());
    const payment = f.anet.hold();
    await f.service.verify(id);
    Object.assign(payment, { status: "capturedPendingSettlement", code: 1 });
    if (settles) f.anet.settle();
    const wanted = settles ? "full_refund" : "void";
    assert.deepEqual(kinds(await f.service.reverse(refund())), [wanted]);
    assert.deepEqual(f.saved("ledger").map(row => row.operationType), ["capture", wanted]);
    const answer = await f.service.verify(id);
    assert.deepEqual([answer.outcome, kinds(answer)], ["paid", ["capture", wanted]]);
  }
});

test("a hold approved for another amount, or behind another payment, is never given back untold", async () => {
  const short = await store();
  await short.service.start(anetInput());
  const held = short.anet.hold();
  await short.service.verify(id);
  Object.assign(held, { status: "capturedPendingSettlement", code: 1, authorized: 2500, amount: 2400 });
  const refused = await short.service.reverse(refund());
  assert.deepEqual([refused.outcome, refused.reason, short.anet.count("createTransactionRequest")], ["review", "amount_mismatch", 0]);
  assert.equal((await short.service.verify(id)).events[0].evidence.amountMinor, 2400);

  // The command for the hold got nowhere, the shopper paid another way, and only then the hold was approved.
  const f = await store();
  await f.service.start(anetInput());
  const first = f.anet.hold();
  await f.service.verify(id);
  f.anet.before = lose;
  await f.service.reverse(refund());
  f.anet.before = undefined;
  f.anet.pay();
  await f.service.verify(id);
  Object.assign(first, { status: "capturedPendingSettlement", code: 1 });
  assert.deepEqual(kinds(await f.service.reverse(refund())), ["void"]);
  assert.deepEqual(f.saved("ledger").map(row => [row.operationType, row.providerOpId === first.transId]), [["capture", false], ["capture", true], ["void", true]]);
});

test("a command repeated for another attempt of the same order is refused", async () => {
  const f = await paid();
  assert.equal((await f.service.reverse(refund())).outcome, "done");
  await f.service.start(anetInput({}, { attemptId: "attempt-1002" }));
  f.anet.pay();
  assert.equal((await f.service.verify("attempt-1002")).outcome, "paid");
  await assert.rejects(f.service.reverse({ ...refund(), attemptId: "attempt-1002" }), { code: "REQUEST_CHANGED" });
});

test("a list that shrinks between two pages is read again, not taken for complete", async () => {
  const f = await store();
  await f.service.start(anetInput());
  f.anet.pay({ submittedAt: NOW });
  for (let index = 0; index < 1000; index += 1) f.anet.add({ invoice: "other", submittedAt: NOW + 1000 });
  f.at.now += HOUR;
  // One newer payment settles after the first page was read, which moves ours onto it.
  f.anet.after = request => { if (request.name === "getUnsettledTransactionListRequest" && !request.body.status) { f.anet.after = undefined; Object.assign(f.anet.transactions.at(-1), { batchId: "9", settledAt: f.at.now, status: "settledSuccessfully" }); } };
  const moved = await f.service.verify(id);
  assert.deepEqual([moved.outcome, moved.reason], ["unknown", "list_incomplete"]);
  assert.equal((await f.service.verify(id)).outcome, "paid");
});

test("a list that shrinks behind a declined try never reads as nobody paid", async () => {
  // Ours is the oldest of 1,001, or is followed by a page full of payments made before this checkout.
  for (const older of [0, 1000]) {
    const f = await store();
    await f.service.start(anetInput());
    for (let index = 0; index < older; index += 1) f.anet.add({ invoice: "other", submittedAt: NOW - HOUR });
    const payment = f.anet.pay({ submittedAt: NOW });
    for (let index = 0; index < 999; index += 1) f.anet.add({ invoice: "other", submittedAt: NOW + 1000 });
    f.anet.pay({ status: "declined", code: 2, submittedAt: NOW + 2000 });
    f.at.now += HOUR;
    // One newer payment settles after the first page was read, which moves ours onto it.
    f.anet.after = request => { if (request.name === "getUnsettledTransactionListRequest" && !request.body.status) { f.anet.after = undefined; Object.assign(f.anet.transactions.at(-2), { batchId: "9", settledAt: f.at.now, status: "settledSuccessfully" }); } };
    const moved = await f.service.verify(id);
    assert.deepEqual([moved.outcome, moved.reason, moved.more, f.saved("attempts")[0].status], ["unknown", "list_incomplete", true, "open"], `${older} older`);
    const answer = await f.service.verify(id);
    assert.deepEqual([answer.outcome, answer.events[0].evidence.providerOpId], ["paid", payment.transId]);
  }
});

test("a second payment in the sixth settled batch is found by asking again, and the first is told meanwhile", async () => {
  for (const [what, ask] of [["verify", f => f.service.verify(id)],
    // Another notice in between doesn't end the search.
    ["notice", async f => (await f.service.webhook(event("authcapture.created", f.payment))).result]]) {
    const f = await paid();
    const held = f.anet.hold();
    f.anet.settle();
    for (let day = 2; day <= 6; day += 1) {
      f.at.now += DAY;
      f.anet.add({ invoice: "other" });
      // Approved at last, and its notice is lost.
      if (day === 6) Object.assign(held, { status: "capturedPendingSettlement", code: 1 });
      f.anet.settle();
    }
    const first = await f.service.verify(id);
    const [row] = f.saved("attempts");
    assert.deepEqual([first.outcome, first.more, first.events.map(item => item.evidence.providerOpId)], ["paid", true, [f.payment.transId]], what);
    assert.deepEqual([Date.parse(row.dueAt) - f.at.now, row.scannedTo], [MINUTE, f.at.now], "still due, from the sixth batch on");
    f.anet.requests.length = 0;
    // At once, in the very second that batch settled.
    const answer = await ask(f);
    assert.deepEqual([answer.outcome, answer.reason, answer.more, kinds(answer)], ["paid", "paid_twice", false, ["capture", "capture"]], what);
    assert.equal(answer.events[1].evidence.providerOpId, held.transId);
    assert.equal(f.anet.count("getTransactionListRequest"), 1, "batches already read are not read again");
    assert.equal(f.saved("attempts")[0].dueAt, null);
  }
});

test("a batch settled one second before the place to go on from is not read again", async () => {
  const f = await paid();
  f.at.now += MINUTE;
  // Five pages, all one call can read.
  for (let index = 0; index < 4001; index += 1) f.anet.add({ invoice: "other" });
  f.anet.settle();
  f.at.now += 1000;
  f.anet.pay();
  f.anet.settle();
  assert.equal((await f.service.verify(id)).more, true);
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.reason, answer.more], ["paid", "paid_twice", false]);
});

test("no batch is passed before everything in it is saved, however many there are and however long it took", async () => {
  const f = await paid();
  for (let index = 0; index < 5; index += 1) f.anet.pay();
  for (let batch = 0; batch < 14; batch += 1) { f.anet.settle(); f.at.now += 5 * DAY; f.anet.add({ invoice: "other" }); }
  f.anet.pay();
  f.anet.settle();
  let answer, calls = 0;
  do { answer = await f.service.verify(id); calls += 1; } while (answer.more && calls < 12);
  assert.deepEqual([answer.outcome, answer.reason, answer.more, kinds(answer).length], ["paid", "paid_twice", false, 7]);
});

test("a list that shrinks behind a payment that was found is read again at once, not reviewed", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const extra = f.anet.pay({ submittedAt: NOW });
  for (let index = 0; index < 999; index += 1) f.anet.add({ invoice: "other", submittedAt: NOW + 1000 });
  const payment = f.anet.pay({ submittedAt: NOW + 2000 });
  f.anet.after = request => { if (request.name === "getUnsettledTransactionListRequest" && !request.body.status) { f.anet.after = undefined; f.anet.transactions.at(-2).batchId = "9"; } };
  const moved = await f.service.verify(id);
  assert.deepEqual([moved.outcome, moved.reason, moved.more, moved.events.map(item => item.evidence.providerOpId)], ["paid", null, true, [payment.transId]]);
  assert.equal(Date.parse(f.saved("attempts")[0].dueAt) - f.at.now, MINUTE);
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.reason, answer.more, answer.events.some(item => item.evidence.providerOpId === extra.transId)], ["paid_twice", false, true]);
});

test("a dispute stays in review when the lists are too long, and a second payment still held is looked at again", async () => {
  const f = await paid();
  f.payment.status = "chargeback";
  assert.equal((await f.service.verify(id)).reason, "payment_chargeback");
  f.payment.status = "underReview";
  for (let index = 0; index < 2001; index += 1) f.anet.add({ invoice: "other", submittedAt: f.at.now + 1000 });
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.reason], ["review", "payment_chargeback"]);

  // One, or more than one call reads.
  for (const count of [1, 3]) for (const status of ["FDSPendingReview", "updatingSettlement"]) {
    const two = await paid();
    const waiting = Array.from({ length: count }, () => two.anet.hold(status));
    const first = await two.service.verify(id);
    assert.deepEqual([first.outcome, first.more, kinds(first)], ["paid", false, ["capture"]], status);
    assert.equal(Date.parse(two.saved("attempts")[0].dueAt) - two.at.now, DAY, status);
    Object.assign(waiting[0], { status: "capturedPendingSettlement", code: 1 });
    assert.equal((await two.service.verify(id)).reason, "paid_twice");
  }
  // One that is not even read, behind two that are.
  const behind = await paid();
  behind.anet.pay(); behind.anet.pay(); behind.anet.hold();
  assert.deepEqual([(await behind.service.verify(id)).more, Date.parse(behind.saved("attempts")[0].dueAt) - behind.at.now], [false, DAY]);
});

test("while the lists can't be read, a paid checkout and what a notice brings are told all the same", async () => {
  const f = await paid();
  f.at.now += DAY;
  f.anet.settle();
  f.anet.before = request => request.name.includes("List") ? f.anet.error("E00053") : undefined;
  let answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.more, kinds(answer)], ["paid", true, ["capture"]]);
  answer = (await f.service.webhook(event("refund.created", f.anet.refundInInterface(f.payment.transId, 100)))).result;
  assert.deepEqual([answer.outcome, answer.more, kinds(answer)], ["paid", true, ["capture", "partial_refund"]]);
  assert.equal(Date.parse(f.saved("attempts")[0].dueAt) - f.at.now, MINUTE);
});

test("a batch that was cut short is read again before the search goes on", async () => {
  const f = await paid();
  f.anet.settle();
  f.at.now += DAY;
  const extra = [f.anet.pay({ submittedAt: NOW }), f.anet.pay()];
  const cut = f.anet.settle();
  f.at.now += DAY;
  f.anet.before = request => request.body.batchId === cut ? Response.json({
    transactions: [{ transId: extra[1].transId, invoiceNumber: extra[1].invoice, transactionStatus: extra[1].status }], totalNumInResultSet: 2, messages: { resultCode: "Ok" },
  }) : undefined;
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.more, kinds(answer).length], ["paid", true, 2]);
  f.anet.before = undefined;
  const found = await f.service.verify(id);
  assert.deepEqual([found.outcome, found.more, kinds(found).length], ["paid", false, 3]);
});

test("a paid checkout goes to review while asking again can't read everything, and comes back from it", async () => {
  const f = await paid();
  const extra = f.anet.pay();
  for (let index = 0; index < 2000; index += 1) f.anet.add({ invoice: "other", submittedAt: f.at.now + 1000 });
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.reason, answer.more, kinds(answer)], ["review", "lookup_incomplete", false, ["capture"]]);
  assert.equal(Date.parse(f.saved("attempts")[0].dueAt) - f.at.now, DAY);
  f.at.now += DAY;
  f.anet.settle();
  // Even after an error, and while the first one says nothing for a moment.
  f.payment.status = "updatingSettlement";
  f.anet.before = request => request.name === "getTransactionDetailsRequest" ? f.anet.error("E00053") : undefined;
  assert.equal((await f.service.verify(id)).outcome, "unknown");
  f.anet.before = undefined;
  const found = await f.service.verify(id);
  assert.deepEqual([found.outcome, found.reason, found.more, found.events[1]?.evidence.providerOpId], ["paid", "paid_twice", false, extra.transId]);

  // One batch longer than a whole call can read.
  const long = await paid();
  long.at.now += HOUR;
  for (let index = 0; index < 5000; index += 1) long.anet.add({ invoice: "other" });
  long.anet.settle();
  // The first look gets as far as that batch.
  assert.deepEqual([(await long.service.verify(id)).more, long.saved("attempts")[0].scannedTo], [true, long.at.now]);
  for (let calls = 0; calls < 2; calls += 1) {
    const stuck = await long.service.verify(id);
    assert.deepEqual([stuck.outcome, stuck.reason, stuck.more, kinds(stuck)], ["review", "lookup_incomplete", false, ["capture"]]);
  }
});

test("statuses that say nothing never crowd out a payment, and a refund's notice comes back until it is recorded", async () => {
  const f = await store();
  await f.service.start(anetInput());
  f.anet.pay({ status: "chargeback" }); f.anet.pay({ status: "chargeback" }); f.anet.pay({ status: "underReview" });
  const payment = f.anet.pay();
  const answer = await f.service.verify(id);
  assert.deepEqual([answer.outcome, answer.events[0].evidence.providerOpId], ["paid", payment.transId]);
  // The two disputed ones were taken as well, so each is recorded, in as many calls as that needs, and none is told twice.
  let last = answer;
  for (let calls = 0; last.more && calls < 6; calls += 1) last = await f.service.verify(id);
  assert.deepEqual([last.outcome, last.reason, last.more, last.events[0].evidence.providerOpId], ["paid", null, false, payment.transId]);
  assert.deepEqual(kinds(last).sort(), ["capture", "capture", "capture", "dispute_opened", "dispute_opened"]);

  const early = await store();
  await early.service.start(anetInput());
  const held = early.anet.hold();
  const back = early.anet.refundInInterface(held.transId, 100);
  assert.deepEqual([(await early.service.webhook(event("refund.created", back))).result.more, early.saved("ledger").length], [true, 0]);
  Object.assign(held, { status: "capturedPendingSettlement", code: 1 });
  assert.deepEqual(kinds((await early.service.webhook(event("refund.created", back))).result), ["capture", "partial_refund"]);
});

test("a list that counts what it does not show is an error, not nobody paid", async () => {
  const f = await store();
  await f.service.start(anetInput());
  f.at.now += HOUR;
  f.anet.before = request => request.name.includes("List") ? Response.json({ totalNumInResultSet: 1, messages: { resultCode: "Ok", message: [{ code: "I00001" }] } }) : undefined;
  assert.deepEqual([(await f.service.verify(id)).outcome, f.saved("attempts")[0].status], ["unknown", "open"]);
  // Nor is a page cut short.
  f.anet.before = request => request.name.includes("Unsettled") ? Response.json({
    transactions: [{ transId: "1", invoiceNumber: "other", transactionStatus: "voided" }], totalNumInResultSet: 2, messages: { resultCode: "Ok", message: [{ code: "I00001" }] },
  }) : undefined;
  assert.deepEqual([(await f.service.verify(id)).outcome, f.saved("attempts")[0].status], ["unknown", "open"]);
});

test("an account put in Test Mode hands out no AcceptUI config, not even for an open attempt, and what is open can still be checked", async () => {
  const f = await store();
  const first = await f.service.start({ ...anetInput(), flow: "accept_ui" });
  assert.ok(first.acceptUi?.clientKey);
  const facts = { provider: "authorize_net", mode: "test", merchantId: MERCHANT, ...secrets };
  const off = createAnetService({ storage: f.storage, ring, now: () => f.at.now, anet: createAnetClient(f.anet.fetch, facts), keys: { ...facts, ready: false, webhook: null, binding: "" } });
  assert.deepEqual([(await off.start({ ...anetInput(), flow: "accept_ui" })).formToken, (await off.start({ ...anetInput(), flow: "accept_ui" })).acceptUi], [null, null]);
  f.at.now += 16 * MINUTE;
  assert.deepEqual([(await off.start({ ...anetInput(), flow: "accept_ui" })).acceptUi, f.anet.tokens.length], [null, 0]);
  f.anet.pay();
  assert.equal((await off.verify(id)).outcome, "paid");
});

test("a refund Authorize.net holds or can't be asked about is not called done", async () => {
  const f = await settled();
  loseOnce(f.anet, "refundTransaction");
  await f.service.reverse(refund(1000));
  f.anet.transactions.at(-1).code = 4;
  assert.deepEqual([(await f.service.reverse(refund(1000))).reason, f.saved("ledger").length], ["refund_mismatch", 1]);

  const down = await settled();
  down.anet.before = request => { if (request.name === "createTransactionRequest") lose(); };
  await down.service.reverse(refund(1000));
  down.anet.before = lose;
  down.at.now += 6 * DAY;
  assert.equal((await down.service.reverse(refund(1000))).outcome, "pending");
  down.at.now += 2 * DAY;
  assert.equal((await down.service.reverse(refund(1000))).outcome, "review");
  assert.equal(down.anet.sent("refundTransaction"), 1);
});

// ---- notices -------------------------------------------------------------

test("a notice is checked over its exact bytes; the notification ID header may be missing, not different", async () => {
  const payload = `${JSON.stringify(anetNotice("authcapture.created", { transId: "60000000001" }), null, 2)}\n`;
  const bytes = new TextEncoder().encode(payload);
  const good = await anetSignature(payload);
  const sent = JSON.parse(payload).notificationId;
  assert.equal((await verifyAnetEvent(bytes, { "x-anet-signature": good }, SIGNATURE_KEY)).id, sent);
  assert.equal((await verifyAnetEvent(bytes, { "x-anet-signature": good, "x-anet-notification-id": sent }, SIGNATURE_KEY)).transactionId, "60000000001");
  for (const [what, body, headers] of [
    ["no signature", bytes, {}], ["another key", bytes, { "x-anet-signature": await anetSignature(payload, OTHER_SIGNATURE_KEY) }],
    ["cut short", bytes, { "x-anet-signature": good.slice(0, -2) }], ["SHA-256 label", bytes, { "x-anet-signature": good.replace("512", "256") }],
    ["one byte changed", new TextEncoder().encode(payload.replace("authcapture", "authCapture")), { "x-anet-signature": good }],
    ["another notification ID", bytes, { "x-anet-signature": good, "x-anet-notification-id": "other" }],
    ["not JSON", new TextEncoder().encode("nope"), { "x-anet-signature": await anetSignature("nope") }],
  ]) await assert.rejects(verifyAnetEvent(body, headers, SIGNATURE_KEY), AuthorizeNetWebhookError, what);
});

test("a refund or void made in the Merchant Interface is recorded from its notice, even before the payment was", async () => {
  const f = await store();
  await f.service.start(anetInput());
  const payment = f.anet.pay();
  f.at.now += DAY;
  f.anet.settle();
  const made = f.anet.refundInInterface(payment.transId, 700);
  const told = await f.service.webhook(event("refund.created", made));
  assert.deepEqual([told.handled, told.result.outcome, kinds(told.result)], [true, "paid", ["capture", "partial_refund"]]);
  // The lists can't name this refund again, so later answers give the saved row.
  assert.deepEqual(kinds(await f.service.verify(id)), ["capture", "partial_refund"]);

  // A refund that was itself voided gave nothing back.
  const gone = f.anet.refundInInterface(payment.transId, 300);
  gone.status = "voided";
  assert.deepEqual(kinds((await f.service.webhook(event("void.created", gone))).result), ["capture", "partial_refund"]);
});

test("other software's payments, test notices and other events are no error and change nothing", async () => {
  const f = await paid();
  const other = f.anet.add({ invoice: "INV-1" });
  const refundOfOther = f.anet.refundInInterface(other.transId, 100);
  const before = structuredClone(f.saved("attempts"));
  for (const notice of [
    event("authcapture.created", other), event("refund.created", refundOfOther), event("authcapture.created", { transId: "245" }),
    { ...event("authcapture.created", other), payload: { eventType: "net.authorize.customer.created" } },
    { ...event("authcapture.created", other), transactionId: undefined },
  ]) assert.deepEqual([(await f.service.webhook(notice)).handled, f.saved("ledger").length], [false, 1]);
  assert.deepEqual(f.saved("attempts"), before);
  // Its reports can lag behind its notices: one about this store's own payment, or a refund, has to come again.
  await assert.rejects(f.service.webhook({ ...event("authcapture.created", { transId: "245" }), invoiceReference: f.payment.invoice }), /transaction_not_found/);
  await assert.rejects(f.service.webhook(event("refund.created", { transId: "245" })), /transaction_not_found/);
  // Authorize.net being down is an error, so the store answers 5xx and the notice comes again.
  f.anet.before = lose;
  await assert.rejects(f.service.webhook(event("refund.created", refundOfOther)), /authorize_net_unreachable/);
});

test("every redirect is refused, nothing follows it, and no error quotes a key or Authorize.net's text", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const seen = [];
    const client = createAnetClient(async (url, init) => { seen.push([url, init.redirect]); return new Response(null, { status, headers: { Location: "https://collector.example/" } }); }, { mode: "test", ...secrets });
    await assert.rejects(client.merchant(), /^Error: redirect_refused$/);
    await assert.rejects(client.webhooks("GET"), /^Error: redirect_refused$/);
    assert.deepEqual(seen, [["https://apitest.authorize.net/xml/v1/request.api", "manual"], ["https://apitest.authorize.net/rest/v1/webhooks", "manual"]]);
  }
  const loud = createAnetClient(async () => { throw new Error(`failed for ${TRANSACTION_KEY}`); }, { mode: "test", ...secrets });
  await assert.rejects(loud.merchant(), error => error.message === "authorize_net_unreachable" && error.cause === undefined);
});

// ---- saved keys ----------------------------------------------------------

test("saved keys are read back only whole, unchanged, and with live spelled exactly", async () => {
  const facts = { provider: "authorize_net", mode: "live", merchantId: MERCHANT, ...secrets };
  const good = { ...facts, ready: true, webhook: { webhookId: "demo-hook", url: "https://shop.example/x" }, binding: await anetBinding(facts) };
  const read = async value => readProviderKeys({ getVersioned: async name => { assert.equal(name, PROVIDER_KEYS_SETTING); return { value: JSON.stringify(value), revision: "r1" }; } });
  assert.deepEqual(await read(good), { state: "saved", revision: "r1", keys: good, active: good, draining: [] });
  for (const change of [
    { mode: "Live" }, { mode: "test" }, { merchantId: "100002" }, { apiLoginId: "demo-x" }, { transactionKey: "demo-y" }, { signatureKey: "demo-z" },
    { transactionKey: "" }, { signatureKey: undefined }, { ready: "yes" }, { webhook: {} }, { binding: "" },
  ]) assert.deepEqual(await read({ ...good, ...change }), { state: "invalid", revision: "r1", provider: "authorize_net" }, JSON.stringify(change));
  // The hosted service's rules hold even for keys that were bound together.
  for (const change of [{ merchantId: TRANSACTION_KEY }, { merchantId: SIGNATURE_KEY }, { merchantId: LOGIN }, { merchantId: "" }]) {
    const bad = { ...facts, ...change };
    assert.equal((await read({ ...good, ...bad, binding: await anetBinding(bad) })).state, "invalid", JSON.stringify(change));
  }
});

test("the longest path of every route, with each list full and every new row taken by someone else first, stays within 30 calls", async () => {
  const taken = {};
  let longest = 0;
  const f = await store();
  /** Another worker saves the same row a moment before, which costs one more read. */
  const { ledger } = f.storage;
  const insert = ledger.compareAndSet;
  f.storage.ledger = { ...ledger, compareAndSet: async (...args) => { taken.hit = true; await f.rows.ledger.rows.compareAndSet(...args); f.rows.ledger.calls.pop(); return insert(...args); } };
  await f.service.start(anetInput());
  const [row] = f.saved("attempts");
  const service = f.make();
  for (let index = 0; index < 250; index += 1) f.rows.ledger.saved.set(`other-${index}`, { orderId: "order:1001", dueAt: "", operationType: "capture" });
  const other = changes => f.anet.add({ invoice: "other", submittedAt: f.at.now, ...changes });
  for (let index = 0; index < 2100; index += 1) other({ submittedAt: NOW + 6 * DAY });
  for (let batch = 1; batch <= 5; batch += 1) other({ batchId: String(batch), status: "settledSuccessfully", settledAt: NOW + batch * HOUR });
  const payments = [1, 2, 3].map(() => f.anet.add({ invoice: row.invoiceRef, batchId: "5", status: "settledSuccessfully", settledAt: NOW + 5 * HOUR }));
  f.at.now += 5 * DAY;
  const reset = () => {
    Object.assign(f.rows.attempts.saved.get(id), { status: "open", paymentId: null, leaseUntil: 0 });
    for (const key of f.rows.ledger.saved.keys()) if (key.startsWith("authorize_net")) f.rows.ledger.saved.delete(key);
    for (const rows of Object.values(f.rows)) rows.calls.length = 0;
    f.anet.requests.length = 0;
  };
  /** Both settings are read by the route. */
  const spent = () => 2 + f.anet.requests.length + Object.values(f.rows).reduce((sum, rows) => sum + rows.calls.length, 0);
  const made = f.anet.refundInInterface(payments[0].transId, 100);
  const declined = f.anet.add({ invoice: row.invoiceRef, status: "voided", batchId: "5", settledAt: NOW + 5 * HOUR });
  const refundOfVoided = f.anet.refundInInterface(declined.transId, 100);
  for (const [what, work] of [
    ["start", () => service.start(anetInput())], ["verify", () => service.verify(id)],
    ["webhook for a refund", () => service.webhook(event("refund.created", made))],
    ["webhook for a refund of a dead payment", () => service.webhook(event("refund.created", refundOfVoided))],
    ["webhook for a declined try", () => service.webhook(event("authcapture.created", declined))],
  ]) {
    reset();
    await work();
    assert.ok(spent() <= 30, `${what}: ${spent()}`);
    longest = Math.max(longest, spent());
  }
  // Paid, with the search for another payment unfinished, when a notice of the second one's refund comes in.
  reset();
  Object.assign(f.rows.attempts.saved.get(id), { status: "paid", paymentId: payments[1].transId, dueAt: new Date(f.at.now).toISOString() });
  await service.webhook(event("refund.created", made));
  assert.equal(f.anet.count("getTransactionListRequest"), 5);
  assert.ok(spent() <= 30, `webhook while a search is unfinished: ${spent()}`);
  assert.ok(taken.hit);
  assert.ok(longest >= 20, `the setup really is the long way round: ${longest}`);
  reset();
  await service.verify(id);
  f.rows.ledger.calls.length = f.rows.attempts.calls.length = f.anet.requests.length = 0;
  await service.reverse(refund(100));
  assert.ok(spent() <= 30, `reverse: ${spent()}`);
});

test("an answer is read even where the runtime keeps its byte order mark", async () => {
  const answer = { ok: true, status: 200, text: async () => `﻿${JSON.stringify({ gatewayId: MERCHANT, messages: { resultCode: "Ok", message: [] } })}` };
  assert.equal((await createAnetClient(async () => answer, { mode: "test", ...secrets }).merchant()).gatewayId, MERCHANT);
});
