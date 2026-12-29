import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../src/plugin.ts";
import { keyBinding, PROVIDER_KEYS_SETTING } from "../src/direct/keys.ts";
import { BRIDGE_LIMIT, bridgeMeter, meterPlugin, meterService, withBridgeBudget } from "./helpers/bridge-meter.mjs";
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
  assert.equal(manual.total, BRIDGE_LIMIT + 1);
  assert.equal(manual.exceeded, true);
  assert.throws(() => manual.assertWithinBudget(), /bridge call 31 exceeded 30: kv\.get/);
  manual.reset();
  assert.equal(manual.total, 0);
  assert.equal(manual.exceeded, false);
  assert.equal(await manual.ctx.kv.get("k-after-reset"), null);
});

test("meterService applies method-aware route overhead (3 for attempt methods, 2 for start/webhook)", async () => {
  const { ctx } = makeMockContext();
  const build = ({ storage }) => {
    const work = async count => {
      for (let i = 0; i < count; i += 1) await storage.attempts.get(`a-${i}`);
      return count;
    };
    return { start: work, webhook: work, verify: work, cancel: work, submit: work, reverse: work };
  };
  const svc = meterService(build, { storage: ctx.storage, fetch: ctx.http.fetch });

  // Attempt-based routes (verify/cancel/submit/reverse) pay 3 preliminary calls: 27 succeeds (3+27=30), 28 fails (3+28=31).
  for (const method of ["verify", "cancel", "submit", "reverse"]) {
    assert.equal(await svc[method](BRIDGE_LIMIT - 3), BRIDGE_LIMIT - 3, `${method} allows 27 calls`);
    await assert.rejects(
      svc[method](BRIDGE_LIMIT - 2),
      /bridge call 31 exceeded 30: storage\.attempts\.get/,
      `${method} rejects 28th service call (31 total)`,
    );
  }

  // start and webhook pay 2 preliminary calls: 28 succeeds (2+28=30), 29 fails (2+29=31).
  for (const method of ["start", "webhook"]) {
    assert.equal(await svc[method](BRIDGE_LIMIT - 2), BRIDGE_LIMIT - 2, `${method} allows 28 calls`);
    await assert.rejects(
      svc[method](BRIDGE_LIMIT - 1),
      /bridge call 31 exceeded 30: storage\.attempts\.get/,
      `${method} rejects 29th service call (31 total)`,
    );
  }
});

test("post-invocation budget assertion rejects swallowed 31st-call errors with zero side effects across plugin, service, and context wrappers", async () => {
  const { ctx } = makeMockContext();
  let fetchCalls = 0;
  const origFetch = ctx.http.fetch;
  ctx.http.fetch = async (...args) => {
    fetchCalls += 1;
    return origFetch(...args);
  };

  // meterPlugin: even when a route catches the 31st-call error and returns { ok: true }, the harness rejects.
  let routeSwallowed = false;
  const synthetic = meterPlugin({
    routes: {
      swallow: {
        public: false,
        methods: ["POST"],
        handler: async (_routeCtx, mCtx) => {
          for (let i = 0; i < BRIDGE_LIMIT; i += 1) await mCtx.kv.get(`k-${i}`);
          try {
            await mCtx.kv.set("should-not-write", "1");
          } catch {
            routeSwallowed = true;
          }
          try {
            await mCtx.http.fetch("https://api.stripe.com/v1/checkout/sessions");
          } catch {
            // Also swallowed; first overflow error must be preserved.
          }
          return { ok: true };
        },
      },
      rethrowOther: {
        public: false,
        methods: ["POST"],
        handler: async (_routeCtx, mCtx) => {
          for (let i = 0; i < BRIDGE_LIMIT; i += 1) await mCtx.kv.get(`k-${i}`);
          try {
            await mCtx.http.fetch("https://api.stripe.com/v1/checkout/sessions");
          } catch {
            throw new Error("SETTLEMENT_UNAVAILABLE: masked");
          }
        },
      },
    },
  });

  await assert.rejects(
    synthetic.routes.swallow.handler({ input: {} }, ctx),
    /bridge call 31 exceeded 30: kv\.set/,
  );
  assert.equal(routeSwallowed, true);
  assert.equal(await ctx.kv.get("should-not-write"), null, "rejected 31st call must not mutate KV");
  assert.equal(fetchCalls, 0, "rejected 32nd call must not invoke http.fetch");

  await assert.rejects(
    synthetic.routes.rethrowOther.handler({ input: {} }, ctx),
    /bridge call 31 exceeded 30: http\.fetch/,
  );
  assert.equal(fetchCalls, 0, "rejected 31st call must have zero side effects");

  // meterService: even when a service method catches the 31st-call error and returns normally, the harness rejects.
  let svcSwallowed = false;
  const svc = meterService(
    ({ storage, fetch }) => ({
      async verify() {
        for (let i = 0; i < BRIDGE_LIMIT - 3; i += 1) await storage.attempts.get(`a-${i}`);
        try {
          await fetch("https://api.stripe.com/v1/checkout/sessions");
        } catch {
          svcSwallowed = true;
        }
        return { outcome: "unknown" };
      },
    }),
    { storage: ctx.storage, fetch: ctx.http.fetch },
  );
  await assert.rejects(svc.verify(), /bridge call 31 exceeded 30: http\.fetch/);
  assert.equal(svcSwallowed, true);
  assert.equal(fetchCalls, 0, "rejected 31st service call must not invoke fetch");

  // withBridgeBudget: rejects swallowed overflow on direct context invocations too.
  await assert.rejects(
    withBridgeBudget(ctx, async mCtx => {
      for (let i = 0; i < BRIDGE_LIMIT; i += 1) await mCtx.kv.get(`w-${i}`);
      try {
        await mCtx.kv.set("should-not-write-2", "1");
      } catch {
        // swallowed
      }
      return { ok: true };
    }),
    /bridge call 31 exceeded 30: kv\.set/,
  );
  assert.equal(await ctx.kv.get("should-not-write-2"), null);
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
