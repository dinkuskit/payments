import {
  DIRECT_MODES,
  DIRECT_PROVIDERS,
  FINANCIAL_OPERATION_TYPES,
  type FinancialEventEvidence,
  type HostProofKeyRing,
  type SettlementIdentity,
  type SignedFinancialProof,
} from "./types.js";

/** Name of the secret setting holding the key ring, the same in Payments and Commerce. */
export const HOST_PROOF_KEY_SETTING = "host_proof_key";
export const FINANCIAL_EVENT_PURPOSE = "dinkuskit.financial_event.v1";
const HKDF_SALT = "dinkuskit/host-proof";
const HEX_32_BYTES = /^[0-9a-f]{64}$/;

const encoder = new TextEncoder();

/** The message is a fixed code; it never contains key material or order data. */
export class HostProofError extends Error {
  constructor(readonly code: "invalid_evidence" | "invalid_key_ring" | "invalid_root_key") {
    super(code);
    this.name = "HostProofError";
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const hasExactly = (value: unknown, fields: readonly string[]) => {
  const keys = isObject(value) ? Object.keys(value) : [];
  return keys.length === fields.length && fields.every(field => keys.includes(field));
};
const isIntegerFrom = (minimum: number) => (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
const isOneOf = (allowed: readonly string[]) => (value: unknown) =>
  typeof value === "string" && allowed.includes(value);

/**
 * Every signed field and its check, in the sorted order the canonical JSON uses.
 * Commerce refuses evidence that breaks one of these, so Payments must not sign it.
 */
const EVIDENCE_CHECKS: ReadonlyArray<readonly [keyof FinancialEventEvidence, (value: unknown) => boolean]> = [
  ["amountMinor", isIntegerFrom(0)],
  ["currency", value => typeof value === "string" && /^[A-Z]{3}$/.test(value)],
  ["lockVersion", isIntegerFrom(1)],
  ["merchantAccountId", isText],
  ["mode", isOneOf(DIRECT_MODES)],
  ["operationType", isOneOf(FINANCIAL_OPERATION_TYPES)],
  ["orderId", isText],
  ["provider", isOneOf(DIRECT_PROVIDERS)],
  ["providerOpId", isText],
  ["storeId", isText],
];

function pickChecked<T extends FinancialEventEvidence | SettlementIdentity>(source: T, checks: typeof EVIDENCE_CHECKS): T {
  if (!isObject(source)) throw new HostProofError("invalid_evidence");
  const picked: Record<string, unknown> = {};
  for (const [field, valid] of checks) {
    const value = source[field];
    if (!valid(value)) throw new HostProofError("invalid_evidence");
    picked[field] = value;
  }
  return picked as unknown as T;
}

/**
 * The ten signed fields and nothing else, checked, in canonical order. Send this
 * beside the proof: Commerce refuses evidence with extra fields, such as a whole
 * ledger row.
 */
export const financialEventEvidence = (source: FinancialEventEvidence): FinancialEventEvidence =>
  pickChecked(source, EVIDENCE_CHECKS);

const IDENTITY_CHECKS = EVIDENCE_CHECKS.filter(([field]) => field !== "operationType" && field !== "providerOpId");

/** The order and money facts alone, held to the same checks as signed evidence. */
export const settlementIdentity = (source: SettlementIdentity): SettlementIdentity =>
  pickChecked(source, IDENTITY_CHECKS);

/** The exact JSON both plugins sign. */
export const canonicalFinancialEvent = (source: FinancialEventEvidence): string =>
  JSON.stringify(financialEventEvidence(source));

/** Read the `host_proof_key` setting. A ring with a missing or malformed key is refused whole. */
export function parseHostProofKeyRing(setting: string): HostProofKeyRing {
  let ring: unknown;
  try {
    ring = JSON.parse(setting);
  } catch {
    // A JSON.parse message can quote its input, so the cause is not kept.
    throw new HostProofError("invalid_key_ring");
  }
  if (
    !isObject(ring) || !isText(ring.activeKid) || !isObject(ring.keys) ||
    !Object.hasOwn(ring.keys, ring.activeKid) ||
    !Object.entries(ring.keys).every(([kid, key]) => isText(kid) && typeof key === "string" && HEX_32_BYTES.test(key))
  ) throw new HostProofError("invalid_key_ring");
  return { activeKid: ring.activeKid, keys: ring.keys as Record<string, string> };
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/** Null for anything but 32 bytes of lowercase hex. */
function fromHex(hex: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof hex !== "string" || !HEX_32_BYTES.test(hex)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

const ringKey = (ring: HostProofKeyRing, kid: unknown) =>
  isObject(ring) && isObject(ring.keys) && isText(kid) && Object.hasOwn(ring.keys, kid) ? fromHex(ring.keys[kid]) : null;

async function financialEventMac(key: Uint8Array<ArrayBuffer>, canonicalJson: string): Promise<Uint8Array> {
  const hmacKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = encoder.encode(`${FINANCIAL_EVENT_PURPOSE}\n${canonicalJson}`);
  return new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, input));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

/** Sign with the active key. Call it when the proof is sent; never store the result. */
export async function signFinancialEvent(
  evidence: FinancialEventEvidence,
  ring: HostProofKeyRing,
): Promise<SignedFinancialProof> {
  const canonicalJson = canonicalFinancialEvent(evidence);
  const key = ringKey(ring, ring?.activeKid);
  if (!key) throw new HostProofError("invalid_key_ring");
  return { kid: ring.activeKid, signature: toHex(await financialEventMac(key, canonicalJson)) };
}

/**
 * False for anything that is not a valid proof of exactly this evidence. Extra
 * fields are refused, as Commerce does, because the proof does not cover them.
 */
export async function verifyFinancialEvent(
  evidence: FinancialEventEvidence,
  proof: SignedFinancialProof,
  ring: HostProofKeyRing,
): Promise<boolean> {
  if (!hasExactly(evidence, EVIDENCE_CHECKS.map(([field]) => field)) || !hasExactly(proof, ["kid", "signature"])) return false;
  const { kid, signature: hex } = proof;
  const signature = fromHex(hex);
  const key = ringKey(ring, kid);
  if (!signature || !key) return false;
  let canonicalJson: string;
  try {
    canonicalJson = canonicalFinancialEvent(evidence);
  } catch {
    return false;
  }
  return equalBytes(signature, await financialEventMac(key, canonicalJson));
}

/** Derive one key ring entry from the host's root secret. */
export async function deriveHostProofKeyHex(rootBytes: Uint8Array<ArrayBuffer>, kid: string): Promise<string> {
  if (!(rootBytes instanceof Uint8Array) || rootBytes.length < 32) throw new HostProofError("invalid_root_key");
  if (!isText(kid)) throw new HostProofError("invalid_key_ring");
  const root = await crypto.subtle.importKey("raw", rootBytes, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(HKDF_SALT), info: encoder.encode(kid) },
    root,
    256,
  );
  return toHex(new Uint8Array(bits));
}
