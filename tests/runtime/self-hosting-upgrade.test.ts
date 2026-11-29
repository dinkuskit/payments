import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { afterEach, expect, test, vi } from "vitest";
import { stripeV2Account } from "../helpers/stripe-v2.js";
import worker from "../../src/cloudflare/worker";
import { requestFingerprint } from "../../src/checkout/sessions.js";
import type { PaymentRequest } from "../../src/commerce/checkout-port.js";

// Pre-upgrade -> current data-model compatibility proof.
//
// The Durable Object SQLite schema is unchanged between the pre-upgrade
// Worker (origin/main) and the current Worker: every statement below is the
// EXACT pre-upgrade DDL from the pre-upgrade constructor in
// src/cloudflare/worker.ts, replayed verbatim. Each scenario seeds that DDL
// plus real pre-upgrade hosted-mode rows (connection binding, in-flight and
// paid checkout attempts, wake events), evicts the object so the CURRENT
// constructor re-runs against the old storage, and then verifies
// PRAGMA table_info, row bytes, and operational behavior. This file runs in
// both runtime phases: hosted Connect mode (vitest.config.ts) and direct
// self-hosted mode (vitest.selfhost.config.ts), selected by env below.

const ISSUER = "https://pass.example.invalid";
const AUDIENCE = "self-host-payments";
const JWKS_URL = ISSUER + "/.well-known/jwks.json";
const DIRECT = String(env.STRIPE_DIRECT_MODE ?? "") === "true";
const LEGACY_ACCOUNT = "acct_legacy01";
const BINDING_REF = "stripe_upgrade_binding";

const keypair = await generateKeyPair("ES256");
const publicJwk = await exportJWK(keypair.publicKey);
const JWKS = { keys: [{ ...publicJwk, kid: "upgrade-key", use: "sig", alg: "ES256" }] };
const configured = { ...env, ACCOUNT_ISSUER: ISSUER, ACCOUNT_AUDIENCE: AUDIENCE, ACCOUNT_JWKS_URL: JWKS_URL };

async function signAdmin(site: string) {
  return new SignJWT({ site_id: site, scope: "payments:admin payments:checkout" })
    .setProtectedHeader({ alg: "ES256", kid: "upgrade-key" }).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setSubject("owner-upgrade").setIssuedAt().setExpirationTime("5m").sign(keypair.privateKey);
}

async function signCheckout(site: string) {
  return new SignJWT({ site_id: site, scope: "payments:checkout", site_origin: "https://store.example.invalid" })
    .setProtectedHeader({ alg: "ES256", kid: "upgrade-key" }).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setSubject("owner-upgrade").setIssuedAt().setExpirationTime("5m").sign(keypair.privateKey);
}

async function call(site: string, path: string, init: { method?: string; body?: unknown; checkout?: boolean } = {}) {
  const headers = new Headers();
  const token = init.checkout ? await signCheckout(site) : await signAdmin(site);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("x-dinkus-site", site);
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  if (body) headers.set("content-type", "application/json");
  return worker.fetch(new Request(`https://payments.example.invalid${path}`, {
    method: init.method ?? (body ? "POST" : "GET"), headers, body,
  }), configured);
}

