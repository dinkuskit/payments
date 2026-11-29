import { stripeV2Account, stripeV2Link } from "../helpers/stripe-v2.js";
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import Stripe from "stripe";
import { afterEach, expect, test, vi } from "vitest";
import { requestFingerprint } from "../../src/checkout/sessions.js";

afterEach(() => vi.restoreAllMocks());

const syntheticApiKey = ["sk", "test", "synthetic", "fixture"].join("_");
const syntheticWebhookSecret = ["whsec", "synthetic", "fixture"].join("_");

type Principal = { accountId: string; siteId: string; siteOrigin: string };

function stubFor(siteId: string) {
  return env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
}

function sessionJson(id: string, attemptId: string, bindingRef: string, siteId: string, expiresAt: number) {
  return {
    object: "checkout.session",
    id,
    url: `https://checkout.stripe.com/c/pay/${id}`,
    status: "open",
    payment_status: "unpaid",
    amount_total: 1200,
    currency: "usd",
    created: expiresAt - 1860,
    expires_at: expiresAt,
    livemode: false,
    payment_intent: null,
    metadata: { dinkus_attempt: attemptId, dinkus_binding: bindingRef, dinkus_site: siteId },
    payment_method_types: ["card"],
  };
}

function installStripe(accountIds: string[], sessionId: string) {
  const state = { stripeFetchCalls: 0, createAccounts: [] as (string | null)[], bodies: new Map<string, unknown>() };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path === "/v1/account") return Response.json({ object: "account", id: "acct_platform" });
    if (path === "/v2/core/accounts" && init?.method === "POST") {
      return Response.json(stripeV2Account(accountIds[0], true));
    }
    if (path === "/v2/core/account_links") return Response.json(stripeV2Link(accountIds[0]));
    for (const accountId of accountIds) {
      if (path === `/v2/core/accounts/${accountId}`) return Response.json(stripeV2Account(accountId, true));
    }
    if (path.startsWith("/v1/checkout/sessions") || path.startsWith("/v1/payment_intents")) {
      state.stripeFetchCalls++;
      if (path === "/v1/checkout/sessions" && init?.method === "POST") {
        state.createAccounts.push(new Headers(init.headers).get("stripe-account"));
        const form = new URLSearchParams(String(init.body ?? ""));
        const body = sessionJson(sessionId, String(form.get("metadata[dinkus_attempt]")), String(form.get("metadata[dinkus_binding]")), String(form.get("metadata[dinkus_site]")), Number(form.get("expires_at")));
        state.bodies.set(sessionId, body);
        return Response.json(body);
      }
      if (path === `/v1/checkout/sessions/${sessionId}`) {
        const body = state.bodies.get(sessionId);
        if (!body) throw new Error("synthetic session body missing");
        return Response.json(body);
      }
    }
    return new Response("missing", { status: 404 });
  });
  return state;
}

function payment(attemptId: string, bindingRef: string) {
  return {
    attemptId,
    bindingRef,
    lines: [{ catalogItemId: "sku-authority", quantity: 1, name: "Hat", unitPrice: { currency: "USD" as const, minor: "1200" } }],
    total: { currency: "USD" as const, minor: "1200" },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ["card"] as const,
  };
}

async function storedAttempt(siteId: string, attemptId: string): Promise<string> {
  return runInDurableObject(stubFor(siteId), instance => instance.ctx.storage.sql.exec<{ value: string }>(
    "SELECT value FROM checkout_attempts WHERE attempt_id=?", attemptId,
  ).one().value);
}

async function rewriteConnection(siteId: string, mutate: (value: string) => string | null) {
  await runInDurableObject(stubFor(siteId), instance => {
    const sql = instance.ctx.storage.sql;
    const row = sql.exec<{ value: string }>("SELECT value FROM connection_state WHERE id=1").toArray()[0];
    const next = row ? mutate(row.value) : null;
    if (next === null) sql.exec("DELETE FROM connection_state WHERE id=1");
    else sql.exec("UPDATE connection_state SET value=? WHERE id=1", next);
  });
}

async function signedWebhook(eventId: string, account: string, session: Record<string, unknown>) {
  const payload = JSON.stringify({
    id: eventId, object: "event", type: "checkout.session.completed", livemode: false, account,
    data: { object: session },
  });
  const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload, secret: syntheticWebhookSecret, cryptoProvider: Stripe.createSubtleCryptoProvider(),
  });
  return { payload, signature };
}

