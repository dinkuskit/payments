# Direct Stripe (the store's own key)

A store pays through its own Stripe key. The plugin calls `api.stripe.com`
itself and never calls DinkusKit.com
([decision 042](CHARTER.md#product-boundary)).

[Direct Authorize.net](direct-authorize-net.md) uses the same routes with its own
rules. A store has one provider at a time.

**Status:** automated tests use a Stripe stand-in. A
[deployed store](DEPLOY.md#check-a-test-order) also took a Stripe test payment
and recorded a refund made at Stripe. This was not a live charge.

Until a store's own server code calls the routes below, a saved key does
nothing at checkout. That code also has to call
[`settlement/reconcile`](#the-schedule-settlementreconcile) every minute: the
plugin has no timer of its own. The
[DinkusKit store template](https://github.com/dinkuskit/template-store/blob/main/docs/implementation/host-checkout.md)
has it for checkout, webhooks and the schedule.

## Saving a key

The owner pastes one key on **Store > Payment settings**. Full and restricted
secret keys work, and the key itself says whether it is for test or live.

1. Payments reads the key's own account (`GET /v1/account`). If the account ID
   can't be read, nothing is saved: the ID is part of every payment record.
2. It asks for one row of each list a restricted key needs to read. If Stripe
   refuses any for lack of permission, nothing is saved, and the page names each
   missing one. **Check Stripe** asks again, and keeps the saved key.
3. On a public HTTPS store it makes a webhook for
   `<store address>/webhooks/payments/stripe`, or keeps the one it made before if
   that still fits.
4. It saves the key, account ID and signing secret together in the encrypted
   `provider_keys` setting, then removes its own older webhooks for that same
   address. Other webhooks are never touched.

| Situation | Result |
| --- | --- |
| Localhost, or no public HTTPS address | Saved without a webhook. The page says payments are checked every minute if the store is set up for it: that is the store's own schedule calling `settlement/reconcile` |
| The key may not make webhooks | The same, and the page says which permission to give |
| The webhook Payments made was turned off, changed or deleted in Stripe, and a new one can't be made | The old webhook is forgotten, removed from Stripe if it is still at this address, and the page says updates stopped. **Check Stripe** tries again. If Stripe's list of webhooks can't be read, the saved one is kept |
| The owner pastes a signing secret, for example from `stripe listen` | That secret is used from then on, no webhook is made, and the one Payments made before is removed |
| A restricted key can't read something a payment needs | Refused, with the name of each missing permission. A shopper could pay and nothing would record it |
| The account isn't finished at Stripe | Saved. The page links to the Stripe Dashboard. A test key takes test payments; a live key opens no checkout until **Check Stripe** finds the account ready |
| The key is for another account or mode than the saved one | Refused. Disconnect first |
| The saved key or account ID was edited by hand | Refused before Stripe is called; the key has to be pasted again |

A restricted key needs to read its own account, to write Checkout Sessions,
Refunds and Webhook Endpoints, and to read:

| Permission | For |
| --- | --- |
| `checkout_session_read` | Whether a checkout was paid |
| `payment_intent_read` | The payment itself |
| `charge_read` | Charges and refunds. Refunds have no permission of their own to read |
| `dispute_read` | Disputes |
| `event_read` | What the schedule looks at every minute |

Only reading is checked. Whether a key may write can't be tried without making
something at Stripe. If a permission is taken away after the key was saved, the
schedule answers `degraded` with `more_permissions_required`. Without Events it
still settles every checkout one by one, but learns of refunds and disputes made in
the Dashboard from webhooks only.
Whether Stripe lets a restricted key read its own account still has to be
confirmed in a Stripe sandbox.

**Disconnect Stripe** removes the key and the webhook Payments made. If a
checkout, refund or payment record is unfinished it warns first. Saving the same
account's key later picks the work up again.

## Routes for the store's own code

All nine are private (`public: false`, `plugins:manage`) and take POST only.
Each refuses a call that carries a signed-in person, an Administrator or an API
token included, before it reads a setting. Over HTTP EmDash lets only a signed-in
person reach a private route, so a call with nobody is the store's own code.

| Route | Input | Does |
| --- | --- | --- |
| `settlement/capabilities` | `{ protocolVersion? }` (optional) | Returns versioned protocol/capability preflight ack (`ok: true`, tombstone and submit verification support); rejects version skew |
| `settlement/start` | `{ lock, successUrl, cancelUrl }` | Saves the attempt (or returns `not-created` if fenced by a pre-creation cancel tombstone), then opens one Stripe page for it |
| `settlement/verify` | `{ attemptId }` | Reads the payment, its refunds and its disputes from Stripe, and records them (returns `not-created` for a cancel tombstone; `UNKNOWN_ATTEMPT` when absent) |
| `settlement/cancel` | `{ attemptId }` | CAS-sets `cancelRequested = true` (or persists an idempotent pre-creation `not-created` tombstone if called before `start`), expires only when `open` and not `processing`/`requires_action`, and re-reads terminal `expired-unpaid` in `0s` |
| `settlement/submit` | Authorize.net `AcceptUI.js` only | Refused with `BAD_REQUEST` for Stripe attempts |
| `settlement/webhook` | The raw request body as bytes, with the `stripe-signature` header | Checks the signature, then does what `verify` does |
| `settlement/reverse` | `{ commandId, attemptId, amountMinor }` | Refunds once per `commandId` |
| `settlement/reconcile` | nothing | One tick of the schedule, see [below](#the-schedule-settlementreconcile) |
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

- **A refund that failed after it had succeeded** puts the attempt in `review`
  with the reason `refund_failed`, and Payment settings names the order for 90
  days. The refund's event stands, because Commerce already has it and there is no
  event that takes one back.
- **An ending that could not be saved is not told.** If another call holds the
  attempt, and may have died with it, the answer is `unknown` with the reason
  `busy`. Ask again.

## The schedule: `settlement/reconcile`

Webhooks get lost and shoppers close tabs. The store's code calls this route
every minute, for either provider. Each call:

1. **Reads what happened** from the provider's own lists, never by asking about
   each abandoned cart. For Stripe that is `GET /v1/events`: checkouts completed or
   expired, payments, refunds made or failed, and disputes. An event only says
   which attempt to read again. Only an expired page with no card tried is ended
   from its event alone. For Authorize.net see
   [its own lists](direct-authorize-net.md#what-the-schedule-reads).
2. **Reads attempts that are due**, such as one whose answer was lost.
3. **Takes at most one unfinished refund or void a step further.**
4. **Hands out up to 4 events** Commerce has not confirmed, each with a proof signed
   just now. One that is not acknowledged comes again after about 1, 2, 4 and up
   to 60 minutes.

```ts
{
  status: "ok" | "degraded" | "not_connected",
  proofs: [{ ledgerId, acknowledged, evidence, proof }],
  more: boolean,
  webhookHealth?: { status: "active" | "repaired" | "broken" | "none" | "unknown", checkedAt },
  summary: {
    provider, ended: [{ attemptId, orderId, lockVersion, outcome }],
    attempts, reversals, calls, problem: string | null,
  },
}
```

- Give each of `proofs` to Commerce's `checkout/financial-event`, then its
  `ledgerId` to `settlement/ack`.
- `more: true`: work is waiting, so call again now. Stop after a few calls and
  leave the rest to the next minute.
- `summary.ended` lists checkouts found over and unpaid. It is a hint told once;
  `settlement/verify` answers the same at any time.
- `degraded`: something failed and is tried again. `summary.problem` is the first
  failure's short code, never a provider's text. That includes a payment, refund or
  dispute the provider wouldn't let Payments read. **Show or log it**: until it is
  gone, payments may be missing.
- `not_connected`: no usable key is saved. Events that are still waiting are handed
  out all the same.

**Limits.** EmDash ends a sandboxed request at its 31st settings, storage or
network call and after 30 seconds. Every call is counted from the first, the 31st
is refused, and what is needed to save the place and hand out events is kept back.
Nothing new is begun after 10 seconds. Which kind of work goes first changes every
tick, so none can crowd out the others.

**Safe to repeat, overlap and kill.** Findings are written before the place in the
list, which is saved last and only over the one that was read. The first look goes
back one day.
