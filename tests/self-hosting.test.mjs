import assert from 'node:assert/strict';
import test from 'node:test';
import Stripe from 'stripe';
import { generateKeyPair, SignJWT } from 'jose';
import { assertIdentityConfiguration, createAccountAuthenticator } from '../src/hosted/auth.ts';
import { createStripeDirectOnboarding } from '../src/stripe/direct.ts';
import { createStripeCheckout } from '../src/stripe/checkout.ts';
import { createStripeWebhookVerifier, createWebhookHandler } from '../src/checkout/webhook.ts';
import { createConnectionService } from '../src/hosted/connection.ts';

// Synthetic fixtures: assembled from fragments so static secret scanners do
// not treat them as real credentials. Runtime values are unchanged.
const TEST_STRIPE_KEY = ['sk', 'test', 'synthetic', 'fixture'].join('_');
const WEBHOOK_SECRET_FIXTURE = ['whsec', 'synthetic', 'fixture'].join('_');
const CREDENTIALED_URL = 'https://' + ['user', 'pass'].join(':') + '@pass.example.invalid';

const CUSTOM_ISSUER = 'https://pass.example.invalid';
const CUSTOM_JWKS = 'https://pass.example.invalid/.well-known/jwks.json';
const HOSTED_ISSUER = 'https://dinkuskit.com/account';
const HOSTED_JWKS = 'https://dinkuskit.com/account/.well-known/jwks.json';

test('identity configuration requires HTTPS issuer and JWKS URLs and a non-empty audience', () => {
  assert.doesNotThrow(() => assertIdentityConfiguration({ issuer: CUSTOM_ISSUER, audience: 'self-host-payments', jwksUrl: CUSTOM_JWKS }));
  for (const bad of [
    { issuer: 'http://pass.example.invalid', audience: 'a', jwksUrl: CUSTOM_JWKS },
    { issuer: CUSTOM_ISSUER, audience: 'a', jwksUrl: 'http://pass.example.invalid/jwks' },
    { issuer: 'not a url', audience: 'a', jwksUrl: CUSTOM_JWKS },
    { issuer: CUSTOM_ISSUER, audience: 'a', jwksUrl: 'not a url' },
    { issuer: CREDENTIALED_URL, audience: 'a', jwksUrl: CUSTOM_JWKS },
    { issuer: CUSTOM_ISSUER, audience: 'a', jwksUrl: 'https://pass.example.invalid/jwks#frag' },
    { issuer: '', audience: 'a', jwksUrl: CUSTOM_JWKS },
    { issuer: CUSTOM_ISSUER, audience: '', jwksUrl: CUSTOM_JWKS },
    { issuer: CUSTOM_ISSUER, audience: 'a', jwksUrl: '' },
  ]) {
    assert.throws(() => assertIdentityConfiguration(bad), /invalid_identity_configuration/, JSON.stringify(bad));
  }
  assert.throws(() => createAccountAuthenticator({ issuer: 'http://pass.example.invalid', audience: 'a', jwksUrl: CUSTOM_JWKS }), /invalid_identity_configuration/);
  assert.throws(() => createAccountAuthenticator({ issuer: 'garbage', audience: 'a', jwksUrl: CUSTOM_JWKS }), /invalid_identity_configuration/);
});

test('a self-hosted pass service issuer verifies its passes and rejects the hosted issuer', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const verify = createAccountAuthenticator({ issuer: CUSTOM_ISSUER, audience: 'self-host-payments', jwksUrl: CUSTOM_JWKS }, async () => publicKey);
  const issue = (issuer, key = privateKey) => new SignJWT({ site_id: 'site-a', scope: 'payments:admin' })
    .setProtectedHeader({ alg: 'ES256' }).setIssuer(issuer).setAudience('self-host-payments').setSubject('owner-a')
    .setIssuedAt().setExpirationTime('5m').sign(key);
  const request = token => new Request('https://payments.example.invalid/v1/status', { headers: { authorization: `Bearer ${token}`, 'x-dinkus-site': 'site-a' } });
  assert.deepEqual(await verify(request(await issue(CUSTOM_ISSUER)), 'payments:admin'),
    { accountId: JSON.stringify([CUSTOM_ISSUER, 'owner-a']), siteId: 'site-a' });
  // The default hosted issuer is never trusted under the self-hosted configuration.
  await assert.rejects(verify(request(await issue(HOSTED_ISSUER)), 'payments:admin'), /JWT|unauthorized|claim/i);
  const other = await generateKeyPair('ES256');
  await assert.rejects(verify(request(await issue(CUSTOM_ISSUER, other.privateKey)), 'payments:admin'));
});

