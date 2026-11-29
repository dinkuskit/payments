---
---

Make G1-04 Authorize.Net concurrent mint checks deterministic by replacing `setTimeout(1)` poll loops with an explicit `state.untilMints(n)` promise barrier.
