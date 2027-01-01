# Direct Authorize.net (the store's own keys)

A store pays through its own Authorize.net account. The plugin calls
Authorize.net itself and never calls DinkusKit.com
([decision 042](CHARTER.md#product-boundary)). The routes and answers are the
ones in [Direct Stripe](direct-stripe.md); this page says what differs.

**Status:** automated tests use an Authorize.net stand-in. A
[deployed store](DEPLOY.md#check-a-test-order) also recorded a sandbox payment
before the shopper returned, then a void made at Authorize.net. This was not a
live charge.

Until a store's own server code calls the routes, saved keys do nothing at
checkout. That code also has to call
[`settlement/reconcile`](direct-stripe.md#the-schedule-settlementreconcile) every
minute. The [DinkusKit store template](https://github.com/dinkuskit/template-store/blob/main/docs/implementation/host-checkout.md)
has it, with the pay page.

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
| Localhost, or no public HTTPS address | Saved without a webhook. Payments are found when the store's schedule calls `settlement/reconcile` |
| The webhook was turned off or deleted | **Check Authorize.net** turns it back on or makes a new one. If that fails, the page stops saying that updates arrive. If the list of webhooks can't be read, the saved one is kept |
| The keys are for another account or mode, or a Stripe key is saved | Refused. Disconnect first |

**Authorize.net turns a webhook off by itself** once a notice failed all its
deliveries, and tells nobody. The schedule looks once a day and turns it back on
or makes a new one. `webhookHealth` says how that went:

| `status` | Meaning |
| --- | --- |
| `active` | It delivers |
| `repaired` | It had stopped or was missing, and works again |
| `broken` | It doesn't deliver and could not be repaired. The settings page stops saying that updates arrive |
| `none` | This store has no public HTTPS address |
| `unknown` | The list of webhooks could not be read. Looked at again in an hour |

## The pay page (`AcceptUI.js` SAQ-A lightbox & `v0.7.0` compatibility)

Callers that opt in by passing `flow: "accept_ui"` (or `instrument: "accept_ui"`)
to `settlement/start` use Authorize.net `AcceptUI.js` (SAQ-A lightbox) without
minting an external `getHostedPaymentPageRequest` form token, auto-discover
`publicClientKey` via `getMerchantDetailsRequest` (lazily backfilled for
pre-existing keys without changing `binding`), and receive:

```ts
{
  provider: "authorize_net",
  mode,
  formToken: null,
  hostedUrl: null,
  acceptUi: { apiLoginId: string, clientKey: string, scriptUrl: string } | null,
}
```

`scriptUrl` is `https://js.authorize.net/v3/AcceptUI.js` for `live` and
`https://jstest.authorize.net/v3/AcceptUI.js` for `test`.

- `settlement/submit` accepts `{ attemptId, submissionId, opaqueData: { dataDescriptor, dataValue }, displayedTotal?, idempotencyKey? }`
  (`COMMON.ACCEPT.INAPP.PAYMENT` and USD `COMMON.APPLE.INAPP.PAYMENT`), verifies optional `displayedTotal`
  against the frozen attempt total (`ATTEMPT_MISMATCH` on mismatch) and validates `idempotencyKey` when supplied,
  CAS-acquires a durable `inFlightSubmission` lease before calling `createTransactionRequest` (`authCaptureTransaction`,
  `duplicateWindow = 0`, `refId = invoiceRef`, `order.invoiceNumber = invoiceRef`), clears the lease
  on decline (`responseCode = 2`) for immediate retry, locks `held` on `responseCode = 4`, and keeps
  the lease until full 3-list reconciliation on timeout.
- `settlement/cancel` on `AcceptUI.js` attempts cancels immediately in `0s` when no submission is
  in-flight, held, or captured, and persists an idempotent pre-creation `not-created` tombstone if called
  before `settlement/start`.
- Existing `v0.7.0` consumers that omit `flow: "accept_ui"` continue to receive
  `{ formToken, hostedUrl }` from the released Accept Hosted contract so Payments can
  upgrade ahead of store pay pages safely.
- Pre-upgrade legacy Accept Hosted attempts (`sessionUrl` set, no `flow`) never mint
  a replacement form token; `settlement/cancel` returns `PAYMENT_HELD` until
  `max(requestExpiresAt, sessionExpiresAt) + 300` seconds (`20m`) and an untruncated 3-list clean scan.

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
  reason is `paid_twice`. Payment settings shows an alert with the order until the
  extra payment is refunded or voided in the Merchant Interface. Payments never
  does that by itself.
- **First seen in a dispute.** A payment that settled and was charged back before
  anyone looked was still taken: it gets its `capture`, then `dispute_opened`.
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

Before retrying a refund that had to wait for settlement or a failed payment
lookup, Payments looks for one made by hand since the command: on record,
among what hasn't settled, and in the batches settled since.
If there is one, ours goes to `review` with the reason `refunded_by_hand` instead of
giving the money back twice. If that is too much to read in one call, it waits
another hour (`refunds_unread`).

## What the schedule reads

Authorize.net has no list of events, only lists of transactions. Each tick reads at
most two of these, going round: held payments, unsettled transactions, then every
batch settled since the last round. Payments move in that order, so a round
misses none that moves meanwhile. The first round goes back 7 days.

- What a list shows and the ledger doesn't say yet is read in full and recorded: a
  payment, a refund made in the Merchant Interface, a void, a refund that was
  voided before it settled, and a payment or refund that
  [never settled](#approved-but-never-settled). It is kept until that worked. A refund or
  dispute that Authorize.net itself can't show is let go after about a day of trying; a
  payment of one of this store's checkouts never is.
- **An open checkout ends as unpaid only after a whole round without a trace of
  it.** If a list was cut short, or needed more than one page, nothing is ended by
  that round. Such a checkout is looked up by itself 6 hours after its end.
- A held payment is read again every 15 minutes.
- **Disputes** have no notice. Once a day the batches of the last 210 days are read
  for `chargeback` and `chargebackReversal`: 120 days to dispute a payment, and 90
  more for that to be decided. A `chargeback` puts the attempt in `review` with the
  reason `payment_chargeback`. Its reversal makes it `paid` again. The same look
  finds what was returned after it had settled (`returnedItem`).

### Approved, but never settled

Commerce hears of a payment or refund when Authorize.net approves it. The money
moves only when it settles, and that can still fail: `settlementError`,
`declined`, another error, or `returnedItem`.

| What failed | The attempt | Payment settings |
| --- | --- | --- |
| The payment | `review`, with the reason `payment_` and the status, such as `payment_settlementError` | **A payment never reached you**, with the order |
| A refund | `review`, with the reason `refund_voided`, as for one that was voided | **A refund didn't reach the shopper**, with the order |

The event Commerce already has stands: there is none that takes one back. If the
payment settles after all, the attempt is `paid` again and its alert goes away.
Otherwise the alert stays for 90 days.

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

- A refund counts as done when Authorize.net approves it. One voided there before
  it settles, or that fails to settle, puts the attempt in `review` with the reason `refund_voided`, and
  Payment settings names the order for 90 days. The refund's event stands, because
  Commerce already has it.
- `chargeback` and `chargebackReversal` are in Authorize.net's schema but not in its
  guides. How reliably a dispute shows up as one is unproven.
- What Authorize.net does after a `settlementError`, and whether a declined
  transaction is listed in its batch, is unproven. If the extra payment of a
  checkout paid twice is the one that never settles, the alert about it stays.
- With more than 1,000 unsettled transactions a list has two pages, and a payment
  that moves between them at the wrong moment can make `settlement/verify` call a
  checkout unpaid. The next round finds the payment and records it.

## Check in a sandbox before going live

1. Pay, get declined, get held, approve, decline, void, refund in part and whole.
2. Receive one real signed notice. Payments uses the Signature Key as text.
3. How soon a new payment is in the unsettled list.
4. That an approved hold reports response code 1. Until it does, it stays held.
5. That the held list and `getMerchantDetailsRequest` answer as documented, and
   that `totalNumInResultSet` counts what the list shows. If it counts more, a
   checkout nobody paid stays `unknown` instead of ending, and a paid one that is
   looked up keeps answering `more: true`.
