import assert from "node:assert/strict";
import { env } from "cloudflare:test";
import { test, vi } from "vitest";
import { EmDashRuntime } from "emdash/internal/plugin-test-runtime";
import { PluginBridge } from "@emdash-cms/cloudflare/sandbox";
import { boot } from "./helpers/registry-runtime.js";

// The built plugin as a store installs it. Paying is proven in the direct-*-runtime tests.

const PROVIDER_HOSTS = ["api.stripe.com", "api.authorize.net", "apitest.authorize.net"];
const load = { type: "page_load", page: "/status" };

test("the built plugin names three provider hosts, and DinkusKit.com nowhere", () => {
  const { EMDASH_PLUGIN_MANIFEST, EMDASH_PLUGIN_CODE } = env as unknown as Record<string, string>;
  const manifest = JSON.parse(EMDASH_PLUGIN_MANIFEST) as { allowedHosts: string[]; hooks: unknown[]; routes: Array<{ name: string; public?: boolean }> };
  assert.deepEqual(manifest.allowedHosts, PROVIDER_HOSTS);
  assert.deepEqual(manifest.hooks, []);
  assert.deepEqual(manifest.routes.map(({ name }) => name),
    ["admin", "settlement/capabilities", "settlement/start", "settlement/verify", "settlement/cancel", "settlement/submit", "settlement/webhook", "settlement/reverse", "settlement/reconcile", "settlement/ack", "mcp/status", "mcp/sales"]);
  assert.equal(manifest.routes.some(route => route.public !== false), false, "no public route is left");
  for (const built of [EMDASH_PLUGIN_MANIFEST, EMDASH_PLUGIN_CODE]) {
    // `dinkuskit.commerce…` is the name of Commerce's data format, not an address.
    assert.doesNotMatch(built, /dinkuskit\.com\b/i);
  }
  assert.doesNotMatch(EMDASH_PLUGIN_CODE, /store-proof|registry_session|store-connections|store-passes/);
});

test("a new store opens straight on both providers' keys, and asks nobody anything", async () => {
  for (const id of ["dinkus-payments", "r_3brsc2on3bu673rn", "r_sffx6l4z6mpqliki"]) {
    const host = await boot({ manifest: { id } });
    try {
      assert.equal(host.manifest.id, id);
      const page = JSON.stringify(await host.admin.loadPage("/status"));
      assert.match(page, /Payment setup.*Connect your payment account.*"action_id":"save_stripe_key".*"action_id":"save_authorize_net"/);
      assert.doesNotMatch(page, /"action_id":"connect"|dinkuskit\.com\b/i);
      assert.deepEqual(host.http.requests(), []);
    } finally { await host.dispose(); }
  }
});

test("EmDash itself stops a request to every other host, DinkusKit.com included", async () => {
  const host = await boot();
  try {
    const seen: string[] = [];
    const original = PluginBridge.prototype.httpFetch;
    // The bridge as the sandbox gets it, asked for an address the shipped code never asks for.
    PluginBridge.prototype.httpFetch = async function (this: PluginBridge) {
      for (const url of ["https://dinkuskit.com/", "https://payments.dinkuskit.com/v1/status", "https://example.com/"]) {
        await original.call(this, url).then(() => seen.push(`${url} reached`), () => seen.push(`${url} refused`));
      }
      throw new Error("synthetic outage");
    } as typeof original;
    try { await host.admin.submit("/status", "save_stripe_key", { stripeKey: ["sk", "test", "demo0001"].join("_") }); }
    finally { PluginBridge.prototype.httpFetch = original; }
    assert.deepEqual(seen, ["https://dinkuskit.com/ refused", "https://payments.dinkuskit.com/v1/status refused", "https://example.com/ refused"]);
    assert.deepEqual(host.http.requests(), []);
  } finally { await host.dispose(); }
});

test("the settings page is refused to anyone but an administrator, before the plugin runs", async () => {
  const host = await boot();
  try {
    const route = host.manifest.routes?.find(({ name }) => name === "admin");
    assert.deepEqual([route?.public, route?.permission], [false, "plugins:manage"]);
    const subscriber = await host.fixtures.user({ email: "subscriber@example.invalid", role: "subscriber" });
    const editor = await host.fixtures.user({ email: "editor-scope@example.invalid", role: "editor" });
    const admin = await host.fixtures.user({ email: "admin-scope@example.invalid", role: "admin" });
    for (const [caller, status] of [
      [{}, 401], [{ user: subscriber }, 403],
      [{ user: editor, headers: { "X-EmDash-Request": "1" } }, 403],
      [{ user: admin, tokenScopes: ["content:read"] }, 403],
    ] as const) {
      const answer = await host.actions.routes.request("admin", { method: "POST", body: load, ...caller } as Parameters<typeof host.actions.routes.request>[1]);
      assert.equal(answer.status, status);
    }
    assert.deepEqual(host.http.requests(), []);
  } finally { await host.dispose(); }
});

