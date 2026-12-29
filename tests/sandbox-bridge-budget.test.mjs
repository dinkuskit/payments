import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../src/plugin.ts";
import { keyBinding, PROVIDER_KEYS_SETTING } from "../src/direct/keys.ts";
import { BRIDGE_LIMIT, bridgeMeter, meterPlugin, meterService } from "./helpers/bridge-meter.mjs";
import { fakeCursors, fakeRows } from "./helpers/fake-rows.mjs";
import { ACCOUNT, fakeStripe, startInput, TEST_KEY } from "./helpers/fake-stripe.ts";

const ring = { activeKid: "v1", keys: { v1: "42".repeat(32) } };

function makeMockContext() {
  const stripe = fakeStripe();
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.rows]));
  const kvStore = new Map();
  const settingsMap = new Map();
  let rev = 0;

  return {
    stripe,
    rows,
    ctx: {
      site: { url: "https://shop.example" },
      http: { fetch: (...args) => stripe.fetch(...args) },
      storage,
      kv: {
        async get(key) { return kvStore.get(key)?.value ?? null; },
        async set(key, value) { kvStore.set(key, { value, revision: String(++rev) }); },
      },
      settings: {
        async get(key) { return settingsMap.get(key)?.value ?? null; },
        async getVersioned(key) { return settingsMap.get(key) ?? null; },
        async compareAndSet(key, expected, value) {
          if ((settingsMap.get(key)?.revision ?? null) !== expected) return { applied: false };
          settingsMap.set(key, { value, revision: String(++rev) });
          return { applied: true };
        },
        async compareAndDelete(key, expected) {
          if ((settingsMap.get(key)?.revision ?? null) !== expected) return { applied: false };
          settingsMap.delete(key);
          return { applied: true };
        },
      },
    },
  };
}

test("sandbox bridge budget meter rejects a 31st bridge call in one invocation and resets cleanly between invocations", async () => {
  const { ctx } = makeMockContext();
  const synthetic = meterPlugin({
    routes: {
      probe: {
        public: false,
        methods: ["POST"],
        handler: async ({ input }, mCtx) => {
          for (let i = 0; i < input.count; i += 1) await mCtx.storage.attempts.get(`attempt-${i}`);
          return { ok: true, count: input.count };
        },
      },
    },
  });

  // 30 calls in a single invocation succeeds.
  assert.deepEqual(
    await synthetic.routes.probe.handler({ input: { count: BRIDGE_LIMIT } }, ctx),
    { ok: true, count: BRIDGE_LIMIT },
  );

  // 31st call in a single invocation is actively rejected.
  await assert.rejects(
    synthetic.routes.probe.handler({ input: { count: BRIDGE_LIMIT + 1 } }, ctx),
    /bridge call 31 exceeded 30: storage\.attempts\.get/,
  );

  // Next invocation on the same context starts fresh at 0 and succeeds with another 30 calls.
  assert.deepEqual(
    await synthetic.routes.probe.handler({ input: { count: BRIDGE_LIMIT } }, ctx),
    { ok: true, count: BRIDGE_LIMIT },
  );

  // meterService enforces the same 30-call cap (including 2 route settings reads) and resets per call.
  const svc = meterService(
    ({ storage }) => ({
      async work(count) {
        for (let i = 0; i < count; i += 1) await storage.attempts.get(`a-${i}`);
        return count;
      },
    }),
    { storage: ctx.storage, fetch: ctx.http.fetch, initialCalls: 2 },
  );
  assert.equal(await svc.work(BRIDGE_LIMIT - 2), BRIDGE_LIMIT - 2);
  await assert.rejects(svc.work(BRIDGE_LIMIT - 1), /bridge call 31 exceeded 30: storage\.attempts\.get/);
  assert.equal(await svc.work(BRIDGE_LIMIT - 2), BRIDGE_LIMIT - 2);

  // Direct bridgeMeter also enforces 30 and resets cleanly via reset().
  const manual = bridgeMeter(ctx);
  for (let i = 0; i < BRIDGE_LIMIT; i += 1) await manual.ctx.kv.get(`k-${i}`);
  await assert.rejects(() => manual.ctx.kv.get("k-overflow"), /bridge call 31 exceeded 30: kv\.get/);
  manual.reset();
  assert.equal(await manual.ctx.kv.get("k-after-reset"), null);
});

test("metered plugin admin and settlement routes execute within the 30-call bridge budget across invocations", async () => {
  const { ctx } = makeMockContext();
  const metered = meterPlugin(plugin);

  await ctx.settings.compareAndSet("host_proof_key", null, JSON.stringify(ring));
  await ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, null, JSON.stringify({
    provider: "stripe",
    mode: "test",
    key: TEST_KEY,
    accountId: ACCOUNT,
    ready: true,
    webhook: null,
    binding: await keyBinding(TEST_KEY, ACCOUNT),
  }));

  const adminScreen = await metered.routes.admin.handler(
    { input: { type: "page_load" }, user: { id: "u1", role: 50 }, request: { url: "", method: "POST", headers: {} } },
    ctx,
  );
  assert.ok(Array.isArray(adminScreen.blocks));

  const started = await metered.routes["settlement/start"].handler(
    { input: startInput(), user: undefined, request: { url: "", method: "POST", headers: {} } },
    ctx,
  );
  assert.equal(started.outcome, "open");

  const reconciled = await metered.routes["settlement/reconcile"].handler(
    { input: {}, user: undefined, request: { url: "", method: "POST", headers: {} } },
    ctx,
  );
  assert.equal(reconciled.status, "ok");
  assert.ok(reconciled.summary.calls <= BRIDGE_LIMIT);
});
