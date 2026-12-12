---
"@dinkuskit/payments": patch
---

Support full Commerce UUID `attemptId`s (up to 200 characters) in the Authorize.net adapter by allocating a durable, collision-checked `<= 20`-character `{storeTag}.{shortRef}` invoice reference with a reverse lookup index, updating pay-page session routing for full attempt IDs, and preserving backwards compatibility with pre-upgrade legacy short-ID records.
