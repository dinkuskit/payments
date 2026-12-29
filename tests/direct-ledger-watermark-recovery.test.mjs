import assert from "node:assert/strict";
import test from "node:test";
import { createAnetClient, createAnetService } from "../src/direct/anet.ts";
import { BudgetError, CALL_LIMIT, createBudget } from "../src/direct/budget.ts";
import { createDirectCore } from "../src/direct/core.ts";
import { anetBinding, keyBinding, PROVIDER_KEYS_SETTING, serializeProviderKeys } from "../src/direct/keys.ts";
import { buildLedgerRecord } from "../src/direct/ledger.ts";
import { reconcile } from "../src/direct/reconcile.ts";
import { settlementRoutes } from "../src/direct/routes.ts";
import { acknowledge, createDirectService } from "../src/direct/service.ts";
import { createStripeClient } from "../src/direct/stripe.ts";
import { createBridgeMeter, meterService } from "./helpers/bridge-meter.mjs";
import { anetInput, fakeAnet, LOGIN, MERCHANT, SIGNATURE_KEY, TRANSACTION_KEY } from "./helpers/fake-anet.ts";
import { fakeCursors, fakeRows } from "./helpers/fake-rows.mjs";
import { ACCOUNT, fakeStripe, PASTED_SECRET, startInput, TEST_KEY } from "./helpers/fake-stripe.ts";
import { DAY, HOUR, MINUTE, reconcileStore, ring } from "./helpers/reconcile-store.mjs";

const NOW = 1_800_000_000_000;

function makeLedgerRow(overrides = {}) {
  return buildLedgerRecord({
    provider: "authorize_net",
    merchantAccountId: MERCHANT,
    mode: "test",
    storeId: "store_demo_001",
    orderId: "order:1001",
    lockVersion: 1,
    operationType: "capture",
    providerOpId: "60000000001",
    amountMinor: 2500,
    currency: "USD",
    observedAt: NOW,
    ...overrides,
  });
}

async function stripeDirect(overrides = {}) {
  const at = { now: NOW };
  const stripe = fakeStripe(() => at.now);
  const rows = {
    attempts: fakeRows(overrides.attempts),
    ledger: fakeRows(overrides.ledger),
    operations: fakeRows(overrides.operations),
    cursors: fakeCursors(),
  };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  let owners = 0;
  const service = meterService(
    ({ storage: ms, fetch: mf }) => createDirectService({
      storage: ms,
      ring,
      now: () => at.now,
      newId: () => `w-${++owners}`,
      stripe: createStripeClient(mf, TEST_KEY),
      keys: { provider: "stripe", key: TEST_KEY, mode: "test", accountId: ACCOUNT, ready: true, webhook: null, binding: "" },
    }),
    { storage, fetch: stripe.fetch },
  );
  return { at, stripe, rows, storage, service, saved: k => [...rows[k].saved.values()] };
}

async function anetDirect(overrides = {}) {
  const at = { now: NOW };
  const anet = fakeAnet(() => at.now);
  const rows = {
    attempts: fakeRows(overrides.attempts),
    ledger: fakeRows(overrides.ledger),
    operations: fakeRows(overrides.operations),
    cursors: fakeCursors(),
  };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const keys = { provider: "authorize_net", mode: "test", merchantId: MERCHANT, apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY, ready: true, webhook: null, binding: "" };
  let owners = 0;
  const make = () => meterService(
    ({ storage: ms, fetch: mf }) => createAnetService({
      storage: ms, ring, now: () => at.now, newId: () => `w-${++owners}`, anet: createAnetClient(mf, keys), keys,
    }),
    { storage, fetch: anet.fetch },
  );
  return { at, anet, rows, storage, service: make(), make, saved: k => [...rows[k].saved.values()] };
}

function meteredReconcile(f, { max = CALL_LIMIT, extraReads = 2 } = {}) {
  let lastCalls = 0;
  const meter = createBridgeMeter(max, extraReads);
  return {
    lastCalls: () => lastCalls,
    async tick() {
      const m = createBridgeMeter(max, extraReads);
      const { createBudget } = await import("../src/direct/budget.ts");
      const budget = createBudget(f.now);
      for (let i = 0; i < extraReads; i += 1) await budget.counted(async () => {})();
      try {
        const res = await reconcile({
          budget,
          storage: budget.storage(m.wrapStorage(f.storage)),
          fetch: budget.fetch(m.wrapFn(f.fake.fetch, "http.fetch")),
          ring,
          keys: f.settings.keys,
          siteUrl: "https://shop.example",
          now: f.now,
          newId: () => "rec-worker",
          saveWebhook: budget.counted(m.wrapFn(async webhook => { f.settings.keys = { ...f.settings.keys, webhook }; return true; }, "settings.compareAndSet")),
        });
        lastCalls = res.summary.calls;
        assert.ok(lastCalls <= max, `calls=${lastCalls} exceeded ${max}`);
        return res;
      } finally {
        m.assertWithinBudget();
      }
    },
    meter,
  };
}

// ===========================================================================
// D20: Key-first ledger resolution, 50-key chunking, Stripe continuations & order isolation
// ===========================================================================

test("D20: resolves existing ledger facts past 400 Stripe / 200 Authorize.net rows and records new facts in <= 30 calls", async () => {
  // Stripe: > 400 ledger rows already on order before verify sees existing + 1 new refund
  const s = await stripeDirect();
  await s.service.start(startInput());
  const pi = s.stripe.pay();
  for (let i = 0; i < 420; i += 1) {
    const id = `re_old_${String(i).padStart(4, "0")}`;
    const row = makeLedgerRow({
      provider: "stripe",
      merchantAccountId: ACCOUNT,
      operationType: "partial_refund",
      providerOpId: id,
      amountMinor: 1,
      observedAt: NOW - 100_000 + i,
    });
    await s.storage.ledger.compareAndSet(row.id, null, row);
  }
  s.stripe.refundInDashboard(pi, 500, "succeeded");
  const newRefId = s.stripe.refunds[0].id;
  let res = await s.service.verify("attempt-1001");
  for (let step = 0; step < 12 && res.more; step += 1) {
    s.at.now += MINUTE;
    res = await s.service.verify("attempt-1001");
  }
  assert.equal(res.outcome, "paid");
  assert.equal(res.more, false);
  assert.ok(res.events.some(e => e.evidence.providerOpId === newRefId));

  // Authorize.net: > 200 ledger rows already on order before a new refund settles
  const a = await anetDirect();
  await a.service.start(anetInput());
  const cap = a.anet.pay();
  await a.service.verify("attempt-1001");
  for (let i = 0; i < 220; i += 1) {
    const r = makeLedgerRow({
      operationType: "partial_refund",
      providerOpId: `6000009${String(i).padStart(4, "0")}`,
      amountMinor: 1,
      observedAt: NOW - 50_000 + i,
    });
    await a.storage.ledger.compareAndSet(r.id, null, r);
  }
  a.anet.settle();
  const ref = a.anet.add({
    type: "refundTransaction",
    status: "refundSettledSuccessfully",
    refTransId: cap.transId,
    amount: 500,
    invoice: cap.invoice,
  });
  a.anet.settle();
  let ar = await a.service.verify("attempt-1001");
  for (let step = 0; step < 10 && ar.more; step += 1) {
    a.at.now += MINUTE;
    ar = await a.service.verify("attempt-1001");
  }
  assert.equal(ar.outcome, "paid");
  assert.equal(ar.more, false);
  assert.ok(ar.events.some(e => e.evidence.providerOpId === ref.transId));
});

test("D20: chunks candidate ledger keys at boundary counts 49, 50, 51, 100, 101 via <= 50-ID getMany", async () => {
  for (const count of [49, 50, 51, 100, 101]) {
    const sizes = [];
    const baseLedger = fakeRows();
    const origGetMany = baseLedger.rows.getMany;
    const ledger = {
      ...baseLedger.rows,
      async getMany(ids) {
        sizes.push(ids.length);
        assert.ok(ids.length >= 1 && ids.length <= 50, `count=${count}: getMany batch ${ids.length} outside [1, 50]`);
        return origGetMany(ids);
      },
    };
    const core = createDirectCore(
      {
        storage: {
          attempts: fakeRows().rows,
          ledger,
          operations: fakeRows().rows,
          cursors: fakeCursors().rows,
        },
        ring,
        now: () => NOW,
      },
      { provider: "authorize_net", mode: "test", accountId: MERCHANT },
      () => null,
    );
    const specs = Array.from({ length: count }, (_, i) => ({ operationType: "capture", providerOpId: `tx-${i}` }));
    const res = await core.resolveKeys(
      { provider: "authorize_net", merchantAccountId: MERCHANT, mode: "test", storeId: "store-1", orderId: "order:1", lockVersion: 1, amountMinor: 2500, currency: "USD" },
      specs,
    );
    assert.equal(res.size, count);
    const expectedBatches = Math.ceil(count / 50);
    assert.equal(sizes.length, expectedBatches);
    assert.equal(sizes.reduce((a, b) => a + b, 0), count);
  }
});

test("D20: concurrent insert winner consumes 0 insert slots when matching and triggers ledger_conflict when mismatched", async () => {
  const f1 = await stripeDirect();
  await f1.service.start(startInput());
  const pi = f1.stripe.pay();
  // Two partial refunds + capture = 3 facts. Race capture insert so concurrent worker already committed identical capture.
  f1.stripe.refundInDashboard(pi, 500, "succeeded");
  f1.stripe.refundInDashboard(pi, 500, "succeeded");
  const realCas = f1.storage.ledger.compareAndSet;
  let injectedMatch = false;
  f1.rows.ledger.rows.compareAndSet = async (id, rev, data) => {
    if (!injectedMatch && id.includes(":capture:")) {
      injectedMatch = true;
      await realCas(id, null, data);
      return { applied: false };
    }
    return realCas(id, rev, data);
  };
  const r1 = await f1.service.verify("attempt-1001");
  assert.equal(r1.outcome, "paid");
  // Capture used 0 slots, so both new refunds (MAX_INSERTS = 2) inserted in the same pass!
  assert.equal(r1.events.length, 3);
  assert.equal(r1.more, false);

  // Conflicting concurrent winner -> ledger_conflict review
  const f2 = await stripeDirect();
  await f2.service.start(startInput());
  f2.stripe.pay();
  const realCas2 = f2.storage.ledger.compareAndSet;
  let injectedConflict = false;
  f2.rows.ledger.rows.compareAndSet = async (id, rev, data) => {
    if (!injectedConflict && id.includes(":capture:")) {
      injectedConflict = true;
      await realCas2(id, null, { ...data, orderId: "order:OTHER" });
      return { applied: false };
    }
    return realCas2(id, rev, data);
  };
  const r2 = await f2.service.verify("attempt-1001");
  assert.deepEqual([r2.outcome, r2.reason, r2.events.length], ["review", "ledger_conflict", 0]);
});

