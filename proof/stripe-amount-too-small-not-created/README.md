# #138 Stripe `amount_too_small` unfreezes the guest cart

**Bug.** A guest checkout with a positive USD total below Stripe's minimum (e.g. $0.49
vs the $0.50 minimum) got HTTP 400 `amount_too_small` from `POST checkout/sessions`.
Payments mapped that deterministic pre-creation rejection to `200 unknown` and kept the
claim, so after Durable Object eviction lookup still answered `unknown` and Commerce
left the cart `CHECKOUT_FROZEN` — the guest could not even raise quantity 1 → 2 ($0.98).

**Fix.** The Stripe adapter classifies exactly one conclusive pre-creation rejection —
HTTP 400 with `code === "amount_too_small"` — as `NotCreatedError`. The checkout
service durably marks the claim `terminalRejection: "amount_too_small"` and answers
`{ outcome: "not-created", attemptId }` for that attempt and its lookups forever,
without further provider contact, so Commerce unfreezes the cart and a new attempt
(e.g. $0.98) succeeds. No minimum is hard-coded; the provider's own rejection decides.
Transport failures, 5xx, and generic 4xx still answer `unknown` and keep the claim for
a same-key retry, so the lost-response recovery is unchanged. No other repo error code
follows this contract (`platform_account_required` is an account-creation error), so
`amount_too_small` is the only conclusive code. The outcome type, CLI client, and
Commerce contract already carried `not-created`; nothing changed there.

**Proof.** Synthetic transports only; no Stripe account was contacted. The runnable
proof is the test suite:

```sh
node --import tsx --test tests/checkout-sessions.test.mjs -t 'amount_too_small'
node --import tsx --test tests/stripe-checkout.test.mjs -t 'conclusive|generic'
npm test
npm run test:runtime
npm run build
```

Chain of evidence:

| Scenario | Expected | Test |
| --- | --- | --- |
| $0.49, Stripe 400 `amount_too_small` | `not-created`; record has `terminalRejection`, no session id/retrieval; fresh services answer `not-created` with zero provider calls; new $0.98 attempt → `open` | `checkout-sessions.test.mjs`: *Stripe amount_too_small is a durable not-created rejection…* |
| Same, past the 23 h retry bound | still `not-created`, zero provider calls | *…stays terminal past the creation-retry bound* |
| $0.49 → Stripe wire (official SDK, fake fetch) | adapter throws `NotCreatedError` (`code === "amount_too_small"`) | `stripe-checkout.test.mjs`: *HTTP 400 amount_too_small is conclusive…* |
| Generic 400 / 500 / lost response / network at $0.50 | still `unknown`, claim kept with no terminal marker; same-key retry recovers the one session | *generic Stripe 400…*, *Stripe API 500…*, *lost $0.50 creation response…*, *generic Stripe failures are never conclusive* |
| $0.50 exactly at the minimum | creates normally (`open`) | *a $0.50 checkout at the processor minimum creates normally* |
| Absence (no attempt) | still `unknown`, never an invented `not-created` fence | pre-existing *lookup absence then ensureSession cannot invent a terminal not-created fence* (still green) |
| Rows already in `checkout_attempts` before `terminalRejection` existed (main `c38d719` claim shape, inserted as SQL `value`) | an open row loads and settles paid with the same stored fields; a session-less row recovers one same-key session and gains no marker; a below-minimum row answers `unknown` until Stripe refuses again, then `not-created`, and a new $0.98 attempt opens | *pre-change checkout rows still load, settle, and recover…* |

Results (this branch): `npm test` 353/353, `test:runtime` 46/46,
`test:plugin-runtime` 37/37, `typecheck` clean, `audit:repo` clean,
`bin/verify-payments quick` passed, `build` + `plugin:validate` passed.
The compatibility repair re-ran `npm test` (353/353), `npm run typecheck`,
`npm run audit:repo` (`public_repository_contract=clean`), and `git diff --check`.
The runtime, plugin-runtime, quick, and build counts above are from the previous head.
