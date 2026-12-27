## Can I use Payments without Commerce?

The current released setup uses DinkusKit Commerce. Standalone Payments is
planned work, not a feature of this listing.

## Does a successful test mean I can take live payments?

No. **Stripe connected: test mode** and **Authorize.net connected: test mode** mean
that only test cards work. To sell, disconnect and save a live key of an account the
provider has fully approved.

## Can I connect Authorize.net here?

Yes. Start with an Authorize.net sandbox account. On **Store > Payment settings**,
choose **Test** and paste the sandbox API Login ID, Transaction Key and Signature
Key. Use a test card and check the paid order in Commerce.

## What happened to Connect with DinkusKit?

Versions up to 0.6.1 connected Stripe through your DinkusKit account. The plugin now
takes your own keys instead and contacts no DinkusKit server. If you used Connect,
read
[what to do before you update](https://dinkuskit.com/docs/reference/payments#if-you-used-dinkuskit-connect-before).

## Do I need a DinkusKit server, or a self-hosted version?

No. Payments does its work inside your own store and talks straight to Stripe or
Authorize.net. There is no Payments server to deploy, and this one listing is for
every store.

## Does Payments create my storefront or manage shipping?

No. Your site provides the storefront, Commerce owns products and orders, and
[DinkusKit Ship](https://plugins.emdashcms.com/plugins/@dinkuskit.com/dinkus-ship)
provides the separate shipping-label workflow. Ship is not required to test a
payment.

## Where can I get help or contribute?

Start with the [Payments guide](https://dinkuskit.com/docs/reference/payments).
For bugs, source code and contributions, visit
[DinkusKit Payments on GitHub](https://github.com/dinkuskit/payments).
If the plugin is useful, a star helps other EmDash developers find it.
