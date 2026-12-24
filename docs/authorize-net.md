# Authorize.net adapter

This page is about the hosted service, for plugins up to v0.6.1. For a store with
its own Authorize.net keys (setup, `E00011`, the pay page, voids and refunds, and
the webhook that turns itself off), read
[Direct Authorize.net](direct-authorize-net.md).

This is an isolated `authorize_net` adapter behind the same server-owned
provider selection boundary as Stripe. Stripe remains the reference adapter.
Commerce owns prices, USD integer minor-unit totals, attempt state, orders,
receipts, and the final payment decision.

## Implemented safety shape

- Accept Hosted is used; raw card fields are never accepted by this repository.
- The create request sends `authCaptureTransaction`, a decimal USD amount only
  at the transport edge, and the same store-bound invoice reference in `refId`
  and `order.invoiceNumber`. It also sends `duplicateWindow` `0` in
  `transactionSettings`, so a declined shopper who corrects the card's CVV or
  ZIP can retry at once instead of being refused as a duplicate.
- Shoppers reach the card form through Payments' pay page
  (`payments-authorize-net-pay-page-045`, issue #99). Authorize.net opens its
  form only for an HTML POST carrying the form token, and the token works for
  15 minutes. The session returned to Commerce never changes: its `sessionId`
  is 32 random hex, `.`, and the attempt id, and its `redirectUrl` is
  `/v1/pay/authorize-net/{siteId}/{sessionId}` on the hosted service. Each visit
  checks the checkout. A paid try, or one still being decided, sends the shopper
  to the store's success page, and an ended checkout sends them to the store's
  checkout. Otherwise the page posts a token to Authorize.net. A checkout has one
  live card form at a time: every visit, in any tab, gets the stored token until
  its 15 minutes end, and only then is a new one minted for the same attempt,
  amount and invoice reference. Two visits that mint at once both get whichever
  token was stored first; the other is never shown. The token never appears in a
  URL. Checkouts started before the pay page keep their token session until they
  expire.
- If automatic forwarding does not run, **Continue to payment** submits the
  hosted form without JavaScript.
- Every try counts. A lookup reads every notified try. The first try
  Authorize.net proves paid is kept in `paidId`, apart from the try list, so
  later tries never push it out, and from then on the checkout reads `paid`
  without asking Authorize.net again. A try that names another checkout or
  another amount, such as a refund made by hand, is not this checkout's payment:
  it never hides a paid try, and refuses the lookup only when no other try
  decides it. A refund or void of this checkout, including one for the same
  amount, is not a payment and not a second payment; repeating that notice
  does not record another one. A capture settled for less than the checkout
  stays unconfirmed. A settled amount above the authorized amount is refused.
  Amounts are exact positive integer cents inside the safe integer range.
- Paid twice (`payments-authorize-net-paid-twice-044`). Any further paid try is
  kept in `alsoPaid`, including one notified after the checkout was paid: the
  webhook reads it then, and a read that fails leaves the notice for
  Authorize.net to deliver again. A try Authorize.net can't answer for while a
  lookup reads the checkout stays open: it is kept out of `settled` and read
  again from the Durable Object's alarm, after 5 minutes and then twice as long
  each time up to a day, for 12 reads (about 5 days); a try still unreadable
  then is logged for a check by hand. A try read and found not to be a further
  payment goes in `settled` and is not read again. Payments counts the first
  payment as the checkout's; it is the one Commerce gets.
  The Payments page shows "This checkout was paid twice" with every transaction
  number, for 90 days, and the owner refunds the extra by hand. Payments never
  refunds on its own. A checkout belongs to the connection it was opened
  under: each connection gets a new binding, so after a reconnect or a new
  owner its lookups answer nothing, a late payment notice for it is not read,
  and a queued read for it is dropped, all before Authorize.net is asked. Each
  line keeps the account of that connection: only that account sees it (a
  reconnect by the same owner keeps it), and a store that is disconnected
  shows none. The shopper's pay page (only for a link whose session it
  accepted), Commerce's lookups and the webhook all queue an unanswered try. Only a plugin that sends `X-Dinkus-Payments-Alerts:
  paid-twice` gets `paidTwice` in `/v1/status`, so older plugins are unaffected.
- `ensureSession` and `lookup` both refuse a request that does not name the
  checkout as it was opened: a different binding or total is `attempt_mismatch`,
  and a different cart with the same total is `request_mutation`, the Stripe
  path's own fingerprint check. The amount checked and answered is always the
  saved one. These refusals answer `409`.
- A checkout whose tries are all unpaid reads `open` until `expiresAt`, so the
  shopper can try again. It reads `expired-unpaid` only after `expiresAt`, and
  after the last token's 15 minutes plus a 5-minute margin have passed. Until
  then it reads `unknown`. Fraud holds (`FDSPendingReview`,
  `FDSAuthorizedPendingReview`) stay `unknown`.
- Authorize.net's `getTransactionDetailsRequest` is the only source that can
  produce `paid` or terminal `unpaid`. A lost create response, a pending status,
  a browser return, and an unrecognized status remain `unknown`.
- Details responses provide `authAmount`, which must match the Commerce
  attempt amount as exact cents. If `settleAmount` is also present, it must
  be readable as exact cents (trailing zeroes up to four decimal places are
  allowed; fractions of a cent are never rounded). An unreadable settlement
  amount leaves the try unconfirmed for a later lookup. A refund or void may
  be for that amount or less and is still not `paid`. A smaller settle amount
  on a capture stays unconfirmed, and a larger one is refused. Details do not
  provide `currencyCode`, so the adapter uses the server-owned merchant
  currency configuration, currently restricted to USD, and fails closed for
  any other configured currency. Currency is never inferred from a shopper
  response.
- `X-ANET-Signature` is verified as HMAC-SHA512 over the original request bytes.
  A payment notice names its transaction as `payload.id`, read only when
  `payload.entityName` is `transaction`, and returns the request's `refId` as
  `payload.merchantReferenceId`, which is the store-bound invoice reference
  ([Webhooks](https://developer.authorize.net/api/reference/features/webhooks.html)).
  After signature verification the Worker parses that invoice reference:
  validly signed non-transaction events or notices with a missing or
  non-DinkusKit `merchantReferenceId` (such as external traffic on a shared
  Authorize.net merchant account) are ignored with HTTP `200`
  (`{ received: true, ignored: true }`) and zero durable writes or provider
  lookups so Authorize.net does not deactivate the webhook endpoint. Cross-store
  references (`site_mismatch`) are rejected with HTTP `400` before any
  transactionId storage, wake insertion, or paid lookup. Replay and wake
  identity are the signed `notificationId`; a caller event ID that does not
  match is rejected before wake. A failed wake stays retryable. The webhook
  body never marks Commerce paid.
- Unknown providers fail closed and there is no fallback or checkout-request
  provider selection.
- The Worker selects `PAYMENT_PROVIDER` from server-owned configuration. When
  it is `authorize_net`, the checkout port uses the test Accept Hosted endpoint,
  persists the hosted token and transaction mapping in the PaymentConnection
  Durable Object, and returns the Commerce hosted-session contract.
  `AUTHORIZE_NET_MODE` must remain `test`; live mode fails closed.
- `POST /v1/webhooks/authorize-net/{siteId}` verifies `X-ANET-Signature` and
  durable notification replay identity before waking reconciliation. A signed
  notification may attach a transaction identifier for later lookup, but it
  never establishes `paid`.

## Invoice reference format

Authorize.net limits `refId` and `invoiceNumber` to 20 characters and accepts
`[A-Za-z0-9._-]`, while Commerce generates 36-character UUIDs for `attemptId`
(and Payments accepts attempt IDs up to 200 characters matching `[A-Za-z0-9._-]`).
Payments encodes a store-bound reference instead of the raw Commerce attempt id:

```text
{storeTag}.{shortRef}
```

Length budget (20 total; overflow fails closed, never truncates):

| Part | Size | Notes |
| --- | ---: | --- |
| `storeTag` | 8 | Lowercase hex of the first 4 bytes of `SHA-256(UTF-8 siteId)` |
| separator | 1 | Literal `.` |
| `shortRef` | 1..11 | Durable adapter-owned invoice code; `[A-Za-z0-9._-]` |

Each new checkout attempt reserves a collision-checked 1-to-1 mapping between
`shortRef` and its full Commerce `attemptId` (stored on the attempt record and
indexed in `authorize_net_invoice_refs`). Short attempt IDs (`<= 11` chars)
reuse `attemptId` as `shortRef` when unoccupied; longer IDs such as
36-character UUIDs allocate an 11-character random base62 `shortRef`. Pre-upgrade
legacy records created with `<= 11`-character attempt IDs and no stored
`shortRef` remain readable across lookups, pay-page refreshes, and signed
webhooks.

Validly signed notices carrying non-DinkusKit, missing, or legacy bare
references (no valid `{storeTag}.{shortRef}`) are ignored with HTTP `200`
(`{ received: true, ignored: true }`) and zero durable writes so shared
Authorize.net merchant accounts (for example, an existing storefront or virtual
terminal alongside DinkusKit) do not trigger webhook deactivation. Colliding
references across two stores cannot apply a validly signed notification to the
wrong store: the store tag in the signed body must match both the URL `siteId`
and the stored attempt's site before any transactionId or wake write.

## Proof boundary

Mock proof uses an injected transport and contains no credentials. It covers
request shape, USD conversion, authoritative lookup, unknown outcomes, lost
creation responses, duplicate wake suppression after success, failed-wake retry,
signed-notification ID mismatch, forged return URLs, signature tampering/replay,
and amount/currency mismatch.

Sandbox proof is a separate, not-yet-run path. It requires these process
environment variables, supplied out of band and never committed or printed:

```text
AUTHNET_SANDBOX_API_LOGIN_ID
AUTHNET_SANDBOX_TRANSACTION_KEY
AUTHNET_SANDBOX_SIGNATURE_KEY
```

The sandbox endpoint is
`https://apitest.authorize.net/xml/v1/request.api`. The proof scripts stay on
sandbox, and live-mode tests never contact Authorize.net.
The opt-in proof command runs on Node `24.22.0` from `.nvmrc`:

```bash
npm ci
node --import tsx scripts/authorize-net-sandbox-proof.mjs --run
```

The pay page has its own opt-in proof with the same two credentials. It makes a
real sandbox checkout, sends wrong-secret, other-store and ended-checkout visits
through the hosted handler, and counts every provider call (none for those
visits, one for a refresh after the 15-minute card form ends). It saves `pay-page-proof.html`,
which opens the sandbox card form when loaded in a browser:

```bash
node --import tsx scripts/authorize-net-pay-page-proof.mjs --run
```

`npm ci` must be run first. Without `--run`, the script prints a clear
`DRY-RUN PASS` notice and exits 0 without contacting the sandbox. With
`--run`, it prints only named PASS/FAIL checks and a non-secret transaction
identifier; it never prints credential values or the hosted token. The
script-only direct transaction uses the published sandbox test card solely to
prove lookup; the adapter itself remains Accept Hosted-only.

## Configuration

These are host secret bindings, never plugin settings or source:

```text
AUTHORIZE_NET_API_LOGIN_ID
AUTHORIZE_NET_TRANSACTION_KEY
AUTHORIZE_NET_SIGNATURE_KEY
```

Set `PAYMENT_PROVIDER=authorize_net` and keep `AUTHORIZE_NET_MODE=test` in
server-owned Worker configuration to exercise this path. Empty local
placeholders are provided in `.dev.vars.example`.

