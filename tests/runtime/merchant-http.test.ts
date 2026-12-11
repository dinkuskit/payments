import { stripeV2Account, stripeV2Link } from "../helpers/stripe-v2.js";
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, test, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requestFingerprint } from '../../src/checkout/sessions';
import worker from '../../src/cloudflare/worker';

afterEach(() => vi.restoreAllMocks());

test('health is public, test-mode-only, and independent of provider configuration', async () => {
  const response = await worker.fetch(new Request('https://payments.example.invalid/health'), env);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: 'ok', mode: 'test' });
  expect(response.headers.get('Cache-Control')).toBe('no-store');
});

test('signed merchant connect accepts empty runtime streams and verifies return readiness', async () => {
  const issuer = 'https://accounts.example.invalid';
  const audience = 'payments-runtime-admin';
  const site = crypto.randomUUID();
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'synthetic-http', alg: 'ES256', use: 'sig' };
  let ready = false, unavailable = false, creates = 0, links = 0, providerCalls = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.hostname === "api.stripe.com" && url.pathname === "/v1/account") return Response.json({ object: "account", id: "acct_platform" });
    if (url.href === issuer + '/jwks') return Response.json({ keys: [jwk] });
    expect(url.origin).toBe('https://api.stripe.com');
    providerCalls++;
    if (unavailable) throw new Error('synthetic_provider_unavailable');
    if (url.pathname === '/v2/core/account_links') {
      links++;
      return Response.json(stripeV2Link());
    }
    if (url.pathname === '/v2/core/accounts') creates++;
    return Response.json(stripeV2Account("acct_fixture", ready));
  });
  const configured = { ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: audience, ACCOUNT_JWKS_URL: issuer + '/jwks' };
  const issue = (subject = 'synthetic-merchant', claimSite = site, scope = 'payments:admin') => new SignJWT({ site_id: claimSite, scope })
    .setProtectedHeader({ alg: 'ES256', kid: 'synthetic-http' }).setIssuer(issuer).setAudience(audience)
    .setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const token = await issue();
  const call = async (path: string, options: { token?: string; site?: string; body?: string; emptyStream?: boolean } = {}) => {
    const method = path.split('?')[0] === '/v1/connect' ? 'POST' : 'GET';
    const headers = { authorization: `Bearer ${options.token ?? token}`, 'x-dinkus-site': options.site ?? site };
    const body = options.emptyStream ? new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }) : options.body;
    const request = new Request('https://payments.example.invalid' + path, { method, headers, body });
    if (options.emptyStream) expect(request.body).not.toBeNull();
    return worker.fetch(request, configured);
  };
  expect((await call('/v1/status')).status).toBe(200);
  expect(await (await call('/v1/status')).json()).toMatchObject({ state: 'disconnected', mode: 'test' });
  const unobserved = await call('/v1/connect/diagnostics');
  expect(await unobserved.json()).toEqual({ state: 'disconnected', mode: 'test', processorAccountPresent: false, evidence: 'unobserved' });
  const deniedCalls = providerCalls;
  expect((await call('/v1/connect/diagnostics?raw=1')).status).toBe(400);
  expect((await call('/v1/connect/diagnostics', { token: await issue('synthetic-merchant', site, 'payments:checkout') })).status).toBe(401);
  expect((await call('/v1/connect', { emptyStream: true, site: 'another-site' })).status).toBe(401);
  expect((await call('/v1/connect', { token: await issue('synthetic-merchant', site, 'payments:checkout') })).status).toBe(401);
  expect((await call('/v1/connect', { body: '{}' })).status).toBe(400);
  expect((await call('/v1/connect?return_url=https://attacker.invalid', { emptyStream: true })).status).toBe(400);
  expect(providerCalls).toBe(deniedCalls);
  // A new Stripe connection needs the owner's business country; nothing is created without it.
  const refused = await call('/v1/connect', { emptyStream: true });
  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({ error: 'merchant_country_required' });
  expect(providerCalls).toBe(deniedCalls);
  const connected = await call('/v1/connect', { body: '{"country":"GB"}' });
  expect(connected.status).toBe(200);
  const snapshot = await connected.json<{ state: string; bindingRef: string; url: string }>();
  expect(snapshot).toMatchObject({ state: 'setup_required', mode: 'test', url: 'https://accounts.stripe.com/r/acct_fixture#alu_test_synthetic' });
  expect(connected.headers.get('Cache-Control')).toBe('no-store');
  // The authenticated refresh operation resumes the same binding/account.
  expect(await (await call('/v1/connect', { emptyStream: true })).json()).toMatchObject({ bindingRef: snapshot.bindingRef, state: 'setup_required' });
  expect(creates).toBe(1);
  expect(links).toBe(2);
  expect((await call('/v1/status?success=true')).status).toBe(400);
  expect(await (await call('/v1/status')).json()).toMatchObject({ state: 'setup_required' });
  ready = true;
  expect(await (await call('/v1/status')).json()).toMatchObject({ state: 'ready', mode: 'test', bindingRef: snapshot.bindingRef });
  unavailable = true;
  expect(await (await call('/v1/status')).json()).toMatchObject({ state: 'checking', mode: 'test' });
  unavailable = false;
  const beforeOwnerDenial = providerCalls;
  expect((await call('/v1/status', { token: await issue('other-merchant') })).status).toBe(403);
  expect((await call('/v1/connect/diagnostics', { token: await issue('other-merchant') })).status).toBe(403);
  const present = await call('/v1/connect/diagnostics');
  expect(await present.json()).toEqual({ state: 'account_present', mode: 'test', processorAccountPresent: true, evidence: 'unobserved' });
  expect(providerCalls).toBe(beforeOwnerDenial);
});