// Exact pre-upgrade (origin/main) DDL, verbatim from the pre-upgrade
// PaymentConnection constructor. No statement below is introduced by this PR.
const PRE_UPGRADE_DDL = [
  "CREATE TABLE connection_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)",
  "CREATE TABLE checkout_attempts (attempt_id TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE authorize_net_attempts (attempt_id TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE authorize_net_webhook_events (event_id TEXT PRIMARY KEY)",
  "CREATE TABLE checkout_wakes (attempt_id TEXT PRIMARY KEY, woke_at INTEGER NOT NULL)",
  "CREATE TABLE checkout_wake_events (event_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, site_id TEXT NOT NULL, binding_ref TEXT NOT NULL, stripe_account_id TEXT NOT NULL, authorize_net_merchant_id TEXT, mode TEXT NOT NULL, received_at INTEGER NOT NULL, acknowledged_at INTEGER, delivery_generation INTEGER NOT NULL DEFAULT 1)",
  "CREATE TABLE authorize_net_paid_twice (attempt_id TEXT PRIMARY KEY, transaction_ids TEXT NOT NULL, amount_minor TEXT NOT NULL, noticed_at INTEGER NOT NULL, owner_account TEXT NOT NULL)",
  "CREATE TABLE authorize_net_open_tries (attempt_id TEXT PRIMARY KEY, site_id TEXT NOT NULL, next_at INTEGER NOT NULL, tries INTEGER NOT NULL, owner_account TEXT NOT NULL)",
  "CREATE TABLE paid_test_checkouts (attempt_id TEXT PRIMARY KEY, binding_ref TEXT NOT NULL, provider TEXT NOT NULL, account_ref TEXT NOT NULL, amount_minor TEXT NOT NULL, currency TEXT NOT NULL, paid_at INTEGER NOT NULL)",
  "CREATE TABLE playground_attempts (attempt_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)",
  "CREATE TABLE playground_rate_hits (bucket TEXT NOT NULL, at INTEGER NOT NULL)",
];

const UPGRADE_LINES = [{ catalogItemId: "sku-1", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "1200" } }];

function checkoutBody(attemptId: string): PaymentRequest {
  return {
    attemptId, bindingRef: BINDING_REF, lines: UPGRADE_LINES,
    total: { currency: "USD", minor: "1200" },
    paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
    paymentMethods: ["card"],
  } as PaymentRequest;
}

function attemptRecord(site: string, attemptId: string, stripeAccountId: string, sessionId: string | null, overrides: Record<string, unknown> = {}) {
  const claimed = 1_800_000_000_000;
  const expires = 1_800_001_860;
  // The pre-upgrade attempt carries the request fingerprint the service
  // computed for its original (identical) checkout request.
  return {
    attemptId, bindingRef: BINDING_REF, stripeAccountId, mode: "test", siteId: site,
    requestFingerprint: requestFingerprint(checkoutBody(attemptId)), lines: UPGRADE_LINES, amountMinor: "1200", currency: "USD",
    claimedAtMs: claimed, requestedExpiresAtSeconds: expires, policyKind: "current-bounded-1800-1860",
    providerCreatedAtSeconds: 1_800_000_000, providerExpiresAtSeconds: expires,
    idempotencyKey: `upgrade-key-${attemptId}`, successUrl: "https://merchant.invalid/success",
    cancelUrl: "https://merchant.invalid/cancel", stripeSessionId: sessionId,
    redirectUrl: sessionId ? `https://checkout.stripe.com/c/pay/${sessionId}` : null, ...overrides,
  };
}

type Stub = ReturnType<typeof env.PAYMENT_CONNECTIONS.getByName>;

