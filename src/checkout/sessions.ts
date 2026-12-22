import {
  CURRENT_PAYMENT_WINDOW_MAX_SECONDS,
  CURRENT_PAYMENT_WINDOW_MIN_SECONDS,
  CHECKOUT_PRICING_SCHEMA,
  LEGACY_EXACT_PAYMENT_WINDOW_SECONDS,
  paymentRequestHandoff,
  type CheckoutLine,
  type CheckoutPricingSnapshot,
  type CheckoutPaymentPort,
  type CurrentPaymentRequest,
  type LegacyExact1800PaymentRequest,
  type Money,
  type PaymentOutcome,
  type PaymentRequest,
  type PaymentSession,
  type PaymentWindowPolicyKind,
} from "../commerce/checkout-port.js";
import type { CheckoutBinding, Mode, Principal } from "../hosted/connection.js";
import { createPricedChargeLines, CURRENT_CHARGE_LINE_MAPPING, type ChargeLineMapping, type CheckoutChargeLine } from "./charge-lines.js";

export class CheckoutError extends Error {}

/**
 * A provider adapter throws this when the provider DID respond and
 * conclusively rejected the request before creating any session, so no
 * session exists under the idempotency key and none can be created
 * (replaying the key can only return the same rejection). Only a
 * documented pre-creation validation qualifies; transport failures, 5xx,
 * and generic 4xx ambiguity keep the claim and answer `unknown`.
 */
export class NotCreatedError extends Error {
  readonly code: "amount_too_small";
  constructor(code: "amount_too_small") {
    super("not_created");
    this.code = code;
  }
}

// Stripe retains idempotency results for at least 24 hours. Stop early rather
// than create a second session after an unacknowledged request ages out.
export const CREATION_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
export const STRIPE_MIN_EXPIRES_AT_SECONDS = 1800;
const SESSION_ID_PATTERN = /^cs_(?:test_|live_)?[A-Za-z0-9]+$/;

const MINOR_PATTERN = /^(0|[1-9][0-9]*)$/;
const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_ID_LENGTH = 200;
const MAX_LINE_NAME_LENGTH = 500;
const MAX_LINE_OPTIONS_LENGTH = 200;

export type LatestCharge =
  | { state: "absent" }
  | { state: "known"; status: string }
  | { state: "unknown" };

export interface AttemptRecord {
  attemptId: string;
  bindingRef: string;
  stripeAccountId: string;
  mode: Mode;
  siteId: string;
  requestFingerprint: string;
  lines: CheckoutLine[];
  amountMinor: string;
  currency: "USD";
  claimedAtMs: number;
  requestedExpiresAtSeconds: number;
  providerCreatedAtSeconds: number | null;
  providerExpiresAtSeconds: number | null;
  idempotencyKey: string;
  successUrl: string;
  cancelUrl: string;
  stripeSessionId: string | null;
  redirectUrl: string | null;
  policyKind?: PaymentWindowPolicyKind;
  pricing?: CheckoutPricingSnapshot;
  mappingVersion?: ChargeLineMapping;
  chargeLines?: CheckoutChargeLine[];
  /** Pinned at claim so a same-key retry resends the exact original request; absent on older attempts. */
  checkoutText?: "test-card-v1";
  /**
   * Conclusively rejected by the provider BEFORE any session was created
   * (Stripe's deterministic `amount_too_small` validation). The rejection is
   * stored on the durable claim so this attempt answers `not-created` and
   * never contacts the provider again; Commerce can unfreeze the cart and
   * the shopper can start a new attempt.
   */
  terminalRejection?: "amount_too_small";
}

export interface AttemptStore {
  transaction<T>(fn: (state: {
    read(attemptId: string): AttemptRecord | null;
    write(value: AttemptRecord): void;
  }) => T): T;
}

export interface ProviderSession {
  id: string;
  url: string | null;
  status: string;
  paymentStatus: string;
  amountTotal: number;
  currency: string;
  created: number;
  expiresAt: number;
  livemode: boolean;
  /** null: Stripe reports no PaymentIntent. undefined: Stripe did not say. */
  paymentIntentId?: string | null;
  metadata: Record<string, string>;
  paymentMethodTypes: string[];
}

export interface ProviderPaymentIntent {
  id: string;
  status: string;
  amount: number;
  currency: string;
  latestCharge: LatestCharge;
}

export interface CheckoutProvider {
  createSession(input: {
    attemptId: string;
    bindingRef: string;
    siteId: string;
    stripeAccountId: string;
    lines: PaymentRequest["lines"];
    total: Money;
    pricing?: CheckoutPricingSnapshot;
    chargeLines?: CheckoutChargeLine[];
    /** How chargeLines were made; a retry keeps the attempt's own. Absent means current. */
    mappingVersion?: ChargeLineMapping;
    expiresAtSeconds: number;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey: string;
    testCardMessage?: boolean;
  }): Promise<ProviderSession>;
  retrieveSession(sessionId: string, stripeAccountId: string): Promise<ProviderSession>;
  retrievePaymentIntent(paymentIntentId: string, stripeAccountId: string): Promise<ProviderPaymentIntent>;
}

