import assert from 'node:assert/strict';
import { authorizeNetEndpoints } from '../src/authorize-net/checkout.ts';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { readFile } from 'node:fs/promises';
import { createRegistryConnection, REGISTRY_CONNECT_URL, REGISTRY_FINISH_URL, REGISTRY_ISSUER, REGISTRY_JWKS_URL, REGISTRY_LOOKUP_URL, REGISTRY_SCOPE, STORE_CONNECTION_URL, STORE_KEY_CANCEL_URL, STORE_PASSES_URL } from '../src/registry/connection.ts';
import { ACCEPTED_INSTALLED_PLUGIN_IDS } from '../src/registry/identity.ts';
import { PRODUCTION_STATUS_ENDPOINT } from '../src/plugin.ts';

function memory() {
  const values = new Map(); let revision = 0;
  const access = prefix => ({
    async get(key) { return values.get(prefix + key)?.value ?? null; },
    async getVersioned(key) { return values.get(prefix + key) ?? null; },
    async set(key, value) { values.set(prefix + key, { value: structuredClone(value), revision: String(++revision) }); },
    async compareAndSet(key, expected, value) {
      if ((values.get(prefix + key)?.revision ?? null) !== expected) return { applied: false };
      values.set(prefix + key, { value: structuredClone(value), revision: String(++revision) }); return { applied: true };
    },
    async compareAndDelete(key, expected) {
      if (values.get(prefix + key)?.revision !== expected) return { applied: false };
      values.delete(prefix + key); return { applied: true };
    },
  });
  return { kv: access('kv:'), settings: access('secret:'), values };
}
const json = (body, status = 200) => Response.json(body, { status });
const KEY = `dk_store_${'S'.repeat(43)}`;
// The plugin's own store key, as the Connect setting holds it.
const sessionKey = async store => { const raw = await store.settings.get('registry_session'); return raw ? JSON.parse(raw).storeKey : undefined; };
async function fixture({ testOnly, installedPluginId, pluginId, endpoint = { status: 'https://payments-proof.invalid/v1/status' }, storeKey = KEY } = {}) {
  const store = memory();
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'ES256' };
  const expectedPluginId = installedPluginId === 'dinkus-payments-beta' || pluginId === 'dinkus-payments-beta'
    ? 'r_sffx6l4z6mpqliki'
    : (installedPluginId ?? (pluginId === 'dinkus-payments' ? 'r_3brsc2on3bu673rn' : pluginId) ?? 'r_3brsc2on3bu673rn');
  const f = { storeKey, connectRefusal: null, now: 1_800_000_000_000, starts: 0, exchanges: 0, statuses: 0, approved: false, siteId: 'site', subject: 'org', error: null, calls: [], gate: null, claims: {}, setupReply: { state: 'setup_required', mode: 'test', bindingRef: 'synthetic-binding', url: 'https://connect.stripe.com/setup/synthetic', expiresAt: 1_800_000_300_000 }, setupStatus: 200, passes: 0, diagnosticScopes: [], passError: null, passClaims: {}, slept: [], joinable: false, finishRefusal: null, finishes: 0, shared: null, connectionPasses: 0, cancels: [], statusReply: { state: 'disconnected', mode: 'test', bindingRef: 'synthetic-binding' } };
  const connection = createRegistryConnection({
    ...store,
    config: { endpoint, testOnly, ...(installedPluginId ? { installedPluginId } : {}) },
    ...(pluginId ? { plugin: { id: pluginId } } : {}),
    site: { url: testOnly?.storeOrigin ?? 'https://shop.example' },
    now: () => f.now,
    sleep: async ms => { f.slept.push(ms); f.now += ms; },
    http: { async fetch(url, init) {
      assert.equal(init.redirect, 'manual'); f.calls.push({ url, init });
      // Approve once (store-connect-approve-once-125): DinkusKit.com's answers, faked.
      if (url === REGISTRY_LOOKUP_URL) {
        const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['callback_uri', 'client_id', 'protocol_version', 'service', 'site_origin']);
        return json({ finish_setup: f.joinable });
      }
      if (url === REGISTRY_FINISH_URL) {
        f.finishes++; const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['client_id', 'code_verifier', 'connection_id']);
        assert.equal(Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.code_verifier))).toString('base64url'), f.challenge);
        // DinkusKit.com reads the receipt from the store's proof route before it approves.
        // That read is the proof route's own request, so the meter leaves it out.
        f.paused = true; try { f.receiptSeen = await connection.receipt(body.connection_id); if (f.duringFinish) await f.duringFinish(); } finally { f.paused = false; }
        if (f.finishThrow) throw new Error('connection reset');
        if (f.finishRefusal) return json({ error: f.finishRefusal }, 409);
        f.approved = true;
        const token = await new SignJWT({ site_id: f.siteId, scope: REGISTRY_SCOPE, ...f.claims })
          .setProtectedHeader({ alg: 'ES256', kid: 'test-key' }).setIssuer(REGISTRY_ISSUER).setAudience('dinkus-payments')
          .setSubject(f.subject).setIssuedAt(Math.floor(f.now / 1000)).setExpirationTime(Math.floor(f.now / 1000) + 300).sign(privateKey);
        return json({ access_token: token, token_type: 'Bearer', site_id: f.siteId, expires_in: 300, store_key: f.storeKey });
      }
      if (url === STORE_PASSES_URL && JSON.parse(init.body).scope === 'store:connection') {
        f.connectionPasses++; assert.equal(init.headers.Authorization, `Bearer ${await sessionKey(store)}`);
        assert.deepEqual(JSON.parse(init.body), { site_id: f.siteId, scope: 'store:connection', audience: 'dinkuskit' });
        return f.shared ? json({ access_token: 'connection-pass', token_type: 'Bearer', expires_in: 300 }) : json({ error: 'scope_not_allowed' }, 403);
      }
      if (url === STORE_CONNECTION_URL) {
        assert.equal(init.headers.Authorization, 'Bearer connection-pass');
        return json(f.shared);
      }
      if (url === STORE_KEY_CANCEL_URL) {
        f.cancels.push({ key: init.headers.Authorization, body: JSON.parse(init.body) });
        return json({ cancelled: true });
      }
      if (url === REGISTRY_CONNECT_URL) {
        f.starts++; const body = JSON.parse(init.body);
        if (f.connectGate) await f.connectGate;
        if (f.connectRefusal) return json({ error: f.connectRefusal }, 409);
        assert.equal(body.protocol_version, 2); assert.equal(body.service, 'payments'); assert.equal('site_id' in body, false);
        assert.equal(body.callback_uri, `${testOnly?.storeOrigin ?? 'https://shop.example'}/_emdash/admin/plugins/${expectedPluginId}/status`);
        f.challenge = body.code_challenge;
        return json({ protocol_version: 2, site_id: f.siteId, connection_id: 'c' + f.starts, challenge: 'public-challenge', expires_at: f.now + 600_000, expires_in: 600, interval: 5,
          verification_uri: `${testOnly?.verificationOrigin ?? 'https://dinkuskit.com'}/account/connect?connection_id=c${f.starts}` });
      }
      if (url.endsWith('/token')) {
        f.exchanges++; assert.deepEqual(Object.keys(JSON.parse(init.body)).sort(), ['client_id', 'code_verifier', 'connection_id']);
        assert.equal(Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.parse(init.body).code_verifier))).toString('base64url'), f.challenge);
        if (f.gate) await f.gate;
        if (f.error === 'lost') throw new Error('response_lost');
        if (f.error) return json({ error: f.error }, 400);
        if (!f.approved) return json({ error: 'authorization_pending' }, 400);
        const token = await new SignJWT({ site_id: f.siteId, scope: REGISTRY_SCOPE, ...f.claims })
          .setProtectedHeader({ alg: 'ES256', kid: 'test-key' }).setIssuer(REGISTRY_ISSUER).setAudience('dinkus-payments')
          .setSubject(f.subject).setIssuedAt(Math.floor(f.now / 1000)).setExpirationTime(Math.floor(f.now / 1000) + 300).sign(privateKey);
        return json({ access_token: token, token_type: 'Bearer', site_id: f.siteId, expires_in: 300, ...(f.storeKey === null ? {} : { store_key: f.storeKey }) });
      }
      if (url.endsWith('/jwks.json')) return json({ keys: [jwk] });
      if (url === STORE_PASSES_URL) {
        f.passes++; assert.equal(init.method, 'POST'); assert.equal(init.headers.Authorization, `Bearer ${await sessionKey(store)}`);
        assert.deepEqual(JSON.parse(init.body), { site_id: f.siteId, scope: 'payments:checkout', audience: 'dinkus-payments' });
        if (f.passError) return json({ error: f.passError.error }, f.passError.status);
        const pass = await new SignJWT({ site_id: f.siteId, scope: 'payments:checkout', ...f.passClaims })
          .setProtectedHeader({ alg: 'ES256', kid: 'test-key' }).setIssuer(REGISTRY_ISSUER).setAudience('dinkus-payments')
          .setSubject(f.subject).setIssuedAt(Math.floor(f.now / 1000)).setExpirationTime(Math.floor(f.now / 1000) + 300).sign(privateKey);
        return json({ access_token: pass, token_type: 'Bearer', expires_in: 300 });
      }
      if (url.endsWith('/v1/connect')) return json(f.setupReply, f.setupStatus);
      if (url.endsWith('/v1/connect/diagnostics')) {
        // The hosted route is admin-only: record which pass reached it.
        f.diagnosticScopes.push(JSON.parse(Buffer.from(init.headers.Authorization.split('.')[1], 'base64url')).scope);
        return json({ state: f.statusReply.state, mode: 'test', processorAccountPresent: false, evidence: 'observed', lastFailure: { category: 'unknown', status: 400, at: f.now - 1000 } });
      }
      f.statuses++; assert.equal(init.headers['X-Dinkus-Site'], f.siteId); assert.equal(init.headers['X-Dinkus-Payments-Include'], 'business-country'); assert.match(init.headers.Authorization, /^Bearer /);
      if (f.statusCode) return json({ error: 'unauthorized' }, f.statusCode);
      return json(f.statusReply);
    } },
  });
  f.connect = async () => { assert.equal((await connection.start({ id: 'admin' })).state, 'pending'); f.now += 5000; f.approved = true; return connection.exchange({ id: 'admin' }); };
  return { ...f, f, connection, store };
}

