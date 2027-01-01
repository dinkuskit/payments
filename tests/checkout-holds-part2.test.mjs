import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../src/plugin.ts";
import { validatePaymentRequest } from "../src/checkout/sessions.ts";
import { createAnetClient, createAnetService } from "../src/direct/anet.ts";
import {
  CANCEL_TOMBSTONE_SCHEMA,
  SETTLEMENT_CAPABILITIES_SCHEMA,
  SETTLEMENT_PROTOCOL_VERSION,
} from "../src/direct/core.ts";
import { anetBinding, keyBinding, PROVIDER_KEYS_SETTING } from "../src/direct/keys.ts";
import { unfinishedWorkFor } from "../src/direct/ledger.ts";
import { reconcile } from "../src/direct/reconcile.ts";
import { directScreen } from "../src/direct/screen.ts";
import { createDirectService } from "../src/direct/service.ts";
import { createStripeClient } from "../src/direct/stripe.ts";
import { createBudget } from "../src/direct/budget.ts";
import { BRIDGE_LIMIT, meterPlugin, meterService, withBridgeBudget } from "./helpers/bridge-meter.mjs";
import { fakeCursors, fakeRows } from "./helpers/fake-rows.mjs";
import { anetInput, fakeAnet, LOGIN, MERCHANT, SIGNATURE_KEY, TRANSACTION_KEY } from "./helpers/fake-anet.ts";
import { ACCOUNT, fakeStripe, OTHER_ACCOUNT, OTHER_TEST_KEY, startInput, TEST_KEY } from "./helpers/fake-stripe.ts";

const NOW = 1_800_000_000_000;
const ring = { activeKid: "v1", keys: { v1: "42".repeat(32) } };
const anetSecrets = { apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY };

function makeRouteCtx({ provider = "stripe" } = {}) {
  const at = { now: NOW };
  const stripe = fakeStripe(() => at.now);
  const anet = fakeAnet(() => at.now);
  anet.publicClientKey = "pub-client-key-part2";
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const settingsMap = new Map();
  let rev = 0;

  const ctx = {
    site: { url: "https://shop.example" },
    http: {
      fetch: (url, init) => String(url).includes("api.stripe.com") ? stripe.fetch(url, init) : anet.fetch(url, init),
    },
    storage,
    settings: {
      async get(key) { return settingsMap.get(key)?.value ?? null; },
      async getVersioned(key) { return settingsMap.get(key) ?? null; },
      async compareAndSet(key, expected, value) {
        if ((settingsMap.get(key)?.revision ?? null) !== expected) return { applied: false };
        settingsMap.set(key, { value, revision: `r${++rev}` });
        return { applied: true };
      },
      async compareAndDelete(key, expected) {
        if ((settingsMap.get(key)?.revision ?? null) !== expected) return { applied: false };
        settingsMap.delete(key);
        return { applied: true };
      },
    },
  };

  const seedKeys = async () => {
    await ctx.settings.compareAndSet("host_proof_key", null, JSON.stringify(ring));
    if (provider === "stripe") {
      await ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, null, JSON.stringify({
        provider: "stripe", mode: "test", key: TEST_KEY, accountId: ACCOUNT, ready: true, webhook: null,
        binding: await keyBinding(TEST_KEY, ACCOUNT),
      }));
    } else if (provider === "authorize_net") {
      const { anetBinding } = await import("../src/direct/keys.ts");
      const base = { provider: "authorize_net", mode: "test", merchantId: MERCHANT, ...anetSecrets };
      await ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, null, JSON.stringify({
        ...base, clientKey: "pub-client-key-part2", ready: true, webhook: null, binding: await anetBinding(base),
      }));
    }
  };

  const call = (route, input, user = undefined) =>
    meterPlugin(plugin, BRIDGE_LIMIT).routes[route].handler(
      { input, user, request: { url: "", method: "POST", headers: {} } },
      ctx,
    );

  return { at, stripe, anet, rows, storage, ctx, seedKeys, call };
}

function assertPlainPrototypes(value) {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    assert.equal(Object.getPrototypeOf(value), Array.prototype);
    for (const item of value) assertPlainPrototypes(item);
    return;
  }
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  for (const v of Object.values(value)) assertPlainPrototypes(v);
}

// ---- D5: Versioned capability preflight ------------------------------------

