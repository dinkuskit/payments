---
article: reference/payments
title: "Payments"
summary: "Understand the payment connection, test-order evidence, and Commerce handoff."
audience: "Store owners and developers"
product: "DinkusKit Payments"
version_scope: "Payments {{version}}"
---

## What Payments owns

Payments connects a store to its server-selected processor, through DinkusKit Connect or with the store's own Stripe or Authorize.net keys. It owns provider transport, verified webhooks, connection status, and normalized payment results. [Commerce](/docs/reference/commerce) owns prices, carts, checkout attempts, receipts, and orders. Payment status and a saved Commerce order are distinct pieces of evidence.

One provider is active per store. A shopper cannot select a processor in checkout input, and an unknown provider does not trigger fallback to another one. The inspected code includes Stripe and Authorize.net adapters, with USD integer minor units and no currency conversion. An adapter's presence does not qualify its owner setup or release.

On Stripe's payment page each item shows its name, with the quantity when there is more than one ("Wrong Turn Tee × 2"), and the shopper's choices in grey beneath it, such as "Size: M". Items without options have no grey line. Items discounted to $0.00 on a paid order still appear as $0.00 lines so Stripe's page and receipt match the order. When the store collects sales tax with the Tax plugin, Commerce works out the tax and Stripe's page shows it as one **Sales tax** line after shipping. Authorize.net's hosted page shows only the order total; the tax inside it is sent as the transaction's tax, so it appears on the Authorize.net receipt and in its reports. A checkout with no tax shows no tax line.

## Release scope

This reference describes Payments `{{version}}`, released on the EmDash Registry as `dinkus-payments` on {{release_date}} (tag `v{{version}}`). It is built and tested on EmDash `1.7.1` and also runs on `1.5.0` and `1.6.0`. Changes merged after that release are not described here until they ship in a stable release.

The Registry plugin, hosted Payments service and DinkusKit account service have separate versions. A connected account does not prove that a particular plugin version is installed or that live payments are enabled.

## Connect and payment setup

Connect [Commerce](/docs/reference/commerce) first: Commerce's Connect makes the store at DinkusKit.com. Until it does, Payments says "Connect the Commerce plugin first."

Then open **Store > Payment settings** in the store admin to reach **Payment setup**, and press **Connect**. Select the **Authorize Payments at DinkusKit** link that appears and press **Approve** there. DinkusKit.com brings you back, the page checks your approval on its own, and it hands Payments its own store key. Nothing is pasted: the plugin keeps the key in its encrypted Connect setting and uses it to read payment status. Stores that pasted a key into the old Store key setting press Connect again once; that setting is gone.

The plugin's settings also list an encrypted **Store proof key** and **Payment provider keys**. Your store and the Payment settings page fill them in, so don't edit them there.

If the store is already connected to DinkusKit, for example through Commerce, the page says "Almost ready: this store is already connected to DinkusKit" and shows one **Finish setup** button instead. Press it: there is no second approval at DinkusKit.com, Payments gets its own store key, and the page goes straight on to the business country and Stripe. DinkusKit.com emails the business owner that Dinkus Payments joined the store. If the owner pressed Disconnect or Revoke for Payments under Your stores, the page asks for the owner's Approve again instead. Once connected, the page says which business the store is connected to and which DinkusKit plugins share it. Uninstalling Payments cancels only Payments' own key at DinkusKit.com; to disconnect a plugin, use Your stores at DinkusKit.com.

If no processor is connected yet, the **Connect payments** step asks you to set up Stripe. First choose your **Business country**, the country where your business is registered, then press **Set up Stripe**. If you press **Set up Stripe** without choosing a country, the form stays open and asks you to choose one; nothing is sent to Stripe. The list holds the countries where Stripe opens accounts. Stripe can't change an account's country, so the choice is fixed once setup starts: the page then shows your business country without a way to change it, and the button reads **Set up or resume Stripe**. Authorize.net stores are never asked, because their merchant account already has its country. If you already have a Stripe account, sign in to it during Stripe's setup and choose to reuse its details; Stripe copies your verified business details and bank, and the store gets its own Stripe account under the same login. Use the same button when Stripe needs more information; Stripe's setup lists what is missing. Press **Check connection** to read the current status. Stripe's setup is meant for a person, and it may show a check such as a CAPTCHA, so an agent setting up the store may need you to finish that step yourself.