function directHttp(bodyFor) {
  return Stripe.createFetchHttpClient(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const found = bodyFor(path, init);
    if (!found) return new Response(JSON.stringify({ error: { message: 'missing fixture' } }), { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(found), { headers: { 'content-type': 'application/json' } });
  });
}

test('direct onboarding binds the secret key account without Connect platform creation', async () => {
  const calls = [];
  const provider = createStripeDirectOnboarding({
    apiKey: TEST_STRIPE_KEY,
    mode: 'test',
    httpClient: directHttp(path => {
      calls.push(path);
      if (path === '/v1/account') return { object: 'account', id: 'acct_direct' };
      if (path === '/v1/accounts/acct_direct') return {
        object: 'account', id: 'acct_direct', charges_enabled: true, payouts_enabled: true,
        details_submitted: true, capabilities: { card_payments: 'active' },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      };
      return null;
    }),
  });
  assert.equal(await provider.createAccount('stripe_any-binding', undefined), 'acct_direct');
  assert.deepEqual(await provider.accountStatus('acct_direct'), { id: 'acct_direct', ready: true, actionRequired: false });
  assert.equal(calls.includes('/v2/core/accounts'), false);
  assert.equal(calls.includes('/v2/core/account_links'), false);
  await assert.rejects(provider.createLink('acct_direct'), /stripe_direct/);
});

test('direct onboarding never reports ready without charges and payouts enabled', async () => {
  const provider = createStripeDirectOnboarding({
    apiKey: TEST_STRIPE_KEY,
    mode: 'test',
    httpClient: directHttp(path => {
      if (path === '/v1/account') return { object: 'account', id: 'acct_direct' };
      if (path === '/v1/accounts/acct_direct') return {
        object: 'account', id: 'acct_direct', charges_enabled: false, payouts_enabled: false,
        details_submitted: false, capabilities: { card_payments: 'pending' },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      };
      return null;
    }),
  });
  assert.deepEqual(await provider.accountStatus('acct_direct'), { id: 'acct_direct', ready: false, actionRequired: false });
});

test('direct checkout sends no Stripe-Account header; connect checkout still does', async () => {
  const headersSeen = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/v1/account') {
      return new Response(JSON.stringify({ object: 'account', id: 'acct_direct' }), { headers: { 'content-type': 'application/json' } });
    }
    headersSeen.push(new Headers(init.headers).get('stripe-account'));
    return new Response(JSON.stringify({
      object: 'checkout.session', id: 'cs_fixture', url: 'https://checkout.stripe.com/c/pay/cs_fixture',
      status: 'open', payment_status: 'unpaid', amount_total: 1200, currency: 'usd',
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: {}, payment_method_types: ['card'],
    }), { headers: { 'content-type': 'application/json' } });
  });
  const input = {
    attemptId: 'attempt-one', bindingRef: 'bind-one', siteId: 'site-a', stripeAccountId: 'acct_direct',
    lines: [{ catalogItemId: 'sku-1', quantity: 1, name: 'Hat', unitPrice: { currency: 'USD', minor: '1200' } }],
    total: { currency: 'USD', minor: '1200' }, expiresAtSeconds: 1800001860,
    successUrl: 'https://store.example.invalid/checkout/return', cancelUrl: 'https://store.example.invalid/checkout',
    idempotencyKey: 'dinkus-checkout:attempt-one',
  };
  await createStripeCheckout({ apiKey: TEST_STRIPE_KEY, mode: 'test', httpClient, direct: true }).createSession(input);
  assert.equal(headersSeen[0], null);
  await createStripeCheckout({ apiKey: TEST_STRIPE_KEY, mode: 'test', httpClient }).createSession({ ...input, attemptId: 'attempt-two', idempotencyKey: 'dinkus-checkout:attempt-two' });
  assert.equal(headersSeen[1], 'acct_direct');
});

