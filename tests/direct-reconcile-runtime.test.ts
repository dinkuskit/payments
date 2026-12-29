import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { AnetKeys } from "../src/direct/keys.js";
import { verifyFinancialEvent } from "../src/direct/evidence.js";
import type { ReconcileResult } from "../src/direct/reconcile.js";
import type { ReversalResult } from "../src/direct/service.js";
import { countBridgeCalls, dinkuskitCalls, directHost, proofRing, type DirectHost } from "./helpers/direct-host.js";
import { anetInput, MERCHANT } from "./helpers/fake-anet.js";
import { ACCOUNT, startInput } from "./helpers/fake-stripe.js";

// The schedule in the built plugin, in EmDash's real sandbox on local D1. No webhook and no returning
// shopper tells it anything, and every DinkusKit.com address fails before it leaves the sandbox.

const hosts: DirectHost[] = [];
async function store() {
  const host = await directHost();
  hosts.push(host);
  return host;
}
afterEach(async () => {
  vi.restoreAllMocks();
  assert.deepEqual(dinkuskitCalls, []);
  for (const host of hosts.splice(0).reverse()) {
    assert.deepEqual([host.stripe.elsewhere, host.anet.elsewhere], [[], []]);
    await host.dispose();
  }
});
/** Prints one line of the trace the pull request quotes. No key, token or signature is ever passed in. */
const trace = (item: string, line: string) => console.log(`[${item}] ${line}`);
const attemptId = "attempt-1001";
const MINUTE = 60_000, DAY = 86_400_000;
const ago = (time: number) => new Date(Date.now() - time).toISOString();

/** One call of the store's schedule. The plugin's own count has to be the bridge's. */
async function tick(host: DirectHost): Promise<ReconcileResult> {
  const bridge = countBridgeCalls();
  const answer = await host.call<ReconcileResult>("settlement/reconcile", {}).finally(bridge.restore);
  assert.equal(answer.summary.calls, bridge.calls.length, "every call is counted");
  assert.ok(bridge.calls.length <= 30, `${bridge.calls.length} calls`);
  const ring = await proofRing();
  for (const { evidence, proof } of answer.proofs) assert.equal(await verifyFinancialEvent(evidence, proof, ring), true);
  return answer;
}
/** Tick as the store does until nothing more is waiting, and hand every proof to a Commerce that saves it. */
async function settle(host: DirectHost, item: string, what: string, least = 1) {
  const told: string[] = [], calls: number[] = [];
  let last!: ReconcileResult;
  for (let count = 0; count < 12 && (count < least || last.more); count += 1) {
    last = await tick(host);
    assert.equal(last.summary.problem, null);
    calls.push(last.summary.calls);
    told.push(...last.proofs.map(({ evidence }) => `${evidence.operationType} ${evidence.amountMinor}`));
    if (last.proofs.length > 0) await host.call("settlement/ack", { ledgerIds: last.proofs.map(({ ledgerId }) => ledgerId) });
  }
  assert.equal(last.more, false);
  trace(item, `${what}: ${told.join(", ") || "no new proof"}; calls per tick ${calls.join(", ")} of 30`);
  return { told, last };
}
/** Local D1 has no other clock, so what is saved is made older. */
async function change(host: DirectHost, collection: "attempts" | "operations" | "ledger", changes: object, id?: string) {
  for (const row of (await host.rows())[collection]) {
    if (id === undefined || row.id === id) await host.fixtures.plugin.storage(collection, row.id, { ...row.data as object, ...changes });
  }
}
type Cursor = { value: string; updatedAt: string };
type Sweep = { settledTo: number; since: number; scan: { at: number }; health: { status: string; next: number } };
async function changeSweep(host: DirectHost, edit: (sweep: Sweep) => void) {
  const id = `authorize_net:${MERCHANT}:test`;
  const saved = (await host.inspect.storage.get<Cursor>("cursors", id))!;
  const state = JSON.parse(saved.value) as { sweep: Sweep };
  edit(state.sweep);
  await host.fixtures.plugin.storage("cursors", id, { ...saved, value: JSON.stringify(state) });
}
const attempt = async (host: DirectHost) => (await host.rows()).attempts[0].data as { status: string; reason: string | null };
const operation = async (host: DirectHost) => (await host.rows()).operations[0].data as { status: string; reason: string | null };
const page = async (host: DirectHost) => JSON.stringify(await host.admin.loadPage("/status"));

