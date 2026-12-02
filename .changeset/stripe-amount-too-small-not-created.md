---
"@dinkuskit/payments": patch
---

A positive total below Stripe's minimum-amount (for example $0.49) used to leave the shopper's cart frozen: Payments translated Stripe's deterministic HTTP 400 `amount_too_small` into `unknown` and kept the claim, so lookup after Durable Object eviction still answered `unknown` and Commerce left the cart `CHECKOUT_FROZEN`. Payments now durably marks such an attempt as `not-created` (Stripe returned before creating any Checkout Session, and the same idempotency key can only replay that rejection), never creates a session for it again, and answers `not-created` on lookup, so Commerce can unfreeze the cart and the shopper can check out with a qualifying total. Lost responses, 5xx, and generic 4xx still answer `unknown` and keep the claim for a same-key retry, so the lost-response recovery is unchanged.