const secret = WEBHOOK_SECRET_FIXTURE;
const record = {
  attemptId: 'attempt-one', bindingRef: 'bind-one', stripeAccountId: 'acct_direct', mode: 'test', siteId: 'site-a',
  requestFingerprint: '{}', amountMinor: '1200', currency: 'USD', claimedAtMs: 1, createdAtSeconds: 10,
  expiresAtSeconds: 1810, idempotencyKey: 'dinkus-checkout:attempt-one', stripeSessionId: 'cs_one',
  redirectUrl: 'https://checkout.stripe.com/c/pay/cs_one',
};
function directEventBody() {
  // No `account` field: Stripe sends none for events on the key's own account.
  return JSON.stringify({
    id: 'evt_direct', object: 'event', type: 'checkout.session.completed', livemode: false,
    data: { object: { object: 'checkout.session', id: 'cs_one', livemode: false,
      metadata: { dinkus_attempt: 'attempt-one', dinkus_binding: 'bind-one', dinkus_site: 'site-a' } } },
  });
}

test('direct webhook handling accepts an own-account event without an account field', async () => {
  const verifier = createStripeWebhookVerifier({ apiKey: TEST_STRIPE_KEY, webhookSecret: secret });
  const body = directEventBody();
  const payload = new TextEncoder().encode(body);
  const signature = Stripe.webhooks.generateTestHeaderString({ payload: body, secret });
  const wakes = [];
  await createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => record,
    retrieveAndMatch: async () => {},
    wake: { async wake(context) { wakes.push(context); } },
    mode: 'test',
    direct: true,
  })(payload, signature, null);
  assert.equal(wakes.length, 1);
  // The same event stays refused in connect (hosted) mode, where `account` must be signed.
  await assert.rejects(createWebhookHandler({
    verify: (bytes, header) => verifier.verify(bytes, header),
    readAttempt: () => record,
    retrieveAndMatch: async () => {},
    wake: { async wake() {} },
    mode: 'test',
  })(payload, signature, null), /account_unsigned/);
});

test('P1: direct accountStatus rejects a different connected account before reporting ready', async () => {
  const calls = [];
  const provider = createStripeDirectOnboarding({
    apiKey: TEST_STRIPE_KEY,
    mode: 'test',
    httpClient: directHttp(path => {
      calls.push(path);
      if (path === '/v1/account') return { object: 'account', id: 'acct_P' };
      if (path === '/v1/accounts/acct_A') return {
        object: 'account', id: 'acct_A', charges_enabled: true, payouts_enabled: true,
        details_submitted: true, capabilities: { card_payments: 'active' },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      };
      return null;
    }),
  });
  await assert.rejects(provider.accountStatus('acct_A'), /stripe_account_binding_mismatch/);
  assert.ok(calls.includes('/v1/account'));
  assert.equal(calls.includes('/v1/accounts/acct_A'), false);
});

