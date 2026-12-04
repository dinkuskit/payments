---
"@dinkuskit/payments": patch
---

Payment settings no longer marks a store not ready after **Check provider identity**. That diagnostic does not check the payment connection or TEST orders; **Check connection** still reads both.