test("D5: settlement/capabilities returns versioned ack with plain prototypes, rejects skew and users, and runs in 0 calls", async () => {
  const { call } = makeRouteCtx({ provider: null });
  // Works even before keys are connected and consumes 0 bridge calls.
  for (const input of [
    undefined,
    {},
    { protocolVersion: SETTLEMENT_PROTOCOL_VERSION },
    { protocolVersion: 1, schema: SETTLEMENT_CAPABILITIES_SCHEMA, tombstoneSchema: CANCEL_TOMBSTONE_SCHEMA },
  ]) {
    const res = await call("settlement/capabilities", input);
    assertPlainPrototypes(res);
    assert.equal(res.ok, true);
    assert.equal(res.schema, SETTLEMENT_CAPABILITIES_SCHEMA);
    assert.equal(res.protocolVersion, SETTLEMENT_PROTOCOL_VERSION);
    assert.equal(res.tombstoneSchema, CANCEL_TOMBSTONE_SCHEMA);
    assert.deepEqual(res.capabilities, {
      preCreationCancelTombstone: true,
      idempotentCancelTombstone: true,
      submitTotalVerification: true,
      submitIdempotencyValidation: true,
      terminalUnpaidOutcomes: ["expired-unpaid", "not-created"],
    });
  }

  // Signed-in user rejected.
  await assert.rejects(call("settlement/capabilities", {}, { id: "u1", role: 50 }), /STORE_ONLY/);

  // Version skew fails closed.
  for (const bad of [
    { protocolVersion: 2 },
    { protocolVersion: 0 },
    { protocolVersion: "1" },
    { protocolVersion: null },
    { schema: "dinkuskit.payments.settlement-capabilities/v0" },
    { tombstoneSchema: "dinkuskit.payments.cancel-tombstone/v2" },
  ]) {
    await assert.rejects(call("settlement/capabilities", bad), /PROTOCOL_VERSION_MISMATCH/);
  }

  // Malformed or non-plain prototypes fail closed with BAD_REQUEST.
  class Custom { protocolVersion = 1; }
  for (const bad of [null, "v1", 1, [], new Map(), new Custom(), { unknownField: true }]) {
    await assert.rejects(call("settlement/capabilities", bad), /BAD_REQUEST/);
  }
});

// ---- D6 + Blocker #3: Pre-creation cancellation tombstone ------------------