test('actual v2 response freezes raw public receipt; verifier remains only in secret setting', async () => {
  const { f, connection, store } = await fixture();
  assert.equal((await connection.start({ id: 'admin' })).state, 'pending');
  const receipt = await connection.receipt('c1');
  assert.deepEqual(Object.keys(receipt).sort(), ['version','site_id','connection_id','challenge','client_id','service','site_origin','callback_uri','code_challenge','expires_at'].sort());
  assert.equal(receipt.code_challenge, f.challenge);
  const privateState = JSON.parse(await store.settings.get('registry_session'));
  for (const [key, value] of store.values) if (key.startsWith('kv:')) assert.equal(JSON.stringify(value).includes(privateState.verifier), false);
  assert.equal(await connection.receipt('wrong'), null);
});

test('ES256 consent, status and reconnect use fresh tokens with stable canonical authority', async () => {
  const { f, connection } = await fixture();
  assert.equal((await f.connect()).state, 'ready');
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready');
  assert.equal(await connection.receipt('c1'), null);
  // Past the page's 5-minute sign-in, status is still read, with a fresh store pass.
  f.now += 301000;
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready');
  assert.equal((await connection.status({ id: 'other-admin' })).state, 'ready');
  assert.equal((await f.connect()).state, 'ready');
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready');
  // Each new grant reads status once with its own token; every other read trades the store key.
  assert.equal(f.statuses, 6);
  assert.equal(f.passes, 4);
});

