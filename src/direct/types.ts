/** Shared shapes for the direct (no hosted Payments service) settlement path. */

export const DIRECT_PROVIDERS = ["stripe", "authorize_net"] as const;
export type DirectProvider = (typeof DIRECT_PROVIDERS)[number];

export const DIRECT_MODES = ["test", "live"] as const;
export type DirectMode = (typeof DIRECT_MODES)[number];

export const FINANCIAL_OPERATION_TYPES = [
  "authorization",
  "capture",
  "partial_refund",
  "full_refund",
  "void",
  "dispute_opened",
  "dispute_won",
  "dispute_lost",
] as const;
export type FinancialOperationType = (typeof FINANCIAL_OPERATION_TYPES)[number];

export const REVERSAL_OPERATION_TYPES = ["partial_refund", "full_refund", "void"] as const;
export type ReversalOperationType = (typeof REVERSAL_OPERATION_TYPES)[number];

/** The order and money facts every direct row carries. Amounts are integer minor units. */
export interface SettlementIdentity {
  provider: DirectProvider;
  merchantAccountId: string;
  mode: DirectMode;
  storeId: string;
  orderId: string;
  /** Commerce's version of the locked order this money belongs to. */
  lockVersion: number;
  amountMinor: number;
  currency: string;
}

/** Exactly the facts a host proof signs. */
export interface FinancialEventEvidence extends SettlementIdentity {
  operationType: FinancialOperationType;
  /** The provider's own ID for this operation. */
  providerOpId: string;
}

/** Travels beside the evidence. Made on demand and never stored. */
export interface SignedFinancialProof {
  kid: string;
  /** Lowercase hex HMAC-SHA256. */
  signature: string;
}

/** The `host_proof_key` secret setting. Keys are 32 bytes in lowercase hex. */
export interface HostProofKeyRing {
  activeKid: string;
  keys: Record<string, string>;
}

/** Scheduling and lease fields, the same on every collection a worker claims from. */
export interface LeasedRecord {
  /**
   * ISO 8601 time of the next piece of work, or null when there is none. Text,
   * because EmDash's index on a field cannot serve a numeric range: a number here
   * would make every claim read every row the store ever saved.
   */
  dueAt: string | null;
  /** Epoch ms. Starts at 0: storage range filters never match a missing or null value. */
  leaseUntil: number;
  leaseOwner: string | null;
  /** How many times the row was claimed, crashes included. Never reset: it tells one claim from the next. */
  attempts: number;
  /** ISO 8601. */
  createdAt: string;
  updatedAt: string;
}

export const DIRECT_ATTEMPT_STATUSES = [
  "creating", "open", "held", "paid", "expired", "not_created", "review",
] as const;
export type DirectAttemptStatus = (typeof DIRECT_ATTEMPT_STATUSES)[number];

export const DIRECT_ATTEMPT_FLOWS = ["accept_hosted", "accept_ui"] as const;
export type DirectAttemptFlow = (typeof DIRECT_ATTEMPT_FLOWS)[number];

export interface InFlightSubmission {
  id: string;
  sentAt: string;
  idempotencyKey?: string;
}

export interface OrderScanState {
  c?: string | null;
  n: number;
  k: number;
  x?: boolean;
  d: boolean;
  e?: string | null;
}

export interface StripeRecoveryState {
  pi?: string;
  ch?: string;
  amt?: number;
  cur?: string;
  ra?: string;
  rd?: boolean;
  da?: string;
  dd?: boolean;
  b?: boolean;
  /** True when an earlier recovery pass detected a ledger identity/settlement conflict. */
  c?: boolean;
}

export interface PendingFact {
  operationType: FinancialOperationType;
  providerOpId: string;
  amountMinor: number;
  currency: string;
}

export interface AttemptContinuation {
  phase: "session" | "lookup" | "facts" | "order_scan";
  stripe?: StripeRecoveryState;
  pendingFacts?: PendingFact[];
  orderScan?: OrderScanState;
  stalls?: number;
}

