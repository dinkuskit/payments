import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { isEncryptedPluginSetting } from "emdash";
import type { AnetStartResult } from "../src/direct/anet.js";
import { verifyFinancialEvent } from "../src/direct/evidence.js";
import type { AnetKeys } from "../src/direct/keys.js";
import type { AttemptResult, ReversalResult, SignedEvent } from "../src/direct/service.js";
import { countBridgeCalls, directHost, proofRing, type DirectHost, type RouteAnswer } from "./helpers/direct-host.js";
import {
  ANET_WEBHOOK_URL, anetInput, anetNotice, anetSignature, LIVE_LOGIN, LOGIN, MERCHANT, OTHER_MERCHANT, OTHER_SIGNATURE_KEY, SIGNATURE_KEY, TRANSACTION_KEY,
} from "./helpers/fake-anet.js";
import { TEST_KEY } from "./helpers/fake-stripe.js";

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
/** Prints one line of the trace the pull request quotes. No key, token or signature is ever passed in. */
const trace = (item: string, line: string) => console.log(`[${item}] ${line}`);
const attemptId = "attempt-1001";
const DAY = 86_400_000;

type WebhookAnswer = { eventId: string; type: string; handled: boolean; result: AttemptResult | null };
/** Odd spacing: only the untouched bytes have this signature. */
const bytesOf = (notice: object) => new TextEncoder().encode(`${JSON.stringify(notice, null, 3)}\n `);
async function deliver(host: DirectHost, notice: object, headers: Record<string, string> = {}): Promise<RouteAnswer<WebhookAnswer>> {
  const payload = bytesOf(notice);
  return host.trusted("settlement/webhook", payload, { "x-anet-signature": await anetSignature(payload), ...headers });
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
const verify = (host: DirectHost) => host.call<AttemptResult>("settlement/verify", { attemptId });
async function paidOrder(host: DirectHost) {
  await host.call("settlement/start", anetInput());
  const payment = host.anet.pay();
  assert.equal((await verify(host)).outcome, "paid");
  return payment;
}
/** Local D1 has no other clock, so what is already saved is made older. */
async function age(host: DirectHost, collection: "attempts" | "operations", changes: object) {
  const [row] = (await host.rows())[collection];
  await host.fixtures.plugin.storage(collection, row.id, { ...row.data as object, ...changes });
}

test("only the store's own code reaches a settlement route: everyone else causes no Authorize.net call and no write", async () => {
  const host = await store();
  await host.connectAnet();
  const payment = await paidOrder(host);
  const before = await host.rows();
  host.anet.requests.length = 0;
  const payload = JSON.stringify(anetNotice("authcapture.created", payment));
  const routes: Array<[string, object | string, Record<string, string>]> = [
    ["settlement/start", anetInput({ orderId: "order:1002" }, { attemptId: "attempt-1002" }), {}],
    ["settlement/verify", { attemptId }, {}],
    ["settlement/webhook", payload, { "x-anet-signature": await anetSignature(payload) }],
    ["settlement/reverse", { commandId: "refund-1", attemptId, amountMinor: 2500 }, {}],
    ["settlement/ack", { ledgerIds: [before.ledger[0].id] }, {}],
  ];
  const admin = await host.signIn("owner@example.test", 50);
  const callers: Array<[string, Record<string, string>, number, string]> = [
    ["anonymous HTTP", {}, 401, "UNAUTHORIZED"],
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
      if (code === "ROUTE_ERROR") assert.match(answer.body.error!.message, /\bSTORE_ONLY: /);
    }
    bridge.restore();
    assert.deepEqual(bridge.calls, [], `${who}: no secret, row or provider was touched`);
    assert.deepEqual(host.anet.requests, []);
    assert.deepEqual(await host.rows(), before);
    trace("1 callers", `${who}: ${status} ${code}${code === "ROUTE_ERROR" ? " (STORE_ONLY)" : ""} on all ${routes.length} routes, authorizeNetCalls=0, settingsReads=0, rowsChanged=0`);
  }
  for (const [route, body, extra] of routes) {
    const answer = await host.trusted(route, typeof body === "string" ? new TextEncoder().encode(body) : body, extra);
    assert.ok(answer.ok, `${route}: ${JSON.stringify(answer)}`);
  }
  const after = await host.rows();
  assert.deepEqual([after.attempts.length, after.operations.length, after.ledger.length], [2, 1, 2]);
  trace("1 callers", `the store's own code, nobody signed in: all ${routes.length} routes answer, authorizeNetCalls=${host.anet.requests.length}`);
}, 60_000);

