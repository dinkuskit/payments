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
  /**
   * Opt-in fulfillment endpoint for one store's external digital ledger.
   * All three must be set to enable delivery: the endpoint and secret are
   * Worker-wide, so the site id binds them to the single store that opted
   * in and no other store's paid events are signed or sent there.
   */
  FULFILLMENT_WEBHOOK_URL?: string;
  FULFILLMENT_WEBHOOK_SECRET?: string;
  FULFILLMENT_WEBHOOK_SITE_ID?: string;
}
