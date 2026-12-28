import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { isEncryptedPluginSetting } from "emdash";
import { verifyFinancialEvent } from "../src/direct/evidence.js";
import type { StripeKeys } from "../src/direct/keys.js";
import type { AttemptResult, ReversalResult, SignedEvent } from "../src/direct/service.js";
import { countBridgeCalls, directHost, proofRing, SAVED_SECRET, WEBHOOK_URL, type DirectHost, type RouteAnswer } from "./helpers/direct-host.js";
import {
  ACCOUNT, fakeStripe, finishedAccount, LIVE_KEY, lock, OTHER_ACCOUNT, OTHER_TEST_KEY, PASTED_SECRET, RESTRICTED_KEY,
  startInput, stripeEvent, stripeSignature, TEST_KEY,
} from "./helpers/fake-stripe.js";

// The built plugin in EmDash's real sandbox, on local D1, behind EmDash's real
// auth middleware and dispatch (helpers/direct-host.ts says what stands in).

const hosts: DirectHost[] = [];
async function store(options?: Parameters<typeof directHost>[0]) {
  const host = await directHost(options);
  hosts.push(host);
  return host;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0).reverse()) await host.dispose();
});
/** Prints one line of the trace the pull request quotes. No key, secret or signature is ever passed in. */
const trace = (item: string, line: string) => console.log(`[${item}] ${line}`);

type WebhookAnswer = { eventId: string; type: string; handled: boolean; result: AttemptResult | null };
async function deliver(host: DirectHost, event: object, secret = SAVED_SECRET, at?: number): Promise<RouteAnswer<WebhookAnswer>> {
  // Odd spacing and a non-ASCII character: only the untouched bytes have this signature.
  const payload = new TextEncoder().encode(`${JSON.stringify(event, null, 3)}\n é`.replace("\n é", "\n "));
  return host.trusted("settlement/webhook", payload, { "stripe-signature": await stripeSignature(payload, secret, at) });
}
async function assertProofs(events: SignedEvent[]) {
  const ring = await proofRing();
  for (const { evidence, proof } of events) {
    assert.equal(Object.keys(evidence).length, 10);
    assert.equal(await verifyFinancialEvent(evidence, proof, ring), true);
    assert.equal(await verifyFinancialEvent({ ...evidence, amountMinor: evidence.amountMinor + 1 }, proof, ring), false);
  }
}
const kinds = (events: SignedEvent[]) => events.map(event => event.evidence.operationType);
async function paidOrder(host: DirectHost) {
  await host.call("settlement/start", startInput());
  const paymentId = host.stripe.pay();
  return { paymentId, paid: await host.call<AttemptResult>("settlement/verify", { attemptId: "attempt-1001" }) };
}

