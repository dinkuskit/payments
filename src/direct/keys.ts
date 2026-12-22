import { checkAuthorizeNetAccount } from "../authorize-net/config.js";
import type { SettingsAccess } from "../registry/connection.js";
import { isRecord, isWebhookSecret, stripeKeyMode, type JsonRecord, type SavedWebhook } from "./stripe.js";
import type { DirectMode, DirectProvider } from "./types.js";

/** Secret setting holding the store's own provider key. EmDash encrypts it at rest. */
export const PROVIDER_KEYS_SETTING = "provider_keys";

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
  /** Ties the three secrets to `merchantId` and `mode`, so a value swapped in by hand is refused before it is used. */
  binding: string;
  /** False while the account is in Authorize.net's Test Mode, where payments get no transaction and can't be found. */
  ready: boolean;
  /** Null when the store asks Authorize.net on a schedule instead. */
  webhook: { webhookId: string; url: string } | null;
}

export type SavedKeys =
  | { state: "none"; revision: string | null }
  /** Something is saved, but not by the keys screen, or it was changed since. */
  | { state: "invalid"; revision: string; provider: DirectProvider }
  | { state: "saved"; revision: string; keys: StripeKeys | AnetKeys };

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export const keyBinding = (key: string, accountId: string) => sha256Hex(`stripe\n${accountId}\n${key}`);

export const anetBinding = ({ mode, merchantId, apiLoginId, transactionKey, signatureKey }: Omit<AnetKeys, "binding" | "ready" | "webhook">) =>
  sha256Hex(["authorize_net", mode, merchantId, apiLoginId, transactionKey, signatureKey].join("\n"));

async function parseAnetKeys(saved: JsonRecord): Promise<AnetKeys | null> {
  const { ready, webhook } = saved;
  try {
    const { mode, merchantId } = checkAuthorizeNetAccount(saved);
    if (mode !== saved.mode || merchantId !== saved.merchantId) return null;
  } catch { return null; }
  const { mode, merchantId, apiLoginId, transactionKey, signatureKey, binding } = saved as unknown as AnetKeys;
  const keys = { provider: "authorize_net" as const, mode, merchantId, apiLoginId, transactionKey, signatureKey };
  if (binding !== await anetBinding(keys) || typeof ready !== "boolean") return null;
  if (webhook === null) return { ...keys, binding, ready, webhook };
  if (!isRecord(webhook) || typeof webhook.webhookId !== "string" || typeof webhook.url !== "string") return null;
  return { ...keys, binding, ready, webhook: { webhookId: webhook.webhookId, url: webhook.url } };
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

/** One settings read. */
export async function readProviderKeys(settings: Pick<SettingsAccess, "getVersioned">): Promise<SavedKeys> {
  const entry = await settings.getVersioned<string>(PROVIDER_KEYS_SETTING);
  if (!entry || entry.value === null || entry.value === "") return { state: "none", revision: entry?.revision ?? null };
  const { revision } = entry;
  let saved: unknown;
  // A JSON.parse message can quote its input, so the error is dropped.
  try { saved = JSON.parse(entry.value); } catch { saved = null; }
  const provider = isRecord(saved) && saved.provider === "authorize_net" ? "authorize_net" : "stripe";
  const keys = !isRecord(saved) ? null : provider === "stripe" ? await parseStripeKeys(saved) : await parseAnetKeys(saved);
  return keys ? { state: "saved", revision, keys } : { state: "invalid", revision, provider };
}
