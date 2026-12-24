# Checkout Sessions adapter

> **Plugins up to v0.6.1 only.** The plugin no longer has hosted Connect: it takes
> the store's own keys and calls no DinkusKit.com host
> ([decision 042](CHARTER.md#product-boundary), [Direct Stripe](direct-stripe.md),
> [Direct Authorize.net](direct-authorize-net.md)). This page stays for the hosted
> service and for stores that have not updated. Direct Stripe shares
> the charge lines and the `amount_too_small` rule below.

Payments implements Commerce `CheckoutPaymentPort` for Stripe hosted Checkout
Sessions. Commerce remains authoritative for attempts, orders, and receipts.
This slice does not edit Commerce.

## Contract fixture

`@dinkuskit/commerce` is unpublished. Types are consumed through
`src/commerce/checkout-port.ts`, a fixture of
`CurrentPaymentRequest`, `LegacyExact1800PaymentRequest`, `PaymentRequest`,
`PaymentSession`, `PaymentOutcome`, and `CheckoutPaymentPort`.

Recorded Commerce source identity:
`git:70419ae55c4f73354e3f0eda08b09bbc85368000`
(`checkout-pricing-payments-handoff.md`, qualified pre-release Commerce pin;
not merged or published).
`PaymentSession.createdAt` and `expiresAt` are Unix epoch seconds.
Existing onboarding times stay milliseconds.

## Behavior

- One immutable server-selected merchant Stripe binding. Direct charges use
  the connected-account `Stripe-Account` context.
- USD only, positive safe-integer string minor units, card only.
- Current payment requests specify `paymentWindow: { minSeconds: 1800, maxSeconds: 1860 }`.
  Legacy requests specify `paymentWindowSeconds: 1800`.
- Returned session fields use provider `created` and `expires_at`
  only when both are safe integers, `expires_at === requestedExpiresAtSeconds`,
  and duration `expires_at - created` satisfies the frozen policy:
  inclusive `1800..1860` for current requests, and exact `1800` for legacy requests.
- For new current claims, `ensureSession` detaches a canonical validated request before the first
  await and persists exact transport params (lines in Commerce order, amount,
  window policy, return URLs, site, account, idempotency key, and pinned
  `requestedExpiresAtSeconds = Math.floor(claimedAtMs / 1000) + 1860`) **before**
  provider contact. Concurrent writers share that claim. Replay reads the record,
  not the current caller object or current service configuration. Fingerprints compare
  canonical values; line order is significant.
- Return URLs are the store's own `/checkout/success` and `/checkout`, built from the
  `site_origin` DinkusKit.com signs into the store's pass. A new claim without them
  fails with `return_pages_missing`; the hosted Worker refuses such a pass first with
  `store_origin_missing`.
- Unclaimed legacy requests return `unknown` immediately without contacting the provider.
  Existing historical legacy claims safely default policy to exact 1800 and remain recoverable.
- Current requests may carry the exact
  `dinkuskit.commerce.checkout-pricing/v1` snapshot, with exactly its seven keys.
  Payments validates the complete USD arithmetic, ordered original lines and
  frozen shipping identity, then stores and fingerprints the complete snapshot
  before provider contact. Commerce decides any discount: each line's discount
  is at most its subtotal and every sum must agree. A snapshot that still carries
  the old `coupon` quote is refused as `invalid_pricing`, like any unknown key; no
  stored attempt carries one, because Commerce's Registry build never quoted a
  coupon. Pricing-bearing legacy requests are rejected.
- Sales tax (dinkuskit/tax ledger `tax-picks-rate-commerce-does-math`, which
  the owner approved on 24 Nov 2026): a checkout the Tax plugin priced adds an
  eighth key, `tax`, and `tax` on every line. Both or neither: a snapshot with
  tax on only some lines, or line tax without the order's, is refused. The
  lines' tax is never more than the order's (the rest is shipping's), no tax is
  below zero, and net merchandise plus shipping plus tax is the total. An
  untaxed snapshot keeps its seven keys, its canonical form and its fingerprint.
- Priced Stripe charges use each merchandise whole-line net (including `$0.00`
  fully discounted lines on a paid order) as one quantity-one item, plus one
  frozen shipping item when shipping is above zero, plus one "Sales tax" item
  when the snapshot's tax is above zero. The item's name carries
  the original quantity ("Wrong Turn Tee", or "Wrong Turn Tee × 2"), and its
  description is the line's optional `options` text from Commerce, such as
  "Size: M"; an item without options has no description. New claims store
  this as `mappingVersion: "stripe-whole-line-v3"`. Attempts claimed earlier
  keep `stripe-whole-line-v1` ("Hat (quantity 2)" with "Original catalog
  quantity: 2", omitting zero-net merchandise) or `stripe-whole-line-v2`
  ("Hat × 2" with options, omitting zero-net merchandise), and a same-key retry
  of one resends exactly those parameters, because Stripe refuses changed
  parameters under a used idempotency key. Any other version stays `unknown`.
  Free shipping and zero sales tax are omitted. More than 100 mapped items is
  rejected before provider contact; this conservative Stripe item limit is not
  truncation or fallback.
- The same key is retried for at most 23 hours. After that, Payments does not
  create again. Stripe may prune idempotency results after 24 hours.
- `lookup` never creates. Missing mappings and readiness denial return
  `unknown`. Absence alone is not a durable terminal creation fence across
  delayed, in-flight, or restart creates, so the adapter does not emit
  `not-created` for it. One narrow exception is a conclusive pre-creation
  provider rejection (Stripe's deterministic HTTP 400 `amount_too_small`):
  the adapter durably marks the claim `terminalRejection`, answers
  `not-created` for that attempt and its lookups, and never contacts the
  provider for it again, so Commerce can unfreeze the cart. Transport
  failures, 5xx, and generic 4xx stay `unknown` and keep the claim for a
  same-key retry.
- New checkout uses the readiness-gated `GET /v1/checkout-binding`. Existing
  attempts use `GET /v1/existing-binding` / `existingBinding`, which keep the
  original recipient after readiness regresses.
- Webhooks verify the original `Uint8Array` with Stripe
  `constructEventAsync` (WebCrypto) before any event field is read. Connected
  account events require signed `event.account`. The `Stripe-Account` header
  is only an extra consistency check and cannot replace missing signed
 identity. A verified canonical event ID queues an immutable, event-keyed wake
 with its matching site, binding, attempt, account, and mode. The attempt-only
 SQLite wake table remains for historical/legacy work. An internal bounded
 consumer acknowledges only the exact event after an explicit authoritative
 reconciliation success; false, unknown, pending, or thrown results remain
  retryable. Overlapping consumers for one live Durable Object/store are
  serialized around the whole batch, including the awaited reconciliation
  callback; the conditional ACK reports success only when one SQLite row
  changes. This is an in-memory live-object guard, not exactly-once delivery
  across a crash, restart, or separate host. Its Commerce consumer is a later
  integration dependency, with no hosted consume endpoint. Paid is never
  taken from the event. Failed durable wake is not HTTP 200. Raw event,
  customer, and payment payloads are not stored.

## Feasibility limits

These are tested conservative limits, not weakened contract outcomes. This
pricing adoption used synthetic official-SDK transport only; it has no real
Stripe, Registry installation, deployment, activation, publication, or
production acceptance proof.

1. **Stripe `expires_at` is a requested timestamp; `created` is Stripe's
   clock.** Commerce PR37 permits provider duration `1800..1860` seconds for current
   requests, accommodating up to 60 seconds of provider clock delay or transport
   latency while ensuring at least 30 minutes (1800s) of active window. Stripe
   documents `expires_at` as 30 minutes to 24 hours after creation. When the provider
   window is not within `1800..1860` (or exact 1800 for legacy), Payments persists
   session ID and URL so it will not create again, returns `unknown`, and never
   substitutes claim time. Later retrieve drift from the stored provider timestamps
   fails closed.
2. **Malformed session IDs and credentialed or non-`checkout.stripe.com`
   URLs fail closed.** A valid session ID is stored even when the URL is
   rejected, so a later retrieve can recover without a second create.
3. **`Session.url` is null after terminal statuses.** Commerce still needs
   the original redirect URL. Payments returns the first stored URL and does
   not invent one.
4. **Expired + unpaid is terminal unpaid only when nothing could still be
   charged.** Since Stripe API 2022-08-01 ("Deferred PaymentIntent creation
   in Checkout Session payment mode") a Session creates its PaymentIntent only
   when the shopper confirms payment, so an expired, unpaid Session whose
   `payment_intent` is `null` never took a card; an expired Session cannot be
   paid, so it is `expired-unpaid` and Commerce lets the shopper check out
   again. A missing `payment_intent` field is not that answer and stays
   `unknown`. Once a card was tried, Stripe documents `complete` as possibly
   still processing, and a PaymentIntent can remain `processing` or later
   `succeeded` after the Session object expires, so `expired-unpaid` requires an authoritative `canceled` PaymentIntent whose
   latest charge is proven absent (`latest_charge: null`, confirmation not
   attempted) or expanded with status `failed`. Pending, unknown, and unexpanded charge IDs or
   omitted `latest_charge` stay `unknown`. Stripe documents that a canceled
   PaymentIntent makes no additional charges; this slice does not list all
   historical charges.
5. **`payment_status=paid` without a `succeeded` PaymentIntent stays
   `unknown`.** Commerce paid requires a payment identity we can prove.
6. **`not-created` marks only a conclusive pre-creation rejection.** Commerce
   treats it as a terminal creation fence, so the adapter emits it only when
   the provider itself proved no session was created. Today that is Stripe's
   HTTP 400 `amount_too_small` (a total below the currency minimum, which is
   never hard-coded here): Stripe returned before creating any Checkout
   Session, and the same idempotency key can only replay that rejection, so
   the claim's `terminalRejection` tombstone excludes every later delayed,
   in-flight, or restart create. Absence, transport failure, 5xx, and generic
   4xx stay `unknown`: no tombstone could exclude a session Stripe may have
   created under the key, so the adapter never invents terminal certainty
   for them.
7. **A lost response beyond the retry bound stays `unknown`.** Without a
   mapped session ID, lookup cannot prove absence or safely replay after
   idempotency retention. No replacement session is created.

## Provenance

Otta research was pinned at `7c63e6c2b21927b4760d396cc79da321de131f15` for
behavior lessons only: verify signatures before reading event fields, fail
closed on amount/currency/account mismatch, and do not treat retryable
transport as terminal. No Otta source was copied. There is no `@otta-sh`
dependency. LICENSE at the research snapshot was MIT, copyright 2026
Vedanshu; unused here because no Otta code was adapted.

Primary Stripe sources:

- https://docs.stripe.com/api/idempotent_requests
- https://docs.stripe.com/api/checkout/sessions/create
- https://docs.stripe.com/api/checkout/sessions/retrieve
- https://docs.stripe.com/changelog/2022-08-01/deferred-paymentintent-checkout-session
- https://docs.stripe.com/api/checkout/sessions/object
- https://docs.stripe.com/api/payment_intents/object
- https://docs.stripe.com/api/payment_intents/cancel
- https://docs.stripe.com/api/events/object
- https://docs.stripe.com/webhooks/signature
- https://docs.stripe.com/connect/webhooks
- https://docs.stripe.com/connect/direct-charges

## Verification classes

| Class | What it proves | What it does not prove |
| --- | --- | --- |
| Synthetic SDK transport | Official `stripe` package + fake `HttpClient` request shape | Live Stripe network |
| Domain + HTTP tests | Recovery, mismatch, webhook identity, unknown vs terminal | Durable Object restart |
| Cloudflare workerd/SQLite | Mapping and binding survive eviction | Production deployment |
| Actual Stripe | Not run | Test-mode or live charges |

The complete priced claim also stores the versioned, exact whole-line transport
input before the provider await. Missing or inconsistent mapping data cannot
authorize another create. For new `stripe-whole-line-v3` claims, more than 100
mapped items (counting `$0.00` merchandise lines, plus positive shipping and
sales tax) fails before storage/provider contact; pre-upgrade
`stripe-whole-line-v1`/`v2` claims retain their historical positive-merchandise
count (omitting zero-net merchandise) for same-key retries and lookups.
Internal shipping configuration IDs/revisions stay in the durable snapshot and
are not rendered on Stripe.

The pinned compiled-package synthetic proof is reproducible with
`node --import tsx scripts/verify-commerce-pricing-package.mjs <pinned-commerce.tgz> <emdash-package-directory>`
(the default exact historical EmDash `1.0.1` peer), or with the explicit
compatibility mode
`node --import tsx scripts/verify-commerce-pricing-package.mjs <pinned-commerce.tgz> <emdash-1.2.0-package-directory> --emdash-peer=1.2.0`.
Only `1.0.1` and `1.2.0` are accepted; the peer manifest version must match
the selected mode, and the complete package file content must match the
pinned published release before the Commerce archive is extracted or any provider
fixture is created. The content digest covers sorted relative paths and each
file SHA-256, including source maps; modified, missing, added, or symlinked
package files fail closed. Root `node_modules` is excluded because dependencies
are a separate runtime closure, which this digest does not qualify. When the selected peer's runtime closure is available,
either mode verifies the same immutable qualified Commerce source
`git:70419ae55c4f73354e3f0eda08b09bbc85368000` and npm archive SHA-256
`38c1c6b59ad37db506986dc9de72fa53f601f7c66d5df53a1c39e9ca3c351730`,
intercepts every transport, and proves canonical order/coupon settlement after
SQLite reopen.

The `1.2.0` result is synthetic package compatibility only. It is not proof of
an installed EmDash host, PluginContext, migrated Core, Registry/backend/schema
handoff, Template HTTP/JWT/SQLite/wake behavior, deployment, or live provider
traffic. Those require a forthcoming qualified Commerce 1.2 archive and the
corresponding installed-host proof.
See `.grilltrack/proof/checkout-pricing/PACKAGED-BEHAVIOR.json` for outcomes and
explicit host/auth/provider fidelity limits.