When **Continue setup at Stripe** is shown, use that link to open Stripe. It works once and the page shows its expiry time. If the link no longer works, select **Get a new Stripe link**. After finishing at Stripe, select **Check connection**.

A verified Stripe test connection shows **Connected: Stripe test mode**. Shoppers can then pay with Stripe test cards; real customer payments need a live Stripe connection. Until a check has run, the page shows "Payment status not checked", and "Not ready to sell" means a step is still incomplete.

If a DinkusKit connection attempt fails or cannot reach the connection service, the page says so and offers **Connect again** to start a fresh connection. If a pending first connection expires before approval, the page asks for a fresh sign-in through **Sign in again**. If DinkusKit.com no longer knows the plugin's key, for example after Disconnect on DinkusKit.com, or the key belongs to another store, the page asks you to Connect again. Changing your Stripe setup needs a fresh DinkusKit sign-in on the page, through **Sign in again**; checkout does not use that sign-in.

One provider is active per store. Connect can't check an Authorize.net connection on this page; with your own Authorize.net keys, Payments checks them itself.

## Use your own Stripe key

Instead of Connect, you can paste your own Stripe key on **Store > Payment settings**. Your store then talks to Stripe directly, and this page stops asking DinkusKit.com anything. This needs a store whose own code supports direct payments; on other stores, keep using Connect, because a saved key does nothing at checkout there.

1. In your Stripe Dashboard, open **Developers > API keys** and copy the secret key. A restricted key works too if it can read its own account and write Checkout Sessions, Refunds and Webhook Endpoints, and read PaymentIntents, Charges and Disputes.
2. Paste it on **Payment settings** and press **Save Stripe key**. The key also says whether it is for test or live.
3. Read the result. **Stripe connected: test mode** means only Stripe's test cards work. **Stripe connected: live mode** means shoppers pay with real cards.

Payments sets up Stripe's webhook for you. Stripe can only send updates to a public HTTPS address, so on your own computer, or if the key can't make webhooks, the page says payments are **checked every minute** instead, which a store built for direct payments does by itself. You can paste a webhook signing secret yourself, for example from `stripe listen`.

The key and signing secret are encrypted, and the page never shows them again. Paste a new key for the same Stripe account at any time. To change accounts, or to go from test to live, let open checkouts finish, press **Disconnect Stripe**, then save the new key.

| The page says | What to do |
| --- | --- |
| **Finish your Stripe account** | Open your Stripe Dashboard, finish what it lists, then press **Check Stripe**. Live checkout stays closed until then |
| **Stripe is connected, but checkout is closed** | Your store hasn't set its proof key yet. It does that by itself |
| **This key can't read its own Stripe account** | Use your secret key, or give the restricted key that permission. Nothing was saved |
| **Stripe stopped sending payment updates** | The webhook was turned off, changed or deleted in Stripe, and Payments couldn't make a new one. Press **Check Stripe** to try again. If that doesn't help, give the key write access to Webhook Endpoints |
| **Some payments aren't finished** | Wait, or press **Disconnect anyway**. Saving the same account's key later picks them up again |

Developers: the [Direct Stripe contract](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/direct-stripe.md) describes the private routes a store calls.

## Use your own Authorize.net keys

This works like your own Stripe key, on a store whose own code supports direct payments.

