# Feature ownership map

The plugin is `dinkus.payments-direct`: it does all its work inside the store. The
hosted connection backend stays only for stores on plugins up to v0.6.1 and the
playground. No feature has a released public compatibility promise yet.

| Planned feature ID | Responsibility | Explicit exclusions | Status |
| --- | --- | --- | --- |
| `dinkus.payments-provider` | One server-owned active-provider selection and the adapter boundary that implements Commerce's payment-provider contract | Checkout totals, payment-attempt persistence, orders, receipts, browser provider selection, fallback routing | local CheckoutPaymentPort adapter |
| `dinkus.payments-stripe` | Stripe Checkout Session transport, durable attempt mapping, webhook signature verification, and normalized outcomes | Secret storage, Commerce state transitions, marking paid from events, non-Stripe processors, live Stripe proof | local test-mode adapter |
| `dinkus.payments-authorize-net` | Authorize.net Accept Hosted transport, pay page that posts a fresh form token, authoritative transaction lookup, durable token mapping, and signed webhook wakes | Secret storage, Commerce state transitions, marking paid from events, live Authorize.net proof | local sandbox-only adapter |
| `dinkus.payments-connection` | The hosted service only: shared-account authentication, persistent store binding, resumable Stripe onboarding, new-checkout readiness, and existing-binding reads | Anything in the plugin: it dropped Connect after v0.6.1 (decision 042) and calls no DinkusKit.com host. Login/account creation, account switching, live activation | local test-mode backend, kept for stores on v0.6.1 or older |
| `dinkus.payments-direct` | Stripe or Authorize.net with the store's own keys: the keys screen, its automatic webhook, private `settlement/*` routes, saved attempts, refunds, Authorize.net voids and form tokens, the settlement ledger, signed payment evidence, `settlement/reconcile` (one bounded look at the provider's lists), the daily Authorize.net webhook check, and the owner's alerts for a checkout paid twice, a payment that never settled or a refund that came back ([Stripe](docs/direct-stripe.md), [Authorize.net](docs/direct-authorize-net.md)) | Orders and marking them paid (Commerce), the store's public webhook address, Authorize.net pay page and the schedule that calls `settlement/reconcile` every minute (the store's own code), unsigned evidence | the default and only setup in the plugin (decision 042); the [DinkusKit store template](https://github.com/dinkuskit/template-store/blob/main/docs/implementation/host-checkout.md) calls it for checkout, webhooks and the schedule; automated tests use stand-ins, [deployed checks](docs/DEPLOY.md#check-a-test-order) used both providers in test mode only |
| `dinkus.payments-direct` (MCP) | Editor and Administrator reads of local payment attempts (`payments_status_show`) and gross USD captures by mode (`payments_sales_summary`) | Mutations, processor calls, credentials, shopper details and order state | [Read-only tools](docs/website/reference/payments.md#read-payment-status-and-sales-with-mcp) with site consent |

## Boundary rules

- Install type: the sandboxed Registry plugin is the supported product. A
  native entry is a developer and test setup with no features the Registry
  build lacks, except gaps the README lists (owner rule, 2026-10-08).
- Commerce defines the payment-provider contract. Payments implements it and
  must not create a second checkout or order model.
- Provider selection is store-level server state. A checkout request never
  chooses or overrides it.
- The demo supports server-selected providers `stripe` and `authorize_net`, and
  currency `USD`. Stripe bindings use only `stripeAccountId`; Authorize.net
  bindings use only `authorizeNetMerchantId`.
- Unknown providers and non-USD amounts fail before provider contact.
- Authorize.net lookup leaves a try unconfirmed if its transaction details
  supply a settlement amount that cannot be read as exact cents.
- No provider silently falls back to another provider after any result or
  failure.
