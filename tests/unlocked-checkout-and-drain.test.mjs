import assert from "node:assert/strict";
import test from "node:test";
import { createAnetClient, createAnetService, extractPublicClientKey } from "../src/direct/anet.ts";
import {
  anetBinding, keyBinding, MAX_DRAINING_KEYS, PROVIDER_KEYS_SETTING, readProviderKeys, serializeProviderKeys,
} from "../src/direct/keys.ts";
import { directScreen } from "../src/direct/screen.ts";
import { createDirectService } from "../src/direct/service.ts";
import { createStripeClient } from "../src/direct/stripe.ts";
import { reconcile } from "../src/direct/reconcile.ts";
import { createBudget } from "../src/direct/budget.ts";
import { meterService, withBridgeBudget } from "./helpers/bridge-meter.mjs";
import { fakeCursors, fakeRows } from "./helpers/fake-rows.mjs";
import { anetInput, fakeAnet, LOGIN, MERCHANT, OTHER_MERCHANT, SIGNATURE_KEY, TRANSACTION_KEY } from "./helpers/fake-anet.ts";
import { ACCOUNT, fakeStripe, joined, OTHER_ACCOUNT, OTHER_TEST_KEY, startInput, stripeEvent, TEST_KEY } from "./helpers/fake-stripe.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const ring = { activeKid: "v1", keys: { v1: "42".repeat(32) } };
const anetSecrets = { apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY };

function memorySettings(initial = null) {
  let entry = initial === null ? null : { value: initial, revision: "r1" };
  let rev = initial === null ? 0 : 1;
  return {
    get raw() { return entry; },
    async getVersioned(name) { assert.equal(name, PROVIDER_KEYS_SETTING); return entry ? { ...entry } : null; },
    async get(name) { return name === "host_proof_key" ? JSON.stringify(ring) : entry?.value ?? null; },
    async compareAndSet(name, expected, value) {
      assert.equal(name, PROVIDER_KEYS_SETTING);
      if ((entry?.revision ?? null) !== expected) return { applied: false };
      entry = { value, revision: `r${++rev}` };
      return { applied: true };
    },
    async compareAndDelete(name, expected) {
      assert.equal(name, PROVIDER_KEYS_SETTING);
      if ((entry?.revision ?? null) !== expected) return { applied: false };
      entry = null;
      return { applied: true };
    },
  };
}

function makeStripeFixture() {
  const at = { now: NOW };
  const stripe = fakeStripe(() => at.now);
  const origFetch = stripe.fetch;
  const expired = new Set();
  stripe.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const expireMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname);
    if (expireMatch && (init.method ?? "GET") === "POST") {
      stripe.requests.push({ method: "POST", path: url.pathname, query: url.searchParams, form: new URLSearchParams(), headers: new Headers(init.headers), redirect: init.redirect });
      const early = await stripe.before?.(stripe.requests.at(-1));
      if (early) return early;
      const session = stripe.sessions.get(expireMatch[1]);
      if (!session) return Response.json({ error: { code: "resource_missing" } }, { status: 404 });
      if (session.status !== "open") return Response.json({ error: { code: "checkout_session_not_open" } }, { status: 400 });
      Object.assign(session, { status: "expired", url: null });
      expired.add(session.id);
      return Response.json(session);
    }
    return origFetch(input, init);
  };
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  let owners = 0;
  const service = meterService(
    ({ storage: meteredStorage, fetch: meteredFetch }) => createDirectService({
      storage: meteredStorage, ring, now: () => at.now, newId: () => `w-${++owners}`, stripe: createStripeClient(meteredFetch, TEST_KEY),
      keys: { provider: "stripe", key: TEST_KEY, mode: "test", accountId: ACCOUNT, ready: true, webhook: null, binding: "" },
    }),
    { storage, fetch: stripe.fetch },
  );
  return { at, stripe, expired, rows, storage, service, saved: k => [...rows[k].saved.values()] };
}

