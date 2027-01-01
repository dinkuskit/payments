---
"@dinkuskit/payments": patch
---

Resolve candidate ledger keys via bounded `getMany` batches and persist typed Stripe/order-scan recovery continuations within EmDash's 30-call bridge budget, validate exact capture identities before recording Authorize.net voids with fenced `paid_twice` wake delivery, and separate Authorize.net discovery vs. verified settlement watermarks with bounded spill and gap repair.