test('connection accepts both stable (r_3brsc2on3bu673rn) and beta (r_sffx6l4z6mpqliki) Registry plugin IDs and rejects unknown IDs', async () => {
  assert.deepEqual(ACCEPTED_INSTALLED_PLUGIN_IDS, ['r_3brsc2on3bu673rn', 'r_sffx6l4z6mpqliki']);
  for (const pluginId of ACCEPTED_INSTALLED_PLUGIN_IDS) {
    const { f, connection } = await fixture({ pluginId });
    assert.equal(connection.installedPluginId, pluginId);
    assert.equal(connection.callbackPath, `/_emdash/admin/plugins/${pluginId}/status`);
    assert.equal(connection.proofPath, `/_emdash/api/plugins/${pluginId}/store-proof`);
    assert.equal((await connection.start({ id: 'admin' })).state, 'pending');
    const receipt = await connection.receipt('c1');
    assert.equal(receipt.callback_uri, `https://shop.example/_emdash/admin/plugins/${pluginId}/status`);
    f.now += 5000; f.approved = true;
    assert.equal((await connection.exchange({ id: 'admin' })).state, 'ready');
    assert.equal((await connection.status({ id: 'admin' })).state, 'ready');
  }
  const betaBySlug = await fixture({ pluginId: 'dinkus-payments-beta' });
  assert.equal(betaBySlug.connection.installedPluginId, 'r_sffx6l4z6mpqliki');
  assert.equal((await betaBySlug.f.connect()).state, 'ready');

  const untrusted = await fixture({ pluginId: 'r_untrustedpluginid' });
  assert.equal(untrusted.connection.installedPluginId, null);
  assert.equal((await untrusted.connection.start({ id: 'admin' })).state, 'unconfigured');
  assert.equal(untrusted.f.starts, 0);
});

test('canonical site and organization remapping is refused', async () => {
  const { f, connection } = await fixture(); await f.connect(); f.now += 301000; f.siteId = 'other';
  assert.equal((await connection.start({ id: 'admin' })).state, 'failed');
  f.siteId = 'site'; f.subject = 'other-org';
  assert.equal((await f.connect()).state, 'failed');
});

test('concurrent starts and overlapping slow polls perform one request', async () => {
  const { f, connection } = await fixture();
  await Promise.all([connection.start({ id: 'admin' }), connection.start({ id: 'admin' })]); assert.equal(f.starts, 1);
  f.now += 5000; let release; f.gate = new Promise(resolve => { release = resolve; });
  const first = connection.exchange({ id: 'admin' });
  while (!f.exchanges) await new Promise(resolve => setTimeout(resolve, 1));
  f.now += 10000;
  assert.equal((await connection.exchange({ id: 'admin' })).state, 'connecting');
  release(); assert.equal((await first).state, 'pending'); assert.equal(f.exchanges, 1);
});

test('only pending can retry; unknown and lost responses require explicit fresh Connect', async () => {
  for (const error of [null, 'already_redeemed', 'unknown', 'lost']) {
    const { f, connection } = await fixture(); await connection.start({ id: 'admin' });
    // First page load polls immediately; a still-pending reply enforces the poll interval.
    assert.equal((await connection.exchange({ id: 'admin' }, { wait: false })).state, 'pending'); assert.equal(f.exchanges, 1);
    assert.equal((await connection.exchange({ id: 'admin' }, { wait: false })).state, 'pending'); assert.equal(f.exchanges, 1);
    f.now += 5000; f.error = error;
    assert.equal((await connection.exchange({ id: 'admin' })).state, error ? 'failed' : 'pending');
    f.now += 5000;
    await connection.exchange({ id: 'admin' }); assert.equal(f.exchanges, error ? 2 : 3);
    assert.equal(Boolean(await connection.receipt('c1')), !error);
  }
});

test('manual secret injection and another administrator do not acquire authority', async () => {
  const { f, connection, store } = await fixture(); await f.connect(); f.calls = [];
  // Another admin sees the store's status through the store key, never through the sign-in.
  assert.equal((await connection.status({ id: 'other' })).state, 'ready'); assert.equal(f.passes, 1);
  assert.equal((await connection.setupProcessor({ id: 'other' })).signIn, true);
  const entry = await store.settings.getVersioned('registry_session');
  await store.settings.compareAndSet('registry_session', entry.revision, JSON.stringify({ kind: 'session', token: 'injected', flowId: 'manual' }));
  assert.notEqual((await connection.setupProcessor({ id: 'admin' })).state, 'processor_setup');
  assert.equal(f.calls.some(call => call.url.endsWith('/v1/connect')), false);
});

