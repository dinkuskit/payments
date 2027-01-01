import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../src/plugin.ts";
import { buildLedgerRecord, QUERY_VALUES } from "../src/direct/ledger.ts";
import { buyButton, buyLock, sales } from "../src/direct/standalone.ts";
import { bridgeMeter, BRIDGE_LIMIT } from "./helpers/bridge-meter.mjs";
import { fakeRows } from "./helpers/fake-rows.mjs";
import { anetInput } from "./helpers/fake-anet.ts";
import { startInput } from "./helpers/fake-stripe.ts";
import { NOW, reconcileStore } from "./helpers/reconcile-store.mjs";

const tools = plugin.mcp.tools;
const status = tools.payments_status_show, summary = tools.payments_sales_summary;
const editor = { id: "editor", role: 40 }, admin = { id: "admin", role: 50 };
const unavailable = { message: "Payment read unavailable" };
const limitError = { name: "PluginRouteError", code: "READ_LIMIT", status: 422 };
const empty = { count: 0, grossMinor: 0 };
const payment = { provider: "stripe", mode: "live", amountMinor: 101, currency: "USD" };
const facts = { ...payment, storeId: "store", orderId: "ord:1", merchantAccountId: "account", lockVersion: 1 };
const attempt = { ...facts, id: "a", status: "paid", paymentId: "pi_1" };
const event = (id, changes) => buildLedgerRecord({
  ...facts, operationType: "capture", providerOpId: String(id), observedAt: NOW, ...changes,
});
function fixture() {
  const attempts = fakeRows(), ledger = fakeRows();
  const meter = bridgeMeter({ storage: { attempts: attempts.rows, ledger: ledger.rows } });
  return { attempts: attempts.saved, ledger: ledger.saved, meter };
}
const call = (meter, tool, input, user = editor) => plugin.routes[tool.route].handler({ user, input }, meter.ctx);

test("MCP exposes only private non-destructive reads, never admin or settlement dispatch", () => {
  assert.deepEqual(Object.keys(tools).sort(), ["payments_sales_summary", "payments_status_show"]);
  assert.deepEqual([status.route, summary.route], ["mcp/status", "mcp/sales"]);
  for (const { route, destructive } of Object.values(tools)) {
    const read = plugin.routes[route];
    assert.deepEqual([destructive, read.public, read.permission, read.methods], [false, false, "plugins:read", ["POST"]]);
  }
});

test("unbound, forged, invalid and lower roles fail before any bridge call", async () => {
  const { meter } = fixture();
  for (const [tool, input] of [[status, { paymentId: "pi_1" }], [summary, {}]]) {
    for (const user of [null, {}, { role: 50 }, ...[10, 20, 30, 41, 60, "50"].map(role => ({ id: "x", role }))]) {
      await assert.rejects(call(meter, tool, input, user), { message: "Not authorized" });
    }
    await assert.rejects(plugin.routes[tool.route].handler({ input: { ...input, user: admin } }, meter.ctx), { message: "Not authorized" });
  }
  assert.deepEqual(meter.calls, []);
});

test("neither reader accepts arbitrary filters, write commands, approvals, revisions or retry keys", async () => {
  const { meter } = fixture();
  for (const [tool, input] of [[status, { orderId: "ord:1" }], [summary, {}]]) {
    for (const field of ["user", "role", "where", "cursor", "action", "provider", "approval", "revision", "idempotencyKey"]) {
      const extra = { ...input, [field]: "unexpected" };
      assert.equal(tool.input.safeParse(extra).success, false);
      await assert.rejects(call(meter, tool, extra, admin), unavailable);
    }
    for (const bad of [null, [], true, "ord:1", Object.create({ orderIds: ["ord:1"] })]) await assert.rejects(call(meter, tool, bad), unavailable);
  }
  for (const id of ["", " ", "x".repeat(501), "a@b.invalid", { in: ["ord:1"] }, 1, null]) {
    await assert.rejects(call(meter, status, { paymentId: id }), unavailable);
    await assert.rejects(call(meter, summary, { orderIds: [id] }), unavailable);
  }
  for (const input of [{}, { orderId: "a", paymentId: "b" }]) await assert.rejects(call(meter, status, input), unavailable);
  for (const orderIds of [[], "one", Array(QUERY_VALUES + 1).fill("a")]) await assert.rejects(call(meter, summary, { orderIds }), unavailable);
  assert.deepEqual(meter.calls, []);
});

