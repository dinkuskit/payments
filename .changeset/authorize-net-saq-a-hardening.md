---
"@dinkuskit/payments": patch
---

Harden the Authorize.net SAQ A boundary. `X-ANET-Signature` must now be exactly `sha512=` followed by 128 uniformly upper- or lower-case hex digits and is checked with WebCrypto's constant-time HMAC-SHA512 verify over the raw body bytes; a `SHA512=` prefix or mixed-case hex is refused as `invalid_signature`. The browser return hint also refuses credentialed, fragment, or non-ASCII return URLs. A new `accept-hosted-guard` module adds offline checks for the canonical Accept Hosted form URL per mode, store-origin return pages, full-page (no iframe, no card data) hosted payment requests, and an opt-in signed `eventDate` drift check.