async function seedPreUpgrade(stub: Stub, site: string, stripeAccountId: string) {
  await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    // Recreate the storage with the EXACT pre-upgrade DDL (fresh object).
    for (const name of ["connection_state", "checkout_attempts", "authorize_net_attempts",
      "authorize_net_webhook_events", "checkout_wakes", "checkout_wake_events",
      "authorize_net_paid_twice", "authorize_net_open_tries", "paid_test_checkouts",
      "playground_attempts", "playground_rate_hits"]) {
      sql.exec(`DROP TABLE IF EXISTS ${name}`);
    }
    for (const ddl of PRE_UPGRADE_DDL) sql.exec(ddl);
    // Real pre-upgrade hosted-mode rows: connection binding, an in-flight
    // attempt (no provider session yet), a paid attempt (session set), a
    // pending wake event, and auxiliary rows.
    // The authenticated principal accountId is the canonical
    // JSON.stringify([issuer, sub]) form; seed the owner's stored form.
    const connection = {
      bindingRef: BINDING_REF, owner: { accountId: JSON.stringify([ISSUER, "owner-upgrade"]), siteId: site },
      mode: "test", startedAt: 1_700_000_000_000, stripeAccountId,
      authorizeNetMerchantId: null, providerId: "stripe", creationProtocol: "accounts_v2",
    };
    sql.exec("INSERT INTO connection_state (id,value) VALUES (1,?)", JSON.stringify(connection));
    const inflight = attemptRecord(site, "upg_inflight", stripeAccountId, null);
    const paid = attemptRecord(site, "upg_paid", stripeAccountId, "cs_test_upgpaid", { providerCreatedAtSeconds: 1_800_000_000 });
    sql.exec("INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)", inflight.attemptId, JSON.stringify(inflight));
    sql.exec("INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)", paid.attemptId, JSON.stringify(paid));
    sql.exec(
      "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at,delivery_generation) VALUES (?,?,?,?,?,?,?,NULL,1)",
      "evt_upg_pending", "upg_paid", site, BINDING_REF, stripeAccountId, "test", 1_800_000_000_500);
    sql.exec("INSERT INTO checkout_wakes (attempt_id,woke_at) VALUES (?,?)", "upg_paid", 1_800_000_000_500);
    sql.exec("INSERT INTO authorize_net_webhook_events (event_id) VALUES (?)", "evt_anet_upg");
    sql.exec("INSERT INTO paid_test_checkouts (attempt_id,binding_ref,provider,account_ref,amount_minor,currency,paid_at) VALUES (?,?,?,?,?,?,?)",
      "upg_paid", BINDING_REF, "stripe", stripeAccountId, "1200", "USD", 1_800_000_000_123);
  });
}

async function snapshot(stub: Stub) {
  return runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const tables: Record<string, { columns: string[]; text: string }> = {};
    const names = sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").toArray().map(row => row.name);
    for (const name of names) {
      if (name === "sqlite_internal" || name.startsWith("sqlite_")) continue;
      tables[name] = {
        text: sql.exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", name).one().sql ?? "",
        columns: sql.exec<{ name: string; type: string; notnull: number; pk: number }>(
          `PRAGMA table_info(${name})`).toArray().map(column => `${column.name}:${column.type}:${column.notnull}:${column.pk}`),
      };
    }
    const join = (rows: readonly Record<string, unknown>[]) => rows.map(row => JSON.stringify(row));
    return {
      tables,
      connection: join(sql.exec<Record<string, unknown>>("SELECT id,value FROM connection_state ORDER BY id").toArray()),
      attempts: join(sql.exec<Record<string, unknown>>("SELECT attempt_id,value FROM checkout_attempts ORDER BY attempt_id").toArray()),
      wakeEvents: join(sql.exec<Record<string, unknown>>(
        "SELECT event_id,attempt_id,site_id,binding_ref,stripe_account_id,authorize_net_merchant_id,mode,received_at,acknowledged_at,delivery_generation FROM checkout_wake_events ORDER BY event_id").toArray()),
      legacyWakes: join(sql.exec<Record<string, unknown>>("SELECT attempt_id,woke_at FROM checkout_wakes ORDER BY attempt_id").toArray()),
      anetEvents: join(sql.exec<Record<string, unknown>>("SELECT event_id FROM authorize_net_webhook_events ORDER BY event_id").toArray()),
      paidTests: join(sql.exec<Record<string, unknown>>(
        "SELECT attempt_id,binding_ref,provider,account_ref,amount_minor,currency,paid_at FROM paid_test_checkouts ORDER BY attempt_id").toArray()),
    };
  });
}

const stripePaths: string[] = [];
const accountHeaders: (string | null)[] = [];
let currentSite = "";