for (const provider of ["stripe", "authorize_net"] as const) {
  const name = provider === "stripe" ? "Stripe" : "Authorize.net";
  test(`${name}: only the store's own code can run the schedule; everyone else causes no provider call, no read and no write`, async () => {
    const host = await store();
    const fake = host[provider === "stripe" ? "stripe" : "anet"];
    await (provider === "stripe" ? host.connect() : host.connectAnet());
    await host.call("settlement/start", (provider === "stripe" ? startInput : anetInput)());
    fake.pay();
    fake.requests.length = 0;
    const everything = async () => ({ ...await host.rows(), cursors: await host.inspect.storage.list("cursors"), keys: await host.inspect.settings.raw("provider_keys") });
    const before = await everything();
    const admin = await host.signIn("owner@example.test", 50);
    for (const [who, headers, status, code] of [
      ["anonymous", {}, 401, "UNAUTHORIZED"],
      ["Editor, signed in", await host.signIn("packer@example.test", 40), 403, "FORBIDDEN"],
      ["API token without admin scope", await host.apiToken(admin, ["content:read"]), 403, "INSUFFICIENT_SCOPE"],
      ["Administrator, signed in", admin, 400, "ROUTE_ERROR"],
      ["Administrator's API token, admin scope", await host.apiToken(admin, ["admin"]), 400, "ROUTE_ERROR"],
    ] as Array<[string, Record<string, string>, number, string]>) {
      const bridge = countBridgeCalls();
      const answer = await host.http("POST", `/plugins/${host.pluginId}/settlement/reconcile`, {}, headers).finally(bridge.restore);
      assert.deepEqual([answer.status, answer.body.error?.code], [status, code], who);
      if (code === "ROUTE_ERROR") assert.match(answer.body.error!.message, /\bSTORE_ONLY: /);
      assert.deepEqual([bridge.calls, fake.requests, await everything()], [[], [], before], who);
      trace("1 callers", `${name}, ${who}: ${status} ${code}${code === "ROUTE_ERROR" ? " (STORE_ONLY)" : ""}, providerCalls=0, reads=0, rowsChanged=0`);
    }
    for (const method of ["GET", "PUT", "DELETE"]) {
      assert.equal((await host.http(method, `/plugins/${host.pluginId}/settlement/reconcile`, undefined, admin)).status, 405, method);
    }
    assert.deepEqual(await everything(), before);
    const answer = await tick(host);
    assert.deepEqual([answer.status, answer.proofs.map(({ evidence }) => evidence.operationType)], ["ok", ["capture"]]);
    trace("1 callers", `${name}, the store's own code, nobody signed in: ok, 1 capture found, ${answer.summary.calls} calls (${fake.requests.length} to ${name})`);
  }, 60_000);
}

