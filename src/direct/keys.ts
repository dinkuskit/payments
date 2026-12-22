import type { SettingsAccess } from "../registry/connection.js";
import { isRecord, isWebhookSecret, stripeKeyMode, type SavedWebhook } from "./stripe.js";
import type { DirectMode } from "./types.js";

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

export type SavedKeys =
  | { state: "none"; revision: string | null }
  /** Something is saved, but not by the keys screen, or it was changed since. */
  | { state: "invalid"; revision: string }
  | { state: "saved"; revision: string; keys: StripeKeys };

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export const keyBinding = (key: string, accountId: string) => sha256Hex(`stripe\n${accountId}\n${key}`);

function isSavedWebhook(value: unknown): value is SavedWebhook {
  const textOrNull = (field: unknown) => field === null || (typeof field === "string" && field.length > 0);
  return isRecord(value) && isWebhookSecret(value.secret) && textOrNull(value.endpointId) && textOrNull(value.url);
}

async function parseKeys(setting: unknown): Promise<StripeKeys | null> {
  if (typeof setting !== "string") return null;
  let saved: unknown;
  // A JSON.parse message can quote its input, so the error is dropped.
  try { saved = JSON.parse(setting); } catch { return null; }
  if (!isRecord(saved) || saved.provider !== "stripe" || typeof saved.key !== "string" || typeof saved.accountId !== "string") return null;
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
  const keys = await parseKeys(entry.value);
  return keys ? { state: "saved", revision: entry.revision, keys } : { state: "invalid", revision: entry.revision };
}
