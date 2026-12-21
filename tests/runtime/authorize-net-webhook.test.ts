import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import {
  authorizeNetStoreTag,
  buildAuthorizeNetInvoiceReference,
} from "../../src/authorize-net/checkout";
import worker from "../../src/cloudflare/worker";

const bindingRef = "binding_runtime";
const attemptId = "attempt-one";
const signatureKey = "synthetic-signature-key";

function configuredEnv() {
  return {
    ...env,
    ACCOUNT_ISSUER: "https://accounts.example.invalid",
    ACCOUNT_AUDIENCE: "payments-runtime",
    ACCOUNT_JWKS_URL: "https://accounts.example.invalid/jwks",
    PAYMENT_PROVIDER: "authorize_net",
  };
}

async function signWebhookBody(body: Record<string, unknown>) {
  const payload = new TextEncoder().encode(JSON.stringify(body));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signatureKey),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const digest = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, payload))]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
  return { payload, signature: `sha512=${digest}` };
}

async function signedWebhook(notificationId: string, invoiceNumber: string, transactionId = "123") {
  const signed = await signWebhookBody({
    notificationId,
    eventType: "net.authorize.payment.authcapture.created",
    eventDate: "2026-11-23T15:04:02.0080095Z",
    webhookId: "63d6fea2-aa13-4b1d-a204-f5fbc15942b7",
    // Authorize.net's documented payment notice: payload.id is the transaction and payload.merchantReferenceId
    // is the request's refId, which Payments sets to the checkout's store-bound reference.
    payload: { responseCode: 1, merchantReferenceId: invoiceNumber, authCode: "LZ6I19", avsResponse: "Y", authAmount: 12.00, entityName: "transaction", id: transactionId },
  });
  return { ...signed, notificationId };
}

async function postRawWebhook(
  siteId: string,
  body: Record<string, unknown>,
  options: { headerId?: string; signature?: string } = {},
) {
  const signed = await signWebhookBody(body);
  const headerId = options.headerId ?? String(body.notificationId ?? "");
  return worker.fetch(new Request(`https://payments.example.invalid/v1/webhooks/authorize-net/${siteId}`, {
    method: "POST",
    headers: {
      "x-anet-signature": options.signature ?? signed.signature,
      "x-anet-notification-id": headerId,
    },
    body: signed.payload,
  }), configuredEnv());
}

async function postWebhook(
  siteId: string,
  notificationId: string,
  invoiceNumber: string,
  headerId = notificationId,
  transactionId = "123",
) {
  const signed = await signedWebhook(notificationId, invoiceNumber, transactionId);
  return worker.fetch(new Request(`https://payments.example.invalid/v1/webhooks/authorize-net/${siteId}`, {
    method: "POST",
    headers: {
      "x-anet-signature": signed.signature,
      "x-anet-notification-id": headerId,
    },
    body: signed.payload,
  }), configuredEnv());
}

async function wakeEventIds(stub: DurableObjectStub) {
  return runInDurableObject(stub, instance => (instance as {
    ctx: { storage: { sql: { exec: (query: string) => { toArray: () => { event_id: string }[] } } } };
  }).ctx.storage.sql.exec(
    "SELECT event_id FROM checkout_wake_events ORDER BY event_id",
  ).toArray().map(row => row.event_id));
}

async function attemptRecord(stub: DurableObjectStub, id = attemptId) {
  return runInDurableObject(stub, instance => {
    const row = (instance as {
      ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => { toArray: () => { value: string }[] } } } };
    }).ctx.storage.sql.exec("SELECT value FROM authorize_net_attempts WHERE attempt_id=?", id).toArray()[0];
    return row ? JSON.parse(row.value) as { transactionId?: string | null; siteId?: string } : null;
  });
}

async function webhookEventCount(stub: DurableObjectStub) {
  return runInDurableObject(stub, instance => (instance as {
    ctx: { storage: { sql: { exec: (query: string) => { toArray: () => unknown[] } } } };
  }).ctx.storage.sql.exec("SELECT event_id FROM authorize_net_webhook_events").toArray().length);
}

async function legacyWakeCount(stub: DurableObjectStub) {
  return runInDurableObject(stub, instance => (instance as {
    ctx: { storage: { sql: { exec: (query: string) => { toArray: () => unknown[] } } } };
  }).ctx.storage.sql.exec("SELECT attempt_id FROM checkout_wakes").toArray().length);
}

async function seedAttempt(stub: DurableObjectStub, siteId: string, id = attemptId) {
  await runInDurableObject(stub, instance => {
    (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
      "INSERT INTO authorize_net_attempts (attempt_id,value) VALUES (?,?)",
      id,
      JSON.stringify({ attemptId: id, bindingRef, siteId, transactionId: null }),
    );
  });
}

test("signed Authorize.net webhooks queue distinct consumable wakes and reject replay or mismatched identity before I/O", async () => {
  const siteId = crypto.randomUUID();
  const invoiceNumber = await buildAuthorizeNetInvoiceReference(siteId, attemptId);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await seedAttempt(stub, siteId);

  const punctuated = await postWebhook(siteId, "ab", invoiceNumber);
  const colliding = await postWebhook(siteId, "a-b", invoiceNumber);
  const longId = "a".repeat(200);
  const long = await postWebhook(siteId, longId, invoiceNumber);
  expect(punctuated.status).toBe(200);
  expect(colliding.status).toBe(200);
  expect(long.status).toBe(200);

  const ids = await wakeEventIds(stub);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(3);
  expect(ids.every(id => /^evt_anet[0-9a-f]{64}$/.test(id))).toBe(true);
  expect(ids.every(id => id.length <= 200)).toBe(true);

  const consumed = await stub.consumeWakes(async context => {
    expect(context.attemptId).toBe(attemptId);
    expect(context.siteId).toBe(siteId);
    expect(context.bindingRef).toBe(bindingRef);
    expect(context.authorizeNetMerchantId).toBe("synthetic-merchant");
    expect(Object.prototype.hasOwnProperty.call(context, "stripeAccountId")).toBe(false);
    return true;
  });
  expect(consumed).toEqual({ inspected: 3, acknowledged: 3 });

  const replayed = await postWebhook(siteId, "ab", invoiceNumber);
  expect(replayed.status).toBe(400);
  expect(await replayed.json()).toEqual({ error: "replayed_event" });
  const mismatched = await postWebhook(siteId, "ab", invoiceNumber, "a-b");
  expect(mismatched.status).toBe(400);
  expect(await mismatched.json()).toEqual({ error: "notification_id_mismatch" });
  expect(await wakeEventIds(stub)).toEqual(ids);
});