export function parseMinorUnits(minor: string): bigint {
  if (!MINOR_PATTERN.test(minor)) throw new CheckoutError("invalid_amount");
  const value = BigInt(minor);
  if (value > MAX_SAFE_MINOR) throw new CheckoutError("invalid_amount");
  return value;
}

function canonicalizeLine(line: CheckoutLine): CheckoutLine {
  return {
    catalogItemId: line.catalogItemId,
    quantity: line.quantity,
    name: line.name,
    unitPrice: { currency: "USD", minor: line.unitPrice.minor },
    ...(Object.hasOwn(line, "options") ? { options: line.options } : {}),
  };
}

function canonicalizePricing(pricing: CheckoutPricingSnapshot): CheckoutPricingSnapshot {
  return {
    schema: CHECKOUT_PRICING_SCHEMA,
    merchandiseSubtotal: { currency: "USD", minor: pricing.merchandiseSubtotal.minor },
    couponDiscount: { currency: "USD", minor: pricing.couponDiscount.minor },
    netMerchandise: { currency: "USD", minor: pricing.netMerchandise.minor },
    shipping: {
      configurationId: pricing.shipping.configurationId,
      revision: pricing.shipping.revision,
      mode: pricing.shipping.mode,
      charge: { currency: "USD", minor: pricing.shipping.charge.minor },
    },
    ...(pricing.tax ? { tax: { currency: "USD" as const, minor: pricing.tax.minor } } : {}),
    finalTotal: { currency: "USD", minor: pricing.finalTotal.minor },
    lines: pricing.lines.map(line => ({
      catalogItemId: line.catalogItemId,
      quantity: line.quantity,
      unitPrice: { currency: "USD", minor: line.unitPrice.minor },
      lineSubtotal: { currency: "USD", minor: line.lineSubtotal.minor },
      discount: { currency: "USD", minor: line.discount.minor },
      netAmount: { currency: "USD", minor: line.netAmount.minor },
      ...(line.tax ? { tax: { currency: "USD" as const, minor: line.tax.minor } } : {}),
    })),
  };
}

function canonicalizeLegacyRequest(request: LegacyExact1800PaymentRequest): LegacyExact1800PaymentRequest {
  return {
    attemptId: request.attemptId,
    bindingRef: request.bindingRef,
    lines: request.lines.map(canonicalizeLine),
    total: { currency: "USD", minor: request.total.minor },
    paymentWindowSeconds: LEGACY_EXACT_PAYMENT_WINDOW_SECONDS,
    paymentMethods: ["card"],
  };
}

function canonicalizeCurrentRequest(request: CurrentPaymentRequest): CurrentPaymentRequest {
  return {
    attemptId: request.attemptId,
    bindingRef: request.bindingRef,
    lines: request.lines.map(canonicalizeLine),
    total: { currency: "USD", minor: request.total.minor },
    ...(request.pricing ? { pricing: canonicalizePricing(request.pricing) } : {}),
    paymentWindow: {
      minSeconds: CURRENT_PAYMENT_WINDOW_MIN_SECONDS,
      maxSeconds: CURRENT_PAYMENT_WINDOW_MAX_SECONDS,
    },
    paymentMethods: ["card"],
  };
}

export function canonicalizePaymentRequest(request: PaymentRequest): PaymentRequest {
  const handoff = paymentRequestHandoff(request);
  if (!handoff) throw new CheckoutError("invalid_request");
  if (handoff.kind === "current-bounded-1800-1860") return canonicalizeCurrentRequest(handoff.request);
  return canonicalizeLegacyRequest(handoff.request);
}

function legacyFingerprint(canonical: LegacyExact1800PaymentRequest): string {
  return JSON.stringify({
    attemptId: canonical.attemptId,
    bindingRef: canonical.bindingRef,
    lines: canonical.lines,
    total: canonical.total,
    paymentWindowSeconds: canonical.paymentWindowSeconds,
    paymentMethods: canonical.paymentMethods,
  });
}

function currentFingerprint(canonical: CurrentPaymentRequest): string {
  return JSON.stringify({
    attemptId: canonical.attemptId,
    bindingRef: canonical.bindingRef,
    lines: canonical.lines,
    total: canonical.total,
    ...(canonical.pricing ? { pricing: canonical.pricing } : {}),
    paymentWindow: {
      minSeconds: canonical.paymentWindow.minSeconds,
      maxSeconds: canonical.paymentWindow.maxSeconds,
    },
    paymentMethods: canonical.paymentMethods,
  });
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => own.includes(key));
}

function text(value: unknown, maxLength = MAX_ID_LENGTH): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function pricingMoney(value: unknown): bigint {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !exactKeys(value, ["currency", "minor"])) throw new CheckoutError("invalid_pricing");
  const money = value as { currency: unknown; minor: unknown };
  if (money.currency !== "USD" || typeof money.minor !== "string") throw new CheckoutError("invalid_pricing");
  return parseMinorUnits(money.minor);
}