function makeAnetFixture({ clientKey = "demo-public-client-key-01" } = {}) {
  const at = { now: NOW };
  const anet = fakeAnet(() => at.now);
  anet.publicClientKey = clientKey;
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  let savedClientKey = null;
  let owners = 0;
  const make = (keysOverride = {}) => meterService(
    ({ storage: meteredStorage, fetch: meteredFetch }) => createAnetService({
      storage: meteredStorage, ring, now: () => at.now, newId: () => `w-${++owners}`, anet: createAnetClient(meteredFetch, { mode: "test", ...anetSecrets }),
      keys: { provider: "authorize_net", mode: "test", merchantId: MERCHANT, ...anetSecrets, ready: true, webhook: null, binding: "", clientKey, ...keysOverride },
      onSaveClientKey: async k => { savedClientKey = k; },
    }),
    { storage, fetch: anet.fetch },
  );
  return { at, anet, rows, storage, make, service: make(), savedClientKey: () => savedClientKey, saved: k => [...rows[k].saved.values()] };
}

// ---- D5: Stripe 0s settlement/cancel --------------------------------------

test("D5: Stripe cancel CAS-fences, expires open session with no card try, and re-reads terminal unpaid in 0s", async () => {
  const f = makeStripeFixture();
  await f.service.start(startInput());
  const cancelled = await f.service.cancel("attempt-1001");
  assert.deepEqual([cancelled.outcome, cancelled.cancelOutcome, f.saved("attempts")[0].cancelRequested, f.saved("attempts")[0].status], ["expired-unpaid", "expired-unpaid", true, "expired"]);
  assert.equal(f.expired.size, 1);
  // Idempotent repeat does not re-expire.
  const again = await f.service.cancel("attempt-1001");
  assert.deepEqual([again.outcome, again.cancelOutcome], ["expired-unpaid", "expired-unpaid"]);
  assert.equal(f.stripe.count("POST", `/v1/checkout/sessions/${f.saved("attempts")[0].sessionId}/expire`), 1);
});

test("D5: Stripe cancel refuses to expire processing or requires_action PaymentIntents and stays in_flight", async () => {
  for (const intentStatus of ["processing", "requires_action"]) {
    const f = makeStripeFixture();
    await f.service.start(startInput());
    const session = [...f.stripe.sessions.values()][0];
    const intent = { object: "payment_intent", id: "pi_inflight_1", status: intentStatus, currency: "usd", amount: 2500, latest_charge: null };
    f.stripe.intents.set(intent.id, intent);
    session.payment_intent = intent.id;
    const answer = await f.service.cancel("attempt-1001");
    assert.deepEqual([answer.outcome, answer.cancelOutcome, answer.reason], ["unknown", "in_flight", "payment_in_flight"], intentStatus);
    assert.equal(f.expired.size, 0, `${intentStatus} must never call /expire`);
    assert.equal(f.saved("attempts")[0].cancelRequested, true);
  }
});

test("D5: Stripe cancel on already-succeeded session returns paid-observed with signed capture proof", async () => {
  const f = makeStripeFixture();
  await f.service.start(startInput());
  f.stripe.pay();
  const answer = await f.service.cancel("attempt-1001");
  assert.deepEqual([answer.outcome, answer.cancelOutcome, answer.events.length], ["paid", "paid-observed", 1]);
  assert.equal(answer.events[0].evidence.operationType, "capture");
  assert.equal(f.expired.size, 0);
});

test("D5: Stripe cancel before send marks not-created and blocks obtainSession re-mint", async () => {
  const f = makeStripeFixture();
  f.stripe.before = () => { throw new Error("network down"); };
  await f.service.start(startInput());
  // Simulate attempt with cancelRequested=true before any session was created/sent.
  Object.assign(f.rows.attempts.saved.get("attempt-1001"), { sentAt: null, sessionId: null, status: "creating" });
  const answer = await f.service.cancel("attempt-1001");
  assert.deepEqual([answer.outcome, answer.cancelOutcome, f.saved("attempts")[0].cancelRequested], ["not-created", "not-created", true]);
  f.stripe.before = undefined;
  const retryStart = await f.service.start(startInput());
  assert.equal(retryStart.outcome, "not-created");
  assert.equal(f.stripe.sessions.size, 0);
});

// ---- D6 & D7: Authorize.net AcceptUI.js discovery, submit, 0s cancel, legacy drain ----

