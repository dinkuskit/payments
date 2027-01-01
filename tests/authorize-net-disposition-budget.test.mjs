import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTHORIZE_NET_HOSTED_SANDBOX_URL,
  AUTHORIZE_NET_SANDBOX_CALL_LIMIT,
  AuthorizeNetError,
  buildAuthorizeNetInvoiceReference,
  createAuthorizeNetGateway,
  createAuthorizeNetPaymentPort,
  createSandboxCallMeter,
  transactionOutcome,
} from "../src/authorize-net/checkout.ts";
import { createAnetClient, createAnetService } from "../src/direct/anet.ts";
import { anetInput, LOGIN, MERCHANT, SIGNATURE_KEY, TRANSACTION_KEY } from "./helpers/fake-anet.ts";
import { fakeRows } from "./helpers/fake-rows.mjs";

const credentials = { apiLoginId: "synthetic-login", transactionKey: "synthetic-transaction-key", merchantCurrency: "USD", mode: "test" };
const siteId = "store-audit4";
const payPageUrl = "https://payments.example/v1/pay/authorize-net/store-audit4";
const payment = {
  attemptId: "attempt-a4",
  bindingRef: "bind-audit4",
  lines: [{ catalogItemId: "sku", quantity: 1, name: "Item", unitPrice: { currency: "USD", minor: "1200" } }],
  total: { currency: "USD", minor: "1200" },
  paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
  paymentMethods: ["card"],
};
const identity = await buildAuthorizeNetInvoiceReference(siteId, payment.attemptId);
const baseTx = {
  id: "100",
  status: "settledSuccessfully",
  responseCode: 1,
  amountMinor: 1200,
  authAmountMinor: 1200,
  settleAmountMinor: 1200,
  currency: "USD",
  invoiceNumber: identity,
  refId: null,
};

function createCountingHarness(options = {}) {
  const limit = options.limit ?? AUTHORIZE_NET_SANDBOX_CALL_LIMIT;
  const records = new Map();
  const transactions = {};
  const state = {
    clock: 1_800_000_000_000,
    calls: [],
    gatewayReads: [],
    paidTwiceCalls: [],
    mints: 0,
    mintGate: null,
    onMint: null,
    onRead: null,
    crashInPaidTwice: false,
    crashAfterReceiverCommit: false,
    receivedPaidTwiceKeys: new Set(),
    observableEffects: [],
  };
  const take = label => {
    state.calls.push(label);
    if (state.calls.length > limit) {
      throw new Error(`hard_30_call_limit_exceeded:${state.calls.length}:${label}`);
    }
  };
  const meter = createSandboxCallMeter(limit, options.initialUsed ?? 0);
  for (let i = 0; i < (options.initialUsed ?? 0); i++) state.calls.push("host.pre");
  const meteredMeter = {
    limit: meter.limit,
    get used() { return state.calls.length; },
    remaining() { return Math.max(0, limit - state.calls.length); },
    canAdmit(needed) { return state.calls.length + needed <= limit; },
    charge(label = "meter") { take(label); },
  };

  const gateway = createAuthorizeNetGateway({
    ...credentials,
    transport: {
      request: async body => {
        if (body.getTransactionDetailsRequest) {
          const id = body.getTransactionDetailsRequest.transId;
          state.gatewayReads.push(id);
          await state.onRead?.(id);
          const found = transactions[id];
          if (!found) throw new Error("provider timeout");
          if (found.__raw) return { messages: { resultCode: "Ok" }, transaction: { order: { invoiceNumber: found.invoiceNumber ?? identity }, ...found.__raw, transId: id } };
          return { messages: { resultCode: "Ok" }, transaction: { order: { invoiceNumber: found.invoiceNumber ?? identity }, authAmount: "12.00", ...found, transId: id } };
        }
        state.mints += 1;
        state.onMint?.(state.mints);
        if (state.mintGate) await state.mintGate;
        return { messages: { resultCode: "Ok" }, token: `tok-${state.mints}` };
      },
    },
  });

  const port = createAuthorizeNetPaymentPort({
    gateway,
    siteId,
    hostedUrl: AUTHORIZE_NET_HOSTED_SANDBOX_URL,
    returnUrl: "https://store.example/checkout/success",
    cancelUrl: "https://store.example/checkout",
    payPageUrl,
    now: () => state.clock,
    meter: options.useMeter === false ? undefined : meteredMeter,
    store: {
      transaction: fn => fn({
        read: id => structuredClone(records.get(id) ?? null),
        write: (id, value) => records.set(id, structuredClone(value)),
      }),
    },
    paidTwice: async (attemptId, record, notice) => {
      state.paidTwiceCalls.push({ attemptId, txId: notice?.transactionId, key: notice?.idempotencyKey, alsoPaid: [...(record.alsoPaid ?? [])] });
      if (state.crashInPaidTwice) throw new Error("simulated_callback_crash");
      const key = notice?.idempotencyKey ?? `${attemptId}:${record.alsoPaid?.at(-1) ?? ""}`;
      if (!state.receivedPaidTwiceKeys.has(key)) {
        state.receivedPaidTwiceKeys.add(key);
        state.observableEffects.push(key);
      }
      if (state.crashAfterReceiverCommit) {
        state.crashAfterReceiverCommit = false;
        throw new Error("simulated_crash_pre_ack");
      }
    },
  });

  const resetCallCount = (initialUsed = 0) => {
    state.calls.length = 0;
    for (let i = 0; i < initialUsed; i++) state.calls.push("host.pre");
  };

  return { records, transactions, state, port, resetCallCount };
}

