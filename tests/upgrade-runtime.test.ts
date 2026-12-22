import assert from "node:assert/strict";
import { env } from "cloudflare:test";
import { isEncryptedPluginSetting } from "emdash";
import { test } from "vitest";
import ledgerFixtureCode from "virtual:ledger-fixture-code";
import type { LedgerCall } from "./fixtures/direct-ledger/src/plugin.js";
// The manifest `emdash-plugin build` writes at tag v0.6.1, unedited.
import released from "./fixtures/payments-0.6.1/manifest.json";
import { ACCOUNT, finishedAccount, joined, TEST_KEY } from "./helpers/fake-stripe.js";
import { PASSES, SETTING, STORE_KEY, fixture, session, snapshot, type Host } from "./helpers/registry-runtime.js";

const INSTALLED_ID = "r_3brsc2on3bu673rn";
const NOW = 1_800_000_000_000;
const db = (env as unknown as { DB: D1Database }).DB;

/** The plugin's storage indexes that really exist in SQLite, as `collection.field` or `collection.field unique`. */
async function indexes() {
  const { results } = await db.prepare(`SELECT i.collection, i.fields, m.sql FROM _plugin_indexes i
    JOIN sqlite_master m ON m.type = 'index' AND m.name = i.index_name WHERE i.plugin_id = ?`)
    .bind(INSTALLED_ID).all<{ collection: string; fields: string; sql: string }>();
  return results.map(row => `${row.collection}.${JSON.parse(row.fields).join("+")}${/^CREATE UNIQUE/i.test(row.sql) ? " unique" : ""}`).sort();
}