test("D6: Authorize.net start lazily backfills publicClientKey without altering binding hash", async () => {
  const f = makeAnetFixture({ clientKey: null });
  f.anet.publicClientKey = "discovered-client-key-99";
  assert.equal(extractPublicClientKey({ publicClientKey: "  abc  " }), "abc");
  // AcceptUI.js opt-in returns `acceptUi` with zero hosted form tokens.
  const svc = f.make({ clientKey: undefined });
  const answer = await svc.start({ ...anetInput(), flow: "accept_ui" });
  assert.equal(answer.acceptUi?.clientKey, "discovered-client-key-99");
  assert.equal(f.savedClientKey(), "discovered-client-key-99");
  const facts = { provider: "authorize_net", mode: "test", merchantId: MERCHANT, ...anetSecrets };
  const baseBinding = await anetBinding(facts);
  const withClient = { ...facts, clientKey: "discovered-client-key-99", binding: baseBinding, ready: true, webhook: null };
  const parsed = await readProviderKeys(memorySettings(JSON.stringify(withClient)));
  assert.equal(parsed.state, "saved");
  assert.equal(parsed.keys.clientKey, "discovered-client-key-99");
});

test("D7: AcceptUI.js submit supports approved capture, decline retry (duplicateWindow=0), fraud hold lock, and timeout lease", async () => {
  // Approved (responseCode 1)
  const ok = makeAnetFixture();
  await ok.service.start({ ...anetInput(), flow: "accept_ui" });
  const paid = await ok.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-1",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-1" },
  });
  assert.deepEqual([paid.outcome, paid.events[0].evidence.operationType, ok.saved("attempts")[0].inFlightSubmission], ["paid", "capture", null]);
  const reqBody = ok.anet.requests.find(r => r.name === "createTransactionRequest").body;
  assert.equal(reqBody.transactionRequest.transactionSettings.setting[0].settingName, "duplicateWindow");
  assert.equal(reqBody.transactionRequest.transactionSettings.setting[0].settingValue, "0");

  // Declined (responseCode 2) clears lease & stays open for immediate retry
  const dec = makeAnetFixture();
  await dec.service.start({ ...anetInput(), flow: "accept_ui" });
  dec.anet.nextChargeOutcome = "declined";
  const declined = await dec.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-d1",
    opaqueData: { dataDescriptor: "COMMON.APPLE.INAPP.PAYMENT", dataValue: "opaque-token-2" },
  });
  assert.deepEqual([declined.outcome, declined.reason, dec.saved("attempts")[0].inFlightSubmission], ["open", "declined", null]);
  dec.anet.nextChargeOutcome = "approved";
  const retried = await dec.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-d2",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-3" },
  });
  assert.equal(retried.outcome, "paid");

  // Fraud hold (responseCode 4) locks attempt until approved
  const hld = makeAnetFixture();
  await hld.service.start({ ...anetInput(), flow: "accept_ui" });
  hld.anet.nextChargeOutcome = "held";
  const held = await hld.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-h1",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-4" },
  });
  assert.deepEqual([held.outcome, held.reason], ["unknown", "held_for_review"]);
  const blockedCancel = await hld.service.cancel("attempt-1001");
  assert.deepEqual([blockedCancel.outcome, blockedCancel.cancelOutcome], ["unknown", "in_flight"]);

  // Timeout keeps inFlightSubmission lease until 3-list reconciliation clears it
  const tmo = makeAnetFixture();
  await tmo.service.start({ ...anetInput(), flow: "accept_ui" });
  tmo.anet.before = r => { if (r.name === "createTransactionRequest") throw new Error("timeout"); };
  const unclear = await tmo.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-t1",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-5" },
  });
  assert.deepEqual([unclear.outcome, unclear.reason, tmo.saved("attempts")[0].inFlightSubmission?.id], ["unknown", "payment_unclear", "sub-t1"]);
  // Second submit while lease is active is blocked without calling provider.
  const second = await tmo.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-t2",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-6" },
  });
  assert.equal(second.reason, "payment_in_flight");
  // Immediate verify with 3 empty complete lists BEFORE the safe settlement boundary MUST keep lease & held lock!
  tmo.anet.before = undefined;
  const earlyVerify = await tmo.service.verify("attempt-1001");
  assert.deepEqual(
    [earlyVerify.outcome, earlyVerify.reason, tmo.saved("attempts")[0].status, tmo.saved("attempts")[0].inFlightSubmission?.id],
    ["unknown", "payment_unclear", "held", "sub-t1"],
  );
  // Second submit stays blocked even after the premature empty scan.
  const secondAfterVerify = await tmo.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-t3",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-7" },
  });
  assert.equal(secondAfterVerify.reason, "payment_in_flight");
  assert.equal(tmo.anet.count("createTransactionRequest"), 1, "must never resend createTransactionRequest before settlement boundary");
  // Instant cancel is also blocked while submission lease is active (and sets cancelRequested fence).
  assert.equal((await tmo.service.cancel("attempt-1001")).cancelOutcome, "in_flight");
  await assert.rejects(
    tmo.service.submit({
      attemptId: "attempt-1001", submissionId: "sub-t4",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-7b" },
    }),
    { code: "CANCELLED" },
  );
  // After safe settlement boundary + clean 3-list scan, lease clears and attempt expires unpaid.
  tmo.at.now += 37 * MINUTE;
  const cleared = await tmo.service.verify("attempt-1001");
  assert.deepEqual([cleared.outcome, tmo.saved("attempts")[0].inFlightSubmission], ["expired-unpaid", null]);

  // Late submission right before expiry still waits at least settle-margin (300s) past sentAt.
  const late = makeAnetFixture();
  await late.service.start({ ...anetInput(), flow: "accept_ui" });
  late.at.now += 1844 * 1000;
  late.anet.before = r => { if (r.name === "createTransactionRequest") throw new Error("timeout"); };
  await late.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-late-1",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-8" },
  });
  late.anet.before = undefined;
  late.at.now += 299 * 1000;
  const stillLocked = await late.service.verify("attempt-1001");
  assert.deepEqual([stillLocked.outcome, late.saved("attempts")[0].status, late.saved("attempts")[0].inFlightSubmission?.id], ["unknown", "held", "sub-late-1"]);
  late.at.now += 2000;
  const released = await late.service.verify("attempt-1001");
  assert.deepEqual([released.outcome, late.saved("attempts")[0].inFlightSubmission], ["expired-unpaid", null]);
});

