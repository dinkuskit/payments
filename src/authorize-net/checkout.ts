import type { CheckoutPaymentPort, PaymentOutcome, PaymentRequest } from "../commerce/checkout-port.js";
import { requestFingerprint } from "../checkout/sessions.js";
export { resolvePaymentProvider } from "../checkout/providers.js";

export type AuthorizeNetSessionOutcome = Exclude<PaymentOutcome["outcome"], "not-created">;

/**
 * Explicit outcome progression for an Authorize.Net checkout attempt.
 * `paid` is absorbing; `expired-unpaid` can still surface a late authoritative
 * `paid` or `unknown` transaction when Authorize.Net delivers a delayed notice.
 */
export const AUTHORIZE_NET_OUTCOME_TRANSITIONS: Readonly<
  Record<AuthorizeNetSessionOutcome, readonly AuthorizeNetSessionOutcome[]>
> = {
  unknown: ["open", "paid", "expired-unpaid", "unknown"],
  open: ["open", "paid", "expired-unpaid", "unknown"],
  paid: ["paid"],
  "expired-unpaid": ["expired-unpaid", "paid", "unknown"],
};

export const AUTHORIZE_NET_SANDBOX_URL = "https://apitest.authorize.net/xml/v1/request.api";
export const AUTHORIZE_NET_PRODUCTION_URL = "https://api.authorize.net/xml/v1/request.api";
export const AUTHORIZE_NET_HOSTED_SANDBOX_URL = "https://test.authorize.net/payment/payment";
export const AUTHORIZE_NET_HOSTED_PRODUCTION_URL = "https://accept.authorize.net/payment/payment";
/**
 * Sent on every hosted payment: Authorize.net's default 120 seconds refuses a declined shopper's corrected retry
 * as a duplicate. One checkout's tries all carry its invoice reference, and the authoritative lookup decides paid.
 */
export const AUTHORIZE_NET_DUPLICATE_WINDOW_SECONDS = 0;
/**
 * Authorize.net shows its hosted form for a token only within 15 minutes of minting it. A checkout has one live
 * token at a time: every pay page visit gets it until those 15 minutes end, so two tabs share one card form.
 */
export const AUTHORIZE_NET_FORM_TOKEN_SECONDS = 900;
/** After the last token can no longer be used, this long passes before every-try-unpaid becomes final. */
export const AUTHORIZE_NET_SETTLE_MARGIN_SECONDS = 300;
export const AUTHORIZE_NET_REQUEST_TIMEOUT_MS = 10_000;

/** Only the exact string `live` selects live; any other value, including a misspelling, is sandbox (`test`). */
export function authorizeNetMode(value: unknown): "test" | "live" {
  return value === "live" ? "live" : "test";
}

export function authorizeNetEndpoints(mode: "test" | "live"): { api: string; hosted: string } {
  return authorizeNetMode(mode) === "live"
    ? { api: AUTHORIZE_NET_PRODUCTION_URL, hosted: AUTHORIZE_NET_HOSTED_PRODUCTION_URL }
    : { api: AUTHORIZE_NET_SANDBOX_URL, hosted: AUTHORIZE_NET_HOSTED_SANDBOX_URL };
}

export interface AuthorizeNetTransport {
  request(body: unknown): Promise<unknown>;
}

function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new AuthorizeNetError("authorize_net_timeout"));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AuthorizeNetError("authorize_net_timeout")), remaining);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * Keep the deadline at the promise boundary. Passing an AbortSignal through
 * the host RPC boundary is not reliable in the plugin sandbox, and a fetch
 * response can resolve before its body is available. The same deadline covers
 * both operations without crossing that boundary.
 */
export function createAuthorizeNetFetchTransport(options: {
  endpoint: string;
  timeoutMs?: number;
  /** The plugin sandbox reaches the network only through its own fetch. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The webhooks API is REST: its own method and sign-in header, and no body on a read. */
  method?: string;
  headers?: Record<string, string>;
}): AuthorizeNetTransport {
  const timeoutMs = options.timeoutMs ?? AUTHORIZE_NET_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new AuthorizeNetError("invalid_timeout");
  return {
    async request(body) {
      const deadline = Date.now() + timeoutMs;
      const response = await withDeadline((options.fetch ?? fetch)(options.endpoint, {
        method: options.method ?? "POST",
        // The body carries credentials: never follow a redirect. The 3xx is refused below.
        redirect: "manual",
        headers: { "content-type": "application/json", ...options.headers },
        body: JSON.stringify(body),
      }), deadline);
      if (!response.ok) throw new AuthorizeNetError("authorize_net_transport");
      const text = await withDeadline(response.text(), deadline);
      // Authorize.net starts its JSON with a byte order mark, which not every runtime strips. A delete answers with nothing.
      try { return text ? JSON.parse(text.replace(/^\uFEFF/, "")) : null; }
      catch { throw new AuthorizeNetError("invalid_provider_response"); }
    },
  };
}

export interface AuthorizeNetTransaction {
  readonly id: string;
  readonly status: string | null;
  readonly responseCode: number | null;
  readonly amountMinor: number | null;
  readonly authAmountMinor: number | null;
  readonly settleAmountMinor: number | null;
  readonly currency: string | null;
  readonly invoiceNumber: string | null;
  readonly refId: string | null;
  /** Authorize.net `transactionType`, when the details response includes one. */
  readonly transactionType?: string | null;
  /** Original transaction a refund, void, or follow-on capture points at. */
  readonly refTransId?: string | null;
  /** Last four digits of the card, which a refund has to name. Present only when the details include them. */
  readonly cardLast4?: string;
  /** When its batch settled (UTC), once it has. */
  readonly settledAt?: string;
}

export type AuthorizeNetErrorProvenance = "semantic" | "incomplete" | "malformed";

export class AuthorizeNetError extends Error {
  readonly providerDiagnostic?: { resultCode: string | null; code: string | null; text: string | null };
  readonly provenance?: AuthorizeNetErrorProvenance;
  constructor(
    message: string,
    providerDiagnostic?: AuthorizeNetError["providerDiagnostic"],
    provenance?: AuthorizeNetErrorProvenance,
  ) {
    super(message);
    this.providerDiagnostic = providerDiagnostic;
    if (provenance !== undefined) this.provenance = provenance;
  }
}

function minorToAmount(minor: string): string {
  if (!/^(0|[1-9][0-9]*)$/.test(minor)) throw new AuthorizeNetError("invalid_amount");
  const value = BigInt(minor);
  if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new AuthorizeNetError("invalid_amount");
  const dollars = value / 100n;
  const cents = String(value % 100n).padStart(2, "0");
  return `${dollars}.${cents}`;
}

function amountToMinor(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  // Transaction details allow four decimal places; Commerce amounts must still be exact cents.
  if (!/^[0-9]+(?:\.[0-9]{1,2}0{0,2})?$/.test(text)) return null;
  const [dollars, cents = ""] = text.split(".");
  const minor = BigInt(dollars) * 100n + BigInt(cents.padEnd(2, "0").slice(0, 2));
  return minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : null;
}

/** The answer, or an error with Authorize.net's own code when it refused the request. */
export function responseBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AuthorizeNetError("invalid_provider_response");
  const body = value as Record<string, unknown>;
  const messages = (body.messages ?? {}) as { resultCode?: unknown; message?: unknown };
  const resultCode = messages.resultCode;
  if (resultCode === "Error") {
    const message = Array.isArray(messages.message) ? messages.message[0] : null;
    throw new AuthorizeNetError("authorize_net_request_rejected", {
      resultCode,
      code: typeof message?.code === "string" ? message.code : null,
      text: typeof message?.text === "string" ? message.text : null,
    });
  }
  return body;
}

function digits(value: unknown): string | null {
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}

function transactionTypeOf(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9]{1,40}$/.test(value) ? value : null;
}

function transactionFrom(body: unknown, merchantCurrency: string): AuthorizeNetTransaction {
  const response = responseBody(body).transaction as Record<string, unknown> | undefined;
  if (!response || typeof response !== "object") throw new AuthorizeNetError("transaction_not_found");
  const authAmountMinor = amountToMinor(response.authAmount);
  if (response.authAmount !== undefined && response.authAmount !== null && authAmountMinor === null) {
    throw new AuthorizeNetError("invalid_provider_response");
  }
  const settleAmountMinor = amountToMinor(response.settleAmount);
  if (response.settleAmount !== undefined && response.settleAmount !== null && settleAmountMinor === null) {
    throw new AuthorizeNetError("invalid_provider_response");
  }
  const order = response.order as { invoiceNumber?: unknown } | undefined;
  const payment = response.payment as { creditCard?: { cardNumber?: unknown } } | undefined;
  const cardLast4 = /[0-9]{4}$/.exec(String(payment?.creditCard?.cardNumber ?? ""))?.[0];
  const settledAt = (response.batch as { settlementTimeUTC?: unknown } | undefined)?.settlementTimeUTC;
  // Documented as a string and shown as both a string and a number.
  const responseCode = digits(response.responseCode);
  return {
    id: typeof response.transId === "string" ? response.transId : "",
    status: typeof response.transactionStatus === "string" ? response.transactionStatus : null,
    responseCode: responseCode === null ? null : Number(responseCode),
    amountMinor: authAmountMinor,
    authAmountMinor,
    settleAmountMinor,
    // Get Transaction Details does not return currencyCode. Currency is a
    // server-owned merchant invariant, never inferred from the response.
    currency: merchantCurrency,
    invoiceNumber: typeof order?.invoiceNumber === "string" ? order.invoiceNumber : null,
    refId: null,
    transactionType: transactionTypeOf(response.transactionType),
    refTransId: digits(response.refTransId),
    ...(cardLast4 ? { cardLast4 } : {}),
    ...(typeof settledAt === "string" ? { settledAt } : {}),
  };
}

