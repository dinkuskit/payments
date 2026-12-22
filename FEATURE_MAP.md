# Feature ownership map

The hosted connection backend is implemented locally. No feature has a
released public compatibility promise yet.

| Planned feature ID | Responsibility | Explicit exclusions | Status |
| --- | --- | --- | --- |
| `dinkus.payments-provider` | One server-owned active-provider selection and the adapter boundary that implements Commerce's payment-provider contract | Checkout totals, payment-attempt persistence, orders, receipts, browser provider selection, fallback routing | local CheckoutPaymentPort adapter |
| `dinkus.payments-stripe` | Stripe Checkout Session transport, durable attempt mapping, webhook signature verification, and normalized outcomes | Secret storage, Commerce state transitions, marking paid from events, non-Stripe processors, live Stripe proof | local test-mode adapter |
| `dinkus.payments-authorize-net` | Authorize.net Accept Hosted transport, pay page that posts a fresh form token, authoritative transaction lookup, durable token mapping, and signed webhook wakes | Secret storage, Commerce state transitions, marking paid from events, live Authorize.net proof | local sandbox-only adapter |
| `dinkus.payments-connection` | Shared-account authentication, persistent store binding, resumable Stripe onboarding, new-checkout readiness, and existing-binding reads | Login/account creation, registry admin rendering, account switching, live activation | local test-mode backend |
| `dinkus.payments-direct` | Stripe or Authorize.net with the store's own keys: the keys screen, its automatic webhook, private `settlement/*` routes, saved attempts, refunds, Authorize.net voids and form tokens, the settlement ledger, and signed payment evidence ([Stripe](docs/direct-stripe.md), [Authorize.net](docs/direct-authorize-net.md)) | Orders and marking them paid (Commerce), the store's public webhook address, Authorize.net pay page and schedule (the store's own code), unsigned evidence | built and tested against stand-ins for both providers; no real Stripe or Authorize.net account, and no store code calls it yet |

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