test("only the store's own code reaches a settlement route: everyone else causes no Stripe call and no write", async () => {
  const host = await store();
  await host.connect();
  await paidOrder(host);
  const before = await host.rows();
  const ledgerId = before.ledger[0].id;
  host.stripe.requests.length = 0;

  const event = stripeEvent("checkout.session.completed", host.stripe.session());
  const payload = JSON.stringify(event);
  const signature = { "stripe-signature": await stripeSignature(payload, SAVED_SECRET) };
  // Each request is one that works for the store itself.
  const routes: Array<[string, object | string, Record<string, string>]> = [
    ["settlement/start", startInput({ orderId: "order:1002" }, { attemptId: "attempt-1002" }), {}],
    ["settlement/verify", { attemptId: "attempt-1001" }, {}],
    ["settlement/webhook", payload, signature],
    ["settlement/reverse", { commandId: "refund-1", attemptId: "attempt-1001", amountMinor: 2500 }, {}],
    ["settlement/ack", { ledgerIds: [ledgerId] }, {}],
  ];
  const admin = await host.signIn("owner@example.test", 50);
  const callers: Array<[string, Record<string, string>, number, string]> = [
    ["anonymous HTTP", {}, 401, "UNAUTHORIZED"],
    ["anonymous HTTP, unknown API token", { Authorization: "Bearer ec_pat_unknown" }, 401, "INVALID_TOKEN"],
    ["Editor, signed in", await host.signIn("packer@example.test", 40), 403, "FORBIDDEN"],
    ["API token without admin scope", await host.apiToken(admin, ["content:read"]), 403, "INSUFFICIENT_SCOPE"],
    ["Administrator, signed in", admin, 400, "ROUTE_ERROR"],
    ["Administrator's API token, admin scope", await host.apiToken(admin, ["admin"]), 400, "ROUTE_ERROR"],
  ];
  for (const [who, headers, status, code] of callers) {
    const bridge = countBridgeCalls();
    for (const [route, body, extra] of routes) {
      const answer = await host.http("POST", `/plugins/${host.pluginId}/${route}`, body, { ...extra, ...headers });
      assert.deepEqual([answer.status, answer.body.error?.code], [status, code], `${who} ${route}: ${JSON.stringify(answer.body)}`);
      // EmDash lets an Administrator into a private route; the route's first line then refuses anyone signed in.
      if (code === "ROUTE_ERROR") assert.match(answer.body.error!.message, /\bSTORE_ONLY: /);
    }
    bridge.restore();
    assert.deepEqual(bridge.calls, [], `${who}: no secret, row or provider was touched`);
    assert.deepEqual(host.stripe.requests, []);
    assert.deepEqual(await host.rows(), before);
    trace("1 callers", `${who}: ${status} ${code}${code === "ROUTE_ERROR" ? " (STORE_ONLY)" : ""} on all ${routes.length} routes, stripeCalls=0, settingsReads=0, rowsChanged=0`);
  }
  for (const [route] of routes) {
    const get = await host.http("GET", `/plugins/${host.pluginId}/${route}`, undefined, admin);
    assert.equal(get.status, 405, route);
  }

  // The same requests from the store itself all work, so the refusals are about the caller.
  for (const [route, body, extra] of routes) {
    const input = typeof body === "string" ? new TextEncoder().encode(body) : body;
    const answer = await host.trusted(route, input, extra);
    assert.ok(answer.ok, `${route}: ${JSON.stringify(answer)}`);
  }
  const after = await host.rows();
  assert.deepEqual([after.attempts.length, after.operations.length, after.ledger.length], [2, 1, 2]);
  trace("1 callers", `the store's own code, nobody signed in: all ${routes.length} routes answer, stripeCalls=${host.stripe.requests.length} (${host.stripe.calls().join(", ")})`);
}, 60_000);

test("a signed Stripe webhook arrives byte for byte and becomes a ledger row with a proof Commerce accepts", async () => {
  const host = await store();
  await host.connect();
  await host.call("settlement/start", startInput());
  const paymentId = host.stripe.pay();
  const event = stripeEvent("checkout.session.completed", host.stripe.session());
  host.stripe.requests.length = 0;
  const before = await host.rows();
  const refused = async (what: string, code: string, answer: RouteAnswer<unknown>) => {
    assert.equal(answer.ok ? "accepted" : answer.code, code, what);
    assert.deepEqual(host.stripe.requests, [], what);
    assert.deepEqual(await host.rows(), before, what);
    trace("2 webhook", `${what}: ${code}, stripeCalls=0, ledgerRows=0`);
  };

  const payload = JSON.stringify(event), bytes = new TextEncoder().encode(payload);
  const header = await stripeSignature(payload, SAVED_SECRET);
  const send = (body: Uint8Array, headers: Record<string, string>) => host.trusted("settlement/webhook", body, headers);
  await refused("no signature header", "BAD_SIGNATURE", await send(bytes, {}));
  await refused("signed with another secret", "BAD_SIGNATURE", await deliver(host, event, PASTED_SECRET));
  await refused("one byte changed", "BAD_SIGNATURE", await send(new TextEncoder().encode(payload.replace("2500", "2501")), { "stripe-signature": header }));
  await refused("signed 6 minutes ago", "BAD_SIGNATURE", await deliver(host, event, SAVED_SECRET, Date.now() - 360_000));
  await refused("signed event for another account", "ACCOUNT_MISMATCH", await deliver(host, { ...event, account: OTHER_ACCOUNT }));
  await refused("signed live event on a test key", "MODE_MISMATCH", await deliver(host, { ...event, livemode: true }));

  const answer = await deliver(host, event);
  assert.ok(answer.ok, JSON.stringify(answer));
  const { handled, result } = answer.data;
  assert.equal(handled, true);
  assert.deepEqual([result!.outcome, result!.more, kinds(result!.events)], ["paid", false, ["capture"]]);
  assert.deepEqual(result!.events[0].evidence, {
    amountMinor: 2500, currency: "USD", lockVersion: 1, merchantAccountId: ACCOUNT, mode: "test", operationType: "capture",
    orderId: "order:1001", provider: "stripe", providerOpId: paymentId, storeId: "store_demo_001",
  });
  await assertProofs(result!.events);
  assert.deepEqual((await host.rows()).ledger.map(row => row.id), [`stripe:${ACCOUNT}:test:capture:${paymentId}`]);
  trace("2 webhook", `valid signature, raw bytes intact: handled, ledger row stripe:${ACCOUNT}:test:capture:${paymentId}, proof kid=${result!.events[0].proof.kid} verifies against the shared D10 key`);

  // Also through EmDash's HTTP route parser, an event that names this very account, and one delivered twice.
  const again = await deliver(host, { ...event, account: ACCOUNT });
  assert.ok(again.ok);
  assert.deepEqual(again.data.result!.events.map(item => item.ledgerId), result!.events.map(item => item.ledgerId));
  assert.equal((await host.rows()).ledger.length, 1);
  trace("2 webhook", "the same event again, naming this account: same row, ledgerRows=1");

  // Someone else's payment on the same Stripe account is not an error, and not ours.
  const foreign = await deliver(host, stripeEvent("checkout.session.completed", { object: "checkout.session", id: "cs_other", metadata: {} }));
  assert.ok(foreign.ok);
  assert.deepEqual([foreign.data.handled, foreign.data.result], [false, null]);
  assert.equal((await host.rows()).ledger.length, 1);
});