test("D7/D8/D16: AcceptUI.js cancels in 0s; pre-upgrade legacy Accept Hosted enforces 20m drain with zero void/refund", async () => {
  // AcceptUI.js 0s cancel
  const ui = makeAnetFixture();
  await ui.service.start({ ...anetInput(), flow: "accept_ui" });
  const uiCancel = await ui.service.cancel("attempt-1001");
  assert.deepEqual([uiCancel.outcome, uiCancel.cancelOutcome, ui.saved("attempts")[0].status], ["expired-unpaid", "expired-unpaid", "expired"]);
  const uiCancelAgain = await ui.service.cancel("attempt-1001");
  assert.deepEqual([uiCancelAgain.outcome, uiCancelAgain.cancelOutcome, uiCancelAgain.more], ["expired-unpaid", "expired-unpaid", false]);
  assert.equal(ui.anet.count("createTransactionRequest"), 0);

  // Released v0.7.0 consumer omitting `flow` keeps Accept Hosted `{ formToken, hostedUrl }`!
  const v7 = makeAnetFixture();
  const v7Start = await v7.service.start(anetInput());
  assert.ok(v7Start.formToken);
  assert.equal(v7Start.hostedUrl, "https://test.authorize.net/payment/payment");
  assert.equal(v7Start.acceptUi, null);
  assert.equal(v7.saved("attempts")[0].flow, "accept_hosted");

  // Pre-upgrade legacy Accept Hosted record (no `flow`, `sessionUrl` set)
  const leg = makeAnetFixture();
  await leg.service.start(anetInput());
  const row = leg.rows.attempts.saved.get("attempt-1001");
  Object.assign(row, {
    flow: undefined,
    sessionId: "legacy-token-1234",
    sessionUrl: "https://test.authorize.net/payment/payment",
    sessionCreatedAt: Math.floor(NOW / 1000),
    sessionExpiresAt: Math.floor(NOW / 1000) + 900,
    requestExpiresAt: Math.floor(NOW / 1000) + 900,
  });
  // Revisiting start returns existing token WITHOUT minting a replacement.
  const revisit = await leg.service.start(anetInput());
  assert.equal(revisit.formToken, "legacy-token-1234");
  assert.equal(leg.anet.count("getHostedPaymentPageRequest"), 1);
  // Cancel before 20m (900 + 300 = 1200s) refuses with PAYMENT_HELD.
  const early = await leg.service.cancel("attempt-1001");
  assert.deepEqual([early.cancelOutcome, early.reason], ["held", "PAYMENT_HELD"]);
  assert.ok(early.earliestVerificationAt);
  // After 20m + clean 3-list scan, releases as expired-unpaid with zero void/refund calls.
  leg.at.now += 21 * MINUTE;
  const drained = await leg.service.cancel("attempt-1001");
  assert.deepEqual([drained.outcome, drained.cancelOutcome], ["expired-unpaid", "expired-unpaid"]);
  assert.equal(leg.anet.count("createTransactionRequest"), 0);
});

