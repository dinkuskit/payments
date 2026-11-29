---
"@dinkuskit/payments": minor
---

An owner can now run the Payments Worker on their own Cloudflare account. The sign-in issuer is operator-configured with strict HTTPS validation and fails closed with a clear error, so a deployment only ever trusts passes from its configured issuer. A new self-hosted direct mode lets an owner who already has Stripe use their own merchant secret key with no Connect platform required, covering connection, checkout, webhooks, and a clean failure for the Connect-only provider-identity check. The hosted Connect behavior is unchanged when the mode is off. Ships with a step-by-step self-hosting deploy guide and a template Wrangler config.
