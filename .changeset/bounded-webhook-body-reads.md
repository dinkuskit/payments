---
"@dinkuskit/payments": patch
---

Enforce a bounded 256 KiB streaming body read limit on the hosted Stripe and Authorize.net webhook routes before signature verification, returning HTTP 413 (`payload_too_large`) on oversized payloads.