test("D6 + Blocker #3: pre-creation settlement/cancel persists atomic tombstone, fences start, preserves verify UNKNOWN_ATTEMPT probe", async () => {
  for (const provider of ["stripe", "authorize_net"]) {
    const f = makeRouteCtx({ provider });
    await f.seedKeys();
    const attemptId = `attempt-pre-cancel-${provider}`;

    // Existing host handshake probe on absent attemptId MUST still throw UNKNOWN_ATTEMPT!
    await assert.rejects(
      f.call("settlement/verify", { attemptId: "dinkus-host:handshake" }),
      /UNKNOWN_ATTEMPT/,
      `${provider}: handshake verify probe must remain UNKNOWN_ATTEMPT`,
    );
    assert.equal(f.rows.attempts.saved.has("dinkus-host:handshake"), false);

    // Pre-creation settlement/cancel persists tombstone and returns terminal unpaid not-created evidence.
    const cancelled = await f.call("settlement/cancel", { attemptId, idempotencyKey: "idem-cancel-1" });
    assertPlainPrototypes(cancelled);
    assert.deepEqual(
      [cancelled.attemptId, cancelled.outcome, cancelled.cancelOutcome, cancelled.more, cancelled.session, cancelled.reason],
      [attemptId, "not-created", "not-created", false, null, "cancelled_before_create"],
    );
    assert.deepEqual(cancelled.events, []);
    assert.equal(f.stripe.sessions.size, 0);
    assert.equal(f.anet.requests.length, 0);

    const stored = f.rows.attempts.saved.get(attemptId);
    assert.equal(stored.status, "not_created");
    assert.equal(stored.cancelTombstone, true);
    assert.equal(stored.cancelRequested, true);
    assert.equal(stored.dueAt, null);

    // Repeated settlement/cancel is idempotent.
    const repeat = await f.call("settlement/cancel", { attemptId, idempotencyKey: "idem-cancel-2" });
    assert.deepEqual(
      [repeat.outcome, repeat.cancelOutcome, repeat.more, repeat.reason],
      ["not-created", "not-created", false, "cancelled_before_create"],
    );

    // settlement/verify on tombstoned attemptId returns not-created (not UNKNOWN_ATTEMPT).
    const verified = await f.call("settlement/verify", { attemptId });
    assert.deepEqual([verified.outcome, verified.more, verified.reason], ["not-created", false, "cancelled_before_create"]);

    // Subsequent settlement/start is permanently fenced with zero provider calls and returns lock orderId/lockVersion!
    const input = provider === "stripe"
      ? startInput({ orderId: "order:fenced-1", lockVersion: 3 }, { attemptId })
      : { ...anetInput({ orderId: "order:fenced-1", lockVersion: 3 }, { attemptId }), flow: "accept_ui" };
    const started = await f.call("settlement/start", input);
    assertPlainPrototypes(started);
    assert.deepEqual(
      [started.attemptId, started.orderId, started.lockVersion, started.outcome, started.more, started.session],
      [attemptId, "order:fenced-1", 3, "not-created", false, null],
    );
    assert.equal(f.stripe.sessions.size, 0);
    assert.equal(f.anet.requests.length, 0);
    if (provider === "authorize_net") {
      assert.deepEqual([started.formToken, started.hostedUrl, started.acceptUi], [null, null, null]);
      await assert.rejects(
        f.call("settlement/submit", {
          attemptId,
          submissionId: "sub-fenced",
          displayedTotal: "2500",
          idempotencyKey: "idem-sub-fenced",
          opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "tok" },
        }),
        /CANCELLED/,
      );
      assert.equal(f.anet.count("createTransactionRequest"), 0);
    }

    // Reversal on tombstone refuses NOT_PAID.
    await assert.rejects(
      f.call("settlement/reverse", { commandId: "rev-tombstone", attemptId, amountMinor: 100 }),
      /NOT_PAID/,
    );

    // Tombstone never counts as unfinished work and reconcile/screen handle it cleanly.
    assert.equal(await unfinishedWorkFor(f.storage), false);
    const rec = await f.call("settlement/reconcile", {});
    assert.equal(rec.status, "ok");
    assert.ok(rec.summary.calls <= BRIDGE_LIMIT);
    const scr = await withBridgeBudget(f.ctx, mCtx => directScreen(mCtx, { type: "page_load" }));
    assert.ok(Array.isArray(scr.blocks));
  }
});

test("D6: pre-creation cancel races cleanly against concurrent start and concurrent cancel", async () => {
  // Race 1: cancel loses compareAndSet to concurrent start -> re-reads winner and cancels created row.
  {
    const f = makeRouteCtx({ provider: "stripe" });
    await f.seedKeys();
    const attemptId = "attempt-race-start-wins";
    const origCas = f.rows.attempts.rows.compareAndSet;
    let injectedStart = false;
    f.rows.attempts.rows.compareAndSet = async (id, rev, data) => {
      if (id === attemptId && data.cancelTombstone && !injectedStart) {
        injectedStart = true;
        // Simulate concurrent start winning the primary key first.
        await origCas(id, null, { ...data, cancelTombstone: undefined, cancelRequested: false, status: "creating", reason: null, invoiceRef: id });
      }
      return origCas(id, rev, data);
    };
    const res = await f.call("settlement/cancel", { attemptId });
    assert.equal(res.outcome, "not-created");
    assert.equal(res.cancelOutcome, "not-created");
    assert.equal(f.rows.attempts.saved.get(attemptId).cancelTombstone, undefined);
    assert.equal(f.rows.attempts.saved.get(attemptId).cancelRequested, true);
  }

  // Race 2: cancel loses compareAndSet to another concurrent cancel -> returns idempotent tombstone evidence.
  {
    const f = makeRouteCtx({ provider: "authorize_net" });
    await f.seedKeys();
    const attemptId = "attempt-race-cancel-wins";
    const origCas = f.rows.attempts.rows.compareAndSet;
    let injectedCancel = false;
    f.rows.attempts.rows.compareAndSet = async (id, rev, data) => {
      if (id === attemptId && data.cancelTombstone && !injectedCancel) {
        injectedCancel = true;
        await origCas(id, null, data);
      }
      return origCas(id, rev, data);
    };
    const res = await f.call("settlement/cancel", { attemptId });
    assert.deepEqual([res.outcome, res.cancelOutcome, res.more], ["not-created", "not-created", false]);
  }
});

