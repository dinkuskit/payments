---
"@dinkuskit/payments": minor
---

Add idempotent Stripe `0s` `settlement/cancel`, Authorize.net `AcceptUI.js` SAQ-A lightbox (`publicClientKey` auto-discovery + lazy backfill, `settlement/submit`, `0s` `settlement/cancel`, and safe `20m` legacy `Accept Hosted` drain), and drain-on-switch `provider_keys` retention (`{ active, draining }` with auto-retire and explicit `Remove draining key` override).
