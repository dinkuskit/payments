---
"@dinkuskit/payments": patch
---

Payment settings now refuses a restricted Stripe key that can't read your payments, and names each permission it lacks. Before, such a key could take money that your store never recorded.

The payment schedule no longer answers `ok` when Stripe or Authorize.net refuses to show a payment, refund or dispute: it answers `degraded` with the reason.

An Authorize.net payment or refund that was approved and then failed to settle, or was returned, is now marked for review, and Payment settings shows an alert with the order. Before, it was skipped.