test("D6: pre-creation tombstone works during draining state, across key rotation, and validates cancel metadata", async () => {
  const f = makeRouteCtx({ provider: "stripe" });
  const k1 = { provider: "stripe", mode: "test", key: TEST_KEY, accountId: ACCOUNT, ready: true, webhook: null, binding: await keyBinding(TEST_KEY, ACCOUNT) };
  const k2 = { provider: "stripe", mode: "test", key: OTHER_TEST_KEY, accountId: OTHER_ACCOUNT, ready: true, webhook: null, binding: await keyBinding(OTHER_TEST_KEY, OTHER_ACCOUNT) };
  await f.ctx.settings.compareAndSet("host_proof_key", null, JSON.stringify(ring));
  await f.ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, null, JSON.stringify({ active: null, draining: [k1] }));

  // Verify on unknown attempt while draining still throws UNKNOWN_ATTEMPT.
  await assert.rejects(f.call("settlement/verify", { attemptId: "dinkus-host:handshake" }), /UNKNOWN_ATTEMPT/);

  // Cancel while draining succeeds with tombstone.
  const t1 = await f.call("settlement/cancel", { attemptId: "attempt-draining-tombstone", orderId: "order:dr1", lockVersion: 2 });
  assert.deepEqual([t1.outcome, t1.cancelOutcome, t1.orderId, t1.lockVersion], ["not-created", "not-created", "order:dr1", 2]);

  // Rotate active key to k2 (k1 not even retained); tombstone verify/cancel/start STILL return not-created!
  const cur = await f.ctx.settings.getVersioned(PROVIDER_KEYS_SETTING);
  await f.ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, cur.revision, JSON.stringify({ active: k2, draining: [] }));
  assert.equal((await f.call("settlement/verify", { attemptId: "attempt-draining-tombstone" })).outcome, "not-created");
  assert.equal((await f.call("settlement/cancel", { attemptId: "attempt-draining-tombstone" })).outcome, "not-created");
  const fencedStart = await f.call("settlement/start", startInput({ merchantAccountId: OTHER_ACCOUNT, orderId: "order:dr1", lockVersion: 2 }, { attemptId: "attempt-draining-tombstone" }));
  assert.equal(fencedStart.outcome, "not-created");

  // Control bytes or invalid metadata on cancel fail closed with BAD_REQUEST.
  const nl = String.fromCharCode(10);
  const nul = String.fromCharCode(0);
  const bel = String.fromCharCode(7);
  for (const bad of [
    { attemptId: `bad${nl}id` },
    { attemptId: "   " },
    { attemptId: "a".repeat(501) },
    { attemptId: "ok-id", idempotencyKey: `bad${nul}key` },
    { attemptId: "ok-id", lockVersion: 0 },
    { attemptId: "ok-id", orderId: "" },
  ]) {
    await assert.rejects(f.call("settlement/cancel", bad), /BAD_REQUEST/);
  }
  await assert.rejects(f.call("settlement/verify", { attemptId: "a".repeat(501) }), /BAD_REQUEST/);
});

