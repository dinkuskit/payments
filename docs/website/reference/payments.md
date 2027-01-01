---
article: reference/payments
title: "Payments"
summary: "Connect your own Stripe or Authorize.net account, and see how payments reach Commerce."
audience: "Store owners and developers"
product: "DinkusKit Payments"
version_scope: "Payments {{version}}"
---

## What Payments owns

Payments connects a store to its processor with the store's own Stripe or Authorize.net keys. Your store talks to that provider directly, the money goes straight to you, and Payments never contacts DinkusKit.com. It does its work inside your own store, so there is no Payments server to deploy and no separate self-hosted version to install. It owns provider transport, verified webhooks, refunds, and a signed record of every payment. [Commerce](/docs/reference/commerce) owns prices, carts, checkout attempts, receipts, and orders. A payment at the provider and a saved Commerce order are distinct pieces of evidence.

One provider is active per store. A shopper cannot select a processor in checkout input, and an unknown provider does not trigger fallback to another one. The inspected code includes Stripe and Authorize.net adapters, with USD integer minor units and no currency conversion. An adapter's presence does not qualify its owner setup or release.

On Stripe's payment page each item shows its name, with the quantity when there is more than one ("Wrong Turn Tee × 2"), and the shopper's choices in grey beneath it, such as "Size: M". Items without options have no grey line. Items discounted to $0.00 on a paid order still appear as $0.00 lines so Stripe's page and receipt match the order. When the store collects sales tax with the Tax plugin, Commerce works out the tax and Stripe's page shows it as one **Sales tax** line after shipping. Authorize.net's hosted page shows only the order total; the tax inside it is sent as the transaction's tax, so it appears on the Authorize.net receipt and in its reports. A checkout with no tax shows no tax line.

## Release scope

This reference describes Payments `{{version}}`, released on the EmDash Registry as `dinkus-payments` on {{release_date}} (tag `v{{version}}`). It is built and tested on EmDash `1.8.0` and also runs on `1.5.0` and `1.6.0`. Changes merged after that release are not described here until they ship in a stable release.

The Registry plugin and the hosted Payments service have separate versions. Only plugins up to `0.6.1` use the hosted service.

## Payment setup

