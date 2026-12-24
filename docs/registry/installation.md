If your store came with Commerce and Payments built in, **Store > Payment settings**
is already in your EmDash admin. Don't install them again: start at step 3.

1. Install and set up
   [DinkusKit Commerce](https://plugins.emdashcms.com/plugins/@dinkuskit.com/dinkus-commerce)
   first, in a version newer than 0.9.0, on a store whose own code supports direct
   payments.
2. Install DinkusKit Payments from the Registry in your EmDash admin. It asks to
   contact three hosts: `api.stripe.com`, `api.authorize.net` and
   `apitest.authorize.net`.
3. Open **Store > Payment settings** and save a Stripe test key, or the three keys of
   an Authorize.net sandbox account.
4. Place a test order with one of the provider's test cards and confirm it in
   Commerce before considering live payments. The
   [Payments guide](https://dinkuskit.com/docs/reference/payments) has the details.

Used Connect with version 0.6.1 or older? Let open checkouts finish, then update and
save your own keys.

Your EmDash site needs Registry sandbox support. Installing a plugin does not
complete the merchant account's setup or enable live payments by itself.

[Start a DinkusKit store](https://dinkuskit.com/start) ·
[Browse the source and release notes](https://github.com/dinkuskit/payments)