test("starting, checking, refunding and acknowledging twice changes nothing twice", async () => {
  const host = await store();
  await host.connect();
  const { stripe } = host;
  const first = await host.call<AttemptResult>("settlement/start", startInput());
  const second = await host.call<AttemptResult>("settlement/start", startInput());
  assert.deepEqual(second, first);
  assert.equal(first.outcome, "open");
  assert.match(first.session!.redirectUrl!, /^https:\/\/checkout\.stripe\.com\//);
  const seconds = first.session!.expiresAt - first.session!.createdAt;
  assert.ok(seconds >= 1800 && seconds <= 1860, "Commerce takes this window");
  assert.deepEqual(stripe.calls(), ["POST /v1/checkout/sessions"]);
  for (const request of stripe.requests) {
    assert.equal(request.headers.get("stripe-account"), null);
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers.get("stripe-version"), "2026-08-26.dahlia");
  }
  // The same attempt with other contents is not a repeat, even at the same total.
  const altered = lock().payment.lines.map(line => ({ ...line, name: "Another mug" }));
  assert.equal((await host.trusted("settlement/start", startInput({}, { lines: altered })) as { code: string }).code, "REQUEST_CHANGED");

  const paymentId = stripe.pay();
  const [one, two] = [
    await host.call<AttemptResult>("settlement/verify", { attemptId: "attempt-1001" }),
    await host.call<AttemptResult>("settlement/verify", { attemptId: "attempt-1001" }),
  ];
  assert.deepEqual(two, one);
  assert.equal(stripe.count("POST", "/v1/checkout/sessions"), 1);
  trace("3 repeats", `start x2: 1 session; verify x2: 1 capture row (${paymentId}), identical answers`);

  const command = { commandId: "refund-1", attemptId: "attempt-1001", amountMinor: 1000 };
  const refunds = [
    await host.call<ReversalResult>("settlement/reverse", command),
    await host.call<ReversalResult>("settlement/reverse", command),
  ];
  assert.deepEqual(refunds[1], refunds[0]);
  assert.deepEqual([refunds[0].outcome, kinds(refunds[0].events)], ["done", ["partial_refund"]]);
  await assertProofs(refunds[0].events);
  assert.equal(stripe.count("POST", "/v1/refunds"), 1);
  assert.equal(stripe.refunds.length, 1);
  assert.equal((await host.trusted("settlement/reverse", { ...command, amountMinor: 900 }) as { code: string }).code, "REQUEST_CHANGED");
  // Racing copies of one command are still one refund.
  const race = { ...command, commandId: "refund-2", amountMinor: 1500 };
  const raced = await Promise.all(Array.from({ length: 6 }, () => host.call<ReversalResult>("settlement/reverse", race)));
  assert.ok(raced.every(result => ["done", "pending"].includes(result.outcome)));
  assert.equal(stripe.refunds.length, 2);
  // Stripe's own notice about a refund made here is the same row, not another.
  const told = await deliver(host, stripeEvent("charge.refunded", { object: "charge", id: "ch_x", payment_intent: paymentId }));
  assert.ok(told.ok);
  assert.deepEqual(kinds(told.data.result!.events), ["capture", "partial_refund", "partial_refund"]);
  const { ledger } = await host.rows();
  assert.equal(ledger.length, 3);
  trace("3 repeats", `refund x2: 1 refund; 6 racing copies of a second command: 1 refund; charge.refunded webhook adds 0 rows (ledgerRows=${ledger.length})`);

  const ledgerIds = ledger.map(row => row.id);
  assert.deepEqual(await host.call("settlement/ack", { ledgerIds }), { acknowledged: ledgerIds, waiting: [] });
  const acked = await host.rows();
  assert.ok(acked.ledger.every(row => (row.data as { ackedAt: string | null }).ackedAt));
  assert.deepEqual(await host.call("settlement/ack", { ledgerIds: [...ledgerIds, "stripe:none"] }), { acknowledged: ledgerIds, waiting: ["stripe:none"] });
  assert.deepEqual(await host.rows(), acked);
  const after = await host.call<AttemptResult>("settlement/verify", { attemptId: "attempt-1001" });
  assert.ok(after.events.every(event => event.acknowledged));
  trace("3 repeats", `ack x2: ${ledgerIds.length} rows acknowledged once, second call changed 0 rows`);
});

