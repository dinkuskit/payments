import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { generateKeyPair, SignJWT } from "jose";
import { afterEach, expect, test, vi } from "vitest";
import { encodeWakeListCursor, WAKE_PAGE_HEADER } from "../../src/checkout/wakes.js";
import { createAccountAuthenticator } from "../../src/hosted/auth.js";
import { createHostedHandler } from "../../src/hosted/http.js";

const bindingRef = "binding_runtime";
const accountId = "acct_runtime";

function principal(siteId: string, owner = "synthetic-owner") {
  return { accountId: owner, siteId };
}

function attempt(siteId: string, attemptId: string, overrides: Record<string, unknown> = {}) {
  return {
    attemptId, bindingRef, stripeAccountId: accountId, mode: "test", siteId,
    requestFingerprint: "original-request", lines: [], amountMinor: "100", currency: "USD",
    claimedAtMs: 1_800_000_000_000, requestedExpiresAtSeconds: 1_800_001_800,
    providerCreatedAtSeconds: 1_800_000_000, providerExpiresAtSeconds: 1_800_001_800,
    idempotencyKey: "original-key", successUrl: "https://merchant.invalid/success",
    cancelUrl: "https://merchant.invalid/cancel", stripeSessionId: `cs_${attemptId}`,
    redirectUrl: `https://checkout.stripe.com/c/pay/cs_${attemptId}`, ...overrides,
  };
}

function wake(eventId: string, attemptId: string, wokeAt: number) {
  return { eventId, attemptId, bindingRef, deliveryGeneration: 1, wokeAt };
}

async function seedConnection(
  stub: any,
  siteId: string,
  attempts: Record<string, unknown>[],
  owner = principal(siteId),
) {
  await runInDurableObject(stub, instance => {
    const sql = (instance as any).ctx.storage.sql;
    sql.exec("INSERT INTO connection_state (id,value) VALUES (1,?)", JSON.stringify({
      bindingRef, owner, mode: "test", startedAt: 1, stripeAccountId: accountId,
    }));
    for (const record of attempts) {
      sql.exec("INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)", (record as any).attemptId, JSON.stringify(record));
    }
  });
}

async function eventRows(stub: any) {
  return runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
    "SELECT event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at,delivery_generation FROM checkout_wake_events ORDER BY event_id",
  ).toArray());
}