test("D2-D5 classifier matrix: zero-settlement, unpaid allowlist, provisional holds, paid omission policy, and reversals", () => {
  const expected = { minor: "1200", currency: "USD" };

  // D3: Definitive unpaid allowlist allows $0 / null / absent settle with auth = 0 or expectedMinor.
  for (const status of ["declined", "voided", "failed", "errored", "error"]) {
    for (const authAmountMinor of [0, 1200]) {
      for (const settleAmountMinor of [0, null, undefined]) {
        assert.equal(
          transactionOutcome({ ...baseTx, status, responseCode: 2, authAmountMinor, settleAmountMinor }, expected),
          "unpaid",
          `${status} auth=${authAmountMinor} settle=${String(settleAmountMinor)}`,
        );
      }
    }
    // Contradictory positive settlement on definitive unpaid status -> unknown (never unpaid or mismatch).
    assert.equal(
      transactionOutcome({ ...baseTx, status, responseCode: 2, authAmountMinor: 1200, settleAmountMinor: 600 }, expected),
      "unknown",
      `contradictory ${status} positive settle`,
    );
    assert.equal(
      transactionOutcome({ ...baseTx, status, responseCode: 2, authAmountMinor: 1200, settleAmountMinor: 1200 }, expected),
      "unknown",
      `contradictory ${status} full settle`,
    );
    // Positive wrong auth on definitive unpaid status -> semantic mismatch.
    assert.throws(
      () => transactionOutcome({ ...baseTx, status, responseCode: 2, authAmountMinor: 900, settleAmountMinor: 0 }, expected),
      err => err instanceof AuthorizeNetError && err.message === "amount_or_currency_mismatch" && err.provenance === "semantic",
    );
  }

  // D4: settlementError, holds, pending capture, and unrecognized statuses ALWAYS map to unknown (never unpaid or partial).
  for (const status of [
    "settlementError", "FDSPendingReview", "FDSAuthorizedPendingReview", "authorizedPendingCapture",
    "pendingSettlement", "updatingSettlement", "generalError", "communicationError", "expired", "unrecognizedStatus", null,
  ]) {
    for (const authAmountMinor of [0, 1200]) {
      for (const settleAmountMinor of [0, null, undefined, ...(authAmountMinor > 0 ? [600, 1200] : [])]) {
        assert.equal(
          transactionOutcome({ ...baseTx, status, responseCode: 4, authAmountMinor, settleAmountMinor }, expected),
          "unknown",
          `${String(status)} auth=${authAmountMinor} settle=${String(settleAmountMinor)}`,
        );
      }
    }
    assert.throws(
      () => transactionOutcome({ ...baseTx, status, responseCode: 4, authAmountMinor: 500, settleAmountMinor: 0 }, expected),
      err => err instanceof AuthorizeNetError && err.message === "amount_or_currency_mismatch" && err.provenance === "semantic",
    );
  }

  // D5: PAID_TRANSACTION_STATUSES rules.
  assert.equal(transactionOutcome({ ...baseTx, status: "capturedPendingSettlement", settleAmountMinor: 1200 }, expected), "paid");
  assert.equal(transactionOutcome({ ...baseTx, status: "settledSuccessfully", settleAmountMinor: 1200 }, expected), "paid");
  assert.equal(transactionOutcome({ ...baseTx, status: "capturedPendingSettlement", settleAmountMinor: 600 }, expected), "partial");
  assert.equal(transactionOutcome({ ...baseTx, status: "settledSuccessfully", settleAmountMinor: 600 }, expected), "partial");
  assert.equal(transactionOutcome({ ...baseTx, status: "capturedPendingSettlement", settleAmountMinor: 0 }, expected), "unknown");
  assert.equal(transactionOutcome({ ...baseTx, status: "settledSuccessfully", settleAmountMinor: 0 }, expected), "unknown");
  assert.equal(transactionOutcome({ ...baseTx, status: "capturedPendingSettlement", settleAmountMinor: null }, expected), "paid");
  assert.equal(transactionOutcome({ ...baseTx, status: "capturedPendingSettlement", settleAmountMinor: undefined }, expected), "paid");
  assert.equal(transactionOutcome({ ...baseTx, status: "settledSuccessfully", settleAmountMinor: null }, expected), "unknown");
  assert.equal(transactionOutcome({ ...baseTx, status: "settledSuccessfully", settleAmountMinor: undefined }, expected), "unknown");
  assert.equal(transactionOutcome({ ...baseTx, status: "settledSuccessfully", responseCode: 2, settleAmountMinor: 1200 }, expected), "unknown");

  // D2: Reversals vs original sale voided.
  for (const rev of [
    { transactionType: "refundTransaction", status: "refundSettledSuccessfully", authAmountMinor: 1200, settleAmountMinor: 1200 },
    { transactionType: "refundTransaction", status: "refundPendingSettlement", authAmountMinor: 400, settleAmountMinor: 0 },
    { transactionType: "voidTransaction", status: "voided", authAmountMinor: 0, settleAmountMinor: 0 },
    { transactionType: "voidTransaction", status: "capturedPendingSettlement", authAmountMinor: 1200, settleAmountMinor: null },
  ]) {
    assert.equal(transactionOutcome({ ...baseTx, ...rev }, expected), "nonpayment");
  }
  assert.equal(transactionOutcome({ ...baseTx, transactionType: "authCaptureTransaction", status: "voided", authAmountMinor: 1200, settleAmountMinor: 0 }, expected), "unpaid");

  // D2 / D6: Malformed/incomplete vs semantic provenance metadata while retaining amount_or_currency_mismatch code.
  for (const [override, expectedProvenance] of [
    [{ authAmountMinor: null }, "incomplete"],
    [{ authAmountMinor: undefined }, "incomplete"],
    [{ currency: null }, "incomplete"],
    [{ authAmountMinor: -1 }, "malformed"],
    [{ authAmountMinor: 12.5 }, "malformed"],
    [{ settleAmountMinor: -1 }, "malformed"],
    [{ settleAmountMinor: 12.5 }, "malformed"],
    [{ authAmountMinor: Number.MAX_SAFE_INTEGER + 1 }, "malformed"],
    [{ currency: "EUR" }, "semantic"],
    [{ authAmountMinor: 1200, settleAmountMinor: 1300 }, "semantic"],
    [{ authAmountMinor: 0, settleAmountMinor: 100 }, "semantic"],
    [{ transactionType: "refundTransaction", authAmountMinor: 1300, settleAmountMinor: 0 }, "semantic"],
  ]) {
    assert.throws(
      () => transactionOutcome({ ...baseTx, ...override }, expected),
      err => err instanceof AuthorizeNetError &&
        err.message === "amount_or_currency_mismatch" &&
        err.provenance === expectedProvenance,
      JSON.stringify(override),
    );
  }
});