test("a signed notice arrives byte for byte and becomes a ledger row with a proof Commerce accepts", async () => {
  const host = await store();
  await host.connectAnet();
  await host.call("settlement/start", anetInput());
  const payment = host.anet.pay();
  const notice = anetNotice("authcapture.created", payment);
  host.anet.requests.length = 0;
  const before = await host.rows();
  const payload = bytesOf(notice), signature = await anetSignature(payload);
  const send = (body: Uint8Array, headers: Record<string, string>) => host.trusted("settlement/webhook", body, headers);
  for (const [what, answer] of [
    ["no signature header", await send(payload, {})],
    ["signed with another key", await send(payload, { "x-anet-signature": await anetSignature(payload, OTHER_SIGNATURE_KEY) })],
    ["one byte changed", await send(payload.map((byte, index) => index === payload.length - 1 ? 9 : byte), { "x-anet-signature": signature })],
    ["another notification ID in the header", await send(payload, { "x-anet-signature": signature, "x-anet-notification-id": "demo-other" })],
    ["a Stripe signature instead", await send(payload, { "stripe-signature": signature })],
  ] as const) {
    assert.equal(answer.ok ? "accepted" : answer.code, "BAD_SIGNATURE", what);
    assert.deepEqual(host.anet.requests, [], what);
    assert.deepEqual(await host.rows(), before, what);
    trace("2 webhook", `${what}: BAD_SIGNATURE, authorizeNetCalls=0, rowsChanged=0`);
  }

  const answer = await deliver(host, notice, { "x-anet-notification-id": String((notice as { notificationId: string }).notificationId) });
  assert.ok(answer.ok, JSON.stringify(answer));
  const { handled, result } = answer.data;
  assert.deepEqual([handled, result!.outcome, result!.more, kinds(result!.events)], [true, "paid", false, ["capture"]]);
  assert.deepEqual(result!.events[0].evidence, {
    amountMinor: 2500, currency: "USD", lockVersion: 1, merchantAccountId: MERCHANT, mode: "test", operationType: "capture",
    orderId: "order:1001", provider: "authorize_net", providerOpId: payment.transId, storeId: "store_demo_001",
  });
  await assertProofs(result!.events);
  const ledgerId = `authorize_net:${MERCHANT}:test:capture:${payment.transId}`;
  assert.deepEqual((await host.rows()).ledger.map(row => row.id), [ledgerId]);
  assert.deepEqual(host.anet.calls(), ["getTransactionDetailsRequest"]);
  trace("2 webhook", `valid X-ANET-Signature, raw bytes intact: handled, 1 details read, ledger row ${ledgerId}, proof kid=${result!.events[0].proof.kid} verifies against the shared D10 key`);

  // Authorize.net does not document an ID header, so a real notice may come without it.
  const again = await deliver(host, notice);
  assert.ok(again.ok);
  assert.deepEqual(again.data.result!.events.map(item => item.ledgerId), [ledgerId]);
  assert.equal((await host.rows()).ledger.length, 1);
  trace("2 webhook", "the same notice again, without an ID header: same row, ledgerRows=1");
  const foreign = await deliver(host, anetNotice("authcapture.created", host.anet.add({ invoice: "INV-1" })));
  assert.ok(foreign.ok);
  assert.deepEqual([foreign.data.handled, foreign.data.result], [false, null]);
});

test("the pay page's AcceptUI.js config, a held payment, and a void, all through the sandbox", async () => {
  const host = await store();
  await host.connectAnet();
  const first = await host.call<AnetStartResult>("settlement/start", { ...anetInput(), flow: "accept_ui" });
  assert.deepEqual([first.outcome, first.formToken, first.hostedUrl, first.session!.expiresAt - first.session!.createdAt],
    ["open", null, null, 1845]);
  assert.equal(first.acceptUi?.scriptUrl, "https://jstest.authorize.net/v3/AcceptUI.js");
  assert.deepEqual(await host.call("settlement/start", { ...anetInput(), flow: "accept_ui" }), first);
  assert.equal(host.anet.tokens.length, 0);

  const payment = host.anet.hold();
  const held = await verify(host);
  assert.deepEqual([held.outcome, held.reason, host.anet.tokens.length], ["unknown", "held_for_review", 0]);
  assert.deepEqual([held.events, (await host.rows()).ledger], [[], []]);
  Object.assign(payment, { status: "capturedPendingSettlement", code: 1 });
  const approved = await deliver(host, anetNotice("fraud.approved", payment));
  assert.ok(approved.ok);
  assert.deepEqual([approved.data.result!.outcome, kinds(approved.data.result!.events)], ["paid", ["capture"]]);
  trace("3 checkout", "start x2: 0 hosted tokens (AcceptUI.js); held payment: 0 proofs; fraud.approved: capture proof");

  const command = { commandId: "refund-1", attemptId, amountMinor: 2500 };
  const race = await Promise.all(Array.from({ length: 6 }, () => host.call<ReversalResult>("settlement/reverse", command)));
  assert.ok(race.every(result => ["done", "pending"].includes(result.outcome)));
  const done = await host.call<ReversalResult>("settlement/reverse", command);
  assert.deepEqual([done.outcome, kinds(done.events), payment.status, host.anet.sent("voidTransaction")], ["done", ["void"], "voided", 1]);
  await assertProofs(done.events);
  const { ledger } = await host.rows();
  const ledgerIds = ledger.map(row => row.id);
  assert.deepEqual(await host.call("settlement/ack", { ledgerIds }), { acknowledged: ledgerIds, waiting: [] });
  assert.ok((await verify(host)).events.every(event => event.acknowledged));
  trace("4 reverse", "not settled, whole amount, 7 copies of one command: 1 void; capture and void acknowledged");
});

