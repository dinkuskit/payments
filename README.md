# DinkusKit Payments

Accept card payments with your own Stripe or Authorize.net account.
Payments runs inside your EmDash store, encrypts your keys and verifies
processor updates. [Commerce](https://github.com/dinkuskit/commerce) sets
the amount due and records the order.

## Set up a test store

Use an EmDash store on Cloudflare Workers Paid with the plugin sandbox.
Install **DinkusKit Payments** (`dinkus-payments`) from the EmDash Registry
alongside **Commerce newer than `0.9.0`**. Commerce `0.9.0` still uses
the old hosted checkout. The [test store](https://github.com/dinkuskit/payments/blob/main/docs/DEPLOY.md#check-a-test-order)
used Commerce `0.10.0` with Payments `0.7.0`.

Your store’s server must connect checkout to Payments, accept the provider’s
webhook over public HTTPS and run the schedule every minute. Back up the
Worker’s `EMDASH_ENCRYPTION_KEY` before saving any provider keys. The
[Template Store](https://github.com/dinkuskit/template-store) uses
[Host](https://github.com/dinkuskit/host#use-it) for checkout,
[webhooks and the schedule](https://github.com/dinkuskit/host#webhooks-and-the-schedule).

Start with the [store setup checklist](https://github.com/dinkuskit/payments/blob/main/docs/DEPLOY.md#a-store-no-payments-server-to-deploy). If your store used
DinkusKit Connect, [prepare for the upgrade](https://github.com/dinkuskit/payments/blob/main/docs/website/reference/payments.md#if-you-used-dinkuskit-connect-before)
before changing the plugin.

## Match a test payment to an order

1. Open **Store → Payment settings**. Save a Stripe test key or choose
   **Test** and enter your Authorize.net sandbox credentials.
2. Check the account and payment updates. Confirm **test mode** before
   checkout. If the page shows **live mode**, stop. Live charges move real money.
3. Pay once with the provider’s test card. Match the amount in the
   processor dashboard to the paid **TEST** order in Commerce.

If the processor shows a payment and the order is missing, **don’t pay
again**. Check webhook delivery and the one-minute schedule. The
[test order guide](https://github.com/dinkuskit/payments/blob/main/docs/DEPLOY.md#check-a-test-order) also covers test
refunds and voids.

## What’s supported

The plugin uses one provider per store and USD. It never switches providers
automatically. The standalone Buy button and Sales list are experiments.
The installed plugin still requires Commerce.

## For developers

To register the same plugin in code, run `npm install @dinkuskit/payments`
and pass the default export to EmDash. The descriptor points to
`@dinkuskit/payments/sandbox`. The release workflow publishes to the EmDash
Registry first, then mirrors the version tag to npm in a separate step.
Check which version you installed.

Repository guides follow `main`. For your installed version, select the
matching `vX.Y.Z` tag on GitHub.

[Payment settings](https://dinkuskit.com/docs/reference/payments) ·
[Stripe](https://github.com/dinkuskit/payments/blob/main/docs/direct-stripe.md) · [Authorize.net](https://github.com/dinkuskit/payments/blob/main/docs/direct-authorize-net.md) ·
[Versions and integration](https://github.com/dinkuskit/payments/blob/main/docs/guide.md) · [Local verification](https://github.com/dinkuskit/payments/blob/main/docs/guide.md#local-verification)
