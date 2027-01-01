// SAQ A boundary for Authorize.net Accept Hosted: canonical full-page redirect only, constant-time raw-byte
// X-ANET-Signature verification, and a browser return that never decides paid. Offline: every gateway call goes
// to an in-memory transport and every key is a synthetic fixture.
import assert from "node:assert/strict";
import test from "node:test";
import {
  AcceptHostedGuardError,
  MERCHANT_RETURN_URL_MAX_LENGTH,
  assertAcceptHostedFormUrl,
  assertAcceptHostedToken,
  assertFullPageHostedPaymentRequest,
  assertMerchantReturnUrl,
  checkAnetEventFreshness,
  parseAnetEventDate,
  parseAnetSignature,
  verifyAnetSignature,
} from "../src/authorize-net/accept-hosted-guard.ts";
import {
  AUTHORIZE_NET_HOSTED_PRODUCTION_URL,
  AUTHORIZE_NET_HOSTED_SANDBOX_URL,
  authorizeNetEndpoints,
  buildAuthorizeNetInvoiceReference,
  createAuthorizeNetGateway,
  createAuthorizeNetPaymentPort,
} from "../src/authorize-net/checkout.ts";
import { createAuthorizeNetWebhookHandler, verifyAuthorizeNetReturn, verifyAuthorizeNetWebhook } from "../src/authorize-net/webhook.ts";
import { createHostedHandler } from "../src/hosted/http.ts";
import { authorizeNetPayPagePath } from "../src/hosted/manifest.ts";

const KEY = "synthetic-signature-key";
const STORE = "https://store.example";
const siteId = "store-a";
const payPageUrl = `https://payments.example${authorizeNetPayPagePath(siteId)}`;
const credentials = { apiLoginId: "synthetic-login", transactionKey: "synthetic-transaction-key", merchantCurrency: "USD" };
const payment = {
  attemptId: "att-saqa", bindingRef: "bind-one",
  lines: [{ catalogItemId: "sku", quantity: 1, name: "Item", unitPrice: { currency: "USD", minor: "1200" } }],
  total: { currency: "USD", minor: "1200" },
  paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
  paymentMethods: ["card"],
};

const reason = expected => error => error instanceof AcceptHostedGuardError && error.message === expected;