function mockStripe(ownId: string) {
  stripePaths.length = 0;
  accountHeaders.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.href === JWKS_URL) {
      return new Response(JSON.stringify(JWKS), { headers: { "content-type": "application/json" } });
    }
    stripePaths.push(url.pathname);
    accountHeaders.push(new Headers(init?.headers).get("stripe-account"));
    if (url.pathname === "/v1/account") return Response.json({ object: "account", id: ownId });
    // Hosted Connect (Accounts v2) readiness and direct readiness share the
    // acct retrieval path prefix; each branch serves its own shape below.
    if (url.pathname === `/v1/accounts/${LEGACY_ACCOUNT}` || url.pathname === "/v1/accounts/acct_A") {
      const id = url.pathname.split("/").at(-1) ?? "";
      return Response.json({
        object: "account", id, charges_enabled: true, payouts_enabled: true,
        details_submitted: true, capabilities: { card_payments: "active" },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      });
    }
    const v2 = url.pathname.match(/^\/v2\/core\/accounts\/([^/]+)$/);
    if (v2) return Response.json(stripeV2Account(v2[1], true));
    if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
      const params = new URLSearchParams(String(init.body ?? ""));
      const expiresAt = Number(params.get("expires_at"));
      return Response.json({
        object: "checkout.session", id: "cs_test_upgnew",
        url: "https://checkout.stripe.com/c/pay/cs_test_upgnew",
        status: "open", payment_status: "unpaid", amount_total: 1200, currency: "usd",
        created: expiresAt - 1860, expires_at: expiresAt, livemode: false, payment_intent: null,
        metadata: { dinkus_attempt: params.get("metadata[dinkus_attempt]"), dinkus_binding: params.get("metadata[dinkus_binding]"), dinkus_site: params.get("metadata[dinkus_site]") },
        payment_method_types: ["card"],
      });
    }
    if (url.pathname === "/v1/checkout/sessions/cs_test_upgpaid") {
      const paidExpires = 1_800_001_860;
      return Response.json({
        object: "checkout.session", id: "cs_test_upgpaid", url: null,
        status: "complete", payment_status: "paid", amount_total: 1200, currency: "usd",
        created: 1_800_000_000, expires_at: paidExpires, livemode: false, payment_intent: "pi_upgpaid",
        metadata: { dinkus_attempt: "upg_paid", dinkus_binding: BINDING_REF, dinkus_site: currentSite },
        payment_method_types: ["card"],
      });
    }
    const intentMatch = url.pathname.match(/^\/v1\/payment_intents\/(pi_upgpaid)$/);
    if (intentMatch) return Response.json({ object: "payment_intent", id: "pi_upgpaid", status: "succeeded", amount: 1200, currency: "usd", latest_charge: null });
    return new Response("missing fixture", { status: 404 });
  });
}

afterEach(() => vi.restoreAllMocks());