test('a checkout sends shoppers back to the store address signed into its pass, never a fixed page', async () => {
  const issuer = 'https://accounts.example.invalid';
  const audience = 'payments-runtime-checkout';
  const site = crypto.randomUUID();
  const origin = 'https://shop.example.invalid';
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'synthetic-checkout', alg: 'ES256', use: 'sig' };
  const created: URLSearchParams[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "api.stripe.com" && url.pathname === "/v1/account") return Response.json({ object: "account", id: "acct_platform" });
    if (url.href === issuer + '/jwks') return Response.json({ keys: [jwk] });
    expect(url.origin).toBe('https://api.stripe.com');
    if (url.pathname === '/v2/core/account_links') {
      return Response.json(stripeV2Link());
    }
    if (url.pathname === '/v1/checkout/sessions' && init?.method === 'POST') {
      const params = new URLSearchParams(String(init.body));
      created.push(params);
      const expiresAt = Number(params.get('expires_at'));
      return Response.json({
        object: 'checkout.session', id: 'cs_returnpages', url: 'https://checkout.stripe.com/c/pay/cs_returnpages',
        status: 'open', payment_status: 'unpaid', amount_total: 1200, currency: 'usd', created: expiresAt - 1860, expires_at: expiresAt,
        livemode: false, payment_intent: null, payment_method_types: ['card'],
        metadata: { dinkus_attempt: params.get('metadata[dinkus_attempt]'), dinkus_binding: params.get('metadata[dinkus_binding]'), dinkus_site: params.get('metadata[dinkus_site]') },
      });
    }
    return Response.json(stripeV2Account("acct_fixture", true));
  });
  const configured = { ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: audience, ACCOUNT_JWKS_URL: issuer + '/jwks' };
  const pass = (scope: string, claims: Record<string, unknown> = {}) => new SignJWT({ site_id: site, scope, ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'synthetic-checkout' }).setIssuer(issuer).setAudience(audience)
    .setSubject('synthetic-merchant').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const call = async (path: string, token: string, body?: unknown) => worker.fetch(new Request('https://payments.example.invalid' + path, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-dinkus-site': site }, body: body === undefined ? undefined : JSON.stringify(body),
  }), configured);
  const connected = await (await call('/v1/connect', await pass('payments:admin'), { country: 'GB' })).json<{ state: string; bindingRef: string }>();
  expect(connected.state).toBe('ready');
  const payment = {
    attemptId: 'attempt-return-pages', bindingRef: connected.bindingRef,
    lines: [{ catalogItemId: 'sku-return', quantity: 1, name: 'Hat', unitPrice: { currency: 'USD', minor: '1200' } }],
    total: { currency: 'USD', minor: '1200' },
    paymentWindow: { minSeconds: 1800, maxSeconds: 1860 }, paymentMethods: ['card'],
  };

  const missing = await call('/v1/checkout/session', await pass('payments:checkout'), payment);
  expect(missing.status).toBe(409);
  expect(await missing.json()).toEqual({ error: 'store_origin_missing' });
  const malformed = await call('/v1/checkout/session', await pass('payments:checkout', { site_origin: origin + '/elsewhere' }), payment);
  expect(malformed.status).toBe(401);
  expect(created).toHaveLength(0);

  const started = await call('/v1/checkout/session', await pass('payments:checkout', { site_origin: origin }), payment);
  expect(started.status).toBe(200);
  expect(await started.json()).toMatchObject({ outcome: 'open', session: { sessionId: 'cs_returnpages' } });
  expect(created).toHaveLength(1);
  expect(created[0].get('success_url')).toBe(`${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`);
  expect(created[0].get('cancel_url')).toBe(`${origin}/checkout`);
});