/**
 * Authorize.net invoiceNumber / refId format (max 20 characters).
 *
 *   {storeTag}.{shortRef}
 *
 * Length budget (20 total, fail closed — never truncate into ambiguity):
 *   storeTag:  8 lowercase hex chars = first 4 bytes of SHA-256(UTF-8 siteId)
 *   separator: 1 char "."
 *   shortRef:  1..11 chars matching [A-Za-z0-9._-]
 *
 * Commerce generates 36-character UUIDs for attemptId (and Payments accepts
 * attempt IDs up to 200 characters, matching Stripe). The adapter keeps a
 * durable 1-to-1 mapping between full attemptId and its <= 20-char store-bound
 * invoiceReference, while remaining backwards compatible with pre-upgrade
 * legacy records whose <= 11-char attemptId served directly as shortRef.
 *
 * Characters are limited to Authorize.net-safe [A-Za-z0-9._-]. The store tag
 * binds the signed notification to a site so colliding references across stores
 * cannot be applied to the wrong Durable Object.
 */
export const AUTHORIZE_NET_INVOICE_MAX_LENGTH = 20;
export const AUTHORIZE_NET_STORE_TAG_LENGTH = 8;
export const AUTHORIZE_NET_INVOICE_SEPARATOR = ".";
export const AUTHORIZE_NET_SHORT_REF_MAX_LENGTH =
  AUTHORIZE_NET_INVOICE_MAX_LENGTH - AUTHORIZE_NET_STORE_TAG_LENGTH - AUTHORIZE_NET_INVOICE_SEPARATOR.length;
export const AUTHORIZE_NET_ATTEMPT_ID_MAX_LENGTH = 200;

const SHORT_REF_PATTERN = new RegExp(`^[A-Za-z0-9._-]{1,${AUTHORIZE_NET_SHORT_REF_MAX_LENGTH}}$`);
const ATTEMPT_ID_PATTERN = /* @__PURE__ */ new RegExp(`^(?!\\.{1,2}$)[A-Za-z0-9._-]{1,${AUTHORIZE_NET_ATTEMPT_ID_MAX_LENGTH}}$`);
const STORE_TAG_PATTERN = /* @__PURE__ */ new RegExp(`^[0-9a-f]{${AUTHORIZE_NET_STORE_TAG_LENGTH}}$`);
const INVOICE_REFERENCE_PATTERN = /^[A-Za-z0-9._-]{1,20}$/;
const SHORT_REF_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SHORT_REF_COLLISION_RETRIES = 8;

function assertValidAttemptId(attemptId: string): void {
  if (typeof attemptId !== "string" || !ATTEMPT_ID_PATTERN.test(attemptId)) {
    throw new AuthorizeNetError("invalid_attempt_id");
  }
}

export function generateAuthorizeNetShortRef(): string {
  // Rejection sampling avoids modulo bias over the 62-character alphabet (62 * 4 = 248).
  const limit = 248;
  let result = "";
  while (result.length < AUTHORIZE_NET_SHORT_REF_MAX_LENGTH) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    for (const byte of bytes) {
      if (byte >= limit) continue;
      result += SHORT_REF_ALPHABET[byte % SHORT_REF_ALPHABET.length];
      if (result.length === AUTHORIZE_NET_SHORT_REF_MAX_LENGTH) break;
    }
  }
  return result;
}

function hexDigest(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, "0")).join("");
}

export async function authorizeNetStoreTag(siteId: string): Promise<string> {
  if (typeof siteId !== "string" || siteId.length < 1 || siteId.length > 200) {
    throw new AuthorizeNetError("invalid_site_id");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(siteId));
  return hexDigest(digest).slice(0, AUTHORIZE_NET_STORE_TAG_LENGTH);
}

export async function buildAuthorizeNetInvoiceReference(siteId: string, shortRef: string): Promise<string> {
  if (!SHORT_REF_PATTERN.test(shortRef)) throw new AuthorizeNetError("invalid_invoice_reference");
  const storeTag = await authorizeNetStoreTag(siteId);
  const reference = `${storeTag}${AUTHORIZE_NET_INVOICE_SEPARATOR}${shortRef}`;
  // Overflow must fail closed. Truncation would make two attempts share a ref.
  if (reference.length > AUTHORIZE_NET_INVOICE_MAX_LENGTH) {
    throw new AuthorizeNetError("invoice_reference_too_long");
  }
  if (!INVOICE_REFERENCE_PATTERN.test(reference)) throw new AuthorizeNetError("invalid_invoice_reference");
  return reference;
}

export function parseAuthorizeNetInvoiceReference(reference: string): { storeTag: string; shortRef: string } | null {
  if (typeof reference !== "string" || !INVOICE_REFERENCE_PATTERN.test(reference)) return null;
  const separatorAt = reference.indexOf(AUTHORIZE_NET_INVOICE_SEPARATOR);
  if (separatorAt !== AUTHORIZE_NET_STORE_TAG_LENGTH) return null;
  const storeTag = reference.slice(0, separatorAt);
  const shortRef = reference.slice(separatorAt + AUTHORIZE_NET_INVOICE_SEPARATOR.length);
  if (!STORE_TAG_PATTERN.test(storeTag) || !SHORT_REF_PATTERN.test(shortRef)) return null;
  if (storeTag.length + AUTHORIZE_NET_INVOICE_SEPARATOR.length + shortRef.length > AUTHORIZE_NET_INVOICE_MAX_LENGTH) {
    return null;
  }
  return { storeTag, shortRef };
}

async function recordInvoiceReference(
  siteId: string,
  attemptId: string,
  record: Pick<AuthorizeNetAttemptRecord, "shortRef">,
): Promise<string> {
  // Pre-upgrade legacy records stored no shortRef and used {storeTag}.{attemptId} directly.
  return buildAuthorizeNetInvoiceReference(siteId, record.shortRef ?? attemptId);
}

function assertUsd(request: Pick<PaymentRequest, "total" | "paymentMethods">): string {
  if (request.total.currency !== "USD") throw new AuthorizeNetError("currency_mismatch");
  if (request.paymentMethods.length !== 1 || request.paymentMethods[0] !== "card") {
    throw new AuthorizeNetError("payment_method_mismatch");
  }
  return minorToAmount(request.total.minor);
}

export function createAuthorizeNetGateway(options: {
  apiLoginId: string;
  transactionKey: string;
  merchantCurrency: string;
  mode: "test" | "live";
  transport?: AuthorizeNetTransport;
}): {
  createHostedPayment(input: {
    attemptId: string;
    siteId: string;
    /** Pre-allocated 1..11-char adapter invoice code used as {storeTag}.{shortRef}. */
    shortRef?: string;
    total: { currency: "USD"; minor: string };
    /** The sales tax inside the total, in cents, sent as the transaction's tax so it shows on the receipt and in reports. */
    tax?: string;
    returnUrl: string;
    cancelUrl: string;
    /** Never offer a bank account, which can bounce days after it looked paid. */
    cardOnly?: boolean;
  }): Promise<{ token: string; identity: string }>;
  getTransaction(transactionId: string): Promise<AuthorizeNetTransaction>;
} {
  const endpoints = authorizeNetEndpoints(options.mode);
  if (options.merchantCurrency !== "USD") throw new AuthorizeNetError("unsupported_merchant_currency");
  if (!options.apiLoginId || !options.transactionKey) throw new AuthorizeNetError("missing_credentials");
  const transport = options.transport ?? createAuthorizeNetFetchTransport({ endpoint: endpoints.api });
  const authentication = { name: options.apiLoginId, transactionKey: options.transactionKey };
  return {
    async createHostedPayment(input) {
      const identity = await buildAuthorizeNetInvoiceReference(input.siteId, input.shortRef ?? input.attemptId);
      const amount = minorToAmount(input.total.minor);
      for (const value of [input.returnUrl, input.cancelUrl]) {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password || url.hash) {
          throw new AuthorizeNetError("invalid_return_url");
        }
      }
      const body = await transport.request({
        getHostedPaymentPageRequest: {
          merchantAuthentication: authentication,
          refId: identity,
          transactionRequest: {
            transactionType: "authCaptureTransaction",
            amount,
            order: { invoiceNumber: identity },
            // After order and before transactionSettings: Authorize.net validates element order.
            ...(input.tax && input.tax !== "0" ? { tax: { amount: minorToAmount(input.tax), name: "Sales tax" } } : {}),
            transactionSettings: {
              setting: [{ settingName: "duplicateWindow", settingValue: String(AUTHORIZE_NET_DUPLICATE_WINDOW_SECONDS) }],
            },
          },
          hostedPaymentSettings: {
            setting: [
              {
                settingName: "hostedPaymentReturnOptions",
                settingValue: JSON.stringify({
                  url: input.returnUrl,
                  urlText: "Return",
                  cancelUrl: input.cancelUrl,
                  cancelUrlText: "Cancel",
                  showReceipt: false,
                }),
              },
              ...(input.cardOnly
                ? [{ settingName: "hostedPaymentPaymentOptions", settingValue: JSON.stringify({ showBankAccount: false }) }]
                : []),
            ],
          },
        },
      });
      const token = responseBody(body).token;
      if (typeof token !== "string" || token.length === 0) throw new AuthorizeNetError("missing_hosted_token");
      return { token, identity };
    },
    async getTransaction(transactionId) {
      if (!/^[0-9]+$/.test(transactionId)) throw new AuthorizeNetError("invalid_transaction_id");
      const body = await transport.request({
        getTransactionDetailsRequest: {
          merchantAuthentication: authentication,
          transId: transactionId,
        },
      });
      const transaction = transactionFrom(body, options.merchantCurrency);
      if (transaction.id !== transactionId) throw new AuthorizeNetError("transaction_mismatch");
      return transaction;
    },
  };
}

