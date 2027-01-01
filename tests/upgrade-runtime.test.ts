import assert from "node:assert/strict";
import { env } from "cloudflare:test";
import { isEncryptedPluginSetting } from "emdash";
import { test } from "vitest";
import ledgerFixtureCode from "virtual:ledger-fixture-code";
import type { AttemptResult } from "../src/direct/service.js";
import type { ReconcileResult } from "../src/direct/reconcile.js";
import type { LedgerCall } from "./fixtures/direct-ledger/src/plugin.js";
// The manifest `emdash-plugin build` writes at tag v0.6.1, unedited.
import released from "./fixtures/payments-0.6.1/manifest.json";
import { dinkuskitCalls, directHost, proofRing } from "./helpers/direct-host.js";
import { anetInput, LOGIN, SIGNATURE_KEY, TRANSACTION_KEY } from "./helpers/fake-anet.js";
import { startInput, TEST_KEY } from "./helpers/fake-stripe.js";
import { boot, CONTROL, legacyRows, savedSession, SETTING } from "./helpers/registry-runtime.js";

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

/** What v0.6.1 has at the end of hosted Connect (its src/registry/connection.ts). Every value is synthetic. */
const STORE_KEY = `dk_store_${"R".repeat(43)}`;
const SESSION = { kind: "session", flowId: "synthetic-flow", token: "synthetic-sign-in", storeKey: STORE_KEY };
const CONNECTED = {
  phase: "complete", flowId: "synthetic-flow", adminId: "synthetic-admin", origin: "https://shop.example", expiresAt: NOW, secretHash: "synthetic-hash",
  binding: { siteId: "synthetic-site", origin: "https://shop.example", issuer: "https://dinkuskit.com/account", subject: "synthetic-organization" },
};