test("D12 seeded property-based classifier suite (500 trials): invariants hold across all combinations", () => {
  let seed = 0x5f3759df;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const pick = arr => arr[Math.floor(nextRand() * arr.length)];
  const statuses = [
    "capturedPendingSettlement", "settledSuccessfully", "declined", "voided", "failed", "errored", "error",
    "settlementError", "FDSPendingReview", "authorizedPendingCapture", "pendingSettlement", "refundPendingSettlement", "weirdStatus", null,
  ];
  const types = ["authCaptureTransaction", "priorAuthCaptureTransaction", "refundTransaction", "voidTransaction", null];

  for (let i = 0; i < 500; i++) {
    const exp = pick(["100", "1200", "9999"]);
    const expNum = Number(exp);
    const status = pick(statuses);
    const transactionType = pick(types);
    const responseCode = pick([1, 2, 3, 4, null]);
    const authAmountMinor = pick([0, expNum, expNum - 1, expNum + 1, null, -5, 12.3]);
    const settleAmountMinor = pick([0, null, undefined, Math.floor(expNum / 2), expNum, expNum + 1, -1, 1.5]);
    const currency = pick(["USD", "USD", "USD", "EUR", null]);
    const tx = { id: `tx-${i}`, status, transactionType, responseCode, amountMinor: authAmountMinor, authAmountMinor, settleAmountMinor, currency, invoiceNumber: identity, refId: null };

    let out;
    let err = null;
    try {
      out = transactionOutcome(tx, { minor: exp, currency: "USD" });
    } catch (e) {
      err = e;
    }

    if (err) {
      assert.equal(err instanceof AuthorizeNetError, true);
      assert.equal(err.message, "amount_or_currency_mismatch");
      assert.ok(["semantic", "incomplete", "malformed"].includes(err.provenance));
      continue;
    }
    // Invariant: settlementError NEVER maps to unpaid or partial.
    if (status === "settlementError" && transactionType !== "refundTransaction" && transactionType !== "voidTransaction") {
      assert.equal(out, "unknown");
    }
    // Invariant: settle === 0 on sale NEVER maps to paid or partial.
    if (settleAmountMinor === 0 && transactionType !== "refundTransaction" && transactionType !== "voidTransaction") {
      assert.ok(out === "unpaid" || out === "unknown");
    }
    // Invariant: partial ONLY on PAID_TRANSACTION_STATUSES.
    if (out === "partial") {
      assert.ok(status === "capturedPendingSettlement" || status === "settledSuccessfully");
      assert.equal(responseCode, 1);
      assert.ok(settleAmountMinor > 0 && settleAmountMinor < expNum);
    }
    // Invariant: settledSuccessfully with null/undefined settle NEVER maps to paid.
    if (status === "settledSuccessfully" && settleAmountMinor == null && transactionType !== "refundTransaction" && transactionType !== "voidTransaction") {
      assert.notEqual(out, "paid");
    }
  }
});