// ---- D18: Drain-on-Switch Key Retention -----------------------------------

test("D18: envelope reads legacy flat keys, caps draining at 4, rejects tampered extra keys, and promotes reconnected draining account", async () => {
  const s1 = { provider: "stripe", key: TEST_KEY, mode: "test", accountId: ACCOUNT, ready: true, webhook: null, binding: await keyBinding(TEST_KEY, ACCOUNT) };
  const s2 = { provider: "stripe", key: OTHER_TEST_KEY, mode: "test", accountId: OTHER_ACCOUNT, ready: true, webhook: null, binding: await keyBinding(OTHER_TEST_KEY, OTHER_ACCOUNT) };
  // Legacy flat format -> draining: []
  const legacyParsed = await readProviderKeys(memorySettings(JSON.stringify(s1)));
  assert.deepEqual([legacyParsed.state, legacyParsed.active.accountId, legacyParsed.draining.length], ["saved", ACCOUNT, 0]);
  // Tampered extra top-level key fails closed
  const tampered = await readProviderKeys(memorySettings(JSON.stringify({ active: s1, draining: [], extra: 1 })));
  assert.equal(tampered.state, "invalid");
  // Max 4 draining cap & dedupe
  const many = [s2, s2, s2, s2, s2, { ...s2, binding: s2.binding }];
  const parsed = await readProviderKeys(memorySettings(serializeProviderKeys(s1, many)));
  assert.ok(parsed.draining.length <= MAX_DRAINING_KEYS);
  assert.equal(parsed.draining.length, 1);
  // Zero active with draining returns `draining` state
  const onlyDrain = await readProviderKeys(memorySettings(serializeProviderKeys(null, [s1])));
  assert.deepEqual([onlyDrain.state, onlyDrain.active, onlyDrain.draining.length], ["draining", null, 1]);
});