test("D6: state=none vs invalid, 300-char attemptId & bound/unbound tombstone metadata, provider rotation reverse, and resumeAttempt", async () => {
  // 1. saved.state === "none": cancel tombstone works, verify on tombstone works, handshake verify stays NOT_CONNECTED,
  //    cancel on non-tombstone row stays NOT_CONNECTED, and cross-provider start is still fenced.
  {
    const f = makeRouteCtx({ provider: null });
    await assert.rejects(f.call("settlement/verify", { attemptId: "dinkus-host:handshake" }), /NOT_CONNECTED/);
    const longId = "x".repeat(300);
    const tc = await f.call("settlement/cancel", { attemptId: longId });
    assert.deepEqual([tc.outcome, tc.cancelOutcome, tc.orderId.length, tc.more], ["not-created", "not-created", 200, false]);
    const tv = await f.call("settlement/verify", { attemptId: longId });
    assert.equal(tv.outcome, "not-created");

    const maxStartId = "y".repeat(200);
    await f.call("settlement/cancel", { attemptId: maxStartId });

    // Non-tombstone attempt while disconnected denies NOT_CONNECTED.
    await f.rows.attempts.rows.compareAndSet("non-tomb", null, {
      ...f.rows.attempts.saved.get(longId),
      id: "non-tomb", invoiceRef: "non-tomb", cancelTombstone: undefined, status: "creating", reason: null,
    });
    await assert.rejects(f.call("settlement/cancel", { attemptId: "non-tomb" }), /NOT_CONNECTED/);

    // Later connect Authorize.net (cross-provider vs Stripe tombstone) -> start is fenced and reverse refuses NOT_PAID!
    const f2 = makeRouteCtx({ provider: "authorize_net" });
    await f2.seedKeys();
    f2.rows.attempts.saved.set(longId, f.rows.attempts.saved.get(longId));
    f2.rows.attempts.saved.set(maxStartId, f.rows.attempts.saved.get(maxStartId));
    const started = await f2.call("settlement/start", { ...anetInput({ orderId: "order:cross-200", lockVersion: 2 }, { attemptId: maxStartId }), flow: "accept_ui" });
    assert.deepEqual([started.outcome, started.orderId, started.lockVersion, started.acceptUi], ["not-created", "order:cross-200", 2, null]);
    await assert.rejects(f2.call("settlement/reverse", { commandId: "rev-cross", attemptId: longId, amountMinor: 100 }), /NOT_PAID/);
  }

  // 2. saved.state === "invalid": verify and cancel deny KEYS_UNREADABLE.
  {
    const f = makeRouteCtx({ provider: null });
    await f.ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, null, "{bad");
    await assert.rejects(f.call("settlement/verify", { attemptId: "dinkus-host:handshake" }), /KEYS_UNREADABLE/);
    await assert.rejects(f.call("settlement/cancel", { attemptId: "any-id" }), /KEYS_UNREADABLE/);
  }

  // 3. Bound vs unbound tombstone orderId/lockVersion and ATTEMPT_MISMATCH.
  {
    const f = makeRouteCtx({ provider: "stripe" });
    await f.seedKeys();
    const unbound = await f.call("settlement/cancel", { attemptId: "tomb-bind" });
    assert.equal(unbound.lockVersion, 1);
    const bound = await f.call("settlement/cancel", { attemptId: "tomb-bind", orderId: "order:real", lockVersion: 4 });
    assert.deepEqual([bound.orderId, bound.lockVersion], ["order:real", 4]);
    await assert.rejects(f.call("settlement/cancel", { attemptId: "tomb-bind", orderId: "order:other", lockVersion: 4 }), /ATTEMPT_MISMATCH/);
    await assert.rejects(f.call("settlement/cancel", { attemptId: "tomb-bind", orderId: "order:real", lockVersion: 5 }), /ATTEMPT_MISMATCH/);
    await assert.rejects(f.call("settlement/start", startInput({ orderId: "order:other", lockVersion: 4 }, { attemptId: "tomb-bind" })), /ATTEMPT_MISMATCH/);
    await assert.rejects(f.call("settlement/start", startInput({ orderId: "order:real", lockVersion: 5 }, { attemptId: "tomb-bind" })), /ATTEMPT_MISMATCH/);

    // Existing non-tombstone row with mismatched cancel orderId/lockVersion throws ATTEMPT_MISMATCH.
    await f.call("settlement/start", startInput({ orderId: "order:live-1", lockVersion: 2 }, { attemptId: "live-1" }));
    await assert.rejects(f.call("settlement/cancel", { attemptId: "live-1", orderId: "order:wrong", lockVersion: 2 }), /ATTEMPT_MISMATCH/);
    await assert.rejects(f.call("settlement/cancel", { attemptId: "live-1", orderId: "order:live-1", lockVersion: 3 }), /ATTEMPT_MISMATCH/);
  }

  // 4. resumeAttempt on both Stripe and Authorize.net tombstones woken with dueAt clears dueAt and returns not-created.
  for (const provider of ["stripe", "authorize_net"]) {
    const f = makeRouteCtx({ provider });
    await f.seedKeys();
    const id = `tomb-resume-${provider}`;
    await f.call("settlement/cancel", { attemptId: id });
    const row = { ...f.rows.attempts.saved.get(id), dueAt: new Date(NOW).toISOString(), leaseUntil: NOW + 35_000, leaseOwner: "rec", attempts: 1 };
    f.rows.attempts.saved.set(id, row);
    const svc = provider === "stripe"
      ? createDirectService({ storage: f.storage, ring, keys: JSON.parse(await f.ctx.settings.get(PROVIDER_KEYS_SETTING)), stripe: createStripeClient(f.stripe.fetch, TEST_KEY), now: () => NOW })
      : createAnetService({ storage: f.storage, ring, keys: JSON.parse(await f.ctx.settings.get(PROVIDER_KEYS_SETTING)), anet: createAnetClient(f.anet.fetch, anetSecrets), now: () => NOW });
    const res = await svc.resumeAttempt(row);
    assert.deepEqual([res.outcome, res.more], ["not-created", false]);
    assert.equal(f.rows.attempts.saved.get(id).dueAt, null);
  }
});