test("Stripe: the schedule alone finds a payment, refunds, one that failed later, disputes and a crashed refund", async () => {
  const host = await store();
  const { stripe } = host;
  await host.connect();
  await host.call("settlement/start", startInput());
  const paymentId = stripe.pay();

  // Commerce was down for the first hand-out, so the same event comes again.
  const first = await tick(host);
  assert.deepEqual(first.proofs.map(({ evidence }) => evidence.operationType), ["capture"]);
  assert.deepEqual((await tick(host)).proofs, [], "not again at once");
  await change(host, "ledger", { dueAt: ago(1000) });
  const again = await tick(host);
  assert.deepEqual(again.proofs, first.proofs);
  await host.call("settlement/ack", { ledgerIds: [first.proofs[0].ledgerId] });
  trace("2 Stripe", `missed payment: capture 2500; not acknowledged, so handed out again and the same; calls per tick ${first.summary.calls}, ${again.summary.calls} of 30`);

  stripe.refundInDashboard(paymentId, 700);
  assert.deepEqual((await settle(host, "2 Stripe", "refund made in the Dashboard")).told, ["partial_refund 700"]);

  // A refund whose answer was lost: the page's own call says pending, the schedule finishes it.
  stripe.after = request => { if (request.method === "POST" && request.path === "/v1/refunds") { stripe.after = undefined; throw new Error("lost"); } };
  const command = { commandId: "refund-1", attemptId, amountMinor: 500 };
  assert.equal((await host.call<ReversalResult>("settlement/reverse", command)).outcome, "pending");
  await change(host, "operations", { dueAt: ago(1000) });
  assert.deepEqual((await settle(host, "2 Stripe", "refund whose answer was lost")).told, ["partial_refund 500"]);
  assert.deepEqual([(await operation(host)).status, stripe.refunds.length], ["done", 2]);

  const dispute = stripe.dispute(paymentId, "needs_response", 1300);
  assert.deepEqual((await settle(host, "2 Stripe", "dispute opened")).told, ["dispute_opened 1300"]);
  stripe.closeDispute(dispute, "won");
  assert.deepEqual((await settle(host, "2 Stripe", "dispute won")).told, ["dispute_won 1300"]);
  stripe.closeDispute(stripe.dispute(paymentId, "needs_response", 1300), "lost");
  assert.deepEqual((await settle(host, "2 Stripe", "another dispute, lost")).told, ["dispute_opened 1300", "dispute_lost 1300"]);

  assert.doesNotMatch(await page(host), /A test refund|A refund didn't reach the shopper/);
  stripe.settleRefund(stripe.refunds.at(-1)!, "failed");
  await settle(host, "2 Stripe", "the Dashboard refund failed after it had succeeded");
  assert.deepEqual(await attempt(host), { ...await attempt(host), status: "review", reason: "refund_failed" });
  const notice = await page(host);
  assert.match(notice, /A test refund didn't go through.*Order order:1001: the test refund failed or was cancelled at Stripe/);
  assert.doesNotMatch(notice, /Pay the shopper back/);
  trace("2 Stripe", "attempt is in review (refund_failed), and Payment settings tells the owner which order");
}, 60_000);

test("Stripe: an abandoned page and an attempt whose answer was lost are ended from the event list", async () => {
  const host = await store();
  await host.connect();
  await host.call("settlement/start", startInput());
  host.stripe.expire();
  host.stripe.requests.length = 0;
  const { last } = await settle(host, "2 Stripe", "abandoned page");
  assert.deepEqual(last.summary.ended, [{ attemptId, orderId: "order:1001", lockVersion: 1, outcome: "expired-unpaid" }]);
  assert.deepEqual(host.stripe.calls(), ["GET /v1/events"], "no call for the cart itself");

  host.stripe.after = request => { if (request.method === "POST") { host.stripe.after = undefined; throw new Error("lost"); } };
  assert.equal((await host.call<{ outcome: string }>("settlement/start", startInput({ orderId: "order:1002" }, { attemptId: "attempt-1002" }))).outcome, "unknown");
  await change(host, "attempts", { dueAt: ago(1000) }, "attempt-1002");
  await settle(host, "2 Stripe", "page whose answer was lost");
  assert.equal(host.stripe.sessions.size, 2, "asked again with the same key, Stripe gave the same page");
  assert.equal(((await host.rows()).attempts.find(({ id }) => id === "attempt-1002")!.data as { status: string }).status, "open");
}, 60_000);

test("Authorize.net: the schedule alone finds payments, refunds, voids and chargebacks, and finishes a refund refused with 54", async () => {
  const host = await store();
  const { anet } = host;
  await host.connectAnet();
  await host.call("settlement/start", anetInput());
  const held = anet.hold();
  await settle(host, "3 Authorize.net", "held payment");
  assert.deepEqual([(await attempt(host)).status, (await attempt(host)).reason], ["held", "held_for_review"]);
  Object.assign(held, { status: "capturedPendingSettlement", code: 1 });
  assert.deepEqual((await settle(host, "3 Authorize.net", "approved, and its notice was lost", 3)).told, ["capture 2500"]);

  anet.settle();
  const byHand = anet.refundInInterface(held.transId, 700);
  assert.deepEqual((await settle(host, "3 Authorize.net", "refund made in the Merchant Interface, notice lost", 3)).told, ["partial_refund 700"]);
  assert.doesNotMatch(await page(host), /A test refund|A refund didn't reach the shopper/);

  // Ours is refused with 54 first. Nothing was sent back, so it may be tried again an hour later.
  const refuse54 = () => Response.json({ transactionResponse: { responseCode: "3", transId: "0", errors: [{ errorCode: "54" }] }, messages: { resultCode: "Error" } });
  anet.before = request => ((request.body.transactionRequest as { transactionType?: string } | undefined)?.transactionType === "refundTransaction" ? refuse54() : undefined);
  const command = { commandId: "refund-1", attemptId, amountMinor: 500 };
  assert.equal((await host.call<ReversalResult>("settlement/reverse", command)).outcome, "pending");
  assert.deepEqual([(await operation(host)).status, (await operation(host)).reason], ["waiting_settlement", "refund_54"]);
  anet.before = undefined;
  await change(host, "operations", { dueAt: ago(1000) });
  assert.deepEqual((await settle(host, "3 Authorize.net", "refund first refused with 54", 3)).told, ["partial_refund 500"]);
  assert.deepEqual([(await operation(host)).status, anet.transactions.filter(tx => tx.refTransId).length], ["done", 2]);

  anet.voidInInterface(byHand.transId);
  await settle(host, "3 Authorize.net", "the refund made by hand was voided before it settled", 3);
  assert.deepEqual([(await attempt(host)).status, (await attempt(host)).reason], ["review", "refund_voided"]);
  const notice = await page(host);
  assert.match(notice, /A test refund didn't go through.*Order order:1001: the test refund failed or was cancelled at Authorize\.net/);
  assert.doesNotMatch(notice, /Pay the shopper back/);

  // Only the daily look over old batches shows a chargeback.
  held.status = "chargeback";
  await changeSweep(host, sweep => { sweep.scan.at -= DAY; });
  assert.deepEqual((await settle(host, "3 Authorize.net", "chargeback, found by the daily look", 8)).told, ["dispute_opened 2500"]);
  assert.equal((await attempt(host)).reason, "payment_chargeback");
}, 60_000);

test("Authorize.net: a checkout paid twice alerts the owner until the extra payment is given back", async () => {
  const host = await store();
  const { anet } = host;
  await host.connectAnet();
  await host.call("settlement/start", anetInput());
  anet.pay();
  const extra = anet.pay();
  assert.deepEqual((await settle(host, "4 paid twice", "two payments on one checkout", 3)).told, ["capture 2500", "capture 2500"]);
  assert.deepEqual([(await attempt(host)).status, (await attempt(host)).reason], ["paid", "paid_twice"]);
  assert.match(await page(host), /A test checkout was paid twice.*Order order:1001: .*sandbox/);
  anet.voidInInterface(extra.transId);
  assert.deepEqual((await settle(host, "4 paid twice", "the extra one voided in the Merchant Interface", 3)).told, ["void 2500"]);
  assert.equal((await attempt(host)).reason, null);
  assert.doesNotMatch(await page(host), /paid twice/);
  trace("4 paid twice", "alert on Payment settings while the extra payment stands, gone once it is given back");
}, 60_000);

test("Authorize.net: a payment that fails to settle after it was recorded alerts the owner until it settles after all", async () => {
  const host = await store();
  const { anet } = host;
  await host.connectAnet();
  await host.call("settlement/start", anetInput());
  const payment = anet.pay();
  assert.deepEqual((await settle(host, "4 not settled", "a payment is recorded", 3)).told, ["capture 2500"]);
  assert.doesNotMatch(await page(host), /never reached you|A test payment failed/);
  Object.assign(payment, { status: "settlementError" });
  assert.deepEqual((await settle(host, "4 not settled", "it fails to settle", 3)).told, []);
  assert.deepEqual([(await attempt(host)).status, (await attempt(host)).reason], ["review", "payment_settlementError"]);
  const notice = await page(host);
  assert.match(notice, /A test payment failed or was returned.*Order order:1001: /);
  assert.doesNotMatch(notice, /shopper has paid another way/);
  Object.assign(payment, { status: "settledSuccessfully", batchId: "late", settledAt: Date.now() });
  await settle(host, "4 not settled", "it settles in a later batch", 4);
  assert.deepEqual([(await attempt(host)).status, (await attempt(host)).reason], ["paid", null]);
  assert.doesNotMatch(await page(host), /never reached you|A test payment failed/);
}, 60_000);

test("Authorize.net: once a day its webhook is checked, repaired, or said to be broken", async () => {
  const host = await store();
  const { anet } = host;
  await host.connectAnet({ webhook: null });
  const webhook = async () => (await host.setting<AnetKeys>("provider_keys"))!.webhook;
  const daily = async () => { await changeSweep(host, sweep => { sweep.health.next = 0; }); return (await tick(host)).webhookHealth?.status; };
  assert.equal((await tick(host)).webhookHealth?.status, "repaired");
  assert.deepEqual([anet.webhooks.length, (await webhook())?.webhookId], [1, anet.webhooks[0].webhookId]);
  const looks = anet.count("GET webhooks");
  await tick(host);
  assert.equal(anet.count("GET webhooks"), looks, "once a day only");
  assert.equal(await daily(), "active");
  // What Authorize.net does by itself after ten failed deliveries.
  anet.webhooks[0].status = "inactive";
  assert.equal(await daily(), "repaired");
  assert.equal(anet.webhooks[0].status, "active");
  anet.webhooks[0].status = "inactive";
  anet.before = request => request.name === "PUT webhooks" ? new Response("{}", { status: 500 }) : undefined;
  assert.equal(await daily(), "broken");
  assert.equal(await webhook(), null);
  assert.match(await page(host), /Payments couldn't set up a webhook in Authorize\.net/);
  trace("5 webhook", "daily look: made when missing, active, turned off and turned back on, broken when the repair is refused; keys kept, each within 30 calls");
}, 60_000);

for (const provider of ["stripe", "authorize_net"] as const) {
  test(`${provider}: with everything due at once no tick passes EmDash's 30 calls, and all of it gets done`, async () => {
    const host = await store();
    const isStripe = provider === "stripe";
    await (isStripe ? host.connect() : host.connectAnet());
    const carts = 8;
    for (let number = 1; number <= carts; number += 1) {
      await host.call("settlement/start", (isStripe ? startInput : anetInput)({ orderId: `order:${number}` }, { attemptId: `attempt-${number}` }));
      if (isStripe) host.stripe.pay(); else host.anet.pay();
    }
    if (!isStripe) host.anet.settle();
    // Two are known already, with a refund by hand and one of ours that is not finished.
    for (const number of [1, 2]) {
      await host.call("settlement/verify", { attemptId: `attempt-${number}` });
      const { paymentId } = (await host.rows()).attempts.find(({ id }) => id === `attempt-${number}`)!.data as { paymentId: string };
      if (isStripe) { host.stripe.refundInDashboard(paymentId, 300); host.stripe.dispute(paymentId, "lost", 100); }
      else host.anet.refundInInterface(paymentId, 300);
      const lost = () => { throw new Error("lost"); };
      if (isStripe) host.stripe.after = request => { if (request.method === "POST") lost(); };
      else host.anet.after = request => { if (request.name === "createTransactionRequest") lost(); };
      await host.call("settlement/reverse", { commandId: `refund-${number}`, attemptId: `attempt-${number}`, amountMinor: 200 });
      host.stripe.after = host.anet.after = undefined;
    }
    for (const collection of ["attempts", "operations", "ledger"] as const) await change(host, collection, { dueAt: ago(5 * MINUTE) });
    const calls: number[] = [];
    const told = new Set<string>();
    for (let count = 0; count < 40; count += 1) {
      const answer = await tick(host);
      calls.push(answer.summary.calls);
      for (const { ledgerId } of answer.proofs) told.add(ledgerId);
      if (answer.proofs.length > 0) await host.call("settlement/ack", { ledgerIds: answer.proofs.map(({ ledgerId }) => ledgerId) });
      // Work put off for a minute or an hour is due again, as if that time had passed.
      if (count % 4 === 3) for (const collection of ["attempts", "operations"] as const) {
        for (const { id, data } of (await host.rows())[collection]) if ((data as { dueAt: string | null }).dueAt) await change(host, collection, { dueAt: ago(1000) }, id);
      }
    }
    const { attempts, operations, ledger } = await host.rows();
    assert.deepEqual(new Set(attempts.map(({ data }) => (data as { status: string }).status)), new Set(["paid"]));
    assert.deepEqual(operations.map(({ data }) => (data as { status: string }).status), ["done", "done"]);
    const wanted = isStripe ? carts + 2 * 4 : carts + 2 * 2;
    assert.deepEqual([ledger.length, told.size, ledger.every(({ data }) => (data as { ackedAt: string | null }).ackedAt)], [wanted, wanted, true]);
    const id = isStripe ? `stripe:${ACCOUNT}:test` : `authorize_net:${MERCHANT}:test`;
    assert.ok(await host.inspect.storage.get("cursors", id));
    trace("6 calls", `${provider}, ${carts} payments, refunds${isStripe ? ", disputes" : ""} and 2 crashed reversals due at once: most calls in a tick ${Math.max(...calls)} of 30, ${ledger.length} events handed out and acknowledged once`);
  }, 120_000);
}

test("Payment settings keeps recent alerts separate by provider and payment mode, regardless of the current account", async () => {
  const host = await store();
  await host.connect();
  await host.call("settlement/start", startInput());
  const [row] = (await host.rows()).attempts;
  // These are saved attempts, not a switch to live keys. The connected account is Stripe in test mode.
  const add = (id: string, changes: object) => host.fixtures.plugin.storage("attempts", id, { ...row.data as object, id, invoiceRef: id, orderId: `order:${id}`, mode: "live", status: "review", dueAt: null, ...changes });
  for (let number = 0; number < 105; number += 1) await add(`old-${number}`, { reason: "refund_failed", updatedAt: ago(100 * DAY) });
  assert.doesNotMatch(await page(host), /"variant":"alert"/);
  await add("new-stripe", { reason: "refund_failed", updatedAt: ago(DAY) });
  await add("new-anet", { reason: "refund_voided", provider: "authorize_net", updatedAt: ago(DAY) });
  await add("new-twice", { reason: "paid_twice", provider: "authorize_net", updatedAt: ago(200 * DAY) });
  await add("old-unsettled", { reason: "payment_declined", provider: "authorize_net", updatedAt: ago(100 * DAY) });
  await add("new-unsettled", { reason: "payment_returnedItem", provider: "authorize_net", updatedAt: ago(DAY) });
  await add("new-dispute", { reason: "payment_chargeback", provider: "authorize_net", updatedAt: ago(DAY) });
  for (let i = 0; i < 6; i += 1) await add(`sandbox-${i}`, { mode: "test", reason: "refund_voided", provider: "authorize_net", updatedAt: ago(1000) });
  const { blocks } = await host.admin.loadPage("/status");
  const shown = JSON.stringify(blocks);
  assert.match(shown, /Live order order:new-unsettled: the card was approved, then the payment failed to settle or was returned/);
  assert.doesNotMatch(shown, /order:new-dispute/);
  assert.match(shown, /Live order order:new-twice: the shopper paid more than once/);
  assert.match(shown, /Live order order:new-stripe: the refund was made, then failed or was cancelled at Stripe/);
  assert.match(shown, /Live order order:new-anet: the refund was made, then failed or was cancelled at Authorize\.net/);
  assert.doesNotMatch(shown, /order:old-/);
  const banners = blocks.filter(block => block.type === "banner");
  const warnings = banners.filter(block => block.variant === "alert");
  assert.equal(warnings.length, 4);
  assert.doesNotMatch(JSON.stringify(warnings), /order:sandbox-/);
  const sandbox = banners.filter(block => block.description?.includes("order:sandbox-"));
  assert.equal(sandbox.length, 1);
  assert.ok(banners.indexOf(sandbox[0]) > banners.indexOf(warnings.at(-1)!));
  assert.equal(sandbox[0].variant, "default");
  assert.match(sandbox[0].description!, /and more: .*Authorize\.net.*No real money moved/);
  assert.doesNotMatch(sandbox[0].description!, /order:new-|Pay the shopper back/);
}, 60_000);

test("Authorize.net: large settled page with mixed traffic and duplicate invoiceRefs stays within 30 bridge calls per tick in workerd", async () => {
  const host = await store();
  await host.connectAnet();
  const matching = 18;
  for (let i = 1; i <= matching; i += 1) {
    await host.call("settlement/start", anetInput({ orderId: `order:${i}` }, { attemptId: `attempt-${i}` }));
    const tx = host.anet.pay();
    host.anet.add({ invoice: tx.invoice, status: "declined", code: 2 });
    host.anet.add({ invoice: tx.invoice, status: "voided", code: 1 });
  }
  for (let i = host.anet.transactions.length; i < 300; i += 1) {
    host.anet.add({ invoice: `other-${i}` });
  }
  host.anet.settle();

  const calls: number[] = [];
  const told = new Set<string>();
  for (let count = 0; count < 30; count += 1) {
    const answer = await tick(host);
    assert.equal(answer.summary.problem, null);
    calls.push(answer.summary.calls);
    for (const { ledgerId } of answer.proofs) told.add(ledgerId);
    if (answer.proofs.length > 0) await host.call("settlement/ack", { ledgerIds: answer.proofs.map(({ ledgerId }) => ledgerId) });
    if (!answer.more && told.size >= matching) break;
  }

  const { attempts, ledger } = await host.rows();
  assert.equal(attempts.filter(({ data }) => (data as { status: string }).status === "paid").length, matching);
  assert.equal(ledger.length, matching);
  assert.equal(told.size, matching);
  assert.ok(ledger.every(({ data }) => (data as { ackedAt: string | null }).ackedAt !== null));
  assert.ok(Math.max(...calls) <= 30, `calls per tick: ${calls.join(", ")}`);
  trace("7 large-page", `300-tx settled page with duplicate refs: max ${Math.max(...calls)} of 30 bridge calls across ${calls.length} ticks, ${ledger.length} captures settled`);
}, 120_000);