async function hmacHex(bytes, key = KEY) {
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function signed(body, key = KEY) {
  const payload = new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
  const digest = await hmacHex(payload, key);
  return { payload, lower: `sha512=${digest}`, upper: `sha512=${digest.toUpperCase()}`, digest };
}

function memoryStore(records) {
  return { transaction: fn => fn({
    read: id => structuredClone(records.get(id) ?? null),
    write: (id, value) => records.set(id, structuredClone(value)),
  }) };
}

// 1. Full-page redirect URL validation

test("only the canonical Accept Hosted form URL for the store's own mode is accepted", () => {
  assert.equal(assertAcceptHostedFormUrl(AUTHORIZE_NET_HOSTED_SANDBOX_URL, "test"), "https://test.authorize.net/payment/payment");
  assert.equal(assertAcceptHostedFormUrl(AUTHORIZE_NET_HOSTED_PRODUCTION_URL, "live"), "https://accept.authorize.net/payment/payment");
  assert.equal(assertAcceptHostedFormUrl(authorizeNetEndpoints("test").hosted, "test"), AUTHORIZE_NET_HOSTED_SANDBOX_URL);
  assert.equal(assertAcceptHostedFormUrl(authorizeNetEndpoints("live").hosted, "live"), AUTHORIZE_NET_HOSTED_PRODUCTION_URL);
  // A live store never posts card entry to the sandbox, nor a test store to production.
  assert.throws(() => assertAcceptHostedFormUrl(AUTHORIZE_NET_HOSTED_SANDBOX_URL, "live"), reason("untrusted_hosted_form_url"));
  assert.throws(() => assertAcceptHostedFormUrl(AUTHORIZE_NET_HOSTED_PRODUCTION_URL, "test"), reason("untrusted_hosted_form_url"));
  assert.throws(() => assertAcceptHostedFormUrl(AUTHORIZE_NET_HOSTED_SANDBOX_URL, "production"), reason("invalid_mode"));
});

test("hosted form URLs that are not byte-for-byte canonical are refused", () => {
  const hostile = [
    "http://accept.authorize.net/payment/payment",
    "javascript:alert(document.cookie)",
    "data:text/html,<form action=https://evil.example>",
    "//accept.authorize.net/payment/payment",
    "https://accept.authorize.net/payment/payment/",
    "https://accept.authorize.net/payment/payment?token=x",
    "https://accept.authorize.net/payment/payment#x",
    "https://ACCEPT.authorize.net/payment/payment",
    "https://accept.authorize.net:443/payment/payment",
    "https://accept.authorize.net./payment/payment",
    "https://user@accept.authorize.net/payment/payment",
    "https://accept.authorize.net@evil.example/payment/payment",
    "https://accept.authorize.net.evil.example/payment/payment",
    "https://evilaccept.authorize.net/payment/payment",
    "https://accept.authorize.net/payment/../payment/payment",
    "https:\\\\accept.authorize.net\\payment\\payment",
    " https://accept.authorize.net/payment/payment",
    "https://accept.authorize.net/payment/payment\n",
    "https://accept.authorize.net/customer/addPayment",
    "https://api.authorize.net/xml/v1/request.api",
    "",
  ];
  for (const value of hostile) {
    assert.throws(() => assertAcceptHostedFormUrl(value, "live"), reason("untrusted_hosted_form_url"), value);
  }
  for (const value of [null, undefined, 42, new URL(AUTHORIZE_NET_HOSTED_PRODUCTION_URL), [AUTHORIZE_NET_HOSTED_PRODUCTION_URL]]) {
    assert.throws(() => assertAcceptHostedFormUrl(value, "live"), reason("untrusted_hosted_form_url"));
  }
});

test("form tokens are opaque base64-style text and markup breakouts are refused", () => {
  const token = "FCfc6VbKGFztf8g4sI0B1bG35quFGRIMc+/aQ==_.-";
  assert.equal(assertAcceptHostedToken(token), token);
  for (const value of ["short", `tok"><script>`, "tok en-with-space-xxxxx", "tok\nnewline-xxxxxxxxx", "x".repeat(8193), "", null, 7]) {
    assert.throws(() => assertAcceptHostedToken(value), reason("invalid_hosted_token"));
  }
});

test("return pages are HTTPS pages on the store's own origins", () => {
  assert.equal(assertMerchantReturnUrl(`${STORE}/checkout/return?attempt=a-1`, [STORE]).href, `${STORE}/checkout/return?attempt=a-1`);
  assert.equal(assertMerchantReturnUrl("https://shop.example:8443/cancel", [STORE, "https://shop.example:8443"]).origin, "https://shop.example:8443");
});

test("open-redirect, script and lookalike return URLs are refused", () => {
  const untrusted = [
    "https://evil.example/return",
    "https://store.example.evil.example/return",
    "https://evilstore.example/return",
    "https://store.example:8443/return",
    "https://accept.authorize.net/payment/payment",
    "https://xn--stre-tdd.example/return",
  ];
  for (const value of untrusted) assert.throws(() => assertMerchantReturnUrl(value, [STORE]), reason("untrusted_return_origin"), value);
  const malformed = [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "vbscript:msgbox",
    "http://store.example/return",
    "//evil.example/return",
    "/return",
    "https://user:pass@store.example/return",
    "https://user@store.example/return",
    "https://store.example@evil.example/return",
    "https://store.example/return#https://evil.example",
    "https:\\\\evil.example\\return",
    "https://store.example\\@evil.example/",
    "https://store.example/re turn",
    " https://store.example/return",
    "https://store.example/return\t",
    "https://store.example/\u0000return",
    "https://st\u043ere.example/return",
    `${STORE}/${"a".repeat(MERCHANT_RETURN_URL_MAX_LENGTH)}`,
    "",
    "https://",
  ];
  for (const value of malformed) assert.throws(() => assertMerchantReturnUrl(value, [STORE]), reason("invalid_return_url"), value);
  for (const value of [null, undefined, 1, new URL(`${STORE}/return`)]) assert.throws(() => assertMerchantReturnUrl(value, [STORE]), reason("invalid_return_url"));
});

test("allowed return origins must themselves be bare HTTPS origins", () => {
  assert.throws(() => assertMerchantReturnUrl(`${STORE}/return`, []), reason("no_allowed_return_origins"));
  for (const origin of ["http://store.example", "https://store.example/", "https://store.example/path", "https://*.store.example", "store.example", "javascript:alert(1)"]) {
    assert.throws(() => assertMerchantReturnUrl(`${STORE}/return`, [origin]), reason("invalid_allowed_origin"), origin);
  }
});

async function capturedHostedRequest(mode, returnUrl = `${STORE}/return`, cancelUrl = `${STORE}/cancel`) {
  const requests = [];
  const gateway = createAuthorizeNetGateway({
    ...credentials, mode,
    transport: { request: async body => { requests.push(body); return { messages: { resultCode: "Ok" }, token: "hosted-token" }; } },
  });
  const created = await gateway.createHostedPayment({ attemptId: "att-1", siteId, total: { currency: "USD", minor: "1200" }, tax: "100", returnUrl, cancelUrl });
  assert.equal(requests.length, 1);
  return { body: requests[0], created };
}

test("the gateway's real hosted payment request is full-page, card-free and returns only to the store", async () => {
  for (const mode of ["test", "live"]) {
    const { body } = await capturedHostedRequest(mode);
    const pages = assertFullPageHostedPaymentRequest(body, [STORE]);
    assert.equal(pages.returnUrl.href, `${STORE}/return`);
    assert.equal(pages.cancelUrl.href, `${STORE}/cancel`);
    assert.equal(body.getHostedPaymentPageRequest.transactionRequest.payment, undefined);
    // Another store's origin cannot be smuggled in as this store's return page.
    assert.throws(() => assertFullPageHostedPaymentRequest(body, ["https://other.example"]), reason("untrusted_return_origin"));
  }
});

test("iframe mode, duplicate or missing return options, and card data in a hosted request are refused", async () => {
  const { body } = await capturedHostedRequest("test");
  const mutate = change => { const copy = structuredClone(body); change(copy.getHostedPaymentPageRequest); return copy; };
  const settings = request => request.hostedPaymentSettings.setting;
  const returnOptions = value => ({ settingName: "hostedPaymentReturnOptions", settingValue: JSON.stringify(value) });
  const cases = [
    [mutate(r => settings(r).push({ settingName: "hostedPaymentIFrameCommunicatorOptions", settingValue: JSON.stringify({ url: `${STORE}/iframe` }) })), "iframe_mode_not_allowed"],
    [mutate(r => settings(r).push(returnOptions({ url: "https://evil.example/r", cancelUrl: `${STORE}/c` }))), "duplicate_hosted_setting"],
    [mutate(r => { r.hostedPaymentSettings.setting = []; }), "missing_return_options"],
    [mutate(r => { settings(r)[0].settingValue = "{not json"; }), "invalid_return_options"],
    [mutate(r => { settings(r)[0] = returnOptions({ url: "javascript:alert(1)", cancelUrl: `${STORE}/c` }); }), "invalid_return_url"],
    [mutate(r => { settings(r)[0] = returnOptions({ url: `${STORE}/r`, cancelUrl: "https://evil.example/c" }); }), "untrusted_return_origin"],
    [mutate(r => { settings(r)[0] = returnOptions({ url: `${STORE}/r` }); }), "invalid_return_url"],
    [mutate(r => { settings(r)[0] = { settingName: "hostedPaymentReturnOptions", settingValue: { url: `${STORE}/r` } }; }), "invalid_hosted_request"],
    [mutate(r => { delete r.hostedPaymentSettings; }), "invalid_hosted_request"],
    [mutate(r => { r.transactionRequest.payment = { creditCard: { cardNumber: "4111111111111111", expirationDate: "2030-12" } }; }), "payment_data_in_request"],
    [mutate(r => { r.transactionRequest.opaqueData = { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce" }; }), "payment_data_in_request"],
    [{ createTransactionRequest: body.getHostedPaymentPageRequest }, "invalid_hosted_request"],
    [null, "invalid_hosted_request"],
  ];
  for (const [value, expected] of cases) assert.throws(() => assertFullPageHostedPaymentRequest(value, [STORE]), reason(expected), expected);
});

test("the gateway refuses script, plain-HTTP, credentialed and fragment return pages before contacting Authorize.net", async () => {
  for (const bad of ["javascript:alert(1)", "http://store.example/return", "https://u:p@store.example/return", "https://store.example/return#x", "data:text/html,x"]) {
    let requests = 0;
    const gateway = createAuthorizeNetGateway({ ...credentials, mode: "test", transport: { request: async () => { requests++; return {}; } } });
    await assert.rejects(gateway.createHostedPayment({ attemptId: "att-1", siteId, total: { currency: "USD", minor: "1200" }, returnUrl: bad, cancelUrl: `${STORE}/cancel` }), /invalid_return_url/, bad);
    await assert.rejects(gateway.createHostedPayment({ attemptId: "att-1", siteId, total: { currency: "USD", minor: "1200" }, returnUrl: `${STORE}/return`, cancelUrl: bad }), /invalid_return_url/, bad);
    assert.equal(requests, 0, bad);
  }
});

test("the pay page is a top-level POST to the canonical form URL, unframeable, with the token kept out of URLs", async () => {
  const records = new Map();
  const gateway = createAuthorizeNetGateway({ ...credentials, mode: "test", transport: { request: async () => ({ messages: { resultCode: "Ok" }, token: "FCfc6VbKGFztf8g4sI0B1bG35quFGRIM" }) } });
  const port = createAuthorizeNetPaymentPort({
    gateway, siteId, hostedUrl: authorizeNetEndpoints("test").hosted, payPageUrl,
    returnUrl: `${STORE}/return`, cancelUrl: `${STORE}/cancel`, store: memoryStore(records),
  });
  const open = await port.ensureSession(payment);
  assert.equal(open.outcome, "open");
  assert.ok(open.session.redirectUrl.startsWith(`${payPageUrl}/`));
  assert.doesNotMatch(open.session.redirectUrl, /FCfc6Vb/);
  const page = await port.payPage(open.session.sessionId);
  assert.equal(page.action, "post");
  assert.equal(assertAcceptHostedFormUrl(page.hostedUrl, "test"), AUTHORIZE_NET_HOSTED_SANDBOX_URL);
  assert.equal(assertAcceptHostedToken(page.token), "FCfc6VbKGFztf8g4sI0B1bG35quFGRIM");

  const handle = createHostedHandler({
    authenticate: async () => { throw new Error("no pass needed"); },
    service: () => { throw new Error("unused"); },
    authorizeNetPayPage: async () => page,
  });
  const response = await handle(new Request(`${payPageUrl}/${open.session.sessionId}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("location"), null);
  const csp = response.headers.get("content-security-policy");
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /default-src 'none'/);
  const formAction = /form-action ([^;]+)/.exec(csp)[1].trim().split(/\s+/);
  assert.deepEqual(formAction, ["https://test.authorize.net"]);
  const html = await response.text();
  const forms = [...html.matchAll(/<form method="post" action="([^"]+)">/g)].map(match => match[1]);
  assert.deepEqual(forms, [AUTHORIZE_NET_HOSTED_SANDBOX_URL]);
  assert.doesNotMatch(html, /<iframe|target=|formaction=/i);
  // A query string on the pay page is refused rather than reflected.
  assert.equal((await handle(new Request(`${payPageUrl}/${open.session.sessionId}?next=https://evil.example`))).status, 404);
});

// 2. Constant-time X-ANET-Signature verification over raw bytes

test("Authorize.net's documented upper-case and lower-case hex signatures verify over raw bytes", async () => {
  const body = { notificationId: "n-ok", eventType: "net.authorize.payment.authcapture.created", eventDate: "2026-12-16T20:00:00.1234567Z" };
  const { payload, lower, upper, digest } = await signed(body);
  assert.equal(await verifyAnetSignature(payload, lower, KEY), true);
  assert.equal(await verifyAnetSignature(payload, upper, KEY), true);
  const bytes = parseAnetSignature(upper);
  assert.equal(bytes.length, 64);
  assert.equal(Buffer.from(bytes).toString("hex"), digest);
  const event = await verifyAuthorizeNetWebhook(payload, upper, KEY, "n-ok", new Set());
  assert.equal(event.id, "n-ok");
});

test("missing, malformed, truncated and oddly cased signature headers are refused before HMAC work", async () => {
  const { payload, digest } = await signed({ notificationId: "n-hdr" });
  const mixed = digest.slice(0, 64).toUpperCase() + digest.slice(64);
  const headers = [
    "", "sha512=", `sha512=${digest.slice(0, 127)}`, `sha512=${digest.slice(0, 126)}`, `sha512=${digest}0`, `sha512=${digest}${digest}`,
    `SHA512=${digest}`, `Sha512=${digest}`, `sha512=${mixed}`, `sha256=${digest}`, `sha512:${digest}`, `sha512 =${digest}`,
    `sha512=0x${digest.slice(2)}`, `sha512=${digest.slice(0, 127)}g`, ` sha512=${digest}`, `sha512=${digest} `, `sha512=${digest}\n`,
    `sha512=${digest},sha512=${digest}`, `${digest}`, `v1,sha512=${digest}`,
  ];
  for (const header of headers) {
    assert.equal(parseAnetSignature(header), null, JSON.stringify(header));
    assert.equal(await verifyAnetSignature(payload, header, KEY), false, JSON.stringify(header));
    await assert.rejects(verifyAuthorizeNetWebhook(payload, header, KEY, "n-hdr", new Set()), /invalid_signature/, JSON.stringify(header));
  }
  for (const header of [null, undefined, 7, ["sha512=" + digest]]) assert.equal(await verifyAnetSignature(payload, header, KEY), false);
  await assert.rejects(verifyAuthorizeNetWebhook(payload, `sha512=${digest}`, "", "n-hdr", new Set()), /missing_signature_key/);
  assert.equal(await verifyAnetSignature(payload, `sha512=${digest}`, ""), false);
  assert.equal(await verifyAnetSignature(JSON.stringify({ notificationId: "n-hdr" }), `sha512=${digest}`, KEY), false);
});

test("tampered, re-serialized or re-keyed bodies fail and are never parsed", async () => {
  const body = { notificationId: "n-tamper", eventType: "net.authorize.payment.authcapture.created", payload: { entityName: "transaction", id: "123", authAmount: 12 } };
  const { payload, lower } = await signed(body);
  const flip = index => { const copy = payload.slice(); copy[index] ^= 0x01; return copy; };
  const tampered = [
    flip(0), flip(payload.length - 1), flip(payload.length >> 1),
    new TextEncoder().encode(JSON.stringify({ ...body, payload: { ...body.payload, authAmount: 1200 } })),
    new TextEncoder().encode(JSON.stringify(body, null, 2)),
    new TextEncoder().encode(`${JSON.stringify(body)}\n`),
    new TextEncoder().encode(JSON.stringify({ eventType: body.eventType, notificationId: body.notificationId, payload: body.payload })),
    payload.slice(0, -1),
    new Uint8Array(0),
  ];
  for (const bytes of tampered) {
    assert.equal(await verifyAnetSignature(bytes, lower, KEY), false);
    await assert.rejects(verifyAuthorizeNetWebhook(bytes, lower, KEY, "n-tamper", new Set()), /invalid_signature/);
  }
  assert.equal(await verifyAnetSignature(payload, lower, "other-signature-key"), false);
  const rekeyed = await signed(body, "attacker-key");
  await assert.rejects(verifyAuthorizeNetWebhook(rekeyed.payload, rekeyed.lower, KEY, "n-tamper", new Set()), /invalid_signature/);
  // A signature over unparseable bytes is refused as a signature failure, not a parse error: no parse before verify.
  const junk = new TextEncoder().encode("{not json");
  await assert.rejects(verifyAuthorizeNetWebhook(junk, lower, KEY, "n-tamper", new Set()), /invalid_signature/);
  // Raw bytes only: a string or decoded object never reaches verification.
  await assert.rejects(verifyAuthorizeNetWebhook(JSON.stringify(body), lower, KEY, "n-tamper", new Set()), /raw_payload_required/);
});

test("signature comparison goes through WebCrypto's constant-time HMAC verify, never a string compare", async () => {
  const { payload, lower, digest } = await signed({ notificationId: "n-ct" });
  const subtle = crypto.subtle;
  const original = subtle.verify;
  const calls = [];
  subtle.verify = function (...args) { calls.push(args); return original.apply(this, args); };
  try {
    const firstByteWrong = `sha512=${(parseInt(digest.slice(0, 2), 16) ^ 1).toString(16).padStart(2, "0")}${digest.slice(2)}`;
    const lastByteWrong = `sha512=${digest.slice(0, 126)}${(parseInt(digest.slice(126), 16) ^ 1).toString(16).padStart(2, "0")}`;
    assert.equal(await verifyAnetSignature(payload, firstByteWrong, KEY), false);
    assert.equal(await verifyAnetSignature(payload, lastByteWrong, KEY), false);
    await verifyAuthorizeNetWebhook(payload, lower, KEY, "n-ct", new Set());
    assert.equal(calls.length, 3);
    for (const [algorithm, , signature, data] of calls) {
      assert.equal(algorithm, "HMAC");
      assert.equal(signature.byteLength, 64);
      assert.ok(data instanceof Uint8Array);
    }
  } finally {
    subtle.verify = original;
  }
});

test("replays and caller event IDs that differ from the signed notificationId never wake twice", async () => {
  const { payload, upper } = await signed({ notificationId: "n-replay", eventType: "net.authorize.payment.authcapture.created" });
  const seen = new Set();
  const wakes = [];
  const handle = createAuthorizeNetWebhookHandler({ signatureKey: KEY, seenEventIds: seen, wake: async event => { wakes.push(event.id); } });
  await assert.rejects(handle(payload, upper, "n-other"), /notification_id_mismatch/);
  await handle(payload, upper, "n-replay");
  await assert.rejects(handle(payload, upper, "n-replay"), /replayed_event/);
  await assert.rejects(handle(payload, upper.toLowerCase(), "n-replay"), /replayed_event/);
  assert.deepEqual(wakes, ["n-replay"]);
});

test("signed eventDate drift is bounded in both directions and malformed dates fail closed", () => {
  const now = Date.parse("2026-12-16T20:00:00.000Z");
  const policy = { now, maxAgeSeconds: 600, maxFutureSkewSeconds: 60 };
  const at = eventDate => checkAnetEventFreshness({ notificationId: "n", eventDate }, policy);
  assert.equal(parseAnetEventDate("2026-12-16T19:59:59.0080187Z"), Date.parse("2026-12-16T19:59:59.008Z"));
  assert.equal(parseAnetEventDate("2026-12-16T19:59:59Z"), Date.parse("2026-12-16T19:59:59.000Z"));
  assert.equal(at("2026-12-16T20:00:00Z"), "fresh");
  assert.equal(at("2026-12-16T19:50:00.0000000Z"), "fresh");
  assert.equal(at("2026-12-16T19:49:59.9990000Z"), "stale");
  assert.equal(at("2026-12-16T20:01:00Z"), "fresh");
  assert.equal(at("2026-12-16T20:01:00.0010000Z"), "future");
  assert.equal(at("2025-12-16T20:00:00Z"), "stale");
  for (const bad of [undefined, null, 1765915200000, "", "2026-12-16T20:00:00", "2026-12-16T20:00:00+00:00", "2026-12-16 20:00:00Z",
    "2026-12-16T20:00:00.12345678Z", "2026-02-30T20:00:00Z", "2026-12-16T24:00:00Z", "2026-12-16t20:00:00z", " 2026-12-16T20:00:00Z"]) {
    assert.equal(at(bad), "invalid_event_date", String(bad));
  }
  assert.equal(checkAnetEventFreshness(null, policy), "invalid_event_date");
  assert.equal(checkAnetEventFreshness([], policy), "invalid_event_date");
  for (const broken of [{ ...policy, now: Number.NaN }, { ...policy, maxAgeSeconds: -1 }, { ...policy, maxFutureSkewSeconds: Number.NaN }]) {
    assert.throws(() => checkAnetEventFreshness({ eventDate: "2026-12-16T20:00:00Z" }, broken), reason("invalid_freshness_policy"));
  }
});

// 3. The browser return is never authoritative

test("a browser return is a validated hint only and carries no paid decision", () => {
  const hint = verifyAuthorizeNetReturn({ requestUrl: `${STORE}/return?transId=123&responseCode=1`, configuredUrl: `${STORE}/return`, transactionId: "123", amount: "12.00", currency: "USD" });
  assert.deepEqual(Object.keys(hint).sort(), ["amount", "currency", "transactionId"]);
  assert.equal("outcome" in hint || "paid" in hint || "paymentId" in hint, false);
  for (const requestUrl of [
    "https://user:pass@store.example/return", `${STORE}/return#paid`, "http://store.example/return", `${STORE}/elsewhere`,
    "https://store.example.evil.example/return", "javascript:alert(1)", "https:\\\\evil.example\\return",
  ]) {
    assert.throws(() => verifyAuthorizeNetReturn({ requestUrl, configuredUrl: `${STORE}/return`, transactionId: "123", amount: "12.00", currency: "USD" }), /forged_return_url/, requestUrl);
  }
});

test("a return redirect alone never marks a checkout paid; only a verified notice plus server-side lookup does", async () => {
  const records = new Map();
  const clock = 1_800_000_000_000;
  const identity = await buildAuthorizeNetInvoiceReference(siteId, payment.attemptId);
  let lookups = 0;
  let transaction = { transId: "123", responseCode: 1, transactionStatus: "settledSuccessfully", authAmount: "12.00", settleAmount: "12.00", order: { invoiceNumber: identity } };
  const gateway = createAuthorizeNetGateway({
    ...credentials, mode: "test",
    transport: { request: async body => {
      if (body.getTransactionDetailsRequest) { lookups++; return { messages: { resultCode: "Ok" }, transaction }; }
      return { messages: { resultCode: "Ok" }, token: "FCfc6VbKGFztf8g4sI0B1bG35quFGRIM" };
    } },
  });
  const port = createAuthorizeNetPaymentPort({
    gateway, siteId, hostedUrl: AUTHORIZE_NET_HOSTED_SANDBOX_URL, payPageUrl,
    returnUrl: `${STORE}/return`, cancelUrl: `${STORE}/cancel`, now: () => clock, store: memoryStore(records),
  });
  const open = await port.ensureSession(payment);
  assert.equal(open.outcome, "open");

  // The shopper's browser lands on the store's return page claiming success. That is all the store learns from it.
  const hint = verifyAuthorizeNetReturn({ requestUrl: `${STORE}/return?transId=123`, configuredUrl: `${STORE}/return`, transactionId: "123", amount: "12.00", currency: "USD" });
  assert.equal(hint.transactionId, "123");
  const before = structuredClone(records.get(payment.attemptId));
  assert.deepEqual(await port.lookup(payment), { outcome: "unknown" });
  assert.deepEqual(await port.ensureSession(payment), open);
  assert.equal(lookups, 0);
  assert.deepEqual(records.get(payment.attemptId), before);
  assert.equal(records.get(payment.attemptId).paidId, undefined);
  // The pay page still offers the card form: the checkout is not treated as paid.
  assert.equal((await port.payPage(open.session.sessionId)).action, "post");

  // A forged notice never reaches the port.
  const notice = { notificationId: "n-paid", eventType: "net.authorize.payment.authcapture.created", payload: { entityName: "transaction", id: "123", merchantReferenceId: identity } };
  const forged = await signed(notice, "attacker-key");
  const recorded = [];
  const handle = createAuthorizeNetWebhookHandler({
    signatureKey: KEY, seenEventIds: new Set(),
    wake: async event => { recorded.push(event.transactionId); port.recordTransaction(payment.attemptId, event.transactionId); },
  });
  await assert.rejects(handle(forged.payload, forged.upper, "n-paid"), /invalid_signature/);
  assert.deepEqual(recorded, []);
  assert.deepEqual(await port.lookup(payment), { outcome: "unknown" });
  assert.equal(lookups, 0);

  // A verified notice only names the try; the server-side lookup decides, and a declined or pending try is not paid.
  const genuine = await signed(notice);
  transaction = { ...transaction, responseCode: 2, transactionStatus: "declined", settleAmount: "0.00" };
  await handle(genuine.payload, genuine.upper, "n-paid");
  assert.deepEqual(recorded, ["123"]);
  assert.equal((await port.lookup(payment)).outcome, "open");
  assert.equal(lookups, 1);
  // A declined try is terminal, so subsequent updates arrive as distinct transaction IDs.
  transaction = { ...transaction, transId: "124", responseCode: 1, transactionStatus: "authorizedPendingCapture", settleAmount: "0.00" };
  port.recordTransaction(payment.attemptId, "124");
  assert.deepEqual(await port.lookup(payment), { outcome: "unknown" });
  // Pending 124 resolves to declined; a mismatched 125 then refuses deterministically.
  transaction = { ...transaction, transId: "124", responseCode: 2, transactionStatus: "declined", settleAmount: "0.00" };
  assert.equal((await port.lookup(payment)).outcome, "open");
  transaction = { ...transaction, transId: "125", responseCode: 1, transactionStatus: "settledSuccessfully", authAmount: "1.00", settleAmount: "1.00" };
  port.recordTransaction(payment.attemptId, "125");
  await assert.rejects(port.lookup(payment), /amount_or_currency_mismatch/);
  assert.equal(records.get(payment.attemptId).paidId, undefined);
  transaction = { ...transaction, transId: "126", authAmount: "12.00", settleAmount: "12.00" };
  port.recordTransaction(payment.attemptId, "126");
  const paid = await port.lookup(payment);
  assert.equal(paid.outcome, "paid");
  assert.equal(paid.paymentId, "126");
  assert.equal(records.get(payment.attemptId).paidId, "126");
});
