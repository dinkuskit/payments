import { stripeV2Account, stripeV2Link } from "../helpers/stripe-v2.js";
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import Stripe from "stripe";
import { afterEach, expect, test, vi } from "vitest";
import {
  createFulfillmentDispatcher,
  createFulfillmentPayload,
  createSqlFulfillmentDeliveryStore,
  verifyFulfillmentSignature,
  type FulfillmentDeliveryRow,
} from "../../src/checkout/fulfillment.js";

afterEach(() => vi.restoreAllMocks());

// Synthetic secrets and endpoints are assembled at runtime so secret
// scanners see no credential-shaped literals in this file.
const WEBHOOK_SECRET = ["whsec", "synthetic", "fixture"].join("_");
const FULFILLMENT_SECRET = ["synthetic", "fulfillment", "fixture"].join("-");
const FULFILLMENT_URL = ["https:", "", ["ledger", "example", "invalid"].join("."), "fulfill"].join("/");

// The exact Durable Object SQLite schema a fresh pre-upgrade database
// ends with after the pre-upgrade constructor in src/cloudflare/worker.ts
// runs (its CREATE statements plus the set_aside_at ALTER, the one wake
// column absent from that CREATE). This PR adds exactly one table
// (fulfillment_deliveries) and no columns to pre-existing tables;
// entitlement metadata rides inside the JSON `value` column of
// checkout_attempts.
const FRESH_PRE_UPGRADE_DDL = [
  "CREATE TABLE IF NOT EXISTS connection_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS checkout_attempts (attempt_id TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS authorize_net_attempts (attempt_id TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS authorize_net_webhook_events (event_id TEXT PRIMARY KEY)",
  "CREATE TABLE IF NOT EXISTS checkout_wakes (attempt_id TEXT PRIMARY KEY, woke_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS checkout_wake_events (event_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, site_id TEXT NOT NULL, binding_ref TEXT NOT NULL, stripe_account_id TEXT NOT NULL, authorize_net_merchant_id TEXT, mode TEXT NOT NULL, received_at INTEGER NOT NULL, acknowledged_at INTEGER, delivery_generation INTEGER NOT NULL DEFAULT 1)",
  "ALTER TABLE checkout_wake_events ADD COLUMN set_aside_at INTEGER",
  "CREATE TABLE IF NOT EXISTS authorize_net_paid_twice (attempt_id TEXT PRIMARY KEY, transaction_ids TEXT NOT NULL, amount_minor TEXT NOT NULL, noticed_at INTEGER NOT NULL, owner_account TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS authorize_net_open_tries (attempt_id TEXT PRIMARY KEY, site_id TEXT NOT NULL, next_at INTEGER NOT NULL, tries INTEGER NOT NULL, owner_account TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS paid_test_checkouts (attempt_id TEXT PRIMARY KEY, binding_ref TEXT NOT NULL, provider TEXT NOT NULL, account_ref TEXT NOT NULL, amount_minor TEXT NOT NULL, currency TEXT NOT NULL, paid_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS playground_attempts (attempt_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS playground_rate_hits (bucket TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS playground_rate_hits_bucket ON playground_rate_hits (bucket, at)",
];

const PRE_UPGRADE_COLUMNS: Record<string, string[]> = {
  connection_state: ["id", "value"],
  checkout_attempts: ["attempt_id", "value"],
  authorize_net_attempts: ["attempt_id", "value"],
  authorize_net_webhook_events: ["event_id"],
  checkout_wakes: ["attempt_id", "woke_at"],
  checkout_wake_events: ["event_id", "attempt_id", "site_id", "binding_ref", "stripe_account_id", "authorize_net_merchant_id", "mode", "received_at", "acknowledged_at", "delivery_generation", "set_aside_at"],
  authorize_net_paid_twice: ["attempt_id", "transaction_ids", "amount_minor", "noticed_at", "owner_account"],
  authorize_net_open_tries: ["attempt_id", "site_id", "next_at", "tries", "owner_account"],
  paid_test_checkouts: ["attempt_id", "binding_ref", "provider", "account_ref", "amount_minor", "currency", "paid_at"],
  playground_attempts: ["attempt_id", "created_at"],
  playground_rate_hits: ["bucket", "at"],
};

