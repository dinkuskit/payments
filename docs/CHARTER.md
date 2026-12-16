# DinkusKit Payments Charter

## Public clean-room origin

DinkusKit Payments starts public with a new, independent Git history. Prior
private implementations may inform bounded behavior research, but their
history, artifacts, credentials, configuration, and files are not imported.
Useful behavior is reconstructed one inspected slice at a time with fresh tests
and public proof.

## Product boundary

DinkusKit Payments is the reusable processor-integration layer for DinkusKit
Commerce:

- one server-owned active payment-provider selection per store;
- provider discovery, compatibility, capabilities, and health;
- isolated processor adapters;
- idempotent processor calls using Commerce-owned attempt identities;
- webhook authenticity verification and normalized provider events;
- provider references and typed, fail-closed outcomes returned to Commerce.

DinkusKit Commerce remains authoritative for product prices, sellability,
currency policy, cart contents, checkout snapshots and totals, payment-attempt
state, orders, receipts, and reconciliation orchestration. Payments consumes
the Commerce-owned provider contract; it does not create a competing checkout
or order model.

Commerce is optional (decision `payments-standalone-direction-042`, locked
2026-10-25, not yet built): on an EmDash site without Commerce, Payments may
keep a small Sales list and a Buy button, both switched off whenever Commerce
is connected, so a store never has two order lists. Such a site may set up
through DinkusKit Connect or with the owner's own provider keys kept in the
plugin, which talks straight to the provider.

This repository does not own physical inventory, fulfillment, shipping rates
or labels, storefront UI, customer identity, taxes, promotions, or secret
storage.

## Extension topology

The public package and EmDash installation are `@dinkuskit/payments` and
`dinkus-payments`. One internal adapter registry may contain multiple isolated
processor adapters over time, while each store selects exactly one active
provider in server-owned configuration.

For the demo, `stripe` remains the reference adapter and `authorize_net` is the
second approved provider ID. The 2026-10-07 decision was recorded for
restricted-category merchants whose underwriters use the Authorize.net gateway.
Each store still has exactly one server-selected active provider. Unknown
providers fail before transport. Checkout input cannot select a provider, and
the plugin never retries through a different processor.

## Amount and currency model

Authoritative amounts use integer minor units paired with an explicit currency
code. For example, USD 12.00 is represented as:

```json
{ "currency": "USD", "minor": "1200" }
```

The demo supports `USD` only. A non-USD amount fails before provider contact,
and no component performs currency conversion. Additional currencies are a
post-demo product decision; the explicit currency field prevents that future
work from requiring an ambiguous amount migration.

## Hosted connection experience

DinkusKit operates the Stripe connection service by default. Merchants use
their shared DinkusKit account to connect from the registry Payments plugin,
complete Stripe-hosted setup, and return to verified readiness or a clear
finish-setup action. The merchant owns the Stripe account receiving customer
payments. Normal merchant setup requires no infrastructure or API-key entry.

The service owns store-to-account bindings and processor transport, while
Commerce keeps its existing authority over checkout, amounts, orders, and
receipts. DinkusKit subscription pricing and transaction fees are undecided.
The account identity service remains a separate shared dependency.

## Initial delivery boundary and current local slice

The initial repository is a non-operational scaffold. It establishes public
ownership, safety rules, package identity, feature boundaries, verification,
and GrillTrack lineage. It includes no Stripe SDK, credentials, webhook
endpoint, processor calls, Commerce modifications, template-store changes,
package publication, deployment, or production mutation.

The current locked slice adds the hosted connection backend, a readiness gate
for new checkout, and a Payments-owned Stripe Checkout Session adapter for
Commerce `CheckoutPaymentPort`. Session creation, authoritative lookup, and
raw-byte webhook verification that only wakes reconciliation are implemented
locally. Commerce still owns attempts, orders, receipts, and reconciliation
orchestration; this repository does not edit Commerce.