/**
 * Sales tax (dinkuskit/tax ledger tax-picks-rate-commerce-does-math): Commerce sends `tax` on the snapshot and on every
 * line only for a checkout the Tax plugin priced, never on one it did not, and the total is net + shipping + tax.
 */
function validatePricing(pricing: CheckoutPricingSnapshot, originalLines: CheckoutLine[], requestTotal: Money): void {
  const taxed = Boolean(pricing) && typeof pricing === "object" && Object.hasOwn(pricing, "tax");
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing) ||
      !exactKeys(pricing, ["schema", "merchandiseSubtotal", "couponDiscount", "netMerchandise", "shipping", "finalTotal", "lines", ...(taxed ? ["tax"] : [])])) {
    throw new CheckoutError("invalid_pricing");
  }
  const tax = taxed ? pricingMoney(pricing.tax) : 0n;
  if (tax < 0n) throw new CheckoutError("invalid_pricing");
  if (pricing.schema !== CHECKOUT_PRICING_SCHEMA || !Array.isArray(pricing.lines) ||
      pricing.lines.length !== originalLines.length) throw new CheckoutError("invalid_pricing");
  const merchandise = pricingMoney(pricing.merchandiseSubtotal);
  const couponDiscount = pricingMoney(pricing.couponDiscount);
  const netMerchandise = pricingMoney(pricing.netMerchandise);
  const finalTotal = pricingMoney(pricing.finalTotal);
  if (pricing.finalTotal.minor !== requestTotal.minor || finalTotal === 0n) throw new CheckoutError("invalid_pricing");
  if (!pricing.shipping || typeof pricing.shipping !== "object" || Array.isArray(pricing.shipping) ||
      !exactKeys(pricing.shipping, ["configurationId", "revision", "mode", "charge"]) ||
      !text(pricing.shipping.configurationId) || !Number.isSafeInteger(pricing.shipping.revision) ||
      pricing.shipping.revision < 1 || (pricing.shipping.mode !== "free" && pricing.shipping.mode !== "flat")) {
    throw new CheckoutError("invalid_pricing");
  }
  const shipping = pricingMoney(pricing.shipping.charge);
  if (pricing.shipping.mode === "free" && shipping !== 0n) throw new CheckoutError("invalid_pricing");
  let lineSubtotal = 0n, lineDiscount = 0n, lineNet = 0n, lineTax = 0n;
  for (let i = 0; i < originalLines.length; i++) {
    const original = originalLines[i];
    const line = pricing.lines[i];
    if (!line || typeof line !== "object" || Array.isArray(line) ||
        !exactKeys(line, ["catalogItemId", "quantity", "unitPrice", "lineSubtotal", "discount", "netAmount", ...(taxed ? ["tax"] : [])]) ||
        line.catalogItemId !== original.catalogItemId || line.quantity !== original.quantity ||
        !Number.isSafeInteger(line.quantity) || line.quantity < 1 ||
        !line.unitPrice || typeof line.unitPrice !== "object" ||
        Array.isArray(line.unitPrice) ||
        line.unitPrice.currency !== "USD" || line.unitPrice.minor !== original.unitPrice.minor) {
      throw new CheckoutError("invalid_pricing");
    }
    const unit = pricingMoney(line.unitPrice);
    const subtotal = pricingMoney(line.lineSubtotal);
    const discount = pricingMoney(line.discount);
    const net = pricingMoney(line.netAmount);
    const taxOnLine = taxed ? pricingMoney(line.tax) : 0n;
    if (unit * BigInt(line.quantity) !== subtotal || discount > subtotal || subtotal - discount !== net || taxOnLine < 0n) {
      throw new CheckoutError("invalid_pricing");
    }
    lineSubtotal += subtotal; lineDiscount += discount; lineNet += net; lineTax += taxOnLine;
  }
  // The lines' tax is all of it but shipping's, which is never below zero.
  if (lineSubtotal !== merchandise || lineDiscount !== couponDiscount ||
      merchandise < couponDiscount || merchandise - couponDiscount !== netMerchandise || lineTax > tax ||
      netMerchandise + shipping + tax !== finalTotal) throw new CheckoutError("invalid_pricing");
}

export function requestFingerprint(request: PaymentRequest): string {
  const canonical = canonicalizePaymentRequest(request);
  const handoff = paymentRequestHandoff(canonical);
  if (!handoff) throw new CheckoutError("invalid_request");
  if (handoff.kind === "current-bounded-1800-1860") return currentFingerprint(handoff.request);
  return legacyFingerprint(handoff.request);
}

