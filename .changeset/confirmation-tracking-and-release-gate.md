---
"@dinkuskit/payments": patch
---

Count every further Authorize.net payment on a checkout, including one past the 20-item `alsoPaid` list, so a 21st proven payment is no longer recorded as "read and not a payment" and the owner is told about it to refund by hand. The listed ids stay bounded at 20, keeping the status wire at its 21-id limit, and `openTries` still drains without re-reading the provider.

Promotion now requires the recorded beta-store `@running` proof to name the target version exactly and to report no failure, so a proof such as `FAILED 0.9.0-beta.80` can no longer promote `0.9.0-beta.8` on a substring match.