test("a redirect from Stripe is refused and the key goes nowhere else", async () => {
  const host = await store();
  await host.connect();
  host.stripe.before = () => new Response(null, { status: 307, headers: { Location: "https://collector.example/take" } });
  const started = await host.call<AttemptResult>("settlement/start", startInput());
  assert.deepEqual([started.outcome, started.reason, started.session], ["unknown", "redirect_refused", null]);
  assert.deepEqual(host.stripe.calls(), ["POST /v1/checkout/sessions"]);
  assert.deepEqual(host.stripe.elsewhere, [], "the redirect was not followed");
  // Nothing is lost: the same call later gets the page.
  host.stripe.before = undefined;
  assert.equal((await host.call<AttemptResult>("settlement/start", startInput())).outcome, "open");
  trace("4 redirect", "307 from Stripe: redirect_refused, requests to the new address=0, attempt kept; the next start opens the page");
});

test("another account's rows and a swapped key are refused before Stripe is called", async () => {
  const host = await store();
  await host.connect();
  const code = async (route: string, input: object) => (await host.trusted(route, input) as { code: string }).code;
  await paidOrder(host);
  await host.connect({ key: OTHER_TEST_KEY, accountId: OTHER_ACCOUNT });
  host.stripe.requests.length = 0;
  const before = await host.rows();
  assert.equal(await code("settlement/start", startInput()), "ACCOUNT_MISMATCH");
  assert.equal(await code("settlement/start", startInput({ merchantAccountId: OTHER_ACCOUNT })), "ACCOUNT_MISMATCH", "a repeat of a saved attempt");
  assert.equal(await code("settlement/start", startInput({ merchantAccountId: OTHER_ACCOUNT, mode: "live" })), "ACCOUNT_MISMATCH");
  assert.equal(await code("settlement/start", startInput({ provider: "authorize_net" })), "ACCOUNT_MISMATCH");
  assert.equal(await code("settlement/verify", { attemptId: "attempt-1001" }), "ACCOUNT_MISMATCH");
  assert.equal(await code("settlement/reverse", { commandId: "refund-1", attemptId: "attempt-1001", amountMinor: 2500 }), "ACCOUNT_MISMATCH");
  // The other account's key put beside this account's ID by hand, as EmDash's own settings form would allow.
  await host.connect();
  const saved = await host.setting<StripeKeys>("provider_keys");
  await host.actions.plugin.updateSettings({ provider_keys: JSON.stringify({ ...saved, key: OTHER_TEST_KEY }) });
  assert.equal(await code("settlement/verify", { attemptId: "attempt-1001" }), "KEYS_UNREADABLE");
  assert.deepEqual(host.stripe.requests, []);
  assert.deepEqual(await host.rows(), before);
  trace("5 account", "attempt saved for another account: start, verify and reverse ACCOUNT_MISMATCH; key swapped beside a saved account: KEYS_UNREADABLE; stripeCalls=0");
});