async function refusal(call: () => Promise<unknown>): Promise<string> {
  try { await call(); return "allowed"; }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

test("allowed claim pins the re-read recipient and wake-batch recovery completes in workerd", async () => {
  expect(env.STRIPE_API_KEY).toBe(syntheticApiKey);
  const stripe = installStripe(["acct_first", "acct_second"], "cs_authorityok");
  const owner: Principal = { accountId: "synthetic-owner", siteId: crypto.randomUUID(), siteOrigin: "https://store.example.invalid" };
  const stub = stubFor(owner.siteId);
  const connected = await stub.startOnboarding(owner, "GB");
  expect(connected.bindingRef).toBeTruthy();
  const bindingRef = connected.bindingRef!;
  expect((await stub.checkoutBinding(owner, bindingRef))?.stripeAccountId).toBe("acct_first");

  await rewriteConnection(owner.siteId, value => JSON.stringify({ ...JSON.parse(value), stripeAccountId: "acct_second" }));
  const request = payment("attempt-authority-ok", bindingRef);
  const created = await stub.ensureSession(owner, request);
  expect(created.outcome).toBe("open");
  expect(stripe.createAccounts).toEqual(["acct_second"]);
  const stored = JSON.parse(await storedAttempt(owner.siteId, request.attemptId)) as Record<string, unknown>;
  expect(stored.stripeAccountId).toBe("acct_second");
  expect(stored.siteId).toBe(owner.siteId);
  expect(stored.bindingRef).toBe(bindingRef);

  await evictDurableObject(stub);
  const reopened = stubFor(owner.siteId);
  expect(await reopened.lookup(owner, request)).toEqual(created);

  const body = stripe.bodies.get("cs_authorityok") as Record<string, unknown>;
  for (const eventId of ["evt_authdeferred", "evt_authready"]) {
    const { payload, signature } = await signedWebhook(eventId, "acct_second", body);
    await reopened.receiveWebhook(new TextEncoder().encode(payload).buffer as ArrayBuffer, signature, "acct_second");
  }
  const listed = await reopened.listWakes(owner, bindingRef, 25);
  expect(listed.map(wake => wake.eventId)).toEqual(["evt_authdeferred", "evt_authready"]);
  const batch = await reopened.consumeWakes(async context => context.eventId === "evt_authready", 1);
  expect(batch).toEqual({ inspected: 2, acknowledged: 1 });
  const remaining = await reopened.listWakes(owner, bindingRef, 25);
  expect(remaining.map(wake => wake.eventId)).toEqual(["evt_authdeferred"]);
  expect(await reopened.acknowledgeWake(owner, remaining[0])).toBe(true);
  expect(await reopened.listWakes(owner, bindingRef, 25)).toEqual([]);
});

test("foreign, revoked, and reassigned authority fails closed with zero Stripe checkout transport", async () => {
  const stripe = installStripe(["acct_guarded"], "cs_authorityguarded");
  const owner: Principal = { accountId: "synthetic-owner", siteId: crypto.randomUUID(), siteOrigin: "https://store.example.invalid" };
  const stub = stubFor(owner.siteId);
  const connected = await stub.startOnboarding(owner, "GB");
  const bindingRef = connected.bindingRef!;
  const request = payment("attempt-authority-guarded", bindingRef);
  expect((await stub.ensureSession(owner, request)).outcome).toBe("open");
  const preserved = await storedAttempt(owner.siteId, request.attemptId);
  const body = stripe.bodies.get("cs_authorityguarded") as Record<string, unknown>;
  const wakeCount = async () => runInDurableObject(stubFor(owner.siteId), instance => instance.ctx.storage.sql.exec<{ n: number }>(
    "SELECT COUNT(*) AS n FROM checkout_wake_events",
  ).one().n);

  const foreignAccount: Principal = { accountId: "synthetic-foreign", siteId: owner.siteId, siteOrigin: owner.siteOrigin };
  stripe.stripeFetchCalls = 0;
  expect(await refusal(() => stub.ensureSession(foreignAccount, request))).toMatch(/connection_owner_mismatch|binding_mismatch/);
  expect(await refusal(() => stub.lookup(foreignAccount, request))).toMatch(/connection_owner_mismatch|binding_mismatch/);
  expect(await refusal(() => stub.listWakes(foreignAccount, bindingRef, 25))).toMatch(/connection_owner_mismatch|binding_mismatch|binding_not_found/);
  expect(stripe.stripeFetchCalls).toBe(0);
  expect(await storedAttempt(owner.siteId, request.attemptId)).toBe(preserved);

  const foreignSite: Principal = { accountId: owner.accountId, siteId: crypto.randomUUID(), siteOrigin: "https://other.example.invalid" };
  stripe.stripeFetchCalls = 0;
  expect(await stubFor(foreignSite.siteId).lookup(foreignSite, request)).toEqual({ outcome: "unknown" });
  expect(await stubFor(foreignSite.siteId).ensureSession(foreignSite, request)).toEqual({ outcome: "unknown" });
  expect(stripe.stripeFetchCalls).toBe(0);

  await rewriteConnection(owner.siteId, value => JSON.stringify({ ...JSON.parse(value), stripeAccountId: "acct_reassigned" }));
  stripe.stripeFetchCalls = 0;
  expect(await refusal(() => stub.ensureSession(owner, request))).toBe("binding_mismatch");
  expect(await refusal(() => stub.lookup(owner, request))).toBe("binding_mismatch");
  const reassignedHook = await signedWebhook("evt_authreassigned", "acct_guarded", body);
  expect(await refusal(() => stub.receiveWebhook(new TextEncoder().encode(reassignedHook.payload).buffer as ArrayBuffer, reassignedHook.signature, "acct_guarded"))).toBe("binding_mismatch");
  expect(stripe.stripeFetchCalls).toBe(0);
  expect(await wakeCount()).toBe(0);
  expect(await storedAttempt(owner.siteId, request.attemptId)).toBe(preserved);

  await rewriteConnection(owner.siteId, () => null);
  stripe.stripeFetchCalls = 0;
  expect(await refusal(() => stub.ensureSession(owner, request))).toBe("binding_mismatch");
  expect(await refusal(() => stub.lookup(owner, request))).toBe("binding_mismatch");
  const revokedHook = await signedWebhook("evt_authrevoked", "acct_guarded", body);
  expect(await refusal(() => stub.receiveWebhook(new TextEncoder().encode(revokedHook.payload).buffer as ArrayBuffer, revokedHook.signature, "acct_guarded"))).toBe("binding_mismatch");
  expect(stripe.stripeFetchCalls).toBe(0);
  expect(await wakeCount()).toBe(0);
  expect(await storedAttempt(owner.siteId, request.attemptId)).toBe(preserved);
});

test("pre-upgrade seeded attempts and wake rows migrate and recover without data loss", async () => {
  const stripe = installStripe(["acct_legacy"], "cs_legacyrecovered");
  const owner: Principal = { accountId: "synthetic-owner", siteId: crypto.randomUUID(), siteOrigin: "https://store.example.invalid" };
  const stub = stubFor(owner.siteId);
  const bindingRef = "stripe_binding-legacy";
  const request = payment("attempt-legacy-pending", bindingRef);
  const claimedAtMs = Date.now();
  const expiresAt = Math.floor(claimedAtMs / 1000) + 1860;
  const pending = {
    attemptId: request.attemptId,
    bindingRef,
    stripeAccountId: "acct_legacy",
    mode: "test",
    siteId: owner.siteId,
    requestFingerprint: requestFingerprint(request),
    lines: request.lines,
    amountMinor: "1200",
    currency: "USD",
    claimedAtMs,
    requestedExpiresAtSeconds: expiresAt,
    providerCreatedAtSeconds: null,
    providerExpiresAtSeconds: null,
    idempotencyKey: "dinkus-checkout:attempt-legacy-pending",
    successUrl: "https://store.example.invalid/checkout/success?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://store.example.invalid/checkout",
    stripeSessionId: null,
    redirectUrl: null,
    policyKind: "current-bounded-1800-1860",
    checkoutText: "test-card-v1",
  };
  await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec("INSERT INTO connection_state (id,value) VALUES (1,?)", JSON.stringify({
      bindingRef, owner: { accountId: owner.accountId, siteId: owner.siteId }, mode: "test", startedAt: 1, stripeAccountId: "acct_legacy",
    }));
    sql.exec("INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)", pending.attemptId, JSON.stringify(pending));
    sql.exec(
      "INSERT INTO checkout_wake_events (event_id,attempt_id,site_id,binding_ref,stripe_account_id,mode,received_at,acknowledged_at) VALUES (?,?,?,?,?,?,?,NULL)",
      "evt_legacywake", pending.attemptId, owner.siteId, bindingRef, "acct_legacy", "test", claimedAtMs,
    );
    sql.exec("INSERT INTO checkout_wakes (attempt_id,woke_at) VALUES (?,?)", pending.attemptId, claimedAtMs);
  });
  await evictDurableObject(stub);
  const reopened = stubFor(owner.siteId);
  const recovered = await reopened.ensureSession(owner, request);
  expect(recovered.outcome).toBe("open");
  expect(stripe.createAccounts).toEqual(["acct_legacy"]);
  const after = JSON.parse(await storedAttempt(owner.siteId, pending.attemptId)) as Record<string, unknown>;
  expect(after.requestFingerprint).toBe(pending.requestFingerprint);
  expect(after.idempotencyKey).toBe(pending.idempotencyKey);
  expect(after.requestedExpiresAtSeconds).toBe(pending.requestedExpiresAtSeconds);
  expect(after.claimedAtMs).toBe(pending.claimedAtMs);
  expect(after.stripeSessionId).toBe("cs_legacyrecovered");
  expect(await reopened.lookup(owner, request)).toEqual(recovered);
  const batch = await reopened.consumeWakes(async context => {
    expect(context.attemptId).toBe(pending.attemptId);
    expect(context.stripeAccountId).toBe("acct_legacy");
    return true;
  });
  expect(batch).toEqual({ inspected: 1, acknowledged: 1 });
});