test("a settled payment is refunded once, whatever happens to the answer", async () => {
  const host = await store();
  await host.connectAnet();
  const payment = await paidOrder(host);
  const reverse = (commandId: string, amountMinor: number) => host.call<ReversalResult>("settlement/reverse", { commandId, attemptId, amountMinor });
  const waiting = await reverse("refund-1", 1000);
  assert.deepEqual([waiting.outcome, waiting.reason, host.anet.count("createTransactionRequest")], ["pending", "not_settled", 0]);
  trace("4 reverse", "not settled, part of the amount: waits an hour, 0 voids, 0 refunds");
  host.anet.settle();
  await age(host, "operations", { dueAt: new Date(Date.now() - 1000).toISOString() });
  const partial = await reverse("refund-1", 1000);
  assert.deepEqual([partial.outcome, kinds(partial.events)], ["done", ["partial_refund"]]);
  await assertProofs(partial.events);
  trace("4 reverse", "settled, part of the amount: refunded with refTransId, last 4 digits and its own refundRef");

  host.anet.after = request => { if (request.name === "createTransactionRequest") { host.anet.after = undefined; throw new Error("synthetic lost answer"); } };
  const lost = await reverse("refund-2", 500);
  assert.equal(lost.outcome, "pending");
  const found = await reverse("refund-2", 500);
  assert.deepEqual([found.outcome, host.anet.sent("refundTransaction"), host.anet.transactions.filter(tx => tx.refTransId === payment.transId).length], ["done", 2, 2]);
  trace("5 recovery", "refund answer lost: found by refundRef, sent once");

  host.anet.before = request => { if (request.name === "createTransactionRequest") throw new Error("synthetic outage"); return undefined; };
  assert.equal((await reverse("refund-3", 400)).outcome, "pending");
  host.anet.before = undefined;
  const { operations } = await host.rows();
  const row = operations.find(item => item.id === "refund-3")!;
  await host.fixtures.plugin.storage("operations", row.id, { ...row.data as object, sentAt: new Date(Date.now() - 16 * 60_000).toISOString() });
  const over = await reverse("refund-3", 400);
  assert.deepEqual([over.outcome, over.reason, host.anet.sent("refundTransaction")], ["review", "refund_unconfirmed", 3]);
  trace("5 recovery", "refund never arrived: not listed after 15 minutes, payment review, never sent again");
});

test("a redirect from Authorize.net is refused and the keys go nowhere else", async () => {
  const host = await store();
  await host.connectAnet();
  await host.call<AnetStartResult>("settlement/start", anetInput());
  host.anet.requests.length = 0;
  host.anet.before = () => new Response(null, { status: 307, headers: { Location: "https://collector.example/take" } });
  const checked = await verify(host);
  assert.deepEqual([checked.outcome, checked.reason], ["unknown", "redirect_refused"]);
  assert.deepEqual([host.anet.requests.length, host.anet.requests[0].redirect, host.anet.elsewhere, host.stripe.elsewhere], [1, "manual", [], []]);
  host.anet.before = undefined;
  assert.equal((await verify(host)).outcome, "open");
  trace("6 redirect", "307 from Authorize.net: redirect_refused, requests to the new address=0; the next verify checks cleanly");
});

test("another account's rows and hand-edited keys are refused before Authorize.net is called", async () => {
  const host = await store();
  await host.connectAnet();
  const code = async (route: string, input: object) => (await host.trusted(route, input) as { code: string }).code;
  await paidOrder(host);
  await host.connectAnet({ merchantId: OTHER_MERCHANT });
  host.anet.requests.length = 0;
  const before = await host.rows();
  for (const [route, input] of [
    ["settlement/start", anetInput()], ["settlement/start", anetInput({ merchantAccountId: OTHER_MERCHANT })], ["settlement/start", anetInput({ provider: "stripe" })],
    ["settlement/verify", { attemptId }], ["settlement/reverse", { commandId: "refund-1", attemptId, amountMinor: 2500 }],
  ] as const) assert.equal(await code(route, input), "ACCOUNT_MISMATCH", route);
  const saved = await host.setting<AnetKeys>("provider_keys");
  for (const change of [{ transactionKey: "demo-swapped" }, { mode: "live" }]) {
    await host.actions.plugin.updateSettings({ provider_keys: JSON.stringify({ ...saved, ...change }) });
    assert.equal(await code("settlement/verify", { attemptId }), "KEYS_UNREADABLE");
  }
  assert.deepEqual(host.anet.requests, []);
  assert.deepEqual(await host.rows(), before);
});

