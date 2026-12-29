---
"@dinkuskit/payments": patch
---

Batch ledger lookups, deduplicate invoice reference queries, and persist mid-page resume state in the Authorize.net sweep so large transaction pages stay within EmDash's 30-call sandbox bridge limit across ticks.