test("a v0.6.1 store that used Connect upgrades without an error, takes its own keys, and never calls DinkusKit.com", async () => {
  // boot overlays the built manifest. Replacing the routes must also remove their MCP declarations.
  const old = await boot({ manifest: { ...released, id: INSTALLED_ID, mcp: undefined } });
  const hosts: Array<{ dispose(): Promise<void> }> = [old];
  try {
    assert.deepEqual([old.manifest.version, old.manifest.storage, Object.keys(old.manifest.admin.settingsSchema!)], ["0.6.1", {}, [SETTING]]);
    await old.actions.plugin.updateSettings({ [SETTING]: JSON.stringify(SESSION) });
    await old.fixtures.plugin.kv(CONTROL, CONNECTED);
    const legacy = await legacyRows(old);
    assert.deepEqual([await savedSession(old), legacy.control], [SESSION, CONNECTED]);
    assert.deepEqual(await indexes(), []);

    // Upgrade: the manifest and code this branch builds, on the same database.
    const upgraded = await directHost({ plugin: { manifest: { id: INSTALLED_ID } } }); hosts.push(upgraded);
    assert.deepEqual(Object.keys(upgraded.manifest.storage), ["attempts", "ledger", "operations", "cursors"]);
    assert.deepEqual(Object.keys(upgraded.manifest.admin.settingsSchema!), ["host_proof_key", "provider_keys"]);
    const untouched = async () => {
      assert.deepEqual(await legacyRows(upgraded), legacy, "the old rows are neither read for anything nor rewritten");
      assert.deepEqual([dinkuskitCalls, upgraded.stripe.elsewhere, upgraded.anet.elsewhere], [[], [], []]);
    };

    const press = async (action: string, values?: Record<string, string>) =>
      JSON.stringify(values ? await upgraded.admin.submit("/status", action, values) : await upgraded.admin.act("/status", action));
    const page = JSON.stringify(await upgraded.admin.loadPage("/status"));
    assert.match(page, /Connect your payment account.*If this store used DinkusKit Connect before, save your own keys here instead/);
    assert.doesNotMatch(page, /couldn't be read/);
    // A page that was still open during the upgrade can send one of the old buttons.
    for (const button of ["connect", "continue", "check", "setup_processor"]) assert.match(await press(button), /Connect your payment account/);
    // EmDash's own settings page no longer lists the old setting, and works with its row there.
    const admin = await upgraded.signIn("owner@example.test", 50);
    const settings = await upgraded.http("GET", `/admin/plugins/${INSTALLED_ID}/settings`, undefined, admin);
    assert.equal(settings.status, 200);
    assert.equal(JSON.stringify(settings.body).includes(SETTING), false);
    assert.deepEqual([upgraded.stripe.requests, upgraded.anet.requests], [[], []]);

    // EmDash makes the storage indexes when it first runs the new version.
    assert.deepEqual(await indexes(), [
      "attempts.dueAt", "attempts.invoiceRef", "attempts.invoiceRef unique", "attempts.orderId", "attempts.paymentId", "attempts.reason", "attempts.updatedAt",
      "ledger.dueAt", "ledger.operationType", "ledger.orderId",
      "operations.dueAt", "operations.orderId", "operations.refundRef", "operations.refundRef unique",
    ]);

    // The store sets its proof key by itself, and its schedule may run before a key is saved.
    await upgraded.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()) });
    const idle = await upgraded.call<ReconcileResult>("settlement/reconcile", {});
    assert.deepEqual([idle.status, idle.proofs, idle.more], ["not_connected", [], false]);
    await untouched();
    console.log(`[7 upgrade] v0.6.1 store with an encrypted registry_session: ${(await indexes()).length} indexes added, settings page opens on key setup, old buttons harmless, idle tick not_connected; legacy rows unchanged, dinkuskit.com calls=0`);

    for (const [provider, action, values, input] of [
      ["Stripe", "save_stripe_key", { stripeKey: TEST_KEY }, startInput()],
      ["Authorize.net", "save_authorize_net", { mode: "test", apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY },
        anetInput({ orderId: "order:1002" }, { attemptId: "attempt-1002" })],
    ] as const) {
      assert.match(await press(action, values), new RegExp(`${provider} connected: test mode`));
      assert.equal((await upgraded.call<AttemptResult>("settlement/start", input)).outcome, "open");
      if (provider === "Stripe") upgraded.stripe.pay(); else upgraded.anet.pay();
      const found = await upgraded.call<ReconcileResult>("settlement/reconcile", {});
      assert.deepEqual(found.proofs.map(({ evidence }) => [evidence.operationType, evidence.amountMinor]), [["capture", 2500]]);
      await upgraded.call("settlement/ack", { ledgerIds: found.proofs.map(({ ledgerId }) => ledgerId) });
      const button = provider === "Stripe" ? "disconnect_stripe" : "disconnect_authorize_net";
      assert.match(await press(button), new RegExp(`${provider} disconnected.*Connect your payment account`));
      await untouched();
      console.log(`[7 upgrade] ${provider}: keys saved, checkout opened, payment found by the schedule in ${found.summary.calls} calls, disconnected; legacy rows unchanged, dinkuskit.com calls=0`);
    }

    // Every index the storage needs is reached as well: the ledger fixture's code takes
    // the plugin's place, with the same installed ID, storage and settings.
    const ledger = await boot({
      code: ledgerFixtureCode, manifest: { id: INSTALLED_ID, mcp: undefined, hooks: [], routes: [{ name: "ledger", public: true, methods: ["POST"] }] },
    }); hosts.push(ledger);
    await ledger.restart(); // EmDash shares one sandbox runner per process; this drops the old host's.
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
      ["attempts", { paymentId: "pi_demo_001" }, "attempt-paid"], ["attempts", { orderId: facts.orderId }, "attempt-1"],
      ["ledger", { operationType: "capture", orderId: facts.orderId }, eventId],
      ["ledger", { orderId: facts.orderId }, eventId], ["ledger", { dueAt: due }, eventId],
      ["operations", { orderId: facts.orderId }, "command-1"], ["operations", { refundRef: "refund-1" }, "command-1"],
      ["operations", { dueAt: due }, "command-1"],
    ] as const) assert.deepEqual((await send({ op: "find", rows, where })).value, [id], `${rows} ${JSON.stringify(where)}`);

    assert.ok(isEncryptedPluginSetting(await ledger.inspect.settings.raw("host_proof_key")));
    assert.equal((await send({ op: "sign", id: eventId })).value?.proof.kid, "v1");
    assert.deepEqual(await savedSession(ledger), SESSION, "the old session still decrypts");
  } finally { for (const host of hosts.reverse()) await host.dispose(); }
});