test("D11 direct/anet.ts compatibility: unknown, partial, nonpayment, and malformed gateway responses never false-confirm", async () => {
  for (const [label, txPatch, expectedStatus] of [
    ["capturedPendingSettlement settle=0", { status: "capturedPendingSettlement", code: 1, amount: 0, authorized: 2500 }, "held"],
    ["settledSuccessfully absent settle", { status: "settledSuccessfully", code: 1, rawSettle: undefined }, "held"],
    ["provisional hold", { status: "FDSPendingReview", code: 4, amount: 0, authorized: 2500 }, "held"],
    ["malformed non-integer settleAmount", { status: "capturedPendingSettlement", code: 1, rawSettle: "12.001" }, "held"],
    ["missing authAmount", { status: "capturedPendingSettlement", code: 1, rawAuth: undefined }, "held"],
  ]) {
    const attempts = fakeRows();
    const ledger = fakeRows();
    const operations = fakeRows();
    const cursors = fakeRows();
    let storedTx = null;
    const customFetch = async (_url, init) => {
      const body = JSON.parse(String(init.body));
      if (body.getTransactionDetailsRequest) {
        return Response.json({
          messages: { resultCode: "Ok" },
          transaction: {
            transId: storedTx.transId,
            transactionType: "authCaptureTransaction",
            transactionStatus: txPatch.status,
            responseCode: txPatch.code,
            ...("rawAuth" in txPatch ? (txPatch.rawAuth !== undefined ? { authAmount: txPatch.rawAuth } : {}) : { authAmount: "25.00" }),
            ...("rawSettle" in txPatch ? (txPatch.rawSettle !== undefined ? { settleAmount: txPatch.rawSettle } : {}) : { settleAmount: ((txPatch.amount ?? 2500) / 100).toFixed(2) }),
            order: { invoiceNumber: storedTx.invoiceRef },
          },
        });
      }
      if (body.getUnsettledTransactionListRequest || body.getSettledBatchListRequest || body.getTransactionListRequest) {
        return Response.json({ messages: { resultCode: "Ok" }, totalNumInResultSet: 0 });
      }
      if (body.getMerchantDetailsRequest) {
        return Response.json({ messages: { resultCode: "Ok" }, publicClientKey: "pk" });
      }
      return Response.json({ messages: { resultCode: "Ok" }, token: "tok" });
    };
    const keys = { provider: "authorize_net", mode: "test", apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY, merchantId: MERCHANT, ready: true, webhook: null, clientKey: "pk", binding: "b" };
    const ring = { activeKid: "k1", keys: { k1: "11".repeat(32) } };
    const service = createAnetService({
      storage: { attempts: attempts.rows, ledger: ledger.rows, operations: operations.rows, cursors: cursors.rows },
      anet: createAnetClient(customFetch, keys),
      keys,
      ring,
    });
    const started = await service.start({ ...anetInput({ merchantAccountId: MERCHANT }, { attemptId: "att-direct-1" }), flow: "accept_ui" });
    storedTx = { transId: "9001", invoiceRef: started.session.sessionId };
    const row = [...attempts.saved.values()][0];
    await attempts.rows.updateIf(row.id, { where: { status: "open" }, set: { paymentId: "9001", status: "held" } });
    const checked = await service.verify(started.attemptId);
    assert.notEqual(checked.outcome, "paid", label);
    assert.equal(ledger.saved.size, 0, label);
    const saved = [...attempts.saved.values()][0];
    assert.equal(saved.status, expectedStatus, label);
  }
});