async function errorFrom(stub: any, operation: (instance: any) => Promise<unknown>) {
  return runInDurableObject(stub, async instance => {
    try {
      await operation(instance);
      return "allowed";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
}

test("real SQLite additive upgrade preserves canonical, tombstone, legacy, and attempt bytes", async () => {
  const siteId = crypto.randomUUID();
  const owner = principal(siteId);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const pendingAttempt = attempt(siteId, "attempt_pending");
  const ackedAttempt = attempt(siteId, "attempt_acked");
  const historicalAttempt = attempt(siteId, "attempt_legacy");
  const pending = wake("evt_pending", pendingAttempt.attemptId, 1_800_000_000_123);
  const acked = wake("evt_acked", ackedAttempt.attemptId, 1_800_000_000_124);
  const attemptBytes = [
    [pendingAttempt.attemptId, JSON.stringify(pendingAttempt)],
    [ackedAttempt.attemptId, JSON.stringify(ackedAttempt)],
    [historicalAttempt.attemptId, JSON.stringify(historicalAttempt)],
  ];

  await seedConnection(stub, siteId, [pendingAttempt, ackedAttempt, historicalAttempt]);
  await runInDurableObject(stub, instance => {
    const sql = (instance as any).ctx.storage.sql;
    sql.exec("DROP TABLE checkout_wake_events");
    sql.exec("CREATE TABLE checkout_wake_events (event_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, site_id TEXT NOT NULL, binding_ref TEXT NOT NULL, stripe_account_id TEXT NOT NULL, mode TEXT NOT NULL, received_at INTEGER NOT NULL, acknowledged_at INTEGER)");
    sql.exec("INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,NULL)",
      pending.eventId, pending.attemptId, siteId, bindingRef, accountId, "test", pending.wokeAt);
    sql.exec("INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,?)",
      acked.eventId, acked.attemptId, siteId, bindingRef, accountId, "test", acked.wokeAt, 1_800_000_000_999);
    sql.exec("INSERT INTO checkout_wakes (attempt_id,woke_at) VALUES (?,?)", historicalAttempt.attemptId, 1_700_000_000_001);
  });
  await evictDurableObject(stub);
  const reopened = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));

  expect(await reopened.listWakes(owner, bindingRef, 25)).toEqual([pending]);
  expect(await reopened.listWakes(owner, bindingRef, 25)).toEqual([pending]);
  expect((await reopened.listWakes(owner, bindingRef, 25)).some((item: any) => item.attemptId === historicalAttempt.attemptId)).toBe(false);
  expect(await reopened.acknowledgeWake(owner, pending)).toBe(true);
  expect(await reopened.acknowledgeWake(owner, pending)).toBe(true);
  expect(await reopened.acknowledgeWake(owner, acked)).toBe(true);
  expect(await reopened.listWakes(owner, bindingRef, 25)).toEqual([]);

  await evictDurableObject(reopened);
  const final = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const preserved = await runInDurableObject(final, instance => {
    const sql = (instance as any).ctx.storage.sql;
    return {
      columns: sql.exec("PRAGMA table_info(checkout_wake_events)").toArray().map((column: any) => column.name),
      events: sql.exec("SELECT event_id,received_at,acknowledged_at,delivery_generation,set_aside_at FROM checkout_wake_events ORDER BY event_id").toArray(),
      legacy: sql.exec("SELECT attempt_id,woke_at FROM checkout_wakes ORDER BY attempt_id").toArray(),
      attempts: sql.exec("SELECT attempt_id,value FROM checkout_attempts ORDER BY attempt_id").toArray(),
    };
  });
  expect(preserved.columns).toContain("delivery_generation");
  // The set-aside column is added to the old table too; rows written before it keep NULL, so the pending one was
  // listed and acknowledged above as before.
  expect(preserved.columns).toContain("set_aside_at");
  expect(preserved.events).toEqual([
    { event_id: "evt_acked", received_at: acked.wokeAt, acknowledged_at: 1_800_000_000_999, delivery_generation: 1, set_aside_at: null },
    { event_id: "evt_pending", received_at: pending.wokeAt, acknowledged_at: expect.any(Number), delivery_generation: 1, set_aside_at: null },
  ]);
  expect(preserved.legacy).toEqual([{ attempt_id: historicalAttempt.attemptId, woke_at: 1_700_000_000_001 }]);
  expect(preserved.attempts).toEqual([
    { attempt_id: ackedAttempt.attemptId, value: attemptBytes[1][1] },
    { attempt_id: historicalAttempt.attemptId, value: attemptBytes[2][1] },
    { attempt_id: pendingAttempt.attemptId, value: attemptBytes[0][1] },
  ]);
});

test("wrong owners, foreign bindings, and row or attempt context mismatches disclose or mutate nothing", async () => {
  const siteId = crypto.randomUUID();
  const owner = principal(siteId);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const record = attempt(siteId, "attempt_reject");
  const event = wake("evt_reject", record.attemptId, 1_800_000_000_200);
  await seedConnection(stub, siteId, [record]);
  await runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
    "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,NULL)",
    event.eventId, event.attemptId, siteId, bindingRef, accountId, "test", event.wokeAt,
  ));

  const wrongOwner = principal(siteId, "other-owner");
  expect(await errorFrom(stub, instance => instance.listWakes(wrongOwner, bindingRef, 25))).toBe("connection_owner_mismatch");
  expect(await errorFrom(stub, instance => instance.acknowledgeWake(wrongOwner, event))).toBe("connection_owner_mismatch");
  const foreign = { ...event, bindingRef: "foreign-binding" };
  expect(await errorFrom(stub, instance => instance.listWakes(owner, foreign.bindingRef, 25))).toBe("binding_not_found");
  expect(await errorFrom(stub, instance => instance.acknowledgeWake(owner, foreign))).toBe("binding_not_found");

  for (const [field, value, restored] of [
    ["site_id", "other-site", siteId], ["binding_ref", "other-binding", bindingRef],
    ["stripe_account_id", "acct_other", accountId], ["mode", "live", "test"],
  ] as const) {
    await runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
      `UPDATE checkout_wake_events SET ${field}=? WHERE event_id=?`, value, event.eventId,
    ));
    expect(await errorFrom(stub, instance => instance.listWakes(owner, bindingRef, 25)))
      .toBe(field === "binding_ref" ? "allowed" : "wake_association_mismatch");
    expect(await errorFrom(stub, instance => instance.acknowledgeWake(owner, event))).toBe("wake_association_mismatch");
    expect((await eventRows(stub))[0].acknowledged_at).toBeNull();
    await runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
      `UPDATE checkout_wake_events SET ${field}=? WHERE event_id=?`, restored, event.eventId,
    ));
  }
  for (const [field, value] of [
    ["siteId", "other-site"], ["bindingRef", "other-binding"],
    ["stripeAccountId", "acct_other"], ["mode", "live"],
  ] as const) {
    await runInDurableObject(stub, instance => {
      const sql = (instance as any).ctx.storage.sql;
      const current = sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", record.attemptId).toArray()[0].value;
      sql.exec("UPDATE checkout_attempts SET value=? WHERE attempt_id=?", JSON.stringify({ ...JSON.parse(current), [field]: value }), record.attemptId);
    });
    expect(await errorFrom(stub, instance => instance.listWakes(owner, bindingRef, 25))).toBe("wake_association_mismatch");
    expect(await errorFrom(stub, instance => instance.acknowledgeWake(owner, event))).toBe("wake_association_mismatch");
    expect((await eventRows(stub))[0].acknowledged_at).toBeNull();
    await runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
      "UPDATE checkout_attempts SET value=? WHERE attempt_id=?", JSON.stringify(record), record.attemptId,
    ));
  }
  expect((await eventRows(stub))[0]).toMatchObject({
    event_id: event.eventId, attempt_id: event.attemptId, site_id: siteId,
    binding_ref: bindingRef, stripe_account_id: accountId, mode: "test",
  });
});

