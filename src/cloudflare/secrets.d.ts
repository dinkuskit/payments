// Supplied through the host secret binding, never plugin settings or source.
interface Env {
  STRIPE_API_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  /** Stripe TEST secret key of the playground sandbox account. Must be sk_test_; fails closed otherwise. */
  STRIPE_PLAYGROUND_SECRET_KEY?: string;
  AUTHORIZE_NET_API_LOGIN_ID: string;
  AUTHORIZE_NET_TRANSACTION_KEY: string;
  AUTHORIZE_NET_SIGNATURE_KEY: string;
  STRIPE_DIAGNOSTIC_OPERATOR_ACCOUNT?: string;
  STRIPE_DIAGNOSTIC_OPERATOR_SITE?: string;
  STRIPE_DIAGNOSTIC_EXPECTED_ACCOUNT?: string;
  /** Opt-in fulfillment endpoint for external digital ledgers; both must be set to enable delivery. */
  FULFILLMENT_WEBHOOK_URL?: string;
  FULFILLMENT_WEBHOOK_SECRET?: string;
}
