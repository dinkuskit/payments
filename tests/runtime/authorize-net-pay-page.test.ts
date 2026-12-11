import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import worker from "../../src/cloudflare/worker";

const attemptId = "attempt-one";
const secret = "0123456789abcdef0123456789abcdef";
const sessionId = `${secret}.${attemptId}`;

function configuredEnv(provider = "authorize_net") {
  return {
    ...env,
    ACCOUNT_ISSUER: "https://accounts.example.invalid",
    ACCOUNT_AUDIENCE: "payments-runtime",
    ACCOUNT_JWKS_URL: "https://accounts.example.invalid/jwks",
    PAYMENT_PROVIDER: provider,
  };
}

async function seed(siteId: string, record: Record<string, unknown>) {
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await runInDurableObject(stub, instance => {
    (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
      "INSERT INTO authorize_net_attempts (attempt_id,value) VALUES (?,?)", attemptId, JSON.stringify(record),
    );
  });
}

test("the Worker serves a stored checkout's pay page by its session and nothing else", async () => {
  const siteId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  await seed(siteId, {
    token: "stored-token", transactionId: null, createdAt: now, expiresAt: now + 1860, bindingRef: "binding_runtime", siteId,
    amountMinor: "1200", currency: "USD", sessionId, redirectUrl: `https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${sessionId}`,
    tokenAt: now, returnUrl: "https://store.example/checkout/success", cancelUrl: "https://store.example/checkout",
  });
  const page = await worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${sessionId}`), configuredEnv());
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  const html = await page.text();
  expect(html).toContain("<h1>Secure payment</h1>");
  expect(html).toContain("If the page does not redirect, continue to Authorize.net to enter your payment details.");
  expect(html).toContain('<form method="post" action="https://test.authorize.net/payment/payment">');
  expect(html).toContain('name="token" value="stored-token"');
  expect(html).toContain('<button type="submit">Continue to payment</button>');
  const style = html.match(/<style>([\s\S]+?)<\/style>/)?.[1];
  expect(style).toBeTruthy();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(style));
  const styleHash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  expect(page.headers.get("content-security-policy")).toContain(`style-src 'sha256-${styleHash}';`);

  const wrongSecret = await worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${"f".repeat(32)}.${attemptId}`), configuredEnv());
  expect(wrongSecret.status).toBe(404);
  const otherSite = await worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${crypto.randomUUID()}/${sessionId}`), configuredEnv());
  expect(otherSite.status).toBe(404);
  const stripeService = await worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${sessionId}`), configuredEnv("stripe"));
  expect(stripeService.status).toBe(404);
});

test("through the Worker, only the checkout's own live session reaches Authorize.net", async () => {
  const siteId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  // The stored token is 16 minutes old, past its 15-minute life, so an allowed visit mints a new one.
  await seed(siteId, {
    token: "stored-token", transactionId: null, createdAt: now - 960, expiresAt: now + 900, bindingRef: "binding_runtime", siteId,
    amountMinor: "1200", currency: "USD", sessionId, redirectUrl: `https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${sessionId}`,
    tokenAt: now - 960, returnUrl: "https://store.example/checkout/success", cancelUrl: "https://store.example/checkout",
  });
  const providerCalls: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://apitest.authorize.net/xml/v1/request.api") return originalFetch(input, init);
    providerCalls.push(JSON.parse(String(init?.body)));
    return Response.json({ messages: { resultCode: "Ok" }, token: "minted-token" });
  }) as typeof fetch;
  try {
    const visit = (path: string) => worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${path}`), configuredEnv());
    expect((await visit(`${siteId}/${"f".repeat(32)}.${attemptId}`)).status).toBe(404);
    expect((await visit(`${crypto.randomUUID()}/${sessionId}`)).status).toBe(404);
    expect(providerCalls).toHaveLength(0);

    const page = await visit(`${siteId}/${sessionId}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="token" value="minted-token"');
    expect(providerCalls).toHaveLength(1);
    expect(Object.keys(providerCalls[0] as object)).toEqual(["getHostedPaymentPageRequest"]);

    const expiredSite = crypto.randomUUID();
    await seed(expiredSite, {
      token: "stored-token", transactionId: null, createdAt: now - 1900, expiresAt: now - 40, bindingRef: "binding_runtime", siteId: expiredSite,
      amountMinor: "1200", currency: "USD", sessionId, redirectUrl: `https://payments.example.invalid/v1/pay/authorize-net/${expiredSite}/${sessionId}`,
      tokenAt: now - 1900, returnUrl: "https://store.example/checkout/success", cancelUrl: "https://store.example/checkout",
    });
    const expired = await visit(`${expiredSite}/${sessionId}`);
    expect(expired.status).toBe(303);
    expect(expired.headers.get("location")).toBe("https://store.example/checkout");
    expect(providerCalls).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the Worker pay page accepts 36-char UUID attempt sessions and refreshes tokens using the stored invoiceReference", async () => {
  const siteId = crypto.randomUUID();
  const uuidAttemptId = crypto.randomUUID();
  const uuidSessionId = `${secret}.${uuidAttemptId}`;
  const now = Math.floor(Date.now() / 1000);
  const tagDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(siteId));
  const storeTag = [...new Uint8Array(tagDigest)].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 8);
  const storedShortRef = "Ab12Cd34Ef5";
  const storedInvoiceRef = `${storeTag}.${storedShortRef}`;
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await runInDurableObject(stub, instance => {
    const sql = (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql;
    sql.exec("INSERT INTO authorize_net_invoice_refs (short_ref,attempt_id) VALUES (?,?)", storedShortRef, uuidAttemptId);
    sql.exec("INSERT INTO authorize_net_attempts (attempt_id,value) VALUES (?,?)", uuidAttemptId, JSON.stringify({
      token: "old-uuid-token", transactionId: null, createdAt: now - 960, expiresAt: now + 900, bindingRef: "binding_runtime", siteId,
      shortRef: storedShortRef, amountMinor: "1200", currency: "USD", sessionId: uuidSessionId,
      redirectUrl: `https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${uuidSessionId}`,
      tokenAt: now - 960, returnUrl: "https://store.example/checkout/success", cancelUrl: "https://store.example/checkout",
    }));
  });

  const providerCalls: { getHostedPaymentPageRequest?: { refId: string; transactionRequest: { order: { invoiceNumber: string } } } }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://apitest.authorize.net/xml/v1/request.api") return originalFetch(input, init);
    providerCalls.push(JSON.parse(String(init?.body)));
    return Response.json({ messages: { resultCode: "Ok" }, token: "refreshed-uuid-token" });
  }) as typeof fetch;

  try {
    const page = await worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${uuidSessionId}`), configuredEnv());
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="token" value="refreshed-uuid-token"');
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0].getHostedPaymentPageRequest?.refId).toBe(storedInvoiceRef);
    expect(providerCalls[0].getHostedPaymentPageRequest?.transactionRequest.order.invoiceNumber).toBe(storedInvoiceRef);

    // Oversized (>200 chars) and traversal session segments fail closed with 404 before provider contact.
    const oversized = await worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${secret}.${"a".repeat(201)}`), configuredEnv());
    expect(oversized.status).toBe(404);
    const dotSegment = await worker.fetch(new Request(`https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${secret}..`), configuredEnv());
    expect(dotSegment.status).toBe(404);
    expect(providerCalls).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