test("pre-upgrade (origin/main) storage boots the upgraded object with zero data loss and idempotent re-init", async () => {
  const site = crypto.randomUUID();
  const name = JSON.stringify(["test", site]);
  const first = env.PAYMENT_CONNECTIONS.getByName(name);
  await seedPreUpgrade(first, site, LEGACY_ACCOUNT);
  const before = await snapshot(first);
  // Sanity: the seeded rows are the real pre-upgrade rows.
  expect(before.connection).toHaveLength(1);
  expect(before.attempts).toHaveLength(2);
  expect(before.wakeEvents).toHaveLength(1);
  console.log("upgrade-proof pre-upgrade schema:", JSON.stringify(before.tables.checkout_wake_events.columns));
  // Boot the CURRENT object against the pre-upgrade storage: eviction
  // re-runs the constructor (CREATE TABLE IF NOT EXISTS / PRAGMA guards).
  await evictDurableObject(first);
  const second = env.PAYMENT_CONNECTIONS.getByName(name);
  const afterUpgrade = await snapshot(second);
  // The only schema delta of the upgrade boot is the additive set_aside_at
  // column (PRAGMA-guarded ALTER); every other table definition is identical.
  const expectedWake = before.tables.checkout_wake_events;
  expect(afterUpgrade.tables.checkout_wake_events.columns).toEqual([...expectedWake.columns, "set_aside_at:INTEGER:0:0"]);
  expect(afterUpgrade.tables.checkout_wake_events.text).toBe(expectedWake.text.replace(/\)$/, ", set_aside_at INTEGER)"));
  for (const table of Object.keys(before.tables)) {
    if (table !== "checkout_wake_events") expect(afterUpgrade.tables[table]).toEqual(before.tables[table]);
  }
  expect(afterUpgrade.connection).toEqual(before.connection);
  expect(afterUpgrade.attempts).toEqual(before.attempts);
  expect(afterUpgrade.wakeEvents).toEqual(before.wakeEvents);
  expect(afterUpgrade.legacyWakes).toEqual(before.legacyWakes);
  expect(afterUpgrade.anetEvents).toEqual(before.anetEvents);
  expect(afterUpgrade.paidTests).toEqual(before.paidTests);
  console.log("upgrade-proof post-upgrade schema:", JSON.stringify(afterUpgrade.tables.checkout_wake_events.columns),
    "rows-preserved:", JSON.stringify({
      connection: afterUpgrade.connection.length, attempts: afterUpgrade.attempts.length,
      wakeEvents: afterUpgrade.wakeEvents.length,
    }));
  // Idempotent re-initialization: another eviction + boot changes nothing.
  await evictDurableObject(second);
  const third = env.PAYMENT_CONNECTIONS.getByName(name);
  const afterReinit = await snapshot(third);
  expect(afterReinit).toEqual(afterUpgrade);
  console.log("upgrade-proof idempotent re-init: schema+rows identical after second boot");
});

test.runIf(!DIRECT)("hosted Connect: pre-upgrade rows stay operational after upgrade", async () => {
  const site = crypto.randomUUID();
  currentSite = site;
  const name = JSON.stringify(["test", site]);
  await seedPreUpgrade(env.PAYMENT_CONNECTIONS.getByName(name), site, LEGACY_ACCOUNT);
  await evictDurableObject(env.PAYMENT_CONNECTIONS.getByName(name));
  const stub = env.PAYMENT_CONNECTIONS.getByName(name);
  const before = await snapshot(stub);
  mockStripe(LEGACY_ACCOUNT);
  // Existing connection still reports ready through Accounts v2.
  const status = await call(site, "/v1/status");
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ state: "ready", mode: "test" });
  expect(stripePaths).toContain(`/v2/core/accounts/${LEGACY_ACCOUNT}`);
  // The pre-upgrade in-flight attempt is lookup-operational.
  const lookup = await call(site, "/v1/checkout/lookup", { checkout: true, body: checkoutBody("upg_paid") });
  expect(lookup.status).toBe(200);
  expect(await lookup.json()).toMatchObject({ outcome: "paid" });
  expect(accountHeaders.every(header => header === LEGACY_ACCOUNT || header === null)).toBe(true);
  // A new checkout under the pre-upgrade binding carries the Connect header.
  const created = await call(site, "/v1/checkout/session", { checkout: true, body: checkoutBody("upg_new") });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ outcome: "open" });
  expect(accountHeaders).toContain(LEGACY_ACCOUNT);
  // Zero Connect account creation; connection bytes and untouched rows intact.
  expect(stripePaths.filter(path => path === "/v2/core/accounts")).toEqual([]);
  const after = await snapshot(stub);
  expect(after.connection).toEqual(before.connection);
  expect(after.wakeEvents).toEqual(before.wakeEvents);
  expect(after.legacyWakes).toEqual(before.legacyWakes);
  expect(after.anetEvents).toEqual(before.anetEvents);
  expect(after.attempts).toHaveLength(3);
  const stored = (rows: string[]) => new Map(rows.map(row => {
    const parsed = JSON.parse(row) as { attempt_id: string; value: string };
    return [parsed.attempt_id, JSON.parse(parsed.value) as Record<string, unknown>];
  }));
  const afterById = stored(after.attempts);
  expect(afterById.get("upg_inflight")).toMatchObject({ bindingRef: BINDING_REF, stripeAccountId: LEGACY_ACCOUNT, siteId: site });
  expect(afterById.get("upg_paid")).toMatchObject({ bindingRef: BINDING_REF, stripeAccountId: LEGACY_ACCOUNT });
  const attemptIdOf = (row: string) => (JSON.parse(row) as { attempt_id: string }).attempt_id;
  expect(after.attempts.find(row => attemptIdOf(row) === "upg_inflight"))
    .toBe(before.attempts.find(row => attemptIdOf(row) === "upg_inflight"));
  console.log("upgrade-proof hosted: status=ready, pre-upgrade lookup=paid, new session=open, rows preserved");
});

