import assert from "node:assert/strict";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { CloudflareSandboxRunner, PluginBridge } from "@emdash-cms/cloudflare/sandbox";
import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import { decodePluginSettingValue, resolvePluginEncryptionKeys } from "emdash";
import { onRequest as auth } from "emdash/internal/middleware/auth";
import * as apiTokens from "emdash/internal/routes/api/admin/api-tokens/index";
import * as pluginSettings from "emdash/internal/routes/api/admin/plugins/_id_/settings";
import * as pluginRoutes from "emdash/internal/routes/api/plugins/_pluginId_/_...path_";
import { EmDashRuntime } from "emdash/internal/plugin-test-runtime";
import { vi } from "vitest";
import { anetBinding, keyBinding, type AnetKeys } from "../../src/direct/keys.js";
import { deriveHostProofKeyHex } from "../../src/direct/evidence.js";
import type { StripeKeys } from "../../src/direct/keys.js";
import type { HostProofKeyRing } from "../../src/direct/types.js";
import contract from "../fixtures/d10-hmac-contract.json";
import { encryptionKey } from "./encryption-key.js";
import { withPlugin, type PluginParts } from "./registry-runtime.js";
import { ANET_WEBHOOK_URL, fakeAnet, LOGIN, MERCHANT, SIGNATURE_KEY, TRANSACTION_KEY } from "./fake-anet.js";
import { ACCOUNT, fakeStripe, joined, TEST_KEY, type FakeStripe } from "./fake-stripe.js";

/*
 * One store, run for real inside workerd: the built plugin in EmDash's Worker
 * Loader sandbox, its PluginBridge on local D1, and EmDash's own auth middleware
 * and route modules in front. Only the providers' network answers and Astro's session
 * storage are stand-ins.
 */

/** Every DinkusKit.com address the plugin asked for. The attempt itself fails here, before EmDash's own host policy could hide it. */
export const dinkuskitCalls: string[] = [];
const bridgeFetch = PluginBridge.prototype.httpFetch;
PluginBridge.prototype.httpFetch = async function (this: PluginBridge, url, init) {
  const { hostname } = new URL(url);
  if (/(?:^|\.)dinkuskit\.com$/i.test(hostname)) {
    dinkuskitCalls.push(hostname);
    throw new Error("DinkusKit.com is blocked in this test");
  }
  return bridgeFetch.call(this, url, init);
};

export const SAVED_SECRET = joined("whsec", "savedforthestore1");
export const WEBHOOK_URL = "https://shop.example/webhooks/payments/stripe";
/** The key ring the shared D10 contract derives from its synthetic root. */
export const proofRing = async (): Promise<HostProofKeyRing> => {
  const { syntheticRootFillByteHex, syntheticRootLengthBytes } = contract.testVector;
  const root = new Uint8Array(syntheticRootLengthBytes).fill(Number.parseInt(syntheticRootFillByteHex, 16));
  return { activeKid: "v1", keys: { v1: await deriveHostProofKeyHex(root, "v1") } };
};
export const savedKeys = async (changes: Partial<StripeKeys> = {}): Promise<string> => {
  const keys = { key: TEST_KEY, accountId: ACCOUNT, ...changes };
  return JSON.stringify({
    provider: "stripe", mode: "test", ready: true, webhook: { secret: SAVED_SECRET, endpointId: "we_saved1", url: WEBHOOK_URL },
    binding: await keyBinding(keys.key, keys.accountId), ...keys, ...changes,
  });
};
export const savedAnetKeys = async (changes: Partial<AnetKeys> = {}): Promise<string> => {
  const keys = { provider: "authorize_net" as const, mode: "test" as const, merchantId: MERCHANT, apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY, ...changes };
  return JSON.stringify({ ready: true, webhook: { webhookId: "demo-hook", url: ANET_WEBHOOK_URL }, binding: await anetBinding(keys), ...keys });
};

