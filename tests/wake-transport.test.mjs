import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { createHostedHandler } from "../src/hosted/http.ts";
import { assertCommercePaymentWake, encodeWakeListCursor, WAKE_PAGE_HEADER } from "../src/checkout/wakes.ts";
import { createAccountAuthenticator } from "../src/hosted/auth.ts";

const principal = { accountId: "issuer:merchant-a", siteId: "store-a" };
const wake = {
  eventId: "evt_one",
  attemptId: "attempt-one",
  bindingRef: "binding-one",
  deliveryGeneration: 1,
  wokeAt: 1_800_000_000_000,
};

test("Commerce wake snapshots require exactly five fields and safe identity values", () => {
  assert.doesNotThrow(() => assertCommercePaymentWake(wake));
  for (const field of Object.keys(wake)) {
    const malformed = { ...wake };
    delete malformed[field];
    assert.throws(() => assertCommercePaymentWake(malformed), /invalid_wake/);
  }
  assert.throws(() => assertCommercePaymentWake({ ...wake, extra: true }), /invalid_wake/);
  assert.throws(() => assertCommercePaymentWake({ ...wake, deliveryGeneration: 0 }), /invalid_wake/);
  assert.throws(() => assertCommercePaymentWake({ ...wake, wokeAt: Infinity }), /invalid_wake/);
});

test("wake HTTP authenticates before list or ACK storage and keeps list non-destructive", async () => {
  const calls = [];
  let authenticateCalls = 0;
  let listCalls = 0;
  let ackCalls = 0;
  const handle = createHostedHandler({
    authenticate: async (request, scope) => {
      authenticateCalls++;
      if (request.headers.get("authorization") !== "Bearer valid" || scope !== "payments:checkout") throw new Error("unauthorized");
      return principal;
    },
    service: () => ({}),
    wakes: () => ({
      list: async (bindingRef, limit, cursor) => {
        calls.push(["list", bindingRef, limit, cursor ?? null]);
        listCalls++;
        return { wakes: [wake], hasMore: false, nextCursor: null };
      },
      acknowledge: async snapshot => {
        calls.push(["ack", snapshot]);
        ackCalls++;
        return true;
      },
    }),
  });

  const missing = await handle(new Request("https://service.invalid/v1/checkout/wakes?bindingRef=binding-one"));
  assert.equal(missing.status, 401);
  assert.equal(listCalls, 0);

  const headers = { authorization: "Bearer valid" };
  const first = await handle(new Request("https://service.invalid/v1/checkout/wakes?bindingRef=binding-one", { headers }));
  const second = await handle(new Request("https://service.invalid/v1/checkout/wakes?bindingRef=binding-one&limit=100", { headers }));
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await first.json(), [wake]);
  assert.deepEqual(await second.json(), [wake]);
  assert.deepEqual(calls.slice(0, 2), [["list", "binding-one", 25, null], ["list", "binding-one", 100, null]]);

  const malformed = await handle(new Request("https://service.invalid/v1/checkout/wakes/ack", {
    method: "POST", headers, body: JSON.stringify({ ...wake, extra: true }),
  }));
  assert.equal(malformed.status, 400);
  assert.equal(ackCalls, 0);
  const acknowledged = await handle(new Request("https://service.invalid/v1/checkout/wakes/ack", {
    method: "POST", headers, body: JSON.stringify(wake),
  }));
  assert.equal(acknowledged.status, 200);
  assert.deepEqual(await acknowledged.json(), { acknowledged: true });
  assert.equal(authenticateCalls, 5);
});

test("wake list rejects malformed or caller-selected query configuration", async () => {
  const handle = createHostedHandler({
    authenticate: async () => principal,
    service: () => ({}),
    wakes: () => ({ list: async () => ({ wakes: [], hasMore: false, nextCursor: null }), acknowledge: async () => false }),
  });
  const headers = { authorization: "Bearer valid" };
  for (const query of [
    "?limit=25",
    "?bindingRef=binding-one&limit=0",
    "?bindingRef=binding-one&limit=101",
    "?bindingRef=binding-one&limit=1.0",
    "?bindingRef=binding-one&siteId=store-a",
    "?bindingRef=binding-one&cursor=one&cursor=two",
    "?bindingRef=binding-one&limit=10&cursor=one&extra=1",
  ]) {
    const response = await handle(new Request(`https://service.invalid/v1/checkout/wakes${query}`, { headers }));
    assert.equal(response.status, 400, query);
  }
});

