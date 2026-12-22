import { AuthorizeNetError, authorizeNetMode } from "./checkout.js";

/** The rules for one Authorize.net account's settings. Errors carry codes only, never a setting's value. */
export function checkAuthorizeNetAccount(account: {
  mode?: unknown;
  apiLoginId?: unknown;
  transactionKey?: unknown;
  signatureKey?: unknown;
  merchantId?: unknown;
}): { mode: "test" | "live"; merchantId: string } {
  const mode = authorizeNetMode(account.mode);
  const { apiLoginId } = account;
  const keys = [account.transactionKey, account.signatureKey];
  if ([apiLoginId, ...keys].some(value => typeof value !== "string" || !value || value.trim() !== value)) {
    throw new AuthorizeNetError("missing_credentials");
  }
  // The merchant ID travels on checkout bindings, so it is public. Only sandbox may fall back to the login ID.
  const merchantId = account.merchantId || (mode === "test" ? apiLoginId : undefined);
  if (typeof merchantId !== "string" || merchantId.trim() !== merchantId || merchantId.length > 200 ||
      keys.includes(merchantId) || (mode === "live" && merchantId === apiLoginId)) {
    throw new AuthorizeNetError("invalid_merchant_id");
  }
  return { mode, merchantId };
}

/** Reads one account's settings from the environment. */
export const authorizeNetConfig = (env: {
  AUTHORIZE_NET_MODE?: unknown;
  AUTHORIZE_NET_API_LOGIN_ID?: unknown;
  AUTHORIZE_NET_TRANSACTION_KEY?: unknown;
  AUTHORIZE_NET_SIGNATURE_KEY?: unknown;
  AUTHORIZE_NET_MERCHANT_ID?: unknown;
}) => checkAuthorizeNetAccount({
  mode: env.AUTHORIZE_NET_MODE, apiLoginId: env.AUTHORIZE_NET_API_LOGIN_ID, transactionKey: env.AUTHORIZE_NET_TRANSACTION_KEY,
  signatureKey: env.AUTHORIZE_NET_SIGNATURE_KEY, merchantId: env.AUTHORIZE_NET_MERCHANT_ID,
});