test("lookup returns only closed values for every matching attempt, with no caller or row identifiers", async () => {
  const { attempts, meter } = fixture();
  const extra = { sessionUrl: "private", sessionId: "private", cardToken: "private", request: "private", reason: "private",
    provider_keys: "private", fingerprint: "private", email: "buyer@example.invalid", continuation: { nested: "private" } };
  attempts.set("a", { ...attempt, ...extra, createdAt: new Date(NOW).toISOString() });
  attempts.set("b", { ...attempt, ...extra, id: "b", paymentId: null, status: "held", createdAt: new Date(NOW + 1).toISOString() });
  const paid = { ...payment, status: "paid" };
  assert.deepEqual(await call(meter, status, { paymentId: "pi_1" }), { attempts: [paid] });
  assert.deepEqual(await call(meter, status, { orderId: "ord:1" }, admin), { attempts: [paid, { ...payment, status: "held" }] });
  assert.deepEqual(await call(meter, status, { orderId: "missing" }), { attempts: [] });
  assert.deepEqual(meter.calls, Array(3).fill("storage.attempts.query"));
});

test("status returns 20 matches but directs a broader lookup to paymentId without exposing records", async () => {
  const { attempts, meter } = fixture();
  const input = { orderId: attempt.orderId };
  for (let i = 0; i < 20; i++) attempts.set(String(i), { ...attempt, id: String(i) });
  assert.equal((await call(meter, status, input)).attempts.length, 20);
  meter.reset();
  attempts.set("private", { ...attempt, id: "private" });
  await assert.rejects(call(meter, status, input), {
    ...limitError, message: "Too many matches. Look up a specific paymentId.",
  });
  assert.deepEqual(meter.calls, ["storage.attempts.query"]);
});

test("pre-creation cancel tombstones never report placeholder money as a payment", async () => {
  const { attempts, meter } = fixture();
  const input = { orderId: attempt.orderId };
  attempts.set("t", { ...attempt, id: "t", paymentId: null, cancelTombstone: true, status: "not_created", amountMinor: 1 });
  assert.deepEqual(await call(meter, status, input), { attempts: [] });
  attempts.set("a", attempt);
  assert.deepEqual(await call(meter, status, input), { attempts: [{ ...payment, status: "paid" }] });
  assert.deepEqual(meter.calls, ["storage.attempts.query", "storage.attempts.query"]);
});

for (const provider of ["stripe", "authorize_net"]) {
  test(`${provider}: standalone gross matches verified sales, retries never write or refresh the provider`, async () => {
    const f = await reconcileStore(provider);
    const { lock: { storeId, merchantAccountId, mode }, successUrl, cancelUrl } = provider === "stripe" ? startInput() : anetInput();
    const site = { storeId, merchantAccountId, mode, provider, commerce: "absent" };
    const offer = { id: "book", name: "Book", revision: 1, price: { minor: "2500", currency: "USD" } };
    const lock = buyLock(site, offer, "one", buyButton(site, offer).value);
    await f.service().start({ lock, successUrl, cancelUrl });
    f.fake.pay();
    const meter = bridgeMeter({ storage: f.storage });
    assert.deepEqual(await call(meter, summary, {}), { currency: "USD", live: empty, test: empty });
    await f.minutes(3);
    const [sale] = await sales(site, f.storage, ["one"]);
    const before = structuredClone([f.saved("attempts"), f.saved("ledger")]);
    for (const user of [editor, admin]) {
      meter.reset();
      assert.deepEqual(await call(meter, summary, { orderIds: [sale.id, sale.id] }, user), {
        currency: "USD", live: empty, test: { count: 1, grossMinor: sale.grossMinor },
      });
      assert.deepEqual(meter.calls, ["storage.ledger.query"]);
    }
    assert.deepEqual([f.saved("attempts"), f.saved("ledger")], before);
  });
}

