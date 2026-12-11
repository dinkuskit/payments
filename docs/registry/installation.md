1. Install and connect
   [DinkusKit Commerce](https://plugins.emdashcms.com/plugins/@dinkuskit.com/dinkus-commerce)
   first. Its connection creates the store that Payments joins.
2. Install DinkusKit Payments from the Registry in your EmDash admin.
3. Open **Store > Payment settings**. If Commerce is already connected,
   press **Finish setup**: no second approval is needed. Otherwise press
   **Connect** and follow the link to approve at DinkusKit.com.
4. Follow the
   [Payments guide](https://dinkuskit.com/docs/reference/payments)
   through Stripe test setup and checking the connection.
5. Complete the documented test-order workflow and confirm the order in
   Commerce before considering live payments.

Your EmDash site needs Registry sandbox support. Configure EmDash with your
store's public HTTPS address before connecting Payments. You can install the
plugin on local HTTP, but Connect and Finish setup need that public address.
Installing a plugin does not complete the merchant account's setup or enable
live payments by itself.

[Start a DinkusKit store](https://dinkuskit.com/start) ·
[Browse the source and release notes](https://github.com/dinkuskit/payments)