test("validly signed wrong-store notification is rejected before transactionId, wake, or lookup", async () => {
  const siteA = crypto.randomUUID();
  const siteB = crypto.randomUUID();
  const invoiceForA = await buildAuthorizeNetInvoiceReference(siteA, attemptId);
  const stubA = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteA]));
  const stubB = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteB]));
  // Colliding attempt IDs: both stores own the same Commerce attempt id.
  await seedAttempt(stubA, siteA);
  await seedAttempt(stubB, siteB);

  let lookupCalls = 0;
  await runInDurableObject(stubB, instance => {
    const original = (instance as { lookup: (principal: unknown, request: unknown) => Promise<unknown> }).lookup.bind(instance);
    (instance as { lookup: (principal: unknown, request: unknown) => Promise<unknown> }).lookup = async (principal, request) => {
      lookupCalls += 1;
      return original(principal, request);
    };
  });

  // Valid HMAC-SHA512 for store A's invoice reference, posted to store B's URL.
  const forbidden = await postWebhook(siteB, "cross-store-1", invoiceForA, "cross-store-1", "999");
  expect(forbidden.status).toBe(400);
  expect(await forbidden.json()).toEqual({ error: "site_mismatch" });

  expect(await wakeEventIds(stubB)).toEqual([]);
  expect(await wakeEventIds(stubA)).toEqual([]);
  expect((await attemptRecord(stubB))?.transactionId ?? null).toBeNull();
  expect((await attemptRecord(stubA))?.transactionId ?? null).toBeNull();
  expect(await webhookEventCount(stubB)).toBe(0);
  expect(lookupCalls).toBe(0);

  // Right-store happy path still works with the same colliding attempt id.
  const allowed = await postWebhook(siteA, "cross-store-1", invoiceForA, "cross-store-1", "999");
  expect(allowed.status).toBe(200);
  expect(await wakeEventIds(stubA)).toHaveLength(1);
  expect((await attemptRecord(stubA))?.transactionId).toBe("999");
  expect(await wakeEventIds(stubB)).toEqual([]);
  expect((await attemptRecord(stubB))?.transactionId ?? null).toBeNull();
  expect(lookupCalls).toBe(0);
});

test("non-DinkusKit and legacy bare invoice references are ignored with 200 and no durable writes", async () => {
  const siteId = crypto.randomUUID();
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await seedAttempt(stub, siteId);
  const tag = await authorizeNetStoreTag(siteId);

  for (const [label, invoiceNumber] of [
    ["legacy-bare-attempt", attemptId],
    ["missing-separator", `${tag}${attemptId}`],
    ["wrong-tag-length", `abcd.${attemptId}`],
    ["empty-attempt", `${tag}.`],
  ] as const) {
    const response = await postWebhook(siteId, `non-dinkus-${label}`, invoiceNumber);
    expect(response.status, label).toBe(200);
    expect(await response.json(), label).toEqual({ received: true, ignored: true });
  }

  expect(await wakeEventIds(stub)).toEqual([]);
  expect(await legacyWakeCount(stub)).toBe(0);
  expect((await attemptRecord(stub))?.transactionId ?? null).toBeNull();
  expect(await webhookEventCount(stub)).toBe(0);
});