test('stale successful exchange cannot overwrite a fresh explicit flow', async () => {
  const { f, connection } = await fixture(); await connection.start({ id: 'admin' }); f.now += 5000; f.approved = true;
  let release; f.gate = new Promise(resolve => { release = resolve; }); const first = connection.exchange({ id: 'admin' });
  while (!f.exchanges) await new Promise(resolve => setTimeout(resolve, 1));
  f.now += 601000; assert.equal((await connection.start({ id: 'admin' })).state, 'pending');
  release(); assert.equal((await first).state, 'failed'); assert.ok(await connection.receipt('c2'));
});

test('explicit local build keeps canonical account API and permits exact local store proof', async () => {
  const { connection, f } = await fixture({ testOnly: { storeOrigin: 'http://127.0.0.1:47731', verificationOrigin: 'http://127.0.0.1:47732' } });
  assert.equal((await f.connect()).state, 'ready'); assert.equal(f.calls[0].url, REGISTRY_CONNECT_URL);
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready');
});

test('unconfigured production status never contacts a Payments host even after consent', async () => {
  const { connection, f } = await fixture({ endpoint: null });
  assert.equal((await connection.status({ id: 'admin' })).state, 'unconfigured');
  await f.connect(); assert.equal((await connection.status({ id: 'admin' })).state, 'unconfigured'); assert.equal(f.statuses, 0);
});

test('a status endpoint with a port is refused like setup and provider identity refuse it', async () => {
  const { connection, f } = await fixture({ endpoint: { status: 'https://payments-proof.invalid:8443/v1/status' } });
  await f.connect(); assert.equal((await connection.status({ id: 'admin' })).state, 'unconfigured'); assert.equal(f.statuses, 0);
});

test('future not-before and wrong service scope fail closed', async () => {
  for (const claims of [{ nbf: 1_800_000_500 }, { scope: 'inventory:admin' }]) {
    const { f } = await fixture(); f.claims = claims; assert.equal((await f.connect()).state, 'failed');
  }
});

test('the plugin may contact exactly the hosts of its server-owned endpoints', async () => {
  // EmDash refuses any host not listed exactly, so the status endpoint's host must be declared.
  const manifest = JSON.parse(await readFile(new URL('../emdash-plugin.jsonc', import.meta.url), 'utf8'));
  const hosts = new Set([REGISTRY_CONNECT_URL, REGISTRY_JWKS_URL, PRODUCTION_STATUS_ENDPOINT, 'https://api.stripe.com/v1',
    authorizeNetEndpoints('test').api, authorizeNetEndpoints('live').api].map(url => new URL(url).hostname));
  assert.deepEqual([...manifest.allowedHosts].sort(), [...hosts].sort());
});


test('processor setup uses a verified bodyless session and never persists the link', async () => {
  const { f, connection, store } = await fixture();
  await f.connect();
  for (let i = 0; i < 2; i++) {
    const result = await connection.setupProcessor({ id: 'admin' });
    assert.equal(result.state, 'processor_setup');
    assert.equal(result.onboardingUrl, f.setupReply.url);
  }
  const requests = f.calls.filter(c => c.url.endsWith('/v1/connect'));
  assert.equal(requests.length, 2);
  for (const { init } of requests) { assert.equal(init.method, 'POST'); assert.equal(init.body, undefined); assert.match(init.headers.Authorization, /^Bearer /); }
  assert.equal(JSON.stringify([...store.values]).includes(f.setupReply.url), false);
  // Without this admin's live sign-in, setup shows the current status and asks for Sign in again.
  for (const shown of [await connection.setupProcessor({ id: 'other' }), (f.now += 301000, await connection.setupProcessor({ id: 'admin' }))]) {
    assert.equal(shown.state, 'ready'); assert.equal(shown.signIn, true);
  }
  assert.equal(f.calls.filter(c => c.url.endsWith('/v1/connect')).length, 2);
});

test('processor setup rejects unsafe links, malformed expiry, mismatched mode and errors', async () => {
  for (const change of [
    { url: 'https://connect.stripe.com.evil.invalid/setup/x' }, { url: 'http://connect.stripe.com/setup/x' },
    { url: 'https://user@connect.stripe.com/setup/x' }, { url: 'https://connect.stripe.com:444/setup/x' }, { url: 'https://connect.stripe.com:443/setup/x' },
    { url: 'https://connect.stripe.com/setup/x#fragment' }, { url: 'https://connect.stripe.com/other' },
    { expiresAt: 1 }, { expiresAt: 1_800_100_000_000 }, { expiresAt: 'later' }, { mode: 'live' }, { state: 'unknown' },
  ]) {
    const { f, connection } = await fixture(); await f.connect(); Object.assign(f.setupReply, change);
    assert.equal((await connection.setupProcessor({ id: 'admin' })).state, 'setup_unconfirmed');
  }
  for (const code of [401, 403, 500]) {
    const { f, connection } = await fixture(); await f.connect(); f.setupStatus = code;
    assert.equal((await connection.setupProcessor({ id: 'admin' })).state, code === 500 ? 'setup_unconfirmed' : 'action_required');
  }
});

test('fast approval (<5s) polls immediately on return without waiting', async () => {
  const { f, connection } = await fixture();
  assert.equal((await connection.start({ id: 'admin' })).state, 'pending');
  f.now += 1500; f.approved = true;
  const result = await connection.exchange({ id: 'admin' }, { wait: false });
  assert.equal(result.state, 'ready');
  assert.equal(f.exchanges, 1);
  assert.deepEqual(f.slept, []);
  assert.equal(result.status.status.state, 'disconnected');

  // Finish setup falling back to owner approval also polls immediately on fast return.
  const fallback = await fixture(); fallback.f.joinable = true; fallback.f.finishRefusal = 'owner_approval_required';
  assert.equal((await fallback.connection.finishSetup({ id: 'admin' })).state, 'pending');
  fallback.f.now += 1500; fallback.f.approved = true;
  const resumed = await fallback.connection.exchange({ id: 'admin' }, { wait: false });
  assert.equal(resumed.state, 'ready');
  assert.equal(fallback.f.exchanges, 1);
  assert.deepEqual(fallback.f.slept, []);
});