test("signed JWT scope and site checks reject both wake paths before storage", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const issuer = "https://accounts.example.invalid";
  const authenticate = createAccountAuthenticator(
    { issuer, audience: "dinkus-payments", jwksUrl: `${issuer}/jwks` },
    async () => publicKey,
  );
  const issue = (scope, siteId = "store-a") => new SignJWT({ site_id: siteId, scope })
    .setProtectedHeader({ alg: "ES256" })
    .setIssuer(issuer).setAudience("dinkus-payments").setSubject("merchant-a")
    .setIssuedAt().setExpirationTime("5m").sign(privateKey);
  let storageCalls = 0;
  const handle = createHostedHandler({
    authenticate,
    service: () => ({}),
    wakes: () => ({
      list: async () => { storageCalls++; return { wakes: [], hasMore: false, nextCursor: null }; },
      acknowledge: async () => { storageCalls++; return true; },
    }),
  });
  const valid = await issue("payments:checkout");
  const admin = await issue("payments:admin");
  for (const [path, init] of [
    ["/v1/checkout/wakes?bindingRef=binding-one", {}],
    ["/v1/checkout/wakes/ack", { method: "POST", body: JSON.stringify(wake) }],
  ]) {
    for (const [token, site] of [
      [null, "store-a"],
      [admin, "store-a"],
      [valid, "store-b"],
    ]) {
      const headers = { "x-dinkus-site": site };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await handle(new Request(`https://service.invalid${path}`, {
        ...init,
        headers,
      }));
      assert.equal(response.status, 401);
    }
  }
  assert.equal(storageCalls, 0);
});

test("wake list stays an array until the reconciler asks for the next page", async () => {
  const older = wake;
  const newer = { ...wake, eventId: "evt_two", attemptId: "attempt-two", wokeAt: wake.wokeAt + 1 };
  const cursor = encodeWakeListCursor(older.bindingRef, { eventId: older.eventId, wokeAt: older.wokeAt });
  const calls = [];
  const handle = createHostedHandler({
    authenticate: async () => principal,
    service: () => ({}),
    wakes: () => ({
      list: async (bindingRef, limit, requested) => {
        calls.push([bindingRef, limit, requested ?? null]);
        return requested
          ? { wakes: [newer], hasMore: false, nextCursor: null }
          : { wakes: [older], hasMore: true, nextCursor: cursor };
      },
      acknowledge: async () => false,
    }),
  });
  const headers = { authorization: "Bearer valid" };
  const legacy = await handle(new Request("https://service.invalid/v1/checkout/wakes?bindingRef=binding-one&limit=100", { headers }));
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.json(), [older]);
  const ignored = await handle(new Request("https://service.invalid/v1/checkout/wakes?bindingRef=binding-one&limit=100", {
    headers: { ...headers, "x-dinkus-payments-include": "business-country" },
  }));
  assert.deepEqual(await ignored.json(), [older]);
  const first = await handle(new Request("https://service.invalid/v1/checkout/wakes?bindingRef=binding-one&limit=100", {
    headers: { ...headers, [WAKE_PAGE_HEADER.name]: WAKE_PAGE_HEADER.value },
  }));
  assert.deepEqual(await first.json(), { wakes: [older], hasMore: true, nextCursor: cursor });
  const second = await handle(new Request(`https://service.invalid/v1/checkout/wakes?bindingRef=binding-one&limit=100&cursor=${cursor}`, { headers }));
  assert.deepEqual(await second.json(), { wakes: [newer], hasMore: false, nextCursor: null });
  assert.deepEqual(calls, [
    ["binding-one", 100, null],
    ["binding-one", 100, null],
    ["binding-one", 100, null],
    ["binding-one", 100, cursor],
  ]);
});

test("a malformed wake cursor is refused before storage", async () => {
  let listed = 0;
  const handle = createHostedHandler({
    authenticate: async () => principal,
    service: () => ({}),
    wakes: () => ({
      list: async () => { listed += 1; return { wakes: [], hasMore: false, nextCursor: null }; },
      acknowledge: async () => false,
    }),
  });
  const headers = { authorization: "Bearer valid" };
  const cursor = encodeWakeListCursor("binding-one", { eventId: wake.eventId, wokeAt: wake.wokeAt });
  for (const value of ["", "not-a-cursor", cursor.slice(0, -1) + (cursor.at(-1) === "A" ? "B" : "A"), `${cursor}x`]) {
    const response = await handle(new Request(`https://service.invalid/v1/checkout/wakes?bindingRef=binding-one&cursor=${encodeURIComponent(value)}`, { headers }));
    assert.equal(response.status, 400, value);
    assert.deepEqual(await response.json(), { error: "invalid_wake_cursor" });
  }
  const otherBinding = encodeWakeListCursor("binding-two", { eventId: wake.eventId, wokeAt: wake.wokeAt });
  const mismatched = await handle(new Request(`https://service.invalid/v1/checkout/wakes?bindingRef=binding-one&cursor=${otherBinding}`, { headers }));
  assert.equal(mismatched.status, 400);
  assert.deepEqual(await mismatched.json(), { error: "invalid_wake_cursor" });
  assert.equal(listed, 0);
});
