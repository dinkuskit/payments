# Direct Stripe (the store's own key)

A store can pay through its own Stripe key instead of the hosted Payments
service. The plugin then calls `api.stripe.com` itself, and neither the settings
page nor checkout needs DinkusKit.com.

[Direct Authorize.net](direct-authorize-net.md) uses the same routes with its own
rules. A store has one provider at a time.

**Status:** built and tested against a stand-in for Stripe. It has not been run
against a real Stripe account, on a deployed Worker, or on production D1. Until a
store's own server code calls the routes below, a saved key does nothing at
checkout. Nothing here polls on a schedule: the store's code has to call
`settlement/verify`.

## Saving a key

The owner pastes one key on **Store > Payment settings**. Full and restricted
secret keys work, and the key itself says whether it is for test or live.

1. Payments reads the key's own account (`GET /v1/account`). If the account ID
   can't be read, nothing is saved: the ID is part of every payment record.
2. On a public HTTPS store it makes a webhook for
   `<store address>/webhooks/payments/stripe`, or keeps the one it made before if
   that still fits.
3. It saves the key, account ID and signing secret together in the encrypted
   `provider_keys` setting, then removes its own older webhooks for that same
   address. Other webhooks are never touched.

| Situation | Result |
| --- | --- |
| Localhost, or no public HTTPS address | Saved without a webhook. The page says payments are checked every minute if the store is set up for it: that is the store's own schedule calling `settlement/verify` |
| The key may not make webhooks | The same, and the page says which permission to give |
| The webhook Payments made was turned off, changed or deleted in Stripe, and a new one can't be made | The old webhook is forgotten, removed from Stripe if it is still at this address, and the page says updates stopped. **Check Stripe** tries again. If Stripe's list of webhooks can't be read, the saved one is kept |
| The owner pastes a signing secret, for example from `stripe listen` | That secret is used from then on, no webhook is made, and the one Payments made before is removed |
| The account isn't finished at Stripe | Saved. The page links to the Stripe Dashboard. A test key takes test payments; a live key opens no checkout until **Check Stripe** finds the account ready |
| The key is for another account or mode than the saved one | Refused. Disconnect first |
| The saved key or account ID was edited by hand | Refused before Stripe is called; the key has to be pasted again |

A restricted key needs to read its own account, and to write Checkout Sessions,
Refunds and Webhook Endpoints, and to read PaymentIntents, Charges and Disputes.
Whether Stripe lets a restricted key read its own account still has to be
confirmed in a Stripe sandbox.

**Disconnect Stripe** removes the key and the webhook Payments made. If a
checkout, refund or payment record is unfinished it warns first. Saving the same
account's key later picks the work up again.

## Routes for the store's own code

All five are private (`public: false`, `plugins:manage`) and take POST only.
Each refuses a call that carries a signed-in person, an Administrator or an API
token included, before it reads a setting. Over HTTP EmDash lets only a signed-in
person reach a private route, so a call with nobody is the store's own code.

| Route | Input | Does |
| --- | --- | --- |
| `settlement/start` | `{ lock, successUrl, cancelUrl }` | Saves the attempt, then opens one Stripe page for it |
| `settlement/verify` | `{ attemptId }` | Reads the payment, its refunds and its disputes from Stripe, and records them |
| `settlement/webhook` | The raw request body as bytes, with the `stripe-signature` header | Checks the signature, then does what `verify` does |
| `settlement/reverse` | `{ commandId, attemptId, amountMinor }` | Refunds once per `commandId` |
| `settlement/ack` | `{ ledgerIds }`, at most 8 | Marks events Commerce has saved |

`lock` is what Commerce's `checkout/addons/start` answers. Every route is safe to
repeat with the same input.

### What they answer

`start` and `verify` answer:

```ts
{
  attemptId, orderId, lockVersion,
  outcome: "open" | "paid" | "expired-unpaid" | "not-created" | "review" | "unknown",
  session: { sessionId, redirectUrl, createdAt, expiresAt } | null,
  reason: string | null,
  more: boolean,
  events: [{ ledgerId, acknowledged, evidence, proof }],
}
```

- Pass `open`, `expired-unpaid` and `not-created` to Commerce's
  `checkout/session`. `unknown` and `review` are never an ending.
- Pass each event's `evidence` and `proof` to Commerce, then its `ledgerId` to
  `settlement/ack` once Commerce has saved it. Events keep coming back with
  `acknowledged: false` until then. `start` never hands out proofs; `verify`,
  `webhook` and a finished `reverse` do.
- **`more: true` means call `settlement/verify` again.** Something is unread, or
  not saved yet: one call records at most 2 new events.

`webhook` answers `{ eventId, type, handled, result }`. `handled: false` is an
event for something else on the same Stripe account: answer Stripe 200. When the
route fails or `result.more` is true, answer Stripe with a 5xx, so it sends the
event again.

`reverse` answers `{ commandId, attemptId, outcome, reason, events }`. `outcome`
is `done`, `refused`, `review`, or `pending`: send the same command again.

### Refusals

EmDash passes on only the message of a sandboxed error, so each starts with its
code; search the message for it.

| Code | Meaning |
| --- | --- |
| `STORE_ONLY` | A signed-in person or an API token called |
| `NOT_CONNECTED`, `KEYS_UNREADABLE` | No usable Stripe key is saved |
| `HOST_KEY_MISSING` | `host_proof_key` isn't set. No checkout starts, because its payment could never be proven to Commerce |
| `ACCOUNT_MISMATCH`, `MODE_MISMATCH` | The lock, attempt or event belongs to another account or mode. Stripe wasn't called |
| `ACCOUNT_NOT_READY` | A live account that Stripe hasn't cleared |
| `REQUEST_CHANGED` | The same attempt or command ID with different contents |
| `BAD_SIGNATURE`, `WEBHOOK_NOT_SET_UP` | The event isn't signed for this store, or no signing secret is saved |
| `UNKNOWN_ATTEMPT`, `NOT_PAID`, `BAD_REQUEST` | The input doesn't fit |
| `STRIPE_UNAVAILABLE`, `SETTLEMENT_UNAVAILABLE` | Nothing is decided. Send it again |

## Rules that keep money right

- **Facts come from Stripe.** An event only says when to look. A payment is paid
  only when its PaymentIntent succeeded. An expired page is unpaid only when no
  card was tried, or the try is cancelled and its charge absent or failed.
- **Saved before sent.** The exact request is saved first and sent with a fixed
  `Idempotency-Key`. For 23 hours an unanswered call is repeated with the same
  bytes and key. After that it is looked up and never sent again. A refund that
  can't be found then goes to `review`.
- **A lost page.** The saved request can open a page for only 45 seconds. Once
  Stripe won't open one from it, Payments lists the sessions made in that window.
  It takes the one it finds, or answers `not-created`: a page's address is saved
  before anyone gets it, so nobody can pay on a lost one.
- **A wrong amount** is recorded as `review` with a proof of what was really
  taken, so Commerce holds the order instead of never hearing of it.
- **Disputes.** An open dispute is `dispute_opened`; its end adds `dispute_won` or
  `dispute_lost`. Inquiries take no money and are not recorded.
- **Redirects from Stripe are refused**, so the key is sent to
  `api.stripe.com` only.

A refund that Stripe reports as failed after it had succeeded is not recorded
yet. Stripe emails the account's owner about it.