const REFUND_TRANSACTION_TYPES = new Set(["refundTransaction"]);
const VOID_TRANSACTION_TYPES = new Set(["voidTransaction"]);
const REFUND_TRANSACTION_STATUSES = new Set(["refundPendingSettlement", "refundSettledSuccessfully"]);
const PAID_TRANSACTION_STATUSES = new Set(["capturedPendingSettlement", "settledSuccessfully"]);
/** Definitive unpaid sale statuses eligible for $0 settlement / retry. `settlementError` is excluded (must stay unknown). */
const UNPAID_TRANSACTION_STATUSES = new Set(["declined", "failed", "voided", "errored", "error"]);
const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

function amountMismatch(provenance: AuthorizeNetErrorProvenance = "semantic"): never {
  throw new AuthorizeNetError("amount_or_currency_mismatch", undefined, provenance);
}

/**
 * A checkout amount is exact positive integer cents. Floating-point conversion is not used: `Number`
 * would collapse out-of-range minors onto a nearby value and could confirm the wrong amount.
 */
function exactExpectedMinor(minor: string): bigint {
  if (typeof minor !== "string" || !/^(0|[1-9][0-9]*)$/.test(minor)) amountMismatch("semantic");
  const value = BigInt(minor);
  if (value <= 0n || value > MAX_SAFE_MINOR) amountMismatch("semantic");
  return value;
}

function parseNonNegativeMinor(value: number | null | undefined, required: boolean): bigint | null {
  if (value === null || value === undefined) {
    if (required) amountMismatch("incomplete");
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    amountMismatch("malformed");
  }
  return BigInt(value);
}

function isRefundOrVoid(transaction: AuthorizeNetTransaction): boolean {
  const type = transaction.transactionType ?? "";
  const status = transaction.status ?? "";
  return REFUND_TRANSACTION_TYPES.has(type) || VOID_TRANSACTION_TYPES.has(type) || REFUND_TRANSACTION_STATUSES.has(status);
}

/**
 * A positive partial settlement on `settledSuccessfully` (or `capturedPendingSettlement` with `settledAt`)
 * is batch-final and cannot transition to a full capture later. Interim `capturedPendingSettlement` partials
 * without settlement timestamp remain open so they never suppress later `paidTwice` detection.
 */
function isFinalPartial(transaction: AuthorizeNetTransaction): boolean {
  return transaction.status === "settledSuccessfully" ||
    (transaction.status === "capturedPendingSettlement" && Boolean(transaction.settledAt));
}

/**
 * `paid` and `unpaid` are decisions about a capture. `partial` is a capture settled for less than the
 * checkout. `nonpayment` is a refund or void: it is not a payment, even when the amount matches.
 * Neither `partial` nor `nonpayment` confirms the checkout, and neither is a second payment.
 * `settlementError`, holds, pending captures, unrecognized statuses, and $0 settlements on paid statuses
 * return `unknown` so they block retries and premature expiration.
 */
export function transactionOutcome(transaction: AuthorizeNetTransaction, expected: { minor: string; currency: "USD" }): "paid" | "unpaid" | "unknown" | "partial" | "nonpayment" {
  if (expected.currency !== "USD") amountMismatch("semantic");
  if (transaction.currency !== "USD") {
    amountMismatch(transaction.currency === null || transaction.currency === undefined || transaction.currency === "" ? "incomplete" : "semantic");
  }
  const expectedMinor = exactExpectedMinor(expected.minor);
  const auth = parseNonNegativeMinor(transaction.authAmountMinor, true)!;
  const settle = parseNonNegativeMinor(transaction.settleAmountMinor, false);
  if (settle !== null && settle > auth) amountMismatch("semantic");
  if (auth === 0n && settle !== null && settle > 0n) amountMismatch("semantic");
  if (isRefundOrVoid(transaction)) {
    if (auth > expectedMinor || (settle !== null && settle > expectedMinor)) amountMismatch("semantic");
    return "nonpayment";
  }
  const status = transaction.status ?? "";
  if (PAID_TRANSACTION_STATUSES.has(status)) {
    if (auth !== expectedMinor) amountMismatch("semantic");
    if (transaction.responseCode !== 1) return "unknown";
    if (settle === 0n) return "unknown";
    if (settle === null) return status === "capturedPendingSettlement" ? "paid" : "unknown";
    if (settle < expectedMinor) return "partial";
    return "paid";
  }
  if (auth > 0n && auth !== expectedMinor) amountMismatch("semantic");
  if (UNPAID_TRANSACTION_STATUSES.has(status)) {
    if (settle === null || settle === 0n) return "unpaid";
    return "unknown";
  }
  return "unknown";
}

export type AuthorizeNetTerminalDisposition =
  | { kind: "unpaid" }
  | { kind: "nonpayment" }
  | { kind: "partial" }
  | { kind: "mismatch"; reason: "amount_or_currency_mismatch" | "identity_mismatch" };

export const AUTHORIZE_NET_SANDBOX_CALL_LIMIT = 30;

export interface SandboxCallMeter {
  readonly limit: number;
  readonly used: number;
  remaining(): number;
  canAdmit(needed: number): boolean;
  charge(label?: string): void;
}

export function createSandboxCallMeter(limit = AUTHORIZE_NET_SANDBOX_CALL_LIMIT, initialUsed = 0): SandboxCallMeter {
  let count = initialUsed;
  return {
    limit,
    get used() { return count; },
    remaining() { return Math.max(0, limit - count); },
    canAdmit(needed: number) { return count + needed <= limit; },
    charge() {
      count += 1;
      if (count > limit) {
        throw new AuthorizeNetError("sandbox_budget_exhausted");
      }
    },
  };
}

/**
 * One checkout's stored state. Records written before the pay page have no sessionId: their session is the
 * Authorize.net token itself, and they keep that shape until they expire.
 */
export interface AuthorizeNetAttemptRecord {
  token: string;
  /** The checkout as Commerce first asked for it (Stripe's request fingerprint); a changed request is refused. */
  requestFingerprint?: string;
  /** Monotonic CAS version incremented on every write. */
  version?: number;
  /** The first try Authorize.net proved paid. Kept apart from the try list, so later tries never push it out. */
  paidId?: string;
  /** Further tries Authorize.net proved paid for this same checkout: the checkout was paid more than once. */
  alsoPaid?: string[];
  /** Secondary paid transaction IDs awaiting durable `paidTwice` acknowledgement. */
  pendingPaidTwice?: string[];
  /** Bounded per-transaction terminal dispositions (`unpaid`, `nonpayment`, `partial`, `mismatch`). */
  dispositions?: Record<string, AuthorizeNetTerminalDisposition>;
  /** Legacy/rollback projection of terminal non-paid tries (derived from `dispositions` + `alsoPaid` overflow). */
  settled?: string[];
  /** Set fail-closed when >20 unresolved tries arrive and none may be silently evicted. */
  overflow?: boolean;
  /** Fair round-robin cursor for multi-tick `recheck()` over persistent open/malformed tries. */
  recheckCursor?: string;
  transactionId: string | null;
  transactionIds?: string[];
  /** How many payment notices this checkout has had. The try list is bounded and can rotate back to the same ids, so a count says a notice landed. */
  notices?: number;
  createdAt: number;
  expiresAt: number;
  bindingRef?: string;
  siteId?: string;
  /** Adapter-owned 1..11-char invoice code sent as {storeTag}.{shortRef}; absent on pre-upgrade legacy records. */
  shortRef?: string;
  amountMinor?: string;
  currency?: string;
  /** The sales tax inside the amount, in cents; absent on an untaxed checkout. */
  taxMinor?: string;
  /** Stable session id: 32 random hex, ".", the attempt id. Also the pay page's last path segment. */
  sessionId?: string;
  redirectUrl?: string;
  /** When the current token was minted, in seconds. */
  tokenAt?: number;
  returnUrl?: string;
  cancelUrl?: string;
}

/** What the pay page does for one visit. */
export type AuthorizeNetPayPage =
  | { action: "post"; hostedUrl: string; token: string }
  | { action: "redirect"; url: string }
  | { action: "not_found" };

const PAY_SESSION_PATTERN = /* @__PURE__ */ new RegExp(
  `^[0-9a-f]{32}\\.(?!\\.{1,2}$)[A-Za-z0-9._-]{1,${AUTHORIZE_NET_ATTEMPT_ID_MAX_LENGTH}}$`,
);

function newPaySessionId(attemptId: string): string {
  assertValidAttemptId(attemptId);
  const secret = [...crypto.getRandomValues(new Uint8Array(16))].map(value => value.toString(16).padStart(2, "0")).join("");
  return `${secret}.${attemptId}`;
}

/** The attempt a pay page session belongs to, or null for anything malformed. */
export function payPageAttemptId(sessionId: string): string | null {
  if (typeof sessionId !== "string" || !PAY_SESSION_PATTERN.test(sessionId)) return null;
  const attemptId = sessionId.slice(33);
  return ATTEMPT_ID_PATTERN.test(attemptId) ? attemptId : null;
}