test("exact ACK rejects stale or foreign snapshots, retains newer work, and serializes ACK races", async () => {
  const siteId = crypto.randomUUID();
  const owner = principal(siteId);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const firstRecord = attempt(siteId, "attempt_first");
  const newerRecord = attempt(siteId, "attempt_newer");
  const concurrentRecord = attempt(siteId, "attempt_concurrent");
  const first = wake("evt_first", firstRecord.attemptId, 1_800_000_000_300);
  const newer = wake("evt_newer", newerRecord.attemptId, 1_800_000_000_301);
  const concurrent = wake("evt_concurrent", concurrentRecord.attemptId, 1_800_000_000_302);
  await seedConnection(stub, siteId, [firstRecord, newerRecord, concurrentRecord]);
  await runInDurableObject(stub, instance => {
    const sql = (instance as any).ctx.storage.sql;
    for (const item of [first, newer, concurrent]) {
      sql.exec("INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,NULL)",
        item.eventId, item.attemptId, siteId, bindingRef, accountId, "test", item.wokeAt);
    }
  });

  for (const forged of [
    { ...first, attemptId: "wrong-attempt" }, { ...first, bindingRef: "wrong-binding" },
    { ...first, deliveryGeneration: 2 }, { ...first, wokeAt: first.wokeAt + 1 },
    { ...first, eventId: "evt_unknown" },
  ]) {
    expect(await errorFrom(stub, instance => instance.acknowledgeWake(owner, forged))).not.toBe("allowed");
  }
  expect((await eventRows(stub)).every((row: any) => row.acknowledged_at === null)).toBe(true);
  expect(await stub.acknowledgeWake(owner, first)).toBe(true);
  expect(await stub.listWakes(owner, bindingRef, 25)).toEqual([newer, concurrent]);
  expect(await errorFrom(stub, instance => instance.acknowledgeWake(owner, { ...first, attemptId: "wrong-after-tombstone" }))).not.toBe("allowed");
  expect(await stub.acknowledgeWake(owner, first)).toBe(true);

  const [left, right] = await Promise.all([
    stub.acknowledgeWake(owner, concurrent), stub.acknowledgeWake(owner, concurrent),
  ]);
  expect([left, right].sort()).toEqual([true, true]);
  expect((await eventRows(stub)).filter((row: any) => row.event_id === concurrent.eventId && row.acknowledged_at !== null)).toHaveLength(1);

  let started!: () => void;
  let hostedAck!: Promise<boolean>;
  const began = new Promise<void>(resolve => { started = resolve; });
  const internal = stub.consumeWakes(async () => {
    started();
    hostedAck = stub.acknowledgeWake(owner, newer);
    await hostedAck;
    return true;
  });
  await began;
  expect(await internal).toEqual({ inspected: 1, acknowledged: 0 });
  expect(await hostedAck).toBe(true);
  expect((await eventRows(stub)).filter((row: any) => row.acknowledged_at === null)).toEqual([]);
});