test("D3/D4/D6/D7: settlementError(0), holds, malformed payloads stay open & block retry and expired-unpaid", async () => {
  const { records, transactions, state, port } = createCountingHarness();
  const { session } = await port.ensureSession(payment);

  // settlementError(0) blocks retry and expired-unpaid, never enters dispositions or settled[].
  transactions["101"] = { responseCode: 2, transactionStatus: "settlementError", authAmount: "12.00", settleAmount: "0.00" };
  port.recordTransaction(payment.attemptId, "101");
  assert.deepEqual(await port.lookup(payment), { outcome: "unknown" });
  assert.deepEqual(await port.payPage(session.sessionId), { action: "redirect", url: "https://store.example/checkout/success" });
  assert.equal(records.get(payment.attemptId).dispositions, undefined);
  assert.equal(records.get(payment.attemptId).settled, undefined);

  // Past expiry + settle margin, settlementError(0) STILL never returns expired-unpaid.
  state.clock += 3_600_000;
  assert.deepEqual(await port.lookup(payment), { outcome: "unknown" });

  // Later capture on 101 settles cleanly as paid.
  transactions["101"] = { responseCode: 1, transactionStatus: "settledSuccessfully", authAmount: "12.00", settleAmount: "12.00" };
  const paid = await port.lookup(payment);
  assert.equal(paid.outcome, "paid");
  assert.equal(paid.paymentId, "101");

  // Malformed gateway observation stays open and does not produce a permanent mismatch refusal.
  const att2 = { ...payment, attemptId: "att-malfrm" };
  const att2Identity = await buildAuthorizeNetInvoiceReference(siteId, att2.attemptId);
  await port.ensureSession(att2);
  transactions["201"] = { invoiceNumber: att2Identity, __raw: { responseCode: 1, transactionStatus: "settledSuccessfully" } }; // missing authAmount
  port.recordTransaction(att2.attemptId, "201");
  assert.deepEqual(await port.lookup(att2), { outcome: "unknown" });
  assert.equal(records.get(att2.attemptId).dispositions, undefined);
  assert.equal(records.get(att2.attemptId).settled, undefined);
});

