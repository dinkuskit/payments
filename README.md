# DinkusKit Payments

DinkusKit Payments is the open-source payment-provider plugin for EmDash
commerce sites. It gives DinkusKit Commerce one server-owned processor
connection while keeping processor APIs, webhook verification, and release
churn outside Commerce core.

## Kit direction and accepted standalone work

The organization [vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
and [scope and planning](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md)
set the direction of independently useful tools.

**Merchant-owned keys are the default.** The plugin takes the store's own Stripe
key or Authorize.net keys and talks straight to that provider. It needs no
`*.dinkuskit.com` host to set up, pay, refund or reconcile: its allowed hosts are
`api.stripe.com`, `api.authorize.net` and `apitest.authorize.net`. It does all its
work inside the store, so there is no Payments server to deploy
([deployment](docs/DEPLOY.md)). Hosted Connect was removed from the plugin after
v0.6.1. The owner approved this by reopening `payments-standalone-direction-042`
on December 22, 2026 ([charter](docs/CHARTER.md#product-boundary)).

The same decision keeps Commerce optional: a small Sales list and Buy button when
Commerce is absent, off whenever it is connected. That part is **not built**.

The hosted service stays in this repository for stores on v0.6.1 or older. Its
[business country](docs/business-country.md) choice and its Stripe setup apply to
those stores only. Research on attaching existing Stripe accounts through Connect
is in [issue #89](https://github.com/dinkuskit/payments/issues/89) and
[PR #90](https://github.com/dinkuskit/payments/pull/90); with own keys the
question does not come up.

## Status

The plugin keeps the store's keys encrypted, sets up the provider's webhook, and
gives the store's own code private `settlement/*` routes: start a checkout, check
it, pass on a webhook, refund or void, run the schedule, and acknowledge. The store
hands Commerce signed evidence of what the provider confirmed
([Direct Stripe](docs/direct-stripe.md),
[Direct Authorize.net](docs/direct-authorize-net.md)).

This is built and tested against stand-ins for both providers, through EmDash's
real sandbox and middleware on a local database. No payment has been made with it
yet on a deployed Worker, on production D1 or with a real Stripe or Authorize.net
account. On its `main` branch the
[DinkusKit store template](https://github.com/dinkuskit/template-store/tree/main/packages/host)
calls the routes for checkout, webhooks and the schedule; no released store does
yet. The hosted service is limited to test mode. Deployment and live payment
traffic remain separate human approval gates.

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
when a checkout was paid twice or a refund didn't reach the shopper. A store that
used Connect up to v0.6.1 saves its own keys there; its old encrypted session stays
in the database, unread.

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
will own server-side processor selection, Stripe transport, webhook
verification, and normalized provider outcomes. Inventory, shipping,
storefront UI, and secret storage remain outside this repository.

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

## Command-line client

`dinkus-payments` is a dependency-free command-line client for the hosted
Payments API, so it works only with stores on plugins up to v0.6.1. It reads a
site's connection status, starts or resumes provider onboarding behind a dry run
and typed confirmation, shows stored bindings, looks up checkout outcomes, and
lists pending payment wakes. It does not
acknowledge wakes or create checkout sessions. The interface is locked for the
scaffold slice (GrillTrack `payments-cli-scaffold-032`); see
[the CLI specification](docs/CLI-SPEC.md).

```bash
# DINKUS_PAYMENTS_TOKEN must already hold a site token from your secret
# manager. It is never accepted as a flag or config value.
node bin/dinkus-payments.mjs --endpoint https://payments.example.invalid \
  --site site_demo status
```

## Authorize.net sandbox proof

The credential-gated proof runs on Node 24.22.0 from `.nvmrc`:

```bash
npm ci
node --import tsx scripts/authorize-net-sandbox-proof.mjs --run
```

See [the Authorize.net adapter proof notes](docs/authorize-net.md) for the
required environment variables and the mock-versus-sandbox boundary. Without
`--run`, the script reports a dry run and exits without contacting the sandbox.
