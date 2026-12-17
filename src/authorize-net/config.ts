import { AuthorizeNetError, authorizeNetMode } from "./checkout.js";

/** Validate at both HTTP admission and the Durable Object (alarms bypass HTTP). */
export function authorizeNetConfig(env: {
  AUTHORIZE_NET_MODE?: string;
  AUTHORIZE_NET_API_LOGIN_ID?: string;
  AUTHORIZE_NET_TRANSACTION_KEY?: string;
  AUTHORIZE_NET_SIGNATURE_KEY?: string;
  AUTHORIZE_NET_MERCHANT_ID?: string;
}) {
  const mode = authorizeNetMode(env.AUTHORIZE_NET_MODE);
  const credentials = [env.AUTHORIZE_NET_API_LOGIN_ID, env.AUTHORIZE_NET_TRANSACTION_KEY, env.AUTHORIZE_NET_SIGNATURE_KEY];
  if (credentials.some(value => typeof value !== "string" || !value.trim() || value.trim() !== value)) {
    throw new AuthorizeNetError("missing_credentials");
  }
  // Merchant IDs travel on checkout bindings. Never use a live secret as that public identity.
  const merchantId = env.AUTHORIZE_NET_MERCHANT_ID || (mode === "test" ? env.AUTHORIZE_NET_API_LOGIN_ID : undefined);
  if (typeof merchantId !== "string" || !merchantId || merchantId.trim() !== merchantId || merchantId.length > 200 ||
      (mode === "live" && credentials.includes(merchantId))) {
    throw new AuthorizeNetError("invalid_merchant_id");
  }
  return { mode, merchantId };
}