test("D6-D8: T1 paid + T2 held/provisional/settlementError/malformed triggers exactly 1 paidTwice when T2 captures", async () => {
  for (const [label, initialT2] of [
    ["capturedPendingSettlement settle=0", { responseCode: 1, transactionStatus: "capturedPendingSettlement", settleAmount: "0.00" }],
    ["interim capturedPendingSettlement partial", { responseCode: 1, transactionStatus: "capturedPendingSettlement", settleAmount: "6.00" }],
    ["settlementError(0)", { responseCode: 2, transactionStatus: "settlementError", settleAmount: "0.00" }],
    ["malformed missing authAmount", { __raw: { responseCode: 1, transactionStatus: "capturedPendingSettlement" } }],
    ["transient unreadable", null],
  ]) {
    const { records, transactions, state, port } = createCountingHarness();
    await port.ensureSession(payment);
    transactions["101"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
    if (initialT2) transactions["102"] = initialT2;
    port.recordTransaction(payment.attemptId, "101");
    port.recordTransaction(payment.attemptId, "102");

    const first = await port.lookup(payment);
    assert.equal(first.outcome, "paid", label);
    assert.equal(first.paymentId, "101", label);
    assert.equal(records.get(payment.attemptId).settled, undefined, label);
    assert.equal(records.get(payment.attemptId).dispositions, undefined, label);
    assert.deepEqual(port.openTries(payment.attemptId), ["102"], label);
    assert.equal(state.observableEffects.length, 0, label);

    // T2 captures later -> recheck finds it and triggers exactly 1 paidTwice effect.
    transactions["102"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
    assert.equal(await port.recheck(payment.attemptId), true, label);
    assert.equal(await port.recheck(payment.attemptId), true, label);
    assert.equal(state.observableEffects.length, 1, label);
    assert.deepEqual(records.get(payment.attemptId).alsoPaid, ["102"], label);
  }
});

test("D7 CAS payPage: concurrent payment arrival during async createHostedPayment suppresses minted card form", async () => {
  const { records, transactions, state, port } = createCountingHarness();
  const { session } = await port.ensureSession(payment);
  state.clock += 900_000; // force token refresh
  let release;
  state.mintGate = new Promise(resolve => { release = resolve; });
  const pending = port.payPage(session.sessionId);
  await new Promise(resolve => setTimeout(resolve, 10));
  // Concurrent paid settlement committed while createHostedPayment is in flight.
  const current = records.get(payment.attemptId);
  records.set(payment.attemptId, { ...current, paidId: "999", version: (current.version ?? 0) + 1 });
  transactions["999"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
  release();
  assert.deepEqual(await pending, { action: "redirect", url: "https://store.example/checkout/success" });
  assert.equal(records.get(payment.attemptId).token, "tok-1"); // new tok-2 never persisted
});

test("D8 Round-4 Blocker 1: crash post-receiver-commit / pre-sender-ack deduplicates on retry (1 observable effect)", async () => {
  const { records, transactions, state, port } = createCountingHarness();
  await port.ensureSession(payment);
  transactions["101"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
  transactions["102"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
  port.recordTransaction(payment.attemptId, "101");
  port.recordTransaction(payment.attemptId, "102");

  state.crashAfterReceiverCommit = true;
  const paid = await port.lookup(payment);
  assert.equal(paid.outcome, "paid");
  // Receiver committed once, sender crashed before ack -> pendingPaidTwice still retains "102".
  assert.deepEqual(state.observableEffects, [`${payment.attemptId}:102`]);
  assert.deepEqual(records.get(payment.attemptId).pendingPaidTwice, ["102"]);
  assert.deepEqual(port.openTries(payment.attemptId), []);

  // Alarm retry delivers & acks; receiver deduplicates so total observable effects remains 1.
  assert.equal(await port.recheck(payment.attemptId), true);
  assert.deepEqual(state.observableEffects, [`${payment.attemptId}:102`]);
  assert.equal(records.get(payment.attemptId).pendingPaidTwice, undefined);
});

test("D9-D10 hard 30-call budget: 1 paid + 19 semantic mismatches finishes in 1 pass with 0 refetches", async () => {
  const { records, transactions, state, port, resetCallCount } = createCountingHarness();
  await port.ensureSession(payment);
  transactions["100"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
  port.recordTransaction(payment.attemptId, "100");
  for (let i = 1; i <= 19; i++) {
    const id = String(200 + i);
    transactions[id] = { responseCode: 2, transactionStatus: "declined", authAmount: "9.00", settleAmount: "0.00" };
    port.recordTransaction(payment.attemptId, id);
  }
  resetCallCount(2); // simulate host initial calls (binding + pre-work)
  state.gatewayReads.length = 0;

  const outcome = await port.lookup(payment);
  assert.equal(outcome.outcome, "paid");
  assert.equal(outcome.paymentId, "100");
  assert.equal(state.gatewayReads.length, 20);
  assert.ok(state.calls.length <= 30, `expected <=30 calls, got ${state.calls.length}`);

  // All 19 mismatches persisted as terminal dispositions -> 0 refetches on subsequent lookup/recheck.
  const rec = records.get(payment.attemptId);
  assert.equal(Object.keys(rec.dispositions ?? {}).length, 19);
  assert.equal(rec.settled?.length, 19);
  resetCallCount(0);
  state.gatewayReads.length = 0;
  assert.equal((await port.lookup(payment)).paymentId, "100");
  assert.equal(await port.recheck(payment.attemptId), true);
  assert.equal(state.gatewayReads.length, 0);
});

test("D9-D10 hard 30-call budget: 1 paid + 19 malformed/provisional yields cleanly and rotates cursor across ticks", async () => {
  const { records, transactions, state, port, resetCallCount } = createCountingHarness();
  await port.ensureSession(payment);
  transactions["100"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
  port.recordTransaction(payment.attemptId, "100");
  for (let i = 1; i <= 19; i++) {
    const id = String(300 + i);
    transactions[id] = { responseCode: 2, transactionStatus: "settlementError", settleAmount: "0.00" };
    port.recordTransaction(payment.attemptId, id);
  }

  // Simulate tight host budget (15 initial calls already used -> only ~12 gateway reads fit in lookup).
  resetCallCount(15);
  state.gatewayReads.length = 0;
  const first = await port.lookup(payment);
  assert.equal(first.outcome, "paid");
  assert.equal(first.paymentId, "100");
  assert.ok(state.calls.length <= 30);
  assert.equal(port.openTries(payment.attemptId).length, 19);

  // Recheck across ticks with tight budget rotates through all 19 open tries via recheckCursor without exceeding 30.
  const seenAcrossTicks = new Set();
  for (let tick = 0; tick < 3; tick++) {
    resetCallCount(10);
    state.gatewayReads.length = 0;
    const done = await port.recheck(payment.attemptId);
    assert.equal(done, false);
    assert.ok(state.calls.length <= 30);
    for (const id of state.gatewayReads) seenAcrossTicks.add(id);
  }
  assert.equal(seenAcrossTicks.size, 19, "fair continuation cursor visits all 19 persistent open tries");
  assert.equal(records.get(payment.attemptId).settled, undefined);
});

test("D9 budget exhaustion at every admission boundary never exceeds 30 calls or refetches same ID", async () => {
  for (const initialUsed of [0, 10, 20, 25, 28, 29]) {
    const { transactions, state, port, resetCallCount } = createCountingHarness();
    await port.ensureSession(payment);
    transactions["100"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
    transactions["101"] = { responseCode: 2, transactionStatus: "settlementError", settleAmount: "0.00" };
    transactions["102"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00" };
    for (const id of ["100", "101", "102"]) port.recordTransaction(payment.attemptId, id);

    resetCallCount(initialUsed);
    state.gatewayReads.length = 0;
    const res = await port.lookup(payment);
    assert.ok(res.outcome === "paid" || res.outcome === "unknown", `initialUsed=${initialUsed}`);
    assert.ok(state.calls.length <= 30, `initialUsed=${initialUsed} calls=${state.calls.length}`);
    assert.equal(new Set(state.gatewayReads).size, state.gatewayReads.length, `single pass initialUsed=${initialUsed}`);
  }
});

test("D10 20-item ceiling protects unresolved transactions (no silent eviction, fails closed)", async () => {
  const { records, state, port } = createCountingHarness({ useMeter: false });
  const { session } = await port.ensureSession(payment);
  for (let i = 1; i <= 20; i++) {
    port.recordTransaction(payment.attemptId, String(500 + i));
  }
  assert.throws(
    () => port.recordTransaction(payment.attemptId, "521"),
    err => err instanceof AuthorizeNetError && err.message === "transaction_overflow",
  );
  const saved = records.get(payment.attemptId);
  assert.equal(saved.overflow, true);
  assert.equal(saved.transactionIds.length, 20);
  assert.equal(saved.transactionIds[0], "501", "index 0 unresolved try is never silently evicted");
  assert.equal(saved.transactionIds.includes("521"), false);
  // Overflow fails closed on lookup and payPage without issuing card form or expired-unpaid.
  state.clock += 3_600_000;
  assert.deepEqual(await port.lookup(payment), { outcome: "unknown" });
  assert.deepEqual(await port.payPage(session.sessionId), { action: "redirect", url: "https://store.example/checkout/success" });

  // Unpaid attempt with blocking holds (partial, nonpayment, mismatch, untyped legacy settled) NEVER evicts them at 20-item ceiling.
  for (const [label, setup] of [
    ["partial", rec => { rec.dispositions = { "601": { kind: "partial" } }; }],
    ["nonpayment", rec => { rec.dispositions = { "601": { kind: "nonpayment" } }; }],
    ["mismatch", rec => { rec.dispositions = { "601": { kind: "mismatch", reason: "amount_or_currency_mismatch" } }; }],
    ["legacy settled hold", rec => { rec.settled = ["601"]; }],
  ]) {
    const holdAtt = { ...payment, attemptId: `att-${label.replace(/\s+/g, "-")}`.slice(0, 11) };
    await port.ensureSession(holdAtt);
    for (let i = 1; i <= 20; i++) port.recordTransaction(holdAtt.attemptId, String(600 + i));
    const rec = records.get(holdAtt.attemptId);
    setup(rec);
    records.set(holdAtt.attemptId, rec);
    assert.throws(
      () => port.recordTransaction(holdAtt.attemptId, "621"),
      err => err instanceof AuthorizeNetError && err.message === "transaction_overflow",
      label,
    );
    const after = records.get(holdAtt.attemptId);
    assert.equal(after.overflow, true, label);
    assert.equal(after.transactionIds[0], "601", `${label} at index 0 must not be evicted`);
    assert.equal(after.transactionIds.includes("621"), false, label);
  }
});

test("D1 & D10 legacy settled[] dual-read and separately budgeted repairLegacySettled", async () => {
  const { records, transactions, state, port } = createCountingHarness({ useMeter: false });
  const { session } = await port.ensureSession(payment);
  // Legacy unpaid attempt with untyped settled[] entry.
  const rec = records.get(payment.attemptId);
  records.set(payment.attemptId, { ...rec, transactionId: "701", transactionIds: ["701", "702"], settled: ["701"] });
  transactions["702"] = { responseCode: 2, transactionStatus: "declined", settleAmount: "0.00" };
  transactions["701"] = { responseCode: 2, transactionStatus: "settlementError", settleAmount: "0.00" };

  // Hot path never refetches legacy 701 and treats it conservatively as a hold blocking retry and expired-unpaid.
  state.gatewayReads.length = 0;
  assert.deepEqual(await port.payPage(session.sessionId), { action: "redirect", url: "https://store.example/checkout/success" });
  assert.deepEqual(state.gatewayReads, ["702"]);
  state.clock += 3_600_000;
  state.gatewayReads.length = 0;
  assert.deepEqual(await port.lookup(payment), { outcome: "unknown" });
  assert.deepEqual(state.gatewayReads, []);

  // Separately budgeted repair classifies legacy 701 (settlementError -> cleared from settled[] to open).
  const repaired = await port.repairLegacySettled(payment.attemptId);
  assert.deepEqual(repaired, { repaired: 1, remaining: 0 });
  assert.equal(records.get(payment.attemptId).settled.includes("701"), false);

  // Paid attempt with legacy settled[] entry containing missed 2nd paid try recovers paidTwice on repair.
  const attPaid = { ...payment, attemptId: "att-lpaid" };
  const attPaidIdentity = await buildAuthorizeNetInvoiceReference(siteId, attPaid.attemptId);
  await port.ensureSession(attPaid);
  const recPaid = records.get(attPaid.attemptId);
  records.set(attPaid.attemptId, { ...recPaid, paidId: "801", transactionId: "802", transactionIds: ["801", "802"], settled: ["802"] });
  transactions["802"] = { responseCode: 1, transactionStatus: "settledSuccessfully", settleAmount: "12.00", invoiceNumber: attPaidIdentity };
  assert.equal((await port.lookup(attPaid)).paymentId, "801");
  assert.equal(state.observableEffects.length, 0);
  assert.deepEqual(await port.repairLegacySettled(attPaid.attemptId), { repaired: 1, remaining: 0 });
  assert.deepEqual(records.get(attPaid.attemptId).alsoPaid, ["802"]);
  assert.deepEqual(state.observableEffects, ["att-lpaid:802"]);
});