test("signed JWT list and ACK reach the real Durable Object without provider traffic", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("unexpected provider traffic");
  });
  const siteId = crypto.randomUUID();
  const issuer = "https://accounts.example.invalid";
  const owner = principal(siteId, JSON.stringify([issuer, "merchant-a"]));
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const record = attempt(siteId, "attempt_http");
  const event = wake("evt_http", record.attemptId, 1_800_000_000_400);
  await seedConnection(stub, siteId, [record], owner);
  await runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
    "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,NULL)",
    event.eventId, event.attemptId, siteId, bindingRef, accountId, "test", event.wokeAt,
  ));
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const authenticate = createAccountAuthenticator(
    { issuer, audience: "dinkus-payments", jwksUrl: `${issuer}/jwks` }, async () => publicKey,
  );
  const signToken = (subject: string) => new SignJWT({ site_id: siteId, scope: "payments:checkout" })
    .setProtectedHeader({ alg: "ES256" }).setIssuer(issuer).setAudience("dinkus-payments")
    .setSubject(subject).setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const token = await signToken("merchant-a");
  const differentOwnerToken = await signToken("merchant-b");
  const handle = createHostedHandler({
    authenticate, service: () => ({} as any),
    wakes: authenticatedPrincipal => ({
      list: (ref, limit, cursor) => stub.listWakePage(authenticatedPrincipal, ref, limit, cursor),
      acknowledge: snapshot => stub.acknowledgeWake(authenticatedPrincipal, snapshot),
    }),
  });
  const wakeUrl = `https://service.invalid/v1/checkout/wakes?bindingRef=${bindingRef}`;
  const wrongHeaders = { authorization: `Bearer ${differentOwnerToken}`, "x-dinkus-site": siteId };
  const wrongListed = await handle(new Request(wakeUrl, { headers: wrongHeaders }));
  expect(wrongListed.status).toBe(403);
  const wrongAcknowledged = await handle(new Request("https://service.invalid/v1/checkout/wakes/ack", {
    method: "POST", headers: wrongHeaders, body: JSON.stringify(event),
  }));
  expect(wrongAcknowledged.status).toBe(403);
  expect((await eventRows(stub))[0].acknowledged_at).toBeNull();

  const headers = { authorization: `Bearer ${token}`, "x-dinkus-site": siteId };
  const listed = await handle(new Request(wakeUrl, { headers }));
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual([event]);
  const acknowledged = await handle(new Request("https://service.invalid/v1/checkout/wakes/ack", {
    method: "POST", headers, body: JSON.stringify(event),
  }));
  expect(acknowledged.status).toBe(200);
  expect(await acknowledged.json()).toEqual({ acknowledged: true });
  expect((await eventRows(stub))[0].acknowledged_at).toEqual(expect.any(Number));
});

afterEach(() => vi.restoreAllMocks());

test("a malformed wake row is set aside in SQLite, never acknowledged, so a batch of one reaches the next row", async () => {
  const siteId = crypto.randomUUID();
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await runInDurableObject(stub, instance => {
    const sql = (instance as any).ctx.storage.sql;
    const insert = "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at) VALUES (?,?,?,?,?,?,?)";
    sql.exec(insert, "evt_bad", "attempt_bad", siteId, bindingRef, accountId, "production", 1);
    sql.exec(insert, "evt_good", "attempt_good", siteId, bindingRef, accountId, "test", 2);
  });
  const seen: string[] = [];
  const consume = () => runInDurableObject(stub, instance => (instance as any).consumeWakes(async (context: { eventId: string }) => (seen.push(context.eventId), true), 1));
  expect(await consume()).toEqual({ inspected: 1, acknowledged: 0 });
  expect(await consume()).toEqual({ inspected: 1, acknowledged: 1 });
  expect(seen).toEqual(["evt_good"]);
  const rows = await runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
    "SELECT event_id, acknowledged_at, set_aside_at FROM checkout_wake_events ORDER BY event_id").toArray());
  expect(rows).toMatchObject([
    { event_id: "evt_bad", acknowledged_at: null, set_aside_at: expect.any(Number) },
    { event_id: "evt_good", acknowledged_at: expect.any(Number), set_aside_at: null },
  ]);
});