test("D20: Stripe resolves failed refunds even when amount_refunded === 0 across multi-page refunds, persists resume state, and escalates stalled continuations", async () => {
  const f = await stripeDirect();
  await f.service.start(startInput());
  const pi = f.stripe.pay();
  assert.equal((await f.service.verify("attempt-1001")).outcome, "paid");
  const recordedRefund = makeLedgerRow({
    provider: "stripe",
    merchantAccountId: ACCOUNT,
    operationType: "partial_refund",
    providerOpId: "re_fail_01",
    amountMinor: 500,
  });
  await f.storage.ledger.compareAndSet(recordedRefund.id, null, recordedRefund);
  // Multi-page refunds with 101 succeeded + 1 failed at end while charge.amount_refunded === 0
  for (let i = 0; i < 101; i += 1) {
    f.stripe.refunds.push({
      object: "refund", id: `re_ok_${i}`, payment_intent: pi, amount: 10, currency: "usd", status: "succeeded",
    });
  }
  f.stripe.refunds.push({
    object: "refund", id: "re_fail_01", payment_intent: pi, amount: 500, currency: "usd", status: "failed",
  });
  // Force charge.amount_refunded = 0 on session read
  const origFetch = f.stripe.fetch;
  let sessionReads = 0;
  f.stripe.fetch = async (url, init) => {
    const resp = await origFetch(url, init);
    if (url.includes("/v1/checkout/sessions/cs_")) {
      sessionReads += 1;
      const body = await resp.json();
      if (body.payment_intent?.latest_charge) body.payment_intent.latest_charge.amount_refunded = 0;
      return Response.json(body);
    }
    return resp;
  };
  let r = await f.service.verify("attempt-1001");
  assert.equal(r.more, true);
  const cont = f.saved("attempts")[0].continuation;
  assert.ok(cont?.stripe?.pi === pi && typeof cont.stripe.amt === "number" && cont.stripe.cur === "USD");
  const readsAfterFirst = sessionReads;
  for (let i = 0; i < 15 && r.more; i += 1) {
    f.at.now += MINUTE;
    r = await f.service.verify("attempt-1001");
  }
  assert.equal(sessionReads, readsAfterFirst, "persisted Stripe continuation must not repeat session fetch");
  assert.deepEqual([r.outcome, r.reason], ["review", "refund_failed"]);

  // Also verify true multi-page Stripe refunds (> 1 page) + stall escalation when disputes list fails repeatedly
  const s = await stripeDirect();
  await s.service.start(startInput());
  const pi2 = s.stripe.pay();
  s.stripe.dispute(pi2, "needs_response");
  s.stripe.before = req => req.path === "/v1/disputes" ? s.stripe.fail(500, { code: "api_error" }) : undefined;
  let sr = await s.service.verify("attempt-1001");
  for (let i = 0; i < 12 && sr.more; i += 1) {
    s.at.now += MINUTE;
    sr = await s.service.verify("attempt-1001");
  }
  assert.deepEqual([sr.outcome, sr.reason, sr.more], ["review", "lookup_incomplete", false]);

  // Multi-page Stripe refunds (> 1 page) resumes ra cursor without re-reading page 1
  const mp = await stripeDirect();
  await mp.service.start(startInput());
  const mpi = mp.stripe.pay();
  assert.equal((await mp.service.verify("attempt-1001")).outcome, "paid");
  const pagesSeen = [];
  mp.stripe.refundInDashboard(mpi, 300, "succeeded");
  mp.stripe.before = req => {
    if (req.path === "/v1/refunds") {
      const after = req.query.get("starting_after") ?? "page0";
      pagesSeen.push(after);
      if (after === "page0") {
        return Response.json({ object: "list", has_more: true, data: [{ object: "refund", id: "re_pg1", payment_intent: mpi, amount: 200, currency: "usd", status: "succeeded" }] });
      }
      return Response.json({ object: "list", has_more: false, data: [{ object: "refund", id: "re_pg2", payment_intent: mpi, amount: 300, currency: "usd", status: "succeeded" }] });
    }
    return undefined;
  };
  let mpr = await mp.service.verify("attempt-1001");
  for (let i = 0; i < 8 && mpr.more; i += 1) {
    mp.at.now += MINUTE;
    mpr = await mp.service.verify("attempt-1001");
  }
  assert.equal(mpr.outcome, "paid");
  assert.deepEqual(pagesSeen, ["page0", "re_pg1"]);
  assert.ok(mpr.events.some(e => e.evidence.providerOpId === "re_pg2"));
});

test("D20: isolates orderId during order-wide accounting and restarts scan cleanly when concurrent append bumps order epoch", async () => {
  const f = await anetDirect();
  await f.service.start(anetInput({ orderId: "order:A" }, { attemptId: "attempt-A" }));
  await f.service.start(anetInput({ orderId: "order:B" }, { attemptId: "attempt-B" }));
  // Seed 120 ledger captures on order:B (same store/merchant) + 1 capture on order:A
  for (let i = 0; i < 120; i += 1) {
    const row = makeLedgerRow({ orderId: "order:B", providerOpId: `6000010${String(i).padStart(4, "0")}`, amountMinor: 2500 });
    await f.storage.ledger.compareAndSet(row.id, null, row);
  }
  // Also seed > 100 rows on order:A so scanOrder uses cursor + epoch, and verify order:B never leaks into order:A!
  for (let i = 0; i < 105; i += 1) {
    const row = makeLedgerRow({
      orderId: "order:A",
      operationType: "partial_refund",
      providerOpId: `6000020${String(i).padStart(4, "0")}`,
      amountMinor: 1,
      observedAt: NOW - 20_000 + i,
    });
    await f.storage.ledger.compareAndSet(row.id, null, row);
  }
  // Pay attempt-A once (kept = 2500 - 105 = 2395 <= 2500, 1 capture -> NOT paid_twice, zero leakage from order:B)
  const capA = f.anet.pay();
  let rA = await f.service.verify("attempt-A");
  // Inject a second capture on order:A via ledger before scanOrder finishes multi-page pause to force epoch invalidation + restart!
  if (rA.more) {
    const core = createDirectCore(
      { storage: f.storage, ring, now: () => f.at.now },
      { provider: "authorize_net", mode: "test", accountId: MERCHANT },
      () => null,
    );
    const secondCap = makeLedgerRow({ orderId: "order:A", operationType: "capture", providerOpId: "60000999999", amountMinor: 2500 });
    await f.storage.ledger.compareAndSet(secondCap.id, null, secondCap);
    // Bump epoch via cursors just like core.record() does on insert
    const ek = `ord:authorize_net:${MERCHANT}:test:order:A`;
    const cur = await f.storage.cursors.getVersioned(ek);
    await f.storage.cursors.compareAndSet(ek, cur?.revision ?? null, { value: String((Number(cur?.value.value) || 0) + 1), updatedAt: new Date(f.at.now).toISOString() });
    for (let step = 0; step < 8 && rA.more; step += 1) {
      f.at.now += MINUTE;
      rA = await f.service.verify("attempt-A");
    }
    assert.deepEqual([rA.outcome, rA.reason, rA.more], ["paid", "paid_twice", false]);
  }
  assert.ok(capA.transId);
  // order:A events never include order:B rows
  assert.ok(rA.events.every(e => e.evidence.orderId === "order:A"));
});

// ===========================================================================
// D21: Validated exact void lookup, fenced reversals & paid_twice_wake
// ===========================================================================

test("D21: void capture identity mismatch across any of the 10 D11 fields fails closed to ledger_conflict review without writing a void row", async () => {
  const mismatchCases = [
    ["operationType", { operationType: "full_refund" }],
    ["providerOpId", { providerOpId: "60000999998" }],
    ["provider", { provider: "stripe" }],
    ["merchantAccountId", { merchantAccountId: "999999" }],
    ["mode", { mode: "live" }],
    ["storeId", { storeId: "other-store" }],
    ["orderId", { orderId: "order:OTHER" }],
    ["lockVersion", { lockVersion: 9 }],
    ["currency", { currency: "EUR" }],
    ["amountMinor", { amountMinor: 2499 }],
  ];
  for (const [label, patch] of mismatchCases) {
    const f = await anetDirect();
    await f.service.start(anetInput());
    const tx = f.anet.pay();
    await f.service.verify("attempt-1001");
    // Replace stored capture row under exact capture key with 1 mismatched identity field
    const capId = `authorize_net:${MERCHANT}:test:capture:${tx.transId}`;
    const validCap = await f.storage.ledger.get(capId);
    assert.ok(validCap, label);
    // Recreate rows with mutated field under identical ledger capture ID
    const clean = await anetDirect();
    await clean.storage.attempts.compareAndSet("attempt-1001", null, f.saved("attempts")[0]);
    await clean.storage.ledger.compareAndSet(capId, null, { ...validCap, ...patch });
    clean.anet.transactions.push({ ...tx });
    const rev = await clean.service.reverse({ commandId: `cmd-${label}`, attemptId: "attempt-1001", amountMinor: 2500 });
    assert.deepEqual([rev.outcome, rev.reason, rev.events.length], ["review", "ledger_conflict", 0], `field=${label}`);
    assert.equal(clean.saved("ledger").some(r => r.operationType === "void"), false, `void row must not exist on ${label}`);
  }
});