The adapter itself maps each mode to one pair of hosts:

| Mode | API host (`/xml/v1/request.api`) | Accept Hosted form (`/payment/payment`) |
| --- | --- | --- |
| exactly `live` | `api.authorize.net` | `accept.authorize.net` |
| anything else, including a misspelling | `apitest.authorize.net` | `test.authorize.net` |

The hosted Worker does not offer live: it runs the adapter in `test`, and with
any other `AUTHORIZE_NET_MODE` it answers `503` everywhere but `/health`. API
calls never follow a redirect, because the request body carries the credentials.

`checkAuthorizeNetAccount` (`src/authorize-net/config.ts`) checks one account's
settings for a direct connection, and the plugin's keys screen uses it. All
three secrets are required. `AUTHORIZE_NET_MERCHANT_ID` is a public identifier of at most 200
characters and can never equal the transaction key or signature key. Live mode
also requires it to be set and to differ from the login ID.

The server-owned connection binding stores the provider merchant identity in
`authorizeNetMerchantId`; it never stores it in Stripe's `stripeAccountId`
field. Stripe bindings use `stripeAccountId` only. Missing or cross-provider
identity fields fail closed.

## Open decisions

- Accept Hosted does not report a provider expiry. The session uses the
  Commerce request window (1800–1860 seconds) as its lease, and the pay page
  keeps a usable token inside it. The lease is not provider evidence.
- The hosted service has no refund or void: its owners refund or void by hand in
  the Merchant Interface. A store with its own keys has both
  ([Direct Authorize.net](direct-authorize-net.md)).
- Live checkout remains disabled on the hosted service. Only a store's own live
  keys select live mode, and no live account has been tried. The
  credentialed sandbox proof is left for stack-pilot to run on its box against
  the wiring branch.
- Before Authorize.net goes live, in the sandbox: pay a second time in a tab
  that still shows a checkout's card form after the first payment, and record
  what Authorize.net answers (the 23 Nov 2026 run showed two tabs get the same
  form and one payment is taken; Payments handles either answer). A real
  payment notice is checked the same way.

## Documentation checked

- [Accept Hosted](https://developer.authorize.net/api/reference/features/accept_hosted.html)
- [API reference: Get a Hosted Payment Page](https://developer.authorize.net/api/reference/index.html#accept-suite-get-a-hosted-payment-page)
- [API reference: Get Transaction Details](https://developer.authorize.net/api/reference/index.html#payment-transactions-get-transaction-details)
- [Webhooks](https://developer.authorize.net/api/reference/features/webhooks.html)
- [Testing guide](https://developer.authorize.net/hello_world/testing_guide/)
