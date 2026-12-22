import { AuthorizeNetError, authorizeNetMode } from "./checkout.js";

/** Reads one Authorize.net account's settings. Errors carry codes only, never a setting's value. */
export function authorizeNetConfig(env: {
  AUTHORIZE_NET_MODE?: unknown;
  AUTHORIZE_NET_API_LOGIN_ID?: unknown;
  AUTHORIZE_NET_TRANSACTION_KEY?: unknown;
  AUTHORIZE_NET_SIGNATURE_KEY?: unknown;
  AUTHORIZE_NET_MERCHANT_ID?: unknown;
}): { mode: "test" | "live"; merchantId: string } {
  const mode = authorizeNetMode(env.AUTHORIZE_NET_MODE);
  const apiLoginId = env.AUTHORIZE_NET_API_LOGIN_ID;
  const keys = [env.AUTHORIZE_NET_TRANSACTION_KEY, env.AUTHORIZE_NET_SIGNATURE_KEY];
  if ([apiLoginId, ...keys].some(value => typeof value !== "string" || !value || value.trim() !== value)) {
    throw new AuthorizeNetError("missing_credentials");
  }
  // The merchant ID travels on checkout bindings, so it is public. Only sandbox may fall back to the login ID.
  const merchantId = env.AUTHORIZE_NET_MERCHANT_ID || (mode === "test" ? apiLoginId : undefined);
  if (typeof merchantId !== "string" || merchantId.trim() !== merchantId || merchantId.length > 200 ||
      keys.includes(merchantId) || (mode === "live" && merchantId === apiLoginId)) {
    throw new AuthorizeNetError("invalid_merchant_id");
  }
  return { mode, merchantId };
}