export interface DirectAttemptRecord extends SettlementIdentity, LeasedRecord {
  id: string;
  /** Unique per attempt. Authorize.net payments are found again by it. */
  invoiceRef: string;
  /** Hash of the whole payment request, so a repeat with other lines or prices is refused. */
  fingerprint: string;
  /** The exact provider request. A repeat sends these bytes again, never a rebuilt request. */
  request: string;
  /** Unix seconds after which nothing can be paid through `request`. */
  requestExpiresAt: number;
  /** ISO 8601 time `request` was first sent, saved before sending it. */
  sentAt: string | null;
  /** The provider's payment page, once known. For Authorize.net, its form token and how long that works. Times are Unix seconds. */
  sessionId: string | null;
  sessionUrl: string | null;
  sessionCreatedAt: number | null;
  sessionExpiresAt: number | null;
  /** The provider's payment ID, once known. */
  paymentId: string | null;
  /** Epoch ms from which settled Authorize.net batches are still to be read for another payment. Missing until one call could not read them all. */
  scannedTo?: number;
  /** True once a cancellation was requested on this attempt, fencing any new mint or charge submission. */
  cancelRequested?: boolean;
  /** True when `settlement/cancel` fenced this attemptId before `settlement/start` created a row. */
  cancelTombstone?: boolean;
  /** Bitmask of explicitly bound tombstone fields (1 = orderId, 2 = lockVersion). */
  tombstoneBound?: number;
  /** Distinguishes Authorize.net AcceptUI.js lightbox attempts from pre-upgrade Accept Hosted records. */
  flow?: DirectAttemptFlow;
  /** Durable lease saved before calling Authorize.net `createTransactionRequest` for AcceptUI.js `opaqueData`. */
  inFlightSubmission?: InFlightSubmission | null;
  /** Typed durable continuation persisted when work splits across bounded 30-call invocations. */
  continuation?: AttemptContinuation | null;
  status: DirectAttemptStatus;
  /** Why the attempt is unclear, was not created, or needs review. */
  reason: string | null;
}

export interface SettlementLedgerRecord extends FinancialEventEvidence, LeasedRecord {
  /** `provider:merchantAccountId:mode:operationType:providerOpId` */
  id: string;
  /** ISO 8601 time Commerce confirmed it recorded this event. */
  ackedAt: string | null;
}

/**
 * `intent` is saved before the provider is called. `sending` means a call may have
 * reached the provider, so an unanswered one is looked up, not sent again.
 */
export const REVERSAL_OPERATION_STATUSES = [
  "intent", "sending", "waiting_settlement", "done", "refused", "review",
] as const;
export type ReversalOperationStatus = (typeof REVERSAL_OPERATION_STATUSES)[number];

export interface ReversalOperationRecord extends SettlementIdentity, LeasedRecord {
  id: string;
  /** The payment attempt the command was first sent for. */
  attemptId: string;
  operationType: ReversalOperationType;
  /** The provider payment being refunded or voided. */
  paymentId: string;
  /** Unique per reversal. A lost Authorize.net refund is found again by it. */
  refundRef: string;
  status: ReversalOperationStatus;
  /** The provider's ID for the refund, once known. An Authorize.net void has none of its own, so it is `paymentId` again. */
  providerOpId: string | null;
  /** ISO 8601 time the provider call was started. */
  sentAt: string | null;
  /** True when the voided authorization/hold never produced a captured ledger row. */
  uncapturedHold?: boolean;
  /** True once the provider reversal succeeded, persisted separately from ledger recording and wake. */
  externalSettled?: boolean;
  /** Durable obligation to wake the parent attempt after reversal completion. */
  paidTwiceWake?: "pending" | "done" | null;
  /** Why the reversal was refused or needs review. */
  reason: string | null;
}

/** Where a provider event or batch scan stopped. */
export interface CursorRecord {
  value: string | null;
  updatedAt: string;
}
