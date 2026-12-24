# Documentation

- [Charter](CHARTER.md): ownership, provider topology, demo limits, and initial
  delivery boundary.
- [Feature map](../FEATURE_MAP.md): planned feature ownership and exclusions.
- [Releasing](RELEASING.md): beta and stable release flow, promotion gates, and
  required secrets/variables.

## For a store

- [Deployment](DEPLOY.md): what a store on its owner's own Cloudflare account
  needs. There is no Payments server to deploy.
- [Direct Stripe](direct-stripe.md): the store's own key, its automatic webhook,
  the private `settlement/*` routes for the store's code, the schedule
  (`settlement/reconcile`), and their limits.
- [Direct Authorize.net](direct-authorize-net.md): the store's own keys, the pay
  page the store renders, voids and refunds, what the schedule reads, and what a
  sandbox run must check.
- [Route authentication](route-auth.md): exact installed Registry and hosted paths,
  signature and scoped authorization. The plugin has no public route.

## The hosted service

It serves only stores on plugins up to v0.6.1 and the
[playground](playground-tenant.md).

- [Its deployment](DEPLOY.md#the-hosted-service): non-secret Cloudflare Worker
  settings and Stripe webhook event destination setup.
- [Hosted connections](hosted-connections.md): its API contract and tests.
- [Checkout sessions](checkout-sessions.md): Commerce port fixture, durable
  Stripe session mapping, webhook wake rules, and feasibility limits.
- [Existing Stripe account scope](existing-stripe-account-scope.md): research
  on attaching an existing Stripe account through Connect OAuth, not adopted;
  owners who already have Stripe reuse their details through Stripe's networked
  onboarding instead (`payments-existing-stripe-account-046`).
- [Store TEST readiness](store-test-readiness.md): approved two-provider launch
  qualification and mandatory per-store TEST-purchase agreement.
- [Payment setup decision](payment-setup-decision.md): approved one-screen flow,
  independent connection and TEST-order checks, research, and remaining design.
- [Test order check](test-order-check.md): when **Place a test order** completes,
  the `testOrder` status field, and its limits.
- [Registry setup and proof](registry-status.md): hosted Connect in plugins up to
  v0.6.1, and its local installation proof.
- [CLI specification](CLI-SPEC.md): `dinkus-payments` command-line client for
  the hosted API, its output contract, non-goals, and locked decisions.