test("EmDash discovers and dispatches only the two read tools on the built sandbox", async () => {
  // plugin-test 0.2.16 omits mcp when copying the manifest into the sandbox entry.
  // Supply the compiled metadata as the production integration does.
  const { EMDASH_PLUGIN_MANIFEST, EMDASH_PLUGIN_CODE } = env as unknown as Record<string, string>;
  assert.ok(new TextEncoder().encode(EMDASH_PLUGIN_CODE).length < 120 * 1024);
  assert.doesNotMatch(EMDASH_PLUGIN_CODE, /payments_status_show|payments_sales_summary|ZodObject|_zod/);
  const { mcp } = JSON.parse(EMDASH_PLUGIN_MANIFEST);
  const create = EmDashRuntime.create.bind(EmDashRuntime);
  let runtime!: EmDashRuntime;
  const spy = vi.spyOn(EmDashRuntime, "create").mockImplementation(async deps => {
    runtime = await create({ ...deps, sandboxedPluginEntries: deps.sandboxedPluginEntries?.map(entry => ({ ...entry, mcp })) });
    return runtime;
  });
  const host = await boot().finally(() => spy.mockRestore());
  try {
    const { id } = host.manifest;
    const tools = await runtime.getPluginMcpTools(id);
    assert.deepEqual(tools.map(t => [t.mcpName, t.route, t.permission, t.destructive]), [
      [`${id}__payments_status_show`, "mcp/status", "plugins:read", false],
      [`${id}__payments_sales_summary`, "mcp/sales", "plugins:read", false],
    ]);
    assert.deepEqual(await runtime.getEnabledPluginMcpTools(), [], "site consent is required");
    const author = await host.fixtures.user({ email: "author@example.invalid", role: "author" });
    const editor = await host.fixtures.user({ email: "editor@example.invalid", role: "editor" });
    const admin = await host.fixtures.user({ email: "admin@example.invalid", role: "admin" });
    const payment = { provider: "stripe", mode: "test", amountMinor: 2500, currency: "USD" };
    const facts = { ...payment, storeId: "store", merchantAccountId: "account", lockVersion: 1, orderId: "sale-1" };
    await host.fixtures.plugin.storage("attempts", "buy-1", {
      ...facts, id: "buy-1", paymentId: "pi_1", status: "paid", request: "private", sessionUrl: "private",
    });
    const ledgerId = "stripe:account:test:capture:pi_1";
    await host.fixtures.plugin.storage("ledger", ledgerId, {
      ...facts, id: ledgerId, operationType: "capture", providerOpId: "pi_1", ackedAt: null,
    });
    for (const tool of tools) {
      const status = tool.route === "mcp/status";
      const input = status ? { orderId: "sale-1" } : { orderIds: ["sale-1"] };
      const expected = status ? { attempts: [{ ...payment, status: "paid" }] } : {
        currency: "USD", live: { count: 0, grossMinor: 0 }, test: { count: 1, grossMinor: 2500 },
      };
      assert.equal(tool.inputSchema.safeParse({ ...input, action: "refund" }).success, false);
      assert.equal(tool.outputSchema!.safeParse({ ...expected, request: "private" }).success, false);
      for (const [user, code] of [[undefined, 401], [author, 403], [editor, 200], [admin, 200]] as const) {
        const response = await host.actions.routes.request(tool.route, { method: "POST", user, body: input, headers: { "X-EmDash-Request": "1" } });
        assert.equal(response.status, code, await response.text());
      }
      for (const user of [editor, admin]) {
        const result = await runtime.handlePluginMcpTool(id, tool.name, tool.route, tool.inputSchema.parse(input), user.id,
          new Request("https://shop.example/mcp", { method: "POST", headers: { "Content-Type": "application/json" } }), user);
        assert.equal(result.success, true, JSON.stringify(result));
        assert.deepEqual(result.data, expected);
        assert.deepEqual(tool.outputSchema!.parse(result.data), expected);
      }
    }
    assert.deepEqual(host.http.requests(), []);
  } finally { await host.dispose(); }
});

test("sandbox returns safe HTTP 400 guidance only for bounded MCP reads", async () => {
  const host = await boot();
  const query = vi.spyOn(PluginBridge.prototype, "storageQuery");
  try {
    const user = await host.fixtures.user({ email: "reader@example.invalid", role: "editor" });
    for (const [route, body, calls, message] of [
      ["mcp/status", { orderId: "sale-1" }, 1, "Too many matches. Look up a specific paymentId."],
      ["mcp/sales", {}, 30, "Sales request too broad. Retry with fewer orderIds."],
    ] as const) {
      const request = () => host.actions.routes.request(route, {
        method: "POST", user, body, headers: { "X-EmDash-Request": "1" },
      });
      // Simulate a continuation on every page without seeding thousands of D1 rows.
      query.mockClear().mockResolvedValue({ items: [], cursor: "private" });
      const response = await request();
      assert.equal(response.status, 400);
      assert.equal(query.mock.calls.length, calls);
      assert.deepEqual((await response.json<{ error: unknown }>()).error, { code: "ROUTE_ERROR", message });
      query.mockRejectedValue(new Error("private storage failure"));
      const failure = await request();
      assert.deepEqual((await failure.json<{ error: unknown }>()).error, { code: "ROUTE_ERROR", message: "Payment read unavailable" });
    }
    assert.deepEqual(host.http.requests(), []);
  } finally { query.mockRestore(); await host.dispose(); }
});