function ninetyNinePaidOneFreePlusShipping(attemptId: string, bindingRef: string) {
  const usd = (minor: string) => ({ currency: 'USD' as const, minor });
  const lines = Array.from({ length: 100 }, (_, i) => ({
    catalogItemId: `sku-${i}`, quantity: 1, name: `Item ${i}`, unitPrice: usd('200'),
  }));
  return {
    attemptId, bindingRef, lines, total: usd('19900'),
    pricing: {
      schema: 'dinkuskit.commerce.checkout-pricing/v1' as const,
      merchandiseSubtotal: usd('20000'), couponDiscount: usd('200'), netMerchandise: usd('19800'),
      shipping: { configurationId: 'ship-1', revision: 1, mode: 'flat' as const, charge: usd('100') },
      finalTotal: usd('19900'),
      lines: lines.map((line, i) => ({
        catalogItemId: line.catalogItemId, quantity: 1, unitPrice: usd('200'),
        lineSubtotal: usd('200'), discount: usd(i === 0 ? '200' : '0'), netAmount: usd(i === 0 ? '0' : '200'),
      })),
    },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ['card'] as const,
  };
}

test('shipped Stripe HTTP endpoints emit v3 zero-dollar lines, enforce v3 100-item cap with HTTP 409, and preserve pre-upgrade v1/v2 retries and lookups', async () => {
  const issuer = 'https://accounts.example.invalid';
  const audience = 'payments-runtime-v3-http';
  const site = crypto.randomUUID();
  const origin = 'https://shop.example.invalid';
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'synthetic-v3-http', alg: 'ES256', use: 'sig' };
  const created: { idempotencyKey: string | null; params: URLSearchParams; sessionId: string }[] = [];
  const sessions = new Map<string, Record<string, unknown>>();
  let seq = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.stripe.com' && url.pathname === '/v1/account') return Response.json({ object: 'account', id: 'acct_platform' });
    if (url.href === issuer + '/jwks') return Response.json({ keys: [jwk] });
    expect(url.origin).toBe('https://api.stripe.com');
    if (url.pathname === '/v2/core/account_links') return Response.json(stripeV2Link());
    if (url.pathname === '/v1/checkout/sessions' && init?.method === 'POST') {
      const params = new URLSearchParams(String(init.body));
      const expiresAt = Number(params.get('expires_at'));
      let amountTotal = 0;
      for (let i = 0; params.has(`line_items[${i}][price_data][unit_amount]`); i++) {
        amountTotal += Number(params.get(`line_items[${i}][price_data][unit_amount]`));
      }
      const sessionId = `cs_test_${++seq}`;
      const body = {
        object: 'checkout.session', id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}`,
        status: 'open', payment_status: 'unpaid', amount_total: amountTotal, currency: 'usd',
        created: expiresAt - 1860, expires_at: expiresAt, livemode: false, payment_intent: null,
        payment_method_types: ['card'],
        metadata: { dinkus_attempt: params.get('metadata[dinkus_attempt]'), dinkus_binding: params.get('metadata[dinkus_binding]'), dinkus_site: params.get('metadata[dinkus_site]') },
      };
      created.push({ idempotencyKey: new Headers(init.headers).get('idempotency-key'), params, sessionId });
      sessions.set(sessionId, body);
      return Response.json(body);
    }
    if (url.pathname.startsWith('/v1/checkout/sessions/')) {
      const id = url.pathname.slice('/v1/checkout/sessions/'.length);
      const body = sessions.get(id);
      if (body) return Response.json(body);
    }
    return Response.json(stripeV2Account('acct_fixture', true));
  });
  const configured = { ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: audience, ACCOUNT_JWKS_URL: issuer + '/jwks' };
  const pass = (scope: string, claims: Record<string, unknown> = {}) => new SignJWT({ site_id: site, scope, ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'synthetic-v3-http' }).setIssuer(issuer).setAudience(audience)
    .setSubject('synthetic-merchant').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const call = async (path: string, token: string, body?: unknown) => worker.fetch(new Request('https://payments.example.invalid' + path, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-dinkus-site': site }, body: body === undefined ? undefined : JSON.stringify(body),
  }), configured);
  const connected = await (await call('/v1/connect', await pass('payments:admin'), { country: 'GB' })).json<{ state: string; bindingRef: string }>();
  expect(connected.state).toBe('ready');
  const checkoutToken = await pass('payments:checkout', { site_origin: origin });

  // 1. New v3 checkout with a $0 discounted item sends all 3 Stripe lines including unit_amount=0.
  const usd = (minor: string) => ({ currency: 'USD' as const, minor });
  const promo = {
    attemptId: 'attempt-http-v3-promo', bindingRef: connected.bindingRef,
    lines: [
      { catalogItemId: 'shirt', quantity: 1, name: 'Shirt', unitPrice: usd('2000') },
      { catalogItemId: 'stickers', quantity: 2, name: 'Sticker Pack', unitPrice: usd('500'), options: 'Finish: Matte' },
    ],
    total: usd('2500'),
    pricing: {
      schema: 'dinkuskit.commerce.checkout-pricing/v1' as const,
      merchandiseSubtotal: usd('3000'), couponDiscount: usd('1000'), netMerchandise: usd('2000'),
      shipping: { configurationId: 'ship-1', revision: 1, mode: 'flat' as const, charge: usd('500') },
      finalTotal: usd('2500'),
      lines: [
        { catalogItemId: 'shirt', quantity: 1, unitPrice: usd('2000'), lineSubtotal: usd('2000'), discount: usd('0'), netAmount: usd('2000') },
        { catalogItemId: 'stickers', quantity: 2, unitPrice: usd('500'), lineSubtotal: usd('1000'), discount: usd('1000'), netAmount: usd('0') },
      ],
    },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ['card'] as const,
  };
  const promoResp = await call('/v1/checkout/session', checkoutToken, promo);
  expect(promoResp.status).toBe(200);
  expect(await promoResp.json()).toMatchObject({ outcome: 'open' });
  expect([0, 1, 2].map(i => [
    created[0].params.get(`line_items[${i}][price_data][product_data][name]`),
    created[0].params.get(`line_items[${i}][price_data][unit_amount]`),
  ])).toEqual([['Shirt', '2000'], ['Sticker Pack × 2', '0'], ['Shipping', '500']]);
  expect(created[0].params.get('line_items[1][price_data][product_data][description]')).toBe('Finish: Matte');
  expect(created[0].params.has('line_items[3][quantity]')).toBe(false);

  // 2. New v3 checkout with 99 paid + 1 $0 + shipping (101 mapped items) returns HTTP 409 stripe_line_item_limit before Stripe or storage.
  const oversized = ninetyNinePaidOneFreePlusShipping('attempt-http-v3-over-limit', connected.bindingRef);
  const rejected = await call('/v1/checkout/session', checkoutToken, oversized);
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toEqual({ error: 'stripe_line_item_limit' });
  expect(created).toHaveLength(1);
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(['test', site]));
  const storedOversized = await runInDurableObject(stub, instance =>
    instance.ctx.storage.sql.exec('SELECT attempt_id FROM checkout_attempts WHERE attempt_id=?', oversized.attemptId).toArray());
  expect(storedOversized).toHaveLength(0);

  // 3. Pre-upgrade v2 attempt with 99 paid + 1 $0 + shipping (100 v2 Stripe items) succeeds through BOTH HTTP /session retry and /lookup.
  const preUpgradeV2 = ninetyNinePaidOneFreePlusShipping('attempt-http-v2-pre-upgrade', connected.bindingRef);
  const v2ChargeLines = [
    ...preUpgradeV2.lines.slice(1).map(l => ({ quantity: 1 as const, amountMinor: '200', name: l.name })),
    { quantity: 1 as const, amountMinor: '100', name: 'Shipping', description: 'Flat shipping' },
  ];
  const nowMs = Date.now();
  await runInDurableObject(stub, instance => {
    instance.ctx.storage.sql.exec(
      'INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)',
      preUpgradeV2.attemptId,
      JSON.stringify({
        attemptId: preUpgradeV2.attemptId, bindingRef: connected.bindingRef, stripeAccountId: 'acct_fixture', mode: 'test', siteId: site,
        requestFingerprint: requestFingerprint(preUpgradeV2), lines: preUpgradeV2.lines, amountMinor: '19900', currency: 'USD',
        claimedAtMs: nowMs, requestedExpiresAtSeconds: Math.floor(nowMs / 1000) + 1860,
        providerCreatedAtSeconds: null, providerExpiresAtSeconds: null, idempotencyKey: `dinkus-checkout:${preUpgradeV2.attemptId}`,
        successUrl: `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${origin}/checkout`,
        stripeSessionId: null, redirectUrl: null, policyKind: 'current-bounded-1800-1860', checkoutText: 'test-card-v1',
        pricing: preUpgradeV2.pricing, mappingVersion: 'stripe-whole-line-v2', chargeLines: v2ChargeLines,
      }),
    );
  });
  const v2Retry = await call('/v1/checkout/session', checkoutToken, preUpgradeV2);
  expect(v2Retry.status).toBe(200);
  expect(await v2Retry.json()).toMatchObject({ outcome: 'open', attemptId: preUpgradeV2.attemptId });
  expect(created).toHaveLength(2);
  expect(created[1].idempotencyKey).toBe(`dinkus-checkout:${preUpgradeV2.attemptId}`);
  expect(created[1].params.get('line_items[0][price_data][product_data][name]')).toBe('Item 1');
  expect(created[1].params.get('line_items[99][price_data][product_data][name]')).toBe('Shipping');
  expect(created[1].params.has('line_items[100][quantity]')).toBe(false);
  const v2Lookup = await call('/v1/checkout/lookup', checkoutToken, preUpgradeV2);
  expect(v2Lookup.status).toBe(200);
  expect(await v2Lookup.json()).toMatchObject({ outcome: 'open', attemptId: preUpgradeV2.attemptId });

  // 4. Pre-upgrade v1 attempt (quantity wording + omitted $0 line) also succeeds through BOTH HTTP /session retry and /lookup.
  const preUpgradeV1 = {
    attemptId: 'attempt-http-v1-pre-upgrade', bindingRef: connected.bindingRef,
    lines: [
      { catalogItemId: 'hat', quantity: 2, name: 'Hat', unitPrice: usd('600') },
      { catalogItemId: 'gift', quantity: 1, name: 'Gift', unitPrice: usd('300') },
    ],
    total: usd('1200'),
    pricing: {
      schema: 'dinkuskit.commerce.checkout-pricing/v1' as const,
      merchandiseSubtotal: usd('1500'), couponDiscount: usd('300'), netMerchandise: usd('1200'),
      shipping: { configurationId: 'ship-1', revision: 1, mode: 'free' as const, charge: usd('0') },
      finalTotal: usd('1200'),
      lines: [
        { catalogItemId: 'hat', quantity: 2, unitPrice: usd('600'), lineSubtotal: usd('1200'), discount: usd('0'), netAmount: usd('1200') },
        { catalogItemId: 'gift', quantity: 1, unitPrice: usd('300'), lineSubtotal: usd('300'), discount: usd('300'), netAmount: usd('0') },
      ],
    },
    paymentWindow: { minSeconds: 1800 as const, maxSeconds: 1860 as const },
    paymentMethods: ['card'] as const,
  };
  await runInDurableObject(stub, instance => {
    instance.ctx.storage.sql.exec(
      'INSERT INTO checkout_attempts (attempt_id,value) VALUES (?,?)',
      preUpgradeV1.attemptId,
      JSON.stringify({
        attemptId: preUpgradeV1.attemptId, bindingRef: connected.bindingRef, stripeAccountId: 'acct_fixture', mode: 'test', siteId: site,
        requestFingerprint: requestFingerprint(preUpgradeV1), lines: preUpgradeV1.lines, amountMinor: '1200', currency: 'USD',
        claimedAtMs: nowMs, requestedExpiresAtSeconds: Math.floor(nowMs / 1000) + 1860,
        providerCreatedAtSeconds: null, providerExpiresAtSeconds: null, idempotencyKey: `dinkus-checkout:${preUpgradeV1.attemptId}`,
        successUrl: `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${origin}/checkout`,
        stripeSessionId: null, redirectUrl: null, policyKind: 'current-bounded-1800-1860', checkoutText: 'test-card-v1',
        pricing: preUpgradeV1.pricing, mappingVersion: 'stripe-whole-line-v1',
        chargeLines: [{ quantity: 1, amountMinor: '1200', name: 'Hat (quantity 2)', description: 'Original catalog quantity: 2' }],
      }),
    );
  });
  const v1Retry = await call('/v1/checkout/session', checkoutToken, preUpgradeV1);
  expect(v1Retry.status).toBe(200);
  expect(await v1Retry.json()).toMatchObject({ outcome: 'open', attemptId: preUpgradeV1.attemptId });
  expect(created).toHaveLength(3);
  expect(created[2].idempotencyKey).toBe(`dinkus-checkout:${preUpgradeV1.attemptId}`);
  expect(created[2].params.get('line_items[0][price_data][product_data][name]')).toBe('Hat (quantity 2)');
  expect(created[2].params.get('line_items[0][price_data][product_data][description]')).toBe('Original catalog quantity: 2');
  expect(created[2].params.has('line_items[1][quantity]')).toBe(false);
  const v1Lookup = await call('/v1/checkout/lookup', checkoutToken, preUpgradeV1);
  expect(v1Lookup.status).toBe(200);
  expect(await v1Lookup.json()).toMatchObject({ outcome: 'open', attemptId: preUpgradeV1.attemptId });
});

test('Authorize.net HTTP checkout and lookup accept 99 paid lines plus a zero-dollar item plus shipping without hitting Stripe item limits', async () => {
  const issuer = 'https://accounts.example.invalid';
  const audience = 'payments-runtime-anet-http';
  const site = crypto.randomUUID();
  const origin = 'https://shop.example.invalid';
  const bindingRef = 'binding_anet_http';
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'synthetic-anet-http', alg: 'ES256', use: 'sig' };
  const anetCalls: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === issuer + '/jwks') return Response.json({ keys: [jwk] });
    if (url.href === 'https://apitest.authorize.net/xml/v1/request.api') {
      const body = input instanceof Request ? await input.text() : String(init?.body ?? '');
      anetCalls.push(JSON.parse(body) as Record<string, unknown>);
      return Response.json({ messages: { resultCode: 'Ok' }, token: 'anet-hosted-token' });
    }
    return new Response('unexpected', { status: 404 });
  });
  const stub = env.PAYMENT_CONNECTIONS.getByName(JSON.stringify(['test', site]));
  await runInDurableObject(stub, instance => {
    const object = instance as unknown as {
      env: Record<string, unknown>;
      ctx: { storage: { sql: { exec: (q: string, ...b: unknown[]) => void } } };
    };
    object.env.PAYMENT_PROVIDER = 'authorize_net';
    object.ctx.storage.sql.exec('INSERT INTO connection_state (id,value) VALUES (1,?)', JSON.stringify({
      bindingRef, owner: { accountId: JSON.stringify([issuer, 'synthetic-merchant']), siteId: site }, mode: 'test',
      providerId: 'authorize_net', startedAt: Date.now(), stripeAccountId: null, authorizeNetMerchantId: 'synthetic-merchant',
    }));
  });
  const configured = {
    ...env,
    ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: audience, ACCOUNT_JWKS_URL: issuer + '/jwks',
    PAYMENT_PROVIDER: 'authorize_net',
  };
  const checkoutToken = await new SignJWT({ site_id: site, scope: 'payments:checkout', site_origin: origin })
    .setProtectedHeader({ alg: 'ES256', kid: 'synthetic-anet-http' }).setIssuer(issuer).setAudience(audience)
    .setSubject('synthetic-merchant').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const call = (path: string, body: unknown) => worker.fetch(new Request('https://payments.example.invalid' + path, {
    method: 'POST', headers: { authorization: `Bearer ${checkoutToken}`, 'x-dinkus-site': site }, body: JSON.stringify(body),
  }), configured);
  try {
    const payment = ninetyNinePaidOneFreePlusShipping('anet-99', bindingRef);
    const created = await call('/v1/checkout/session', payment);
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ outcome: 'open', attemptId: payment.attemptId, total: { currency: 'USD', minor: '19900' } });
    expect(anetCalls).toHaveLength(1);
    const looked = await call('/v1/checkout/lookup', payment);
    expect(looked.status).toBe(200);
    expect(await looked.json()).toEqual({ outcome: 'unknown' });
  } finally {
    await runInDurableObject(stub, instance => {
      (instance as unknown as { env: Record<string, unknown> }).env.PAYMENT_PROVIDER = 'stripe';
    });
  }
});