export function assertStripeLineItemLimit(request: PaymentRequest, mapping: ChargeLineMapping = CURRENT_CHARGE_LINE_MAPPING): void {
  if (!("pricing" in request) || !request.pricing) return;
  // The same count Stripe will see: each mapped merchandise line, then Shipping and Sales tax when above zero.
  const merchandiseLines = mapping === "stripe-whole-line-v3"
    ? request.pricing.lines.length
    : request.pricing.lines.filter(line => BigInt(line.netAmount.minor) > 0n).length;
  if (merchandiseLines +
      (BigInt(request.pricing.shipping.charge.minor) > 0n ? 1 : 0) +
      (BigInt(request.pricing.tax?.minor ?? "0") > 0n ? 1 : 0) > 100) {
    throw new CheckoutError("stripe_line_item_limit");
  }
}

export function validatePaymentRequest(request: PaymentRequest): PaymentRequest {
  if (!request || typeof request !== "object") throw new CheckoutError("invalid_request");
  if (!text(request.attemptId) || !text(request.bindingRef)) throw new CheckoutError("invalid_request");
  const handoff = paymentRequestHandoff(request);
  if (!handoff) throw new CheckoutError("invalid_request");
  const requestKeys = handoff.kind === "current-bounded-1800-1860"
    ? ["attemptId", "bindingRef", "lines", "total", "paymentMethods", "paymentWindow", ...(Object.hasOwn(request, "pricing") ? ["pricing"] : [])]
    : ["attemptId", "bindingRef", "lines", "total", "paymentMethods", "paymentWindowSeconds"];
  if (!exactKeys(request, requestKeys)) throw new CheckoutError("invalid_request");
  if (!Array.isArray(request.paymentMethods) || request.paymentMethods.length !== 1 || request.paymentMethods[0] !== "card") {
    throw new CheckoutError("invalid_request");
  }
  if (!request.total || typeof request.total !== "object" || Array.isArray(request.total) ||
      !exactKeys(request.total, ["currency", "minor"]) ||
      request.total.currency !== "USD" || typeof request.total.minor !== "string") throw new CheckoutError("invalid_amount");
  const totalMinor = parseMinorUnits(request.total.minor);
  if (totalMinor <= 0n) throw new CheckoutError("invalid_amount");
  if (!Array.isArray(request.lines) || request.lines.length === 0 || request.lines.length > 100) throw new CheckoutError("invalid_request");
  let sum = 0n;
  for (const line of request.lines) {
    if (!line || typeof line !== "object" || Array.isArray(line) ||
        !exactKeys(line, ["catalogItemId", "quantity", "name", "unitPrice", ...(Object.hasOwn(line, "options") ? ["options"] : [])]) ||
        !text(line.catalogItemId) || !text(line.name, MAX_LINE_NAME_LENGTH) ||
        // Commerce sends the choices already made one line; anything else is not its text.
        (Object.hasOwn(line, "options") && (!text(line.options, MAX_LINE_OPTIONS_LENGTH) ||
          line.options !== line.options.trim() || /[\p{Cc}\u2028\u2029]/u.test(line.options)))) {
      throw new CheckoutError("invalid_request");
    }
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) throw new CheckoutError("invalid_request");
    if (!line.unitPrice || typeof line.unitPrice !== "object" || Array.isArray(line.unitPrice) ||
        !exactKeys(line.unitPrice, ["currency", "minor"]) ||
        line.unitPrice.currency !== "USD" || typeof line.unitPrice.minor !== "string") throw new CheckoutError("invalid_amount");
    sum += parseMinorUnits(line.unitPrice.minor) * BigInt(line.quantity);
    if (sum > MAX_SAFE_MINOR) throw new CheckoutError("invalid_amount");
  }
  if (!Object.hasOwn(request, "pricing") && sum !== totalMinor) throw new CheckoutError("invalid_amount");
  if (handoff.kind === "legacy-exact-1800" && Object.hasOwn(request, "pricing")) throw new CheckoutError("invalid_request");
  if (handoff.kind === "current-bounded-1800-1860" && Object.hasOwn(request, "pricing")) {
    if (!request.pricing) throw new CheckoutError("invalid_pricing");
    pricingMoney(request.total);
    for (const line of request.lines) pricingMoney(line.unitPrice);
    validatePricing(request.pricing, request.lines, request.total);
  }
  return canonicalizePaymentRequest(request);
}

function epochSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function sessionIdOrThrow(id: string): string {
  if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id)) throw new CheckoutError("invalid_session_id");
  return id;
}