test('P1: direct checkout rejects mismatched stored acct_A before any session create/read I/O', async () => {
  const calls = [];
  const httpClient = Stripe.createFetchHttpClient(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${path}`);
    if (path === '/v1/account') {
      return new Response(JSON.stringify({ object: 'account', id: 'acct_P' }), { headers: { 'content-type': 'application/json' } });
    }
    if (path === '/v1/checkout/sessions') {
      return new Response(JSON.stringify({
        object: 'checkout.session', id: 'cs_fixture', url: 'https://checkout.stripe.com/c/pay/cs_fixture',
        status: 'open', payment_status: 'unpaid', amount_total: 1200, currency: 'usd',
        created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
        metadata: {}, payment_method_types: ['card'],
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (path.startsWith('/v1/checkout/sessions/')) {
      return new Response(JSON.stringify({
        object: 'checkout.session', id: 'cs_fixture', url: 'https://checkout.stripe.com/c/pay/cs_fixture',
        status: 'open', payment_status: 'unpaid', amount_total: 1200, currency: 'usd',
        created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
        metadata: {}, payment_method_types: ['card'],
      }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { message: 'missing fixture' } }), { status: 404, headers: { 'content-type': 'application/json' } });
  });
  const input = {
    attemptId: 'attempt-mismatch', bindingRef: 'bind-mismatch', siteId: 'site-a', stripeAccountId: 'acct_A',
    lines: [{ catalogItemId: 'sku-1', quantity: 1, name: 'Hat', unitPrice: { currency: 'USD', minor: '1200' } }],
    total: { currency: 'USD', minor: '1200' }, expiresAtSeconds: 1800001860,
    successUrl: 'https://store.example.invalid/checkout/return', cancelUrl: 'https://store.example.invalid/checkout',
    idempotencyKey: 'dinkus-checkout:attempt-mismatch',
  };
  const checkout = createStripeCheckout({ apiKey: TEST_STRIPE_KEY, mode: 'test', httpClient, direct: true });
  await assert.rejects(checkout.createSession(input), /stripe_account_binding_mismatch/);
  await assert.rejects(checkout.retrieveSession('cs_fixture', 'acct_A'), /stripe_account_binding_mismatch/);
  await assert.rejects(checkout.retrievePaymentIntent('pi_fixture', 'acct_A'), /stripe_account_binding_mismatch/);
  assert.deepEqual(calls.filter(entry => entry.includes('/v1/checkout/sessions') || entry.includes('/v1/payment_intents')), []);
  assert.ok(calls.some(entry => entry.includes('/v1/account')));
});

test('P1: direct checkout with matching acct_P succeeds normally', async () => {
  const httpClient = directHttp(path => {
    if (path === '/v1/account') return { object: 'account', id: 'acct_P' };
    if (path === '/v1/checkout/sessions') return {
      object: 'checkout.session', id: 'cs_fixture', url: 'https://checkout.stripe.com/c/pay/cs_fixture',
      status: 'open', payment_status: 'unpaid', amount_total: 1200, currency: 'usd',
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: {}, payment_method_types: ['card'],
    };
    if (path === '/v1/checkout/sessions/cs_fixture') return {
      object: 'checkout.session', id: 'cs_fixture', url: 'https://checkout.stripe.com/c/pay/cs_fixture',
      status: 'open', payment_status: 'unpaid', amount_total: 1200, currency: 'usd',
      created: 1800000000, expires_at: 1800001860, livemode: false, payment_intent: null,
      metadata: {}, payment_method_types: ['card'],
    };
    return null;
  });
  const input = {
    attemptId: 'attempt-match', bindingRef: 'bind-match', siteId: 'site-a', stripeAccountId: 'acct_P',
    lines: [{ catalogItemId: 'sku-1', quantity: 1, name: 'Hat', unitPrice: { currency: 'USD', minor: '1200' } }],
    total: { currency: 'USD', minor: '1200' }, expiresAtSeconds: 1800001860,
    successUrl: 'https://store.example.invalid/checkout/return', cancelUrl: 'https://store.example.invalid/checkout',
    idempotencyKey: 'dinkus-checkout:attempt-match',
  };
  const checkout = createStripeCheckout({ apiKey: TEST_STRIPE_KEY, mode: 'test', httpClient, direct: true });
  const session = await checkout.createSession(input);
  assert.equal(session.id, 'cs_fixture');
  const retrieved = await checkout.retrieveSession('cs_fixture', 'acct_P');
  assert.equal(retrieved.id, 'cs_fixture');
});

test('P1: connection service preserves stored acct_A when direct key owns acct_P', async () => {
  const principal = { accountId: JSON.stringify(['https://pass.example.invalid', 'owner-a']), siteId: 'site-a' };
  let stored = {
    bindingRef: 'stripe_bind-a', owner: { ...principal }, mode: 'test', startedAt: 1,
    stripeAccountId: 'acct_A', authorizeNetMerchantId: null, providerId: 'stripe',
  };
  const store = { transaction: fn => fn({ read: () => stored, write: value => { stored = value; } }) };
  const provider = createStripeDirectOnboarding({
    apiKey: TEST_STRIPE_KEY,
    mode: 'test',
    httpClient: directHttp(path => {
      if (path === '/v1/account') return { object: 'account', id: 'acct_P' };
      if (path === '/v1/accounts/acct_A') return {
        object: 'account', id: 'acct_A', charges_enabled: true, payouts_enabled: true,
        details_submitted: true, capabilities: { card_payments: 'active' },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      };
      return null;
    }),
  });
  const service = createConnectionService({ store, provider, mode: 'test', providerId: 'stripe', direct: true });
  const status = await service.status(principal);
  assert.notEqual(status.state, 'ready');
  assert.equal(status.state, 'checking');
  assert.equal(stored.stripeAccountId, 'acct_A');
  const created = await service.connect(principal);
  assert.equal(created.state, 'checking');
  assert.equal(stored.stripeAccountId, 'acct_A');
  assert.equal(await service.checkoutBinding(principal, 'stripe_bind-a'), null);
});

test('P2: direct connect preserves action_required without calling Connect link creation', async () => {
  const principal = { accountId: JSON.stringify(['https://pass.example.invalid', 'owner-a']), siteId: 'site-a' };
  let stored = {
    bindingRef: 'stripe_bind-p', owner: { ...principal }, mode: 'test', startedAt: 1,
    stripeAccountId: 'acct_P', authorizeNetMerchantId: null, providerId: 'stripe',
  };
  const store = { transaction: fn => fn({ read: () => stored, write: value => { stored = value; } }) };
  let linkCalls = 0;
  const provider = createStripeDirectOnboarding({
    apiKey: TEST_STRIPE_KEY,
    mode: 'test',
    httpClient: directHttp(path => {
      if (path === '/v1/account') return { object: 'account', id: 'acct_P' };
      if (path === '/v1/accounts/acct_P') return {
        object: 'account', id: 'acct_P', charges_enabled: true, payouts_enabled: false,
        details_submitted: false, capabilities: { card_payments: 'pending' },
        requirements: { currently_due: ['outstanding'], past_due: [], disabled_reason: null },
      };
      if (path.startsWith('/v2/core/')) { linkCalls += 1; return null; }
      return null;
    }),
  });
  const counting = {
    ...provider,
    async createLink(accountId) { linkCalls += 1; return provider.createLink(accountId); },
  };
  const service = createConnectionService({ store, provider: counting, mode: 'test', providerId: 'stripe', direct: true });
  const status = await service.status(principal);
  assert.equal(status.state, 'action_required');
  const connected = await service.connect(principal);
  assert.equal(connected.state, 'action_required');
  assert.notEqual(connected.state, 'checking');
  assert.equal(linkCalls, 0);
  assert.equal(stored.stripeAccountId, 'acct_P');
});

test('P2: direct setup_required (inactive capabilities) is preserved without Connect link', async () => {
  const principal = { accountId: JSON.stringify(['https://pass.example.invalid', 'owner-a']), siteId: 'site-a' };
  let stored = {
    bindingRef: 'stripe_bind-p2', owner: { ...principal }, mode: 'test', startedAt: 1,
    stripeAccountId: 'acct_P', authorizeNetMerchantId: null, providerId: 'stripe',
  };
  const store = { transaction: fn => fn({ read: () => stored, write: value => { stored = value; } }) };
  let linkCalls = 0;
  const provider = createStripeDirectOnboarding({
    apiKey: TEST_STRIPE_KEY,
    mode: 'test',
    httpClient: directHttp(path => {
      if (path === '/v1/account') return { object: 'account', id: 'acct_P' };
      if (path === '/v1/accounts/acct_P') return {
        object: 'account', id: 'acct_P', charges_enabled: false, payouts_enabled: false,
        details_submitted: false, capabilities: { card_payments: 'pending' },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      };
      if (path.startsWith('/v2/core/')) { linkCalls += 1; return null; }
      return null;
    }),
  });
  const counting = {
    ...provider,
    async createLink(accountId) { linkCalls += 1; return provider.createLink(accountId); },
  };
  const service = createConnectionService({ store, provider: counting, mode: 'test', providerId: 'stripe', direct: true });
  const status = await service.status(principal);
  assert.equal(status.state, 'setup_required');
  const connected = await service.connect(principal);
  assert.equal(connected.state, 'setup_required');
  assert.equal(linkCalls, 0);
});
