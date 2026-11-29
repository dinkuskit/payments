import { stripeV2Account, stripeV2Link } from "../helpers/stripe-v2.js";
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => vi.restoreAllMocks());

test("entitlement metadata is pinned in the Durable Object, sent namespaced to Stripe, and survives eviction", async () => {
  const creates: string[] = [];
  let session: Record<string, unknown> | null = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/account") return Response.json({ object: "account", id: "acct_platform" });
    if (path === "/v2/core/accounts" && init?.method === "POST") return Response.json(stripeV2Account("acct_fixture", true));
    if (path === "/v2/core/account_links") return Response.json(stripeV2Link());
    if (path === "/v2/core/accounts/acct_fixture") return Response.json(stripeV2Account("acct_fixture", true));
    if (path === "/v1/checkout/sessions" && init?.method === "POST") {
      creates.push(String(init.body ?? ""));
      const params = new URLSearchParams(creates.at(-1)!);
      const metadata: Record<string, string | null> = {};
      for (const [key, value] of params) {
        const match = /^metadata\[(.+)\]$/.exec(key);
        if (match) metadata[match[1]] = value;
      }
      const expiresAt = Number(params.get("expires_at"));
      session = {
        object: "checkout.session", id: "cs_ent", url: "https://checkout.stripe.com/c/pay/cs_ent",
        status: "open", payment_status: "unpaid", amount_total: 1200, currency: "usd",
        created: expiresAt - 1860, expires_at: expiresAt, livemode: false, payment_intent: null,
        metadata, payment_method_types: ["card"],
      };
      return Response.json(session);
    }
    if (path === "/v1/checkout/sessions/cs_ent") return Response.json({ ...session, url: null });
    return new Response("missing", { status: 404 });
  });
  const principal = { accountId: "synthetic-owner", siteId: crypto.randomUUID(), siteOrigin: "https://store.example.invalid" };
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", principal.siteId]));
  const connected = await stub.startOnboarding(principal, "GB");
  const request = {
    attemptId: "attempt-ent",
    bindingRef: connected.bindingRef!,
    lines: [{ catalogItemId: "credits-100", quantity: 1, name: "100 credits", unitPrice: { currency: "USD" as const, minor: "1200" } }],
    total: { currency: "USD" as const, minor: "1200" },
    entitlementMetadata: { account_id: "cust_42", sku: "credits-100" },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ["card"] as const,
  };
  expect((await stub.ensureSession(principal, request)).outcome).toBe("open");
  const sent = new URLSearchParams(creates[0]);
  expect(sent.get("metadata[dinkus_attempt]")).toBe("attempt-ent");
  expect(sent.get("metadata[storefront_account_id]")).toBe("cust_42");
  expect(sent.get("metadata[storefront_sku]")).toBe("credits-100");
  await runInDurableObject(stub, instance => {
    const row = instance.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM checkout_attempts WHERE attempt_id=?", "attempt-ent").one();
    expect(JSON.parse(row.value).entitlementMetadata).toEqual({ account_id: "cust_42", sku: "credits-100" });
    // The fulfillment claim table exists even with no endpoint configured, and stays empty.
    expect(instance.ctx.storage.sql.exec("SELECT idempotency_key FROM fulfillment_deliveries").toArray()).toEqual([]);
  });
  const mutated = await runInDurableObject(stub, async instance => {
    try {
      await instance.ensureSession(principal, { ...request, entitlementMetadata: { account_id: "cust_99" } });
      return "allowed";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  expect(mutated).toBe("request_mutation");
  await evictDurableObject(stub);
  const reopened = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", principal.siteId]));
  expect((await reopened.lookup(principal, request)).outcome).toBe("open");
  expect(creates).toHaveLength(1);
});
