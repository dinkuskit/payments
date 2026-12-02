---
"@dinkuskit/payments": patch
---

Let a reconciler read past a full page of older unacknowledged payment notices without acknowledging or dropping them. `GET /v1/checkout/wakes` still returns the same JSON array when no cursor is sent. Send `X-Dinkus-Payments-Include: wake-page`, or pass `cursor` from the previous page, to receive `{ wakes, hasMore, nextCursor }` in `(received_at, event_id)` order. A bad cursor is `400` and leaves every notice where it is.
