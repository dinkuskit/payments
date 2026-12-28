# AGENTS.md — DinkusKit Payments

Open-source payment-provider plugin (`@dinkuskit/payments`) for EmDash `1.8.0` (Node `24.22.0` per `.nvmrc`). Org guidelines, vision, and security live in [dinkuskit/.github](https://github.com/dinkuskit/.github) ([CONTRIBUTING](https://github.com/dinkuskit/.github/blob/main/CONTRIBUTING.md), [VISION](https://github.com/dinkuskit/.github/blob/main/VISION.md), [SECURITY](https://github.com/dinkuskit/.github/blob/main/SECURITY.md)); feature ownership lives in [FEATURE_MAP.md](FEATURE_MAP.md).

## Boundary

- **Direct self-hosted only:** Stripe and Authorize.net using merchant-owned keys over plain `fetch` (`allowedHosts`: `api.stripe.com`, `api.authorize.net`, `apitest.authorize.net` only); **zero `dinkuskit.com`** calls in the plugin (hosted Connect is retired).
- **Single active provider:** exactly one server-selected provider per store (`stripe` or `authorize_net`), USD integer minor units only; unknown providers and non-USD requests fail closed with zero silent fallback.
- **Proof, webhooks & reconciler:** signs payment evidence on demand with D10 `host_proof_key` HMAC; verifies `settlement/webhook` against raw request bytes using a strict signature-header allowlist (`stripe-signature` / `x-anet-signature`, `x-anet-notification-id`); runs bounded `settlement/reconcile` ticks (30-call / 30s cap).
- **Sandbox cap & reserve:** prebundled `plugin.mjs` (`backend.js`) targets `<= 122,880 B` (`120 KiB`), leaving an `8,192 B` (`8 KiB`) emergency reserve below the EmDash Registry's `131,072 B` (`128 KiB`) decompressed per-file ceiling (`262,144 B` aggregate, `20`-file max). Build (`scripts/build-plugin.mjs`), release (`scripts/release-flow.mjs`), and packaging (`.github/scripts/prepare-emdash-release.mjs`) share `scripts/registry-bundle-budget.mjs`, verify packaged `backend.js` byte-for-byte against `dist/sandbox/plugin.mjs`, and report both margins separately. Using part of the reserve requires an explicit maintainer-approved exception bound to the plugin, release, measured `backend.js` SHA-256, exact extra bytes, emergency capacity left, merchant benefit, alternatives tried, approving maintainer, and dated recovery owner (never permanent, never above `131,072 B`, fresh review on any artifact change).
- **Non-goals:** does **not** own catalog prices, carts, checkout orchestration, orders, stock, shipping, or marking orders paid (Commerce is authoritative).

## Verify before pushing

- `bin/verify-payments quick` (`npm run verify:quick`) — `npm test`, `npm run typecheck`, `npm run audit:repo`.
- `bin/verify-payments full` (`npm run verify:full`) — `quick`, `npm run test:runtime`, `npm run build` (worker dry-run + `plugin:build` budget check), `npm run plugin:validate`, `node scripts/registry-build-identity.mjs`, `node scripts/release-flow.mjs check-bundle-size --package` (offline packaged `backend.js` verification), `npm run test:plugin-runtime`.
- `npm run changeset:check` — verifies `.changeset/*.md` against the base branch.

## Hard traps

- **Changeset required:** every PR needs `.changeset/*.md` (`patch` for fixes, `minor` for everything else on `0.x`; empty `---\n\n---\n` for docs/tests/CI-only PRs; checked by `.github/scripts/check-changeset.mjs`; see [docs/RELEASING.md](docs/RELEASING.md)).
- **Workflow & repo contract (`npm run audit:repo`):** every GitHub Actions `uses:` must pin a 40-char commit SHA; keep `package.json` `dinkuskit` contract fields intact; no `.env*`, `.key`, `.pem`, `.sqlite`, or `.sql` files.
- **Webhook & reconciler invariants:** never parse/mutate webhook bodies before signature verification; never mark an order paid from a webhook directly; keep `settlement/reconcile` bounded and idempotent on every-minute ticks.
- **Reference article & secrets:** update [docs/website/reference/payments.md](docs/website/reference/payments.md) in the same PR for visible behavior changes (keep `{{version}}` and `{{release_date}}` placeholders). Keep API keys and webhook secrets in encrypted plugin settings / Cloudflare Worker secrets only (see [docs/DEPLOY.md](docs/DEPLOY.md)); every committed byte is public.

## Gates & links

- **Narrow WHAT / Unconstrained HOW:** Default NO to added UI, API, CLI, or config surface; run unconstrained `HOW` behind frozen contracts and read-only oracles ([docs/CHARTER.md](docs/CHARTER.md#narrow-what--unconstrained-how)).
- **Human gates:** never publish, deploy, send live payment traffic, mutate production, change secrets/permissions, or merge a PR without explicit owner approval; exact-head **CI + Spark-2 OpenClaw + native ClawSweeper** proof is required before merge.
- **Refs:** [FEATURE_MAP.md](FEATURE_MAP.md), [docs/CHARTER.md](docs/CHARTER.md), [docs/DEPLOY.md](docs/DEPLOY.md), [docs/RELEASING.md](docs/RELEASING.md), and [dinkuskit/.github](https://github.com/dinkuskit/.github).
