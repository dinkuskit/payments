# One workshop sale without Commerce

This proof uses a test-only host and simulated providers. Nothing here enables
a live purchase. It covers the [internal helpers](../../src/direct/standalone.ts)
and the existing payment services. No public route, plugin permission, schema,
network host or package entry point changes.

## Reproduce

Use the Node version in `.nvmrc` and run the following in the repository root.

```sh
npm ci --ignore-scripts
node --import tsx --test tests/standalone.test.mjs
npm run test:plugin-runtime -- --project direct-ledger -t 'standalone Sales'
bin/verify-payments full
```

## What the tests check

[Provider tests](../../tests/standalone.test.mjs) pass one fixed USD 25 workshop
offer to Stripe and Authorize.net separately. Each uses the real direct service
with a local provider double and in-memory storage. The host supplies an
immutable offer revision and a purchase ID that survives retries.

- Repeating the same request leaves one attempt. Even after the simulated
  shopper pays, the list stays empty until reconciliation confirms the capture.
- A matching capture gives one gross sale, including when a post-capture
  chargeback or returned refund moves the attempt to `review` with its
  `paymentId` retained. Unconfirmed `review` attempts (`paymentId: null`) stay
  excluded. Repeated IDs do not duplicate it. A missing or conflicting capture
  on a paid or confirmed `review` attempt makes the list unavailable.
- A changed offer invalidates the old button. A connected or unknown Commerce
  state blocks a previously rendered button and the list. Live mode is disabled.

[The sandbox test](../../tests/direct-ledger-runtime.test.ts) uses a separate
ledger fixture, EmDash and local D1. It seeds an attempt and a capture separately
and checks that reading Sales leaves both records unchanged. It does not call a
provider. The fixture route belongs only to the test plugin.

## What remains

The installed plugin still needs a trustworthy way to tell whether Commerce is
connected, server-owned offers and purchase IDs, authorization, and a handoff
for outstanding payments on a change of ownership. The host must recheck the
binding and offer at submit time. The projection covers one bounded page of
gross captures. It cannot establish net proceeds, refunds or fulfillment.
