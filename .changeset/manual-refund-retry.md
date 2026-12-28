---
"@dinkuskit/payments": patch
---

After a failed Authorize.net payment lookup, Payments now checks for a refund you made in the Merchant Interface before trying to issue its own.
