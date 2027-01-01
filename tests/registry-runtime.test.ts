import assert from "node:assert/strict";
import { env } from "cloudflare:test";
import { test } from "vitest";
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
    ["admin", "settlement/capabilities", "settlement/start", "settlement/verify", "settlement/cancel", "settlement/submit", "settlement/webhook", "settlement/reverse", "settlement/reconcile", "settlement/ack"]);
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
    const admin = await host.fixtures.user({ email: "admin-scope@example.invalid", role: "admin" });
    for (const [caller, status] of [[{}, 401], [{ user: subscriber }, 403], [{ user: admin, tokenScopes: ["content:read"] }, 403]] as const) {
      const answer = await host.actions.routes.request("admin", { method: "POST", body: load, ...caller } as Parameters<typeof host.actions.routes.request>[1]);
      assert.equal(answer.status, status);
    }
    assert.deepEqual(host.http.requests(), []);
  } finally { await host.dispose(); }
});