type Runtime = Awaited<ReturnType<typeof EmDashRuntime.create>>;
type Dependencies = Parameters<typeof EmDashRuntime.create>[0];
type Headers_ = Record<string, string>;
export type RouteAnswer<T = Record<string, unknown>> = { ok: true; data: T } | { ok: false; code: string; message: string };

const ROUTES = [
  [/^\/_emdash\/api\/plugins\/(?<pluginId>[^/]+)\/(?<path>.+)$/, pluginRoutes],
  [/^\/_emdash\/api\/admin\/plugins\/(?<id>[^/]+)\/settings$/, pluginSettings],
  [/^\/_emdash\/api\/admin\/api-tokens$/, apiTokens],
] as const;

export async function directHost({ siteUrl = "https://shop.example", stripe = fakeStripe(), plugin = {} }: { siteUrl?: string; stripe?: FakeStripe; plugin?: PluginParts } = {}) {
  let runtime!: Runtime;
  const anet = fakeAnet();
  const provider: typeof fetch = (input, init) =>
    (new URL(input instanceof Request ? input.url : String(input)).hostname.endsWith("authorize.net") ? anet : stripe).fetch(input as string, init);
  const create = EmDashRuntime.create.bind(EmDashRuntime);
  const spy = vi.spyOn(EmDashRuntime, "create").mockImplementation(async (deps: Dependencies) => {
    runtime = await create({
      ...deps,
      // The same runner the test host builds, with the providers' answers behind EmDash's own HTTP policy.
      createSandboxRunner: options => new CloudflareSandboxRunner({
        ...options, httpFetch: provider, isolateKey: crypto.randomUUID(),
      }),
    });
    return runtime;
  });
  const host = await withPlugin(plugin, async () => {
    const started = await createPluginRuntimeTestHost({ site: { url: siteUrl } });
    // EmDash shares one sandbox runner per process: on a database another host still has open, this drops that host's.
    if (plugin.manifest) await started.restart();
    return started;
  }).finally(() => spy.mockRestore());
  const pluginId = host.manifest.id;
  const users = createKyselyAdapter(runtime.db);
  const sessions = new Map<string, { user: { id: string } }>();

  /** A request from outside, through EmDash's auth middleware and its own route module. */
  async function http(method: string, path: string, body: BodyInit | object | undefined, headers: Headers_ = {}) {
    const url = new URL(`/_emdash/api${path}`, "https://shop.example");
    const raw = typeof body === "string" || body instanceof Uint8Array;
    const request = new Request(url, {
      method, body: body === undefined ? undefined : raw ? body as BodyInit : JSON.stringify(body),
      headers: { "Content-Type": "application/json", "X-EmDash-Request": "1", ...headers },
    });
    const route = ROUTES.find(([pattern]) => pattern.test(url.pathname));
    const session = sessions.get(/astro-session=([^;]+)/.exec(headers.Cookie ?? "")?.[1] ?? "");
    const context = {
      url, request, locals: { emdash: runtime }, params: { ...route?.[0].exec(url.pathname)?.groups },
      session: { get: async (name: "user") => session?.[name] },
    };
    const handlers = route?.[1] as unknown as Record<string, ((context: unknown) => Promise<Response>) | undefined>;
    const answer = await auth(context as never, () => handlers?.[method]?.(context) ?? Promise.resolve(new Response(null, { status: 405 }))) as Response;
    const text = await answer.text();
    return { status: answer.status, body: (text ? JSON.parse(text) : {}) as { data?: Record<string, unknown>; error?: { code: string; message: string } } };
  }

  /** The store's own server code: EmDash's in-process dispatch, with nobody signed in. */
  async function trusted<T = Record<string, unknown>>(route: string, input: object | Uint8Array, headers: Headers_ = {}): Promise<RouteAnswer<T>> {
    const bytes = input instanceof Uint8Array;
    const answer = await runtime.handlePluginApiRoute(pluginId, "POST", `/${route}`, new Request(
      `https://shop.example/_emdash/api/plugins/${pluginId}/${route}`,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: bytes ? input as unknown as BodyInit : JSON.stringify(input) },
    ));
    if (answer.success) {
      if (route === "settlement/start" && !bytes) {
        const data = answer.data as { session?: { sessionId?: string } } | undefined;
        const minor = (input as { lock?: { payment?: { total?: { minor?: string } } } })?.lock?.payment?.total?.minor;
        if (data?.session?.sessionId && minor) {
          anet.lastAttempt = { invoice: data.session.sessionId, amount: Number(minor) };
        }
      }
      return { ok: true, data: answer.data as T };
    }
    const message = answer.error?.message ?? "";
    return { ok: false, code: /\b([A-Z]+(?:_[A-Z]+)+): /.exec(message)?.[1] ?? String(answer.error?.code), message };
  }
  async function call<T = Record<string, unknown>>(route: string, input: object | Uint8Array, headers?: Headers_): Promise<T> {
    const answer = await trusted<T>(route, input, headers);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.data;
  }

  return {
    ...host, stripe, anet, http, trusted, call, pluginId,
    async signIn(email: string, role: 40 | 50): Promise<Headers_> {
      const user = await users.createUser({ email, name: "Demo", role, emailVerified: true });
      const id = crypto.randomUUID();
      sessions.set(id, { user: { id: user.id } });
      return { Cookie: `astro-session=${id}` };
    },
    /** Made on EmDash's own API tokens route. */
    async apiToken(admin: Headers_, scopes: string[]): Promise<Headers_> {
      const made = await http("POST", "/admin/api-tokens", { name: "demo", scopes }, admin);
      assert.equal(made.status, 201, JSON.stringify(made));
      return { Authorization: `Bearer ${String(made.body.data?.token)}` };
    },
    /** Saved through EmDash's settings code, so they are encrypted as in a real store. */
    async connect(keys: Partial<StripeKeys> = {}) {
      await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()), provider_keys: await savedKeys(keys) });
    },
    async connectAnet(keys: Partial<AnetKeys> = {}) {
      await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(await proofRing()), provider_keys: await savedAnetKeys(keys) });
    },
    async setting<T>(key: string): Promise<T | null> {
      const raw = await host.inspect.settings.raw(key);
      if (raw === null || raw === undefined) return null;
      const parsed = JSON.parse(await decodePluginSettingValue<string>(pluginId, key, raw, host.manifest.admin.settingsSchema!,
        await resolvePluginEncryptionKeys({ EMDASH_ENCRYPTION_KEY: encryptionKey }))) as unknown;
      if (key === "provider_keys" && parsed && typeof parsed === "object" && "active" in parsed) {
        return ((parsed as { active: T | null }).active ?? null) as T | null;
      }
      return parsed as T;
    },
    rows: async () => ({
      attempts: await host.inspect.storage.list("attempts"),
      operations: await host.inspect.storage.list("operations"),
      ledger: await host.inspect.storage.list("ledger"),
    }),
  };
}
export type DirectHost = Awaited<ReturnType<typeof directHost>>;

/** Every call the sandboxed plugin makes out of its isolate, which is what EmDash's limit of 30 counts. */
export function countBridgeCalls(limit = 30) {
  const calls: string[] = [];
  const spies = (["settingsGet", "settingsGetVersioned", "settingsCompareAndSet", "settingsCompareAndDelete", "storageGet", "storageGetMany",
    "storageGetVersioned", "storageCompareAndSet", "storageCompareAndDelete", "storageUpdateIf", "storageQuery", "storagePut", "storageDelete",
    "storageCount", "httpFetch"] as const).map(name => {
    const original = PluginBridge.prototype[name] as (...args: unknown[]) => Promise<unknown>;
    return vi.spyOn(PluginBridge.prototype, name).mockImplementation(async function (this: unknown, ...args: unknown[]) {
      calls.push(name);
      if (calls.length > limit) {
        throw new Error(`bridge call ${calls.length} exceeded ${limit}: ${name}`);
      }
      return original.apply(this, args);
    } as never);
  });
  return { calls, restore: () => spies.forEach(spy => spy.mockRestore()) };
}
