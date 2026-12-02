# Self-hosting: run the Payments Worker on your own Cloudflare account

This guide runs the exact Workers code in this repository on your own
Cloudflare account, with your own sign-in service and your own merchant
accounts. You are the operator: you create the Cloudflare Worker, you hold
the secret keys, and you register the webhook addresses with your payment
provider. Nothing here needs a DinkusKit account or a DinkusKit key.

The hosted service (`payments.dinkuskit.com`) is a separate deployment of
the same code. Self-hosting does not change it, and the hosted deployment
never reads these settings.

## What you need first

- A Cloudflare account, and the Node.js version in `.nvmrc`.
- Stripe **test** credentials (keys that start with `sk_test_`), or an
  Authorize.net sandbox account. You only need the provider you will use.
- A sign-in service ("pass service") that can issue signed store passes.
  Payments only accepts passes from the one issuer you configure below;
  it never trusts an address sent in a request.

## Step 1: Take the code

```sh
git clone https://github.com/dinkuskit/payments.git
cd payments
npm ci
npx wrangler login
```

## Step 2: Make your Worker config

Copy the template and fill in your own values:

```sh
cp wrangler.selfhost.jsonc wrangler.selfhost.local.jsonc
```

Edit `wrangler.selfhost.local.jsonc`:

- `ACCOUNT_ISSUER`, `ACCOUNT_AUDIENCE`, `ACCOUNT_JWKS_URL`: your pass
  service's identity. The issuer and the JWKS address must both start with
  `https://`, with no logging-in names and no `#` fragment in them. Any
  other value makes the Worker answer `503 invalid_identity_configuration`
  and accept no passes, which is the safe failure.
- `STRIPE_DIRECT_MODE`: keep it `"true"` when your Stripe secret key is
  your own merchant key (the "I already have Stripe" arrangement). There is
  then no Connect platform and no `ONBOARDING_RETURN_URL` needed. Any other
  value keeps the hosted Connect behavior, which requires those two URLs.
- `PAYMENT_PROVIDER`: `"stripe"` or `"authorize_net"`, matching the keys
  you will add below.

Never commit `wrangler.selfhost.local.jsonc` with secrets in it, and never
put secret keys in `vars`: keys go in as Worker secrets (Step 3).

## Step 3: Add your secret keys

Each command asks you to paste the value once. Use only test keys:

```sh
# Stripe (test key, starts with sk_test_):
npx wrangler secret put STRIPE_API_KEY --config wrangler.selfhost.local.jsonc
# The signing secret of the webhook you register in Step 6 (starts with whsec_):
npx wrangler secret put STRIPE_WEBHOOK_SECRET --config wrangler.selfhost.local.jsonc

# Authorize.net (only if you chose authorize_net):
npx wrangler secret put AUTHORIZE_NET_API_LOGIN_ID --config wrangler.selfhost.local.jsonc
npx wrangler secret put AUTHORIZE_NET_TRANSACTION_KEY --config wrangler.selfhost.local.jsonc
npx wrangler secret put AUTHORIZE_NET_SIGNATURE_KEY --config wrangler.selfhost.local.jsonc
```

## Step 4: Deploy

```sh
npx wrangler deploy --config wrangler.selfhost.local.jsonc
```

Then give the Worker a web address of your own (for example, a custom domain
in your Cloudflare account) and note it down, for example
`https://payments.example.com`. Check it answers:

```sh
curl https://payments.example.com/health
```

You should see `{"status":"ok","mode":"test"}`. This works even before the
other settings are complete, so it only proves the Worker is running.

## Step 5: Your pass service (sign-in)

Every protected route needs a pass from your configured issuer. A pass is a
signed token carrying:

- `iss`: exactly your `ACCOUNT_ISSUER`
- `aud`: exactly your `ACCOUNT_AUDIENCE`
- `sub`: the store owner's id at your service
- `iat`, `exp`: issued-at and expiry (passes older than one hour are refused)
- `site_id`: the store's id (letters, digits, `-` and `_`, up to 200 chars)
- `scope`: `payments:admin` (setting up the store) and/or
  `payments:checkout` (paying in the store)
- `site_origin`: the store's own web address (for example
  `https://shop.example.com` with no path). Without it, a checkout cannot
  start.

Your private signing key stays with you; the matching public keys must be
published at `ACCOUNT_JWKS_URL`. Payments checks the signature, issuer,
audience, expiry, site, and scope on every request, and binds the store to
the issuer it was configured with. A pass from the hosted DinkusKit issuer,
or from any other issuer, is refused.

## Step 6: Register the webhook addresses

**Stripe** (direct mode: your own account, not connected accounts). In the
Stripe Dashboard, in the same environment as your secret key (Sandbox for
`sk_test_` keys):

- **Workbench > Webhooks > Add destination**
- **Events from:** **Your account** (in the hosted Connect setup this is
  "Connected accounts"; in the self-hosted direct setup it is "Your account",
  because the events are on your own account)
- **Payload style:** Snapshot; **API version:** `2026-08-26.dahlia`
- **Events:** `checkout.session.completed` only
- **Endpoint URL:** exactly

  `https://payments.example.com/v1/webhooks/stripe`

Then put that destination's signing secret in `STRIPE_WEBHOOK_SECRET`
(Step 3) and turn off any older destination for the same address. A webhook
only wakes a later check; it never marks an order paid by itself.

**Authorize.net** (only if you chose `authorize_net`). Tell Authorize.net to
send notifications to exactly:

`https://payments.example.com/v1/webhooks/authorize-net/<siteId>`

where `<siteId>` is the store's site id from its pass, and sign those
notifications with `AUTHORIZE_NET_SIGNATURE_KEY`.

## Step 7: Connect and test

From your store's server, call the Worker with the owner's pass:

```sh
curl -X POST https://payments.example.com/v1/connect \
  -H "Authorization: Bearer <payments:admin pass>" \
  -H "X-Dinkus-Site: <siteId>"
```

With a direct Stripe key this binds the account your key belongs to and
answers `{"state":"ready","mode":"test"}`. Asking
`GET /v1/connect/provider-identity` always fails closed with
`diagnostic_unavailable` in direct mode, because that check only exists for
the Connect platform.

Place a test checkout as usual, pay with the Stripe test card
`4242 4242 4242 4242`, and confirm the checkout completes and the payment
notice reaches the store. If no notice arrives, check the destination's
deliveries in the Stripe Dashboard: a destination made in Test mode while
your key is from Sandbox (or the reverse) receives nothing, with no error
anywhere.

## What changes, and what does not

In direct mode the Worker never creates a Stripe Connect account and never
calls Connect onboarding. The hosted deployment is untouched: with
`STRIPE_DIRECT_MODE` unset or not exactly `"true"`, connection, checkout,
webhooks, and the provider-identity check behave exactly as before.
