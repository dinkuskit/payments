---
"@dinkuskit/payments": patch
---

Classify Authorize.net $0 settlements, provisional holds, and `settlementError` as non-terminal `unknown`, persist bounded terminal try dispositions with single-pass `settle()` and CAS guards, enforce an invocation-wide 30-call sandbox meter with fair alarm rotation and 20-item overflow protection, and make `paidTwice` notifications durably idempotent and alarm-discoverable.