const SESSION_ID_BY_ATTEMPT: Record<string, string> = {
  "attempt-pre-paid": "cs_prepaid",
  "attempt-pre-pending": "cs_prepending",
  "attempt-post-ent": "cs_postent",
};

function paymentRequest(bindingRef: string, attemptId: string, entitlementMetadata?: Record<string, string>) {
  return {
    attemptId,
    bindingRef,
    lines: [{ catalogItemId: "sku-compat", quantity: 1, name: "Compat fixture", unitPrice: { currency: "USD" as const, minor: "1200" } }],
    total: { currency: "USD" as const, minor: "1200" },
    ...(entitlementMetadata ? { entitlementMetadata } : {}),
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ["card"] as const,
  };
}

test("pre-upgrade Durable Object storage upgrades in place: rows intact, pending completes, new entitlement flow isolated", async () => {
  const sessions = new Map<string, Record<string, unknown>>();
  const paidAttempts = new Set<string>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/account") return Response.json({ object: "account", id: "acct_platform" });
    if (path === "/v2/core/accounts" && init?.method === "POST") return Response.json(stripeV2Account("acct_preupgrade", true));
    if (path === "/v2/core/account_links") return Response.json(stripeV2Link());
    if (path === "/v2/core/accounts/acct_preupgrade") return Response.json(stripeV2Account("acct_preupgrade", true));
    if (path === "/v1/checkout/sessions" && init?.method === "POST") {
      const params = new URLSearchParams(String(init.body ?? ""));
      const attemptId = params.get("metadata[dinkus_attempt]") ?? "";
      const sessionId = SESSION_ID_BY_ATTEMPT[attemptId];
      const metadata: Record<string, string | null> = {};
      for (const [key, value] of params) {
        const match = /^metadata\[(.+)\]$/.exec(key);
        if (match) metadata[match[1]] = value;
      }
      const expiresAt = Number(params.get("expires_at"));
      const session = {
        object: "checkout.session", id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}`,
        status: "open", payment_status: "unpaid", amount_total: 1200, currency: "usd",
        created: expiresAt - 1860, expires_at: expiresAt, livemode: false, payment_intent: null,
        metadata, payment_method_types: ["card"],
      };
      sessions.set(sessionId, session);
      return Response.json(session);
    }
    const retrieve = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9]+)$/.exec(path);
    if (retrieve) {
      const session = sessions.get(retrieve[1]);
      if (!session) return new Response("missing", { status: 404 });
      const attemptId = String((session.metadata as Record<string, string>).dinkus_attempt);
      if (paidAttempts.has(attemptId)) {
        return Response.json({ ...session, url: null, status: "complete", payment_status: "paid", payment_intent: `pi_${retrieve[1].slice(3)}` });
      }
      return Response.json({ ...session, url: null });
    }
    const intent = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)$/.exec(path);
    if (intent) {
      return Response.json({ object: "payment_intent", id: intent[1], status: "succeeded", amount: 1200, currency: "usd", latest_charge: null });
    }
    return new Response("missing", { status: 404 });
  });

  // Phase 1: create genuine pre-upgrade content through the real service:
  // one connected account, one already-paid session without entitlement
  // metadata, and one pending session. Their stored bytes are snapshotted
  // and then re-seeded into a database rebuilt with pre-upgrade DDL only.
  const principal = { accountId: "synthetic-owner", siteId: crypto.randomUUID(), siteOrigin: "https://store.example.invalid" };
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", principal.siteId]));
  const connected = await stub.startOnboarding(principal, "GB");
  const bindingRef = connected.bindingRef!;
  const paidRequest = paymentRequest(bindingRef, "attempt-pre-paid");
  const pendingRequest = paymentRequest(bindingRef, "attempt-pre-pending");
  expect((await stub.ensureSession(principal, paidRequest)).outcome).toBe("open");
  paidAttempts.add("attempt-pre-paid");
  expect((await stub.lookup(principal, paidRequest)).outcome).toBe("paid");
  expect((await stub.ensureSession(principal, pendingRequest)).outcome).toBe("open");

  const snapshot = await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    return {
      connection: sql.exec<{ value: string }>("SELECT value FROM connection_state WHERE id=1").one().value,
      paidAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-paid").one().value,
      pendingAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-pending").one().value,
      paidTest: sql.exec<{ attempt_id: string; binding_ref: string; provider: string; account_ref: string; amount_minor: string; currency: string; paid_at: number }>(
        "SELECT attempt_id,binding_ref,provider,account_ref,amount_minor,currency,paid_at FROM paid_test_checkouts ORDER BY attempt_id",
      ).toArray(),
    };
  });
  expect(JSON.parse(snapshot.paidAttempt)).not.toHaveProperty("entitlementMetadata");
  expect(JSON.parse(snapshot.pendingAttempt)).not.toHaveProperty("entitlementMetadata");
  expect(snapshot.paidTest).toHaveLength(1);

  // Phase 2: rebuild the same Durable Object storage with the exact
  // pre-upgrade DDL (no fulfillment table), then seed the snapshotted
  // rows plus one pre-upgrade wake for the paid attempt.
  const beforeSchema = await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    for (const table of [...Object.keys(PRE_UPGRADE_COLUMNS), "fulfillment_deliveries"]) {
      sql.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    for (const statement of FRESH_PRE_UPGRADE_DDL) sql.exec(statement);
    sql.exec("INSERT INTO connection_state (id,value) VALUES (1,?)", snapshot.connection);
    sql.exec("INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)", "attempt-pre-paid", snapshot.paidAttempt);
    sql.exec("INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)", "attempt-pre-pending", snapshot.pendingAttempt);
    for (const row of snapshot.paidTest) {
      sql.exec("INSERT INTO paid_test_checkouts (attempt_id,binding_ref,provider,account_ref,amount_minor,currency,paid_at) VALUES (?,?,?,?,?,?,?)",
        row.attempt_id, row.binding_ref, row.provider, row.account_ref, row.amount_minor, row.currency, row.paid_at);
    }
    sql.exec("INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,authorize_net_merchant_id,mode,received_at,acknowledged_at,delivery_generation) VALUES (?,?,?,?,?,NULL,?,?,NULL,1)",
      "evt_prepaidwake1", "attempt-pre-paid", principal.siteId, bindingRef, "acct_preupgrade", "test", 1700000000500);
    sql.exec("INSERT INTO checkout_wakes (attempt_id,woke_at) VALUES (?,?)", "attempt-pre-paid", 1700000000500);
    const columns: Record<string, string[]> = {};
    for (const table of Object.keys(PRE_UPGRADE_COLUMNS)) {
      columns[table] = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(row => row.name);
    }
    const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").toArray().map(row => row.name);
    return { columns, tables };
  });
  expect(beforeSchema.columns).toEqual(PRE_UPGRADE_COLUMNS);
  expect(beforeSchema.tables).not.toContain("fulfillment_deliveries");
  console.log(`PRE_UPGRADE_SCHEMA ${JSON.stringify(beforeSchema)}`);

  // Phase 3: eviction forces the CURRENT constructor to run its schema
  // initialization against that pre-upgrade storage (the real upgrade).
  // Pre-existing columns and stored bytes must be untouched; the sole
  // addition is fulfillment_deliveries. A second eviction proves the
  // re-initialization is idempotent.
  await evictDurableObject(stub);
  const readUpgraded = async () => runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const columns: Record<string, string[]> = {};
    for (const table of [...Object.keys(PRE_UPGRADE_COLUMNS), "fulfillment_deliveries"]) {
      columns[table] = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(row => row.name);
    }
    return {
      columns,
      connection: sql.exec<{ value: string }>("SELECT value FROM connection_state WHERE id=1").one().value,
      paidAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-paid").one().value,
      pendingAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-pending").one().value,
      paidTestCount: sql.exec("SELECT attempt_id FROM paid_test_checkouts").toArray().length,
      wakeEvents: sql.exec<{ event_id: string; received_at: number }>("SELECT event_id,received_at FROM checkout_wake_events ORDER BY event_id").toArray(),
      legacyWakes: sql.exec<{ attempt_id: string; woke_at: number }>("SELECT attempt_id,woke_at FROM checkout_wakes ORDER BY attempt_id").toArray(),
      fulfillmentRows: sql.exec("SELECT idempotency_key FROM fulfillment_deliveries").toArray().length,
    };
  });
  const afterUpgrade = await readUpgraded();
  await evictDurableObject(stub);
  const afterReinit = await readUpgraded();
  expect(afterReinit).toEqual(afterUpgrade);
  const { fulfillment_deliveries: fulfillmentColumns, ...preColumnsAfter } = afterUpgrade.columns;
  expect(preColumnsAfter).toEqual(PRE_UPGRADE_COLUMNS);
  expect(fulfillmentColumns).toEqual(["idempotency_key", "claim_token", "claimed_at", "delivered_at"]);
  expect(afterUpgrade.connection).toBe(snapshot.connection);
  expect(afterUpgrade.paidAttempt).toBe(snapshot.paidAttempt);
  expect(afterUpgrade.pendingAttempt).toBe(snapshot.pendingAttempt);
  expect(afterUpgrade.paidTestCount).toBe(1);
  expect(afterUpgrade.wakeEvents).toEqual([{ event_id: "evt_prepaidwake1", received_at: 1700000000500 }]);
  expect(afterUpgrade.legacyWakes).toEqual([{ attempt_id: "attempt-pre-paid", woke_at: 1700000000500 }]);
  expect(afterUpgrade.fulfillmentRows).toBe(0);
  console.log(`POST_UPGRADE_SCHEMA ${JSON.stringify(afterUpgrade.columns)} ROW_BYTES_IDENTICAL connection=true paidAttempt=true pendingAttempt=true`);

  // Existing settings and the already-paid session stay readable.
  expect(await stub.existingBinding(principal, bindingRef)).toMatchObject({ bindingRef, stripeAccountId: "acct_preupgrade" });
  expect((await stub.lookup(principal, paidRequest)).outcome).toBe("paid");

  // Phase 4: the pre-upgrade pending session completes cleanly with no
  // entitlement metadata: authoritative lookup reports paid, and the
  // signed completed webhook is accepted as a wake with no fulfillment
  // row created for the legacy attempt.
  paidAttempts.add("attempt-pre-pending");
  expect((await stub.lookup(principal, pendingRequest)).outcome).toBe("paid");
  const pendingSession = sessions.get("cs_prepending")!;
  const webhookPayload = JSON.stringify({
    id: "evt_pendingpaid1", object: "event", type: "checkout.session.completed", livemode: false, account: "acct_preupgrade",
    data: { object: { ...pendingSession, url: null, status: "complete", payment_status: "paid", payment_intent: "pi_prepending" } },
  });
  const webhookSignature = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload: webhookPayload, secret: WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider(),
  });
  await stub.receiveWebhook(new TextEncoder().encode(webhookPayload).buffer as ArrayBuffer, webhookSignature, null);
  const afterPending = await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    return {
      paidAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-paid").one().value,
      pendingAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-pending").one().value,
      wakeEvents: sql.exec<{ event_id: string }>("SELECT event_id FROM checkout_wake_events ORDER BY event_id").toArray().map(row => row.event_id),
      fulfillmentRows: sql.exec("SELECT idempotency_key FROM fulfillment_deliveries").toArray().length,
    };
  });
  expect(afterPending.paidAttempt).toBe(snapshot.paidAttempt);
  expect(JSON.parse(afterPending.pendingAttempt)).not.toHaveProperty("entitlementMetadata");
  expect(afterPending.wakeEvents).toEqual(["evt_pendingpaid1", "evt_prepaidwake1"]);
  expect(afterPending.fulfillmentRows).toBe(0);

  // Phase 5: a new post-upgrade session carries entitlement metadata end
  // to end (stored, lookup-paid, claimed, signed, dispatched exactly
  // once) without touching pre-upgrade rows.
  const postRequest = paymentRequest(bindingRef, "attempt-post-ent", { account_id: "cust_42", sku: "credits-100" });
  expect((await stub.ensureSession(principal, postRequest)).outcome).toBe("open");
  paidAttempts.add("attempt-post-ent");
  expect((await stub.lookup(principal, postRequest)).outcome).toBe("paid");
  const deliveries: Array<{ body: string; signature: string | null; idempotencyKey: string | null }> = [];
  const dispatch = await runInDurableObject(stub, async instance => {
    const sql = instance.ctx.storage.sql;
    const record = JSON.parse(sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-post-ent").one().value) as {
      attemptId: string; bindingRef: string; siteId: string; amountMinor: string; mode: "test";
      entitlementMetadata?: Record<string, string>;
    };
    const dispatcher = createFulfillmentDispatcher({
      url: FULFILLMENT_URL,
      secret: FULFILLMENT_SECRET,
      siteId: principal.siteId,
      store: createSqlFulfillmentDeliveryStore({
        exec: (query, ...binds) => sql.exec<FulfillmentDeliveryRow>(query, ...binds),
      }),
      fetch: async (_target, init) => {
        const headers = new Headers(init.headers);
        deliveries.push({
          body: String(init.body ?? ""),
          signature: headers.get("x-dinkus-fulfillment-signature"),
          idempotencyKey: headers.get("x-dinkus-idempotency-key"),
        });
        return new Response(null, { status: 200 });
      },
    });
    const payload = createFulfillmentPayload({
      providerEventId: "evt_postpaid1",
      attemptId: record.attemptId,
      bindingRef: record.bindingRef,
      siteId: record.siteId,
      amountMinor: record.amountMinor,
      mode: record.mode,
      ...(record.entitlementMetadata ? { entitlementMetadata: record.entitlementMetadata } : {}),
    });
    const first = await dispatcher.deliver(payload);
    const second = await dispatcher.deliver(payload);
    const rows = sql.exec<{ idempotency_key: string; delivered_at: number | null }>(
      "SELECT idempotency_key,delivered_at FROM fulfillment_deliveries ORDER BY idempotency_key",
    ).toArray();
    return { first, second, rows, storedMetadata: record.entitlementMetadata ?? null };
  });
  expect(dispatch.storedMetadata).toEqual({ account_id: "cust_42", sku: "credits-100" });
  expect(dispatch.first).toEqual({ delivered: true, idempotencyKey: "stripe:evt_postpaid1", status: 200 });
  expect(dispatch.second).toEqual({ delivered: false, duplicate: true, idempotencyKey: "stripe:evt_postpaid1" });
  expect(dispatch.rows).toHaveLength(1);
  expect(dispatch.rows[0].delivered_at).not.toBeNull();
  expect(deliveries).toHaveLength(1);
  expect(JSON.parse(deliveries[0].body).entitlementMetadata).toEqual({ account_id: "cust_42", sku: "credits-100" });
  expect(deliveries[0].idempotencyKey).toBe("stripe:evt_postpaid1");
  expect(await verifyFulfillmentSignature(deliveries[0].body, deliveries[0].signature ?? "", FULFILLMENT_SECRET)).toBe(true);

  const finalState = await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    return {
      connection: sql.exec<{ value: string }>("SELECT value FROM connection_state WHERE id=1").one().value,
      paidAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-paid").one().value,
      pendingAttempt: sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-pre-pending").one().value,
    };
  });
  expect(finalState.connection).toBe(snapshot.connection);
  expect(finalState.paidAttempt).toBe(snapshot.paidAttempt);
  expect(JSON.parse(finalState.pendingAttempt)).not.toHaveProperty("entitlementMetadata");
  console.log("UPGRADE_PROOF preRowsByteIdentical=true pendingCompletedWithoutMetadata=true postUpgradeFulfillmentDeliveredOnce=true");
});