test("every Authorize.net route stays inside EmDash's 30 calls, at its worst", async () => {
  const host = await store();
  await host.connectAnet();
  const measure = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const bridge = countBridgeCalls();
    try { return await work(); } finally {
      bridge.restore();
      assert.ok(bridge.calls.length <= 30, `${what}: ${bridge.calls.length}`);
      trace("7 calls", `${what}: ${bridge.calls.length} of 30`);
    }
  };
  const started = Date.now() - 5 * DAY;
  await measure("start", () => host.call("settlement/start", anetInput()));
  const { invoiceRef } = (await host.rows()).attempts[0].data as { invoiceRef: string };
  // Two pages of other payments, the second one short of full, five settled batches, and this checkout's payments only in the last one.
  const open = {
    createdAt: new Date(started).toISOString(),
    dueAt: new Date().toISOString(),
    requestExpiresAt: Math.floor(Date.now() / 1000) - 1,
    sessionExpiresAt: Math.floor(Date.now() / 1000) - 1,
  };
  for (let index = 0; index < 2; index += 1) host.anet.add({ invoice: invoiceRef, status: "voided", submittedAt: started });
  const payments = [0, 1].map(() => host.anet.add({ invoice: invoiceRef, submittedAt: started, batchId: "105", status: "settledSuccessfully", settledAt: started + 105_000 }));
  for (let batch = 101; batch < 105; batch += 1) host.anet.add({ invoice: "other", submittedAt: started, batchId: String(batch), status: "settledSuccessfully", settledAt: started + batch * 1000 });
  for (let index = 0; index < 1996; index += 1) host.anet.add({ invoice: "other", submittedAt: Date.now() });
  await age(host, "attempts", open);
  const paid = await measure("start, form ran out, payment only in the fifth settled batch", () => host.call<AnetStartResult>("settlement/start", anetInput()));
  assert.deepEqual([paid.outcome, paid.reason, paid.formToken], ["paid", "paid_twice", null]);

  const unread = { ...open, status: "open", paymentId: null, reason: null };
  await age(host, "attempts", unread);
  assert.equal((await measure("verify, the same", () => verify(host))).outcome, "paid");
  await age(host, "attempts", unread);
  // The notice of a refund whose payment is not recorded yet, then one for a payment this account can't read.
  const refund = host.anet.refundInInterface(payments[0].transId, 100);
  const told = await measure("webhook, refund before its payment", () => deliver(host, anetNotice("refund.created", refund)));
  assert.ok(told.ok);
  assert.deepEqual([told.data.result!.outcome, kinds(told.data.result!.events).at(-1)], ["paid", "partial_refund"]);
  await age(host, "attempts", unread);
  const blind = await measure("webhook, transaction not readable yet", () => deliver(host, anetNotice("authcapture.created", { transId: "245", invoice: invoiceRef })));
  assert.equal(blind.ok ? "accepted" : blind.code, "AUTHORIZE_NET_UNAVAILABLE", "the store answers 5xx, and it comes again");

  assert.equal((await verify(host)).outcome, "paid");

  // A third payment in a sixth batch: where the first look stopped is saved, and the next one goes on from there.
  host.anet.add({ invoice: invoiceRef, submittedAt: started, batchId: "106", status: "settledSuccessfully", settledAt: started + 106_000 });
  const first = await measure("verify, six settled batches", () => verify(host));
  assert.deepEqual([first.outcome, first.more, kinds(first.events).filter(kind => kind === "capture").length], ["paid", true, 2]);
  assert.equal((await host.rows()).attempts[0].data.scannedTo, Math.floor((started + 106_000) / 1000) * 1000);
  const second = await measure("verify again, from the sixth", () => verify(host));
  assert.deepEqual([second.outcome, second.more, kinds(second.events).filter(kind => kind === "capture").length], ["paid", false, 3]);

  await measure("reverse", () => host.call("settlement/reverse", { commandId: "refund-1", attemptId, amountMinor: 100 }));
  await host.fixtures.plugin.storage("operations", "refund-1", {
    ...(await host.rows()).operations[0].data as object, status: "sending", providerOpId: null, refundRef: "demo.lost",
    sentAt: new Date(started).toISOString(), dueAt: new Date().toISOString(),
  });
  assert.equal((await measure("reverse, looking for a lost refund", () => host.call<ReversalResult>("settlement/reverse", { commandId: "refund-1", attemptId, amountMinor: 100 }))).outcome, "review");
}, 60_000);

