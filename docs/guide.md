# Payments integration and development

[Back to Payments](../README.md)

[Own keys or a connected account](#own-keys-or-a-connected-account) ·
[EmDash compatibility](#emdash-compatibility) ·
[Status](#status) ·
[Install and usage](#install-and-usage) ·
[Amount terminology](#amount-terminology) ·
[Ownership](#ownership) ·
[Standalone experiment](#standalone-experiment) ·
[Development](#development) ·
[Local verification](#local-verification) ·
[Releasing](#releasing) ·
[Legacy CLI](#command-line-client-source-repository-legacy-v061-only) ·
[Authorize.net sandbox proof](#authorizenet-sandbox-proof)

## Own keys or a connected account

The plugin's version decides which of the two a store uses; there is no setting for
it. Hosted Connect was removed from the plugin after v0.6.1.

| | Own keys | Connected account (hosted Connect) |
| --- | --- | --- |
| Plugin version | After v0.6.1 | Up to v0.6.1 |
| Provider | Stripe or Authorize.net, one at a time | Stripe |
| Provider account | The owner's own | A new Stripe account, also the owner's, connected to DinkusKit's Stripe platform |
| Setup | The owner pastes one Stripe key or three Authorize.net keys | The owner connects the store through DinkusKit.com, then finishes Stripe's hosted setup |
| Who calls the provider | The plugin, inside the store | DinkusKit's hosted service |
| Hosts the plugin may contact | `api.stripe.com`, `api.authorize.net`, `apitest.authorize.net` | `dinkuskit.com`, `payments.dinkuskit.com` |
| Provider's webhook goes to | The store | The hosted service |
| Mode | Test or live. [Deployed checks](#status) used test mode only | Test only |
| DinkusKit Commerce | Needs a version newer than v0.9.0 | Up to v0.9.0, Commerce starts checkout through the hosted service |

With own keys, no `*.dinkuskit.com` host is needed to set up, pay, refund or
reconcile, and there is no Payments server to deploy. A saved key does nothing at
checkout until the store's own code calls the plugin's private `settlement/*` routes.
That code also has to run the schedule every minute. [Deployment](DEPLOY.md)
lists what a store needs.

A store that used Connect saves its own keys after it updates; its old encrypted
session stays in the database, unread. Read
[what to do before the update](website/reference/payments.md#if-you-used-dinkuskit-connect-before).

The hosted service stays in this repository for stores on v0.6.1 or older. Its
[business country](business-country.md) choice and its Stripe setup apply to
those stores only. Research on attaching existing Stripe accounts through Connect
is in [issue #89](https://github.com/dinkuskit/payments/issues/89) and
[PR #90](https://github.com/dinkuskit/payments/pull/90); with own keys the
question does not come up.

## EmDash compatibility

The plugin is built and tested on EmDash `1.8.0`; v0.6.1, the last version with
Connect, was on `1.7.1`. [package.json](../package.json) pins EmDash together with its
Cloudflare adapter (`1.8.0`), plugin CLI (`0.13.9`) and plugin test kit (`0.2.16`),
and [.nvmrc](../.nvmrc) pins Node `24.22.0`.

- `npm run test:plugin-runtime` runs the built plugin in EmDash's sandbox, including
  the update of a v0.6.1 store that used Connect.
- The same built plugin also passes those tests on EmDash `1.5.0`, `1.6.0` and
  `1.7.1` (checked December 24, 2026). CI runs only the pinned version.
- The plugin declares no minimum EmDash version, so EmDash will install it on older
  ones too. None below `1.5.0` has been tested with own keys.
- By default EmDash ends a plugin request at its 31st settings, storage or network
  call, or after 30 seconds. The tests keep every `settlement/*` route within 30 calls.

## Status

The plugin keeps the store's keys encrypted, sets up the provider's webhook, and
gives the store's own code private `settlement/*` routes: start a checkout, check
it, pass on a webhook, refund or void, run the schedule, and acknowledge. The store
hands Commerce signed evidence of what the provider confirmed
([Direct Stripe](direct-stripe.md),
[Direct Authorize.net](direct-authorize-net.md)).

Automated tests use provider stand-ins with EmDash's sandbox and middleware on a
local database. Separately, a [deployed store check](DEPLOY.md#check-a-test-order)
with Payments v0.7.0 on Cloudflare Workers and D1 confirmed a Stripe test payment
and refund, then an Authorize.net sandbox payment and void. Neither used live cards.
The [Host setup](https://github.com/dinkuskit/host#use-it) connects checkout
to the plugin and handles [webhooks and the schedule](https://github.com/dinkuskit/host#webhooks-and-the-schedule).
The direct plugin supports test and live credentials. The legacy hosted
service used through v0.6.1 supports test mode only. Obtain separate approval
before deploying or processing live payments.

The demo supports these configurations.

- Each store has one active provider, Stripe or Authorize.net.
- Checkout uses USD with no currency conversion.
- The store can't choose a different provider per checkout or switch
  providers automatically.

Future payment adapters can implement the same Commerce contract.

## Install and usage

Most EmDash stores install `dinkus-payments` directly from the EmDash Plugin
Registry. For local development, testing, or programmatic plugin registration,
install the npm package alongside `emdash`:

```bash
npm install @dinkuskit/payments
```

Pass the default-exported descriptor directly into EmDash's `plugins` or
`sandboxed` array:

```ts
import payments from "@dinkuskit/payments";

// Descriptor with entrypoint "@dinkuskit/payments/sandbox"
export const plugins = [payments];
```

The prebundled sandboxed plugin module is also exported at
`@dinkuskit/payments/sandbox` (typed as `SandboxedPlugin` from `emdash/plugin`),
which EmDash resolves automatically from the descriptor's `entrypoint`.

The same sandboxed Registry build serves hosted and self-hosted stores.
Native entries in site configuration or Astro routes are for development
and tests only.

**Store > Payment settings** opens on the two providers' keys. Once one is
connected it shows the account, the mode, how payment updates arrive, and an alert
when a checkout was paid twice or a refund didn't reach the shopper.

See [exact route authentication](route-auth.md).

## Amount terminology

- **Currency** identifies the unit, such as `USD`.
- **Money** is an exact amount in a currency, such as
  `{ currency: "USD", minor: "1200" }` for USD 12.00.
- **Price** is the product-facing use of a Money value.

Integer minor units prevent floating-point rounding from entering payment
contracts. The demo allowlist contains only `USD`, while the explicit currency
field keeps the stored shape extensible after the demo.

## Ownership

DinkusKit Commerce owns authoritative prices and totals, checkout orchestration,
payment-attempt state, orders, receipts, and the provider contract. Payments
owns server-side processor selection, Stripe and Authorize.net transport, webhook
verification, refunds, and signed evidence of what the provider confirmed.
Inventory, shipping, storefront UI, and secret storage remain outside this
repository.

See [the charter](CHARTER.md) for the complete boundary and
[hosted connections](hosted-connections.md) for the hosted service.

## Standalone experiment

Merchant-owned keys are the default ([charter](CHARTER.md#product-boundary)).
The standalone [experiment](../tests/standalone.test.mjs) exercises a Buy button
and Sales list for one fixed-price offer with both simulated providers.
The installed plugin still requires Commerce.

Run `node --import tsx --test tests/standalone.test.mjs` after installing
dependencies. The [internal helpers](../src/direct/standalone.ts) build the button
and a one-item payment request from a server-owned offer. The list shows gross
captures before refunds or disputes. An unverified payment never counts as a
sale. An unreadable capture for a paid attempt makes the list unavailable.

This test supplies the Commerce connection state, the offer and the IDs issued
for purchases. Before exposing either feature, the host must supply those facts
from trusted storage, check permissions and recheck Commerce on every request.
An unknown connection state disables both features. There is no standalone
route, checkout page or admin screen in this release.

## Development

```bash
npm ci
bin/verify-payments full
```

Under construction. MIT licensed.

## Local verification

Run `bin/verify-payments quick` during edits and `bin/verify-payments full` before
delivery. See [the project verification skill](../skills/payments-verification/SKILL.md)
for prerequisites, checks, and proof limits.

## Releasing

The [release workflow](../.github/workflows/release.yml) publishes to the
EmDash Registry first. A separate npm job mirrors the same version tag.
Check each channel for the version you need.

Every pull request declares its bump in `.changeset/` (`patch` for fixes,
`minor` for everything else during `0.x`, or `changeset --empty` for non-bumping
changes). Ordinary pushes to `main` do not cut betas or open a release PR:
operators run **Release** (`release.yml`) from `main` with `action: cut-beta` to
start `release/X.Y.Z` and its `vX.Y.Z-beta.N` tag, whose run publishes
`dinkus-payments-beta` and starts the `@running` journeys on the shared beta
store. `action: add-fix` copies a merged fix onto that branch as the next beta,
and `action: promote` turns a verified beta into a `ci: release vX.Y.Z` pull
request to `main`. Human merge of the `ci: release` PR is the only stable
publish path (`vX.Y.Z` tag on the release branch, GitHub Release, and delegated
`dinkus-payments` Registry publish). See [docs/RELEASING.md](RELEASING.md) for the
full release flow and required repository secrets/variables.

## Command-line client (source repository, legacy v0.6.1 only)

This repository also contains a dependency-free command-line client for the
legacy hosted Payments API, which works only with stores on plugins up to
v0.6.1. It is not shipped in the `@dinkuskit/payments` npm package; see
[the CLI specification](CLI-SPEC.md) in the source repository for usage.

## Authorize.net sandbox proof

Use the Node version from `.nvmrc`. The default command is a dry run.

```bash
npm ci
node --import tsx scripts/authorize-net-sandbox-proof.mjs
```

Only append `--run` with approval and sandbox credentials. That option
contacts the provider's sandbox.

See [the Authorize.net adapter proof notes](authorize-net.md) for the
required environment variables and the mock-versus-sandbox boundary. Without
`--run`, the script reports a dry run and exits without contacting the sandbox.