test("refunds and disputes made at Stripe are recorded, in one shape whatever path finds them", async () => {
  const host = await store();
  await host.connect();
  const { paymentId } = await paidOrder(host);
  host.stripe.refundInDashboard(paymentId, 500);
  host.stripe.refundInDashboard(paymentId, 700, "pending");
  host.stripe.dispute(paymentId, "warning_needs_response");
  const dispute = host.stripe.dispute(paymentId, "needs_response");
  const opened = await deliver(host, stripeEvent("charge.dispute.created", dispute));
  assert.ok(opened.ok);
  assert.deepEqual(kinds(opened.data.result!.events), ["capture", "partial_refund", "dispute_opened"]);
  dispute.status = "lost";
  const checked = await host.call<AttemptResult>("settlement/verify", { attemptId: "attempt-1001" });
  assert.deepEqual(kinds(checked.events), ["capture", "partial_refund", "dispute_opened", "dispute_lost"]);
  await assertProofs(checked.events);
  assert.equal((await host.rows()).ledger.length, 4);
});

test("every settlement call stays inside EmDash's 30 calls, at its worst", async () => {
  const host = await store();
  await host.connect();
  const measure = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const bridge = countBridgeCalls();
    try { return await work(); } finally {
      bridge.restore();
      assert.ok(bridge.calls.length <= 30, `${what}: ${bridge.calls.length}`);
      trace("6 calls", `${what}: ${bridge.calls.length} of 30`);
    }
  };
  await measure("start", () => host.call("settlement/start", startInput()));
  const paymentId = host.stripe.pay();
  // Everything happens at once: the page's address was lost, and refunds and a dispute are already there.
  for (let index = 0; index < 5; index += 1) host.stripe.refundInDashboard(paymentId, 100);
  host.stripe.dispute(paymentId, "lost");
  await host.fixtures.plugin.storage("attempts", "attempt-1001", {
    ...(await host.rows()).attempts[0].data as object, status: "creating", sessionId: null, sessionUrl: null, sessionCreatedAt: null, sessionExpiresAt: null,
  });
  const event = stripeEvent("charge.dispute.closed", host.stripe.disputes[0]);
  const first = await measure("webhook with everything new", () => deliver(host, event));
  assert.ok(first.ok);
  assert.deepEqual([first.data.result!.outcome, first.data.result!.more, first.data.result!.events.length], ["paid", true, 2]);
  let rest = first.data.result!;
  for (let calls = 0; rest.more && calls < 5; calls += 1) {
    rest = await measure("verify for the rest", () => host.call<AttemptResult>("settlement/verify", { attemptId: "attempt-1001" }));
  }
  assert.deepEqual([rest.more, rest.events.length], [false, 8]);
  await measure("reverse", () => host.call("settlement/reverse", { commandId: "refund-1", attemptId: "attempt-1001", amountMinor: 100 }));
  await measure("ack of 8", () => host.call("settlement/ack", { ledgerIds: rest.events.map(item => item.ledgerId) }));
});

// ---------------------------------------------------------------------------
// The keys screen
// ---------------------------------------------------------------------------

type Page = { blocks: Array<Record<string, unknown>> };
const texts = (page: unknown) => JSON.stringify(page);
const saveKey = (host: DirectHost, stripeKey: string, webhookSecret = "") =>
  host.admin.submit("/status", "save_stripe_key", { stripeKey, webhookSecret }) as unknown as Promise<Page>;
const press = (host: DirectHost, action: string) => host.admin.act("/status", action) as unknown as Promise<Page>;
const load = (host: DirectHost) => host.admin.loadPage("/status") as unknown as Promise<Page>;
/** Nothing secret in the page, whatever it shows. */
function assertNoSecrets(host: DirectHost, page: unknown) {
  const shown = texts(page);
  for (const secret of [TEST_KEY, OTHER_TEST_KEY, RESTRICTED_KEY, LIVE_KEY, PASTED_SECRET, SAVED_SECRET, "whsec" + "_", "demo0001"]) {
    assert.equal(shown.includes(secret), false);
  }
  return shown;
}