function notice(index: number, wokeAt = 1_800_000_000_000 + index) {
  const suffix = String(index).padStart(3, "0");
  return { eventId: `evt_n${suffix}`, attemptId: `attempt_n${suffix}`, wokeAt };
}

async function seedNotices(stub: any, siteId: string, notices: { eventId: string; attemptId: string; wokeAt: number }[], owner = principal(siteId)) {
  await seedConnection(stub, siteId, notices.map(item => attempt(siteId, item.attemptId)), owner);
  await runInDurableObject(stub, instance => {
    const sql = (instance as any).ctx.storage.sql;
    for (const item of notices) {
      sql.exec(
        "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,NULL)",
        item.eventId, item.attemptId, siteId, bindingRef, accountId, "test", item.wokeAt,
      );
    }
  });
  return owner;
}

async function wakeRows(stub: any) {
  return runInDurableObject(stub, instance => (instance as any).ctx.storage.sql.exec(
    "SELECT event_id, received_at, acknowledged_at FROM checkout_wake_events ORDER BY received_at, event_id",
  ).toArray());
}

async function wakeRoute(siteId: string) {
  const issuer = "https://accounts.example.invalid";
  const owner = principal(siteId, JSON.stringify([issuer, "merchant-a"]));
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const authenticate = createAccountAuthenticator(
    { issuer, audience: "dinkus-payments", jwksUrl: `${issuer}/jwks` }, async () => publicKey,
  );
  const token = await new SignJWT({ site_id: siteId, scope: "payments:checkout" })
    .setProtectedHeader({ alg: "ES256" }).setIssuer(issuer).setAudience("dinkus-payments")
    .setSubject("merchant-a").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const headers = { authorization: `Bearer ${token}`, "x-dinkus-site": siteId };
  const handle = createHostedHandler({
    authenticate, service: () => ({} as any),
    wakes: () => ({
      list: (ref: string, limit: number, cursor?: string) => stub.listWakePage(owner, ref, limit, cursor),
      acknowledge: (snapshot: { eventId: string }) => stub.acknowledgeWake(owner, snapshot),
    }),
  });
  const get = (query: string, extra?: Record<string, string>) => handle(new Request(
    `https://service.invalid/v1/checkout/wakes?${query}`,
    { headers: { ...headers, ...extra } },
  ));
  return { stub, owner, headers, handle, get };
}

const pageHeaders = { [WAKE_PAGE_HEADER.name]: WAKE_PAGE_HEADER.value };

test("one hundred older notices no longer hide a newer paid notice", async () => {
  const siteId = crypto.randomUUID();
  const notices = Array.from({ length: 101 }, (_, index) => notice(index));
  const older = notices.slice(0, 100).map(item => wake(item.eventId, item.attemptId, item.wokeAt));
  const newer = wake(notices[100].eventId, notices[100].attemptId, notices[100].wokeAt);
  const route = await wakeRoute(siteId);
  await seedNotices(route.stub, siteId, notices, route.owner);
  const before = await wakeRows(route.stub);

  const legacy = await route.get(`bindingRef=${bindingRef}&limit=100`);
  expect(legacy.status).toBe(200);
  expect(await legacy.json()).toEqual(older);
  expect(await (await route.get(`bindingRef=${bindingRef}&limit=100`)).json()).toEqual(older);

  const first = await route.get(`bindingRef=${bindingRef}&limit=100`, pageHeaders);
  expect(first.status).toBe(200);
  const page1 = await first.json() as { wakes: typeof older; hasMore: boolean; nextCursor: string };
  expect(page1).toEqual({ wakes: older, hasMore: true, nextCursor: expect.any(String) });
  const second = await route.get(`bindingRef=${bindingRef}&limit=100&cursor=${encodeURIComponent(page1.nextCursor)}`);
  expect(await second.json()).toEqual({ wakes: [newer], hasMore: false, nextCursor: null });
  expect(await wakeRows(route.stub)).toEqual(before);

  const acknowledged = await route.handle(new Request("https://service.invalid/v1/checkout/wakes/ack", {
    method: "POST", headers: route.headers, body: JSON.stringify(newer),
  }));
  expect(acknowledged.status).toBe(200);
  expect(await acknowledged.json()).toEqual({ acknowledged: true });
  const after = await wakeRows(route.stub);
  expect(after.filter((row: { acknowledged_at: number | null }) => row.acknowledged_at !== null).map((row: { event_id: string }) => row.event_id)).toEqual([newer.eventId]);
  expect(after.filter((row: { acknowledged_at: number | null }) => row.acknowledged_at === null)).toHaveLength(100);
  expect(await (await route.get(`bindingRef=${bindingRef}&limit=100`)).json()).toEqual(older);
});

