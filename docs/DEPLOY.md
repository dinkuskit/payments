# Deployment

## A store: no Payments server to deploy

After v0.6.1, Payments does all its work inside the store. EmDash runs the plugin
in its sandbox, in the store's own Worker on the owner's own Cloudflare account
(Workers Paid), and the plugin contacts only `api.stripe.com`,
`api.authorize.net` and `apitest.authorize.net`. To take payments, a store needs
no second Worker, Durable Object, sign-in service or `*.dinkuskit.com` address.
So one Registry listing serves every store, and there is no separate self-hosted
one.

For Template Store, see the owner setup guide
[Self-hosting this store](https://github.com/dinkuskit/template-store/blob/main/starter/docs/self-hosting.md).
A store built another way needs the same parts:

| Part | Where it comes from |
| --- | --- |
| EmDash with its Cloudflare plugin sandbox | The store. See [the versions Payments is tested on](guide.md#emdash-compatibility) |
| DinkusKit Commerce newer than v0.9.0 | The store. Up to v0.9.0, Commerce starts checkout through the hosted service |
| Stripe or Authorize.net keys | The owner pastes them on **Store > Payment settings**, where they are encrypted. They are never Wrangler secrets |
| The provider's webhook | Payments makes it when the keys are saved on a public HTTPS store ([Stripe](direct-stripe.md#saving-a-key), [Authorize.net](direct-authorize-net.md#saving-the-keys)). The store answers it at `/webhooks/payments/stripe` or `/webhooks/payments/authorize-net`, which must be reachable without a sign-in |
| `EMDASH_ENCRYPTION_KEY` | A secret of the store's Worker. Back it up: without it the saved keys can't be read |
| A cron trigger every minute | The store's Worker, for [the schedule](direct-stripe.md#the-schedule-settlementreconcile) |
| Code that sets the store proof key and calls the [`settlement/*` routes](direct-stripe.md#routes-for-the-stores-own-code) | The store. The template uses [`@dinkuskit/host`](https://github.com/dinkuskit/host#use-it) for checkout, [webhooks and the schedule](https://github.com/dinkuskit/host#webhooks-and-the-schedule) |

### Check a test order

1. Use a Stripe test key or choose **Test** with Authorize.net sandbox keys.
   Check that **Payment settings** says **test mode**. On the
   [deployed starter](https://github.com/dinkuskit/template-store/blob/main/starter/docs/DEPLOY.md#take-payments),
   open `/_emdash/api/dinkus/health` as an Administrator. `checkoutOpen: true`
   means checkout is open, not that a payment has gone through.
2. Pay once with the provider's test card. Match the amount at the provider to
   the paid test order in Commerce. If the provider shows a payment but the
   order is missing, don't pay again. Check webhook deliveries and the Worker's
   one-minute schedule.
3. To check later updates, refund the test payment at Stripe or void the
   captured payment at Authorize.net **before it settles**. Before disconnecting,
   open the same order in Commerce and check its payment status, not its
   fulfillment status.

A December 2026 check on a deployed Worker with D1 (Payments `0.7.0`, Commerce
`0.10.0`, `@dinkuskit/host` `0.1.0`, EmDash `1.8.0`) found one paid test order
per provider. Commerce then showed **Refunded** for Stripe and **Voided** for
Authorize.net. Authorize.net reported both notices delivered. The Stripe result
doesn't isolate webhook delivery from the schedule. These were provider-side
reversals, not calls to `settlement/reverse` or tests of live payments.

## The hosted service

> **Plugins up to v0.6.1 only.** Everything below is DinkusKit's own hosted
> service, for stores on those plugins and the [playground](playground-tenant.md).
> Later plugins never contact it, and no owner deploys it. The integration guide
> [compares the two setups](guide.md#own-keys-or-a-connected-account).

The production Worker is `dinkus-payments` in Cloudflare account
`cddb32366789cab1bdf4c25584dc1920`. Its custom domain is
`https://payments.dinkuskit.com`. The checked-in local configuration remains
`wrangler.jsonc` and deploys the separate `dinkus-payments-local` Worker.

This configuration is Stripe TEST mode only. Authorize.net sandbox credentials
are intentionally deferred.

### Deploy

Use the pinned Node version from `.nvmrc` and authenticate Wrangler to the
account out of band. Never put credentials in this repository:

```sh
npx wrangler login
npx wrangler secret put STRIPE_API_KEY --config wrangler.production.jsonc
# paste an sk_test_... value only when Wrangler prompts
npx wrangler secret put STRIPE_WEBHOOK_SECRET --config wrangler.production.jsonc
# paste the whsec_... value only when Wrangler prompts
npx wrangler deploy --config wrangler.production.jsonc
```

`STRIPE_API_KEY` must be a Stripe test secret key beginning with `sk_test_`.
`STRIPE_WEBHOOK_SECRET` must be the signing secret for the webhook below.
Secrets are owner-managed with `wrangler secret put`; neither value belongs in
vars, shell history, logs, or committed files.

The production non-secret values are in
`wrangler.production.jsonc`. The account identity contract is:

- issuer: `https://dinkuskit.com/account`
- audience: `dinkus-payments`
- JWKS: `https://dinkuskit.com/account/.well-known/jwks.json`

The onboarding return values currently land on `https://dinkuskit.com/account`.
Checkout returns go to each store's own pages: after paying,
`https://<store>/checkout/success?session_id={CHECKOUT_SESSION_ID}` (Authorize.net
returns to `https://<store>/checkout/success`), and after cancelling,
`https://<store>/checkout`. `<store>` is the web address DinkusKit.com checked when
the store connected and signs into the store's pass as `site_origin`; nothing in
a request can change it. A pass without it cannot start a checkout
(`409 store_origin_missing`), so DinkusKit.com must be deployed with that claim
before this Worker.

### Stripe webhook (event destination)

Store checkouts run on each store's connected account, so Stripe tells Payments
about a payment only through an event destination that listens to connected
accounts. Create it in the Stripe Dashboard under **Workbench > Webhooks**,
**Add destination**, with these settings:

- **Environment:** the same Stripe environment that issued `STRIPE_API_KEY`.
  Today that key belongs to a Stripe **Sandbox**, not to the account's
  **Test mode**, so switch to that Sandbox before adding the destination.
- **Events from:** **Connected accounts**.
- **Payload style:** **Snapshot**.
- **API version:** `2026-08-26.dahlia`, the version Payments pins for Checkout
  Sessions (`LEGACY_STRIPE_API_VERSION` in `src/stripe/onboarding.ts`).
- **Events:** only `checkout.session.completed`.
- **Endpoint URL:** this exact address:

```text
https://payments.dinkuskit.com/v1/webhooks/stripe
```

Then put the new destination's signing secret (it starts with `whsec_`) in
`STRIPE_WEBHOOK_SECRET` with `wrangler secret put` as shown above, and turn off
any older destination for the same URL so only one secret is in play.

Two settings fail silently, with no error anywhere:

- **Wrong environment.** A Sandbox has its own events and webhooks, separate
  from Test mode. A destination made in Test mode never hears a checkout that
  ran in the Sandbox, and the reverse is also true. Stripe shows no failed
  delivery because it never attempts one.
- **"Your account" instead of "Connected accounts".** A checkout on a store's
  connected account is that account's event, so a destination listening to
  your own account never receives it. Payments also refuses any event without
  the signed `account` field.

When the setup is right, the next paid TEST order turns the setup page's
**Place a test order** step to **Complete**. If it stays on "Waiting for
Stripe's payment notice", check the destination's event deliveries in the
same environment: no deliveries means one of the two settings above; HTTP 400
`invalid_signature` means `STRIPE_WEBHOOK_SECRET` does not match this
destination.

The Worker verifies the raw signature, TEST mode, connected account, site and
attempt metadata before queuing reconciliation. A webhook never marks an
order paid by itself. Commerce settles a payment whose shopper never returns
to the store only from these notices, so a store must not take real orders
until this destination works.

Payments reads only the event's `id`, `livemode` and `account`, and the
Checkout Session's `object`, `id`, `livemode` and `metadata`, so a destination left on a newer
or preview API version keeps working today. Move it to `2026-08-26.dahlia`
the next time anyone edits it, so a future Stripe version change cannot alter
those fields under Payments.

**Going live**, once the hosted service supports live mode, needs its own destination: the same settings in live mode
(Connected accounts, `checkout.session.completed`, the URL above) with its own
signing secret in the live Worker's `STRIPE_WEBHOOK_SECRET`. A TEST
destination or secret never carries live events.

### Post-deploy checks

The unauthenticated health route is:

```text
GET https://payments.dinkuskit.com/health
```

It should return HTTP 200 with `{"status":"ok","mode":"test"}`. The setup page of
plugins up to v0.6.1 reads the authenticated status route:

```text
GET https://payments.dinkuskit.com/v1/status
Authorization: Bearer <short-lived DinkusKit payments:admin JWT>
X-Dinkus-Site: <server-issued-site-id>
```

Without those headers, HTTP 401 is expected. Those plugins supply the endpoint
from their server-owned production configuration; they do not accept a browser
or site-provided endpoint. The request is server-to-server, so CORS is not
needed or enabled. Confirm an owner session reaches the status route and
receives a valid `{ state, mode: "test" }` response. A configured but
temporarily unavailable provider should be reported as a status/checking
state, not treated as ready.

Once a store has a provider-confirmed paid TEST checkout, the status response
adds `testOrder` ([test order check](test-order-check.md)). Plugins from v0.2.9 to
v0.6.1 read it; an older one rejects the unknown field and shows "Checking
Payments setup".

Do not register `/health` or `/v1/status` as Stripe webhook URLs. Do not
deploy live keys, live mode, Authorize.net keys, or coupon changes.