test("D21: absent void capture backs off to capture_missing review at 5 attempts, recovers if capture arrives, and skips check on uncapturedHold", async () => {
  const f = await anetDirect();
  await f.service.start(anetInput());
  const tx = f.anet.pay();
  // Seed attempt as already paid with paymentId WITHOUT inserting capture ledger row while tx is already voided (D11 absent capture)
  const capRes = await f.service.verify("attempt-1001");
  assert.equal(capRes.outcome, "paid");
  const f2 = await anetDirect();
  await f2.storage.attempts.compareAndSet("attempt-1001", null, f.saved("attempts")[0]);
  f2.anet.transactions.push({ ...tx, status: "voided" });
  let rev = await f2.service.reverse({ commandId: "void-absent", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.deepEqual([rev.outcome, rev.reason], ["pending", "capture_pending"]);
  // Across attempts 2..5 -> stays pending until attempt >= 5, then hits capture_missing review
  for (let i = 0; i < 4; i += 1) {
    f2.at.now += HOUR;
    rev = await f2.service.reverse({ commandId: "void-absent", attemptId: "attempt-1001", amountMinor: 2500 });
  }
  assert.deepEqual([rev.outcome, rev.reason], ["review", "capture_missing"]);

  // Recovery when capture arrives before attempt 5
  const f3 = await anetDirect();
  await f3.storage.attempts.compareAndSet("attempt-1001", null, f.saved("attempts")[0]);
  f3.anet.transactions.push({ ...tx, status: "voided" });
  const pending = await f3.service.reverse({ commandId: "void-recover", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.equal(pending.outcome, "pending");
  const capRow = await f.storage.ledger.get(`authorize_net:${MERCHANT}:test:capture:${tx.transId}`);
  await f3.storage.ledger.compareAndSet(capRow.id, null, capRow);
  f3.at.now += HOUR;
  const done = await f3.service.reverse({ commandId: "void-recover", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.deepEqual([done.outcome, done.events[0]?.evidence.operationType], ["done", "void"]);

  // Uncaptured FDS hold void succeeds cleanly with zero capture row
  const f4 = await anetDirect();
  await f4.service.start(anetInput());
  f4.anet.add({ invoice: f4.saved("attempts")[0].invoiceRef, status: "FDSPendingReview", code: 4 });
  await f4.service.verify("attempt-1001");
  const holdVoid = await f4.service.reverse({ commandId: "void-hold", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.deepEqual([holdVoid.outcome, holdVoid.events.length], ["done", 0]);
});

test("D21: fences completeReversal on operation lease and persists paid_twice_wake durably across attempt contention and crashes", async () => {
  // Lease contention on completeReversal: operations.updateIf returns applied:false -> busy without writing void/refund ledger event
  const f = await stripeDirect();
  await f.service.start(startInput());
  f.stripe.pay();
  await f.service.verify("attempt-1001");
  const origUpdateIf = f.rows.operations.rows.updateIf;
  let blockComplete = true;
  f.rows.operations.rows.updateIf = async (id, args) => {
    if (blockComplete && args.set?.externalSettled === true) return { applied: false };
    return origUpdateIf(id, args);
  };
  const rBusy = await f.service.reverse({ commandId: "ref-lease", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.deepEqual([rBusy.outcome, rBusy.reason], ["pending", "busy"]);
  assert.equal(f.saved("ledger").some(r => r.operationType === "full_refund"), false);
  blockComplete = false;

  // paid_twice_wake race: attempt is held/leased during wake delivery regardless of reason ("declined" here),
  // operation STILL finishes externalSettled + status=done + paidTwiceWake="pending", then clears to "done" on resumeReversal!
  const f2 = await stripeDirect();
  await f2.service.start(startInput());
  f2.stripe.pay();
  await f2.service.verify("attempt-1001");
  const att = f2.saved("attempts")[0];
  await f2.rows.attempts.rows.updateIf(att.id, { where: { id: att.id }, set: { reason: "declined", leaseUntil: f2.at.now + 30_000, leaseOwner: "other-worker" } });
  const rev1 = await f2.service.reverse({ commandId: "ref-wake", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.equal(rev1.outcome, "done");
  assert.equal(f2.saved("operations")[0].paidTwiceWake, "pending");
  assert.equal(f2.saved("operations")[0].externalSettled, true);
  assert.ok(f2.saved("operations")[0].dueAt !== null, "operation must stay due while paidTwiceWake is pending");

  // Once attempt lease clears, reconcile / resumeReversal delivers wake without touching external refund again
  f2.at.now += 40_000;
  const op = f2.saved("operations")[0];
  const core = createDirectCore(
    { storage: f2.storage, ring, now: () => f2.at.now },
    { provider: "stripe", mode: "test", accountId: ACCOUNT },
    () => null,
  );
  const claimedOp = await core.claim(f2.storage.operations, op.id);
  const rev2 = await core.advance(claimedOp, f2.saved("attempts")[0], async () => assert.fail("must not re-execute external reversal"));
  assert.equal(rev2.outcome, "done");
  assert.equal(f2.saved("operations")[0].paidTwiceWake, "done");
  assert.equal(f2.saved("operations")[0].dueAt, null);

  // Crash between external reversal settlement and ledger insertion converges cleanly to 1 refund + done wake
  const f3 = await stripeDirect();
  await f3.service.start(startInput());
  f3.stripe.pay();
  await f3.service.verify("attempt-1001");
  const realLedgerCas = f3.rows.ledger.rows.compareAndSet;
  let crashLedger = true;
  f3.rows.ledger.rows.compareAndSet = async (id, rev, data) => {
    if (crashLedger && id.includes("refund")) { crashLedger = false; throw new Error("crash_before_ledger"); }
    return realLedgerCas(id, rev, data);
  };
  await assert.rejects(() => f3.service.reverse({ commandId: "ref-crash", attemptId: "attempt-1001", amountMinor: 2500 }), /crash_before_ledger/);
  assert.equal(f3.saved("operations")[0].externalSettled, true);
  assert.equal(f3.saved("operations")[0].paidTwiceWake, "pending");
  f3.at.now += 40_000;
  const rAfterCrash = await f3.service.reverse({ commandId: "ref-crash", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.equal(rAfterCrash.outcome, "done");
  assert.equal(f3.saved("operations")[0].paidTwiceWake, "done");
  assert.equal(f3.stripe.refunds.length, 1, "external refund must never be called twice after crash");
});

// ===========================================================================
// D22 & D23: Authorize.net sweep quarantine, separate watermarks, spill, pagination & version fence
// ===========================================================================

test("D22: quarantines > 200 missing items (with & without ref) into cursors spill, protects open carts, escalates unref after 24h, and stays <= 30 calls", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredReconcile(f);

  // 210 missing referenced carts + 10 unreferenced missing items in same batch window
  for (let i = 1; i <= 210; i += 1) {
    await f.service().start(anetInput({ orderId: `order:${i}` }, { attemptId: `attempt-${i}` }));
    f.fake.pay();
  }
  for (let i = 1; i <= 10; i += 1) {
    f.fake.add({ invoice: "", transId: `600999000${String(i).padStart(2, "0")}`, status: "settledSuccessfully", code: 1 });
  }
  f.at.now += 31 * MINUTE;
  f.fake.settle();
  // Remove ALL detail lookups (E00040) so every tx turns missing!
  const hidden = new Set(f.fake.transactions.map(t => t.transId));
  const origTx = f.fake.transactions;
  f.fake.before = req => {
    if (req.name === "getTransactionDetailsRequest" && hidden.has(String(req.body.transId))) return f.fake.error("E00040");
    return undefined;
  };

  // Run enough ticks to trigger spill overflow & MAX_MISSING quarantines without exceeding 30 calls/tick
  for (let tick = 0; tick < 120; tick += 1) {
    f.at.now += 2 * MINUTE;
    await meter.tick();
  }
  const cursorRow = [...f.rows.cursors.saved.values()][0];
  const sweep = JSON.parse(cursorRow.value.value).sweep;
  assert.ok(sweep.waiting.length <= 200, `waiting queue must stay bounded (${sweep.waiting.length})`);
  assert.ok(sweep.spill.m[4] > 0 || sweep.spill.u.length > 0, "spill ring or unref windows populated");
  // None of the missing txns may be marked seen!
  assert.equal(sweep.seen.some(s => hidden.has(s.split(":")[0])), false);
  // None of the 210 protected open carts should be expired while protected by waiting or spill buckets
  assert.equal(f.saved("attempts").some(a => a.status === "expired"), false);

  // Restore details after > 24h for unref window test + verify referenced spill drains cleanly
  hidden.clear();
  for (let tick = 0; tick < 350; tick += 1) {
    f.at.now += 15 * MINUTE;
    const res = await meter.tick();
    if (res.proofs.length) await acknowledge(f.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, f.at.now);
    const cur = JSON.parse([...f.rows.cursors.saved.values()][0].value.value).sweep;
    if (!res.more && cur.waiting.length === 0 && cur.spill.m[4] === 0 && f.saved("attempts").filter(a => a.status === "paid").length === 210) break;
  }
  const paidCount = f.saved("attempts").filter(a => a.status === "paid").length;
  assert.equal(paidCount, 210);
  assert.ok(origTx.length > 0);
});

test("D22: > 50 concurrent batch gaps and cuts > 5 passes pin settledTo until gaps repair (including out-of-order repair)", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredReconcile(f);

  // Create 55 settled batches inside the 7-day sweep window so discovery advances across batches while gaps persist
  const t0 = f.at.now - 6 * DAY;
  for (let b = 1; b <= 55; b += 1) {
    f.fake.add({
      invoice: `other.${b}`,
      status: "settledSuccessfully",
      submittedAt: t0 + b * 2 * HOUR,
      settledAt: t0 + b * 2 * HOUR,
      batchId: `batch-${String(b).padStart(3, "0")}`,
    });
  }
  // Cut batch-001 and batches 002..055 on first visit so > 50 gaps accumulate across > 5 passes!
  const cutBatches = new Set(Array.from({ length: 55 }, (_, i) => `batch-${String(i + 1).padStart(3, "0")}`));
  f.fake.before = req => {
    if (req.name === "getTransactionListRequest" && cutBatches.has(String(req.body.batchId))) {
      return Response.json({ messages: { resultCode: "Ok", message: [] }, transactions: [], totalNumInResultSet: 5 });
    }
    return undefined;
  };

  let initialSettledTo = null;
  for (let i = 0; i < 120; i += 1) {
    f.at.now += 5 * MINUTE;
    await meter.tick();
    const sweep = JSON.parse([...f.rows.cursors.saved.values()][0].value.value).sweep;
    if (initialSettledTo === null) initialSettledTo = sweep.settledTo;
    if (sweep.spill.g[4] > 50 && sweep.discoverTo > sweep.settledTo) break;
  }
  const midSweep = JSON.parse([...f.rows.cursors.saved.values()][0].value.value).sweep;
  assert.ok(midSweep.spill.g[4] > 50, `expected > 50 gaps, got ${midSweep.spill.g[4]}`);
  assert.ok(midSweep.discoverTo > midSweep.settledTo, "discoverTo advanced past cut batches while settledTo remained pinned");
  assert.ok(midSweep.settledTo <= t0 + 2 * HOUR, "settledTo must NOT advance past earliest unresolved gap");

  // Out-of-order repair: repair batch-002..055 FIRST while keeping batch-001 cut -> settledTo must STAY pinned to batch-001!
  for (const id of [...cutBatches]) if (id !== "batch-001") cutBatches.delete(id);
  for (let i = 0; i < 40; i += 1) {
    f.at.now += HOUR;
    await meter.tick();
  }
  const pinnedSweep = JSON.parse([...f.rows.cursors.saved.values()][0].value.value).sweep;
  assert.equal(pinnedSweep.settledTo <= t0 + 2 * HOUR, true, "settledTo must remain pinned behind earliest gap batch-001");

  // Now repair batch-001 -> settledTo advances contiguously to discoverTo!
  cutBatches.clear();
  for (let i = 0; i < 40; i += 1) {
    f.at.now += HOUR;
    await meter.tick();
    const sw = JSON.parse([...f.rows.cursors.saved.values()][0].value.value).sweep;
    if (sw.spill.g[4] === 0 && sw.settledTo === sw.discoverTo) break;
  }
  const finalSweep = JSON.parse([...f.rows.cursors.saved.values()][0].value.value).sweep;
  assert.deepEqual([finalSweep.spill.g[4], finalSweep.settledTo >= finalSweep.discoverTo], [0, true]);
});

test("D22 & D23: paginates multi-page held & unsettled lists, defers close on unreadable bucket, escalates 24h unref open cart, and fails closed on cursor v > 2", async () => {
  // Multi-page pendingApproval (held > 1000 items) & unsettled finds attempt on page 2
  const f = await reconcileStore("authorize_net");
  const meter = meteredReconcile(f);
  await f.service().start(anetInput({ orderId: "order:page2" }, { attemptId: "attempt-page2" }));
  const row = f.saved("attempts")[0];
  f.fake.add({ invoice: row.invoiceRef, status: "FDSPendingReview", code: 4, submittedAt: f.at.now + 100 });
  for (let i = 0; i < 1005; i += 1) {
    f.fake.add({ invoice: `heldother.${i}`, status: "FDSPendingReview", code: 4, submittedAt: f.at.now + 200 + i });
  }
  for (let i = 0; i < 15; i += 1) {
    f.at.now += MINUTE;
    await meter.tick();
    if (f.saved("attempts")[0].status === "held") break;
  }
  assert.equal(f.saved("attempts")[0].status, "held");
  // Settle and verify payment from page 2 of unsettled list
  const heldTx = f.fake.transactions.find(t => t.invoice === row.invoiceRef);
  heldTx.status = "capturedPendingSettlement";
  heldTx.code = 1;
  for (let i = 0; i < 15; i += 1) {
    f.at.now += MINUTE;
    const res = await meter.tick();
    if (res.proofs.length) await acknowledge(f.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, f.at.now);
    if (f.saved("attempts")[0].status === "paid") break;
  }
  assert.equal(f.saved("attempts")[0].status, "paid");

  // Unreadable r: bucket in close() defers instead of expiring protected open cart; retired unref escalates open cart after 24h
  const fClose = await reconcileStore("authorize_net");
  await fClose.service().start(anetInput({ orderId: "order:close-protect" }, { attemptId: "attempt-close" }));
  const closeAtt = fClose.saved("attempts")[0];
  const cursorIdClose = `authorize_net:${MERCHANT}:test`;
  // Seed sweep cursor in stage="close" with retired unref window matching closeAtt + 24h elapsed
  const refTime = Date.parse(closeAtt.createdAt);
  await fClose.storage.cursors.compareAndSet(cursorIdClose, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: refTime - DAY, settledTo: refTime, discoverTo: refTime, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: 0, u: [[refTime - 600_000, refTime + 600_000, 2500, refTime, 1]] },
        pass: { at: fClose.at.now + 40 * MINUTE, stage: "close", page: 1, whole: true, queue: [], until: fClose.at.now, last: true, cut: false },
        scan: { at: fClose.at.now + 35 * MINUTE, from: null, queue: [], page: 1 }, health: { status: "active", at: fClose.at.now, next: fClose.at.now + DAY },
      },
    }),
    updatedAt: new Date(fClose.at.now).toISOString(),
  });
  fClose.at.now += 2 * DAY;
  await meteredReconcile(fClose).tick();
  assert.deepEqual([fClose.saved("attempts")[0].status, fClose.saved("attempts")[0].reason], ["review", "lookup_incomplete"]);

  // D23 version fence: cursor state.v > 2 OR state.sweep.v > 2 fails closed with cursor_version_unsupported
  const fFence = await reconcileStore("authorize_net");
  await fFence.service().start(anetInput({ orderId: "order:fence" }, { attemptId: "attempt-fence" }));
  const cursorId = `authorize_net:${MERCHANT}:test`;
  await fFence.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({ v: 99, turn: 0, events: null, sweep: { v: 99, since: 0, settledTo: 0, cuts: 0, seen: [], waiting: [], pass: null, scan: { at: fFence.at.now, from: null, queue: [], page: 1 }, health: null } }),
    updatedAt: new Date(fFence.at.now).toISOString(),
  });
  fFence.at.now += 40 * MINUTE;
  const fencedRes = await meteredReconcile(fFence).tick();
  assert.deepEqual([fencedRes.status, fencedRes.summary.problem], ["degraded", "cursor_version_unsupported"]);
  assert.equal(fFence.saved("attempts")[0].status, "open", "fenced tick must not expire or close attempts");
});

// ===========================================================================
// Verifier regression tests (Findings 1–6)
// ===========================================================================

test("regression: Stripe multi-page continuation preserves pendingFacts across phase=lookup without losing page-1 refunds", async () => {
  const f = await stripeDirect();
  await f.service.start(startInput());
  const pi = f.stripe.pay();
  assert.equal((await f.service.verify("attempt-1001")).outcome, "paid");
  f.stripe.refundInDashboard(pi, 600, "succeeded");
  let page2FailsOnce = true;
  f.stripe.before = req => {
    if (req.path !== "/v1/refunds") return undefined;
    const after = req.query.get("starting_after");
    if (!after) {
      return Response.json({
        object: "list",
        has_more: true,
        data: [
          { object: "refund", id: "re_p1_a", payment_intent: pi, amount: 100, currency: "usd", status: "succeeded" },
          { object: "refund", id: "re_p1_b", payment_intent: pi, amount: 100, currency: "usd", status: "succeeded" },
          { object: "refund", id: "re_p1_c", payment_intent: pi, amount: 100, currency: "usd", status: "succeeded" },
        ],
      });
    }
    if (page2FailsOnce) {
      page2FailsOnce = false;
      return f.stripe.fail(500, { code: "api_error" });
    }
    return Response.json({
      object: "list",
      has_more: false,
      data: [{ object: "refund", id: "re_p2_a", payment_intent: pi, amount: 100, currency: "usd", status: "succeeded" }],
    });
  };
  const r1 = await f.service.verify("attempt-1001");
  assert.equal(r1.more, true);
  const cont1 = f.saved("attempts")[0].continuation;
  assert.equal(cont1?.phase, "lookup");
  assert.equal(cont1?.stripe?.ra, "re_p1_c");
  assert.deepEqual(cont1?.pendingFacts?.map(x => x.providerOpId), ["re_p1_c"]);

  let r = r1;
  for (let i = 0; i < 8 && r.more; i += 1) {
    f.at.now += MINUTE;
    r = await f.service.verify("attempt-1001");
  }
  assert.deepEqual([r.outcome, r.more], ["paid", false]);
  const savedOps = new Set(f.saved("ledger").map(x => x.providerOpId));
  for (const opId of ["re_p1_a", "re_p1_b", "re_p1_c", "re_p2_a"]) {
    assert.ok(savedOps.has(opId), `expected ${opId} in ledger`);
  }
});

test("regression: multi-shard sp.gs preserves earliest settledTo, latest close() bound, and ring[5] wrap across shards", async () => {
  const f = await reconcileStore("authorize_net");
  const t1 = f.at.now - 5 * DAY;
  const t55 = f.at.now - HOUR;
  const cursorId = `authorize_net:${MERCHANT}:test`;
  await f.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: t1 - DAY, settledTo: t1, discoverTo: t55, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 1, 1, 1, 2, f.at.now], gs: [t1, t55, 0], bm: 0, u: [] },
        pass: null,
        scan: { at: f.at.now, from: null, queue: [], page: 1 },
        health: { status: "active", at: f.at.now, next: f.at.now + DAY },
      },
    }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  await f.storage.cursors.compareAndSet(`${cursorId}:gs:0`, null, {
    value: JSON.stringify({ i: [{ id: "batch-001", sa: t1, wf: t1, p: 1, tr: 1, at: f.at.now + MINUTE }] }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  await f.storage.cursors.compareAndSet(`${cursorId}:gs:1`, null, {
    value: JSON.stringify({ i: [{ id: "batch-055", sa: t55, wf: t55, p: 1, tr: 10, at: f.at.now }] }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  f.fake.before = req => req.name === "getTransactionListRequest"
    ? Response.json({ messages: { resultCode: "Ok", message: [] }, transactions: [], totalNumInResultSet: 5 }) : undefined;

  // Tick visits Shard 1 (batch-055, due now, next backoff = 1h) and wraps ring[3] -> 0:
  await meteredReconcile(f).tick();
  const sw1 = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.equal(sw1.settledTo, t1, "visiting Shard 1 must not advance settledTo past unresolved Shard 0 batch-001");
  assert.equal(sw1.spill.gs[0], t1);
  assert.equal(sw1.spill.gs[1], t55);
  assert.ok(sw1.spill.g[5] <= f.at.now + MINUTE + 5_000, "wrapping from Shard 1 to Shard 0 must not starve Shard 0 for 1h");

  // Next tick visits Shard 0 (batch-001): gs[1] must stay >= t55 so Shard 1 close() protection is not dropped
  f.at.now += 2 * MINUTE;
  await meteredReconcile(f).tick();
  const sw2 = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.equal(sw2.spill.gs[1], t55, "visiting Shard 0 must not shrink gs[1] below Shard 1");
});

test("regression: deliverWake never marks a leased due attempt done and preserves budget for settleReversal", async () => {
  const f = await stripeDirect();
  await f.service.start(startInput());
  f.stripe.pay();
  await f.service.verify("attempt-1001");
  const att = f.saved("attempts")[0];
  // Active lease WITH dueAt <= now (normal claimed due row)
  await f.rows.attempts.rows.updateIf(att.id, {
    where: { id: att.id },
    set: { dueAt: new Date(f.at.now - 1000).toISOString(), leaseUntil: f.at.now + 30_000, leaseOwner: "worker-b" },
  });
  const rev = await f.service.reverse({ commandId: "wake-leased-due", attemptId: "attempt-1001", amountMinor: 2500 });
  assert.equal(rev.outcome, "done");
  assert.equal(f.saved("operations")[0].paidTwiceWake, "pending", "leased due attempt must keep paidTwiceWake pending");
  assert.ok(f.saved("operations")[0].dueAt !== null);

  // Tight budget (exactly 2 calls left before deliverWake -> updateIf fails, must NOT spend last call on attempts.get so rescheduleDue fits)
  const budget = createBudget(() => f.at.now);
  budget.reserve(0);
  while (budget.left() > 2) await budget.counted(async () => {})();
  const core = createDirectCore(
    { storage: budget.storage(f.storage), budget, ring, now: () => f.at.now },
    { provider: "stripe", mode: "test", accountId: ACCOUNT },
    () => null,
  );
  const op = f.saved("operations")[0];
  await f.rows.operations.rows.updateIf(op.id, { where: { id: op.id }, set: { leaseOwner: "rec", leaseUntil: f.at.now + 30_000, attempts: op.attempts + 1 } });
  const heldOp = await f.storage.operations.get(op.id);
  const res = await core.advance(heldOp, await f.storage.attempts.get("attempt-1001"), async () => assert.fail("already done"));
  assert.equal(res.outcome, "pending"); // budget.left === 0 after updateIf + rescheduleDue -> finalizeReversal(null) cannot read ledger, or done if 0 calls needed
  assert.ok(budget.used() <= CALL_LIMIT);
  assert.equal((await f.storage.operations.get(op.id)).paidTwiceWake, "pending");
});

test("regression: scanOrder preserves reserve on orderEpoch(2), never marks complete without verifying epoch, and tallies page-1 localRows on resume", async () => {
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const identity = {
    id: "attempt-scan", provider: "stripe", merchantAccountId: ACCOUNT, mode: "test",
    storeId: "store_demo_001", orderId: "order:scan", lockVersion: 1, amountMinor: 2500, currency: "USD",
    invoiceRef: "attempt-scan", fingerprint: "fp", request: "{}", requestExpiresAt: Math.floor(NOW / 1000) + 1800,
    sentAt: null, sessionId: "cs_1", sessionUrl: null, sessionCreatedAt: null, sessionExpiresAt: null,
    paymentId: "pi_cap_1", status: "paid", reason: null, dueAt: null, leaseUntil: 0, leaseOwner: null, attempts: 1,
    createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(),
  };
  const cap = buildLedgerRecord({
    provider: "stripe", merchantAccountId: ACCOUNT, mode: "test", storeId: "store_demo_001",
    orderId: "order:scan", lockVersion: 1, operationType: "capture", providerOpId: "pi_cap_1",
    amountMinor: 2500, currency: "USD", observedAt: NOW - 200_000,
  });
  await storage.ledger.compareAndSet(cap.id, null, cap);
  for (let i = 0; i < 105; i += 1) {
    const r = buildLedgerRecord({
      provider: "stripe", merchantAccountId: ACCOUNT, mode: "test", storeId: "store_demo_001",
      orderId: "order:scan", lockVersion: 1, operationType: "partial_refund", providerOpId: `re_s_${String(i).padStart(3, "0")}`,
      amountMinor: 1, currency: "USD", observedAt: NOW - 100_000 + i,
    });
    await storage.ledger.compareAndSet(r.id, null, r);
  }

  // Case A: Tight budget (left === 2, reserve === 1): query runs, orderEpoch(row, 2) must NOT consume reserve!
  const bA = createBudget(() => NOW);
  while (bA.left() > 3) await bA.counted(async () => {})();
  const cA = createDirectCore({ storage: bA.storage(storage), budget: bA, ring, now: () => NOW }, { provider: "stripe", mode: "test", accountId: ACCOUNT }, () => null);
  const resA = await cA.record(identity, [], new Map(), true, { reserve: 1 });
  assert.equal(resA.orderTotals.complete, false);
  assert.ok(bA.left() >= 1, `reserve violated: left=${bA.left()}`);

  // Case B: Resumed scan on final page with no room left for end-of-scan epoch verification must NOT set complete=true
  const ek = `ord:stripe:${ACCOUNT}:test:order:scan`;
  await storage.cursors.compareAndSet(ek, null, { value: "1", updatedAt: new Date(NOW).toISOString() });
  const p1 = await storage.ledger.query({ where: { orderId: "order:scan" }, limit: 100 });
  const bB = createBudget(() => NOW);
  while (bB.left() > 3) await bB.counted(async () => {})(); // 1 for start sync + 1 for query + 1 reserve = 0 left for end epoch check!
  const cB = createDirectCore({ storage: bB.storage(storage), budget: bB, ring, now: () => NOW }, { provider: "stripe", mode: "test", accountId: ACCOUNT }, () => null);
  // Bump epoch to 2 between start check and end check by intercepting ledger.query
  const origQuery = rows.ledger.rows.query;
  rows.ledger.rows.query = async opts => {
    const out = await origQuery(opts);
    const cur = await storage.cursors.getVersioned(ek);
    await storage.cursors.compareAndSet(ek, cur.revision, { value: "2", updatedAt: new Date(NOW).toISOString() });
    return out;
  };
  const resB = await cB.record(identity, [], new Map(), true, { reserve: 1, orderScan: { c: p1.cursor, n: 1, k: 2400, d: false, e: "1" } });
  rows.ledger.rows.query = origQuery;
  assert.equal(resB.orderTotals.complete, false, "must not mark complete without verifying epoch");
  assert.ok(bB.left() >= 1);

  // Case C: Multi-page scan paused on page 1 with localRows=[cap], resumed with localRows=[] preserves page-1 capture totals
  const bC1 = createBudget(() => NOW);
  // Spend enough calls that record() runs getMany(cap)=1 + query(p1)=1 + orderEpoch(2)=2 + query(p1)=1 and stops before page 2
  while (bC1.left() > 6) await bC1.counted(async () => {})();
  const cC1 = createDirectCore({ storage: bC1.storage(storage), budget: bC1, ring, now: () => NOW }, { provider: "stripe", mode: "test", accountId: ACCOUNT }, () => null);
  const rC1 = await cC1.record(identity, [{ operationType: "capture", providerOpId: "pi_cap_1", amountMinor: 2500, currency: "USD" }], new Map(), true, { reserve: 1 });
  assert.equal(rC1.orderTotals.complete, false);
  const cC2 = createDirectCore({ storage, ring, now: () => NOW }, { provider: "stripe", mode: "test", accountId: ACCOUNT }, () => null);
  const rC2 = await cC2.record(identity, [], new Map(), true, { reserve: 1, orderScan: rC1.orderTotals.scan });
  assert.equal(rC2.orderTotals.complete, true);
  assert.equal(rC2.orderTotals.captures, 1, "page-1 capture from localRows must be counted in resumed scan");
  assert.equal(rC2.orderTotals.kept, 2500 - 105);

  // Case D: 100 partial refunds on page 1 + 1 single capture (2500) on page 2 resuming from end-of-scan budget pause
  // must NOT double-tally page 2 into captures=2, kept=4900 (false paid_twice)
  const rowsD = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storageD = Object.fromEntries(Object.entries(rowsD).map(([k, v]) => [k, v.rows]));
  const idD = { ...identity, id: "attempt-scan-d", orderId: "order:scan-d", invoiceRef: "attempt-scan-d" };
  for (let i = 0; i < 100; i += 1) {
    const r = buildLedgerRecord({
      provider: "stripe", merchantAccountId: ACCOUNT, mode: "test", storeId: "store_demo_001",
      orderId: "order:scan-d", lockVersion: 1, operationType: "partial_refund", providerOpId: `re_d_${String(i).padStart(3, "0")}`,
      amountMinor: 1, currency: "USD", observedAt: NOW - 100_000 + i,
    });
    await storageD.ledger.compareAndSet(r.id, null, r);
  }
  const capD = buildLedgerRecord({
    provider: "stripe", merchantAccountId: ACCOUNT, mode: "test", storeId: "store_demo_001",
    orderId: "order:scan-d", lockVersion: 1, operationType: "capture", providerOpId: "pi_cap_d",
    amountMinor: 2500, currency: "USD", observedAt: NOW,
  });
  await storageD.ledger.compareAndSet(capD.id, null, capD);
  const ekD = `ord:stripe:${ACCOUNT}:test:order:scan-d`;
  await storageD.cursors.compareAndSet(ekD, null, { value: "1", updatedAt: new Date(NOW).toISOString() });
  const p1D = await storageD.ledger.query({ where: { orderId: "order:scan-d" }, limit: 100 });
  const pausedScan = { c: p1D.cursor, n: 0, k: -100, d: false, e: "1" };
  // Tick 2 has only 3 calls left (reserve=1): 1 for start epoch sync leaves 2 (1 above reserve) -> cannot query + verify end epoch!
  const bD2 = createBudget(() => NOW);
  while (bD2.left() > 3) await bD2.counted(async () => {})();
  const cD2 = createDirectCore({ storage: bD2.storage(storageD), budget: bD2, ring, now: () => NOW }, { provider: "stripe", mode: "test", accountId: ACCOUNT }, () => null);
  const rD2 = await cD2.record(idD, [], new Map(), true, { reserve: 1, orderScan: pausedScan });
  assert.equal(rD2.orderTotals.complete, false);
  assert.deepEqual([rD2.orderTotals.captures, rD2.orderTotals.kept], [0, -100], "paused tick must not tally page 2 without advancing cursor");
  assert.ok(bD2.left() >= 1);
  // Tick 3 resumes with full budget -> exact captures=1, kept=2400 (no double-tally / no false paid_twice)
  const cD3 = createDirectCore({ storage: storageD, ring, now: () => NOW }, { provider: "stripe", mode: "test", accountId: ACCOUNT }, () => null);
  const rD3 = await cD3.record(idD, [], new Map(), true, { reserve: 1, orderScan: rD2.orderTotals.scan });
  assert.equal(rD3.orderTotals.complete, true);
  assert.deepEqual([rD3.orderTotals.captures, rD3.orderTotals.kept], [1, 2400]);
});

test("regression: webhook verifies signature before reading host_proof_key setting", async () => {
  const stripeKey = {
    provider: "stripe", key: TEST_KEY, mode: "test", accountId: ACCOUNT,
    binding: await keyBinding(TEST_KEY, ACCOUNT), ready: true,
    webhook: { secret: PASTED_SECRET, endpointId: "we_1", url: "https://shop.example/webhooks/payments/stripe" },
  };
  const anetFacts = { provider: "authorize_net", mode: "test", merchantId: MERCHANT, apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY };
  const anetKey = { ...anetFacts, binding: await anetBinding(anetFacts), ready: true, webhook: null };

  for (const [label, activeKey, headers] of [
    ["stripe", stripeKey, { "stripe-signature": "t=1800000000,v1=0000000000000000000000000000000000000000000000000000000000000000" }],
    ["authorize_net", anetKey, { "x-anet-signature": "sha512=0000" }],
  ]) {
    const settingsGets = [];
    const ctx = {
      settings: {
        async getVersioned(k) {
          if (k === PROVIDER_KEYS_SETTING) return { value: serializeProviderKeys(activeKey, []), revision: "1" };
          return null;
        },
        async get(k) { settingsGets.push(k); return null; }, // missing host_proof_key would throw HOST_KEY_MISSING if read!
        async compareAndSet() { return { applied: true }; },
      },
      storage: { attempts: fakeRows().rows, ledger: fakeRows().rows, operations: fakeRows().rows, cursors: fakeCursors().rows },
      http: { async fetch() { throw new Error("unexpected fetch"); } },
      site: { url: "https://shop.example" },
    };
    await assert.rejects(
      () => settlementRoutes["settlement/webhook"].handler(
        { user: null, input: new TextEncoder().encode("{}"), request: { headers } },
        ctx,
      ),
      /^Error: BAD_SIGNATURE:/,
      `${label}: forged webhook must fail with BAD_SIGNATURE, not HOST_KEY_MISSING`,
    );
    assert.deepEqual(settingsGets, [], `${label}: must not read host_proof_key before verifying signature`);
  }
});

test("regression: BudgetError propagates through provider clients, spillItems does not leak refcounts on append failure, and scanStep keeps batch on recordGap failure", async () => {
  // 1. BudgetError propagation through createAnetClient & createStripeClient
  const throwBudget = async () => { throw new BudgetError(); };
  const anetClient = createAnetClient(throwBudget, { mode: "test", apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY });
  await assert.rejects(() => anetClient.transaction("60000000001"), BudgetError);
  const stripeClient = createStripeClient(throwBudget, TEST_KEY);
  await assert.rejects(() => stripeClient.session("cs_test_1"), BudgetError);

  // 2. spillItems appendRing CAS failure leaves 0 leaked :r: bucket refcounts
  const f = await reconcileStore("authorize_net");
  const cursorId = `authorize_net:${MERCHANT}:test`;
  const waiting = Array.from({ length: 170 }, (_, i) => ({
    id: `6000001${String(i).padStart(4, "0")}`, status: "settledSuccessfully", ref: `abcd1234.ref${String(i).padStart(8, "0")}`,
    tries: 1, at: f.at.now + HOUR, m: 1, ta: f.at.now, a: 2500,
  }));
  await f.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: f.at.now - DAY, settledTo: f.at.now - HOUR, discoverTo: f.at.now - HOUR, cuts: 0, seen: [], returnedRescanned: true,
        waiting, spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: 0, u: [] },
        pass: null, scan: { at: f.at.now, from: null, queue: [], page: 1 }, health: { status: "active", at: f.at.now, next: f.at.now + DAY },
      },
    }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  const origCas = f.rows.cursors.rows.compareAndSet;
  f.rows.cursors.rows.compareAndSet = async (id, rev, data) => id.includes(":ms:") ? { applied: false } : origCas(id, rev, data);
  await meteredReconcile(f).tick();
  f.rows.cursors.rows.compareAndSet = origCas;
  const rKeys = [...f.rows.cursors.saved.keys()].filter(k => k.includes(":r:"));
  assert.deepEqual(rKeys, [], "failed :ms: append must not mutate or leak :r: refcount buckets");

  // 3. scanStep recordGap CAS failure keeps stuck batch in scan.queue instead of dropping it
  const f2 = await reconcileStore("authorize_net");
  await f2.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: f2.at.now - DAY, settledTo: f2.at.now - HOUR, discoverTo: f2.at.now - HOUR, cuts: 0, seen: [], returnedRescanned: true,
        waiting: [], spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: 0, u: [] },
        pass: { at: f2.at.now, stage: "held", page: 1, whole: true, queue: null, until: 0, last: false, cut: false },
        scan: { at: f2.at.now, from: f2.at.now - DAY, queue: ["stuck-batch-99"], page: 1, tries: 29 },
        health: { status: "active", at: f2.at.now, next: f2.at.now + DAY },
      },
    }),
    updatedAt: new Date(f2.at.now).toISOString(),
  });
  f2.fake.before = req => req.name === "getTransactionListRequest"
    ? Response.json({ messages: { resultCode: "Ok", message: [] }, transactions: [], totalNumInResultSet: 5 }) : undefined;
  const origCas2 = f2.rows.cursors.rows.compareAndSet;
  f2.rows.cursors.rows.compareAndSet = async (id, rev, data) => id.includes(":gs:") ? { applied: false } : origCas2(id, rev, data);
  await meteredReconcile(f2).tick();
  f2.rows.cursors.rows.compareAndSet = origCas2;
  const swScan = JSON.parse((await f2.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.deepEqual(swScan.scan.queue, ["stuck-batch-99"], "failed recordGap must not drop batch from scan.queue");
});

