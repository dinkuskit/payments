---
"@dinkuskit/payments": patch
---

Keep fully discounted (`$0.00`) merchandise items on Stripe Checkout for paid orders so Stripe's payment page and receipt match Commerce's saved order item-for-item. Free shipping and zero sales tax remain omitted, and in-flight `stripe-whole-line-v1`/`v2` attempts still retry with their original Stripe parameters.