test("D18: switching provider retains outgoing key with open work, auto-retires when empty, and renders Remove draining key override", async () => {
  const stripe = fakeStripe(() => NOW);
  const anet = fakeAnet(() => NOW);
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const settings = memorySettings();
  const ctx = {
    settings,
    storage,
    site: { url: "https://shop.example" },
    http: {
      fetch: (url, init) => String(url).includes("api.stripe.com") ? stripe.fetch(url, init) : anet.fetch(url, init),
    },
  };

  // Connect Stripe first & leave one open attempt for Stripe account.
  await withBridgeBudget(ctx, mCtx => directScreen(mCtx, { type: "form_submit", action_id: "save_stripe_key", values: { stripeKey: TEST_KEY } }));
  const stripeKey = (await readProviderKeys(settings)).active;
  const stripeSvc = meterService(
    ({ storage: meteredStorage, fetch: meteredFetch }) => createDirectService({ storage: meteredStorage, ring, now: () => NOW, keys: stripeKey, stripe: createStripeClient(meteredFetch, TEST_KEY) }),
    { storage, fetch: stripe.fetch },
  );
  await stripeSvc.start(startInput());

  // Switch straight to Authorize.net -> outgoing Stripe key moves into `draining` and webhook is preserved!
  const screenAfterSwitch = await withBridgeBudget(ctx, mCtx => directScreen(mCtx, {
    type: "form_submit", action_id: "save_authorize_net",
    values: { mode: "test", ...anetSecrets },
  }));
  const afterSwitch = await readProviderKeys(settings);
  assert.deepEqual([afterSwitch.state, afterSwitch.active.provider, afterSwitch.draining.length, afterSwitch.draining[0].provider], ["saved", "authorize_net", 1, "stripe"]);
  assert.equal(stripe.webhooks.length, 1, "outgoing webhook must be preserved while draining");
  const json = JSON.stringify(screenAfterSwitch);
  assert.ok(json.includes("Draining outgoing key: stripe (acct_demo001, test)"));
  assert.ok(json.includes("Remove draining key"));
  assert.equal(json.includes(TEST_KEY), false, "zero secrets in draining UI");

  // Reconcile routes draining Stripe attempt using the draining Stripe key.
  const retired = [];
  const budget = createBudget();
  await reconcile({
    budget, storage: budget.storage(storage), fetch: budget.fetch(ctx.http.fetch), ring,
    keys: afterSwitch.active, draining: afterSwitch.draining,
    retireDraining: async k => { retired.push(k); },
    siteUrl: ctx.site.url, now: () => NOW, saveWebhook: async () => true,
  });
  assert.equal(retired.length, 0, "still open work -> must not retire");

  // Explicit Remove draining key override removes it & deletes its webhook.
  const prefix = afterSwitch.draining[0].binding.slice(0, 16);
  await withBridgeBudget(ctx, mCtx => directScreen(mCtx, { type: "block_action", action_id: `remove_draining:${prefix}` }));
  const afterRemove = await readProviderKeys(settings);
  assert.equal(afterRemove.draining.length, 0);
  assert.equal(stripe.webhooks.length, 0);

  // Reconcile auto-retires a draining key once open rows drop to zero.
  rows.attempts.saved.clear();
  const retired2 = [];
  await reconcile({
    budget: createBudget(), storage: createBudget().storage(storage), fetch: createBudget().fetch(ctx.http.fetch), ring,
    keys: afterSwitch.active, draining: afterSwitch.draining,
    retireDraining: async k => { retired2.push(k); },
    siteUrl: ctx.site.url, now: () => NOW, saveWebhook: async () => true,
  });
  assert.equal(retired2.length, 1);

  // Sanity: Stripe event verification unused import avoided cleanly.
  assert.ok(stripeEvent("checkout.session.expired", { id: "cs_x" }));
});

// ---- Regression proofs for review findings (reconcile w/ active=null, overflow refusal, truncated scan, cancelled lost-create) ----

test("D18 regression: reconcile drains retained accounts even when active is null", async () => {
  const stripe = fakeStripe(() => NOW);
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const sKey = { provider: "stripe", key: TEST_KEY, mode: "test", accountId: ACCOUNT, ready: true, webhook: null, binding: await keyBinding(TEST_KEY, ACCOUNT) };
  const svc = createDirectService({ storage, ring, now: () => NOW, keys: sKey, stripe: createStripeClient(stripe.fetch, TEST_KEY) });
  await svc.start(startInput());
  stripe.pay();
  // Force attempt due now while active === null (store disconnected with draining key retained).
  Object.assign(rows.attempts.saved.get("attempt-1001"), { dueAt: new Date(NOW).toISOString() });
  const retired = [];
  const res = await reconcile({
    budget: createBudget(), storage: createBudget().storage(storage), fetch: createBudget().fetch(stripe.fetch), ring,
    keys: null, draining: [sKey], retireDraining: async k => { retired.push(k); },
    siteUrl: "https://shop.example", now: () => NOW, saveWebhook: async () => true,
  });
  assert.equal(res.summary.attempts, 1, "draining attempt must be processed even when active is null");
  assert.equal(rows.attempts.saved.get("attempt-1001").status, "paid");
  assert.ok(res.proofs.length >= 1, "signed capture proof must be emitted");
  assert.equal(retired.length, 0, "unacked ledger proof keeps key retained");
});