test("ninety-nine older notices and one newer notice fit on the first page", async () => {
  const siteId = crypto.randomUUID();
  const notices = Array.from({ length: 100 }, (_, index) => notice(index));
  const route = await wakeRoute(siteId);
  await seedNotices(route.stub, siteId, notices, route.owner);
  const page = await (await route.get(`bindingRef=${bindingRef}&limit=100`, pageHeaders)).json();
  expect(page).toEqual({
    wakes: notices.map(item => wake(item.eventId, item.attemptId, item.wokeAt)),
    hasMore: false,
    nextCursor: null,
  });
});

test("an exact multiple of the limit ends on a full page with no further cursor", async () => {
  const siteId = crypto.randomUUID();
  const notices = Array.from({ length: 200 }, (_, index) => notice(index));
  const route = await wakeRoute(siteId);
  await seedNotices(route.stub, siteId, notices, route.owner);
  const first = await (await route.get(`bindingRef=${bindingRef}&limit=100`, pageHeaders)).json() as { wakes: { eventId: string }[]; hasMore: boolean; nextCursor: string };
  const second = await (await route.get(`bindingRef=${bindingRef}&limit=100&cursor=${encodeURIComponent(first.nextCursor)}`, pageHeaders)).json() as { wakes: { eventId: string }[]; hasMore: boolean; nextCursor: null };
  expect(first.wakes).toHaveLength(100);
  expect(first.hasMore).toBe(true);
  expect(second).toMatchObject({ hasMore: false, nextCursor: null });
  expect(second.wakes).toHaveLength(100);
  const seen = [...first.wakes, ...second.wakes].map(item => item.eventId);
  expect(new Set(seen).size).toBe(200);
  expect(seen).toEqual(notices.map(item => item.eventId));
  expect((await wakeRows(route.stub)).every((row: { acknowledged_at: number | null }) => row.acknowledged_at === null)).toBe(true);
});

test("pages stay exact when notices are acknowledged or inserted between reads", async () => {
  const siteId = crypto.randomUUID();
  const route = await wakeRoute(siteId);
  const notices = [0, 1, 2, 3].map(index => notice(index, 5_000 + index));
  await seedNotices(route.stub, siteId, notices, route.owner);
  const first = await route.stub.listWakePage(route.owner, bindingRef, 2);
  expect(first.wakes.map((item: { eventId: string }) => item.eventId)).toEqual(["evt_n000", "evt_n001"]);
  expect(first.hasMore).toBe(true);

  expect(await route.stub.acknowledgeWake(route.owner, first.wakes[0])).toBe(true);
  await runInDurableObject(route.stub, instance => {
    const sql = (instance as any).ctx.storage.sql;
    const insert = "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,NULL)";
    sql.exec(insert, "evt_early", "attempt_early", siteId, bindingRef, accountId, "test", 1);
    sql.exec(insert, "evt_n001b", "attempt_tied", siteId, bindingRef, accountId, "test", notices[1].wokeAt);
    sql.exec(insert, "evt_later", "attempt_later", siteId, bindingRef, accountId, "test", 9_000);
    for (const attemptId of ["attempt_early", "attempt_tied", "attempt_later"]) {
      sql.exec("INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)", attemptId, JSON.stringify(attempt(siteId, attemptId)));
    }
  });
  expect(await route.stub.acknowledgeWake(route.owner, wake("evt_n002", "attempt_n002", notices[2].wokeAt))).toBe(true);

  const second = await route.stub.listWakePage(route.owner, bindingRef, 2, first.nextCursor);
  expect(second.wakes.map((item: { eventId: string }) => item.eventId)).toEqual(["evt_n001b", "evt_n003"]);
  expect(second.hasMore).toBe(true);
  const third = await route.stub.listWakePage(route.owner, bindingRef, 2, second.nextCursor);
  expect(third).toEqual({
    wakes: [wake("evt_later", "attempt_later", 9_000)],
    hasMore: false,
    nextCursor: null,
  });
  const retained = await wakeRows(route.stub);
  expect(retained.find((row: { event_id: string }) => row.event_id === "evt_early").acknowledged_at).toBeNull();
  expect(retained.find((row: { event_id: string }) => row.event_id === "evt_n001").acknowledged_at).toBeNull();
  expect(retained.find((row: { event_id: string }) => row.event_id === "evt_n000").acknowledged_at).toEqual(expect.any(Number));
  expect(retained.find((row: { event_id: string }) => row.event_id === "evt_n002").acknowledged_at).toEqual(expect.any(Number));
  expect(retained).toHaveLength(7);
});