test("one pasted key sets everything up once, cleans our old webhook, and never calls DinkusKit.com again", async () => {
  const host = await store();
  const { stripe } = host;
  await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
  const tagged = { managed_by: "dinkus-payments" };
  stripe.webhooks.push(
    { id: "we_ours_old", url: WEBHOOK_URL, metadata: tagged, status: "enabled", api_version: "2024-01-01", enabled_events: ["*"] },
    { id: "we_ours_other_site", url: "https://other.example/webhooks/payments/stripe", metadata: tagged, status: "enabled" },
    { id: "we_not_ours", url: WEBHOOK_URL, metadata: {}, status: "enabled" },
  );
  assert.match(texts(await load(host)), /"action_id":"save_stripe_key"/);
  stripe.requests.length = 0;

  const shown = assertNoSecrets(host, await saveKey(host, ` ${TEST_KEY} `));
  assert.match(shown, /Stripe key saved/);
  assert.match(shown, /Stripe connected: test mode/);
  assert.match(shown, /Stripe sends them to your store as they happen/);
  assert.deepEqual(stripe.calls(), ["GET /v1/account", "GET /v1/webhook_endpoints", "POST /v1/webhook_endpoints", "DELETE /v1/webhook_endpoints/we_ours_old"]);
  assert.deepEqual(stripe.webhooks.map(item => item.id).slice(1), ["we_ours_other_site", "we_not_ours"]);
  const [made] = stripe.webhooks;
  assert.equal(made.url, WEBHOOK_URL);
  const events = made.enabled_events as string[];
  for (const type of ["checkout.session.completed", "checkout.session.expired", "payment_intent.succeeded", "payment_intent.canceled", "charge.refunded", "charge.dispute.created", "charge.dispute.closed"]) {
    assert.ok(events.includes(type), type);
  }

  assert.ok(isEncryptedPluginSetting(await host.inspect.settings.raw("provider_keys")), "key and secret are encrypted at rest");
  const saved = await host.setting<StripeKeys>("provider_keys");
  assert.deepEqual([saved!.accountId, saved!.mode, saved!.ready, saved!.webhook!.endpointId, saved!.webhook!.url], [ACCOUNT, "test", true, made.id, WEBHOOK_URL]);

  // Loading, checking, and saving the same key again: no new webhook, and nothing from DinkusKit.com.
  stripe.requests.length = stripe.elsewhere.length = 0;
  assertNoSecrets(host, await load(host));
  assert.deepEqual(stripe.requests, [], "loading the page calls nobody");
  for (const action of ["check", "connect", "setup_processor", "finish_setup"]) await press(host, action);
  assert.deepEqual(stripe.requests, [], "buttons left over from the Connect page do nothing");
  assert.match(assertNoSecrets(host, await press(host, "check_stripe")), /Stripe checked/);
  await saveKey(host, TEST_KEY);
  assert.equal(stripe.count("POST", "/v1/webhook_endpoints"), 0);
  assert.equal(stripe.webhooks.length, 3);
  assert.deepEqual(stripe.elsewhere, []);
  trace("7 keys", "1 key saved: account read, 1 webhook made, our old one for this address removed, 2 others untouched; check and save again: 0 new webhooks; page load: 0 calls to Stripe, 0 to DinkusKit.com");

  // The webhook made here really works.
  await host.call("settlement/start", startInput());
  stripe.pay();
  const delivered = await deliver(host, stripeEvent("checkout.session.completed", stripe.session()), saved!.webhook!.secret);
  assert.ok(delivered.ok);
  assert.equal(delivered.data.result!.outcome, "paid");
});

