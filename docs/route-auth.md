# Payments route authentication

## Registry plugin: one exact public proof route

EmDash 1.2 supports `public: boolean` plus `permission`; it has no `admin`
classification field. Every Payments plugin route must explicitly declare
`public`. Private routes also declare a permission. The current routes for the
stable (`dinkus-payments`, `r_3brsc2on3bu673rn`) and beta (`dinkus-payments-beta`,
`r_sffx6l4z6mpqliki`) Registry packages are:

| Package | Method | Installed Registry path | Access | EmDash authorization |
| --- | --- | --- | --- | --- |
| `dinkus-payments` | POST | `/_emdash/api/plugins/r_3brsc2on3bu673rn/admin` | Keep protected | `public: false`, `plugins:manage` |
| `dinkus-payments` | GET | `/_emdash/api/plugins/r_3brsc2on3bu673rn/store-proof` | Exact public exception for ownership proof | `public: true`, redacted short-lived receipt |
| `dinkus-payments-beta` | POST | `/_emdash/api/plugins/r_sffx6l4z6mpqliki/admin` | Keep protected | `public: false`, `plugins:manage` |
| `dinkus-payments-beta` | GET | `/_emdash/api/plugins/r_sffx6l4z6mpqliki/store-proof` | Exact public exception for ownership proof | `public: true`, redacted short-lived receipt |

Both packages also have five private POST routes for the store's own server code:
`settlement/start`, `settlement/verify`, `settlement/webhook`,
`settlement/reverse` and `settlement/ack` (`public: false`, `plugins:manage`).
EmDash turns away anonymous callers, other roles and narrower API tokens. The
first line of each route then refuses every signed-in person as well, an
Administrator or their API token included, so only an in-process call gets
through. Never list them as public: Stripe calls the store's own
`/webhooks/payments/stripe` page, which passes the raw bytes on
([Direct Stripe](direct-stripe.md), [Direct Authorize.net](direct-authorize-net.md)).

`src/registry/manifest.ts` exports `registryRouteManifest` (for stable
`r_3brsc2on3bu673rn`) and `betaRegistryRouteManifest` (for beta
`r_sffx6l4z6mpqliki`), derived from the same route object as `src/plugin.ts`.
Its `publicRoutes` contains only `/_emdash/api/plugins/r_3brsc2on3bu673rn/store-proof`
(and `/_emdash/api/plugins/r_sffx6l4z6mpqliki/store-proof` for the beta manifest).
If an operator separately authorizes Access configuration, only that exact GET
route may bypass it for website ownership verification. Keep the admin route and
callbacks `/_emdash/admin/plugins/r_3brsc2on3bu673rn/status` and
`/_emdash/admin/plugins/r_sffx6l4z6mpqliki/status` protected. Never add a
plugin-wide or `/_emdash/api/plugins/*` bypass. Checkout does not change this
boundary; there is no public Registry shopper or webhook route.

The publisher DID in `emdash-plugin.jsonc` (`did:plc:ekk4pjmkh3k3ql2kfoex3qt4`)
and slugs `dinkus-payments` (stable) and `dinkus-payments-beta` (beta) derive the
opaque Registry installation IDs `r_3brsc2on3bu673rn` and `r_sffx6l4z6mpqliki`
above. EmDash's `makeRegistryPluginId` uses
`r_` plus the first 16 lowercase base32 characters of SHA-256 over
`publisherDid + "\n" + slug`. The test uses the pinned framework implementation
and checks the package metadata. A changed publisher or slug requires a fresh
manifest and installed-state check. The ID identifies a package; it does not
prove that the package is installed on a site.

The shared-store Registry client resolves the active installed identity
(`r_3brsc2on3bu673rn` for stable or `r_sffx6l4z6mpqliki` for beta) for its
callback and proof paths. Unknown or untrusted plugin IDs do not
satisfy this client contract. The package publisher/slug identities are single-sourced
in `src/registry/identity.ts`, verified against pinned EmDash derivation and
package metadata. The website must register the same exact paths for both stable
and beta plugin IDs. Read the actual `_plugin_state.plugin_id`,
`registry_publisher_did` and `registry_slug` before applying a site's route configuration.

EmDash's production dispatcher checks user permission, admin token scope and
session CSRF before invoking private handlers, independently of Access.
The production public-only dispatcher refuses private routes. The regression
suite rejects absent declarations and bare handlers, checks the actual built
route metadata, and exercises anonymous and insufficient-role denials.

## Hosted service: separate origin and authentication

These are hosted Worker routes, **not** `/_emdash/api/plugins/...` routes.
`src/hosted/manifest.ts` drives dispatch methods and JWT scopes. Browser input
cannot choose a provider or supply an authoritative quote; only the scoped
Commerce service is admitted to checkout operations.