test.runIf(DIRECT)("direct: pre-upgrade rows stay operational after upgrade", async () => {
  const site = crypto.randomUUID();
  currentSite = site;
  const name = JSON.stringify(["test", site]);
  await seedPreUpgrade(env.PAYMENT_CONNECTIONS.getByName(name), site, LEGACY_ACCOUNT);
  await evictDurableObject(env.PAYMENT_CONNECTIONS.getByName(name));
  const stub = env.PAYMENT_CONNECTIONS.getByName(name);
  const before = await snapshot(stub);
  mockStripe(LEGACY_ACCOUNT);
  const status = await call(site, "/v1/status");
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ state: "ready", mode: "test" });
  const lookup = await call(site, "/v1/checkout/lookup", { checkout: true, body: checkoutBody("upg_paid") });
  expect(lookup.status).toBe(200);
  expect(await lookup.json()).toMatchObject({ outcome: "paid" });
  const created = await call(site, "/v1/checkout/session", { checkout: true, body: checkoutBody("upg_new") });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ outcome: "open" });
  // Direct calls never send a Stripe-Account header.
  expect(accountHeaders.every(header => header === null)).toBe(true);
  const after = await snapshot(stub);
  expect(after.connection).toEqual(before.connection);
  expect(after.wakeEvents).toEqual(before.wakeEvents);
  expect(after.attempts).toHaveLength(3);
  console.log("upgrade-proof direct: status=ready, pre-upgrade lookup=paid, new session=open, rows preserved");
});

test.runIf(DIRECT)("direct: pre-upgrade acct_A binding is rejected for operator key acct_P with zero checkout I/O", async () => {
  const site = crypto.randomUUID();
  currentSite = site;
  const name = JSON.stringify(["test", site]);
  await seedPreUpgrade(env.PAYMENT_CONNECTIONS.getByName(name), site, "acct_A");
  await evictDurableObject(env.PAYMENT_CONNECTIONS.getByName(name));
  const stub = env.PAYMENT_CONNECTIONS.getByName(name);
  const before = await snapshot(stub);
  // The operator key now belongs to acct_P.
  mockStripe("acct_P");
  const status = await call(site, "/v1/status");
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ state: "checking" });
  expect(stripePaths).toContain("/v1/account");
  expect(stripePaths).not.toContain("/v1/accounts/acct_A");
  const checkoutPathsBefore = stripePaths.filter(path => path.startsWith("/v1/checkout/sessions"));
  const created = await call(site, "/v1/checkout/session", { checkout: true, body: checkoutBody("upg_attempt") });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ outcome: "unknown" });
  expect(stripePaths.filter(path => path.startsWith("/v1/checkout/sessions"))).toEqual(checkoutPathsBefore);
  // Pre-upgrade stored rows are preserved intact.
  const after = await snapshot(stub);
  expect(after).toEqual(before);
  console.log("upgrade-proof direct mismatch: acct_A rejected for acct_P, 0 checkout I/O, rows preserved");
  // Restoring the acct_A key restores ready: the stored recipient was never overwritten.
  mockStripe("acct_A");
  const restored = await call(site, "/v1/status");
  expect(await restored.json()).toMatchObject({ state: "ready" });
});