test('Continue before the poll interval waits it out and polls instead of repeating the pending screen', async () => {
  const { f, connection } = await fixture(); await connection.start({ id: 'admin' });
  // First poll sees authorization_pending and sets nextPollAt = now + interval * 1000.
  assert.equal((await connection.exchange({ id: 'admin' }, { wait: false })).checked, true);
  assert.equal(f.exchanges, 1); assert.deepEqual(f.slept, []);
  f.approved = true;
  const result = await connection.exchange({ id: 'admin' });
  assert.equal(result.state, 'ready'); assert.equal(f.exchanges, 2); assert.deepEqual(f.slept, [5050]);
  assert.equal(result.status.status.state, 'disconnected');
});

test('a poll DinkusKit has not approved yet says so, and page load honors interval backoff without waiting', async () => {
  const { f, connection } = await fixture(); await connection.start({ id: 'admin' });
  const first = await connection.exchange({ id: 'admin' }, { wait: false });
  assert.equal(first.state, 'pending'); assert.equal(first.checked, true);
  assert.equal(f.exchanges, 1); assert.deepEqual(f.slept, []);
  // Before interval elapses, page load does not poll again or sleep.
  const throttled = await connection.exchange({ id: 'admin' }, { wait: false });
  assert.equal(throttled.state, 'pending'); assert.equal('checked' in throttled, false);
  assert.equal(f.exchanges, 1); assert.deepEqual(f.slept, []);
  // Once interval elapses, page load polls again.
  f.now += 5000;
  const result = await connection.exchange({ id: 'admin' }, { wait: false });
  assert.equal(result.state, 'pending'); assert.equal(result.checked, true); assert.equal(f.exchanges, 2);
});

test('a new grant reads status with its verified token, without diagnostics or a second JWKS fetch', async () => {
  const { f } = await fixture();
  f.statusReply = { state: 'ready', mode: 'test', bindingRef: 'synthetic-binding', connectionEvidence: { provider: 'stripe', mode: 'test', result: 'verified', accountRef: 'acct_one' } };
  const result = await f.connect();
  assert.equal(result.state, 'ready'); assert.equal(result.status.status.connectionEvidence.result, 'verified');
  assert.equal(f.calls.filter(c => c.url.endsWith('/jwks.json')).length, 1);
  assert.equal(f.calls.some(c => c.url.endsWith('/diagnostics')), false);
});

test('with no store key from Connect, the page shows the last status this admin read, never another admin', async () => {
  const { f, connection } = await fixture({ storeKey: null });
  f.statusReply = { state: 'ready', mode: 'test', bindingRef: 'synthetic-binding', connectionEvidence: { provider: 'stripe', mode: 'test', result: 'verified', accountRef: 'acct_one' } };
  // Approve, then nothing else: the status shown right after approval is kept.
  await f.connect(); const checkedAt = f.now;
  for (const result of [await connection.status({ id: 'admin' }), (f.now += 301000, await connection.exchange({ id: 'admin' }))]) {
    assert.equal(result.state, 'store_key_required');
    assert.deepEqual(result.lastChecked, { at: checkedAt, status: f.statusReply });
  }
  assert.deepEqual(await connection.status({ id: 'other' }), { state: 'store_key_required' });
  assert.equal(f.passes, 0);
});

test('DinkusKit.com refusals of the store key are named, and the key goes only to store-passes', async () => {
  const cases = [[401, 'invalid_store_key'], [403, 'site_mismatch'], [403, 'service_not_enabled'], [403, 'service_cut_off'], [403, 'store_suspended'], [429, 'anything']];
  for (const [status, error] of cases) {
    const { f, connection } = await fixture(); await f.connect(); f.passError = { status, error };
    assert.deepEqual(await connection.status({ id: 'admin' }), { state: 'pass_refused', refusal: status === 429 ? 'rate_limited' : error });
  }
  const unknown = await fixture(); await unknown.f.connect(); unknown.f.passError = { status: 503, error: 'raw-detail' };
  assert.deepEqual(await unknown.connection.status({ id: 'admin' }), { state: 'check_failed', checkFailure: { stage: 'fetch_pass', httpStatus: 503 } });
  // A malformed key from DinkusKit.com fails the Connect itself; nothing is saved.
  const malformed = await fixture({ storeKey: 'not-a-key' });
  assert.deepEqual(await malformed.f.connect(), { state: 'failed', message: 'restart_required' });
  assert.equal(await sessionKey(malformed.store), undefined); assert.equal(malformed.f.passes, 0);
  for (const claims of [{ scope: 'payments:admin' }, { site_id: 'other' }]) {
    const wrong = await fixture(); await wrong.f.connect(); wrong.f.passClaims = claims; const before = wrong.f.statuses;
    assert.deepEqual(await wrong.connection.status({ id: 'admin' }), { state: 'check_failed', checkFailure: { stage: 'decode_pass' } });
    assert.equal(wrong.f.statuses, before);
  }
  // Payments refusing the store's pass is named; it is not a lapsed sign-in.
  const payments = await fixture(); await payments.f.connect(); payments.f.statusCode = 401;
  assert.deepEqual(await payments.connection.status({ id: 'admin' }), { state: 'pass_refused', refusal: 'payments_refused' });
  // A store never connected on this page has no binding to read with.
  const never = await fixture(); await never.connection.start({ id: 'admin' }); never.f.now += 601000;
  assert.deepEqual(await never.connection.status({ id: 'admin' }), { state: 'action_required' }); assert.equal(never.f.passes, 0);
  const { f, connection } = await fixture(); await f.connect();
  await connection.status({ id: 'admin' });
  for (const call of f.calls) if (call.init.headers?.Authorization === `Bearer ${KEY}`) assert.equal(call.url, STORE_PASSES_URL);
});

