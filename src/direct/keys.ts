import type { PluginContext } from "emdash/plugin";
import { checkAuthorizeNetAccount } from "../authorize-net/config.js";
import { isRecord, isWebhookSecret, stripeKeyMode, type JsonRecord, type SavedWebhook } from "./stripe.js";
import type { DirectMode, DirectProvider } from "./types.js";

/** Secret setting holding the store's own provider key. EmDash encrypts it at rest. */
export const PROVIDER_KEYS_SETTING = "provider_keys";
/** Maximum outgoing account keys retained while draining open payments, refunds, or ledger rows. */
export const MAX_DRAINING_KEYS = 4;

export interface StripeKeys {
  provider: "stripe";
  key: string;
  mode: DirectMode;
  /** The account Stripe said this key belongs to when it was saved. */
  accountId: string;
  /** Ties `key` to `accountId`, so a key swapped in by hand is refused before it is used. */
  binding: string;
  /** Whether the account could take live payments when it was last checked. */
  ready: boolean;
  /** Null when the store asks Stripe on a schedule instead. */
  webhook: SavedWebhook | null;
}

export interface AnetSecrets {
  apiLoginId: string;
  transactionKey: string;
  signatureKey: string;
}

export interface AnetKeys extends AnetSecrets {
  provider: "authorize_net";
  /** Only the exact word `live` means live. */
  mode: DirectMode;
  /** The gateway ID Authorize.net said these keys belong to when they were saved. */
  merchantId: string;
  /** Public Client Key used by AcceptUI.js SAQ-A lightbox. Discovered automatically; not part of `binding` so older keys backfill without re-paste. */
  clientKey?: string | null;
  /** Ties the three secrets to `merchantId` and `mode`, so a value swapped in by hand is refused before it is used. */
  binding: string;
  /** False while the account is in Authorize.net's Test Mode, where payments get no transaction and can't be found. */
  ready: boolean;
  /** Null when the store asks Authorize.net on a schedule instead. */
  webhook: { webhookId: string; url: string } | null;
}

export type DirectKey = StripeKeys | AnetKeys;
export interface AccountIdentity {
  provider: DirectProvider;
  merchantAccountId: string;
  mode: DirectMode;
}

export type SavedKeys =
  | { state: "none"; revision: string | null }
  /** Something is saved, but not by the keys screen, or it was changed since. */
  | { state: "invalid"; revision: string; provider: DirectProvider }
  /** No active checkout provider, while outgoing account keys remain retained to drain unfinished work. */
  | { state: "draining"; revision: string; active: null; draining: DirectKey[] }
  | { state: "saved"; revision: string; keys: DirectKey; active: DirectKey; draining: DirectKey[] };

export const keyIdentity = (keys: DirectKey): AccountIdentity => ({
  provider: keys.provider,
  merchantAccountId: keys.provider === "stripe" ? keys.accountId : keys.merchantId,
  mode: keys.mode,
});

export const sameAccountIdentity = (a: AccountIdentity, b: AccountIdentity): boolean =>
  a.provider === b.provider && a.merchantAccountId === b.merchantAccountId && a.mode === b.mode;

export const allSavedKeys = (saved: SavedKeys): DirectKey[] =>
  saved.state === "saved" ? [saved.active, ...saved.draining]
    : saved.state === "draining" ? [...saved.draining]
    : [];

export const findKeyForIdentity = (saved: SavedKeys, identity: AccountIdentity): DirectKey | null =>
  allSavedKeys(saved).find(key => sameAccountIdentity(keyIdentity(key), identity)) ?? null;

export const dedupeDraining = (keys: DirectKey[], active: DirectKey | null = null): DirectKey[] => {
  const seen = new Set<string>(active ? [active.binding] : []);
  const out: DirectKey[] = [];
  for (const key of keys) {
    if (seen.has(key.binding)) continue;
    seen.add(key.binding);
    out.push(key);
    if (out.length >= MAX_DRAINING_KEYS) break;
  }
  return out;
};

/** True when retaining `outgoing` alongside `existing` (excluding `nextActive`) would exceed `MAX_DRAINING_KEYS`. */
export const wouldOverflowDraining = (existing: DirectKey[], outgoing: DirectKey, nextActive: DirectKey | null = null): boolean => {
  const seen = new Set<string>(nextActive ? [nextActive.binding] : []);
  for (const key of existing) {
    if (key.binding !== nextActive?.binding) seen.add(key.binding);
  }
  if (outgoing.binding !== nextActive?.binding) seen.add(outgoing.binding);
  return seen.size > MAX_DRAINING_KEYS;
};

export const serializeProviderKeys = (active: DirectKey | null, draining: DirectKey[] = []): string =>
  JSON.stringify({ active, draining: dedupeDraining(draining, active) });

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export const keyBinding = (key: string, accountId: string) => sha256Hex(`stripe\n${accountId}\n${key}`);

