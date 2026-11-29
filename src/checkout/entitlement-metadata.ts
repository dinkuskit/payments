/**
 * Bounded storefront entitlement metadata (dinkuskit/payments#125).
 *
 * Commerce/the storefront may attach a small string map (for example a
 * customer `account_id` or a digital-credit SKU) to a checkout attempt.
 * Payments namespacing keeps it from ever colliding with its own reserved
 * Stripe metadata: caller key `account_id` is sent to Stripe as
 * `storefront_account_id`, and a caller key starting with `dinkus_` is
 * rejected before provider contact, so `dinkus_attempt`,
 * `dinkus_binding` and `dinkus_site` can never be overwritten.
 */

export class EntitlementMetadataError extends Error {}

export const ENTITLEMENT_METADATA_MAX_KEYS = 8;
/** Caller key length; with the `storefront_` prefix this stays within Stripe's 40-character key limit. */
export const ENTITLEMENT_METADATA_MAX_KEY_LENGTH = 29;
export const ENTITLEMENT_METADATA_MAX_VALUE_LENGTH = 200;
export const ENTITLEMENT_METADATA_STRIPE_PREFIX = "storefront_";

export const RESERVED_CHECKOUT_METADATA_KEYS = ["dinkus_attempt", "dinkus_binding", "dinkus_site"] as const;

const KEY_PATTERN = /^[a-z][a-z0-9_]*$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

export type EntitlementMetadata = Readonly<Record<string, string>>;

/** Returns a sorted, detached copy, or null when the value is not valid bounded entitlement metadata. */
export function canonicalizeEntitlementMetadata(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return null;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > ENTITLEMENT_METADATA_MAX_KEYS) return null;
  const canonical: Record<string, string> = {};
  for (const [key, entry] of entries) {
    if (key.length > ENTITLEMENT_METADATA_MAX_KEY_LENGTH || !KEY_PATTERN.test(key)) return null;
    if (key.startsWith("dinkus_")) return null;
    if (typeof entry !== "string" || entry.length === 0 || entry.length > ENTITLEMENT_METADATA_MAX_VALUE_LENGTH) return null;
    if (!PRINTABLE_ASCII.test(entry)) return null;
    canonical[key] = entry;
  }
  return Object.fromEntries(Object.entries(canonical).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function validateEntitlementMetadata(value: unknown): Record<string, string> {
  const canonical = canonicalizeEntitlementMetadata(value);
  if (!canonical) throw new EntitlementMetadataError("invalid_entitlement_metadata");
  return canonical;
}

/** Namespaces validated caller keys for Stripe; reserved `dinkus_*` keys are never produced here. */
export function toStripeEntitlementMetadata(metadata: EntitlementMetadata): Record<string, string> {
  const canonical = validateEntitlementMetadata(metadata);
  return Object.fromEntries(Object.entries(canonical).map(([key, entry]) => [`${ENTITLEMENT_METADATA_STRIPE_PREFIX}${key}`, entry]));
}

/** Reads validated entitlement metadata back out of a Stripe metadata map; invalid or foreign keys are ignored. */
export function entitlementMetadataFromStripe(metadata: Record<string, string>): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [key, entry] of Object.entries(metadata)) {
    if (!key.startsWith(ENTITLEMENT_METADATA_STRIPE_PREFIX)) continue;
    found[key.slice(ENTITLEMENT_METADATA_STRIPE_PREFIX.length)] = entry;
  }
  if (Object.keys(found).length === 0) return {};
  return canonicalizeEntitlementMetadata(found) ?? {};
}

export function entitlementMetadataEqual(a: EntitlementMetadata | undefined, b: EntitlementMetadata | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const left = canonicalizeEntitlementMetadata(a);
  const right = canonicalizeEntitlementMetadata(b);
  return left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right);
}