test('setup failure detail uses only this admin\'s live sign-in, never the store pass', async () => {
  for (const state of ['connecting', 'recovery_required']) {
    const { f, connection } = await fixture(); await f.connect();
    f.statusReply = { state, mode: 'test', bindingRef: 'synthetic-binding' };
    const live = await connection.status({ id: 'admin' });
    assert.equal(live.state, 'ready'); assert.equal(live.diagnostics.lastFailure.category, 'unknown'); assert.equal(live.detailSignIn, undefined);
    assert.deepEqual(f.diagnosticScopes, [REGISTRY_SCOPE]);
    for (const shown of [await connection.status({ id: 'other' }), (f.now += 301000, await connection.status({ id: 'admin' }))]) {
      assert.equal(shown.state, 'ready'); assert.equal(shown.diagnostics, undefined); assert.equal(shown.detailSignIn, true);
    }
    assert.deepEqual(f.diagnosticScopes, [REGISTRY_SCOPE]);
  }
});

test('a refused setup carries only a known reason; any other refusal stays unconfirmed', async () => {
  for (const [error, expected] of [['merchant_country_required', 'setup_refused'], ['payments_service_unconfigured', 'setup_refused'], ['raw-provider-detail', 'setup_unconfirmed']]) {
    const { f, connection } = await fixture(); await f.connect(); f.setupStatus = 503; f.setupReply = { error };
    const result = await connection.setupProcessor({ id: 'admin' });
    assert.equal(result.state, expected);
    assert.equal(JSON.stringify(result).includes('raw-provider'), false);
    if (expected === 'setup_refused') assert.equal(result.refusal, error);
  }
});

test('the newest of the approval-time status and a later Check is shown while the plugin has no store key', async () => {
  const { f, connection, store } = await fixture();
  await f.connect();
  f.now += 60000; f.statusReply = { state: 'ready', mode: 'test', bindingRef: 'synthetic-binding', connectionEvidence: { provider: 'stripe', mode: 'test', result: 'verified', accountRef: 'acct_one' } };
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready'); const checkedAt = f.now;
  // The store key is lost later: the newer Check is what the page shows.
  const session = JSON.parse(await store.settings.get('registry_session')); delete session.storeKey;
  await store.settings.set('registry_session', JSON.stringify(session)); f.now += 301000;
  assert.deepEqual((await connection.status({ id: 'admin' })).lastChecked, { at: checkedAt, status: f.statusReply });
  // A fresh approval is newer than the earlier Check.
  f.statusReply = { state: 'disconnected', mode: 'test', bindingRef: 'synthetic-binding' }; f.storeKey = null;
  await f.connect(); const approvedAt = f.now; f.now += 301000;
  assert.deepEqual((await connection.status({ id: 'admin' })).lastChecked, { at: approvedAt, status: f.statusReply });
});

test('Set up Stripe sends a listed business country and nothing else', async () => {
  for (const [country, body] of [['US', '{"country":"US"}'], ['', undefined], ['XX', undefined], [undefined, undefined], [{ country: 'US' }, undefined]]) {
    const { f, connection } = await fixture(); await f.connect(); f.calls.length = 0;
    f.setupStatus = 400; f.setupReply = { error: 'merchant_country_required' };
    assert.equal((await connection.setupProcessor({ id: 'admin' }, country)).state, 'setup_refused');
    const posts = f.calls.filter(call => call.url.endsWith('/v1/connect'));
    assert.equal(posts.length, 1); assert.equal(posts[0].init.body, body); assert.equal(new URL(posts[0].url).search, '');
  }
});

test('a checked status keeps the business country Payments sends', async () => {
  for (const businessCountry of [null, 'GB']) {
    const { f, connection } = await fixture();
    f.statusReply = { state: 'disconnected', mode: 'test', businessCountry };
    await f.connect();
    const result = await connection.status({ id: 'admin' });
    assert.equal(result.status.status.businessCountry, businessCountry);
  }
});

test('Connect saves the plugin\'s own store key in the encrypted Connect setting and keeps it across a new Connect', async () => {
  const { f, connection, store } = await fixture();
  f.statusReply = { state: 'ready', mode: 'test', bindingRef: 'synthetic-binding', connectionEvidence: { provider: 'stripe', mode: 'test', result: 'verified', accountRef: 'acct_one' } };
  await f.connect();
  assert.equal(await sessionKey(store), KEY);
  assert.equal(await store.settings.get('storeKey'), null, 'there is no store key box to paste into');
  f.now += 301000;
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready', 'the status page reads with the key after the sign-in lapses');
  // Starting a new Connect keeps the key until DinkusKit.com hands over the next one.
  assert.equal((await connection.start({ id: 'admin' })).state, 'pending');
  assert.equal(await sessionKey(store), KEY);
  const next = `dk_store_${'N'.repeat(43)}`; f.storeKey = next; f.now += 5000;
  await connection.exchange({ id: 'admin' });
  assert.equal(await sessionKey(store), next, 'Connect again replaces the key');
  // An older DinkusKit.com that sends no key leaves the current one in place.
  f.storeKey = null; assert.equal((await f.connect()).state, 'ready'); assert.equal(await sessionKey(store), next);
});

