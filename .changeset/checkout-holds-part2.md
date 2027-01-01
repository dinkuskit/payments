---
"@dinkuskit/payments": minor
---

Add versioned `settlement/capabilities` protocol preflight, atomic idempotent pre-creation `settlement/cancel` tombstones that permanently fence late `settlement/start` calls with `not-created` evidence while preserving `UNKNOWN_ATTEMPT` probes on `settlement/verify`, and strict `displayedTotal`/`idempotencyKey` validation on `settlement/submit`.
