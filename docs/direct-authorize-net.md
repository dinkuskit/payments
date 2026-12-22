# Direct Authorize.net (the store's own keys)

A store can pay through its own Authorize.net account instead of the hosted
Payments service. The plugin then calls Authorize.net itself, and neither the
settings page nor checkout needs DinkusKit.com. The routes and answers are the
ones in [Direct Stripe](direct-stripe.md); this page says what differs.

**Status:** built and tested against a stand-in for Authorize.net. It has not
been run against a real sandbox or live account, on a deployed Worker, or on
production D1. Until a store's own server code calls the routes, saved keys do
nothing at checkout, and nothing here polls on a schedule.

## Saving the keys

On **Store > Payment settings** the owner chooses test or live and pastes the
**API Login ID**, **Transaction Key** and **Signature Key**, all made in the
Merchant Interface under Account > API Credentials & Keys. On **Save** or
**Check Authorize.net**, Payments:

1. Signs in with `getMerchantDetailsRequest` and reads the account's gateway ID.
   It is the Merchant ID, part of every payment record. The owner may leave that
   field empty; a different number is refused.
2. Lists one unsettled transaction, which proves the **Transaction Details API**
   is on.
3. On a public HTTPS store, sets up the webhook for
   `<store address>/webhooks/payments/authorize-net`.
4. Saves everything together in the encrypted `provider_keys` setting. No page
   shows a key again.

Only the exact word `live` means live. It selects `api.authorize.net` and
`accept.authorize.net`; everything else is `apitest.authorize.net` and
`test.authorize.net`.

| Situation | Result |
| --- | --- |
| `E00011`: the Transaction Details API is off | Nothing is saved. The page says to turn it on under Account > Transaction Details API. Without it nobody could tell whether a shopper paid |
| `E00007`: wrong keys, or a sandbox account's keys in live mode | Nothing is saved |
| The account doesn't take US dollars | Nothing is saved |
| The account is in Authorize.net's own Test Mode | Saved, but checkout stays closed: those payments get no transaction number and can't be found |
| Localhost, or no public HTTPS address | Saved without a webhook. Payments are checked when the store's schedule calls `settlement/verify` |
| The webhook was turned off or deleted | **Check Authorize.net** turns it back on or makes a new one. If that fails, the page stops saying that updates arrive. If the list of webhooks can't be read, the saved one is kept |
| The keys are for another account or mode, or a Stripe key is saved | Refused. Disconnect first |

**Authorize.net turns a webhook off by itself** once a notice failed all its
deliveries. Nothing checks for that on a schedule yet, so select **Check
Authorize.net** if updates stop.

## The pay page

A plugin can't serve HTML, so the store renders the page that opens the card
form. `settlement/start` answers the usual fields and:

```ts
{ provider: "authorize_net", mode, formToken: string | null, hostedUrl: string | null }
```

Post `formToken` as the form field `token` to `hostedUrl` from a full page, never
a frame. Call `start` again on every visit to that page:

- One checkout has one form at a time. Every visit gets the same token for its 15
  minutes.
- After that a new one is made only if every list shows **no** transaction for
  this checkout, not even a declined one. The shopper can correct a card in the
  form that is open.
- `formToken: null` means there is nothing to pay now. Go by `outcome`.

`session.sessionId` is the checkout's own reference and never changes.
`session.redirectUrl` is null: give Commerce your pay page's address. Both return
addresses must be HTTPS and have no `#` part.

Authorize.net shows its own receipt and sends the shopper back **without** a
transaction number. Call `settlement/verify` then.

## Finding and proving a payment

Each checkout has its own 20-character `invoiceRef`, sent as `invoiceNumber` and
`refId`. Authorize.net has no search by either, so Payments reads the held
list, the unsettled list, and the batches settled since the checkout started, then
reads the transaction itself. A list too long to finish is never "nobody paid":
the attempt stays `unknown`, and goes to `review` once the checkout is over. One
that shrinks while it is read, with nothing found but declined tries, is read
again.

- **Held payments** (response code 4, `FDSPendingReview`,
  `FDSAuthorizedPendingReview`) are never paid. `outcome` is `unknown` with the
  reason `held_for_review`, and the attempt is due again in 15 minutes.
- **Paid twice.** Every further payment gets its own `capture` event, and the
  reason is `paid_twice`. Refund the extra one in the Merchant Interface.
- **Too much to read in one call.** One call reads up to five pages of settled
  batches. For a paid checkout, `settlement/verify` then answers `paid` with
  `more: true`, and the next call goes on from the batch where this one stopped.
  If asking again at once can't get further, such as with more than 2,000
  unsettled payments, it answers `review` with the reason `lookup_incomplete`,
  still with every `capture` event, and is due again a day later. So is a paid
  checkout with another payment that is still held or settling.
- **Expired** is said only 5 minutes after the last form stopped working, with
  every list read to its end. Money that turns up later is still recorded.

## Void or refund

`settlement/reverse` reads the payment's status first.

| Status now | Whole amount | Part of it |
| --- | --- | --- |
| Captured, authorized or held, not settled | Void | Wait an hour, look again, refund once settled |
| `settledSuccessfully` | Refund, with the last four digits | The same |
| Refund answered 54 | Nothing was refunded: wait an hour, read the status again | The same |
| Settling right now | Wait an hour | The same |
| Anything else, or settled more than 180 days ago | `review` | `review` |

Whatever still waits after 7 days goes to `review`. Voiding a payment that was only
ever held answers `done` without events: nothing was taken, so nothing was given
back.

| Answer lost | What happens |
| --- | --- |
| Form token | Asked for again. Nobody was given the lost one, and a token charges nothing |
| Void | The status is read first, then it is asked for again. It can happen only once |
| Refund | **Never sent again.** It is looked for by its own reference. Not found after 15 minutes, it goes to `review`: check the Merchant Interface before refunding by hand |

## Webhooks

Pass the raw bytes with `x-anet-signature`, and `x-anet-notification-id` if there
is one. Authorize.net documents only the first, so a missing ID is taken from the
signed body; one that differs is refused. A bad signature is refused before
anything else is read, asked or written.

`handled: false` is another program's payment on the same account, or
Authorize.net's test notice: answer 200. A notice about this store's own payment
that Authorize.net can't show yet is an error, so that it comes again. Answer 5xx only when the route fails or
`result.more` is true. A held payment has `more: false`, because repeating the
notice would not help and failed deliveries turn the webhook off.

Codes that differ from Stripe's: `AUTHORIZE_NET_UNAVAILABLE`,
`BAD_RETURN_URL`, and `ACCOUNT_NOT_READY` for an account in Test Mode.

## Known gaps

- A refund made in the Merchant Interface is learned from its notice, or from the
  lists if it carries the checkout's reference. Otherwise a lost notice loses it
  until the reconciler.
- A refund counts as done when Authorize.net approves it. One voided there before
  it settles is not taken back.
- Authorize.net has no dispute notice. A `chargeback` status puts the payment in
  `review` when it is next read.

## Check in a sandbox before going live

1. Pay, get declined, get held, approve, decline, void, refund in part and whole.
2. Receive one real signed notice. Payments uses the Signature Key as text.
3. How soon a new payment is in the unsettled list.
4. That an approved hold reports response code 1. Until it does, it stays held.
5. That the held list and `getMerchantDetailsRequest` answer as documented, and
   that `totalNumInResultSet` counts what the list shows. If it counts more, a
   checkout nobody paid stays `unknown` instead of ending, and a paid one that is
   looked up keeps answering `more: true`.