test('a store whose Commerce is not connected yet is told to connect Commerce first', async () => {
  const { f, connection } = await fixture(); f.connectRefusal = 'connect_commerce_first';
  assert.deepEqual(await connection.start({ id: 'admin' }), { state: 'commerce_required' });
  f.connectRefusal = 'something_else';
  assert.deepEqual(await connection.start({ id: 'admin' }), { state: 'failed', message: 'restart_required' });
});

// Counts every bridge call the sandbox would meter: KV, settings and http.
function meter(f, store) {
  const counted = { n: 0 };
  for (const access of [store.kv, store.settings]) for (const name of Object.keys(access)) {
    const original = access[name]; access[name] = (...args) => { if (!f.paused) counted.n++; return original(...args); };
  }
  const calls = f.calls; f.calls = new Proxy(calls, { get(target, prop) { if (prop === 'push') return (...items) => { counted.n++; return target.push(...items); }; return Reflect.get(target, prop); } });
  return counted;
}

test('approve once: a store DinkusKit.com already knows shows Finish setup instead of Connect', async () => {
  const { f, connection } = await fixture();
  assert.deepEqual(await connection.status({ id: 'admin' }), { state: 'disconnected' });
  f.joinable = true;
  assert.deepEqual(await connection.status({ id: 'admin' }), { state: 'finish_setup' });
  assert.equal(f.starts, 0, 'asking does not start a connection');
  // Once this plugin has its own connection, Finish setup is never offered again.
  await f.connect();
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready');
});

test('Finish setup saves this plugin\'s key and goes straight on to Stripe in ten bridge calls at most', async () => {
  const { f, connection, store } = await fixture(); f.joinable = true;
  const counted = meter(f, store);
  const result = await connection.finishSetup({ id: 'admin' });
  assert.equal(result.state, 'ready', 'no second DinkusKit.com step (connect-payments-straight-to-stripe-132)');
  assert.equal(result.status.status.state, 'disconnected', 'the page shows the business country and Set up Stripe next');
  assert.ok(counted.n <= 10, `bridge calls: ${counted.n}`);
  assert.equal(f.finishes, 1); assert.equal(f.starts, 1); assert.equal(f.exchanges, 0, 'no wait for an Approve');
  assert.equal(f.receiptSeen.connection_id, 'c1', 'DinkusKit.com could read the receipt during the call');
  assert.equal(f.receiptSeen.code_challenge, f.challenge);
  assert.equal(await sessionKey(store), KEY, 'the plugin\'s own key is saved like Connect saves it');
  assert.equal(await connection.receipt('c1'), null, 'the receipt is gone once the connection is complete');
  f.now += 301000;
  assert.equal((await connection.status({ id: 'admin' })).state, 'ready', 'status reads with the key afterwards');
  assert.equal((await connection.finishSetup({ id: 'admin' })).state, 'pending', 'a second press on a connected page is an ordinary Connect');
});

test('Finish setup falls back to the owner\'s Approve, or Commerce first, when DinkusKit.com says so', async () => {
  const owner = await fixture(); owner.f.joinable = true; owner.f.finishRefusal = 'owner_approval_required';
  const waiting = await owner.connection.finishSetup({ id: 'admin' });
  assert.equal(waiting.state, 'pending'); assert.equal(waiting.verificationUri, 'https://dinkuskit.com/account/connect?connection_id=c1');
  // The owner approves at DinkusKit.com; Continue then finishes as usual.
  owner.f.now += 5000; owner.f.approved = true;
  assert.equal((await owner.connection.exchange({ id: 'admin' })).state, 'ready');
  assert.equal(await sessionKey(owner.store), KEY);
  const commerce = await fixture(); commerce.f.finishRefusal = 'connect_commerce_first';
  assert.deepEqual(await commerce.connection.finishSetup({ id: 'admin' }), { state: 'commerce_required' });
  const other = await fixture(); other.f.finishRefusal = 'grant_revoked';
  assert.deepEqual(await other.connection.finishSetup({ id: 'admin' }), { state: 'failed', message: 'restart_required' });
  assert.equal(await sessionKey(other.store), undefined, 'nothing is saved on a refusal');
});

test('a Finish setup refusal or a lost reply ends that attempt, so Connect starts a new one at once', async () => {
  for (const [name, set, shown] of [
    ['grant_revoked', f => { f.finishRefusal = 'grant_revoked'; }, { state: 'failed', message: 'restart_required' }],
    ['connect_commerce_first', f => { f.finishRefusal = 'connect_commerce_first'; }, { state: 'commerce_required' }],
    ['a lost reply', f => { f.finishThrow = true; }, { state: 'failed', message: 'restart_required' }],
  ]) {
    const { f, connection, store } = await fixture(); f.joinable = true; set(f);
    assert.deepEqual(await connection.finishSetup({ id: 'admin' }), shown, name);
    assert.equal(await connection.receipt('c1'), null, `${name}: the old receipt is no longer served`);
    f.finishRefusal = null; f.finishThrow = false;
    const retry = await connection.start({ id: 'admin' });
    assert.equal(retry.state, 'pending', `${name}: Connect starts afresh, not the old attempt`);
    assert.equal(retry.verificationUri, 'https://dinkuskit.com/account/connect?connection_id=c2', name);
    f.now += 5000; f.approved = true;
    assert.equal((await connection.exchange({ id: 'admin' })).state, 'ready', `${name}: Continue after the Approve works`);
    assert.equal(await sessionKey(store), KEY, name);
  }
});