test("regression: stepRing replays empty shard after crash before parent cursor save and advances settledTo", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredReconcile(f);
  const cursorId = `authorize_net:${MERCHANT}:test`;
  const t1 = f.at.now - 2 * DAY;
  const t2 = f.at.now - HOUR;

  // Seed an open expired attempt whose dueAt is in the future (so only sweep close() closes it) and createdAt <= t1
  await f.service().start(anetInput({ orderId: "order:gap-replay" }, { attemptId: "attempt-gap-replay" }));
  const att = f.saved("attempts")[0];
  await f.rows.attempts.rows.updateIf(att.id, {
    where: { id: att.id },
    set: {
      createdAt: new Date(t1 - HOUR).toISOString(),
      requestExpiresAt: Math.floor((t1 - 30 * MINUTE) / 1000),
      sessionExpiresAt: Math.floor((t1 - 30 * MINUTE) / 1000),
      dueAt: new Date(f.at.now + HOUR).toISOString(),
    },
  });

  // Single-shard gap: shard 0 has batch-001, settledTo pinned at t1 < discoverTo (t2)
  await f.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: t1 - DAY, settledTo: t1, discoverTo: t2, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 1, 0, 1, f.at.now], gs: [t1, t1, 0], bm: 0, u: [] },
        pass: null,
        scan: { at: f.at.now, from: null, queue: [], page: 1 },
        health: { status: "active", at: f.at.now, next: f.at.now + DAY },
      },
    }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  await f.storage.cursors.compareAndSet(`${cursorId}:gs:0`, null, {
    value: JSON.stringify({ i: [{ id: "batch-001", sa: t1, wf: t1, p: 1, tr: 1, at: f.at.now }] }),
    updatedAt: new Date(f.at.now).toISOString(),
  });

  // Tick 1: allow shard :gs:0 write to empty it, then fail parent cursor save to simulate interruption
  const origCas = f.rows.cursors.rows.compareAndSet;
  let blockParentOnce = true;
  f.rows.cursors.rows.compareAndSet = async (id, rev, data) => {
    if (blockParentOnce && id === cursorId) {
      blockParentOnce = false;
      return { applied: false };
    }
    return origCas(id, rev, data);
  };
  await meter.tick();
  f.rows.cursors.rows.compareAndSet = origCas;

  const shardAfterCrash = JSON.parse((await f.storage.cursors.getVersioned(`${cursorId}:gs:0`)).value.value);
  const parentAfterCrash = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.deepEqual(shardAfterCrash.i, [], "shard 0 was emptied before crash");
  assert.equal(parentAfterCrash.spill.g[4], 1, "parent cursor still thinks 1 gap remains");
  assert.equal(parentAfterCrash.settledTo, t1, "settledTo still pinned after crash");

  // Tick 2: replays empty shard 0, clears sp.g[4] -> 0 and sp.gs -> [0,0,0], advances settledTo >= discoverTo
  f.at.now += MINUTE;
  await meter.tick();
  const parentAfterReplay = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.equal(parentAfterReplay.spill.g[4], 0, "replayed empty shard must clear ring[4]");
  assert.deepEqual(parentAfterReplay.spill.gs, [0, 0, 0], "replayed empty shard must clear sp.gs");
  assert.ok(parentAfterReplay.settledTo >= parentAfterReplay.discoverTo && parentAfterReplay.settledTo >= t2, "settledTo must advance after replay");

  // Multi-shard empty replay: both shards 0 and 1 already empty while ring[4] = 2 -> advances ring[0], clears gap, and unblocks close()
  const cur2 = await f.storage.cursors.getVersioned(cursorId);
  await f.storage.cursors.compareAndSet(cursorId, cur2.revision, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: t1 - DAY, settledTo: t1, discoverTo: t2, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 1, 1, 0, 2, f.at.now], gs: [t1, t2, 0], bm: 0, u: [] },
        pass: null,
        scan: { at: f.at.now, from: null, queue: [], page: 1 },
        health: { status: "active", at: f.at.now, next: f.at.now + DAY },
      },
    }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  await f.storage.cursors.compareAndSet(`${cursorId}:gs:1`, null, {
    value: JSON.stringify({ i: [] }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  for (let i = 0; i < 6; i += 1) {
    f.at.now += MINUTE;
    await meter.tick();
    const sw = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
    if (sw.spill.g[4] === 0 && f.saved("attempts")[0].status === "expired") break;
  }
  const finalSw = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.equal(finalSw.spill.g[4], 0);
  assert.deepEqual(finalSw.spill.gs, [0, 0, 0]);
  assert.ok(finalSw.settledTo >= finalSw.discoverTo);
  assert.equal(f.saved("attempts")[0].status, "expired", "close() must not remain blocked once empty shards replay");
});

test("regression: retrySpill never retires unreferenced refund > 24h on later or transient error and succeeds once lease clears", async () => {
  const f = await reconcileStore("authorize_net");
  const meter = meteredReconcile(f);
  const cursorId = `authorize_net:${MERCHANT}:test`;

  await f.service().start(anetInput({ orderId: "order:unref-later" }, { attemptId: "attempt-unref-later" }));
  const cap = f.fake.pay();
  assert.equal((await f.service().verify("attempt-unref-later")).outcome, "paid");
  f.fake.settle();

  // Add an unreferenced settled refund aged > 24h (30h old)
  const refTime = f.at.now - 30 * HOUR;
  const ref = f.fake.add({
    type: "refundTransaction",
    status: "refundSettledSuccessfully",
    refTransId: cap.transId,
    amount: 500,
    invoice: "",
    submittedAt: refTime,
    settledAt: refTime,
    batchId: "batch-ref-old",
  });
  const refKey = `${ref.transId}:refundSettledSuccessfully`;
  const bucket = [...refKey].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) & 31;

  // Lease the parent attempt for 3 hours so follow(ref.transId) returns "later"
  const leaseEnd = f.at.now + 3 * HOUR;
  await f.rows.attempts.rows.updateIf("attempt-unref-later", {
    where: { id: "attempt-unref-later" },
    set: { leaseUntil: leaseEnd, leaseOwner: "other-worker" },
  });

  // Seed spill shard with aged (>24h, tries>=60) unreferenced refund + active q: marker (= 1)
  await f.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: refTime - DAY, settledTo: f.at.now, discoverTo: f.at.now, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 1, 0, 1, f.at.now], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: 1 << bucket, u: [] },
        pass: null,
        scan: { at: f.at.now, from: null, queue: [], page: 1 },
        health: { status: "active", at: f.at.now, next: f.at.now + DAY },
      },
    }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  await f.storage.cursors.compareAndSet(`${cursorId}:ms:0`, null, {
    value: JSON.stringify({ i: [{ id: ref.transId, status: "refundSettledSuccessfully", ref: "", tries: 60, at: f.at.now, ta: refTime, a: 500 }] }),
    updatedAt: new Date(f.at.now).toISOString(),
  });
  await f.storage.cursors.compareAndSet(`${cursorId}:r:${bucket}`, null, {
    value: JSON.stringify({ m: { [`q:${refKey}`]: 1 } }),
    updatedAt: new Date(f.at.now).toISOString(),
  });

  // 1. Transient provider error must NOT retire the spill entry
  f.fake.before = req => req.name === "getTransactionDetailsRequest" && String(req.body.transId) === ref.transId
    ? f.fake.error("E00001") : undefined;
  await meter.tick();
  f.fake.before = undefined;
  const swAfterErr = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  const bAfterErr = JSON.parse((await f.storage.cursors.getVersioned(`${cursorId}:r:${bucket}`)).value.value).m;
  const msAfterErr = JSON.parse((await f.storage.cursors.getVersioned(`${cursorId}:ms:0`)).value.value).i;
  assert.equal(swAfterErr.spill.m[4], 1, "transient error must keep spill entry");
  assert.equal(msAfterErr.length, 1);
  assert.equal(bAfterErr[`q:${refKey}`], 1, "transient error must not retire q: to 2");
  assert.equal(swAfterErr.spill.u.some(w => w[4] === 1), false, "transient error must not escalate unref review");

  // 2. Active attempt lease causes follow() -> "later": must NOT retire even though aged > 24h and tries >= 60
  f.at.now = swAfterErr.spill.m[5] + MINUTE;
  assert.ok(f.at.now < leaseEnd, "attempt lease still active during retry");
  await meter.tick();
  const swAfterLater = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  const bAfterLater = JSON.parse((await f.storage.cursors.getVersioned(`${cursorId}:r:${bucket}`)).value.value).m;
  const msAfterLater = JSON.parse((await f.storage.cursors.getVersioned(`${cursorId}:ms:0`)).value.value).i;
  assert.equal(swAfterLater.spill.m[4], 1, "'later' must keep unref refund in spill ring");
  assert.equal(msAfterLater.length, 1);
  assert.equal(bAfterLater[`q:${refKey}`], 1, "'later' must never set q:<id>:<status> = 2");
  assert.equal(swAfterLater.spill.u.some(w => w[4] === 1), false, "'later' must not escalate unref review");

  // 3. Once lease clears, spill retry succeeds, removes q: marker, empties spill, and records the refund ledger row
  f.at.now = Math.max(leaseEnd, swAfterLater.spill.m[5]) + MINUTE;
  for (let i = 0; i < 6; i += 1) {
    await meter.tick();
    const sw = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
    if (sw.spill.m[4] === 0 && f.saved("ledger").some(r => r.providerOpId === ref.transId)) break;
    f.at.now += MINUTE;
  }
  const swDone = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  const bDone = JSON.parse((await f.storage.cursors.getVersioned(`${cursorId}:r:${bucket}`)).value.value).m;
  assert.equal(swDone.spill.m[4], 0, "spill ring drains after lease clears");
  assert.equal(bDone[`q:${refKey}`], undefined, "q: marker removed on completion");
  assert.ok(f.saved("ledger").some(r => r.providerOpId === ref.transId && r.operationType === "partial_refund" && r.amountMinor === 500));
});