function redirectUrlOrThrow(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new CheckoutError("invalid_session_url"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new CheckoutError("invalid_session_url");
  if (parsed.hostname !== "checkout.stripe.com" || (parsed.port && parsed.port !== "443")) throw new CheckoutError("invalid_session_url");
  return url;
}

function storedSession(record: AttemptRecord): PaymentSession | null {
  if (!record.stripeSessionId || !record.redirectUrl) return null;
  const created = record.providerCreatedAtSeconds;
  const expires = record.providerExpiresAtSeconds;
  if (created === null || expires === null) return null;
  if (!Number.isSafeInteger(created) || !Number.isSafeInteger(expires)) return null;
  const duration = expires - created;
  if (!Number.isSafeInteger(duration)) return null;
  const policy: PaymentWindowPolicyKind = record.policyKind ?? "legacy-exact-1800";
  if (policy === "current-bounded-1800-1860") {
    if (duration < CURRENT_PAYMENT_WINDOW_MIN_SECONDS || duration > CURRENT_PAYMENT_WINDOW_MAX_SECONDS) return null;
  } else if (policy === "legacy-exact-1800") {
    if (duration !== LEGACY_EXACT_PAYMENT_WINDOW_SECONDS) return null;
  } else {
    return null;
  }
  return {
    sessionId: record.stripeSessionId,
    redirectUrl: record.redirectUrl,
    createdAt: created,
    expiresAt: expires,
  };
}

function assertBinding(record: AttemptRecord, binding: CheckoutBinding, request: PaymentRequest, principal: Principal) {
  if (binding.providerId !== "stripe") throw new CheckoutError("binding_provider_mismatch");
  if (record.siteId !== principal.siteId) throw new CheckoutError("binding_mismatch");
  if (record.bindingRef !== request.bindingRef || binding.bindingRef !== request.bindingRef) throw new CheckoutError("binding_mismatch");
  if (record.stripeAccountId !== binding.stripeAccountId || record.mode !== binding.mode) throw new CheckoutError("binding_mismatch");
  if (record.requestFingerprint !== requestFingerprint(request)) throw new CheckoutError("request_mutation");
  if ((record.pricing !== undefined) !== (request.pricing !== undefined)) throw new CheckoutError("request_mutation");
  if (record.pricing && request.pricing &&
      JSON.stringify(canonicalizePricing(record.pricing)) !== JSON.stringify(request.pricing)) throw new CheckoutError("request_mutation");
  if (record.amountMinor !== request.total.minor || record.currency !== request.total.currency) throw new CheckoutError("request_mutation");
}

function assertProviderSession(record: AttemptRecord, session: ProviderSession) {
  if (session.id !== record.stripeSessionId) throw new CheckoutError("session_mismatch");
  if (session.livemode !== (record.mode === "live")) throw new CheckoutError("mode_mismatch");
  if (session.currency !== "usd") throw new CheckoutError("currency_mismatch");
  if (String(session.amountTotal) !== record.amountMinor) throw new CheckoutError("amount_mismatch");
  if (session.metadata.dinkus_attempt !== record.attemptId || session.metadata.dinkus_binding !== record.bindingRef) {
    throw new CheckoutError("session_mismatch");
  }
  const created = epochSeconds(session.created);
  const expires = epochSeconds(session.expiresAt);
  if (created === null || expires === null) throw new CheckoutError("window_mismatch");
  if (expires !== record.requestedExpiresAtSeconds) throw new CheckoutError("window_mismatch");
  if (record.providerCreatedAtSeconds !== null && created !== record.providerCreatedAtSeconds) throw new CheckoutError("window_mismatch");
  if (record.providerExpiresAtSeconds !== null && expires !== record.providerExpiresAtSeconds) throw new CheckoutError("window_mismatch");
  if (!session.paymentMethodTypes.every(type => type === "card") || session.paymentMethodTypes.length === 0) {
    throw new CheckoutError("method_mismatch");
  }
}

function unknown(): PaymentOutcome {
  return { outcome: "unknown" };
}

function notCreatedOrUnknown(record: AttemptRecord): PaymentOutcome {
  return record.terminalRejection ? { outcome: "not-created", attemptId: record.attemptId } : unknown();
}

function sessionFields(record: AttemptRecord) {
  const session = storedSession(record);
  if (!session) return null;
  return { attemptId: record.attemptId, total: { currency: "USD" as const, minor: record.amountMinor }, session };
}

function expiredUnpaidAllowed(intent: ProviderPaymentIntent): boolean {
  if (intent.status !== "canceled") return false;
  if (intent.latestCharge.state === "unknown") return false;
  if (intent.latestCharge.state === "known" && intent.latestCharge.status !== "failed") return false;
  return true;
}

async function interpret(
  record: AttemptRecord,
  session: ProviderSession,
  provider: CheckoutProvider,
): Promise<PaymentOutcome> {
  assertProviderSession(record, session);
  let intent: ProviderPaymentIntent | null = null;
  if (session.paymentIntentId) {
    try { intent = await provider.retrievePaymentIntent(session.paymentIntentId, record.stripeAccountId); }
    catch { return unknown(); }
    if (intent.id !== session.paymentIntentId) return unknown();
    if (intent.amount !== session.amountTotal || intent.currency !== session.currency) throw new CheckoutError("amount_mismatch");
  }
  const fields = sessionFields(record);
  if (!fields) return unknown();
  if (intent?.status === "succeeded") return { outcome: "paid", paymentId: intent.id, ...fields };
  if (session.paymentStatus === "paid") return unknown();
  if (session.status === "open") return { outcome: "open", ...fields };
  // Since Stripe API 2022-08-01 a Checkout Session creates its PaymentIntent only when the
  // shopper confirms payment. Expired, unpaid and none at all means no card was ever
  // submitted, and an expired Session cannot be paid, so nothing can be charged: it is
  // finished, and the shopper can check out again.
  if (session.status === "expired" && session.paymentStatus === "unpaid" && session.paymentIntentId === null) {
    return { outcome: "expired-unpaid", ...fields };
  }
  // Stripe documents session.status=complete as "payment processing may still
  // be in progress". Once a card was tried, expired + unpaid is not enough: a PaymentIntent can still
  // be processing or succeed after the Session object expires. Terminal unpaid
  // requires an authoritative canceled PaymentIntent and a proven latest
  // charge: explicit null (confirmation never attempted) or an expanded
  // failed charge. Pending charges, unexpanded IDs, and missing status stay unknown.
  if (session.status === "expired" && session.paymentStatus === "unpaid" && intent && expiredUnpaidAllowed(intent)) {
    return { outcome: "expired-unpaid", ...fields };
  }
  return unknown();
}

export function createCheckoutSessionService(options: {
  store: AttemptStore;
  readyBinding(principal: Principal, bindingRef: string): Promise<CheckoutBinding | null>;
  existingBinding(principal: Principal, bindingRef: string): Promise<CheckoutBinding | null> | CheckoutBinding | null;
  provider: CheckoutProvider;
  mode: Mode;
  /** The store's own return pages. Only a new attempt needs them; a retry reuses the pinned ones. */
  successUrl?: string;
  cancelUrl?: string;
  now?: () => number;
}): {
  ensureSessionFor(principal: Principal, request: PaymentRequest): Promise<PaymentOutcome>;
  lookupFor(principal: Principal, request: PaymentRequest): Promise<PaymentOutcome>;
  lookupAttemptFor(principal: Principal, attemptId: string): Promise<PaymentOutcome>;
  readAttempt(attemptId: string): AttemptRecord | null;
  retrieveAndMatch(record: AttemptRecord): Promise<void>;
  forPrincipal(principal: Principal): CheckoutPaymentPort;
} {
  const now = options.now ?? Date.now;
  const successUrl = options.successUrl;
  const cancelUrl = options.cancelUrl;
  for (const value of [successUrl, cancelUrl]) {
    if (value === undefined) continue;
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("invalid_checkout_return_configuration");
  }

  async function claim(principal: Principal, request: PaymentRequest, binding: CheckoutBinding): Promise<AttemptRecord> {
    if (binding.providerId !== "stripe") throw new CheckoutError("binding_provider_mismatch");
    if (!successUrl || !cancelUrl) throw new CheckoutError("return_pages_missing");
    // The binding resolved by the caller may have been revoked or rotated while
    // this claim was prepared; fail closed unless the exact readiness-verified
    // recipient is still the active binding for this reference and mode.
    const currentBinding = await options.existingBinding(principal, request.bindingRef);
    if (!currentBinding) throw new CheckoutError("binding_mismatch");
    if (currentBinding.providerId !== "stripe") throw new CheckoutError("binding_provider_mismatch");
    if (currentBinding.bindingRef !== request.bindingRef ||
        currentBinding.mode !== options.mode ||
        currentBinding.stripeAccountId !== binding.stripeAccountId) {
      throw new CheckoutError("binding_mismatch");
    }
    const claimedAtMs = now();
    const handoff = paymentRequestHandoff(request);
    if (!handoff) throw new CheckoutError("invalid_request");
    const isCurrent = handoff.kind === "current-bounded-1800-1860";
    const windowSeconds = isCurrent ? CURRENT_PAYMENT_WINDOW_MAX_SECONDS : LEGACY_EXACT_PAYMENT_WINDOW_SECONDS;
    const policyKind: PaymentWindowPolicyKind = handoff.kind;
    // Stripe rejects expires_at sooner than 30 minutes out; never pin one.
    if (windowSeconds < STRIPE_MIN_EXPIRES_AT_SECONDS) throw new CheckoutError("window_mismatch");
    const record: AttemptRecord = {
      attemptId: request.attemptId,
      bindingRef: request.bindingRef,
      stripeAccountId: currentBinding.stripeAccountId,
      mode: options.mode,
      siteId: principal.siteId,
      requestFingerprint: requestFingerprint(request),
      lines: request.lines.map(canonicalizeLine),
      amountMinor: request.total.minor,
      currency: "USD",
      claimedAtMs,
      requestedExpiresAtSeconds: Math.floor(claimedAtMs / 1000) + windowSeconds,
      providerCreatedAtSeconds: null,
      providerExpiresAtSeconds: null,
      idempotencyKey: `dinkus-checkout:${request.attemptId}`,
      successUrl,
      cancelUrl,
      stripeSessionId: null,
      redirectUrl: null,
      policyKind,
      ...(options.mode === "test" ? { checkoutText: "test-card-v1" as const } : {}),
      ...(request.pricing ? {
        pricing: canonicalizePricing(request.pricing), mappingVersion: CURRENT_CHARGE_LINE_MAPPING,
        chargeLines: createPricedChargeLines(request.lines, request.pricing, request.total.minor),
      } : {}),
    };
    return options.store.transaction(tx => {
      const existing = tx.read(request.attemptId);
      if (existing) {
        assertBinding(existing, currentBinding, request, principal);
        return existing;
      }
      tx.write(record);
      return record;
    });
  }

  function persistSession(record: AttemptRecord, session: ProviderSession): AttemptRecord {
    if (session.livemode !== (record.mode === "live")) throw new CheckoutError("mode_mismatch");
    if (session.currency !== "usd") throw new CheckoutError("currency_mismatch");
    if (String(session.amountTotal) !== record.amountMinor) throw new CheckoutError("amount_mismatch");
    if (session.metadata.dinkus_attempt !== record.attemptId || session.metadata.dinkus_binding !== record.bindingRef) {
      throw new CheckoutError("session_mismatch");
    }
    const sessionId = sessionIdOrThrow(session.id);
    let redirectUrl: string | null = null;
    let urlError: CheckoutError | null = null;
    if (session.url) {
      try { redirectUrl = redirectUrlOrThrow(session.url); }
      catch (error) { urlError = error instanceof CheckoutError ? error : new CheckoutError("invalid_session_url"); }
    }
    const created = epochSeconds(session.created);
    const expires = epochSeconds(session.expiresAt);
    const persisted = options.store.transaction(tx => {
      const current = tx.read(record.attemptId);
      if (!current) throw new CheckoutError("attempt_missing");
      if (current.stripeSessionId && current.stripeSessionId !== sessionId) throw new CheckoutError("session_mismatch");
      if (current.providerCreatedAtSeconds !== null && created !== null && current.providerCreatedAtSeconds !== created) {
        throw new CheckoutError("window_mismatch");
      }
      if (current.providerExpiresAtSeconds !== null && expires !== null && current.providerExpiresAtSeconds !== expires) {
        throw new CheckoutError("window_mismatch");
      }
      const next: AttemptRecord = {
        ...current,
        stripeSessionId: sessionId,
        redirectUrl: current.redirectUrl ?? redirectUrl,
        providerCreatedAtSeconds: current.providerCreatedAtSeconds ?? created,
        providerExpiresAtSeconds: current.providerExpiresAtSeconds ?? expires,
      };
      // Reconciliation can reread the same session many times. Only write when
      // this response fills in some of the saved mapping.
      if (next.stripeSessionId === current.stripeSessionId &&
          next.redirectUrl === current.redirectUrl &&
          next.providerCreatedAtSeconds === current.providerCreatedAtSeconds &&
          next.providerExpiresAtSeconds === current.providerExpiresAtSeconds) return current;
      tx.write(next);
      return next;
    });
    if (urlError && !persisted.redirectUrl) throw urlError;
    if (urlError) throw urlError;
    return persisted;
  }

  async function mappedOutcome(record: AttemptRecord): Promise<PaymentOutcome> {
    if (!record.stripeSessionId) return notCreatedOrUnknown(record);
    try {
      const session = await options.provider.retrieveSession(record.stripeSessionId, record.stripeAccountId);
      return interpret(persistSession(record, session), session, options.provider);
    } catch (error) {
      if (error instanceof CheckoutError) throw error;
      return unknown();
    }
  }

  async function retrieveAndMatch(record: AttemptRecord): Promise<void> {
    if (!record.stripeSessionId) throw new CheckoutError("session_missing");
    const session = await options.provider.retrieveSession(record.stripeSessionId, record.stripeAccountId);
    assertProviderSession(persistSession(record, session), session);
  }

  async function createOrRecover(record: AttemptRecord): Promise<PaymentOutcome> {
    if (record.stripeSessionId) return mappedOutcome(record);
    // A conclusively rejected attempt is terminal: never contact the provider
    // for it again, even past the retry bound.
    if (record.terminalRejection) return { outcome: "not-created", attemptId: record.attemptId };
    if (now() - record.claimedAtMs >= CREATION_RETRY_WINDOW_MS) return unknown();
    if (record.pricing) {
      // A partial or corrupted priced claim cannot authorize another create.
      // v1/v2 attempts keep their original mapping version so a same-key retry resends identical parameters.
      if ((record.mappingVersion !== "stripe-whole-line-v1" && record.mappingVersion !== "stripe-whole-line-v2" && record.mappingVersion !== "stripe-whole-line-v3") ||
          !Array.isArray(record.chargeLines)) return unknown();
      try {
        const original = validatePaymentRequest({
          attemptId: record.attemptId, bindingRef: record.bindingRef, lines: record.lines,
          total: { currency: record.currency, minor: record.amountMinor }, pricing: record.pricing,
          paymentWindow: { minSeconds: 1800, maxSeconds: 1860 }, paymentMethods: ["card"],
        });
        assertStripeLineItemLimit(original, record.mappingVersion);
        if (record.policyKind !== "current-bounded-1800-1860" || requestFingerprint(original) !== record.requestFingerprint ||
            JSON.stringify(record.chargeLines) !== JSON.stringify(createPricedChargeLines(record.lines, record.pricing, record.amountMinor, record.mappingVersion))) return unknown();
      } catch { return unknown(); }
    } else if (record.mappingVersion !== undefined || record.chargeLines !== undefined) return unknown();
    // Retry the original pinned expires_at and persisted transport params.
    // Stripe will replay a completed create. If the first request never landed
    // and expires_at is now sooner than 30 minutes, Stripe rejects; we keep
    // unknown and never mint a later deadline.
    let session: ProviderSession;
    try {
      session = await options.provider.createSession({
        attemptId: record.attemptId,
        bindingRef: record.bindingRef,
        siteId: record.siteId,
        stripeAccountId: record.stripeAccountId,
        lines: record.lines,
        total: { currency: "USD", minor: record.amountMinor },
        ...(record.pricing ? { pricing: structuredClone(record.pricing), chargeLines: structuredClone(record.chargeLines), mappingVersion: record.mappingVersion } : {}),
        expiresAtSeconds: record.requestedExpiresAtSeconds,
        successUrl: record.successUrl,
        cancelUrl: record.cancelUrl,
        idempotencyKey: record.idempotencyKey,
        ...(record.checkoutText === "test-card-v1" ? { testCardMessage: true } : {}),
      });
    } catch (error) {
      if (error instanceof NotCreatedError) {
        // The provider's response conclusively rejected the attempt before
        // any session was created. Durably mark the claim so the attempt and
        // its lookups answer `not-created` forever (Commerce unfreezes the
        // cart) instead of freezing on `unknown`. A concurrently persisted
        // session always wins: `not-created` is never claimed when one exists.
        const terminal = options.store.transaction(tx => {
          const current = tx.read(record.attemptId);
          if (!current || current.stripeSessionId || current.terminalRejection) return current;
          const next: AttemptRecord = { ...current, terminalRejection: error.code };
          tx.write(next);
          return next;
        });
        if (terminal && !terminal.stripeSessionId) return { outcome: "not-created", attemptId: record.attemptId };
      }
      // Every other failure is ambiguous (lost response, 5xx, generic 4xx):
      // keep the claim so a same-key retry recovers any session Stripe made.
      return unknown();
    }
    try { return interpret(persistSession(record, session), session, options.provider); }
    catch (error) {
      if (error instanceof CheckoutError) throw error;
      return unknown();
    }
  }

  async function ensureSessionFor(principal: Principal, raw: PaymentRequest): Promise<PaymentOutcome> {
    const request = validatePaymentRequest(raw);
    const existing = options.store.transaction(tx => tx.read(request.attemptId));
    if (existing) {
      const binding = await options.existingBinding(principal, request.bindingRef);
      if (!binding) throw new CheckoutError("binding_mismatch");
      assertBinding(existing, binding, request, principal);
      return createOrRecover(existing);
    }
    assertStripeLineItemLimit(request, CURRENT_CHARGE_LINE_MAPPING);
    const handoff = paymentRequestHandoff(request);
    if (handoff?.kind === "legacy-exact-1800") {
      return unknown();
    }
    const ready = await options.readyBinding(principal, request.bindingRef);
    if (!ready) return unknown();
    return createOrRecover(await claim(principal, request, ready));
  }

  async function lookupFor(principal: Principal, raw: PaymentRequest): Promise<PaymentOutcome> {
    const request = validatePaymentRequest(raw);
    const existing = options.store.transaction(tx => tx.read(request.attemptId));
    if (!existing) return unknown();
    const binding = await options.existingBinding(principal, request.bindingRef);
    if (!binding) throw new CheckoutError("binding_mismatch");
    assertBinding(existing, binding, request, principal);
    return mappedOutcome(existing);
  }

  /**
   * Lookup by a stored attempt the caller already resolved server-side (for
   * example from a Checkout Session id). Same tenant and binding checks as
   * lookupFor, without a full request body.
   */
  async function lookupAttemptFor(principal: Principal, attemptId: string): Promise<PaymentOutcome> {
    const existing = options.store.transaction(tx => tx.read(attemptId));
    if (!existing) return unknown();
    if (existing.siteId !== principal.siteId) throw new CheckoutError("binding_mismatch");
    const binding = await options.existingBinding(principal, existing.bindingRef);
    if (!binding || binding.providerId !== "stripe" || binding.bindingRef !== existing.bindingRef ||
        binding.stripeAccountId !== existing.stripeAccountId || binding.mode !== existing.mode) throw new CheckoutError("binding_mismatch");
    return mappedOutcome(existing);
  }

  return {
    ensureSessionFor,
    lookupFor,
    lookupAttemptFor,
    readAttempt: attemptId => options.store.transaction(tx => tx.read(attemptId)),
    retrieveAndMatch,
    forPrincipal: principal => ({
      pricingSchema: CHECKOUT_PRICING_SCHEMA,
      ensureSession: request => ensureSessionFor(principal, request),
      lookup: request => lookupFor(principal, request),
    }),
  };
}