test("equal receipt times continue by event id, and a bad cursor changes nothing", async () => {
  const siteId = crypto.randomUUID();
  const route = await wakeRoute(siteId);
  const tied = [
    { eventId: "evt_b", attemptId: "attempt_b", wokeAt: 42 },
    { eventId: "evt_a", attemptId: "attempt_a", wokeAt: 42 },
  ];
  await seedNotices(route.stub, siteId, tied, route.owner);
  const first = await route.stub.listWakePage(route.owner, bindingRef, 1);
  expect(first.wakes).toEqual([wake("evt_a", "attempt_a", 42)]);
  expect(first.nextCursor).toBe(encodeWakeListCursor(bindingRef, { eventId: "evt_a", wokeAt: 42 }));
  const second = await route.stub.listWakePage(route.owner, bindingRef, 1, first.nextCursor);
  expect(second).toEqual({ wakes: [wake("evt_b", "attempt_b", 42)], hasMore: false, nextCursor: null });

  const before = await wakeRows(route.stub);
  const malformed = await route.get(`bindingRef=${bindingRef}&limit=100&cursor=${encodeURIComponent("not-a-cursor")}`);
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: "invalid_wake_cursor" });
  const tampered = `${first.nextCursor}x`;
  const edited = await route.get(`bindingRef=${bindingRef}&limit=1&cursor=${encodeURIComponent(tampered)}`);
  expect(edited.status).toBe(400);
  expect(await edited.json()).toEqual({ error: "invalid_wake_cursor" });
  expect(await wakeRows(route.stub)).toEqual(before);
});

test("set-aside malformed wake rows are skipped across pages and never block newer paid notices", async () => {
  const siteId = crypto.randomUUID();
  const route = await wakeRoute(siteId);
  const valid = [
    { eventId: "evt_first", attemptId: "attempt_first", wokeAt: 10 },
    { eventId: "evt_second", attemptId: "attempt_second", wokeAt: 30 },
  ];
  await seedNotices(route.stub, siteId, valid, route.owner);
  await runInDurableObject(route.stub, instance => {
    const sql = (instance as any).ctx.storage.sql;
    const insertQuarantined = "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at,set_aside_at) VALUES (?,?,?,?,?,?,?,NULL,?)";
    sql.exec(insertQuarantined, "bad-before", "attempt_bad_before", siteId, bindingRef, accountId, "production", 5, 1_800_000_000_001);
    sql.exec(insertQuarantined, "bad-boundary", "attempt_bad_boundary", siteId, bindingRef, accountId, "production", 20, 1_800_000_000_002);
    sql.exec(insertQuarantined, "bad-trailing", "attempt_bad_trailing", siteId, bindingRef, accountId, "production", 40, 1_800_000_000_003);
  });

  const first = await route.stub.listWakePage(route.owner, bindingRef, 1);
  expect(first).toEqual({
    wakes: [wake("evt_first", "attempt_first", 10)],
    hasMore: true,
    nextCursor: encodeWakeListCursor(bindingRef, { eventId: "evt_first", wokeAt: 10 }),
  });
  const second = await route.stub.listWakePage(route.owner, bindingRef, 1, first.nextCursor);
  expect(second).toEqual({
    wakes: [wake("evt_second", "attempt_second", 30)],
    hasMore: false,
    nextCursor: null,
  });
  expect(await route.stub.listWakes(route.owner, bindingRef, 10)).toEqual([
    wake("evt_first", "attempt_first", 10),
    wake("evt_second", "attempt_second", 30),
  ]);
});