test("compatibility: pre-upgrade v1 cursor, attempt, ledger, and operation rows load, migrate, and converge cleanly without data loss", async () => {
  // --- Authorize.net pre-upgrade v1 state ---
  const fa = await reconcileStore("authorize_net");
  const meterA = meteredReconcile(fa);
  const anetCursorId = `authorize_net:${MERCHANT}:test`;
  const tPast = fa.at.now - 2 * HOUR;
  const isoPast = new Date(tPast).toISOString();

  // 1. Legacy v1 open Accept Hosted attempt (no flow, continuation, cancelRequested, inFlightSubmission, scannedTo)
  const openRef = "abcd1234.legOpen0001";
  const legacyOpenAttempt = {
    id: "attempt-legacy-open", provider: "authorize_net", merchantAccountId: MERCHANT, mode: "test",
    storeId: "store_demo_001", orderId: "order:legacy-open", lockVersion: 1, amountMinor: 2500, currency: "USD",
    invoiceRef: openRef, fingerprint: "fp-legacy-open", request: JSON.stringify({ attemptId: "attempt-legacy-open" }),
    requestExpiresAt: Math.floor((fa.at.now + HOUR) / 1000), sentAt: isoPast,
    sessionId: "tok_legacy_hosted", sessionUrl: "https://test.authorize.net/payment/payment",
    sessionCreatedAt: Math.floor(tPast / 1000), sessionExpiresAt: Math.floor((fa.at.now + HOUR) / 1000),
    paymentId: null, status: "open", reason: null,
    dueAt: new Date(fa.at.now + 6 * HOUR).toISOString(), leaseUntil: 0, leaseOwner: null, attempts: 1,
    createdAt: isoPast, updatedAt: isoPast,
  };
  await fa.storage.attempts.compareAndSet(legacyOpenAttempt.id, null, legacyOpenAttempt);
  const openTx = fa.fake.add({
    invoice: openRef, status: "settledSuccessfully", code: 1, amount: 2500,
    submittedAt: tPast + MINUTE, settledAt: tPast + 10 * MINUTE, batchId: "batch-legacy-1",
  });

  // 2. Legacy v1 paid attempt + legacy v1 unacked capture ledger row + legacy v1 reversal operation (no uncapturedHold/externalSettled/paidTwiceWake)
  const paidRef = "abcd1234.legPaid0002";
  const paidTx = fa.fake.add({
    invoice: paidRef, status: "capturedPendingSettlement", code: 1, amount: 3000,
    submittedAt: tPast + 2 * MINUTE,
  });
  const legacyPaidAttempt = {
    id: "attempt-legacy-paid", provider: "authorize_net", merchantAccountId: MERCHANT, mode: "test",
    storeId: "store_demo_001", orderId: "order:legacy-paid", lockVersion: 1, amountMinor: 3000, currency: "USD",
    invoiceRef: paidRef, fingerprint: "fp-legacy-paid", request: JSON.stringify({ attemptId: "attempt-legacy-paid" }),
    requestExpiresAt: Math.floor((fa.at.now + HOUR) / 1000), sentAt: isoPast,
    sessionId: "tok_legacy_paid", sessionUrl: "https://test.authorize.net/payment/payment",
    sessionCreatedAt: Math.floor(tPast / 1000), sessionExpiresAt: Math.floor((fa.at.now + HOUR) / 1000),
    paymentId: paidTx.transId, status: "paid", reason: null,
    dueAt: null, leaseUntil: 0, leaseOwner: null, attempts: 2,
    createdAt: isoPast, updatedAt: isoPast,
  };
  await fa.storage.attempts.compareAndSet(legacyPaidAttempt.id, null, legacyPaidAttempt);
  const legacyCaptureRow = makeLedgerRow({
    orderId: "order:legacy-paid", providerOpId: paidTx.transId, amountMinor: 3000, observedAt: tPast + 3 * MINUTE,
  });
  await fa.storage.ledger.compareAndSet(legacyCaptureRow.id, null, legacyCaptureRow);
  const legacyOp = {
    id: "op-legacy-void", provider: "authorize_net", merchantAccountId: MERCHANT, mode: "test",
    storeId: "store_demo_001", orderId: "order:legacy-paid", lockVersion: 1, amountMinor: 3000, currency: "USD",
    attemptId: legacyPaidAttempt.id, operationType: "full_refund", paymentId: paidTx.transId,
    refundRef: "abcd1234.legRef00002", status: "intent", providerOpId: null, sentAt: null, reason: null,
    dueAt: new Date(fa.at.now - MINUTE).toISOString(), leaseUntil: 0, leaseOwner: null, attempts: 0,
    createdAt: isoPast, updatedAt: isoPast,
  };
  await fa.storage.operations.compareAndSet(legacyOp.id, null, legacyOp);

  // 3. Legacy v1 sweep cursor (no top-level v, no sweep.v, no discoverTo, no spill, returnedRescanned absent, legacy waiting entry without m/ta/a)
  await fa.storage.cursors.compareAndSet(anetCursorId, null, {
    value: JSON.stringify({
      turn: 0, events: null,
      sweep: {
        since: tPast - DAY, settledTo: tPast, cuts: 1,
        seen: ["60000000001:settledSuccessfully", "60000000002:returnedItem"],
        waiting: [{ id: openTx.transId, status: "settledSuccessfully", ref: openRef, tries: 1, at: fa.at.now - MINUTE }],
        pass: null,
        scan: { at: fa.at.now, from: null, queue: [], page: 1 },
        health: { status: "active", at: fa.at.now, next: fa.at.now + DAY },
      },
    }),
    updatedAt: isoPast,
  });

  const ackedA = new Set();
  for (let i = 0; i < 15; i += 1) {
    const res = await meterA.tick();
    assert.notEqual(res.summary.problem, "cursor_version_unsupported");
    if (res.proofs.length) {
      await acknowledge(fa.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, fa.at.now);
      for (const p of res.proofs) ackedA.add(p.ledgerId);
    }
    const openDone = (await fa.storage.attempts.get(legacyOpenAttempt.id)).status === "paid";
    const opDone = (await fa.storage.operations.get(legacyOp.id)).status === "done";
    if (!res.more && openDone && opDone && ackedA.size >= 3) break;
    fa.at.now += MINUTE;
  }

  const migratedA = JSON.parse((await fa.storage.cursors.getVersioned(anetCursorId)).value.value);
  assert.equal(migratedA.v, 2, "top-level cursor migrated to v2");
  assert.equal(migratedA.sweep.v, 2, "sweep cursor migrated to v2");
  assert.equal(migratedA.sweep.returnedRescanned, true, "legacy returnedRescanned migrated");
  assert.ok(migratedA.sweep.seen.includes("60000000001:settledSuccessfully"), "existing seen entry preserved");
  assert.equal(migratedA.sweep.seen.includes("60000000002:returnedItem"), false, "legacy returnedItem entry rescanned");
  assert.ok(migratedA.sweep.spill && migratedA.sweep.discoverTo >= migratedA.sweep.settledTo);

  const openAfter = await fa.storage.attempts.get(legacyOpenAttempt.id);
  assert.deepEqual([openAfter.status, openAfter.paymentId], ["paid", openTx.transId]);
  const opAfter = await fa.storage.operations.get(legacyOp.id);
  assert.deepEqual([opAfter.status, opAfter.externalSettled, opAfter.paidTwiceWake, opAfter.dueAt], ["done", true, "done", null]);
  assert.ok(ackedA.has(legacyCaptureRow.id), "legacy capture ledger row preserved and delivered");
  assert.ok(ackedA.has(`authorize_net:${MERCHANT}:test:capture:${openTx.transId}`), "legacy waiting capture recorded");
  assert.ok(ackedA.has(`authorize_net:${MERCHANT}:test:void:${paidTx.transId}`), "legacy operation void recorded");

  // --- Stripe pre-upgrade v1 state ---
  const fs = await reconcileStore("stripe");
  const meterS = meteredReconcile(fs);
  const stripeCursorId = `stripe:${ACCOUNT}:test`;
  await fs.service().start(startInput({ orderId: "order:stripe-legacy" }, { attemptId: "attempt-stripe-legacy" }));
  const spi = fs.fake.pay();
  assert.equal((await fs.service().verify("attempt-stripe-legacy")).outcome, "paid");
  // Strip v2 optional fields to match pre-upgrade v1 shapes
  const sAtt = await fs.storage.attempts.get("attempt-stripe-legacy");
  delete sAtt.continuation;
  delete sAtt.cancelRequested;
  const sCapId = `stripe:${ACCOUNT}:test:capture:${spi}`;
  const sOp = {
    id: "op-stripe-legacy-refund", provider: "stripe", merchantAccountId: ACCOUNT, mode: "test",
    storeId: "store_demo_001", orderId: "order:stripe-legacy", lockVersion: 1, amountMinor: 2500, currency: "USD",
    attemptId: "attempt-stripe-legacy", operationType: "full_refund", paymentId: spi,
    refundRef: "op-stripe-legacy-refund", status: "intent", providerOpId: null, sentAt: null, reason: null,
    dueAt: new Date(fs.at.now - MINUTE).toISOString(), leaseUntil: 0, leaseOwner: null, attempts: 0,
    createdAt: isoPast, updatedAt: isoPast,
  };
  await fs.storage.operations.compareAndSet(sOp.id, null, sOp);
  await fs.storage.cursors.compareAndSet(stripeCursorId, null, {
    value: JSON.stringify({
      turn: 0,
      events: { from: Math.floor(tPast / 1000), to: null, after: null, seen: {}, again: [] },
      sweep: null,
    }),
    updatedAt: isoPast,
  });

  const ackedS = new Set();
  for (let i = 0; i < 10; i += 1) {
    const res = await meterS.tick();
    assert.notEqual(res.summary.problem, "cursor_version_unsupported");
    if (res.proofs.length) {
      await acknowledge(fs.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, fs.at.now);
      for (const p of res.proofs) ackedS.add(p.ledgerId);
    }
    const opDone = (await fs.storage.operations.get(sOp.id)).status === "done";
    if (!res.more && opDone && ackedS.size >= 2) break;
    fs.at.now += MINUTE;
  }

  const migratedS = JSON.parse((await fs.storage.cursors.getVersioned(stripeCursorId)).value.value);
  assert.equal(migratedS.v, 2, "Stripe legacy cursor migrated to v2");
  const sOpAfter = await fs.storage.operations.get(sOp.id);
  assert.deepEqual([sOpAfter.status, sOpAfter.externalSettled, sOpAfter.paidTwiceWake, sOpAfter.dueAt], ["done", true, "done", null]);
  assert.ok(ackedS.has(sCapId), "legacy Stripe capture ledger row preserved and delivered");
  assert.ok([...ackedS].some(id => id.startsWith(`stripe:${ACCOUNT}:test:full_refund:`)), "legacy Stripe refund recorded and delivered");
});