test("shared Authorize.net merchant account external and non-transaction webhooks return 200 ignored with zero writes or provider calls, while invalid signatures still fail closed", async () => {
  const siteId = crypto.randomUUID();
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await seedAttempt(stub, siteId);
  const dinkusInvoice = await buildAuthorizeNetInvoiceReference(siteId, attemptId);

  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://apitest.authorize.net/xml/v1/request.api") {
      providerCalls += 1;
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    const externalNumericBody = {
      notificationId: "shared-numeric-1",
      eventType: "net.authorize.payment.authcapture.created",
      eventDate: "2026-11-23T15:04:02.0080095Z",
      webhookId: "63d6fea2-aa13-4b1d-a204-f5fbc15942b7",
      payload: {
        responseCode: 1,
        merchantReferenceId: "92540",
        authCode: "LZ6I19",
        avsResponse: "Y",
        authAmount: 42.50,
        entityName: "transaction",
        id: "60020990001",
      },
    };
    const externalPrefixedBody = {
      notificationId: "shared-prefixed-1",
      eventType: "net.authorize.payment.authcapture.created",
      eventDate: "2026-11-23T15:04:03.0080095Z",
      webhookId: "63d6fea2-aa13-4b1d-a204-f5fbc15942b7",
      payload: {
        responseCode: 1,
        merchantReferenceId: "EXT-92540",
        authAmount: 42.50,
        entityName: "transaction",
        id: "60020990002",
      },
    };
    const missingRefBody = {
      notificationId: "shared-missing-ref-1",
      eventType: "net.authorize.payment.authcapture.created",
      eventDate: "2026-11-23T15:04:04.0080095Z",
      webhookId: "63d6fea2-aa13-4b1d-a204-f5fbc15942b7",
      payload: {
        responseCode: 1,
        authAmount: 19.99,
        entityName: "transaction",
        id: "60020990003",
      },
    };
    const nonTransactionBody = {
      notificationId: "shared-profile-1",
      eventType: "net.authorize.customer.paymentProfile.created",
      eventDate: "2026-11-23T15:04:05.0080095Z",
      webhookId: "63d6fea2-aa13-4b1d-a204-f5fbc15942b7",
      payload: {
        customerProfileId: 123456,
        entityName: "customerPaymentProfile",
        id: "987654",
      },
    };

    for (const [label, body] of [
      ["numeric-merchant-ref", externalNumericBody],
      ["prefixed-merchant-ref", externalPrefixedBody],
      ["missing-merchant-ref", missingRefBody],
      ["non-transaction-entity", nonTransactionBody],
    ] as const) {
      const response = await postRawWebhook(siteId, body);
      expect(response.status, label).toBe(200);
      expect(await response.json(), label).toEqual({ received: true, ignored: true });
    }

    // Replaying the exact same ignored notificationId stays idempotent and never triggers a 400 or durable writes.
    const replayedIgnored = await postRawWebhook(siteId, externalNumericBody);
    expect(replayedIgnored.status).toBe(200);
    expect(await replayedIgnored.json()).toEqual({ received: true, ignored: true });

    // Invalid signature on an external order webhook still fails closed with 400 invalid_signature.
    const forgedExternal = await postRawWebhook(siteId, externalNumericBody, {
      signature: `sha512=${"0".repeat(128)}`,
    });
    expect(forgedExternal.status).toBe(400);
    expect(await forgedExternal.json()).toEqual({ error: "invalid_signature" });

    // Mismatched notification header on an external order webhook still fails closed with 400.
    const mismatchedExternal = await postRawWebhook(siteId, externalNumericBody, {
      headerId: "other-notification-id",
    });
    expect(mismatchedExternal.status).toBe(400);
    expect(await mismatchedExternal.json()).toEqual({ error: "notification_id_mismatch" });

    // Zero durable writes and zero provider lookups across all ignored and rejected deliveries.
    expect(await wakeEventIds(stub)).toEqual([]);
    expect(await legacyWakeCount(stub)).toBe(0);
    expect((await attemptRecord(stub))?.transactionId ?? null).toBeNull();
    expect(await webhookEventCount(stub)).toBe(0);
    expect(providerCalls).toBe(0);

    // Valid DinkusKit webhook on the same store still wakes, records the transaction, and fences replay.
    const valid = await postWebhook(siteId, "dinkus-valid-1", dinkusInvoice, "dinkus-valid-1", "60020990099");
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ received: true });
    expect(await wakeEventIds(stub)).toHaveLength(1);
    expect(await legacyWakeCount(stub)).toBe(1);
    expect((await attemptRecord(stub))?.transactionId).toBe("60020990099");
    expect(await webhookEventCount(stub)).toBe(1);

    const replayedValid = await postWebhook(siteId, "dinkus-valid-1", dinkusInvoice, "dinkus-valid-1", "60020990099");
    expect(replayedValid.status).toBe(400);
    expect(await replayedValid.json()).toEqual({ error: "replayed_event" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("public notification endpoint rejects forged and malformed bytes before durable effects", async () => {
  const siteId = crypto.randomUUID();
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await seedAttempt(stub, siteId);
  const invoice = await buildAuthorizeNetInvoiceReference(siteId, attemptId);
  const signed = await signedWebhook("forged-notification", invoice);
  for (const [payload, signature] of [
    [signed.payload, `sha512=${"0".repeat(128)}`],
    [new TextEncoder().encode("{bad-json"), signed.signature],
  ] as const) {
    const response = await worker.fetch(new Request(`https://payments.example.invalid/v1/webhooks/authorize-net/${siteId}`, {
      method: "POST",
      headers: { "x-anet-signature": signature, "x-anet-notification-id": signed.notificationId },
      body: payload,
    }), configuredEnv());
    expect(response.status).toBe(400);
    expect(await wakeEventIds(stub)).toEqual([]);
    expect(await webhookEventCount(stub)).toBe(0);
    expect((await attemptRecord(stub))?.transactionId ?? null).toBeNull();
  }
});

test("a checkout stored before transaction history keeps its transaction when a new notice arrives", async () => {
  const siteId = crypto.randomUUID();
  const invoiceNumber = await buildAuthorizeNetInvoiceReference(siteId, attemptId);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  // The shape every release before transaction history wrote: one transactionId, no transactionIds.
  await runInDurableObject(stub, instance => {
    (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
      "INSERT INTO authorize_net_attempts (attempt_id,value) VALUES (?,?)",
      attemptId,
      JSON.stringify({ attemptId, bindingRef, siteId, transactionId: "777" }),
    );
  });
  const response = await postWebhook(siteId, "upgrade-1", invoiceNumber, "upgrade-1", "888");
  expect(response.status).toBe(200);
  // Read back from the Durable Object's SQL storage, as a later request would.
  const stored = await attemptRecord(stub) as { transactionId?: string | null; transactionIds?: string[]; siteId?: string; bindingRef?: string };
  expect(stored.transactionIds).toEqual(["777", "888"]);
  expect(stored.transactionId).toBe("888");
  expect(stored.siteId).toBe(siteId);
  expect(stored.bindingRef).toBe(bindingRef);
});

test("a second payment notified after the checkout was paid reaches the Payments page as paid twice", async () => {
  const siteId = crypto.randomUUID();
  const invoiceNumber = await buildAuthorizeNetInvoiceReference(siteId, attemptId);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  await runInDurableObject(stub, instance => {
    (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
      "INSERT INTO authorize_net_attempts (attempt_id,value) VALUES (?,?)",
      attemptId,
      JSON.stringify({ attemptId, bindingRef, siteId, transactionId: "60020981676", transactionIds: ["60020981676"], paidId: "60020981676",
        amountMinor: "1200", currency: "USD", createdAt: 1, expiresAt: 2, token: "t" }),
    );
  });
  const reads: string[] = [];
  let down = true;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://apitest.authorize.net/xml/v1/request.api") return originalFetch(input, init);
    const transId = JSON.parse(String(init?.body)).getTransactionDetailsRequest.transId as string;
    reads.push(transId);
    if (down) return new Response("unavailable", { status: 503 });
    return Response.json({ messages: { resultCode: "Ok" }, transaction: { transId, responseCode: 1, transactionStatus: "capturedPendingSettlement",
      authAmount: "12.00", order: { invoiceNumber } } });
  }) as typeof fetch;
  const owner = { accountId: "synthetic-owner", siteId };
  // The store's own Authorize.net connection; only its owner sees the line.
  await runInDurableObject(stub, instance => {
    (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
      "INSERT INTO connection_state (id,value) VALUES (1,?)", JSON.stringify({ bindingRef, owner, mode: "test", providerId: "authorize_net",
        startedAt: Date.now(), stripeAccountId: null, authorizeNetMerchantId: "synthetic-merchant" }),
    );
  });
  const alerts = () => runInDurableObject(stub, async instance => {
    const object = instance as unknown as { env: Record<string, unknown>; paidTwice(principal: unknown): Promise<{ transactionIds: string[]; total: unknown }[] | undefined> };
    const saved = object.env.PAYMENT_PROVIDER;
    object.env.PAYMENT_PROVIDER = "authorize_net";
    try { return await object.paidTwice(owner); }
    finally { object.env.PAYMENT_PROVIDER = saved; }
  });
  try {
    // Authorize.net can't show the new try yet: the notice fails, and Authorize.net delivers it again.
    expect((await postWebhook(siteId, "second-1", invoiceNumber, "second-1", "60020981677")).status).toBe(500);
    expect(await alerts()).toEqual([]);
    down = false;
    expect((await postWebhook(siteId, "second-1", invoiceNumber, "second-1", "60020981677")).status).toBe(200);
    const [notice, ...others] = await alerts() ?? [];
    expect(others).toEqual([]);
    expect(notice.transactionIds).toEqual(["60020981676", "60020981677"]);
    expect(notice.total).toEqual({ currency: "USD", minor: "1200" });
    expect(reads).toEqual(["60020981677", "60020981677"]);
    // The order stays with the first payment.
    expect((await attemptRecord(stub) as { paidId?: string }).paidId).toBe("60020981676");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("36-char Commerce UUID attemptId completes end-to-end through Durable Object session, pay page, signed webhook, and paid lookup", async () => {
  const siteId = crypto.randomUUID();
  const uuidAttemptId = crypto.randomUUID();
  const owner = { accountId: "synthetic-owner", siteId, siteOrigin: "https://store.example" };
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const request = {
    attemptId: uuidAttemptId,
    bindingRef,
    lines: [{ catalogItemId: "sku-uuid", quantity: 1, name: "Item", unitPrice: { currency: "USD" as const, minor: "1200" } }],
    total: { currency: "USD" as const, minor: "1200" },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ["card"] as const,
  };
  await runInDurableObject(stub, instance => {
    (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
      "INSERT INTO connection_state (id,value) VALUES (1,?)",
      JSON.stringify({
        bindingRef,
        owner: { accountId: owner.accountId, siteId },
        mode: "test",
        providerId: "authorize_net",
        startedAt: Date.now(),
        stripeAccountId: null,
        authorizeNetMerchantId: "synthetic-merchant",
      }),
    );
  });

  const sentRefs: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://apitest.authorize.net/xml/v1/request.api") return originalFetch(input, init);
    const body = JSON.parse(String(init?.body)) as {
      getHostedPaymentPageRequest?: { refId: string; transactionRequest: { order: { invoiceNumber: string } } };
      getTransactionDetailsRequest?: { transId: string };
    };
    if (body.getHostedPaymentPageRequest) {
      sentRefs.push(body.getHostedPaymentPageRequest.refId);
      expect(body.getHostedPaymentPageRequest.refId).toBe(body.getHostedPaymentPageRequest.transactionRequest.order.invoiceNumber);
      return Response.json({ messages: { resultCode: "Ok" }, token: `uuid-hosted-${sentRefs.length}` });
    }
    const transId = body.getTransactionDetailsRequest?.transId ?? "";
    return Response.json({
      messages: { resultCode: "Ok" },
      transaction: {
        transId,
        responseCode: 1,
        transactionStatus: "settledSuccessfully",
        authAmount: "12.00",
        settleAmount: "12.00",
        order: { invoiceNumber: sentRefs[0] },
      },
    });
  }) as typeof fetch;

  try {
    const opened = await runInDurableObject(stub, async instance => {
      const object = instance as unknown as {
        env: Record<string, unknown>;
        ensureSession(principal: unknown, req: unknown, origin?: string): Promise<{ outcome: string; attemptId?: string; session?: { sessionId: string; redirectUrl: string } }>;
      };
      const saved = object.env.PAYMENT_PROVIDER;
      object.env.PAYMENT_PROVIDER = "authorize_net";
      try { return await object.ensureSession(owner, request, "https://payments.example.invalid"); }
      finally { object.env.PAYMENT_PROVIDER = saved; }
    });
    expect(opened.outcome).toBe("open");
    expect(opened.attemptId).toBe(uuidAttemptId);
    expect(opened.session?.sessionId).toMatch(new RegExp(`^[0-9a-f]{32}\\.${uuidAttemptId}$`));
    expect(sentRefs).toHaveLength(1);
    expect(sentRefs[0].length).toBeLessThanOrEqual(20);
    expect(sentRefs[0].startsWith(`${await authorizeNetStoreTag(siteId)}.`)).toBe(true);

    // Pay page serves the stored token through the Worker HTTP route for the full UUID session.
    const payPage = await worker.fetch(new Request(opened.session!.redirectUrl), configuredEnv());
    expect(payPage.status).toBe(200);
    expect(await payPage.text()).toContain('name="token" value="uuid-hosted-1"');

    // Signed webhook carrying the <=20-char invoiceReference correlates back to the full 36-char UUID attempt.
    const hook = await postWebhook(siteId, "uuid-hook-1", sentRefs[0], "uuid-hook-1", "60020981901");
    expect(hook.status).toBe(200);
    const consumed = await stub.consumeWakes(async context => {
      expect(context.attemptId).toBe(uuidAttemptId);
      expect(context.siteId).toBe(siteId);
      expect(context.bindingRef).toBe(bindingRef);
      return true;
    });
    expect(consumed).toEqual({ inspected: 1, acknowledged: 1 });

    // Authoritative lookup settles the full UUID attempt to paid.
    const paid = await runInDurableObject(stub, async instance => {
      const object = instance as unknown as {
        env: Record<string, unknown>;
        lookup(principal: unknown, req: unknown): Promise<{ outcome: string; attemptId?: string; paymentId?: string }>;
      };
      const saved = object.env.PAYMENT_PROVIDER;
      object.env.PAYMENT_PROVIDER = "authorize_net";
      try { return await object.lookup(owner, request); }
      finally { object.env.PAYMENT_PROVIDER = saved; }
    });
    expect(paid).toMatchObject({ outcome: "paid", attemptId: uuidAttemptId, paymentId: "60020981901" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pre-upgrade Authorize.net Durable Object with legacy short attemptId upgrades cleanly alongside new UUID attempts", async () => {
  const siteId = crypto.randomUUID();
  const legacyInvoiceRef = await buildAuthorizeNetInvoiceReference(siteId, attemptId);
  const legacySessionId = `${"0123456789abcdef".repeat(2)}.${attemptId}`;
  const owner = { accountId: "synthetic-owner", siteId, siteOrigin: "https://store.example" };
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const now = Math.floor(Date.now() / 1000);
  const legacyRequest = {
    attemptId,
    bindingRef,
    lines: [{ catalogItemId: "sku-legacy", quantity: 1, name: "Item", unitPrice: { currency: "USD" as const, minor: "1200" } }],
    total: { currency: "USD" as const, minor: "1200" },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ["card"] as const,
  };
  const uuidAttemptId = crypto.randomUUID();
  const uuidRequest = { ...legacyRequest, attemptId: uuidAttemptId };

  const invoiceByTx = new Map<string, string>([["7001", legacyInvoiceRef]]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://apitest.authorize.net/xml/v1/request.api") return originalFetch(input, init);
    const body = JSON.parse(String(init?.body)) as {
      getHostedPaymentPageRequest?: { refId: string };
      getTransactionDetailsRequest?: { transId: string };
    };
    if (body.getHostedPaymentPageRequest) {
      invoiceByTx.set("7002", body.getHostedPaymentPageRequest.refId);
      return Response.json({ messages: { resultCode: "Ok" }, token: "upgraded-uuid-token" });
    }
    const transId = body.getTransactionDetailsRequest?.transId ?? "";
    return Response.json({
      messages: { resultCode: "Ok" },
      transaction: {
        transId,
        responseCode: 1,
        transactionStatus: "settledSuccessfully",
        authAmount: "12.00",
        settleAmount: "12.00",
        order: { invoiceNumber: invoiceByTx.get(transId) },
      },
    });
  }) as typeof fetch;

  try {
    const result = await runInDurableObject(stub, async instance => {
      const old = instance as unknown as {
        ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => { toArray: () => Record<string, unknown>[] } } } };
        env: Record<string, unknown>;
      };
      const sql = old.ctx.storage.sql;
      // Simulate pre-upgrade Durable Object storage: no authorize_net_invoice_refs table and a legacy record with no invoiceReference.
      sql.exec("DROP TABLE authorize_net_invoice_refs");
      sql.exec(
        "INSERT INTO connection_state (id,value) VALUES (1,?)",
        JSON.stringify({
          bindingRef,
          owner: { accountId: owner.accountId, siteId },
          mode: "test",
          providerId: "authorize_net",
          startedAt: Date.now(),
          stripeAccountId: null,
          authorizeNetMerchantId: "synthetic-merchant",
        }),
      );
      sql.exec(
        "INSERT INTO authorize_net_attempts (attempt_id,value) VALUES (?,?)",
        attemptId,
        JSON.stringify({
          token: "legacy-token",
          transactionId: null,
          createdAt: now,
          expiresAt: now + 1860,
          tokenAt: now,
          bindingRef,
          siteId,
          amountMinor: "1200",
          currency: "USD",
          sessionId: legacySessionId,
          redirectUrl: `https://payments.example.invalid/v1/pay/authorize-net/${siteId}/${legacySessionId}`,
          returnUrl: "https://store.example/checkout/success",
          cancelUrl: "https://store.example/checkout",
        }),
      );

      // Re-instantiate the upgraded Durable Object on the existing storage.
      type Upgraded = {
        ensureSession(principal: unknown, req: unknown, origin?: string): Promise<{ outcome: string; attemptId?: string; session?: { sessionId: string } }>;
        lookup(principal: unknown, req: unknown): Promise<{ outcome: string; attemptId?: string; paymentId?: string }>;
        authorizeNetPayPage(site: string, sid: string): Promise<{ action: string; token?: string }>;
        receiveAuthorizeNetWebhook(payload: Uint8Array, signature: string, eventId: string, site: string): Promise<void>;
      };
      const upgraded = new (instance.constructor as new (ctx: unknown, env: unknown) => Upgraded)(
        old.ctx,
        { ...old.env, PAYMENT_PROVIDER: "authorize_net" },
      );

      const hasTable = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='authorize_net_invoice_refs'").toArray().length === 1;
      const legacyPage = await upgraded.authorizeNetPayPage(siteId, legacySessionId);
      const legacyHook = await signedWebhook("legacy-upgrade-hook", legacyInvoiceRef, "7001");
      await upgraded.receiveAuthorizeNetWebhook(legacyHook.payload, legacyHook.signature, legacyHook.notificationId, siteId);
      const legacyPaid = await upgraded.lookup(owner, legacyRequest);
      const savedConnection = JSON.parse(String(sql.exec("SELECT value FROM connection_state WHERE id=1").toArray()[0].value)) as Record<string, unknown>;
      const savedLegacyRecord = JSON.parse(String(sql.exec("SELECT value FROM authorize_net_attempts WHERE attempt_id=?", attemptId).toArray()[0].value)) as Record<string, unknown>;

      // New 36-char UUID checkout on the same upgraded Durable Object works cleanly too.
      const uuidOpen = await upgraded.ensureSession(owner, uuidRequest, "https://payments.example.invalid");
      const uuidInvoiceRef = invoiceByTx.get("7002")!;
      const uuidHook = await signedWebhook("uuid-upgrade-hook", uuidInvoiceRef, "7002");
      await upgraded.receiveAuthorizeNetWebhook(uuidHook.payload, uuidHook.signature, uuidHook.notificationId, siteId);
      const uuidPaid = await upgraded.lookup(owner, uuidRequest);

      return { hasTable, legacyPage, legacyPaid, savedConnection, savedLegacyRecord, uuidOpen, uuidPaid, uuidInvoiceRef };
    });

    expect(result.hasTable).toBe(true);
    expect(result.legacyPage).toMatchObject({ action: "post", token: "legacy-token" });
    expect(result.legacyPaid).toMatchObject({ outcome: "paid", attemptId, paymentId: "7001" });
    expect(result.savedConnection).toMatchObject({ bindingRef, providerId: "authorize_net", authorizeNetMerchantId: "synthetic-merchant" });
    expect(result.savedLegacyRecord).toMatchObject({ sessionId: legacySessionId, paidId: "7001" });
    expect(result.uuidOpen).toMatchObject({ outcome: "open", attemptId: uuidAttemptId });
    expect(result.uuidInvoiceRef.length).toBeLessThanOrEqual(20);
    expect(result.uuidPaid).toMatchObject({ outcome: "paid", attemptId: uuidAttemptId, paymentId: "7002" });
    console.log("PROOF upgrade", JSON.stringify({
      tableCreated: result.hasTable,
      legacySessionPreserved: result.savedLegacyRecord.sessionId === legacySessionId,
      legacyPaid: result.legacyPaid.paymentId,
      uuidInvoiceLen: result.uuidInvoiceRef.length,
      uuidPaid: result.uuidPaid.paymentId,
    }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mapped UUID notifications enforce cross-store isolation before any transaction, wake, or provider I/O", async () => {
  const siteA = crypto.randomUUID();
  const siteB = crypto.randomUUID();
  const uuidA = crypto.randomUUID();
  const uuidB = crypto.randomUUID();
  const ownerA = { accountId: "owner-a", siteId: siteA, siteOrigin: "https://store-a.example" };
  const ownerB = { accountId: "owner-b", siteId: siteB, siteOrigin: "https://store-b.example" };
  const stubA = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteA]));
  const stubB = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteB]));
  const requestA = {
    attemptId: uuidA,
    bindingRef: "binding_store_a",
    lines: [{ catalogItemId: "sku-a", quantity: 1, name: "Item A", unitPrice: { currency: "USD" as const, minor: "1200" } }],
    total: { currency: "USD" as const, minor: "1200" },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ["card"] as const,
  };

  for (const [stub, site, owner, ref] of [
    [stubA, siteA, ownerA, "binding_store_a"],
    [stubB, siteB, ownerB, "binding_store_b"],
  ] as const) {
    await runInDurableObject(stub, instance => {
      (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
        "INSERT INTO connection_state (id,value) VALUES (1,?)",
        JSON.stringify({
          bindingRef: ref,
          owner: { accountId: owner.accountId, siteId: site },
          mode: "test",
          providerId: "authorize_net",
          startedAt: Date.now(),
          stripeAccountId: null,
          authorizeNetMerchantId: "synthetic-merchant",
        }),
      );
    });
  }

  let invoiceForA = "";
  let providerDetailCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://apitest.authorize.net/xml/v1/request.api") return originalFetch(input, init);
    const body = JSON.parse(String(init?.body)) as {
      getHostedPaymentPageRequest?: { refId: string };
      getTransactionDetailsRequest?: { transId: string };
    };
    if (body.getHostedPaymentPageRequest) {
      invoiceForA = body.getHostedPaymentPageRequest.refId;
      return Response.json({ messages: { resultCode: "Ok" }, token: "store-a-uuid-token" });
    }
    providerDetailCalls += 1;
    return Response.json({
      messages: { resultCode: "Ok" },
      transaction: {
        transId: body.getTransactionDetailsRequest?.transId ?? "",
        responseCode: 1,
        transactionStatus: "settledSuccessfully",
        authAmount: "12.00",
        settleAmount: "12.00",
        order: { invoiceNumber: invoiceForA },
      },
    });
  }) as typeof fetch;

  try {
    const openedA = await runInDurableObject(stubA, async instance => {
      const object = instance as unknown as {
        env: Record<string, unknown>;
        ensureSession(principal: unknown, req: unknown, origin?: string): Promise<{ outcome: string; attemptId?: string }>;
      };
      const saved = object.env.PAYMENT_PROVIDER;
      object.env.PAYMENT_PROVIDER = "authorize_net";
      try { return await object.ensureSession(ownerA, requestA, "https://payments.example.invalid"); }
      finally { object.env.PAYMENT_PROVIDER = saved; }
    });
    expect(openedA).toMatchObject({ outcome: "open", attemptId: uuidA });
    const shortRefA = invoiceForA.slice(9);
    const tagB = await authorizeNetStoreTag(siteB);

    // Seed Store B with a mapped UUID sharing the exact same shortRefA, proving storeTag isolation holds even on colliding shortRefs.
    await runInDurableObject(stubB, instance => {
      const sql = (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql;
      sql.exec("INSERT INTO authorize_net_invoice_refs (short_ref,attempt_id) VALUES (?,?)", shortRefA, uuidB);
      sql.exec("INSERT INTO authorize_net_attempts (attempt_id,value) VALUES (?,?)", uuidB, JSON.stringify({
        token: "store-b-uuid-token", transactionId: null, createdAt: 1, expiresAt: 1861,
        bindingRef: "binding_store_b", siteId: siteB, shortRef: shortRefA, amountMinor: "1200", currency: "USD",
      }));
    });

    // Forbidden 1: Store A's validly signed invoice reference posted to Store B's webhook URL.
    const crossStore = await postWebhook(siteB, "uuid-cross-store-1", invoiceForA, "uuid-cross-store-1", "88001");
    expect(crossStore.status).toBe(400);
    expect(await crossStore.json()).toEqual({ error: "site_mismatch" });

    // Forbidden 2: Store B's tag with an unmapped shortRef.
    const unmapped = await postWebhook(siteB, "uuid-unmapped-1", `${tagB}.NoSuchRef01`, "uuid-unmapped-1", "88002");
    expect(unmapped.status).toBe(400);
    expect(await unmapped.json()).toEqual({ error: "site_mismatch" });

    expect(await wakeEventIds(stubB)).toEqual([]);
    expect(await wakeEventIds(stubA)).toEqual([]);
    expect((await attemptRecord(stubB, uuidB))?.transactionId ?? null).toBeNull();
    expect((await attemptRecord(stubA, uuidA))?.transactionId ?? null).toBeNull();
    expect(await webhookEventCount(stubB)).toBe(0);
    expect(providerDetailCalls).toBe(0);

    // Allowed: Store A's validly signed notification delivered to Store A maps back to uuidA and settles paid.
    const allowed = await postWebhook(siteA, "uuid-cross-store-1", invoiceForA, "uuid-cross-store-1", "88001");
    expect(allowed.status).toBe(200);
    expect(await wakeEventIds(stubA)).toHaveLength(1);
    expect((await attemptRecord(stubA, uuidA))?.transactionId).toBe("88001");
    expect(await wakeEventIds(stubB)).toEqual([]);
    expect((await attemptRecord(stubB, uuidB))?.transactionId ?? null).toBeNull();

    const paidA = await runInDurableObject(stubA, async instance => {
      const object = instance as unknown as {
        env: Record<string, unknown>;
        lookup(principal: unknown, req: unknown): Promise<{ outcome: string; attemptId?: string; paymentId?: string }>;
      };
      const saved = object.env.PAYMENT_PROVIDER;
      object.env.PAYMENT_PROVIDER = "authorize_net";
      try { return await object.lookup(ownerA, requestA); }
      finally { object.env.PAYMENT_PROVIDER = saved; }
    });
    expect(paidA).toMatchObject({ outcome: "paid", attemptId: uuidA, paymentId: "88001" });
    console.log("PROOF uuid-cross-store-isolation", JSON.stringify({
      forbiddenCrossStoreStatus: crossStore.status,
      forbiddenUnmappedStatus: unmapped.status,
      storeBWakes: (await wakeEventIds(stubB)).length,
      storeBTxId: (await attemptRecord(stubB, uuidB))?.transactionId ?? null,
      allowedStatus: allowed.status,
      storeAPaidId: paidA.paymentId,
    }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("revoked or reassigned connections reject persisted UUID mappings before provider I/O or owner-visible effects", async () => {
  const siteId = crypto.randomUUID();
  const uuidAttemptId = crypto.randomUUID();
  const owner = { accountId: "owner-original", siteId, siteOrigin: "https://store.example" };
  const foreignOwner = { accountId: "owner-foreign", siteId, siteOrigin: "https://store.example" };
  const nextOwner = { accountId: "owner-next", siteId, siteOrigin: "https://store.example" };
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(["test", siteId]));
  const request = {
    attemptId: uuidAttemptId,
    bindingRef,
    lines: [{ catalogItemId: "sku-revoked", quantity: 1, name: "Item", unitPrice: { currency: "USD" as const, minor: "1200" } }],
    total: { currency: "USD" as const, minor: "1200" },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ["card"] as const,
  };
  await runInDurableObject(stub, instance => {
    (instance as { ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => void } } } }).ctx.storage.sql.exec(
      "INSERT INTO connection_state (id,value) VALUES (1,?)",
      JSON.stringify({
        bindingRef,
        owner: { accountId: owner.accountId, siteId },
        mode: "test",
        providerId: "authorize_net",
        startedAt: Date.now(),
        stripeAccountId: null,
        authorizeNetMerchantId: "synthetic-merchant",
      }),
    );
  });

  let invoiceRef = "";
  const detailReads: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://apitest.authorize.net/xml/v1/request.api") return originalFetch(input, init);
    const body = JSON.parse(String(init?.body)) as {
      getHostedPaymentPageRequest?: { refId: string };
      getTransactionDetailsRequest?: { transId: string };
    };
    if (body.getHostedPaymentPageRequest) {
      invoiceRef = body.getHostedPaymentPageRequest.refId;
      return Response.json({ messages: { resultCode: "Ok" }, token: "uuid-revocation-token" });
    }
    const transId = body.getTransactionDetailsRequest?.transId ?? "";
    detailReads.push(transId);
    return Response.json({
      messages: { resultCode: "Ok" },
      transaction: {
        transId,
        responseCode: 1,
        transactionStatus: "settledSuccessfully",
        authAmount: "12.00",
        settleAmount: "12.00",
        order: { invoiceNumber: invoiceRef },
      },
    });
  }) as typeof fetch;

  const refusal = (call: Promise<unknown>) =>
    call.then(value => ({ value }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));

  try {
    type DoApi = {
      env: Record<string, unknown>;
      ctx: { storage: { sql: { exec: (query: string, ...binds: unknown[]) => { toArray: () => Record<string, unknown>[] } } } };
      ensureSession(principal: unknown, req: unknown, origin?: string): Promise<{ outcome: string; attemptId?: string }>;
      lookup(principal: unknown, req: unknown): Promise<{ outcome: string; paymentId?: string }>;
      listWakes(principal: unknown, ref: string, limit: number): Promise<unknown[]>;
      paidTwice(principal: unknown): Promise<unknown[] | undefined>;
      alarm(): Promise<void>;
    };
    const asAnet = <T>(fn: (object: DoApi) => Promise<T>) => runInDurableObject(stub, async instance => {
      const object = instance as unknown as DoApi;
      const saved = object.env.PAYMENT_PROVIDER;
      object.env.PAYMENT_PROVIDER = "authorize_net";
      try { return await fn(object); }
      finally { object.env.PAYMENT_PROVIDER = saved; }
    });

    // Allowed baseline: open UUID session, deliver first payment notice, settle paid.
    expect(await asAnet(o => o.ensureSession(owner, request, "https://payments.example.invalid"))).toMatchObject({ outcome: "open", attemptId: uuidAttemptId });
    expect((await postWebhook(siteId, "rev-base-1", invoiceRef, "rev-base-1", "90001")).status).toBe(200);
    expect(await asAnet(o => o.lookup(owner, request))).toMatchObject({ outcome: "paid", paymentId: "90001" });
    expect(detailReads).toEqual(["90001"]);

    // Foreign account cannot read the UUID checkout, wakes, or paid-twice list.
    const readsBeforeForeign = detailReads.length;
    const foreignLookup = await asAnet(o => refusal(o.lookup(foreignOwner, request)));
    const foreignWakes = await asAnet(o => refusal(o.listWakes(foreignOwner, bindingRef, 25)));
    const foreignPaidTwice = await asAnet(o => refusal(o.paidTwice(foreignOwner)));
    expect(foreignLookup).toEqual({ error: "connection_owner_mismatch" });
    expect(foreignWakes).toEqual({ error: "connection_owner_mismatch" });
    expect(foreignPaidTwice).toEqual({ error: "connection_owner_mismatch" });
    expect(detailReads.length).toBe(readsBeforeForeign);

    // Reassigned connection: new owner and new bindingRef block protected reads, late provider I/O, and paid-twice alerts.
    await asAnet(async o => {
      o.ctx.storage.sql.exec("UPDATE connection_state SET value=? WHERE id=1", JSON.stringify({
        bindingRef: "binding_reassigned",
        owner: { accountId: nextOwner.accountId, siteId },
        mode: "test",
        providerId: "authorize_net",
        startedAt: Date.now(),
        stripeAccountId: null,
        authorizeNetMerchantId: "synthetic-merchant",
      }));
    });
    const readsBeforeReassigned = detailReads.length;
    const reassignedOwnerLookup = await asAnet(o => refusal(o.lookup(owner, request)));
    const reassignedNextLookup = await asAnet(o => o.lookup(nextOwner, request));
    const reassignedNextWakes = await asAnet(o => refusal(o.listWakes(nextOwner, bindingRef, 25)));
    expect(reassignedOwnerLookup).toEqual({ error: "connection_owner_mismatch" });
    expect(reassignedNextLookup).toEqual({ outcome: "unknown" });
    expect(reassignedNextWakes).toEqual({ error: "binding_not_found" });
    // Late second-payment notice referencing the persisted UUID mapping triggers zero provider I/O or owner alerts.
    expect((await postWebhook(siteId, "rev-reassigned-2", invoiceRef, "rev-reassigned-2", "90002")).status).toBe(200);
    const reassignedState = await asAnet(async o => {
      await o.alarm();
      return {
        openTries: o.ctx.storage.sql.exec("SELECT attempt_id FROM authorize_net_open_tries").toArray().length,
        paidTwiceRows: o.ctx.storage.sql.exec("SELECT attempt_id FROM authorize_net_paid_twice").toArray().length,
        nextSees: await o.paidTwice(nextOwner),
      };
    });
    expect(detailReads.length).toBe(readsBeforeReassigned);
    expect(reassignedState).toEqual({ openTries: 0, paidTwiceRows: 0, nextSees: [] });

    // Revoked connection: deleting connection_state blocks lookup, wakes, late provider I/O, and owner alerts.
    await asAnet(async o => { o.ctx.storage.sql.exec("DELETE FROM connection_state WHERE id=1"); });
    const readsBeforeRevoked = detailReads.length;
    const revokedLookup = await asAnet(o => o.lookup(owner, request));
    const revokedWakes = await asAnet(o => refusal(o.listWakes(owner, bindingRef, 25)));
    expect(revokedLookup).toEqual({ outcome: "unknown" });
    expect(revokedWakes).toEqual({ error: "binding_not_found" });
    expect((await postWebhook(siteId, "rev-revoked-3", invoiceRef, "rev-revoked-3", "90003")).status).toBe(200);
    const revokedState = await asAnet(async o => {
      await o.alarm();
      return {
        openTries: o.ctx.storage.sql.exec("SELECT attempt_id FROM authorize_net_open_tries").toArray().length,
        paidTwiceRows: o.ctx.storage.sql.exec("SELECT attempt_id FROM authorize_net_paid_twice").toArray().length,
        ownerSees: await o.paidTwice(owner),
      };
    });
    expect(detailReads.length).toBe(readsBeforeRevoked);
    expect(revokedState).toEqual({ openTries: 0, paidTwiceRows: 0, ownerSees: [] });

    console.log("PROOF uuid-revoked-reassigned", JSON.stringify({
      baselineReads: readsBeforeForeign,
      foreignReads: detailReads.length - readsBeforeForeign,
      reassignedReads: detailReads.length - readsBeforeReassigned,
      revokedReads: detailReads.length - readsBeforeRevoked,
      reassignedState,
      revokedState,
    }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