test("Checkout session validation rejects null pricing lines without crashing", () => {
  const req = startInput().lock.payment;
  req.pricing = {
    version: "1",
    currency: "USD",
    lines: [null],
    shipping: { charge: { minor: "0", currency: "USD" } },
    tax: { minor: "0", currency: "USD" },
    total: { minor: "2500", currency: "USD" },
  };
  assert.throws(() => validatePaymentRequest(req), /invalid_pricing/);
});

// ---- D9: submit() displayedTotal & idempotencyKey verification -------------

test("D9: settlement/submit verifies displayedTotal and idempotencyKey strictly while preserving backwards compatibility", async () => {
  const f = makeRouteCtx({ provider: "authorize_net" });
  await f.seedKeys();

  // Start an AcceptUI attempt (total 2500 minor).
  const started = await f.call("settlement/start", { ...anetInput(), flow: "accept_ui" });
  assert.equal(started.outcome, "open");

  // Mismatched displayedTotal fails closed with ATTEMPT_MISMATCH and ZERO provider calls.
  for (const wrong of ["2499", "2501", "0"]) {
    await assert.rejects(
      f.call("settlement/submit", {
        attemptId: "attempt-1001",
        submissionId: "sub-mismatch",
        displayedTotal: wrong,
        idempotencyKey: "idem-mismatch",
        opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" },
      }),
      /ATTEMPT_MISMATCH/,
    );
  }
  assert.equal(f.anet.count("createTransactionRequest"), 0);

  // Malformed displayedTotal or idempotencyKey or non-plain prototype fails closed with BAD_REQUEST and ZERO provider calls.
  class BadInput {
    attemptId = "attempt-1001";
    submissionId = "sub-bad";
    opaqueData = { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" };
  }
  for (const bad of [
    new BadInput(),
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: 2500, opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "25.00", opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "02500", opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "-2500", opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "", opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: `2500${String.fromCharCode(10)}`, opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "2500", idempotencyKey: null, opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "2500", idempotencyKey: "   ", opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "2500", idempotencyKey: " lead", opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "2500", idempotencyKey: `k${String.fromCharCode(7)}`, opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "attempt-1001", submissionId: "sub-1", displayedTotal: "2500", idempotencyKey: "k".repeat(201), opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
    { attemptId: "a".repeat(501), submissionId: "sub-1", opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-1" } },
  ]) {
    await assert.rejects(f.call("settlement/submit", bad), /BAD_REQUEST/);
  }
  assert.equal(f.anet.count("createTransactionRequest"), 0);

  // Timeout keeps inFlightSubmission.idempotencyKey; replay matrix rejects changed/missing idempotencyKey or reused key on new submissionId.
  f.anet.before = r => { if (r.name === "createTransactionRequest") throw new Error("timeout"); };
  const timedOut = await f.call("settlement/submit", {
    attemptId: "attempt-1001",
    submissionId: "sub-tmo",
    displayedTotal: "2500",
    idempotencyKey: "idem-1",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-tmo" },
  });
  assert.deepEqual([timedOut.outcome, timedOut.reason], ["unknown", "payment_unclear"]);
  assert.equal(f.rows.attempts.saved.get("attempt-1001").inFlightSubmission.idempotencyKey, "idem-1");

  await assert.rejects(
    f.call("settlement/submit", {
      attemptId: "attempt-1001",
      submissionId: "sub-tmo",
      displayedTotal: "2500",
      idempotencyKey: "idem-different",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-tmo" },
    }),
    /REQUEST_CHANGED/,
  );
  await assert.rejects(
    f.call("settlement/submit", {
      attemptId: "attempt-1001",
      submissionId: "sub-tmo",
      displayedTotal: "2500",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-tmo" },
    }),
    /REQUEST_CHANGED/,
  );
  await assert.rejects(
    f.call("settlement/submit", {
      attemptId: "attempt-1001",
      submissionId: "sub-other",
      displayedTotal: "2500",
      idempotencyKey: "idem-1",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-tmo" },
    }),
    /REQUEST_CHANGED/,
  );
  const sameRetry = await f.call("settlement/submit", {
    attemptId: "attempt-1001",
    submissionId: "sub-tmo",
    displayedTotal: "2500",
    idempotencyKey: "idem-1",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-tmo" },
  });
  assert.deepEqual([sameRetry.outcome, sameRetry.reason], ["unknown", "payment_unclear"]);

  // Fresh attempt: exact displayedTotal + idempotencyKey approves (and 200-char start+submit works too); legacy omitted fields also works.
  f.anet.before = undefined;
  const longOk = "z".repeat(200);
  await f.call("settlement/start", { ...anetInput({ orderId: "order:ok-2" }, { attemptId: longOk }), flow: "accept_ui" });
  const paid = await f.call("settlement/submit", {
    attemptId: longOk,
    submissionId: "sub-ok-2",
    displayedTotal: "2500",
    idempotencyKey: "idem-ok-2",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-ok-2" },
  });
  assert.deepEqual([paid.outcome, paid.events[0].evidence.operationType], ["paid", "capture"]);

  // Check ordering: ALREADY_PAID > CANCELLED > ATTEMPT_MISMATCH; another account's row throws ACCOUNT_MISMATCH; accept_hosted throws BAD_REQUEST.
  f.rows.attempts.saved.set(longOk, { ...f.rows.attempts.saved.get(longOk), cancelRequested: true });
  await assert.rejects(f.call("settlement/submit", {
    attemptId: longOk, submissionId: "sub-post", displayedTotal: "9999",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "tok" },
  }), /ALREADY_PAID/);

  f.rows.attempts.saved.set("cancelled-open", { ...f.rows.attempts.saved.get(longOk), id: "cancelled-open", status: "open", paymentId: null, cancelRequested: true });
  await assert.rejects(f.call("settlement/submit", {
    attemptId: "cancelled-open", submissionId: "sub-can", displayedTotal: "9999",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "tok" },
  }), /CANCELLED/);

  f.rows.attempts.saved.set("other-acct", { ...f.rows.attempts.saved.get(longOk), id: "other-acct", merchantAccountId: "99999999", status: "open", cancelRequested: false });
  await assert.rejects(f.call("settlement/submit", {
    attemptId: "other-acct", submissionId: "sub-other-acct", displayedTotal: "9999",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "tok" },
  }), /ACCOUNT_MISMATCH/);

  await f.call("settlement/start", anetInput({ orderId: "order:hosted-bad" }, { attemptId: "hosted-bad" }));
  await assert.rejects(f.call("settlement/submit", {
    attemptId: "hosted-bad", submissionId: "sub-hosted", displayedTotal: "9999",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "tok" },
  }), /BAD_REQUEST/);

  // Post-claim race: pre-claim read shows clean open row, claim observes concurrent inFlightSubmission -> REQUEST_CHANGED.
  await f.call("settlement/start", { ...anetInput({ orderId: "order:race-sub" }, { attemptId: "race-sub" }), flow: "accept_ui" });
  const origUpdateIf = f.rows.attempts.rows.updateIf;
  let raced = false;
  f.rows.attempts.rows.updateIf = async (id, args) => {
    if (id === "race-sub" && !raced && args.delta) {
      raced = true;
      const cur = f.rows.attempts.saved.get(id);
      f.rows.attempts.saved.set(id, { ...cur, inFlightSubmission: { id: "sub-race", sentAt: new Date(NOW).toISOString(), idempotencyKey: "k-race" } });
    }
    return origUpdateIf(id, args);
  };
  await assert.rejects(f.call("settlement/submit", {
    attemptId: "race-sub", submissionId: "sub-race", displayedTotal: "2500", idempotencyKey: "k-other",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "tok" },
  }), /REQUEST_CHANGED/);
  await assert.rejects(f.call("settlement/submit", {
    attemptId: "race-sub", submissionId: "sub-race", displayedTotal: "2500",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "tok" },
  }), /REQUEST_CHANGED/);

  // Backwards compatibility: older caller omitting displayedTotal & idempotencyKey.
  await f.call("settlement/start", { ...anetInput({ orderId: "order:legacy-3" }, { attemptId: "attempt-1003" }), flow: "accept_ui" });
  const legacyPaid = await f.call("settlement/submit", {
    attemptId: "attempt-1003",
    submissionId: "sub-legacy-3",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-legacy-3" },
  });
  assert.equal(legacyPaid.outcome, "paid");
});