1. In the Authorize.net Merchant Interface, open **Account > Transaction Details API** and enable it. Payments needs it to see whether a shopper paid.
2. Under **Account > API Credentials & Keys**, make an **API Login ID**, **Transaction Key** and **Signature Key**.
3. On **Store > Payment settings**, choose **Test** for a sandbox account or **Live** for a real one, paste all three and press **Save Authorize.net keys**. You can leave **Merchant ID** empty; Payments reads it.

Payments sets up the webhook for you on a public HTTPS store. Authorize.net turns a webhook off by itself after 10 failed deliveries, so press **Check Authorize.net** if updates stop. Shoppers pay on Authorize.net's own page. It shows its own receipt, then a link back to your store.

A payment Authorize.net holds for review isn't paid until you approve it there. When an order is refunded in full before the payment settles, usually within a day, Payments cancels the payment instead. A partial refund waits until it settles. Payments never repeats a refund it isn't sure about: it marks it for review, and you check the Merchant Interface.

| The page says | What to do |
| --- | --- |
| **Turn on the Transaction Details API** (E00011) | Enable it as in step 1, then save again. Nothing was saved |
| **Authorize.net didn't accept these keys** | Copy them again. A sandbox account's keys work only in test mode |
| **Your Authorize.net account is in Test Mode** | Turn it off under **Account > Test Mode**, then press **Check Authorize.net**. Checkout stays closed until then |
| **Authorize.net stopped sending payment updates** | Press **Check Authorize.net** to try again |

To change accounts, go from test to live, or switch to Stripe, let open checkouts finish and press **Disconnect Authorize.net** first.

Developers: the [Direct Authorize.net contract](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/direct-authorize-net.md) covers the pay page your store renders.

## When an Authorize.net checkout is paid twice

With your own keys, Payments records both payments for Commerce but shows no notice on this page yet. The rest of this section is about Connect.

If Authorize.net takes payment more than once for one checkout, for example from two browser tabs, Payments keeps every payment on record and counts the first as the checkout's payment, so Commerce makes one order. The Payments page then shows **This checkout was paid twice** with the amount, every transaction number and which one Payments counts. If Authorize.net is briefly unavailable, Payments checks again over the next few days, so a second payment still shows up. Refund the extra payment yourself in the Authorize.net merchant interface; Payments never refunds on its own. The notice stays on the page for 90 days, inside Authorize.net's 180-day refund limit. A refund, a void, or a capture for less than the checkout is not another payment, and repeating that notice does not add it again. Stripe checkouts can't be paid twice.

## When a test order counts

The Payments setup step uses both conditions for the current payment connection:

1. Payments' own provider lookup confirms a TEST checkout is paid.
2. Commerce persists the paid checkout order and acknowledges that checkout's payment notice.

The owner journey also requires the matching #N (TEST) entry in Commerce Orders. Press Inspect #N and verify Status: Processing and Payment: Provider-paid. Acknowledgement from the checkout does not independently verify that the Orders screen displays the order.

A webhook wakes reconciliation; it is not a substitute for provider lookup. A shopper returning to the site is not payment confirmation. The evidence is tied to the provider, receiving account, and binding. Reconnecting to another receiving account requires fresh proof.

| `testOrder.state` | Meaning |
| --- | --- |
| `awaiting_notice` | Provider payment is confirmed; the corresponding notice has not arrived. |
| `awaiting_commerce` | Payment is confirmed; Commerce has not yet confirmed its saved order. |
| `recorded` | Commerce acknowledged the notice after persisting the paid checkout order; verify the separate Orders view. |

The amount includes `currency: "USD"` and integer `minor` text. `paidAt` is milliseconds since the epoch. The setup page accepts this evidence only for a TEST connection with a binding and the matching provider.

## Troubleshooting the handoff

If the page is waiting for Commerce, check that the site's scheduler is actually invoking Commerce's five-minute reconciliation hook. An activation hook in source is not proof that a deployed host has its Cron Trigger configured. Inspect the existing order before placing a replacement order.