Open **Store > Payment settings** in the store admin. Paste either one Stripe key or your three Authorize.net keys; each is described below. This needs DinkusKit Commerce newer than `0.9.0` and a store whose own code supports direct payments, because a saved key does nothing at checkout without them. The current [DinkusKit store template](https://github.com/dinkuskit/template-store/blob/main/starter/docs/self-hosting.md) has both.

The plugin's settings also list an encrypted **Store proof key** and **Payment provider keys**. Your store and the Payment settings page fill them in, so don't edit them there.

## If you used DinkusKit Connect before

Versions up to `0.6.1` connected Stripe through your DinkusKit account. That is gone from the plugin: after updating, **Payment settings** asks for your own keys instead.

1. Before you update, let open checkouts finish and check that Commerce is newer than `0.9.0` and your store's own code supports direct payments. If not, stay on `0.6.1`.
2. After the update, save your own Stripe or Authorize.net keys as described below. For Stripe, use a key of the account your customers have been paying.
3. Refund earlier payments in that Stripe account's Dashboard: Payments knows only the payments made with your own keys.
4. To cancel the old connection, open **Your stores** at DinkusKit.com and press **Disconnect** for Payments. Uninstalling the plugin no longer does that.

Nothing has to be cleaned up in EmDash. The old encrypted session stays in the database, and Payments neither reads nor changes it.

## Use your own Stripe key

1. In your Stripe Dashboard, open **Developers > API keys** and copy the secret key. A restricted key works too if it can read its own account and write Checkout Sessions, Refunds and Webhook Endpoints, and read PaymentIntents, Charges, Disputes and Events.
2. Paste it on **Payment settings** and press **Save Stripe key**. The key also says whether it is for test or live.
3. Read the result. **Stripe connected: test mode** means only Stripe's test cards work. **Stripe connected: live mode** means shoppers pay with real cards.

Payments sets up Stripe's webhook for you. Stripe can only send updates to a public HTTPS address, so on your own computer, or if the key can't make webhooks, the page says payments are **checked every minute** instead, which a store built for direct payments does by itself. That check also runs next to the webhook, so a payment, refund or dispute whose update got lost is still found, including refunds you make in the Stripe Dashboard. You can paste a webhook signing secret yourself, for example from `stripe listen`.

The key and signing secret are encrypted, and the page never shows them again. Paste a new key for the same Stripe account at any time. To change accounts, or to go from test to live, let open checkouts finish, press **Disconnect Stripe**, then save the new key.

| The page says | What to do |
| --- | --- |
| **Finish your Stripe account** | Open your Stripe Dashboard, finish what it lists, then press **Check Stripe**. Live checkout stays closed until then |
| **Stripe is connected, but checkout is closed** | Your store hasn't set its proof key yet. It does that by itself |
| **This key can't read its own Stripe account** | Use your secret key, or give the restricted key that permission. Nothing was saved |
| **This key can't read your payments** | In your Stripe Dashboard, give the restricted key the read permissions the page names, then try again, or use your secret key. Nothing was saved |
| **Stripe stopped sending payment updates** | The webhook was turned off, changed or deleted in Stripe, and Payments couldn't make a new one. Press **Check Stripe** to try again. If that doesn't help, give the key write access to Webhook Endpoints |
| **Some payments aren't finished** | Wait, or press **Disconnect anyway**. Payments retains the outgoing account key and webhook in draining state until open payments, refunds, and records finish |

When switching accounts, changing test/live mode, or switching between Stripe and Authorize.net while payments, refunds, or records are still open, Payments retains up to four outgoing keys in a draining list so webhooks, cancels, refunds, voids, and reconciliation finish safely while new checkouts use only the active account. Draining keys are removed automatically once open work reaches zero, or immediately with the **Remove draining key** button (danger confirmation).

Developers: the [Direct Stripe contract](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/direct-stripe.md) describes the private routes a store calls, including `settlement/capabilities` and `settlement/cancel` (with pre-creation `not-created` cancellation tombstones).

## Use your own Authorize.net keys

1. In the Authorize.net Merchant Interface, open **Account > Transaction Details API** and enable it. Payments needs it to see whether a shopper paid.
2. Under **Account > API Credentials & Keys**, make an **API Login ID**, **Transaction Key** and **Signature Key**.
3. On **Store > Payment settings**, choose **Test** for a sandbox account or **Live** for a real one, paste all three and press **Save Authorize.net keys**. You can leave **Merchant ID** empty; Payments reads it.

Payments sets up the webhook for you on a public HTTPS store. Authorize.net turns a webhook off by itself after 10 failed deliveries. Payments looks once a day and turns it back on; **Check Authorize.net** does it right away. Shoppers pay on Authorize.net's own page. It shows its own receipt, then a link back to your store.

A payment Authorize.net holds for review isn't paid until you approve it there. When an order is refunded in full before the payment settles, usually within a day, Payments cancels the payment instead. A partial refund waits until it settles. Payments never repeats a refund it isn't sure about: it marks it for review, and you check the Merchant Interface. If you refund an order there yourself while Payments waits for settlement or retries a payment lookup, Payments stops its own refund for review when it finds yours.

| The page says | What to do |
| --- | --- |
| **Turn on the Transaction Details API** (E00011) | Enable it as in step 1, then save again. Nothing was saved |
| **Authorize.net didn't accept these keys** | Copy them again. A sandbox account's keys work only in test mode |
| **Your Authorize.net account is in Test Mode** | Turn it off under **Account > Test Mode**, then press **Check Authorize.net**. Checkout stays closed until then |
| **Authorize.net stopped sending payment updates** | Press **Check Authorize.net** to try again |

To change accounts, go from test to live, or switch to Stripe, save the new keys (or press **Disconnect Authorize.net** first); any outgoing account with open work stays retained in draining state until it finishes.

Authorize.net checkouts use `AcceptUI.js` (SAQ-A lightbox) with an auto-discovered public Client Key (`getMerchantDetailsRequest`), enabling immediate `0s` cancellation whenever no transaction submission is in flight, held for review, or captured. Pre-upgrade legacy Accept Hosted attempts continue to drain safely under their original expiry window without issuing replacement form tokens.

Developers: the [Direct Authorize.net contract](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/direct-authorize-net.md) covers `settlement/start`, `settlement/submit`, `settlement/cancel`, and legacy drain handling.

## Read payment status and sales with MCP

On EmDash 1.8, once the site enables the plugin’s MCP tools, Editors and Administrators can use two reads. EmDash prefixes each name with the installed plugin ID and `__`.

- **`payments_status_show`** takes exactly one `paymentId` (provider payment ID) or `orderId` (store order ID). It returns the recorded status, provider, mode and USD amount in cents for each matching attempt. Cancellations before payment creation are excluded. An empty list means no matching payment. If an order has more than 20 records (including those cancellations), the tool asks you to look up a specific `paymentId`. This is not a live provider check or proof that Commerce marked an order paid.
- **`payments_sales_summary`** takes `{}` for the store or `orderIds` for up to 50 orders. It reports `count` and `grossMinor` (USD cents) separately for live and test captures, including standalone sales. Each recorded capture counts once, even if two payments belong to one order. Refunds, voids and disputes do not reduce gross sales. If a read cannot finish within 30 pages of 100 captures, it asks you to retry with fewer `orderIds` instead of returning partial totals.

Use IDs of 1–500 letters (A–Z, a–z), digits, dots, colons, underscores or hyphens. Neither tool returns IDs, customer details, tokens or keys. Neither contacts the provider, changes records or moves money.

## Alerts on Payment settings

Check the mode on the notice, even if you've switched accounts or disconnected. Payments lists live orders first and shows test orders separately. No real money moved on a test order. Don't send money to a shopper for a failed test refund.

For live orders:

| The page says | What to do |
| --- | --- |
| **A checkout was paid twice** | A shopper paid one Authorize.net checkout more than once, for example in two browser tabs. Payments records every payment and counts the first, so Commerce makes one order. Refund or void the extra one in the Merchant Interface; Payments never does that by itself. The alert goes away once Payments sees it. Stripe checkouts can't be paid twice |
| **A payment never reached you** | Authorize.net approved a card, then the payment failed to settle or was returned, so you don't have the money, while Commerce shows the order as paid. Don't ship before the shopper has paid another way. The alert goes away if the payment settles after all, or after 90 days |
| **A refund didn't reach the shopper** | A refund was made, then failed at Stripe, or was voided or failed to settle at Authorize.net. The money is still yours, while Commerce shows it as refunded. Pay the shopper back another way. The alert stays for 90 days |

Each alert names the orders it is about.

## How a payment reaches Commerce

A shopper returning to the site is not payment confirmation, and neither is a webhook. Both only tell Payments to look. It reads the payment from Stripe or Authorize.net, records it, and signs what it found. Your store hands that signed record to Commerce, which checks it and marks the order paid. A record Commerce hasn't confirmed is handed over again until it does.

For a test order, first check that **Payment settings** says **test mode**. Use the provider's test card, then match the paid order in Commerce to the amount at the provider. To check that later updates reach the store, refund the test payment at Stripe or void it at Authorize.net before it settles. Before disconnecting, open the same order in Commerce and check its payment status, not its fulfillment status.

For legacy stores still using the retained hosted Payments Worker (plugin versions through `0.6.1`, separate from direct EmDash plugin routes), both public hosted webhook routes (`POST /v1/webhooks/stripe` and `POST /v1/webhooks/authorize-net/{siteId}`) cap request bodies at 256 KiB (`262,144` bytes) before signature verification and reject larger payloads with HTTP `413` (`{ "error": "payload_too_large" }`).

## Troubleshooting

If an order stays unpaid although the shopper paid, check that your site's scheduler really runs every minute. A schedule in source is not proof that a deployed host has its Cron Trigger configured. Look at the existing order before placing another.

A shopper who leaves Stripe's payment page without trying a card can check out again once that page expires, about half an hour after it opened. If a card was tried, Payments waits until Stripe shows the payment as cancelled or failed. An abandoned Authorize.net checkout ends a few minutes after its form stops working, once Payments has seen that no transaction exists for it.

If the order total is below the smallest amount Stripe will charge, Stripe refuses before it opens a payment page, and the cart is released. The shopper can change the cart and check out again.

### Recovery review outcomes

When bounded background recovery cannot confirm a payment or reversal on its own, Payments stops retrying and marks the record for `review` instead of guessing:

| Review reason | When it happens | What to do |
| --- | --- | --- |
| `lookup_incomplete` | A Stripe verification or recovery continuation makes no progress across 10 consecutive attempts (for example, repeated Stripe list errors), or an Authorize.net sweep cannot confirm an open checkout went unpaid after an unreferenced missing transaction stays unresolved for 24 hours | Check the payment, refunds, and disputes in the Stripe Dashboard or Authorize.net Merchant Interface and compare them with the order in Commerce. Once the provider issue clears, retry verification or settle the order manually |
| `capture_missing` | An Authorize.net reversal settles as a void, but the original payment's capture record is still absent from the ledger after 5 attempts (uncaptured fraud-review holds void without a capture record and do not trigger this) | Check the original transaction in the Authorize.net Merchant Interface and the order's payment record in Commerce to confirm whether funds were captured and voided. Do not fulfill an order whose payment was voided, and reconcile the ledger state manually if needed |

## Next steps

Follow [Complete and verify a test order](/docs/store-owners/test-order). Developers should read the [Commerce reference](/docs/reference/commerce) for checkout authority.

## Sources

This article lives in the Payments repository, is reviewed with the code it describes, and was published from the `v{{version}}` tag. No provider transaction is run for this article; source links do not establish live-payment availability.

- [Release notes](https://github.com/dinkuskit/payments/releases/tag/v{{version}}) and [changelog](https://github.com/dinkuskit/payments/blob/v{{version}}/CHANGELOG.md)
- [Package identity](https://github.com/dinkuskit/payments/blob/v{{version}}/package.json) and [plugin manifest](https://github.com/dinkuskit/payments/blob/v{{version}}/emdash-plugin.jsonc)
- [Direct Stripe contract](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/direct-stripe.md) and [Direct Authorize.net contract](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/direct-authorize-net.md)
- [Settings page wording](https://github.com/dinkuskit/payments/blob/v{{version}}/src/direct/screen.ts)
- [Charter: merchant-owned keys](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/CHARTER.md)
- [Current stable Payments Registry release](https://registry.emdashcms.com/xrpc/com.emdashcms.experimental.aggregator.getLatestRelease?did=did:plc:ekk4pjmkh3k3ql2kfoex3qt4&package=dinkus-payments)