test('a page load while Finish setup waits on DinkusKit.com cannot take the connection over', async () => {
  const { f, connection, store } = await fixture(); f.joinable = true;
  const seen = [];
  // DinkusKit.com answers slowly: past the poll interval, another load of Payment settings runs.
  f.duringFinish = async () => {
    f.now += 6000;
    seen.push((await connection.exchange({ id: 'admin' })).state, (await connection.exchange({ id: 'admin' }, { wait: false })).state,
      (await connection.status({ id: 'admin' })).state, (await connection.start({ id: 'admin' })).state);
  };
  const result = await connection.finishSetup({ id: 'admin' });
  assert.deepEqual(seen, ['connecting', 'connecting', 'connecting', 'connecting'], 'nothing else can exchange or restart it');
  assert.equal(result.state, 'ready', 'Finish setup still completes and keeps its key');
  assert.equal(f.starts, 1); assert.equal(f.exchanges, 0);
  assert.equal(await sessionKey(store), KEY);
});

test('a Finish setup reply that comes back after its hold lapsed writes nothing, and the newer Connect still works', async () => {
  for (const refusal of [null, 'owner_approval_required']) {
    const { f, connection, store } = await fixture(); f.joinable = true; f.finishRefusal = refusal;
    let newer, release;
    // DinkusKit.com answers after the 30-second hold. Meanwhile another Administrator presses
    // Connect, which has reserved control and read the setting but not yet saved its verifier.
    f.duringFinish = async () => {
      f.now += 31_000; f.connectGate = new Promise(resolve => { release = resolve; });
      newer = connection.start({ id: 'admin' });
      for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    };
    const late = await connection.finishSetup({ id: 'admin' });
    f.connectGate = null; release();
    assert.deepEqual(late, { state: 'failed', message: 'restart_required' }, `${refusal}: the late reply is dropped`);
    assert.equal((await newer).state, 'pending', `${refusal}: the newer Connect saves its verifier and waits for Approve`);
    assert.equal(await sessionKey(store), undefined, `${refusal}: the late reply wrote no key or session`);
    f.finishRefusal = null; f.now += 5000; f.approved = true;
    assert.equal((await connection.exchange({ id: 'admin' })).state, 'ready', `${refusal}: and Continue finishes it`);
    assert.equal(await sessionKey(store), KEY);
  }
});

test('the page says which business the store is connected to, read with this plugin\'s own pass', async () => {
  const { f, connection, store } = await fixture(); await f.connect();
  assert.equal('connectedTo' in await connection.status({ id: 'admin' }), false, 'nothing is shown when DinkusKit.com does not answer');
  f.shared = { business: 'Acme Goods', site_origin: 'https://shop.example', plugins: ['commerce', 'payments', 'ship'] };
  const passes = f.passes; f.now += 301000;
  const counted = meter(f, store);
  const shown = await connection.status({ id: 'admin' });
  assert.ok(counted.n <= 10, `bridge calls: ${counted.n}`);
  assert.deepEqual(shown.connectedTo, { business: 'Acme Goods', plugins: ['commerce', 'payments', 'ship'] });
  assert.equal(f.passes, passes + 1, 'checkout\'s pass is traded once, as before');
  f.shared = { business: 'Acme Goods', plugins: ['commerce', 'something'] };
  assert.equal('connectedTo' in await connection.status({ id: 'admin' }), false, 'an unknown plugin name hides the line');
});

test('uninstall cancels only this plugin\'s key, and does nothing on a page that never connected', async () => {
  const never = await fixture();
  assert.equal(await never.connection.cancelKey(), false); assert.equal(never.f.cancels.length, 0);
  const { f, connection } = await fixture(); await f.connect();
  assert.equal(await connection.cancelKey(), true);
  assert.deepEqual(f.cancels, [{ key: `Bearer ${KEY}`, body: { site_id: 'site' } }]);
});

test('the page draws Finish setup as its one button, and the connected-to line in plain words', async () => {
  const { renderSetupScreen, describeConnectedTo } = await import('../src/registry/setup.ts');
  const page = renderSetupScreen({ state: 'finish_setup' });
  const text = JSON.stringify(page);
  assert.match(text, /Almost ready: this store is already connected to DinkusKit/);
  const actions = page.blocks.find(block => block.type === 'actions').elements;
  assert.deepEqual(actions, [{ type: 'button', label: 'Finish setup', action_id: 'finish_setup' }]);
  assert.equal(describeConnectedTo({ business: 'Acme Goods', plugins: ['commerce', 'payments', 'ship'] }),
    'Connected to Acme Goods on DinkusKit. DinkusKit plugins on this store: Commerce, Payments and Ship. To disconnect one, open Your stores at DinkusKit.com.');
  assert.equal(describeConnectedTo({ business: 'Acme Goods', plugins: ['payments'] }).includes('this store: Payments.'), true);
  assert.equal(describeConnectedTo({ business: '', plugins: ['payments'] }), undefined);
  const ready = renderSetupScreen({ state: 'ready', connectedTo: { business: 'Acme Goods', plugins: ['commerce', 'payments'] }, status: { availability: 'available', status: { state: 'disconnected', mode: 'test', bindingRef: 'b', businessCountry: null } } });
  assert.ok(ready.blocks.some(block => block.text === 'Connected to Acme Goods on DinkusKit. DinkusKit plugins on this store: Commerce and Payments. To disconnect one, open Your stores at DinkusKit.com.'));
});
