---
"@dinkuskit/payments": minor
---

Pay with the store's own Stripe key. Payment settings now takes one secret or restricted key, reads its account, sets up Stripe's webhook on a public HTTPS store, and keeps both encrypted; with a key saved, the page no longer asks DinkusKit.com anything. Private `settlement/*` routes let the store's own code start checkouts, check payments, pass on Stripe webhooks and refund, each safe to repeat, and hand Commerce signed proof of what Stripe confirmed. Hosted Connect works as before. A saved key takes no payments until the store's own code calls these routes, and this has not been run against a real Stripe account yet.
