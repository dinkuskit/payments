---
"@dinkuskit/payments": patch
---

Correct the Authorize.net live API host to `api.authorize.net`, select live endpoints only for the exact mode `live`, and refuse redirects on Authorize.net API calls. No shipped path selects live mode: the hosted service stays sandbox-only.