// ---------------------------------------------------------------------------
// The keys screen
// ---------------------------------------------------------------------------

type Page = { blocks: Array<Record<string, unknown>> };
const texts = (page: unknown) => JSON.stringify(page);
const KEYS = { mode: "test", merchantId: "", apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY };
const save = (host: DirectHost, values: Record<string, string> = {}) =>
  host.admin.submit("/status", "save_authorize_net", { ...KEYS, ...values }) as unknown as Promise<Page>;
const press = (host: DirectHost, action: string) => host.admin.act("/status", action) as unknown as Promise<Page>;
const load = (host: DirectHost) => host.admin.loadPage("/status") as unknown as Promise<Page>;
function assertNoSecrets(page: unknown) {
  const shown = texts(page);
  for (const secret of [LOGIN, LIVE_LOGIN, TRANSACTION_KEY, SIGNATURE_KEY, OTHER_SIGNATURE_KEY]) assert.equal(shown.includes(secret), false);
  assert.doesNotMatch(shown, /synthetic private text/);
  return shown;
}
const live = /Authorize\.net sends them to your store/;

test("three pasted keys are checked, set up once and encrypted, and the page never calls DinkusKit.com again", async () => {
  const host = await store();
  const { anet, stripe } = host;
  await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
  anet.webhooks.push({ webhookId: "demo-other-site", url: "https://other.example/webhooks/payments/authorize-net", status: "active", eventTypes: [] });
  assert.match(texts(await load(host)), /"action_id":"save_authorize_net"/);
  const shown = assertNoSecrets(await save(host, { transactionKey: ` ${TRANSACTION_KEY} ` }));
  assert.match(shown, /Authorize\.net keys saved/);
  assert.match(shown, /Authorize\.net connected: test mode/);
  assert.match(shown, new RegExp(`"Merchant ID","value":"${MERCHANT}"`));
  assert.match(shown, live);
  assert.deepEqual(anet.calls(), ["getMerchantDetailsRequest", "getUnsettledTransactionListRequest", "GET webhooks", "POST webhooks"]);
  const made = anet.webhooks[1];
  assert.equal(made.url, ANET_WEBHOOK_URL);
  for (const event of ["authcapture.created", "capture.created", "void.created", "refund.created", "fraud.approved", "fraud.declined"]) {
    assert.ok((made.eventTypes as string[]).includes(`net.authorize.payment.${event}`), event);
  }
  assert.ok(isEncryptedPluginSetting(await host.inspect.settings.raw("provider_keys")));
  const saved = await host.setting<AnetKeys>("provider_keys");
  assert.deepEqual([saved!.merchantId, saved!.mode, saved!.ready, saved!.webhook], [MERCHANT, "test", true, { webhookId: made.webhookId, url: ANET_WEBHOOK_URL }]);

  anet.requests.length = stripe.requests.length = stripe.elsewhere.length = 0;
  assertNoSecrets(await load(host));
  for (const action of ["check", "connect", "setup_processor", "check_stripe", "disconnect_stripe_anyway"]) await press(host, action);
  assert.deepEqual([anet.requests, stripe.requests, stripe.elsewhere], [[], [], []], "nobody is called, and other buttons do nothing");
  assert.match(assertNoSecrets(await press(host, "check_authorize_net")), /Authorize\.net checked/);
  // Empty fields keep what is saved, so one key can be replaced alone.
  await save(host, { apiLoginId: "", transactionKey: "", signatureKey: OTHER_SIGNATURE_KEY });
  assert.equal((await host.setting<AnetKeys>("provider_keys"))!.signatureKey, OTHER_SIGNATURE_KEY);
  assert.deepEqual([anet.count("POST webhooks"), anet.webhooks.length, stripe.elsewhere], [0, 2, []]);
  trace("8 keys", "3 keys saved: account and Transaction Details API checked, 1 webhook made; check and save again: 0 more; page load: 0 calls to Authorize.net, 0 to DinkusKit.com");
});

