# DinkusKit Payments

DinkusKit Payments is the open-source payment-provider plugin for EmDash
commerce sites. It gives DinkusKit Commerce one server-owned processor
connection while keeping processor APIs, webhook verification, and release
churn outside Commerce core.

## Kit direction and accepted standalone work

The organization [vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
and [scope and planning](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md)
set the direction of independently useful tools.

**Merchant-owned keys are the default** ([charter](docs/CHARTER.md#product-boundary)).
The same decision keeps Commerce optional: a small Sales list and Buy button
when Commerce is absent, off whenever it is connected. The [standalone
experiment](tests/standalone.test.mjs) exercises one fixed-price offer with both
simulated providers. The installed plugin still requires Commerce.

Run `node --import tsx --test tests/standalone.test.mjs` after installing
dependencies. The [internal helpers](src/direct/standalone.ts) build the button
and a one-item payment request from a server-owned offer. The list shows gross
captures before refunds or disputes. An unverified payment never counts as a
sale. An unreadable capture for a paid attempt makes the list unavailable.

This test supplies the Commerce connection state, the offer and the IDs issued
for purchases. Before exposing either feature, the host must supply those facts
from trusted storage, check permissions and recheck Commerce on every request.
An unknown connection state disables both features. There is no standalone
route, checkout page or admin screen in this release.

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
That code also has to run the schedule every minute. [Deployment](docs/DEPLOY.md)
lists what a store needs.

A store that used Connect saves its own keys after it updates; its old encrypted
session stays in the database, unread. Read
[what to do before the update](docs/website/reference/payments.md#if-you-used-dinkuskit-connect-before).

The hosted service stays in this repository for stores on v0.6.1 or older. Its
[business country](docs/business-country.md) choice and its Stripe setup apply to
those stores only. Research on attaching existing Stripe accounts through Connect
is in [issue #89](https://github.com/dinkuskit/payments/issues/89) and
[PR #90](https://github.com/dinkuskit/payments/pull/90); with own keys the
question does not come up.

## EmDash compatibility

The plugin is built and tested on EmDash `1.8.0`; v0.6.1, the last version with
Connect, was on `1.7.1`. [package.json](package.json) pins EmDash together with its
Cloudflare adapter (`1.8.0`), plugin CLI (`0.13.9`) and plugin test kit (`0.2.16`),
and [.nvmrc](.nvmrc) pins Node `24.22.0`.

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
([Direct Stripe](docs/direct-stripe.md),
[Direct Authorize.net](docs/direct-authorize-net.md)).

Automated tests use provider stand-ins with EmDash's sandbox and middleware on a
local database. Separately, a [deployed store check](docs/DEPLOY.md#check-a-test-order)
with Payments v0.7.0 on Cloudflare Workers and D1 confirmed a Stripe test payment
and refund, then an Authorize.net sandbox payment and void. Neither used live cards.
[@dinkuskit/host](https://github.com/dinkuskit/host) calls the routes for
checkout, webhooks and the schedule. The hosted service is
limited to test mode. Deployment and live payment traffic remain separate human
approval gates.

The demo direction is deliberately narrow:

- one active payment provider per store;
- Stripe as the reference adapter and Authorize.net as the second approved
  adapter;
- USD as the only accepted demo currency;
- no automatic provider fallback or per-checkout provider selection;
- no currency conversion.

The plugin is adapter-ready rather than permanently Stripe-only. Future
processors may be added as isolated modules behind the same Commerce-owned
payment-provider contract. They do not require a second checkout model.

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

## Install type

See [what ships and where it runs](https://dinkuskit.com/docs/developers/contribute#what-ships-and-where-it-runs)
for the boundaries between Registry plugins, hosted services, the template,
the playground and developer-only test tools. Beta and stable plugin artifacts
do not include those developer preview controls.

DinkusKit plugins ship as EmDash Registry plugins: sandboxed and installed
from the plugin Registry, which is how most EmDash sites add plugins. The
Registry build is the supported product, and features are designed, tested and
documented for it first. One listing serves every store: there is no separate
self-hosted one. A native entry (code a site registers in its own configuration
or Astro routes) is a developer and test setup only. It may not
offer features the Registry build lacks, except temporary gaps listed here with
the work that closes them. The project owner set this rule on 2026-10-08.

**Store > Payment settings** opens on the two providers' keys. Once one is
connected it shows the account, the mode, how payment updates arrive, and an alert
when a checkout was paid twice or a refund didn't reach the shopper.

See [exact route authentication](docs/route-auth.md).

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

See [the charter](docs/CHARTER.md) for the complete boundary and
[hosted connections](docs/hosted-connections.md) for the hosted service.

## Development

```bash
npm ci
bin/verify-payments full
```

Under construction. MIT licensed.

## Local verification

Run `bin/verify-payments quick` during edits and `bin/verify-payments full` before
delivery. See [the project verification skill](skills/payments-verification/SKILL.md)
for prerequisites, checks, and proof limits.

## Releasing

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
`dinkus-payments` Registry publish). See [docs/RELEASING.md](docs/RELEASING.md) for the
full release flow and required repository secrets/variables.

## Command-line client (source repository, legacy v0.6.1 only)

This repository also contains a dependency-free command-line client for the
legacy hosted Payments API, which works only with stores on plugins up to
v0.6.1. It is not shipped in the `@dinkuskit/payments` npm package; see
[the CLI specification](docs/CLI-SPEC.md) in the source repository for usage.

## Authorize.net sandbox proof

The credential-gated proof runs on Node 24.22.0 from `.nvmrc`:

```bash
npm ci
node --import tsx scripts/authorize-net-sandbox-proof.mjs --run
```

See [the Authorize.net adapter proof notes](docs/authorize-net.md) for the
required environment variables and the mock-versus-sandbox boundary. Without
`--run`, the script reports a dry run and exits without contacting the sandbox.