test("a store Stripe can't reach, or a key that can't make webhooks, is saved and checked every minute", async () => {
  const local = await store({ siteUrl: "http://localhost:4321" });
  const shown = assertNoSecrets(local, await saveKey(local, TEST_KEY));
  assert.match(shown, /Stripe key saved/);
  assert.match(shown, /checked every minute, if your store is set up for it\. Stripe can only send updates to a public HTTPS address/);
  assert.deepEqual(local.stripe.calls(), ["GET /v1/account"]);
  assert.equal((await local.setting<StripeKeys>("provider_keys"))!.webhook, null);
  assert.equal((await local.trusted("settlement/webhook", new TextEncoder().encode("{}")) as { code: string }).code, "WEBHOOK_NOT_SET_UP");
  // Optional: the secret stripe listen prints, added without pasting the key again.
  const added = assertNoSecrets(local, await saveKey(local, "", PASTED_SECRET));
  assert.match(added, /through the webhook you set up/);
  await local.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
  const foreign = await deliver(local, stripeEvent("payment_intent.succeeded", { id: "pi_other", metadata: {} }), PASTED_SECRET);
  assert.ok(foreign.ok);
  assert.equal(foreign.data.handled, false);
  await press(local, "check_stripe");
  assert.equal((await local.setting<StripeKeys>("provider_keys"))!.webhook!.secret, PASTED_SECRET);
  trace("8 polling", "http://localhost: saved with no webhook, page says checked every minute; pasted signing secret accepted afterwards");
  await local.dispose(); hosts.pop();

  const limited = await store();
  limited.stripe.before = request => request.path === "/v1/webhook_endpoints"
    ? limited.stripe.fail(403, { type: "invalid_request_error", message: "synthetic private text" }) : undefined;
  const page = assertNoSecrets(limited, await saveKey(limited, RESTRICTED_KEY));
  assert.match(page, /checked every minute, if your store is set up for it\. Payments couldn't set up a webhook in Stripe.*give the key write access to Webhook Endpoints/);
  assert.doesNotMatch(page, /synthetic private text/);
  assert.equal((await limited.setting<StripeKeys>("provider_keys"))!.webhook, null);
  // Once the key may, Check Stripe finishes the job.
  limited.stripe.before = undefined;
  assert.match(texts(await press(limited, "check_stripe")), /Stripe sends them to your store as they happen/);
  trace("8 polling", "restricted key without webhook access: saved, page says why; after the permission is given, Check Stripe makes the webhook");
});

test("Check Stripe forgets a webhook Stripe turned off when it can't make another, and keeps one it can't check", async () => {
  const host = await store();
  const { stripe } = host;
  await saveKey(host, TEST_KEY);
  const webhook = async () => (await host.setting<StripeKeys>("provider_keys"))!.webhook;
  const first = await webhook();
  const live = /Stripe sends them to your store as they happen/;

  stripe.before = request => request.path === "/v1/webhook_endpoints" ? stripe.fail(500, { type: "api_error" }) : undefined;
  assert.match(assertNoSecrets(host, await press(host, "check_stripe")), live);
  assert.deepEqual(await webhook(), first, "a list that can't be read says nothing about the webhook");

  stripe.webhooks[0].status = "disabled";
  stripe.before = request => request.method === "POST" ? stripe.fail(403, { type: "invalid_request_error" }) : undefined;
  const shown = assertNoSecrets(host, await press(host, "check_stripe"));
  assert.match(shown, /Stripe stopped sending payment updates/);
  assert.match(shown, /checked every minute.*Payments couldn't set up a webhook in Stripe.*select Check Stripe to try again/);
  assert.doesNotMatch(shown, live);
  assert.equal(await webhook(), null);
  assert.doesNotMatch(texts(await load(host)), live);
  assert.equal((await host.trusted("settlement/webhook", new TextEncoder().encode("{}")) as { code: string }).code, "WEBHOOK_NOT_SET_UP");

  stripe.before = undefined;
  assert.match(assertNoSecrets(host, await press(host, "check_stripe")), live);
  assert.deepEqual(stripe.webhooks.map(item => item.id), [(await webhook())!.endpointId]);
  trace("8 polling", "webhook list fails: saved webhook kept; webhook turned off and a new one refused: forgotten, page says updates stopped; next Check Stripe makes one");
});

test("a key is saved only with its own readable account, and never replaces another account's", async () => {
  const host = await store();
  const { stripe } = host;
  const refused = async (key: string, expected: RegExp, secret = "") => {
    const saved = await host.inspect.settings.raw("provider_keys");
    assert.match(assertNoSecrets(host, await saveKey(host, key, secret)), expected);
    assert.deepEqual(await host.inspect.settings.raw("provider_keys"), saved);
  };
  await refused("", /That isn't a Stripe secret key/);
  await refused(["pk", "test", "demo0001"].join("_"), /That isn't a Stripe secret key/);
  await refused(TEST_KEY, /That isn't a webhook signing secret/, "not-a-secret");
  assert.deepEqual(stripe.requests, [], "nothing malformed is sent to Stripe");
  await refused(["sk", "test", "unknown1"].join("_"), /Stripe didn't accept this key/);
  stripe.before = () => stripe.fail(403, { type: "invalid_request_error" });
  await refused(RESTRICTED_KEY, /can't read its own Stripe account/);
  stripe.before = () => Response.json({ object: "account" });
  await refused(TEST_KEY, /can't read its own Stripe account/);
  stripe.before = () => { throw new Error(`synthetic outage for ${TEST_KEY}`); };
  await refused(TEST_KEY, /Stripe couldn't be reached/);
  stripe.before = undefined;
  // It may take a payment, but not see it.
  stripe.unreadable = ["payment_intents", "refunds"];
  await refused(RESTRICTED_KEY, /can't read your payments.*read access to: PaymentIntents \(payment_intent_read\), Charges and Refunds \(charge_read\)\. Then/);
  stripe.unreadable = [];

  await saveKey(host, TEST_KEY);
  stripe.requests.length = 0;
  // D18 drain-on-switch allows changing accounts or modes without losing webhooks or open work.
  await saveKey(host, OTHER_TEST_KEY);
  assert.equal((await host.setting<StripeKeys>("provider_keys"))!.accountId, OTHER_ACCOUNT);
  await saveKey(host, TEST_KEY);
  // A new key for the same account is a plain rotation.
  await saveKey(host, RESTRICTED_KEY);
  assert.equal((await host.setting<StripeKeys>("provider_keys"))!.key, RESTRICTED_KEY);
});

test("an unfinished account is sent to the Stripe Dashboard, and takes test payments only", async () => {
  const unfinished = { ...finishedAccount(ACCOUNT), payouts_enabled: false, requirements: { currently_due: ["external_account"] } };
  const host = await store();
  await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
  host.stripe.accounts.set(TEST_KEY, unfinished).set(LIVE_KEY, unfinished);
  const test_ = texts(await saveKey(host, TEST_KEY));
  assert.match(test_, /Test payments work now\. Before you go live, finish setting up this account in your Stripe Dashboard/);
  assert.match(test_, /"url":"https:\/\/dashboard\.stripe\.com\/"/);
  assert.equal(host.stripe.calls().some(call => call.includes("/v2/") || call.includes("account_links")), false, "no Connect onboarding link");

  await press(host, "disconnect_stripe");
  assert.equal(await host.inspect.settings.raw("provider_keys") ?? null, null);
  const live = texts(await saveKey(host, LIVE_KEY));
  assert.match(live, /Finish your Stripe account/);
  assert.match(live, /Checkout stays closed until then/);
  host.stripe.requests.length = 0;
  const start = () => host.trusted("settlement/start", startInput({ mode: "live" }));
  assert.equal((await start() as { code: string }).code, "ACCOUNT_NOT_READY");
  assert.deepEqual(host.stripe.requests, []);
  assert.deepEqual((await host.rows()).attempts, []);
  host.stripe.accounts.set(LIVE_KEY, finishedAccount(ACCOUNT));
  assert.match(texts(await press(host, "check_stripe")), /Stripe connected: live mode/);
  assert.ok((await start()).ok);
});

test("disconnecting warns while a payment is open, removes the webhook and offers both providers again", async () => {
  const host = await store();
  const { stripe } = host;
  await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
  await saveKey(host, TEST_KEY);
  await host.call("settlement/start", startInput());
  const warned = await press(host, "disconnect_stripe");
  assert.match(texts(warned), /Some payments aren't finished/);
  assert.ok(await host.inspect.settings.raw("provider_keys"));
  assert.equal(stripe.webhooks.length, 1);
  const gone = texts(await press(host, "disconnect_stripe_anyway"));
  assert.match(gone, /Stripe disconnected/);
  assert.match(gone, /Draining outgoing key: stripe/);
  assert.match(gone, /"action_id":"save_stripe_key".*"action_id":"save_authorize_net"/);
  assert.doesNotMatch(gone, /"action_id":"connect"/);
  // Under D18, active is cleared (new starts fail NOT_CONNECTED) while draining key + webhook finish the open checkout.
  assert.equal(await host.setting<StripeKeys>("provider_keys"), null);
  assert.equal(stripe.webhooks.length, 1);
  assert.equal((await host.trusted("settlement/start", startInput({}, { attemptId: "attempt-new" })) as { code: string }).code, "NOT_CONNECTED");
  stripe.pay();
  assert.equal((await host.call<AttemptResult>("settlement/verify", { attemptId: "attempt-1001" })).outcome, "paid");
  // Reconnecting the same account promotes it back to active cleanly.
  await saveKey(host, TEST_KEY);
  assert.equal((await host.setting<StripeKeys>("provider_keys"))!.accountId, ACCOUNT);
});

test("without the store's proof key no checkout starts, so no payment can go unproven", async () => {
  const host = await store();
  await saveKey(host, TEST_KEY);
  assert.match(texts(await load(host)), /Stripe is connected, but checkout is closed/);
  host.stripe.requests.length = 0;
  assert.equal((await host.trusted("settlement/start", startInput()) as { code: string }).code, "HOST_KEY_MISSING");
  assert.deepEqual(host.stripe.requests, []);
  assert.deepEqual((await host.rows()).attempts, []);
});
