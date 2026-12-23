# Payment setup inside EmDash

DinkusKit Payments takes payments for your DinkusKit Commerce store with your own
Stripe or Authorize.net account.

- Paste one Stripe key, or your three Authorize.net keys, on **Payment settings**.
- Your store talks to the provider directly. The money goes straight to you, and
  Payments never contacts a DinkusKit server.
- Payments sets up the provider's webhook, and also finds payments, refunds and
  disputes whose update got lost.
- The page tells you when a checkout was paid twice or a refund didn't reach the
  shopper.

Commerce owns your products, checkout totals and orders. Payments handles the
processor and hands Commerce a signed record of every payment.

This needs a store whose own code supports direct payments. Start in test mode: a
successful test does not establish live-payment readiness. This version has not been
run against a real Stripe or Authorize.net account yet.

The screenshot shows the setup page of an earlier version, in a local demonstration
with no account connected and no payment made.

[Get started](https://dinkuskit.com/start) ·
[Payments documentation](https://dinkuskit.com/docs/reference/payments) ·
[DinkusKit website](https://dinkuskit.com)

Building an EmDash store? If this helps your project,
[star DinkusKit Payments on GitHub](https://github.com/dinkuskit/payments).
Issues and contributions are welcome there too.
