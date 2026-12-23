import { assertMerchantReturnUrl, parseAnetSignature, verifyAnetSignature } from "./accept-hosted-guard.js";
import { AuthorizeNetError, type AuthorizeNetTransaction } from "./checkout.js";

export class AuthorizeNetWebhookError extends Error {}

export interface AuthorizeNetWebhookEvent {
  readonly id: string;
  readonly payload: unknown;
  readonly transaction: AuthorizeNetTransaction | null;
  /** `payload.merchantReferenceId` from the signed body: the checkout's store-bound reference. */
  readonly invoiceReference?: string;
  /** `payload.id` of a transaction notice. */
  readonly transactionId?: string;
}

function signedNotificationId(parsed: unknown): string {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuthorizeNetWebhookError("invalid_payload");
  }
  const notificationId = (parsed as { notificationId?: unknown }).notificationId;
  if (typeof notificationId !== "string" || !/^[-A-Za-z0-9_:.]{1,200}$/.test(notificationId)) {
    throw new AuthorizeNetWebhookError("invalid_event_id");
  }
  return notificationId;
}

/**
 * Authorize.net's payment notices carry the transaction as `payload.id` when `payload.entityName` is
 * "transaction", and the request's refId, which Payments sets to the checkout's store-bound reference, as
 * `payload.merchantReferenceId` (https://developer.authorize.net/api/reference/features/webhooks.html).
 * Anything else names no checkout.
 */
function noticeFields(body: Record<string, unknown>): { transactionId?: string; invoiceReference?: string } {
  const payload = body.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const fields = payload as Record<string, unknown>;
  if (fields.entityName !== "transaction") return {};
  const id = typeof fields.id === "number" && Number.isSafeInteger(fields.id) ? String(fields.id) : fields.id;
  const reference = fields.merchantReferenceId;
  return {
    ...(typeof id === "string" && /^[0-9]{1,20}$/.test(id) ? { transactionId: id } : {}),
    ...(typeof reference === "string" && /^[A-Za-z0-9._-]{1,20}$/.test(reference) ? { invoiceReference: reference } : {}),
  };
}

/**
 * Authorize.net documents X-ANET-Signature as sha512=<hex HMAC> over the
 * original request body using the account Signature Key. Replay and wake
 * identity come from the signed `notificationId`; the caller event ID must
 * match it. Signature verification alone cannot distinguish a replay.
 */
export async function verifyAuthorizeNetWebhook(
  payload: Uint8Array,
  signature: string,
  signatureKey: string,
  /** From `X-ANET-Notification-Id`. Authorize.net does not document that header, so a caller may have none. */
  eventId: string | undefined,
  seenEventIds: Set<string>,
): Promise<AuthorizeNetWebhookEvent> {
  if (!(payload instanceof Uint8Array)) throw new AuthorizeNetWebhookError("raw_payload_required");
  if (!signatureKey) throw new AuthorizeNetWebhookError("missing_signature_key");
  if (!parseAnetSignature(signature)) throw new AuthorizeNetWebhookError("invalid_signature");
  if (eventId !== undefined && !/^[-A-Za-z0-9_:.]{1,200}$/.test(eventId)) throw new AuthorizeNetWebhookError("invalid_event_id");
  if (!await verifyAnetSignature(payload, signature, signatureKey)) throw new AuthorizeNetWebhookError("invalid_signature");

  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder().decode(payload)); }
  catch { throw new AuthorizeNetWebhookError("invalid_payload"); }
  const notificationId = signedNotificationId(parsed);
  if (eventId !== undefined && notificationId !== eventId) throw new AuthorizeNetWebhookError("notification_id_mismatch");
  if (seenEventIds.has(notificationId)) throw new AuthorizeNetWebhookError("replayed_event");
  const { transactionId, invoiceReference } = noticeFields(parsed as Record<string, unknown>);
  return { id: notificationId, payload: parsed, transaction: null, invoiceReference, transactionId };
}

export function createAuthorizeNetWebhookHandler(options: {
  signatureKey: string;
  seenEventIds: Set<string>;
  wake: (event: AuthorizeNetWebhookEvent) => Promise<void>;
}) {
  return async (payload: Uint8Array, signature: string, eventId: string): Promise<void> => {
    const event = await verifyAuthorizeNetWebhook(payload, signature, options.signatureKey, eventId, options.seenEventIds);
    await options.wake(event);
    options.seenEventIds.add(event.id);
  };
}

export function verifyAuthorizeNetReturn(input: {
  requestUrl: string;
  configuredUrl: string;
  transactionId: string;
  amount: string;
  currency: string;
}): { transactionId: string; amount: string; currency: "USD" } {
  const expected = new URL(input.configuredUrl);
  let actual: URL;
  try { actual = assertMerchantReturnUrl(input.requestUrl, [expected.origin]); }
  catch { throw new AuthorizeNetError("forged_return_url"); }
  if (actual.pathname !== expected.pathname) throw new AuthorizeNetError("forged_return_url");
  if (!/^[0-9]+$/.test(input.transactionId) || input.currency !== "USD" || !/^[0-9]+(?:\.[0-9]{1,2})?$/.test(input.amount)) {
    throw new AuthorizeNetError("invalid_return");
  }
  // This is a navigation hint only. The transaction must still be looked up
  // and amount-checked before Commerce can decide paid/unpaid.
  return { transactionId: input.transactionId, amount: input.amount, currency: "USD" };
}