export const anetBinding = ({ mode, merchantId, apiLoginId, transactionKey, signatureKey }: Omit<AnetKeys, "binding" | "ready" | "webhook" | "clientKey">) =>
  sha256Hex(["authorize_net", mode, merchantId, apiLoginId, transactionKey, signatureKey].join("\n"));

function parseClientKey(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "string" && value.trim().length > 0 && value.length <= 256) return value.trim();
  return null;
}

async function parseAnetKeys(saved: JsonRecord): Promise<AnetKeys | null> {
  const { ready, webhook } = saved;
  try {
    const { mode, merchantId } = checkAuthorizeNetAccount(saved);
    if (mode !== saved.mode || merchantId !== saved.merchantId) return null;
  } catch { return null; }
  const { mode, merchantId, apiLoginId, transactionKey, signatureKey, binding } = saved as unknown as AnetKeys;
  const clientKey = parseClientKey(saved.clientKey);
  const keys = { provider: "authorize_net" as const, mode, merchantId, apiLoginId, transactionKey, signatureKey };
  if (binding !== await anetBinding(keys) || typeof ready !== "boolean") return null;
  const withClient = clientKey !== undefined ? { ...keys, clientKey } : keys;
  if (webhook === null) return { ...withClient, binding, ready, webhook };
  if (!isRecord(webhook) || typeof webhook.webhookId !== "string" || typeof webhook.url !== "string") return null;
  return { ...withClient, binding, ready, webhook: { webhookId: webhook.webhookId, url: webhook.url } };
}

function isSavedWebhook(value: unknown): value is SavedWebhook {
  const textOrNull = (field: unknown) => field === null || (typeof field === "string" && field.length > 0);
  return isRecord(value) && isWebhookSecret(value.secret) && textOrNull(value.endpointId) && textOrNull(value.url);
}

async function parseStripeKeys(saved: JsonRecord): Promise<StripeKeys | null> {
  if (saved.provider !== "stripe" || typeof saved.key !== "string" || typeof saved.accountId !== "string") return null;
  const { key, accountId, ready, webhook } = saved;
  const mode = stripeKeyMode(key);
  if (!mode || saved.mode !== mode || saved.binding !== await keyBinding(key, accountId)) return null;
  if (typeof ready !== "boolean" || (webhook !== null && !isSavedWebhook(webhook))) return null;
  return { provider: "stripe", key, mode, accountId, binding: saved.binding, ready, webhook };
}

async function parseSingleKey(saved: unknown): Promise<DirectKey | null> {
  if (!isRecord(saved)) return null;
  if (saved.provider === "stripe") return parseStripeKeys(saved);
  if (saved.provider === "authorize_net") return parseAnetKeys(saved);
  return null;
}

/** One settings read. Reads both legacy flat keys and `{ active, draining }` envelopes seamlessly. */
export async function readProviderKeys(settings: Pick<PluginContext["settings"], "getVersioned">): Promise<SavedKeys> {
  const entry = await settings.getVersioned<string>(PROVIDER_KEYS_SETTING);
  if (!entry || entry.value === null || entry.value === "") return { state: "none", revision: entry?.revision ?? null };
  const { revision } = entry;
  let saved: unknown;
  // A JSON.parse message can quote its input, so the error is dropped.
  try { saved = JSON.parse(entry.value); } catch { saved = null; }

  if (isRecord(saved) && ("active" in saved || "draining" in saved)) {
    if (!Object.keys(saved).every(k => k === "active" || k === "draining")) {
      return { state: "invalid", revision, provider: "stripe" };
    }
    const rawActive = saved.active;
    const rawDraining = saved.draining ?? [];
    if (!Array.isArray(rawDraining) || rawDraining.length > MAX_DRAINING_KEYS) {
      return { state: "invalid", revision, provider: "stripe" };
    }
    const active = rawActive === null || rawActive === undefined ? null : await parseSingleKey(rawActive);
    if (rawActive !== null && rawActive !== undefined && !active) {
      const p = isRecord(rawActive) && rawActive.provider === "authorize_net" ? "authorize_net" : "stripe";
      return { state: "invalid", revision, provider: p };
    }
    const draining: DirectKey[] = [];
    for (const item of rawDraining) {
      const parsed = await parseSingleKey(item);
      if (!parsed) {
        const p = isRecord(item) && item.provider === "authorize_net" ? "authorize_net" : "stripe";
        return { state: "invalid", revision, provider: p };
      }
      draining.push(parsed);
    }
    const cleanDraining = dedupeDraining(draining, active);
    if (active) return { state: "saved", revision, keys: active, active, draining: cleanDraining };
    if (cleanDraining.length > 0) return { state: "draining", revision, active: null, draining: cleanDraining };
    return { state: "none", revision };
  }

  const provider = isRecord(saved) && saved.provider === "authorize_net" ? "authorize_net" : "stripe";
  const keys = await parseSingleKey(saved);
  return keys ? { state: "saved", revision, keys, active: keys, draining: [] } : { state: "invalid", revision, provider };
}