test("D18 regression: 5th draining account is refused before dropping any retained key or webhook", async () => {
  const stripe = fakeStripe(() => NOW);
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const mk = async (n) => {
    const key = joined("sk", "test", `drain000${n}`);
    const accountId = `acct_drain00${n}`;
    stripe.accounts.set(key, { object: "account", id: accountId, charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { card_payments: "active" }, requirements: { currently_due: [], past_due: [], disabled_reason: null } });
    return { provider: "stripe", key, mode: "test", accountId, ready: true, webhook: null, binding: await keyBinding(key, accountId) };
  };
  const [k1, k2, k3, k4, k5, k6] = await Promise.all([1, 2, 3, 4, 5, 6].map(mk));
  const settings = memorySettings(serializeProviderKeys(k5, [k1, k2, k3, k4]));
  // Give k5 an open attempt so switching to k6 would require retaining a 5th draining key.
  const svc5 = createDirectService({ storage, ring, now: () => NOW, keys: k5, stripe: createStripeClient(stripe.fetch, k5.key) });
  await svc5.start(startInput({ merchantAccountId: k5.accountId }));
  const ctx = { settings, storage, site: { url: "https://shop.example" }, http: { fetch: stripe.fetch } };
  const screen = await withBridgeBudget(ctx, mCtx => directScreen(mCtx, { type: "form_submit", action_id: "save_stripe_key", values: { stripeKey: k6.key } }));
  assert.match(JSON.stringify(screen), /Too many draining accounts/);
  const after = await readProviderKeys(settings);
  assert.equal(after.active.accountId, k5.accountId, "active must stay k5");
  assert.equal(after.draining.length, 4, "all 4 previously draining keys preserved");
});

test("D18 regression: truncated unfinishedWorkFor scan fails closed as unfinished", async () => {
  const { unfinishedWorkFor } = await import("../src/direct/ledger.ts");
  let page = 0;
  const fakeTable = {
    async query() {
      page += 1;
      return {
        items: [{ data: { provider: "stripe", merchantAccountId: "acct_other", mode: "test" } }],
        cursor: `next-${page}`,
      };
    },
  };
  const result = await unfinishedWorkFor(
    { attempts: fakeTable, operations: fakeTable, ledger: fakeTable },
    { provider: "stripe", merchantAccountId: "acct_target", mode: "test" },
  );
  assert.equal(result, true, "remaining cursor past bounded scan must return true");
});

test("D5 regression: cancelled lost-create Stripe attempt recovers read-only via findSession without re-minting", async () => {
  const f = makeStripeFixture();
  // First create succeeds on Stripe's side, then response is lost!
  f.stripe.after = req => {
    if (req.method === "POST" && req.path === "/v1/checkout/sessions") {
      f.stripe.after = undefined;
      throw new Error("connection dropped");
    }
  };
  await f.service.start(startInput());
  assert.equal(f.stripe.sessions.size, 1);
  assert.equal(f.saved("attempts")[0].sessionId, null);
  assert.ok(f.saved("attempts")[0].sentAt);
  // Cancel marks cancelRequested=true AND keeps status="creating" (NOT stuck "held").
  const cancelled = await f.service.cancel("attempt-1001");
  assert.deepEqual([cancelled.cancelOutcome, f.saved("attempts")[0].status, f.saved("attempts")[0].cancelRequested], ["in_flight", "creating", true]);
  // Subsequent verify recovers the original session read-only WITHOUT calling POST /v1/checkout/sessions again!
  const createsBefore = f.stripe.count("POST", "/v1/checkout/sessions");
  const recovered = await f.service.verify("attempt-1001");
  assert.equal(f.stripe.count("POST", "/v1/checkout/sessions"), createsBefore, "must NEVER re-mint after cancel");
  assert.equal(recovered.outcome, "open");
  assert.ok(f.saved("attempts")[0].sessionId);
  // Now cancel completes cleanly in 0s!
  const done = await f.service.cancel("attempt-1001");
  assert.equal(done.cancelOutcome, "expired-unpaid");
});

