---
"@dinkuskit/payments": patch
---

Ignore validly signed, non-replayed Authorize.net webhooks that are non-transaction events or carry a missing or non-DinkusKit `merchantReferenceId` with HTTP `200` (`{ received: true, ignored: true }`) and zero durable writes or provider lookups, preventing webhook deactivation on shared Authorize.net merchant accounts (for example, an existing storefront or virtual terminal alongside DinkusKit) while preserving signature, replay, and cross-store `site_mismatch` enforcement.
