import assert from "node:assert/strict";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { env } from "cloudflare:test";
import { decodePluginSettingValue, isEncryptedPluginSetting, resolvePluginEncryptionKeys } from "emdash";
import { encryptionKey } from "./encryption-key.js";

export type Host = Awaited<ReturnType<typeof createPluginRuntimeTestHost>>;
export type PluginParts = { manifest?: Record<string, unknown>; code?: string };

/** Run `work` while the test host would load the built plugin with these parts replaced. */
export async function withPlugin<T>({ manifest, code }: PluginParts, work: () => Promise<T>): Promise<T> {
  const bindings = env as unknown as { EMDASH_PLUGIN_MANIFEST: string; EMDASH_PLUGIN_CODE: string };
  const { EMDASH_PLUGIN_MANIFEST, EMDASH_PLUGIN_CODE } = bindings;
  try {
    bindings.EMDASH_PLUGIN_MANIFEST = JSON.stringify({ ...JSON.parse(EMDASH_PLUGIN_MANIFEST), ...manifest });
    bindings.EMDASH_PLUGIN_CODE = code ?? EMDASH_PLUGIN_CODE;
    return await work();
  } finally { Object.assign(bindings, { EMDASH_PLUGIN_MANIFEST, EMDASH_PLUGIN_CODE }); }
}

/** Start EmDash on this worker's D1. Dispose the first host last: disposing one empties D1. */
export const boot = (parts: PluginParts = {}): Promise<Host> =>
  withPlugin(parts, () => createPluginRuntimeTestHost({ site: { url: "https://shop.example" } }));

// What v0.6.1 saved at the end of hosted Connect: an encrypted setting and a row in plugin KV.
export const SETTING = "registry_session";
export const CONTROL = "state:registry-v2-control";
const secretSchema = { [SETTING]: { type: "secret" as const, label: "Payments Registry session" } };

/** The old session, read the way v0.6.1 would, whatever this version's manifest declares. */
export async function savedSession(host: Host): Promise<Record<string, unknown>> {
  const raw = await host.inspect.settings.raw(SETTING);
  assert.ok(isEncryptedPluginSetting(raw), "the session is encrypted at rest");
  return JSON.parse(await decodePluginSettingValue<string>(host.manifest.id, SETTING, raw, secretSchema,
    await resolvePluginEncryptionKeys({ EMDASH_ENCRYPTION_KEY: encryptionKey }))) as Record<string, unknown>;
}
/** The stored bytes, to show that nothing touched them. */
export const legacyRows = async (host: Host) =>
  ({ setting: await host.inspect.settings.raw(SETTING), control: await host.inspect.kv.get<Record<string, unknown>>(CONTROL) });