test("D18 regression: promoting a draining Stripe account preserves its pasted webhook secret", async () => {
  const stripe = fakeStripe(() => NOW);
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const settings = memorySettings();
  const pastedSecret = joined("whsec", "localhostdrain01");
  const ctx = { settings, storage, site: { url: "http://localhost:4321" }, http: { fetch: stripe.fetch } };

  // Connect on localhost with a pasted webhook secret, leave an open attempt, then disconnect so the key drains.
  await withBridgeBudget(ctx, mCtx => directScreen(mCtx, { type: "form_submit", action_id: "save_stripe_key", values: { stripeKey: TEST_KEY, webhookSecret: pastedSecret } }));
  const initial = await readProviderKeys(settings);
  assert.deepEqual(initial.active.webhook, { secret: pastedSecret, endpointId: null, url: null });
  const svc = createDirectService({ storage, ring, now: () => NOW, keys: initial.active, stripe: createStripeClient(stripe.fetch, TEST_KEY) });
  await svc.start(startInput());
  await withBridgeBudget(ctx, mCtx => directScreen(mCtx, { type: "block_action", action_id: "disconnect_stripe_anyway" }));
  const draining = await readProviderKeys(settings);
  assert.deepEqual([draining.state, draining.active, draining.draining.length], ["draining", null, 1]);
  assert.equal(draining.draining[0].webhook.secret, pastedSecret);

  // Reconnect the same key WITHOUT repasting the optional secret: promotion must keep the retained webhook secret!
  await withBridgeBudget(ctx, mCtx => directScreen(mCtx, { type: "form_submit", action_id: "save_stripe_key", values: { stripeKey: TEST_KEY } }));
  const promoted = await readProviderKeys(settings);
  assert.deepEqual([promoted.state, promoted.draining.length], ["saved", 0]);
  assert.deepEqual(promoted.active.webhook, { secret: pastedSecret, endpointId: null, url: null });
});

test("D7 regression: AcceptUI submit refuses new charges when keys.ready is false while keeping read-only recovery", async () => {
  const f = makeAnetFixture();
  await f.service.start({ ...anetInput(), flow: "accept_ui" });
  const notReady = f.make({ ready: false });
  await assert.rejects(
    notReady.submit({
      attemptId: "attempt-1001", submissionId: "sub-not-ready",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-nr" },
    }),
    { code: "ACCOUNT_NOT_READY" },
  );
  assert.equal(f.anet.count("createTransactionRequest"), 0);
  assert.equal(f.saved("attempts")[0].inFlightSubmission ?? null, null);

  // Earlier in-flight submission still reports read-only recovery even after ready flips false.
  f.anet.before = r => { if (r.name === "createTransactionRequest") throw new Error("timeout"); };
  await f.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-before-test-mode",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-prior" },
  });
  const recovered = await notReady.submit({
    attemptId: "attempt-1001", submissionId: "sub-before-test-mode",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-prior" },
  });
  assert.deepEqual([recovered.outcome, recovered.reason], ["unknown", "payment_unclear"]);
  assert.equal(f.anet.count("createTransactionRequest"), 1);
});

test("D18 regression: incomplete lookup past settlement horizon keeps unresolved AcceptUI submission scheduled for key retention", async () => {
  const { unfinishedWorkFor } = await import("../src/direct/ledger.ts");
  const f = makeAnetFixture();
  await f.service.start({ ...anetInput(), flow: "accept_ui" });
  f.anet.before = r => { if (r.name === "createTransactionRequest") throw new Error("timeout"); };
  await f.service.submit({
    attemptId: "attempt-1001", submissionId: "sub-review-keep",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token-rk" },
  });
  f.anet.before = undefined;
  // Advance past settlement horizon and force >30d batch window so lookup returns complete: false with zero matches.
  f.at.now += 32 * 24 * 60 * MINUTE;
  const checked = await f.service.verify("attempt-1001");
  const saved = f.saved("attempts")[0];
  assert.deepEqual([checked.outcome, saved.status, saved.inFlightSubmission?.id], ["review", "review", "sub-review-keep"]);
  assert.ok(typeof saved.dueAt === "string" && saved.dueAt <= "9999", `dueAt must stay scheduled, got ${String(saved.dueAt)}`);
  const stillUnfinished = await unfinishedWorkFor(
    { attempts: f.storage.attempts, operations: f.storage.operations, ledger: f.storage.ledger },
    { provider: "authorize_net", merchantAccountId: MERCHANT, mode: "test" },
  );
  assert.equal(stillUnfinished, true, "unresolved review submission must retain its account key");
});
