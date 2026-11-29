---
"@dinkuskit/payments": minor
---

Carry bounded storefront entitlement metadata on Stripe checkouts and notify digital ledgers after payment. A current checkout request may include `entitlementMetadata` (up to 8 short string pairs, such as a customer `account_id` or credit SKU); Payments rejects reserved `dinkus_*` keys and oversized or malformed maps, pins the validated map on the attempt, and sends it to Stripe namespaced as `storefront_<key>` so its own `dinkus_attempt`/`dinkus_binding`/`dinkus_site` metadata can never be overwritten. Stores that set `FULFILLMENT_WEBHOOK_URL` and `FULFILLMENT_WEBHOOK_SECRET` also get one HMAC-SHA256-signed `payments.fulfillment.paid` POST per verified paid checkout, keyed by the deterministic idempotency key `stripe:<event id>` and claimed before sending so duplicate provider events never double-credit; the endpoint must be public HTTPS. Checkouts without metadata or a configured endpoint are unchanged.