test("regression: take() makes bounded prefix progress across all 32 populated :r: hash buckets without livelock", async () => {
  const refBucket = key => [...key].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) & 31;
  const pick32Buckets = (prefix, status) => {
    const byBucket = new Map();
    for (let n = 1; byBucket.size < 32; n += 1) {
      const id = `${prefix}${String(n).padStart(4, "0")}`;
      const key = `${id}:${status}`;
      const b = refBucket(key);
      if (!byBucket.has(b)) byBucket.set(b, { b, id, key });
    }
    return [...byBucket.values()].sort((a, b) => a.b - b.b);
  };

  // --- Part 1: Daily dispute/return scan (scan.skip) spanning all 32 buckets with retired q: markers + fresh chargeback at tail ---
  const f1 = await reconcileStore("authorize_net");
  const meter1 = meteredReconcile(f1);
  const cursorId = `authorize_net:${MERCHANT}:test`;

  await f1.service().start(anetInput({ orderId: "order:scan-32-cb" }, { attemptId: "attempt-scan-32-cb" }));
  const cap1 = f1.fake.pay();
  assert.equal((await f1.service().verify("attempt-scan-32-cb")).outcome, "paid");
  f1.fake.settle();

  const scanBatchId = "batch-scan-32";
  const scanBase = f1.at.now - 10 * DAY;
  const retiredScan = pick32Buckets("6008100", "chargeback");
  // Place all 32 retired q: chargebacks at the HEAD (higher submittedAt) and the fresh chargeback at the TAIL (lowest submittedAt)
  for (let i = 0; i < retiredScan.length; i += 1) {
    const { b, id, key } = retiredScan[i];
    f1.fake.add({
      transId: id, status: "chargeback", code: 1, amount: 500, invoice: "",
      submittedAt: scanBase + (40 - i) * 1000, settledAt: scanBase, batchId: scanBatchId,
    });
    await f1.storage.cursors.compareAndSet(`${cursorId}:r:${b}`, null, {
      value: JSON.stringify({ m: { [`q:${key}`]: 2 } }),
      updatedAt: new Date(f1.at.now).toISOString(),
    });
  }
  const freshCb = f1.fake.add({
    transId: "60089990001", status: "chargeback", code: 1, amount: 2500, invoice: cap1.invoice, refTransId: cap1.transId,
    submittedAt: scanBase - 60_000, settledAt: scanBase, batchId: scanBatchId,
  });

  await f1.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: scanBase - DAY, settledTo: f1.at.now, discoverTo: f1.at.now, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: -1, u: [] },
        pass: { at: f1.at.now, stage: "batches", page: 1, whole: true, queue: [], until: f1.at.now, last: true, cut: false },
        scan: { at: f1.at.now, from: f1.at.now, queue: [scanBatchId], page: 1 },
        health: { status: "active", at: f1.at.now, next: f1.at.now + DAY },
      },
    }),
    updatedAt: new Date(f1.at.now).toISOString(),
  });

  const scanSkipProgress = [];
  let lastScanReads = 0;
  for (let i = 0; i < 15; i += 1) {
    const res = await meter1.tick();
    assert.equal(res.status, "ok");
    if (res.proofs.length) await acknowledge(f1.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, f1.at.now);
    const sw = JSON.parse((await f1.storage.cursors.getVersioned(cursorId)).value.value).sweep;
    const scanReads = f1.fake.requests.filter(r => r.name === "getTransactionListRequest" && r.body.batchId === scanBatchId).length;
    if (scanReads > lastScanReads) {
      lastScanReads = scanReads;
      scanSkipProgress.push(sw.scan.skip?.length ?? 0);
    }
    if (sw.scan.queue.length === 0 && f1.saved("ledger").some(r => r.providerOpId === freshCb.transId && r.operationType === "dispute_opened")) break;
    f1.at.now += MINUTE;
  }
  const sw1Done = JSON.parse((await f1.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.ok(lastScanReads >= 2 && lastScanReads <= 3, `32-bucket scan page must complete in 2-3 reads (got ${lastScanReads})`);
  assert.ok(scanSkipProgress[0] > 0 && scanSkipProgress[0] < 32,
    `first paused scan read must persist partial scan.skip progress (got ${JSON.stringify(scanSkipProgress)})`);
  for (let i = 1; i < scanSkipProgress.length - 1; i += 1) {
    assert.ok(scanSkipProgress[i] > scanSkipProgress[i - 1], `scan.skip must strictly advance on each paused scan read (${JSON.stringify(scanSkipProgress)})`);
  }
  assert.equal(scanSkipProgress.at(-1), 0, "final scan read must clear scan.skip upon completing page");
  assert.equal(sw1Done.scan.queue.length, 0, "scan batch must complete without livelock");
  assert.equal(sw1Done.scan.skip, undefined, "scan.skip clears once page finishes");
  assert.ok(f1.saved("ledger").some(r => r.providerOpId === freshCb.transId && r.operationType === "dispute_opened"),
    "fresh chargeback at end of 32-bucket page must be discovered and recorded");

  // --- Part 2: Settled batch sweep (pass.skip) spanning all 32 retired-q: buckets + fresh payment & fresh refund at tail ---
  const f2 = await reconcileStore("authorize_net");
  const meter2 = meteredReconcile(f2);

  // Open attempt whose fresh settled payment sits at the tail of the 32-bucket batch
  await f2.service().start(anetInput({ orderId: "order:pass-32-pay" }, { attemptId: "attempt-pass-32-pay" }));
  const openAtt = await f2.storage.attempts.get("attempt-pass-32-pay");
  // Already-paid attempt whose fresh partial refund sits at the tail of the 32-bucket batch
  await f2.service().start(anetInput({ orderId: "order:pass-32-ref" }, { attemptId: "attempt-pass-32-ref" }));
  const cap2 = f2.fake.pay();
  assert.equal((await f2.service().verify("attempt-pass-32-ref")).outcome, "paid");
  f2.fake.settle();

  const passBatchId = "batch-pass-32";
  const passBase = f2.at.now - HOUR;
  const retiredPass = pick32Buckets("6008200", "refundSettledSuccessfully");
  for (let i = 0; i < retiredPass.length; i += 1) {
    const { b, id, key } = retiredPass[i];
    f2.fake.add({
      transId: id, type: "refundTransaction", status: "refundSettledSuccessfully", code: 1, amount: 300, invoice: "",
      submittedAt: passBase + (50 - i) * 1000, settledAt: passBase, batchId: passBatchId,
    });
    await f2.storage.cursors.compareAndSet(`${cursorId}:r:${b}`, null, {
      value: JSON.stringify({ m: { [`q:${key}`]: 2 } }),
      updatedAt: new Date(f2.at.now).toISOString(),
    });
  }
  // Fresh payment + fresh refund at the very end of the page
  const freshPay = f2.fake.add({
    transId: "60089990101", status: "settledSuccessfully", code: 1, amount: 2500, invoice: openAtt.invoiceRef,
    submittedAt: passBase - 60_000, settledAt: passBase, batchId: passBatchId,
  });
  const freshRef = f2.fake.add({
    transId: "60089990102", type: "refundTransaction", status: "refundSettledSuccessfully", code: 1, amount: 500,
    invoice: "", refTransId: cap2.transId, submittedAt: passBase - 120_000, settledAt: passBase, batchId: passBatchId,
  });

  await f2.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: passBase - DAY, settledTo: passBase - HOUR, discoverTo: passBase - HOUR, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: -1, u: [] },
        pass: { at: f2.at.now, stage: "batches", page: 1, whole: true, queue: [passBatchId], bm: { [passBatchId]: passBase }, until: f2.at.now, last: true, cut: false },
        scan: { at: f2.at.now, from: null, queue: [], page: 1 },
        health: { status: "active", at: f2.at.now, next: f2.at.now + DAY },
      },
    }),
    updatedAt: new Date(f2.at.now).toISOString(),
  });

  const passSkipProgress = [];
  for (let i = 0; i < 20; i += 1) {
    const res = await meter2.tick();
    assert.equal(res.status, "ok");
    if (res.proofs.length) await acknowledge(f2.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, f2.at.now);
    const sw = JSON.parse((await f2.storage.cursors.getVersioned(cursorId)).value.value).sweep;
    if (sw.pass?.skip?.length) passSkipProgress.push(sw.pass.skip.length);
    const gotPay = (await f2.storage.attempts.get("attempt-pass-32-pay")).status === "paid";
    const gotRef = f2.saved("ledger").some(r => r.providerOpId === freshRef.transId && r.operationType === "partial_refund");
    if (sw.pass === null && gotPay && gotRef) break;
    f2.at.now += MINUTE;
  }
  const sw2Done = JSON.parse((await f2.storage.cursors.getVersioned(cursorId)).value.value).sweep;
  assert.ok(passSkipProgress.length >= 1 && passSkipProgress[0] > 0 && passSkipProgress[0] < 32,
    `pass.skip must persist partial prefix progress on pause (got ${JSON.stringify(passSkipProgress)})`);
  assert.equal(sw2Done.pass, null, "settled batch pass must complete cleanly");
  assert.equal((await f2.storage.attempts.get("attempt-pass-32-pay")).paymentId, freshPay.transId);
  assert.ok(f2.saved("ledger").some(r => r.providerOpId === freshPay.transId && r.operationType === "capture"));
  assert.ok(f2.saved("ledger").some(r => r.providerOpId === freshRef.transId && r.operationType === "partial_refund" && r.amountMinor === 500));

  // --- Part 3: 32 FRESH (non-q:) transactions spanning all 32 populated buckets + fresh payment at tail ---
  const f3 = await reconcileStore("authorize_net");
  const meter3 = meteredReconcile(f3);
  await f3.service().start(anetInput({ orderId: "order:fresh-32-pay" }, { attemptId: "attempt-fresh-32-pay" }));
  const openAtt3 = await f3.storage.attempts.get("attempt-fresh-32-pay");

  const freshBatchId = "batch-fresh-32";
  const freshBase = f3.at.now - HOUR;
  const freshItems32 = pick32Buckets("6008300", "settledSuccessfully");
  for (let i = 0; i < freshItems32.length; i += 1) {
    const { b, id } = freshItems32[i];
    // Seed each bucket with an UNRELATED retired q: marker so all 32 buckets must be read, while page items are all fresh
    await f3.storage.cursors.compareAndSet(`${cursorId}:r:${b}`, null, {
      value: JSON.stringify({ m: { [`q:6007000${String(b).padStart(4, "0")}:refundSettledSuccessfully`]: 2 } }),
      updatedAt: new Date(f3.at.now).toISOString(),
    });
    f3.fake.add({
      transId: id, status: "settledSuccessfully", code: 1, amount: 1000, invoice: `0a1b2c3d.unm${String(i).padStart(8, "0")}`,
      submittedAt: freshBase + (50 - i) * 1000, settledAt: freshBase, batchId: freshBatchId,
    });
  }
  const tailPay3 = f3.fake.add({
    transId: "60089990201", status: "settledSuccessfully", code: 1, amount: 2500, invoice: openAtt3.invoiceRef,
    submittedAt: freshBase - 60_000, settledAt: freshBase, batchId: freshBatchId,
  });

  await f3.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: freshBase - DAY, settledTo: freshBase - HOUR, discoverTo: freshBase - HOUR, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: -1, u: [] },
        pass: { at: f3.at.now, stage: "batches", page: 1, whole: true, queue: [freshBatchId], bm: { [freshBatchId]: freshBase }, until: f3.at.now, last: true, cut: false },
        scan: { at: f3.at.now, from: null, queue: [], page: 1 },
        health: { status: "active", at: f3.at.now, next: f3.at.now + DAY },
      },
    }),
    updatedAt: new Date(f3.at.now).toISOString(),
  });

  for (let i = 0; i < 15; i += 1) {
    const res = await meter3.tick();
    assert.equal(res.status, "ok");
    if (res.proofs.length) await acknowledge(f3.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, f3.at.now);
    const sw = JSON.parse((await f3.storage.cursors.getVersioned(cursorId)).value.value).sweep;
    if (sw.pass === null && (await f3.storage.attempts.get("attempt-fresh-32-pay")).status === "paid") break;
    f3.at.now += MINUTE;
  }
  assert.equal((await f3.storage.attempts.get("attempt-fresh-32-pay")).paymentId, tailPay3.transId);
  assert.ok(f3.saved("ledger").some(r => r.providerOpId === tailPay3.transId && r.operationType === "capture"));
});