| Method | Hosted path | Authentication |
| --- | --- | --- |
| POST | `/v1/connect` | `payments:admin` JWT; optional body `{"country":"XX"}` from the business-country list, nothing else |
| GET | `/v1/connect/diagnostics` | `payments:admin` JWT; authenticated site and stored owner must match |
| GET | `/v1/connect/provider-identity` | `payments:admin` JWT; stored owner/site and deployment operator account/site allowlist; TEST configuration only |
| GET | `/v1/status` | `payments:admin` JWT; optional header `X-Dinkus-Payments-Include: business-country` |
| GET | `/v1/checkout-binding` | `payments:checkout` JWT |
| GET | `/v1/existing-binding` | `payments:checkout` JWT |
| POST | `/v1/checkout/session` | `payments:checkout` JWT |
| POST | `/v1/checkout/lookup` | `payments:checkout` JWT |
| GET | `/v1/checkout/wakes` | `payments:checkout` JWT; optional `cursor` and `X-Dinkus-Payments-Include: wake-page` |
| POST | `/v1/checkout/wakes/ack` | `payments:checkout` JWT |
| POST | `/v1/webhooks/stripe` | Stripe raw-byte signature |
| POST | `/v1/webhooks/authorize-net/{siteId}` | Authorize.net raw-byte HMAC-SHA512 |
| GET | `/v1/pay/authorize-net/{siteId}/{sessionId}` | Public shopper page; the unguessable session segment must match the stored checkout; no query or body |

`GET /v1/connect/diagnostics` rejects body bytes and query parameters. It reads
local connection state without provider calls or state writes, using the existing
JWT/site checks and stored-owner boundary. Its sanitized response contains
`state`, `mode`, `processorAccountPresent`, `evidence`, and an optional
`lastFailure` with only a closed category, allowlisted HTTP status and timestamp.
It returns no identifiers, raw provider data or URLs. Diagnostics are separate
from the `/v1/status` response.

`GET /v1/checkout/wakes` stays a JSON array of the first page unless the caller
sends `X-Dinkus-Payments-Include: wake-page` or a `cursor`. Either one returns
`{ wakes, hasMore, nextCursor }` and does not acknowledge rows. A malformed
cursor is `400` before wake storage is read.

`GET /v1/status` adds `businessCountry` only when the request carries
`X-Dinkus-Payments-Include: business-country` and the server-selected provider
is Stripe: the saved code, or `null` while none is saved. Released plugins
decode status strictly and never send the header, so their response is
unchanged.

The last two routes are public ingress with provider authentication, not
anonymous trust. `hostedPublicRouteManifest(siteId)` emits the two concrete
paths for the server-owned site ID, with method and signature requirement.
The `{siteId}` row above is explanatory: never copy a placeholder or wildcard
into Access. The helper accepts an unambiguous ASCII alphanumeric/underscore/
hyphen site segment; other identifiers require explicit path qualification.
Apply any approved hosted-origin rule separately from a store's Registry
bypass list. This change configures neither origin nor Access.

The Authorize.net pay page is also public, but each checkout has its own path,
so `hostedPublicRouteManifest` cannot list it. If Access ever fronts the hosted
origin, the `/v1/pay/authorize-net/` prefix must stay reachable without a
sign-in, because a shopper's browser opens it.

Webhooks validate original bytes and signed identity before durable effects.
A verified notification only queues reconciliation (Authorize.net can also
record the transaction reference). It never establishes paid state. Payments'
authoritative provider lookup returns normalized outcomes; Commerce owns the
reconciliation decision, attempts, orders and receipts. Stripe requires Session
and PaymentIntent evidence; Authorize.net uses `getTransactionDetails` and
checks store/attempt identity and amounts. Provider selection stays server-owned
with no cross-provider fallback.

## Installation qualification

The route repair was exercised through EmDash 1.2.0's actual Registry installer
with its upstream synthetic authoritative-record fixture. The installer checked
the official artifact checksum, archive, package identity, declared access and
public-route consent, then persisted the derived ID, publisher DID and slug.
The real local website consent returned to the hashed callback and fetched the
hashed public proof route; the installed plugin exchanged the token and checked
Payments status. See the shared-store consumer proof for hashes and limits.

This is local installer and consumer proof, not live signed PDS publication or
production DNS/Access qualification. The older seeded harness covers only
post-install sandbox behavior. A sandbox purchase still needs a verified
store/provider binding, Commerce checkout/wake/reconciliation integration and
an explicitly authorized test provider. Processor setup, Commerce integration
and live service configuration remain outside this consent/status consumer.

The optional provider-identity route is an explicit action and is unavailable
without the deployment operator allowlist and expected platform identity.
It never accepts a caller-selected target. See [provider identity diagnostic](provider-identity-diagnostic.md)
for the normalized response, no-retry contract and separate deployment gate.