function sameText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

/** Every try unpaid becomes final only once the checkout has ended and its last card form can no longer be used. */
function settlesAt(record: AuthorizeNetAttemptRecord): number {
  return Math.max(record.expiresAt, (record.tokenAt ?? record.createdAt) + AUTHORIZE_NET_FORM_TOKEN_SECONDS) +
    AUTHORIZE_NET_SETTLE_MARGIN_SECONDS;
}

/** Most transactions kept per checkout, which also bounds the provider reads one lookup makes. */
export const AUTHORIZE_NET_TRANSACTIONS_PER_ATTEMPT = 20;

/** The latest transactions notified for a checkout, including one stored before the list existed. */
function transactionsOf(record: { transactionId: string | null; transactionIds?: string[] }): string[] {
  const ids = Array.isArray(record.transactionIds) ? [...record.transactionIds] : [];
  if (record.transactionId && !ids.includes(record.transactionId)) ids.push(record.transactionId);
  return ids.slice(-AUTHORIZE_NET_TRANSACTIONS_PER_ATTEMPT);
}

function sameTransactionList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function recordVersion(record: Pick<AuthorizeNetAttemptRecord, "version"> | null | undefined): number {
  return typeof record?.version === "number" && Number.isSafeInteger(record.version) ? record.version : 0;
}

function isSettledOrTerminal(record: AuthorizeNetAttemptRecord, id: string): boolean {
  return id === record.paidId ||
    Boolean(record.alsoPaid?.includes(id)) ||
    Boolean(record.dispositions?.[id]) ||
    Boolean(record.settled?.includes(id));
}

/** A paid checkout's tries not yet read for a second payment. */
export function authorizeNetOpenTries(record: AuthorizeNetAttemptRecord): string[] {
  if (!record.paidId) return [];
  return transactionsOf(record).filter(id => !isSettledOrTerminal(record, id));
}

/** Most further paid tries kept for one checkout. */
export const AUTHORIZE_NET_ALSO_PAID_PER_ATTEMPT = 20;