test("a closed Transaction Details API, wrong keys and wrong accounts are explained, and nothing is saved", async () => {
  const host = await store();
  const { anet } = host;
  const refused = async (expected: RegExp, values: Record<string, string> = {}) => {
    const before = await host.inspect.settings.raw("provider_keys");
    assert.match(assertNoSecrets(await save(host, values)), expected);
    assert.deepEqual(await host.inspect.settings.raw("provider_keys"), before);
  };
  await refused(/Paste all three keys/, { signatureKey: "" });
  await refused(/That isn't a Signature Key/, { signatureKey: "demo-signature" });
  assert.deepEqual(anet.requests, [], "nothing incomplete is sent");
  anet.detailsApi = false;
  await refused(/Turn on the Transaction Details API.*Account > Transaction Details API and enable it.*E00011.*Nothing was saved/);
  trace("8 keys", "E00011: the page says to turn on Account > Transaction Details API, nothing saved");
  anet.detailsApi = true;
  await refused(/didn't accept these keys/, { transactionKey: "demo-wrong" });
  await refused(/didn't accept these keys/, { mode: "live" });
  await refused(new RegExp(`doesn't match.*account ${MERCHANT}`), { merchantId: OTHER_MERCHANT });
  anet.accounts.get(LOGIN)!.currencies = ["CAD"];
  await refused(/doesn't take US dollars/);
  delete anet.accounts.get(LOGIN)!.currencies;
  anet.before = () => { throw new Error("synthetic private text"); };
  await refused(/couldn't be reached/);
  anet.before = undefined;

  await save(host);
  anet.detailsApi = false;
  await refused(/Turn on the Transaction Details API/);
  anet.detailsApi = true;
  // D18: with zero open work, switching account/mode/provider succeeds cleanly and retires old webhook.
  await save(host, { apiLoginId: "demo-other" });
  assert.equal((await host.setting<AnetKeys>("provider_keys"))!.merchantId, OTHER_MERCHANT);
  await save(host, { mode: "live", apiLoginId: LIVE_LOGIN });
  assert.equal((await host.setting<AnetKeys>("provider_keys"))!.mode, "live");
  const page = texts(await host.admin.submit("/status", "save_stripe_key", { stripeKey: TEST_KEY }));
  assert.match(page, /Stripe key saved/);
  assert.deepEqual(anet.webhooks, []);
  trace("8 keys", "D18 switch across account, mode, and provider succeeds cleanly when no work is open");
});

test("live needs the exact word, and an account in Test Mode opens no checkout", async () => {
  const host = await store();
  const { anet } = host;
  await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
  await save(host, { mode: "LIVE" });
  assert.ok(anet.requests.every(request => request.mode === "test"));
  assert.equal((await host.setting<AnetKeys>("provider_keys"))!.mode, "test");
  await press(host, "disconnect_authorize_net");

  anet.requests.length = 0;
  anet.accounts.get(LIVE_LOGIN)!.isTestMode = true;
  const off = assertNoSecrets(await save(host, { mode: "live", apiLoginId: LIVE_LOGIN }));
  assert.match(off, /Your Authorize\.net account is in Test Mode.*Checkout stays closed until then/);
  assert.ok(anet.requests.every(request => request.mode === "live"));
  assert.equal((await host.trusted("settlement/start", anetInput({ mode: "live" })) as { code: string }).code, "ACCOUNT_NOT_READY");
  anet.accounts.get(LIVE_LOGIN)!.isTestMode = false;
  assert.match(texts(await press(host, "check_authorize_net")), /Authorize\.net connected: live mode/);
  const started = await host.call<AnetStartResult>("settlement/start", { ...anetInput({ mode: "live" }), flow: "accept_ui" });
  assert.equal(started.acceptUi?.scriptUrl, "https://js.authorize.net/v3/AcceptUI.js");
  const warned = await press(host, "disconnect_authorize_net");
  assert.match(texts(warned), /Some payments aren't finished/);
  assert.match(texts(await press(host, "disconnect_authorize_net_anyway")), /Authorize\.net disconnected/);
});

test("a localhost store is saved and polled; its notices still work if the owner sets a webhook up", async () => {
  const host = await store({ siteUrl: "http://localhost:4321" });
  await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
  const shown = assertNoSecrets(await save(host));
  assert.match(shown, /Authorize\.net keys saved/);
  assert.match(shown, /checked every minute, if your store is set up for it\. Authorize\.net can only send updates to a public HTTPS address/);
  assert.equal(host.anet.calls().some(call => call.endsWith("webhooks")), false);
  assert.equal((await host.setting<AnetKeys>("provider_keys"))!.webhook, null);
  trace("9 polling", "http://localhost: saved with no webhook, page says checked every minute");
});

test("a webhook Authorize.net turned off is turned back on, or the page stops claiming it works", async () => {
  const host = await store();
  const { anet } = host;
  await save(host);
  const webhook = async () => (await host.setting<AnetKeys>("provider_keys"))!.webhook;
  const first = await webhook();
  // What Authorize.net does after ten failed deliveries.
  anet.webhooks[0].status = "inactive";
  assert.match(texts(await press(host, "check_authorize_net")), live);
  assert.deepEqual([anet.webhooks[0].status, await webhook(), anet.webhooks.length], ["active", first, 1]);

  anet.before = request => request.name === "GET webhooks" ? new Response("busy", { status: 503 }) : undefined;
  assert.match(texts(await press(host, "check_authorize_net")), live);
  assert.deepEqual(await webhook(), first, "a list that can't be read says nothing about the webhook");

  for (const [what, act, name] of [
    ["turned off", () => { anet.webhooks[0].status = "inactive"; }, "PUT webhooks"], ["deleted", () => { anet.webhooks.length = 0; }, "POST webhooks"],
  ] as const) {
    act();
    anet.before = request => request.name === name ? new Response("{}", { status: 500 }) : undefined;
    const shown = assertNoSecrets(await press(host, "check_authorize_net"));
    assert.match(shown, /Authorize\.net stopped sending payment updates/, what);
    assert.match(shown, /checked every minute.*Payments couldn't set up a webhook in Authorize\.net.*Check Authorize\.net to try again/, what);
    assert.doesNotMatch(shown, live);
    assert.equal(await webhook(), null);
    assert.doesNotMatch(texts(await load(host)), live);
    anet.before = undefined;
    assert.match(texts(await press(host, "check_authorize_net")), live);
  }
  // An answer that doesn't show an active webhook is not a repair either.
  anet.webhooks[0].status = "inactive";
  anet.before = request => request.name === "PUT webhooks" ? Response.json(anet.webhooks[0]) : undefined;
  assert.doesNotMatch(texts(await press(host, "check_authorize_net")), live);
  trace("9 polling", "webhook turned off: turned back on; repair refused: forgotten, page says updates stopped and falls back to checking; list unreadable: kept; next check repairs it");
});

test("without the store's proof key no checkout starts, so no payment can go unproven", async () => {
  const host = await store();
  await save(host);
  assert.match(texts(await load(host)), /Authorize\.net is connected, but checkout is closed/);
  host.anet.requests.length = 0;
  assert.equal((await host.trusted("settlement/start", anetInput()) as { code: string }).code, "HOST_KEY_MISSING");
  assert.deepEqual([host.anet.requests, (await host.rows()).attempts], [[], []]);
});

test("a populated v0.7.0 direct store upgrades cleanly with flat provider_keys and a flow-less legacy hosted attempt", async () => {
  const host = await store();
  // Seed flat v0.7.0 provider_keys (no clientKey, no { active, draining } envelope).
  await host.connectAnet();
  const initialKeys = await host.setting<AnetKeys>("provider_keys");
  assert.equal(initialKeys!.clientKey, undefined);
  const initialBinding = initialKeys!.binding;

  // Create a hosted attempt via the released v0.7.0 contract (omitting `flow`) and reshape it into a flow-less legacy D1 row.
  const preUpgrade = await host.call<AnetStartResult>("settlement/start", anetInput());
  assert.ok(preUpgrade.formToken);
  assert.equal(preUpgrade.hostedUrl, "https://test.authorize.net/payment/payment");
  assert.equal(preUpgrade.acceptUi, null);
  const legacyRow = { ...(await host.rows()).attempts[0].data as Record<string, unknown> };
  delete legacyRow.flow;
  delete legacyRow.cancelRequested;
  delete legacyRow.inFlightSubmission;
  const nowSec = Math.floor(Date.now() / 1000);
  Object.assign(legacyRow, {
    sessionId: "legacy-v070-token-001",
    sessionUrl: "https://test.authorize.net/payment/payment",
    sessionCreatedAt: nowSec,
    sessionExpiresAt: nowSec + 900,
    requestExpiresAt: nowSec + 900,
  });
  await host.fixtures.plugin.storage("attempts", attemptId, legacyRow);

  // Revisiting the pre-upgrade attempt returns its existing hosted token without minting a replacement.
  const hostedCallsBefore = host.anet.count("getHostedPaymentPageRequest");
  const revisit = await host.call<AnetStartResult>("settlement/start", anetInput());
  assert.equal(revisit.formToken, "legacy-v070-token-001");
  assert.equal(revisit.hostedUrl, "https://test.authorize.net/payment/payment");
  assert.equal(host.anet.count("getHostedPaymentPageRequest"), hostedCallsBefore);

  // Cancelling the pre-upgrade attempt before 20m refuses with PAYMENT_HELD and sends zero void/refund calls.
  const earlyCancel = await host.call<{ cancelOutcome: string; reason: string | null }>("settlement/cancel", { attemptId });
  assert.deepEqual([earlyCancel.cancelOutcome, earlyCancel.reason], ["held", "PAYMENT_HELD"]);
  assert.equal(host.anet.count("createTransactionRequest"), 0);

  // New consumer omitting `flow` still receives legacy Accept Hosted `{ formToken, hostedUrl }`.
  const v7Caller = await host.call<AnetStartResult>("settlement/start", anetInput({ orderId: "order:1002" }, { attemptId: "attempt-1002" }));
  assert.ok(v7Caller.formToken);
  assert.equal(v7Caller.acceptUi, null);

  // Opt-in AcceptUI.js lazily backfills `clientKey` onto encrypted `provider_keys` without changing `binding`.
  host.anet.publicClientKey = "v070-backfilled-client-key";
  const uiStart = await host.call<AnetStartResult>("settlement/start", { ...anetInput({ orderId: "order:1003" }, { attemptId: "attempt-1003" }), flow: "accept_ui" });
  assert.equal(uiStart.acceptUi?.clientKey, "v070-backfilled-client-key");
  assert.equal(uiStart.formToken, null);
  const upgradedKeys = await host.setting<AnetKeys>("provider_keys");
  assert.equal(upgradedKeys!.clientKey, "v070-backfilled-client-key");
  assert.equal(upgradedKeys!.binding, initialBinding);
  assert.ok(isEncryptedPluginSetting(await host.inspect.settings.raw("provider_keys")));

  // The pre-upgrade row still verifies cleanly against the same binding.
  assert.equal((await verify(host)).outcome, "open");
  trace("10 v0.7.0 upgrade", "flat provider_keys + flow-less D1 attempt: existing token preserved, cancel PAYMENT_HELD before 20m, omitted flow stays hosted, clientKey backfilled without changing binding");
});

test("D5/D6/D9 runtime: settlement/capabilities, pre-creation cancel tombstone, and submit displayedTotal/idempotencyKey in sandbox", async () => {
  const host = await store();
  await host.connectAnet();

  // D5: capabilities preflight succeeds with versioned ack and rejects version skew.
  const caps = await host.call<{ ok: boolean; protocolVersion: number; schema: string; tombstoneSchema: string }>("settlement/capabilities", { protocolVersion: 1 });
  assert.equal(caps.ok, true);
  assert.equal(caps.protocolVersion, 1);
  assert.match(caps.schema, /settlement-capabilities\/v1$/);
  const badCaps = await host.trusted("settlement/capabilities", { protocolVersion: 99 });
  assert.equal(badCaps.ok, false);
  if (!badCaps.ok) assert.equal(badCaps.code, "PROTOCOL_VERSION_MISMATCH");

  // D6: verify probe on absent attempt keeps UNKNOWN_ATTEMPT; pre-creation cancel persists tombstone and fences start.
  const probe = await host.trusted("settlement/verify", { attemptId: "dinkus-host:handshake" });
  assert.equal(probe.ok, false);
  if (!probe.ok) assert.equal(probe.code, "UNKNOWN_ATTEMPT");
  const preCancel = await host.call<{ outcome: string; cancelOutcome: string; more: boolean }>("settlement/cancel", { attemptId: "attempt-pre-tombstone" });
  assert.deepEqual([preCancel.outcome, preCancel.cancelOutcome, preCancel.more], ["not-created", "not-created", false]);
  const repeatCancel = await host.call<{ outcome: string; cancelOutcome: string }>("settlement/cancel", { attemptId: "attempt-pre-tombstone" });
  assert.deepEqual([repeatCancel.outcome, repeatCancel.cancelOutcome], ["not-created", "not-created"]);
  const fencedStart = await host.call<AnetStartResult>("settlement/start", {
    ...anetInput({ orderId: "order:fenced-rt", lockVersion: 2 }, { attemptId: "attempt-pre-tombstone" }),
    flow: "accept_ui",
  });
  assert.deepEqual([fencedStart.outcome, fencedStart.orderId, fencedStart.lockVersion, fencedStart.acceptUi], ["not-created", "order:fenced-rt", 2, null]);
  assert.equal(host.anet.count("createTransactionRequest"), 0);

  // D9: submit validates displayedTotal against frozen attempt total and rejects mismatches with zero charges.
  host.anet.publicClientKey = "rt-client-key-d9";
  await host.call("settlement/start", { ...anetInput({ orderId: "order:d9-rt" }, { attemptId: "attempt-d9-rt" }), flow: "accept_ui" });
  const badTotal = await host.trusted("settlement/submit", {
    attemptId: "attempt-d9-rt",
    submissionId: "sub-d9-bad-total",
    displayedTotal: "9999",
    idempotencyKey: "idem-d9-1",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-d9-bad" },
  });
  assert.equal(badTotal.ok, false);
  if (!badTotal.ok) assert.equal(badTotal.code, "ATTEMPT_MISMATCH");
  assert.equal(host.anet.count("createTransactionRequest"), 0);
  const paid = await host.call<{ outcome: string }>("settlement/submit", {
    attemptId: "attempt-d9-rt",
    submissionId: "sub-d9-ok",
    displayedTotal: "2500",
    idempotencyKey: "idem-d9-2",
    opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-d9-ok" },
  });
  assert.equal(paid.outcome, "paid");
});