Registry admin wiring, the shared account-service deployment, Stripe platform
activation, and real Stripe test-mode proof remain prerequisites for an
installable end-to-end experience. The Worker has no live mode or public
deployment configured. See [hosted connections](hosted-connections.md) and
[checkout sessions](checkout-sessions.md).

## Narrow WHAT / Unconstrained HOW

### Hard Admission Gate on WHAT (5 Binary Checks)

Default **NO** to any added or altered merchant- or integrator-facing surface
(UI screen/control, setting, CLI flag, env var, public API route/field, or
operator-visible schema). Merge only when all 5 are **YES**:

1. **Evidence of Need:** Linked public issue shows recurring friction or cash,
   payment, or inventory correctness risk.
2. **Subtract First:** Proven it cannot be solved by deleting, collapsing, or
   fixing an existing screen, workflow, or default.
3. **Zero-Config / Minimum Delta:** Works safely out of the box with zero new
   required settings or knobs; every added surface element is necessary.
4. **Explicit Bounded State & Compatibility:** Finite explicit states; retained
   workflows and rollback/migration recovery paths are tested.
5. **Maintainer Admission:** Explicit maintainer approval of this exact surface
   delta recorded in `.grilltrack/ledger.json` (and `FEATURE_MAP.md` if
   visible).

**Middle-ground rules:**
- **New shipped config flag / env knob for an optimization:** Reject by default
  (benchmark both paths, hardcode the winner). Any exposed knob **is WHAT**.
- **Purely internal schema migration** (e.g., covering index, zero operator
  steps, zero payload diff, safe under mixed-version/retry): **HOW**.
- **Deleting a screen or knob (Subtraction):** Fast-track **WHAT** (prove
  retained workflows still pass + transition path + maintainer approval).

### Unconstrained HOW — PDI Route Packet

`HOW`-only PRs do not require `.grilltrack/ledger.json` edits. Keep the `10x`
search anchor separate from the predeclared keep threshold (never make `10x` a
hard CI gate), and mechanically verify `git diff` touches **zero** declared
read-only oracle/fixture paths:

```markdown
# PDI Route Packet: <Title>

## 1. Frozen WHAT (Immutable Contract & Boundary)
- **Editable Scope:** `<allowed paths/modules>`
- **Frozen Surface:** Zero changes to public APIs, CLI/env flags, UI flows, wire formats, or operator-visible schemas.
- **State / Invariant Contract:** `<explicit state-machine, property invariants, or precision/compatibility bounds>`

## 2. One Scalar Metric & Ambitious Anchor
- **Primary Metric:** `<single scalar + unit, up or down>` | **Command:** `<deterministic command>`
- **Baseline -> Anchor -> Keep Threshold:** `<B>` -> **`<10x-style PDI anchor>`** | **Keep iff:** `<predeclared repeatable win>` (never make `10x` a hard CI gate).
- **Budget:** `<time or N trials>`

## 3. Hard Anti-Gaming Correctness Oracle (Read-Only Paths)
- **Read-Only Oracle/Fixture Paths:** `<exact paths>` *(keep/revert harness MUST mechanically verify `git diff` touches ZERO of these paths)*.
- **Gate Command (must exit 0):** `<unit + conformance/invariant + negative/retry/concurrency checks>`
- **Held-Out Check:** `<seed or fixture outside inner tuning loop>`

## 4. Forbidden Tactics
- No editing/weakening oracle, benchmark, or fixture files; no new config flags/fallback soup; no silent precision/validation/security cuts; no secrets or private data in public output.

## 5. Keep / Revert / Stop / Escalate
- **Keep** iff oracle exits `0`, zero read-only path edits, metric beats keep threshold repeatably, and complexity stays flat or drops.
- **Revert** immediately on oracle failure, noise wash, or dead scaffolding.
- **Stop & Escalate** at budget exhaustion or if a `>2x` win requires changing `WHAT` (propose the surface change separately; never widen scope mid-run).
```