test("gross counts captures, not orders, holds or refunds; live and test cents never mix", async () => {
  const { ledger, meter } = fixture();
  for (const row of [event(1), event(2), event(3, { mode: "test", orderId: "other", amountMinor: 99 }),
    ...["authorization", "void", "full_refund", "partial_refund", "dispute_opened"].map(kind => event(1, { operationType: kind }))]) {
    ledger.set(row.id, { ...row, proof: "private" });
  }
  const live = { count: 2, grossMinor: 202 };
  assert.deepEqual(await call(meter, summary, {}), { currency: "USD", live, test: { count: 1, grossMinor: 99 } });
  assert.deepEqual(await call(meter, summary, { orderIds: ["ord:1"] }), { currency: "USD", live, test: empty });
});

test("corrupt rows and overflow return only a fixed error", async () => {
  const { attempts, ledger, meter } = fixture();
  const row = event(1);
  for (const bad of [{ provider: "private" }, { mode: "private" }, { currency: "EUR" }, { amountMinor: 0 },
    { amountMinor: 1.5 }, { amountMinor: "private" }, { amountMinor: 2 ** 53 }]) {
    attempts.set("a", { ...attempt, ...bad });
    ledger.set(row.id, { ...row, ...bad });
    await assert.rejects(call(meter, status, { orderId: "ord:1" }), unavailable);
    await assert.rejects(call(meter, summary, {}), unavailable);
  }
  attempts.set("a", { ...attempt, status: "private" });
  await assert.rejects(call(meter, status, { orderId: "ord:1" }), unavailable);
  ledger.set(row.id, { ...row, providerOpId: "other" });
  await assert.rejects(call(meter, summary, {}), unavailable);
  ledger.set(row.id, row);
  const large = event(2, { amountMinor: Number.MAX_SAFE_INTEGER });
  ledger.set(large.id, large);
  await assert.rejects(call(meter, summary, {}), unavailable);
});

test("neither read forwards storage errors, even ones shaped like a read limit", async () => {
  const broken = { query() { throw Object.assign(new Error("private row"), limitError, { details: "private" }); } };
  const failed = bridgeMeter({ storage: { attempts: broken, ledger: broken } });
  for (const [tool, input] of [[status, { paymentId: "pi_1" }], [summary, {}]]) {
    await assert.rejects(call(failed, tool, input), error => {
      assert.equal(error.message, unavailable.message);
      assert.equal(error.name, "Error");
      assert.deepEqual(Object.keys(error), []);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test("sales completes 3,000 captures but requests fewer orderIds before call 31", async () => {
  const records = Array.from({ length: 3001 }, (_, i) => {
    const data = event(i);
    return { id: data.id, data };
  });
  for (const count of [3000, 3001]) {
    const ledger = { async query({ cursor, limit }) {
      assert.equal(limit, 100);
      const start = Number(cursor ?? 0), end = start + limit;
      return { items: records.slice(start, end), cursor: end < count ? String(end) : undefined };
    } };
    const meter = bridgeMeter({ storage: { ledger } });
    const response = call(meter, summary, {});
    if (count > 3000) await assert.rejects(response, {
      ...limitError, message: "Sales request too broad. Retry with fewer orderIds.",
    });
    else assert.deepEqual(await response, { currency: "USD", live: { count, grossMinor: count * 101 }, test: empty });
    assert.deepEqual(meter.calls, Array(BRIDGE_LIMIT).fill("storage.ledger.query"));
    meter.assertWithinBudget();
  }
});
