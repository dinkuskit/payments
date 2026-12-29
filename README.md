# DinkusKit Payments

Accept card payments with your own Stripe or Authorize.net account.
Payments runs inside your EmDash store, encrypts your keys and verifies
processor updates. [Commerce](https://github.com/dinkuskit/commerce) sets
the amount due and records the order.

## Set up a test store

Install **DinkusKit Payments** (`dinkus-payments`) from the EmDash Registry.
Use Commerce newer than `0.9.0`. Your store’s server must route checkout and
webhooks to Payments and run its schedule every minute. The
[Store Template](https://github.com/dinkuskit/template-store) uses
[Host](https://github.com/dinkuskit/host) for that work.

Start with [the deployment checklist](https://github.com/dinkuskit/payments/blob/main/docs/DEPLOY.md). If your store used
DinkusKit Connect, [prepare for the upgrade](https://github.com/dinkuskit/payments/blob/main/docs/website/reference/payments.md#if-you-used-dinkuskit-connect-before)
before changing the plugin.

## Match a test payment to an order

1. Open **Store → Payment settings**. Save a Stripe test key or choose
   **Test** and enter your Authorize.net sandbox credentials.
2. Verify the account and **test mode** before checkout. Check how the
   store will receive payment updates.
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
`@dinkuskit/payments/sandbox`.

[Payment settings](https://dinkuskit.com/docs/reference/payments) ·
[Stripe](https://github.com/dinkuskit/payments/blob/main/docs/direct-stripe.md) · [Authorize.net](https://github.com/dinkuskit/payments/blob/main/docs/direct-authorize-net.md) ·
[Versions and integration](https://github.com/dinkuskit/payments/blob/main/docs/guide.md) · [Local verification](https://github.com/dinkuskit/payments/blob/main/docs/guide.md#development)