export function createAuthorizeNetPaymentPort(options: {
  gateway: ReturnType<typeof createAuthorizeNetGateway>;
  /** The store's own return pages, needed only to start a new hosted payment. */
  returnUrl?: string;
  cancelUrl?: string;
  hostedUrl: string;
  /**
   * This store's pay page address on the hosted service, without the session segment. Needed only to start a
   * new hosted payment, like the return pages.
   */
  payPageUrl?: string;
  siteId: string;
  store: {
    transaction<T>(fn: (state: {
      read(attemptId: string): AuthorizeNetAttemptRecord | null;
      write(attemptId: string, value: AuthorizeNetAttemptRecord): void;
      readByShortRef?(shortRef: string): string | null;
      readShortRef?(attemptId: string): string | null;
      bindShortRef?(shortRef: string, attemptId: string): void;
    }) => T): T;
  };
  /**
   * Told once per `(attemptId, transactionId)` after the disposition + pending notification marker commit.
   * The receiver must durably deduplicate by `(attemptId, transactionId)`. Payments never refunds on its own.
   */
  paidTwice?: (
    attemptId: string,
    record: AuthorizeNetAttemptRecord,
    notice?: { transactionId: string; idempotencyKey: string },
  ) => void | Promise<void>;
  now?: () => number;
  newShortRef?: () => string;
  /** Optional host-managed 30-call sandbox meter shared across the entire outer invocation. */
  meter?: SandboxCallMeter;
  /** True when the host's SQL/fetch/alarm wrappers already charge `meter`. */
  meterManagedByHost?: boolean;
}): CheckoutPaymentPort & {
  recordTransaction(attemptId: string, transactionId: string): void;
  /** Reads a try notified after the checkout was already paid, so a second payment is never missed. */
  checkLateTry(attemptId: string, transactionId: string): Promise<void>;
  /** Tries of a paid checkout not yet read for a second payment: one Authorize.net could not answer for yet. */
  openTries(attemptId: string): string[];
  /** Reads a paid checkout's open tries again; true once none (and no pending notification) is left. */
  recheck(attemptId: string, recheckOptions?: { maxReads?: number }): Promise<boolean>;
  /** Separately budgeted operator/reconciliation pass for legacy untyped `settled[]` entries. */
  repairLegacySettled(attemptId: string, repairOptions?: { maxReads?: number }): Promise<{ repaired: number; remaining: number }>;
  payPage(sessionId: string): Promise<AuthorizeNetPayPage>;
} {
  if (!options.siteId) throw new AuthorizeNetError("missing_site_id");
  const now = options.now ?? (() => Date.now());
  const newShortRef = options.newShortRef ?? generateAuthorizeNetShortRef;
  const seconds = () => Math.floor(now() / 1000);
  const hostMetered = Boolean(options.meter && options.meterManagedByHost);
  const getMeter = () => options.meter ?? createSandboxCallMeter(AUTHORIZE_NET_SANDBOX_CALL_LIMIT);
  // Worst-case post-scan headroom per entry point:
  // - lookup/ensureSession: commit(3) + recordPaid(1) + noteOpenTries/scheduleAlarm(4) = 8
  // - payPage: commit(3) + CAS/mint(3) + noteOpenTries/scheduleAlarm(4) = 10 (or 8 for try evaluation + explicit mint guard)
  // - recheck: commit(2) + open_tries update(1) + scheduleAlarm(3) + safety margin(2) = 8
  // - checkLateTry: commit(3) + noteOpenTries/scheduleAlarm(4) = 7
  const lookupPostReserve = hostMetered ? 8 : 3;
  const lookupNotifyTailReserve = hostMetered ? 5 : 0; // recordPaid(1) + noteOpenTries/scheduleAlarm(4)
  const payPagePostReserve = hostMetered ? 8 : 3;
  const payPageMintTailReserve = hostMetered ? 7 : 3; // createHostedPayment(1) + CAS read/write(2) + noteOpenTries/scheduleAlarm(4)
  const recheckPostReserve = hostMetered ? 8 : 3;
  const recheckNotifyTailReserve = hostMetered ? 5 : 0; // final readWith(1) + open_tries update(1) + scheduleAlarm(3)
  const lateTryPostReserve = hostMetered ? 7 : 3;
  const lateTryNotifyTailReserve = hostMetered ? 4 : 0; // noteOpenTries/scheduleAlarm(4)

  function runTx<T>(meter: SandboxCallMeter, fn: Parameters<typeof options.store.transaction<T>>[0]): T {
    if (hostMetered) return options.store.transaction(fn);
    return options.store.transaction(raw => fn({
      read: id => { meter.charge("store.read"); return raw.read(id); },
      write: (id, value) => { meter.charge("store.write"); return raw.write(id, value); },
      readByShortRef: raw.readByShortRef ? ref => { meter.charge("store.readByShortRef"); return raw.readByShortRef!(ref); } : undefined,
      readShortRef: raw.readShortRef ? id => { meter.charge("store.readShortRef"); return raw.readShortRef!(id); } : undefined,
      bindShortRef: raw.bindShortRef ? (ref, id) => { meter.charge("store.bindShortRef"); return raw.bindShortRef!(ref, id); } : undefined,
    }));
  }

  function fetchTransaction(meter: SandboxCallMeter, transactionId: string): Promise<AuthorizeNetTransaction> {
    if (!hostMetered) meter.charge("gateway.getTransaction");
    return options.gateway.getTransaction(transactionId);
  }

  function mintHostedPayment(
    meter: SandboxCallMeter,
    input: Parameters<typeof options.gateway.createHostedPayment>[0],
  ): ReturnType<typeof options.gateway.createHostedPayment> {
    if (!hostMetered) meter.charge("gateway.createHostedPayment");
    return options.gateway.createHostedPayment(input);
  }

  const readWith = (meter: SandboxCallMeter, attemptId: string) => runTx(meter, tx => tx.read(attemptId));
  const read = (attemptId: string) => options.store.transaction(tx => tx.read(attemptId));
  // Commerce refuses a session that changes, so a pay page session is stored once and returned as is.
  const asSession = (record: AuthorizeNetAttemptRecord) => record.sessionId && record.redirectUrl
    ? { sessionId: record.sessionId, redirectUrl: record.redirectUrl, createdAt: record.createdAt, expiresAt: record.expiresAt }
    : {
      sessionId: record.token,
      redirectUrl: `${options.hostedUrl}?token=${encodeURIComponent(record.token)}`,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  const mismatched = (record: AuthorizeNetAttemptRecord, request: PaymentRequest) =>
    record.bindingRef !== request.bindingRef || (record.siteId !== undefined && record.siteId !== options.siteId) ||
    record.amountMinor !== request.total.minor || record.currency !== request.total.currency;
  /** Every call names the checkout exactly as it was first asked for, as the Stripe path requires. */
  const refuseChanged = (record: AuthorizeNetAttemptRecord, request: PaymentRequest) => {
    if (mismatched(record, request)) throw new AuthorizeNetError("attempt_mismatch");
    // Checkouts stored before the fingerprint was kept end within their payment window; they keep the checks above.
    if (record.requestFingerprint !== undefined && record.requestFingerprint !== requestFingerprint(request)) {
      throw new AuthorizeNetError("request_mutation");
    }
  };
  const savedTotal = (record: AuthorizeNetAttemptRecord) => ({ minor: record.amountMinor ?? "", currency: "USD" as const });

  type EvalVerdict =
    | { kind: "paid"; id: string }
    | { kind: "terminal"; disposition: AuthorizeNetTerminalDisposition }
    | { kind: "open"; held: boolean };

  async function classifyFetchedTransaction(
    transaction: AuthorizeNetTransaction,
    identity: string,
    total: { minor: string; currency: "USD" },
  ): Promise<EvalVerdict> {
    const hasInvoice = typeof transaction.invoiceNumber === "string" && transaction.invoiceNumber.length > 0;
    const hasRef = typeof transaction.refId === "string" && transaction.refId.length > 0;
    if (!hasInvoice && !hasRef) {
      // Missing identity fields on gateway response are treated as incomplete, not a terminal mismatch.
      return { kind: "open", held: false };
    }
    if (transaction.invoiceNumber !== identity && transaction.refId !== identity) {
      return { kind: "terminal", disposition: { kind: "mismatch", reason: "identity_mismatch" } };
    }
    let outcome: ReturnType<typeof transactionOutcome>;
    try {
      outcome = transactionOutcome(transaction, total);
    } catch (error) {
      if (error instanceof AuthorizeNetError && error.message === "amount_or_currency_mismatch") {
        if (error.provenance === "semantic") {
          return { kind: "terminal", disposition: { kind: "mismatch", reason: "amount_or_currency_mismatch" } };
        }
        // Incomplete or malformed numeric fields stay open for recheck.
        return { kind: "open", held: false };
      }
      return { kind: "open", held: false };
    }
    if (outcome === "paid") return { kind: "paid", id: transaction.id };
    if (outcome === "unpaid") return { kind: "terminal", disposition: { kind: "unpaid" } };
    if (outcome === "nonpayment") return { kind: "terminal", disposition: { kind: "nonpayment" } };
    if (outcome === "partial") {
      return isFinalPartial(transaction)
        ? { kind: "terminal", disposition: { kind: "partial" } }
        : { kind: "open", held: true };
    }
    return { kind: "open", held: false };
  }

  interface TriesEvaluation {
    paid: string[];
    dispositions: Record<string, AuthorizeNetTerminalDisposition>;
    inspected: Set<string>;
    pending: boolean;
    held: boolean;
    legacyHold: boolean;
    budgetYielded: boolean;
    refused?: "amount_or_currency_mismatch" | "identity_mismatch";
  }

  /**
   * Inspects uncached tries of `record` once within `meter` (reserving `reserve` calls for commit/alarm/response).
   * Never rereads terminal dispositions or untyped legacy `settled[]` entries on the hot path.
   */
  async function evaluateTries(
    attemptId: string,
    record: AuthorizeNetAttemptRecord,
    total: { minor: string; currency: "USD" },
    meter: SandboxCallMeter,
    reserve: number,
    alreadyInspected: Set<string> = new Set(),
    onlyIds?: readonly string[],
  ): Promise<TriesEvaluation> {
    const ids = onlyIds ? [...onlyIds] : transactionsOf(record);
    const identity = await recordInvoiceReference(options.siteId, attemptId, record);
    const paid: string[] = [];
    const dispositions: Record<string, AuthorizeNetTerminalDisposition> = {};
    let pending = false, held = false, legacyHold = false, budgetYielded = false;
    let refused: "amount_or_currency_mismatch" | "identity_mismatch" | undefined;

    for (const id of ids) {
      if (id === record.paidId || record.alsoPaid?.includes(id)) {
        paid.push(id);
        continue;
      }
      const existingDisp = record.dispositions?.[id];
      if (existingDisp) {
        if (existingDisp.kind === "nonpayment" || existingDisp.kind === "partial") held = true;
        else if (existingDisp.kind === "mismatch") refused ??= existingDisp.reason;
        continue;
      }
      if (record.settled?.includes(id)) {
        // Untyped legacy `settled[]` entry: non-refetched terminal on paid attempts, conservative hold on unpaid attempts.
        if (!record.paidId) legacyHold = true;
        continue;
      }
      if (alreadyInspected.has(id)) {
        pending = true;
        continue;
      }
      if (!meter.canAdmit(1 + reserve)) {
        budgetYielded = true;
        pending = true;
        continue;
      }
      alreadyInspected.add(id);
      let transaction: AuthorizeNetTransaction;
      try {
        transaction = await fetchTransaction(meter, id);
      } catch (error) {
        if (error instanceof AuthorizeNetError && error.message === "sandbox_budget_exhausted") {
          budgetYielded = true;
        }
        pending = true;
        continue;
      }
      const verdict = await classifyFetchedTransaction(transaction, identity, total);
      if (verdict.kind === "paid") {
        paid.push(verdict.id);
      } else if (verdict.kind === "terminal") {
        dispositions[id] = verdict.disposition;
        if (verdict.disposition.kind === "nonpayment" || verdict.disposition.kind === "partial") held = true;
        else if (verdict.disposition.kind === "mismatch") refused ??= verdict.disposition.reason;
      } else {
        if (verdict.held) held = true;
        else pending = true;
      }
    }
    return { paid, dispositions, inspected: alreadyInspected, pending, held, legacyHold, budgetYielded, refused };
  }

  function commitEvaluation(
    meter: SandboxCallMeter,
    attemptId: string,
    input: {
      paid?: readonly string[];
      dispositions?: Record<string, AuthorizeNetTerminalDisposition>;
      recheckCursor?: string;
      clearLegacySettled?: ReadonlySet<string>;
    },
  ): { record: AuthorizeNetAttemptRecord | null; paidId?: string; unread: string[] } {
    const paid = input.paid ?? [];
    const incomingDisps = input.dispositions ?? {};
    return runTx(meter, tx => {
      const current = tx.read(attemptId);
      if (!current) return { record: null, paidId: paid[0], unread: [] };
      const paidId = current.paidId ?? paid[0];
      const beforeAlsoPaid = current.alsoPaid ?? [];
      const mergedAlsoPaid = paidId
        ? [...new Set([...beforeAlsoPaid, ...paid])].filter(id => id !== paidId)
        : [];
      const alsoPaid = mergedAlsoPaid.slice(0, AUTHORIZE_NET_ALSO_PAID_PER_ATTEMPT);
      const overflowPaid = mergedAlsoPaid.slice(AUTHORIZE_NET_ALSO_PAID_PER_ATTEMPT);
      const newAlsoPaid = alsoPaid.filter(id => !beforeAlsoPaid.includes(id));
      const beforePending = current.pendingPaidTwice ?? [];
      const pendingPaidTwice = [...new Set([...beforePending, ...newAlsoPaid])];

      const tried = transactionsOf(current);
      const existingDisps = current.dispositions ?? {};
      const nextDisps: Record<string, AuthorizeNetTerminalDisposition> = {};
      for (const id of tried) {
        if (id === paidId || alsoPaid.includes(id) || overflowPaid.includes(id)) continue;
        const disp = existingDisps[id] ?? incomingDisps[id];
        if (disp) nextDisps[id] = disp;
      }

      const wasSettled = current.settled ?? [];
      const settled = tried.filter(id =>
        id !== paidId &&
        !alsoPaid.includes(id) &&
        (Boolean(nextDisps[id]) ||
          overflowPaid.includes(id) ||
          (wasSettled.includes(id) && !input.clearLegacySettled?.has(id))),
      );

      const nextCursor = input.recheckCursor !== undefined ? input.recheckCursor : current.recheckCursor;
      const changed =
        current.paidId !== paidId ||
        alsoPaid.length !== beforeAlsoPaid.length ||
        alsoPaid.some((id, idx) => beforeAlsoPaid[idx] !== id) ||
        pendingPaidTwice.length !== beforePending.length ||
        pendingPaidTwice.some((id, idx) => beforePending[idx] !== id) ||
        settled.length !== wasSettled.length ||
        settled.some((id, idx) => wasSettled[idx] !== id) ||
        JSON.stringify(nextDisps) !== JSON.stringify(existingDisps) ||
        nextCursor !== current.recheckCursor;

      if (!changed) {
        return { record: current, paidId, unread: authorizeNetOpenTries(current) };
      }
      const {
        paidId: _oldPaidId,
        alsoPaid: _oldAlsoPaid,
        pendingPaidTwice: _oldPending,
        dispositions: _oldDisps,
        settled: _oldSettled,
        recheckCursor: _oldCursor,
        ...kept
      } = current;
      const next: AuthorizeNetAttemptRecord = {
        ...kept,
        version: recordVersion(current) + 1,
        ...(paidId !== undefined ? { paidId } : {}),
        ...(alsoPaid.length ? { alsoPaid } : {}),
        ...(pendingPaidTwice.length ? { pendingPaidTwice } : {}),
        ...(Object.keys(nextDisps).length ? { dispositions: nextDisps } : {}),
        ...(settled.length ? { settled } : {}),
        ...(nextCursor !== undefined ? { recheckCursor: nextCursor } : {}),
      };
      tx.write(attemptId, next);
      return { record: next, paidId, unread: authorizeNetOpenTries(next) };
    });
  }

  async function deliverPendingPaidTwice(
    attemptId: string,
    meter: SandboxCallMeter,
    currentHint?: AuthorizeNetAttemptRecord | null,
    postDeliveryReserve = 0,
  ): Promise<boolean> {
    const current = currentHint !== undefined ? currentHint : readWith(meter, attemptId);
    const pending = current?.pendingPaidTwice ?? [];
    if (!current || !current.paidId || pending.length === 0) return true;
    let remainingCount = pending.length;
    for (let index = 0; index < pending.length; index++) {
      const txId = pending[index];
      const callbackCost = (hostMetered ? 4 : 3) + postDeliveryReserve;
      if (!meter.canAdmit(callbackCost)) return false;
      if (options.paidTwice) {
        if (!hostMetered) meter.charge("paidTwice");
        const visibleAlsoPaid = (current.alsoPaid ?? []).filter(id => {
          const pIdx = pending.indexOf(id);
          return pIdx === -1 || pIdx <= index;
        });
        const snapshot: AuthorizeNetAttemptRecord = { ...current, alsoPaid: visibleAlsoPaid };
        await options.paidTwice(attemptId, snapshot, {
          transactionId: txId,
          idempotencyKey: `${attemptId}:${txId}`,
        });
      }
      remainingCount = runTx(meter, tx => {
        const latest = tx.read(attemptId);
        if (!latest?.pendingPaidTwice?.includes(txId)) return latest?.pendingPaidTwice?.length ?? 0;
        const remaining = latest.pendingPaidTwice.filter(id => id !== txId);
        const { pendingPaidTwice: _dropped, ...rest } = latest;
        tx.write(attemptId, {
          ...rest,
          ...(remaining.length ? { pendingPaidTwice: remaining } : {}),
          version: recordVersion(latest) + 1,
        });
        return remaining.length;
      });
    }
    return remainingCount === 0;
  }

  async function inspectLateTryWithMeter(
    attemptId: string,
    transactionId: string,
    meter: SandboxCallMeter,
    reserve: number,
    throwOnBudget = false,
  ): Promise<void> {
    const record = readWith(meter, attemptId);
    if (!record?.paidId || !record.amountMinor) return;
    if (isSettledOrTerminal(record, transactionId)) {
      if (record.pendingPaidTwice?.includes(transactionId)) {
        await deliverPendingPaidTwice(attemptId, meter, record, lateTryNotifyTailReserve);
      }
      return;
    }
    if (!meter.canAdmit(1 + reserve)) {
      if (throwOnBudget) throw new AuthorizeNetError("sandbox_budget_exhausted");
      return;
    }
    const transaction = await fetchTransaction(meter, transactionId);
    const identity = await recordInvoiceReference(options.siteId, attemptId, record);
    const verdict = await classifyFetchedTransaction(transaction, identity, savedTotal(record));
    let committed: AuthorizeNetAttemptRecord | null = null;
    if (verdict.kind === "paid") {
      committed = commitEvaluation(meter, attemptId, { paid: [verdict.id] }).record;
    } else if (verdict.kind === "terminal") {
      committed = commitEvaluation(meter, attemptId, { dispositions: { [transactionId]: verdict.disposition } }).record;
    }
    if (committed?.pendingPaidTwice?.length) {
      await deliverPendingPaidTwice(attemptId, meter, committed, lateTryNotifyTailReserve);
    }
  }

  async function checkLateTry(attemptId: string, transactionId: string): Promise<void> {
    const meter = getMeter();
    await inspectLateTryWithMeter(attemptId, transactionId, meter, lateTryPostReserve, false);
  }

  function openTries(attemptId: string): string[] {
    const record = read(attemptId);
    return record ? authorizeNetOpenTries(record) : [];
  }

  /**
   * Single-pass `settle()`: persists paid/terminal verdicts atomically and inspects ONLY newly arrived
   * concurrent delta IDs not already in `inspected` while strictly above commit/alarm/response reserve.
   */
  async function settle(
    attemptId: string,
    paid: readonly string[],
    dispositions: Record<string, AuthorizeNetTerminalDisposition>,
    inspected: Set<string>,
    meter: SandboxCallMeter,
    reserve: number,
    notifyTailReserve = lookupNotifyTailReserve,
  ): Promise<{ paidId: string; record: AuthorizeNetAttemptRecord | null }> {
    const committed = commitEvaluation(meter, attemptId, { paid, dispositions });
    let latestRecord = committed.record;
    const paidId = committed.paidId ?? paid[0];
    const delta = committed.unread.filter(id => !inspected.has(id));
    if (delta.length > 0 && latestRecord?.amountMinor) {
      const total = savedTotal(latestRecord);
      const evalDelta = await evaluateTries(attemptId, latestRecord, total, meter, reserve, inspected, delta);
      if (evalDelta.paid.length > 0 || Object.keys(evalDelta.dispositions).length > 0) {
        latestRecord = commitEvaluation(meter, attemptId, {
          paid: evalDelta.paid,
          dispositions: evalDelta.dispositions,
        }).record;
      }
    }
    if (latestRecord?.pendingPaidTwice?.length) {
      await deliverPendingPaidTwice(attemptId, meter, latestRecord, notifyTailReserve).catch(() => false);
    }
    return { paidId, record: latestRecord };
  }

  function checkDeterministicUnpaid(
    current: AuthorizeNetAttemptRecord,
    evalResult: Pick<TriesEvaluation, "pending" | "held" | "legacyHold" | "budgetYielded" | "refused">,
  ): { state: "unknown" } | { state: "refused"; reason: "amount_or_currency_mismatch" | "identity_mismatch" } | { state: "unpaid" } {
    if (current.overflow || evalResult.pending || evalResult.held || evalResult.legacyHold || evalResult.budgetYielded) {
      return { state: "unknown" };
    }
    // Re-check stored dispositions on `current` for completeness.
    const ids = transactionsOf(current);
    let storedRefused: "amount_or_currency_mismatch" | "identity_mismatch" | undefined = evalResult.refused;
    for (const id of ids) {
      if (id === current.paidId || current.alsoPaid?.includes(id)) continue;
      const disp = current.dispositions?.[id];
      if (disp) {
        if (disp.kind === "nonpayment" || disp.kind === "partial") return { state: "unknown" };
        if (disp.kind === "mismatch") storedRefused ??= disp.reason;
      } else if (current.settled?.includes(id)) {
        return { state: "unknown" };
      } else {
        return { state: "unknown" };
      }
    }
    if (storedRefused) return { state: "refused", reason: storedRefused };
    return { state: "unpaid" };
  }

  async function lookupWithMeter(
    request: PaymentRequest,
    meter: SandboxCallMeter,
    preloadedExisting?: AuthorizeNetAttemptRecord,
  ): Promise<PaymentOutcome> {
    assertUsd(request);
    assertValidAttemptId(request.attemptId);
    let existing = preloadedExisting;
    if (!existing) {
      if (!meter.canAdmit(1)) return { outcome: "unknown" };
      existing = readWith(meter, request.attemptId) ?? undefined;
    }
    if (!existing) return { outcome: "unknown" };
    refuseChanged(existing, request);
    const total = savedTotal(existing);
    const fields = { attemptId: request.attemptId, total, session: asSession(existing) };
    if (existing.paidId) return { outcome: "paid", ...fields, paymentId: existing.paidId };
    const existingIds = transactionsOf(existing);
    if (existing.overflow || existingIds.length === 0) return { outcome: "unknown" };
    try {
      const inspected = new Set<string>();
      const result = await evaluateTries(request.attemptId, existing, total, meter, lookupPostReserve, inspected);
      if (result.paid.length > 0) {
        const settled = await settle(request.attemptId, result.paid, result.dispositions, inspected, meter, lookupPostReserve);
        const current = settled.record ?? existing;
        return {
          outcome: "paid",
          attemptId: request.attemptId,
          total: savedTotal(current),
          session: asSession(current),
          paymentId: settled.paidId,
        };
      }
      if (result.budgetYielded && Object.keys(result.dispositions).length === 0) {
        return { outcome: "unknown" };
      }
      if (!meter.canAdmit(2)) {
        return { outcome: "unknown" };
      }
      // Persist any newly discovered terminal dispositions & perform CAS re-read in one transaction.
      const commitRes = commitEvaluation(meter, request.attemptId, { dispositions: result.dispositions });
      let current = commitRes.record;
      if (!current) return { outcome: "unknown" };
      if (current.paidId) {
        return {
          outcome: "paid",
          attemptId: request.attemptId,
          total: savedTotal(current),
          session: asSession(current),
          paymentId: current.paidId,
        };
      }
      if (result.budgetYielded) {
        return { outcome: "unknown" };
      }
      // Check ONLY for genuinely new concurrent deltas arrived during gateway evaluation.
      const existingIdSet = new Set(existingIds);
      const deltaIds = transactionsOf(current).filter(id =>
        !existingIdSet.has(id) && !isSettledOrTerminal(current!, id) && !inspected.has(id),
      );
      let combined: TriesEvaluation = result;
      if (deltaIds.length > 0) {
        const deltaEval = await evaluateTries(request.attemptId, current, savedTotal(current), meter, lookupPostReserve, inspected, deltaIds);
        if (deltaEval.paid.length > 0) {
          const settled = await settle(request.attemptId, deltaEval.paid, deltaEval.dispositions, inspected, meter, lookupPostReserve);
          const after = settled.record ?? current;
          return {
            outcome: "paid",
            attemptId: request.attemptId,
            total: savedTotal(after),
            session: asSession(after),
            paymentId: settled.paidId,
          };
        }
        if (Object.keys(deltaEval.dispositions).length > 0 && meter.canAdmit(2)) {
          const deltaCommit = commitEvaluation(meter, request.attemptId, { dispositions: deltaEval.dispositions });
          current = deltaCommit.record ?? current;
        }
        if (current.paidId) {
          return {
            outcome: "paid",
            attemptId: request.attemptId,
            total: savedTotal(current),
            session: asSession(current),
            paymentId: current.paidId,
          };
        }
        combined = {
          paid: [],
          dispositions: { ...result.dispositions, ...deltaEval.dispositions },
          inspected,
          pending: result.pending || deltaEval.pending,
          held: result.held || deltaEval.held,
          legacyHold: result.legacyHold || deltaEval.legacyHold,
          budgetYielded: result.budgetYielded || deltaEval.budgetYielded,
          refused: result.refused ?? deltaEval.refused,
        };
      } else if ((current.notices ?? 0) !== (existing.notices ?? 0) ||
                 !sameTransactionList(transactionsOf(current), existingIds)) {
        return { outcome: "unknown" };
      }

      const gate = checkDeterministicUnpaid(current, combined);
      if (gate.state === "unknown") return { outcome: "unknown" };
      if (gate.state === "refused") throw new AuthorizeNetError(gate.reason, undefined, "semantic");

      const currentFields = { attemptId: request.attemptId, total: savedTotal(current), session: asSession(current) };
      const at = seconds();
      if (at < current.expiresAt) return { outcome: "open", ...currentFields };
      if (at < settlesAt(current)) return { outcome: "unknown" };
      return { outcome: "expired-unpaid", ...currentFields };
    } catch (error) {
      if (error instanceof AuthorizeNetError &&
          (error.message === "amount_or_currency_mismatch" || error.message === "identity_mismatch")) {
        throw error;
      }
      return { outcome: "unknown" };
    }
  }

  async function lookup(request: PaymentRequest): Promise<PaymentOutcome> {
    return lookupWithMeter(request, getMeter());
  }

  /** Resolves an already-stored attempt authoritatively instead of assuming it is still open. */
  async function resolveExisting(
    request: PaymentRequest,
    existing: AuthorizeNetAttemptRecord,
    meter: SandboxCallMeter,
  ): Promise<PaymentOutcome> {
    if (existing.paidId || existing.overflow || transactionsOf(existing).length > 0) {
      return lookupWithMeter(request, meter, existing);
    }
    if (seconds() >= existing.expiresAt) return { outcome: "unknown" };
    return {
      outcome: "open",
      attemptId: request.attemptId,
      total: request.total,
      session: asSession(existing),
    };
  }

  return {
    async ensureSession(request) {
      const meter = getMeter();
      assertUsd(request);
      assertValidAttemptId(request.attemptId);
      const existing = readWith(meter, request.attemptId);
      if (existing) {
        refuseChanged(existing, request);
        return resolveExisting(request, existing, meter);
      }
      if (!options.returnUrl || !options.cancelUrl) throw new AuthorizeNetError("invalid_return_url");
      if (!options.payPageUrl) throw new AuthorizeNetError("invalid_pay_page_url");
      const fingerprint = requestFingerprint(request);
      const allocation = runTx<{ existing: AuthorizeNetAttemptRecord } | { shortRef: string }>(meter, tx => {
        const current = tx.read(request.attemptId);
        if (current) {
          refuseChanged(current, request);
          return { existing: current };
        }
        const reserved = tx.readShortRef?.(request.attemptId) ?? null;
        if (reserved !== null) {
          if (!SHORT_REF_PATTERN.test(reserved)) {
            throw new AuthorizeNetError("invalid_invoice_reference");
          }
          const owner = tx.readByShortRef?.(reserved);
          if (owner !== null && owner !== undefined && owner !== request.attemptId) {
            throw new AuthorizeNetError("invoice_reference_collision");
          }
          return { shortRef: reserved };
        }
        const isOccupied = (candidate: string): boolean => {
          const owner = tx.readByShortRef?.(candidate);
          if (owner !== null && owner !== undefined && owner !== request.attemptId) return true;
          if (candidate !== request.attemptId) {
            const legacy = tx.read(candidate);
            if (legacy && (legacy.shortRef === undefined || legacy.shortRef === candidate)) {
              return true;
            }
          }
          return false;
        };
        let allocated: string | null = null;
        if (SHORT_REF_PATTERN.test(request.attemptId) && !isOccupied(request.attemptId)) {
          allocated = request.attemptId;
        }
        for (let attempt = 0; allocated === null && attempt < SHORT_REF_COLLISION_RETRIES; attempt++) {
          const candidate = newShortRef();
          if (!SHORT_REF_PATTERN.test(candidate)) throw new AuthorizeNetError("invalid_invoice_reference");
          if (!isOccupied(candidate)) allocated = candidate;
        }
        if (!allocated) throw new AuthorizeNetError("invoice_reference_collision");
        tx.bindShortRef?.(allocated, request.attemptId);
        return { shortRef: allocated };
      });
      if ("existing" in allocation) return resolveExisting(request, allocation.existing, meter);
      const shortRef = allocation.shortRef;
      if (!meter.canAdmit(3)) return { outcome: "unknown" };
      try {
        const created = await mintHostedPayment(meter, {
          attemptId: request.attemptId,
          siteId: options.siteId,
          shortRef,
          total: request.total,
          ...(request.pricing?.tax ? { tax: request.pricing.tax.minor } : {}),
          returnUrl: options.returnUrl,
          cancelUrl: options.cancelUrl,
        });
        const createdAt = seconds();
        const expiresAt = createdAt + ("paymentWindow" in request && request.paymentWindow
          ? request.paymentWindow.maxSeconds : request.paymentWindowSeconds);
        const sessionId = newPaySessionId(request.attemptId);
        let existed = false;
        const saved = runTx(meter, tx => {
          const current = tx.read(request.attemptId);
          if (current) {
            refuseChanged(current, request);
            existed = true;
            return current;
          }
          const owner = tx.readByShortRef?.(shortRef);
          if (owner !== null && owner !== undefined && owner !== request.attemptId) {
            throw new AuthorizeNetError("invoice_reference_collision");
          }
          if (owner === null) {
            tx.bindShortRef?.(shortRef, request.attemptId);
          }
          const record: AuthorizeNetAttemptRecord = {
            token: created.token, requestFingerprint: fingerprint, version: 1, transactionId: null, createdAt, expiresAt,
            bindingRef: request.bindingRef, siteId: options.siteId, shortRef,
            amountMinor: request.total.minor, currency: request.total.currency,
            ...(request.pricing?.tax ? { taxMinor: request.pricing.tax.minor } : {}),
            sessionId, redirectUrl: `${options.payPageUrl}/${sessionId}`, tokenAt: createdAt,
            returnUrl: options.returnUrl, cancelUrl: options.cancelUrl,
          };
          tx.write(request.attemptId, record);
          return record;
        });
        if (existed) return resolveExisting(request, saved, meter);
        return {
          outcome: "open",
          attemptId: request.attemptId,
          total: request.total,
          session: asSession(saved),
        };
      } catch (error) {
        if (error instanceof AuthorizeNetError &&
            (error.message === "attempt_mismatch" ||
             error.message === "request_mutation" ||
             error.message === "amount_or_currency_mismatch" ||
             error.message === "identity_mismatch" ||
             error.message === "invoice_reference_collision" ||
             error.message === "invalid_invoice_reference")) {
          throw error;
        }
        return { outcome: "unknown" };
      }
    },
    lookup,
    checkLateTry,
    async payPage(sessionId) {
      const meter = getMeter();
      const attemptId = payPageAttemptId(sessionId);
      if (!attemptId) return { action: "not_found" };
      const record = readWith(meter, attemptId);
      if (!record?.sessionId || !sameText(record.sessionId, sessionId) || record.siteId !== options.siteId ||
          !record.returnUrl || !record.cancelUrl || !record.amountMinor || record.currency !== "USD") {
        return { action: "not_found" };
      }
      const total = savedTotal(record);
      const back = { action: "redirect" as const, url: record.returnUrl };
      const ended = { action: "redirect" as const, url: record.cancelUrl };
      if (record.paidId || record.overflow) return back;
      if (seconds() >= record.expiresAt) return ended;
      let latest = record;
      const seenTries = transactionsOf(record), seenNotices = record.notices ?? 0;
      const noticed = (value: AuthorizeNetAttemptRecord) =>
        (value.notices ?? 0) !== seenNotices || transactionsOf(value).some(id => !seenTries.includes(id));

      if (seenTries.length > 0) {
        const inspected = new Set<string>();
        let evalRes: TriesEvaluation;
        try {
          evalRes = await evaluateTries(attemptId, record, total, meter, payPagePostReserve, inspected);
        } catch {
          return back;
        }
        if (evalRes.paid.length > 0) {
          await settle(attemptId, evalRes.paid, evalRes.dispositions, inspected, meter, payPagePostReserve, hostMetered ? 4 : 0);
          return back;
        }
        const commitRes = commitEvaluation(meter, attemptId, { dispositions: evalRes.dispositions });
        const current = commitRes.record;
        if (!current?.sessionId || !sameText(current.sessionId, sessionId)) return { action: "not_found" };
        if (current.paidId || current.overflow || noticed(current) || !sameTransactionList(transactionsOf(current), seenTries)) {
          return back;
        }
        const gate = checkDeterministicUnpaid(current, evalRes);
        if (gate.state !== "unpaid") return back;
        if (seconds() >= current.expiresAt) return ended;
        latest = current;
      }

      const usable = (value: AuthorizeNetAttemptRecord) =>
        seconds() - (value.tokenAt ?? value.createdAt) < AUTHORIZE_NET_FORM_TOKEN_SECONDS;
      if (usable(latest)) return { action: "post", hostedUrl: options.hostedUrl, token: latest.token };

      const mintVersion = recordVersion(latest);
      const mintTokenAt = latest.tokenAt ?? latest.createdAt;
      if (!meter.canAdmit(payPageMintTailReserve)) return ended;
      let created;
      try {
        created = await mintHostedPayment(meter, {
          attemptId, siteId: options.siteId, shortRef: latest.shortRef, total, ...(latest.taxMinor ? { tax: latest.taxMinor } : {}),
          returnUrl: latest.returnUrl ?? record.returnUrl, cancelUrl: latest.cancelUrl ?? record.cancelUrl,
        });
      } catch {
        return ended;
      }
      const tokenAt = seconds();
      if (tokenAt >= latest.expiresAt) return ended;

      const shown = runTx(meter, tx => {
        const current = tx.read(attemptId);
        if (!current || current.sessionId !== record.sessionId) return null;
        if (current.paidId || current.overflow || noticed(current) || !sameTransactionList(transactionsOf(current), seenTries)) {
          return back;
        }
        if ((current.tokenAt ?? current.createdAt) !== mintTokenAt) {
          // Concurrent token mint or unrelated mutation: verify no blocking disposition arrived before returning token.
          const currentGate = checkDeterministicUnpaid(current, {
            pending: false, held: false, legacyHold: false, budgetYielded: false,
          });
          if (currentGate.state !== "unpaid" && transactionsOf(current).length > 0) return back;
          return usable(current) ? current.token : null;
        }
        if (recordVersion(current) !== mintVersion) return back;
        tx.write(attemptId, { ...current, token: created.token, tokenAt, version: recordVersion(current) + 1 });
        return created.token;
      });
      if (shown === null) return ended;
      if (typeof shown !== "string") return shown;
      return { action: "post", hostedUrl: options.hostedUrl, token: shown };
    },
    openTries,
    async recheck(attemptId, recheckOptions) {
      const meter = getMeter();
      const record = readWith(meter, attemptId);
      if (!record) return true;
      let afterNotify: AuthorizeNetAttemptRecord | null = record;
      if (record.pendingPaidTwice?.length) {
        const acked = await deliverPendingPaidTwice(attemptId, meter, record, recheckNotifyTailReserve).catch(() => false);
        if (acked && meter.canAdmit(1)) afterNotify = readWith(meter, attemptId);
      }
      if (!afterNotify) return true;
      const open = authorizeNetOpenTries(afterNotify);
      if (open.length === 0) {
        return (afterNotify.pendingPaidTwice?.length ?? 0) === 0;
      }
      if (!afterNotify.amountMinor) return false;
      const total = savedTotal(afterNotify);
      const identity = await recordInvoiceReference(options.siteId, attemptId, afterNotify);

      // Fair round-robin ordering starting after `recheckCursor`.
      const cursorIdx = afterNotify.recheckCursor ? open.indexOf(afterNotify.recheckCursor) : -1;
      const ordered = cursorIdx >= 0
        ? [...open.slice(cursorIdx + 1), ...open.slice(0, cursorIdx + 1)]
        : open;
      const maxReads = recheckOptions?.maxReads ?? ordered.length;
      const paid: string[] = [];
      const dispositions: Record<string, AuthorizeNetTerminalDisposition> = {};
      let readsDone = 0;
      let lastCursor: string | undefined;

      for (const id of ordered) {
        if (readsDone >= maxReads) break;
        if (!meter.canAdmit(1 + recheckPostReserve)) break;
        readsDone += 1;
        lastCursor = id;
        let transaction: AuthorizeNetTransaction;
        try {
          transaction = await fetchTransaction(meter, id);
        } catch (error) {
          if (error instanceof AuthorizeNetError && error.message === "sandbox_budget_exhausted") break;
          continue;
        }
        const verdict = await classifyFetchedTransaction(transaction, identity, total);
        if (verdict.kind === "paid") paid.push(verdict.id);
        else if (verdict.kind === "terminal") dispositions[id] = verdict.disposition;
      }

      let latest: AuthorizeNetAttemptRecord | null = afterNotify;
      if (paid.length > 0 || Object.keys(dispositions).length > 0 || lastCursor !== undefined) {
        latest = commitEvaluation(meter, attemptId, {
          paid,
          dispositions,
          ...(lastCursor !== undefined ? { recheckCursor: lastCursor } : {}),
        }).record;
      }
      if (latest?.pendingPaidTwice?.length) {
        const acked = await deliverPendingPaidTwice(attemptId, meter, latest, recheckNotifyTailReserve).catch(() => false);
        if (acked && meter.canAdmit(1)) latest = readWith(meter, attemptId);
      }
      return !latest || (authorizeNetOpenTries(latest).length === 0 && (latest.pendingPaidTwice?.length ?? 0) === 0);
    },
    async repairLegacySettled(attemptId, repairOptions) {
      const meter = getMeter();
      const record = readWith(meter, attemptId);
      if (!record || !record.amountMinor) return { repaired: 0, remaining: 0 };
      const untyped = (record.settled ?? []).filter(id =>
        id !== record.paidId &&
        !record.alsoPaid?.includes(id) &&
        !record.dispositions?.[id],
      );
      if (untyped.length === 0) return { repaired: 0, remaining: 0 };
      const total = savedTotal(record);
      const identity = await recordInvoiceReference(options.siteId, attemptId, record);
      const maxReads = repairOptions?.maxReads ?? untyped.length;
      const paid: string[] = [];
      const dispositions: Record<string, AuthorizeNetTerminalDisposition> = {};
      const clearLegacySettled = new Set<string>();
      let readsDone = 0;

      for (const id of untyped) {
        if (readsDone >= maxReads) break;
        if (!meter.canAdmit(1 + recheckPostReserve)) break;
        readsDone += 1;
        let transaction: AuthorizeNetTransaction;
        try {
          transaction = await fetchTransaction(meter, id);
        } catch (error) {
          if (error instanceof AuthorizeNetError && error.message === "sandbox_budget_exhausted") break;
          continue;
        }
        const verdict = await classifyFetchedTransaction(transaction, identity, total);
        if (verdict.kind === "paid") {
          paid.push(verdict.id);
        } else if (verdict.kind === "terminal") {
          dispositions[id] = verdict.disposition;
        } else {
          // Unknown / interim partial: clear from legacy settled so it re-enters normal open recheck.
          clearLegacySettled.add(id);
        }
      }
      const repairedCount = paid.length + Object.keys(dispositions).length + clearLegacySettled.size;
      if (repairedCount > 0) {
        const committed = commitEvaluation(meter, attemptId, { paid, dispositions, clearLegacySettled });
        if (committed.record?.pendingPaidTwice?.length) {
          await deliverPendingPaidTwice(attemptId, meter, committed.record).catch(() => false);
        }
      }
      return { repaired: repairedCount, remaining: untyped.length - repairedCount };
    },
    recordTransaction(attemptId, transactionId) {
      assertValidAttemptId(attemptId);
      if (!/^[0-9]+$/.test(transactionId)) throw new AuthorizeNetError("invalid_transaction_id");
      let overflowed = false;
      options.store.transaction(tx => {
        const current = tx.read(attemptId);
        if (!current) return;
        const nextNotices = (current.notices ?? 0) + 1;
        const nextVersion = recordVersion(current) + 1;
        const existingIds = transactionsOf(current);
        const isEvictableResolved = (id: string) => {
          if (id === current.paidId) return true;
          if (current.alsoPaid?.includes(id)) return !current.pendingPaidTwice?.includes(id);
          const disp = current.dispositions?.[id];
          // On unpaid attempts, only definitive `unpaid` may be evicted; partial/nonpayment/mismatch and
          // untyped legacy `settled[]` entries are blocking holds that fail closed without eviction.
          if (!current.paidId) return disp?.kind === "unpaid";
          return Boolean(disp) || Boolean(current.settled?.includes(id));
        };

        if (existingIds.includes(transactionId)) {
          const ids = existingIds.filter(id => id !== transactionId);
          ids.push(transactionId);
          tx.write(attemptId, {
            ...current,
            transactionId: ids.at(-1) ?? transactionId,
            transactionIds: ids,
            notices: nextNotices,
            version: nextVersion,
          });
          return;
        }

        if (existingIds.length >= AUTHORIZE_NET_TRANSACTIONS_PER_ATTEMPT && isEvictableResolved(transactionId)) {
          // Replay of an already-resolved transaction must never evict an unresolved try.
          tx.write(attemptId, {
            ...current,
            notices: nextNotices,
            version: nextVersion,
          });
          return;
        }

        const ids = [...existingIds, transactionId];
        if (ids.length > AUTHORIZE_NET_TRANSACTIONS_PER_ATTEMPT) {
          const resolvedIndex = ids.findIndex((id, idx) => idx < ids.length - 1 && isEvictableResolved(id));
          if (resolvedIndex >= 0) {
            ids.splice(resolvedIndex, 1);
          } else {
            // All 20 slots are unresolved or pending notification: fail closed without silent eviction.
            ids.pop();
            overflowed = true;
            tx.write(attemptId, {
              ...current,
              overflow: true,
              notices: nextNotices,
              version: nextVersion,
            });
            return;
          }
        }
        tx.write(attemptId, {
          ...current,
          transactionId: ids.at(-1) ?? transactionId,
          transactionIds: ids,
          notices: nextNotices,
          version: nextVersion,
        });
      });
      if (overflowed) throw new AuthorizeNetError("transaction_overflow");
    },
  };
}
