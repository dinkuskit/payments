---
"@dinkuskit/payments": minor
---

Pay with the store's own Authorize.net keys. Payment settings now takes the API Login ID, Transaction Key and Signature Key, checks the account and its Transaction Details API (E00011 is explained), and sets up or repairs the webhook on a public HTTPS store. The same private `settlement/*` routes return the Accept Hosted form token for the store's pay page, find payments by their own reference, never count a held payment as paid, and void or refund depending on whether the payment has settled. A refund whose answer was lost is looked for and never sent twice. Hosted Connect and direct Stripe work as before. Saved keys take no payments until the store's own code calls these routes, and this has not been run against a real Authorize.net account yet.
