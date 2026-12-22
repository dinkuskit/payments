---
"@dinkuskit/payments": minor
---

Add the storage and signing that direct provider keys will use: saved payment attempts, refund and void intents, a settlement ledger with expiring claims, and signed payment evidence for Commerce. The plugin now declares four storage collections and an encrypted `host_proof_key` setting. No route or screen uses them yet, so hosted Connect works as before. Builds now fail when the plugin is over 120 KiB.
