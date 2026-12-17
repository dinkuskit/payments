---
"@dinkuskit/payments": patch
---

Avoid rewriting an unchanged Stripe Checkout Session mapping when the same payment is looked up again. Payments still checks the current result with Stripe and saves any missing session details it recovers.