test("D25: protected 32-bucket closure prefix persists skip progress across ticks without repeating evaluated buckets and reaches provider-list discovery", async () => {
  const refBucket = key => [...key].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) & 31;
  const f = await reconcileStore("authorize_net");
  const cursorId = `authorize_net:${MERCHANT}:test`;

  // Instrument cursor reads to record which reference buckets are read on each tick.
  const bucketReadsByTick = [];
  let currentTickBuckets = [];
  const origGetVersioned = f.storage.cursors.getVersioned.bind(f.storage.cursors);
  f.storage.cursors.getVersioned = async id => {
    if (id.startsWith(`${cursorId}:r:`)) currentTickBuckets.push(Number(id.slice(`${cursorId}:r:`.length)));
    return origGetVersioned(id);
  };
  const meter = meteredReconcile(f);

  const startTime = f.at.now;
  // Create 32 overdue open attempts spanning all 32 distinct reference buckets (0..31).
  const protectedByBucket = new Map();
  let seq = 1;
  while (protectedByBucket.size < 32) {
    const attemptId = `attempt-prot-${seq}`;
    await f.service().start(anetInput({ orderId: `order:prot-${seq}` }, { attemptId }));
    const row = f.rows.attempts.saved.get(attemptId);
    const b = refBucket(row.invoiceRef);
    if (protectedByBucket.has(b)) {
      f.rows.attempts.saved.delete(attemptId);
    } else {
      protectedByBucket.set(b, attemptId);
      // Place all 32 protected attempts strictly at the front of the closure page in bucket order,
      // matching real `overdueAt` (> now, <= pass.at + OVERDUE_MS) so only sweep closure evaluates them.
      row.dueAt = new Date(startTime + 6 * HOUR + b * 1000).toISOString();
      await f.storage.cursors.compareAndSet(`${cursorId}:r:${b}`, null, {
        value: JSON.stringify({ m: { [`r:${row.invoiceRef}`]: 1 } }),
        updatedAt: new Date(startTime).toISOString(),
      });
    }
    seq += 1;
  }

  // Add an unprotected overdue attempt after the 32 protected ones on the same closure page.
  await f.service().start(anetInput({ orderId: "order:close-tail" }, { attemptId: "attempt-close-tail" }));
  const tailRow = f.rows.attempts.saved.get("attempt-close-tail");
  tailRow.dueAt = new Date(startTime + 6 * HOUR + 60_000).toISOString();

  // Advance clock past settlement window so all 33 attempts are eligible for closure.
  f.at.now = startTime + 45 * MINUTE;
  const passAt = f.at.now;

  // Create a fresh attempt (not overdue) whose payment sits in Authorize.net's unsettled list,
  // discoverable only once closure completes and a fresh sweep pass runs provider-list discovery.
  await f.service().start(anetInput({ orderId: "order:discover-after-close" }, { attemptId: "attempt-discover-after-close" }));
  const discoverRow = f.rows.attempts.saved.get("attempt-discover-after-close");
  discoverRow.dueAt = new Date(f.at.now + HOUR).toISOString();
  const discoveredTx = f.fake.add({
    transId: "60089990901", status: "capturedPendingSettlement", code: 1, amount: 2500, invoice: discoverRow.invoiceRef,
  });

  // Seed cursor in stage="close" with all 32 spill buckets marked active (bm = -1).
  await f.storage.cursors.compareAndSet(cursorId, null, {
    value: JSON.stringify({
      v: 2, turn: 0, events: null,
      sweep: {
        v: 2, since: startTime - DAY, settledTo: passAt, discoverTo: passAt, cuts: 0, seen: [], returnedRescanned: true, waiting: [],
        spill: { m: [0, 0, 0, 0, 0, 0], g: [0, 0, 0, 0, 0, 0], gs: [0, 0, 0], bm: -1, u: [] },
        pass: { at: passAt, stage: "close", page: 1, whole: true, queue: [], until: passAt, last: true, cut: false },
        scan: { at: passAt, from: null, queue: [], page: 1 },
        health: { status: "active", at: passAt, next: passAt + DAY },
      },
    }),
    updatedAt: new Date(passAt).toISOString(),
  });

  const closeSkipLengths = [];
  let closureCompletedAtTick = -1;
  let providerListStarted = false;
  for (let i = 0; i < 15; i += 1) {
    currentTickBuckets = [];
    const res = await meter.tick();
    assert.equal(res.status, "ok");
    bucketReadsByTick.push(currentTickBuckets);
    if (res.proofs.length) await acknowledge(f.storage, { ledgerIds: res.proofs.map(p => p.ledgerId) }, f.at.now);
    const sw = JSON.parse((await f.storage.cursors.getVersioned(cursorId)).value.value).sweep;
    if (closureCompletedAtTick < 0) {
      if (sw.pass?.stage === "close") closeSkipLengths.push(sw.pass.skip?.length ?? 0);
      else closureCompletedAtTick = i;
    }
    if (f.fake.requests.some(r => r.name === "getUnsettledTransactionListRequest")) providerListStarted = true;
    if (closureCompletedAtTick >= 0 && (await f.storage.attempts.get("attempt-discover-after-close")).status === "paid") break;
    f.at.now += MINUTE;
  }

  assert.ok(closeSkipLengths.length >= 1 && closeSkipLengths[0] > 0 && closeSkipLengths[0] < 32,
    `first closure tick must persist partial evaluated prefix (got ${JSON.stringify(closeSkipLengths)})`);
  assert.ok(closureCompletedAtTick >= 1 && closureCompletedAtTick <= 4,
    `32-bucket protected closure must finish within 2-5 ticks (finished at tick ${closureCompletedAtTick})`);
  // Verify Tick 2 did NOT repeat any bucket already evaluated on Tick 1 during closure.
  const tick1Buckets = new Set(bucketReadsByTick[0]);
  assert.ok(tick1Buckets.size >= 15 && tick1Buckets.size < 32, `tick 1 should read a bounded prefix of buckets (got ${tick1Buckets.size})`);
  const repeatedOnTick2 = bucketReadsByTick[1].filter(b => tick1Buckets.has(b));
  // At most 1 bucket overlap is possible if the unprotected tail row happened to hash into a tick-1 bucket.
  const tailBucket = refBucket(tailRow.invoiceRef);
  assert.deepEqual(repeatedOnTick2.filter(b => b !== tailBucket), [],
    `tick 2 must not re-read already-evaluated protected buckets (tick1=${JSON.stringify([...tick1Buckets])}, tick2=${JSON.stringify(bucketReadsByTick[1])})`);

  // All 32 protected attempts remain open; unprotected tail attempt is closed.
  for (const attemptId of protectedByBucket.values()) {
    assert.equal((await f.storage.attempts.get(attemptId)).status, "open", `protected ${attemptId} must stay open`);
  }
  assert.equal((await f.storage.attempts.get("attempt-close-tail")).status, "expired", "unprotected tail attempt must be closed");

  // Provider-list discovery ran after closure and found the fresh payment.
  assert.equal(providerListStarted, true, "subsequent sweep pass must reach provider-list discovery");
  const discovered = await f.storage.attempts.get("attempt-discover-after-close");
  assert.deepEqual([discovered.status, discovered.paymentId], ["paid", discoveredTx.transId]);
  assert.ok(f.saved("ledger").some(r => r.providerOpId === discoveredTx.transId && r.operationType === "capture"));
});