When more payment notices are waiting than fit on one page, Payments can hand them over page by page without acknowledging or dropping the earlier ones. A caller that sends `X-Dinkus-Payments-Include: wake-page`, or passes `cursor` from the previous page, receives `{ wakes, hasMore, nextCursor }` in `(received_at, event_id)` order and can follow `nextCursor` until `hasMore` is false; a malformed cursor returns `400` and leaves every notice in place. Payments supports the continuation, but only a Commerce caller that opts into pagination sees past the first page — a caller that sends neither the header nor a cursor keeps receiving the same JSON array as before.

If an Authorize.net checkout stays on the **Secure payment** page, select **Continue to payment**. This opens Authorize.net’s payment form even if JavaScript is disabled.

A shopper who opens Stripe's payment page and leaves without submitting a card can check out again once that page expires, about half an hour after it opened: no card was tried, so nothing can be charged. If a card was tried, Payments waits until Stripe shows the payment as cancelled or failed before the cart lets the shopper check out again.

If the order total is below the smallest amount Stripe will charge, Stripe refuses before it opens a payment page. Payments records that refusal and reports that no payment was created, so the cart is released. The shopper can change the cart, for example raise the quantity, and check out again. The corrected checkout is a new attempt. Payments does not set that minimum; Stripe's refusal does. A checkout Stripe already refused this way, including one saved before this release, releases the cart when the shopper tries to pay again only while that attempt remains within its retry window and Stripe again conclusively refuses it; attempts past that window stay unknown and do not release the cart. Once the cart is released, the corrected total can then be checked out as a new attempt. If Stripe's reply is lost, or Stripe returns a different error, that checkout stays in place so the same attempt can still recover its payment page.

If the page asks for Sign in again or Connect again, follow it, then press Check connection. The page's sign-in is separate from checkout's own store key. If the payment service cannot authenticate with Stripe, reconnecting the page does not repair the service-side problem; contact the operator.

Keep the setup page and hosted service contract compatible. The test-order contract notes that an older setup reader can reject the added field and remain in a checking state.

## Next steps

Follow [Complete and verify a test order](/docs/store-owners/test-order) after the selected installed release and test environment have been qualified. Developers should read the [Commerce reference](/docs/reference/commerce) for checkout authority.

## Sources

This article lives in the Payments repository, is reviewed with the code it describes, and was published from the `v{{version}}` tag. No provider transaction is run for this article; source links do not establish live-payment availability.

- [Release notes](https://github.com/dinkuskit/payments/releases/tag/v{{version}}) and [changelog](https://github.com/dinkuskit/payments/blob/v{{version}}/CHANGELOG.md)
- [Package identity](https://github.com/dinkuskit/payments/blob/v{{version}}/package.json) and [plugin manifest](https://github.com/dinkuskit/payments/blob/v{{version}}/emdash-plugin.jsonc)
- [Test-order contract](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/test-order-check.md)
- [Registry status decoder](https://github.com/dinkuskit/payments/blob/v{{version}}/src/registry/status.ts)
- [Setup screen and recovery wording](https://github.com/dinkuskit/payments/blob/v{{version}}/src/registry/setup.ts)
- [Store TEST readiness agreement](https://github.com/dinkuskit/payments/blob/v{{version}}/docs/store-test-readiness.md)
- [Commerce acknowledgement conditions](https://github.com/dinkuskit/commerce/blob/7b9923d8dfd3bc83513efe5ac80cff0bd6656e12/src/features/checkout/wake.ts)
- [Commerce retryable Orders handoff](https://github.com/dinkuskit/commerce/blob/7b9923d8dfd3bc83513efe5ac80cff0bd6656e12/src/features/checkout/paid-orders.ts)
- [Current stable Payments Registry release](https://registry.emdashcms.com/xrpc/com.emdashcms.experimental.aggregator.getLatestRelease?did=did:plc:ekk4pjmkh3k3ql2kfoex3qt4&package=dinkus-payments)