test("a v0.6.1 store keeps its encrypted Connect session and gains the ledger storage when upgraded", async () => {
  const f = await fixture({ installedId: INSTALLED_ID, manifest: released });
  const hosts: Host[] = [f.host];
  try {
    // v0.6.1: sign in through Connect, which saves the encrypted session.
    const old = f.host;
    assert.deepEqual([old.manifest.version, old.manifest.storage, Object.keys(old.manifest.admin.settingsSchema!)], ["0.6.1", {}, [SETTING]]);
    await f.prepareStart("saved-by-0-6-1"); await f.action("connect"); await f.pollDue();
    await f.prepareExchange(); await f.action("continue");
    const saved = await snapshot(old);
    const savedSession = await session(old);
    assert.equal(savedSession.storeKey, STORE_KEY);
    assert.deepEqual(await indexes(), []);

    // Upgrade: the manifest and code this branch builds, on the same database.
    const upgraded = await f.upgrade(); hosts.push(upgraded);
    assert.deepEqual(Object.keys(upgraded.manifest.storage), ["attempts", "ledger", "operations", "cursors"]);
    assert.deepEqual(await snapshot(upgraded), saved, "the upgrade rewrites nothing");
    assert.deepEqual(await session(upgraded), savedSession, "the session still decrypts");
    assert.equal(await upgraded.inspect.settings.raw("host_proof_key") ?? null, null);

    // The upgraded plugin itself reads the old session: its store key for status, its sign-in for Stripe.
    await f.prepareStatus();
    assert.match(JSON.stringify(await f.action("check")), /Connected: Stripe test mode\. Test card payments work at checkout/);
    const pass = upgraded.http.requests().find(request => request.url === PASSES);
    assert.equal(pass?.headers.authorization, `Bearer ${STORE_KEY}`);
    await f.prepareIdentity({ result: "match", validTestPrefix: true, httpStatus: 200, at: Date.now() });
    assert.match(JSON.stringify(await f.action("check_provider_identity")), /platform identity matches/);
    const identity = upgraded.http.requests().find(request => request.url.endsWith("/provider-identity"));
    assert.equal(identity?.headers.authorization, `Bearer ${savedSession.token}`);
    assert.deepEqual(await snapshot(upgraded), saved);

    assert.deepEqual(await indexes(), [
      "attempts.dueAt", "attempts.invoiceRef", "attempts.invoiceRef unique", "attempts.paymentId",
      "ledger.dueAt", "ledger.orderId",
      "operations.dueAt", "operations.orderId", "operations.refundRef", "operations.refundRef unique",
    ]);

    console.log("[9 upgrade] saved by 0.6.1, read by this version: encrypted Connect session unchanged and used for status and sign-in; 10 storage indexes added");

    // The owner switches to their own Stripe key. The Connect session stays as v0.6.1 saved it,
    // the page stops asking DinkusKit.com, and disconnecting the key brings Connect back.
    const stripe = "https://api.stripe.com/v1";
    const webhooks = `${stripe}/webhook_endpoints`;
    await upgraded.http.respond(`${stripe}/account`, Response.json(finishedAccount(ACCOUNT)));
    await upgraded.http.respond(`${webhooks}?limit=100`, Response.json({ object: "list", data: [], has_more: false }));
    await upgraded.http.respond(webhooks, Response.json({ id: "we_demo1", secret: joined("whsec", "madefortheupgrade") }));
    const connectCalls = () => upgraded.http.requests().filter(request => request.url.includes("dinkuskit.com")).length;
    const before = connectCalls();
    const keyed = JSON.stringify(await upgraded.admin.submit("/status", "save_stripe_key", { stripeKey: TEST_KEY }, { user: f.admin }));
    assert.match(keyed, /Stripe key saved/);
    assert.match(JSON.stringify(await f.page()), /Stripe is connected, but checkout is closed/);
    await f.action("check");
    assert.equal(connectCalls(), before, "with a key saved, DinkusKit.com is not asked");
    assert.deepEqual(await snapshot(upgraded), saved);
    assert.deepEqual(await session(upgraded), savedSession);
    await upgraded.http.respond(`${webhooks}/we_demo1`, Response.json({ id: "we_demo1", deleted: true }));
    await f.prepareStatus();
    assert.match(JSON.stringify(await f.action("disconnect_stripe")), /Stripe disconnected.*Connected: Stripe test mode/);
    assert.deepEqual([connectCalls() > before, await upgraded.inspect.settings.raw("provider_keys") ?? null], [true, null]);
    assert.deepEqual(await session(upgraded), savedSession);

    console.log("[9 upgrade] own Stripe key saved, then disconnected: Connect session unchanged throughout, DinkusKit.com calls while the key was saved=0, Connect works again after");

    // Settlement routes are proven in direct-stripe-runtime.test.ts. Here the ledger fixture's code takes
    // the plugin's place, with the same installed ID, storage and settings, to reach every index.
    const ledger = await f.upgrade({
      code: ledgerFixtureCode, manifest: { hooks: [], routes: [{ name: "ledger", public: true, methods: ["POST"] }] },
    }); hosts.push(ledger);
    const send = async (call: LedgerCall) => {
      const response = await ledger.actions.routes.request("ledger", { method: "POST", body: call });
      assert.equal(response.status, 200);
      return (await response.json() as { data: { value?: { created: boolean; record: { id: string }; proof: { kid: string } }; error?: string } }).data;
    };
    const facts = {
      provider: "stripe", merchantAccountId: "acct_demo_001", mode: "test", storeId: "store_demo_001",
      orderId: "ord_demo_1001", lockVersion: 1, amountMinor: 2500, currency: "USD",
    } as const;
    const attempt = (id: string) => send({ op: "attempt", now: NOW, facts: {
      ...facts, id, invoiceRef: "invoice-1", fingerprint: "synthetic-fingerprint", request: "mode=payment",
      requestExpiresAt: 1_800_001_845, dueAt: NOW,
    } });
    const reversal = (id: string) => send({ op: "reversal", now: NOW,
      facts: { ...facts, id, attemptId: "attempt-1", operationType: "full_refund", paymentId: "pi_demo_001", refundRef: "refund-1", dueAt: NOW } });

    assert.equal((await attempt("attempt-1")).value?.created, true);
    assert.equal((await reversal("command-1")).value?.created, true);
    const event = await send({ op: "event", facts: { ...facts, operationType: "capture", providerOpId: "pi_demo_001", observedAt: NOW } });
    assert.equal(event.value?.created, true);
    assert.equal((await send({ op: "put", rows: "cursors", id: "stripe", value: { after: "evt_demo_001" } })).error, undefined);
    assert.deepEqual(await ledger.inspect.storage.get("cursors", "stripe"), { after: "evt_demo_001" });

    await send({ op: "put", rows: "attempts", id: "attempt-paid", value: { invoiceRef: "invoice-2", paymentId: "pi_demo_001" } });
    assert.equal((await attempt("attempt-2")).error, "duplicate_reference");
    assert.equal((await reversal("command-2")).error, "duplicate_reference");
    const eventId = event.value!.record.id;
    const due = new Date(NOW).toISOString();
    for (const [rows, where, id] of [
      ["attempts", { invoiceRef: "invoice-1" }, "attempt-1"], ["attempts", { dueAt: due }, "attempt-1"],
      ["attempts", { paymentId: "pi_demo_001" }, "attempt-paid"],
      ["ledger", { orderId: facts.orderId }, eventId], ["ledger", { dueAt: due }, eventId],
      ["operations", { orderId: facts.orderId }, "command-1"], ["operations", { refundRef: "refund-1" }, "command-1"],
      ["operations", { dueAt: due }, "command-1"],
    ] as const) assert.deepEqual((await send({ op: "find", rows, where })).value, [id], `${rows} ${JSON.stringify(where)}`);

    // An unset proof key reads as absent. Saving one leaves the Connect session alone.
    assert.equal((await send({ op: "sign", id: eventId })).error, "invalid_key_ring");
    await ledger.actions.plugin.updateSettings({ host_proof_key: JSON.stringify({ activeKid: "v1", keys: { v1: "42".repeat(32) } }) });
    assert.ok(isEncryptedPluginSetting(await ledger.inspect.settings.raw("host_proof_key")));
    assert.equal((await send({ op: "sign", id: eventId })).value?.proof.kid, "v1");
    assert.deepEqual(await snapshot(ledger), saved);
    assert.deepEqual(await session(ledger), savedSession);
  } finally { for (const host of hosts.reverse()) await host.dispose(); }
});