test("D25: repeated AcceptUI cancellation preserves expired-unpaid while Stripe never-created cancellation stays not-created", async () => {
  // AcceptUI: sessionUrl is deliberately null; first AND repeated cancel must both return expired-unpaid.
  const ui = await anetDirect();
  await ui.service.start({ ...anetInput({ orderId: "order:ui-repeat-cancel" }, { attemptId: "attempt-ui-repeat-cancel" }), flow: "accept_ui" });
  const uiRow0 = await ui.storage.attempts.get("attempt-ui-repeat-cancel");
  assert.deepEqual([uiRow0.flow, uiRow0.sessionUrl], ["accept_ui", null]);

  const uiFirst = await ui.service.cancel("attempt-ui-repeat-cancel");
  assert.deepEqual([uiFirst.outcome, uiFirst.cancelOutcome, uiFirst.more], ["expired-unpaid", "expired-unpaid", false]);
  const uiSecond = await ui.service.cancel("attempt-ui-repeat-cancel");
  assert.deepEqual([uiSecond.outcome, uiSecond.cancelOutcome, uiSecond.more], ["expired-unpaid", "expired-unpaid", false]);
  const uiThird = await ui.service.cancel("attempt-ui-repeat-cancel");
  assert.deepEqual([uiThird.outcome, uiThird.cancelOutcome, uiThird.more], ["expired-unpaid", "expired-unpaid", false]);

  // Stripe never-created (cancelled before send): first and repeated cancel must return not-created.
  const st = await stripeDirect();
  st.stripe.before = r => { if (r.path === "/v1/checkout/sessions" && r.method === "POST") throw new Error("offline"); };
  await st.service.start(startInput({ orderId: "order:st-never-created" }, { attemptId: "attempt-st-never-created" }));
  st.stripe.before = undefined;
  const stRow = st.rows.attempts.saved.get("attempt-st-never-created");
  stRow.sentAt = null;
  stRow.sessionId = null;
  stRow.sessionUrl = null;
  const stFirst = await st.service.cancel("attempt-st-never-created");
  assert.deepEqual([stFirst.outcome, stFirst.cancelOutcome], ["not-created", "not-created"]);
  const stSecond = await st.service.cancel("attempt-st-never-created");
  assert.deepEqual([stSecond.outcome, stSecond.cancelOutcome, stSecond.more], ["not-created", "not-created", false]);

  // Stripe expired attempt with sessionUrl === null (never got a hosted URL): cancel must still return not-created.
  await st.service.start(startInput({ orderId: "order:st-expired-no-url" }, { attemptId: "attempt-st-expired-no-url" }));
  const stNoUrl = st.rows.attempts.saved.get("attempt-st-expired-no-url");
  stNoUrl.status = "expired";
  stNoUrl.sessionUrl = null;
  const stNoUrlCancel = await st.service.cancel("attempt-st-expired-no-url");
  assert.deepEqual([stNoUrlCancel.outcome, stNoUrlCancel.cancelOutcome, stNoUrlCancel.more], ["not-created", "not-created", false]);
});
