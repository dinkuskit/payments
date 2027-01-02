# @dinkuskit/payments

## 0.8.0

### Minor Changes

- [#187](https://github.com/dinkuskit/payments/pull/187) [`a063bac`](https://github.com/dinkuskit/payments/commit/a063bac1655243ac8c670c87d3dd43a10f3ade42) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add idempotent Stripe `0s` `settlement/cancel`, Authorize.net `AcceptUI.js` SAQ-A lightbox (`publicClientKey` auto-discovery + lazy backfill, `settlement/submit`, `0s` `settlement/cancel`, and safe `20m` legacy `Accept Hosted` drain), and drain-on-switch `provider_keys` retention (`{ active, draining }` with auto-retire and explicit `Remove draining key` override).

- [#197](https://github.com/dinkuskit/payments/pull/197) [`6a0bef8`](https://github.com/dinkuskit/payments/commit/6a0bef8d8def28c6e0002286c8faf495a527a56e) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add versioned `settlement/capabilities` protocol preflight, atomic idempotent pre-creation `settlement/cancel` tombstones that permanently fence late `settlement/start` calls with `not-created` evidence while preserving `UNKNOWN_ATTEMPT` probes on `settlement/verify`, and strict `displayedTotal`/`idempotencyKey` validation on `settlement/submit`.

- [#199](https://github.com/dinkuskit/payments/pull/199) [`2357424`](https://github.com/dinkuskit/payments/commit/23574249b660c563a5751e36b80249df77fb267d) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add two read-only EmDash MCP tools for Editors and Administrators to check recorded payment status and gross USD sales without contacting a processor. Shorten Payment settings guidance to keep the sandbox within its byte budget.

- [#200](https://github.com/dinkuskit/payments/pull/200) [`b9b8139`](https://github.com/dinkuskit/payments/commit/b9b8139852cda1fba6af3d8428888c538d67ba0d) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Reduce the Registry backend size by sharing repeated strings and property names at build time and consolidating duplicate payment handling logic.

- [#188](https://github.com/dinkuskit/payments/pull/188) [`6c61906`](https://github.com/dinkuskit/payments/commit/6c61906ba7be4de841cd3b6062e3e8c3360dba67) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Exercise a single-offer Buy button and a gross Sales list in test mode on sites without Commerce. The standalone helpers are internal and leave the installed plugin unchanged.

### Patch Changes

- [#195](https://github.com/dinkuskit/payments/pull/195) [`5e3208c`](https://github.com/dinkuskit/payments/commit/5e3208cafa13f267962c01bbf057d7f2215662b4) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Classify Authorize.net $0 settlements, provisional holds, and `settlementError` as non-terminal `unknown`, persist bounded terminal try dispositions with single-pass `settle()` and CAS guards, enforce an invocation-wide 30-call sandbox meter with fair alarm rotation and 20-item overflow protection, and make `paidTwice` notifications durably idempotent and alarm-discoverable.

- [#196](https://github.com/dinkuskit/payments/pull/196) [`1a19117`](https://github.com/dinkuskit/payments/commit/1a191171c3c37415dcdd7da16d36ecd14afb8e8e) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Resolve candidate ledger keys via bounded `getMany` batches and persist typed Stripe/order-scan recovery continuations within EmDash's 30-call bridge budget, validate exact capture identities before recording Authorize.net voids with fenced `paid_twice` wake delivery, and separate Authorize.net discovery vs. verified settlement watermarks with bounded spill and gap repair.

- [#194](https://github.com/dinkuskit/payments/pull/194) [`1b4f416`](https://github.com/dinkuskit/payments/commit/1b4f4168d3cd8da536ae9e829093cdb105a974b9) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Batch ledger lookups, deduplicate invoice reference queries, and persist mid-page resume state in the Authorize.net sweep so large transaction pages stay within EmDash's 30-call sandbox bridge limit across ticks.

- [#183](https://github.com/dinkuskit/payments/pull/183) [`f175350`](https://github.com/dinkuskit/payments/commit/f1753509ef57abdc78c023935475da115c9e4cd5) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Fix npm package entrypoints (`main`, `types`, `exports`), declare `peerDependencies` and `engines`, omit Wrangler dry-run worker artifacts and duplicate build directories from the published tarball while including `emdash-plugin.jsonc`, move unused runtime dependencies (`stripe`, `jose`) to `devDependencies`, and update README links and usage instructions.

- [#189](https://github.com/dinkuskit/payments/pull/189) [`6b565d4`](https://github.com/dinkuskit/payments/commit/6b565d4edbcb707d32a9a4332c9a7bc60802b868) Thanks [@saarius](https://github.com/saarius)! - After a failed Authorize.net payment lookup, Payments now checks for a refund you made in the Merchant Interface before trying to issue its own.

- [#185](https://github.com/dinkuskit/payments/pull/185) [`460d17e`](https://github.com/dinkuskit/payments/commit/460d17e4512f044dbd036e64f9cab58fc1566f48) Thanks [@saarius](https://github.com/saarius)! - Payment settings now lists test orders separately from live orders, even after you switch accounts. A failed test refund no longer tells you to pay a shopper back.

## 0.7.0

### Minor Changes

- [#170](https://github.com/dinkuskit/payments/pull/170) [`6049f4b`](https://github.com/dinkuskit/payments/commit/6049f4ba5aba4ff76d8c257fb7debebc0367a6dc) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Pay with the store's own Authorize.net keys. Payment settings now takes the API Login ID, Transaction Key and Signature Key, checks the account and its Transaction Details API (E00011 is explained), and sets up or repairs the webhook on a public HTTPS store. The same private `settlement/*` routes return the Accept Hosted form token for the store's pay page, find payments by their own reference, never count a held payment as paid, and void or refund depending on whether the payment has settled. A refund whose answer was lost is looked for and never sent twice. Direct Stripe works as before. Saved keys take no payments until the store's own code calls these routes, and this has not been run against a real Authorize.net account yet.

- [#171](https://github.com/dinkuskit/payments/pull/171) [`129108c`](https://github.com/dinkuskit/payments/commit/129108c3a11de7db22a1ab82faa609c6e535f71e) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - **Hosted Connect is removed from the plugin.** Payments now takes only the store's own Stripe or Authorize.net keys and contacts only `api.stripe.com`, `api.authorize.net` and `apitest.authorize.net`: no DinkusKit.com host is left. A store that used Connect up to v0.6.1 updates without an error, keeps its old encrypted session untouched and unread, and has to save its own keys. Stay on v0.6.1 until the store runs Commerce newer than v0.9.0 and its own code supports direct payments. The public `store-proof` route is gone, so remove any access rule made for it, and uninstalling no longer cancels the store's key at DinkusKit.com: disconnect Payments there under Your stores.
  
  A new private `settlement/reconcile` route, called by the store every minute, finds what no webhook told of from the provider's own lists: payments, expired checkouts, refunds made or failed at the provider, voids, disputes and chargebacks. It finishes interrupted refunds, hands out signed events until Commerce confirms them, checks Authorize.net's webhook once a day and repairs it, and never makes more than 30 calls. Payment settings now warns when a checkout was paid twice or a refund didn't reach the shopper. An expired Stripe or Authorize.net checkout is no longer reported as over before that was saved, and a refund that waited for settlement is not sent if one was made by hand meanwhile. None of this has been run against a real provider account yet.

- [#168](https://github.com/dinkuskit/payments/pull/168) [`a5fb96e`](https://github.com/dinkuskit/payments/commit/a5fb96e4dbda5be2ad19e27f52145f628d0acaa1) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add the storage and signing that direct provider keys will use: saved payment attempts, refund and void intents, a settlement ledger with expiring claims, and signed payment evidence for Commerce. The plugin now declares four storage collections and an encrypted `host_proof_key` setting. Builds now fail when the plugin is over 120 KiB.

- [#169](https://github.com/dinkuskit/payments/pull/169) [`eb51184`](https://github.com/dinkuskit/payments/commit/eb51184d432814a9eeb953909a95925cc1e6fa0e) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Pay with the store's own Stripe key. Payment settings now takes one secret or restricted key, reads its account, sets up Stripe's webhook on a public HTTPS store, and keeps both encrypted. Private `settlement/*` routes let the store's own code start checkouts, check payments, pass on Stripe webhooks and refund, each safe to repeat, and hand Commerce signed proof of what Stripe confirmed. A saved key takes no payments until the store's own code calls these routes, and this has not been run against a real Stripe account yet.

- [#178](https://github.com/dinkuskit/payments/pull/178) [`63e638b`](https://github.com/dinkuskit/payments/commit/63e638b55227db033e59421493c496ea074a8349) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Update the Payments build and runtime tests to EmDash 1.8.0.

### Patch Changes

- [#167](https://github.com/dinkuskit/payments/pull/167) [`4b13a12`](https://github.com/dinkuskit/payments/commit/4b13a12244f8ee56f4276edf25508966d67a7aae) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Correct the Authorize.net live API host to `api.authorize.net`, select live endpoints only for the exact mode `live`, and refuse redirects on Authorize.net API calls. No shipped path selects live mode: the hosted service stays sandbox-only.

- [#176](https://github.com/dinkuskit/payments/pull/176) [`f6aacb3`](https://github.com/dinkuskit/payments/commit/f6aacb34f7a94ce664d8a6ac8306029af18f2564) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Enforce a bounded 256 KiB streaming body read limit on the hosted Stripe and Authorize.net webhook routes before signature verification, returning HTTP 413 (`payload_too_large`) on oversized payloads.

- [#173](https://github.com/dinkuskit/payments/pull/173) [`c5ae6ea`](https://github.com/dinkuskit/payments/commit/c5ae6ea90e0402a43236d8e421b003a58676346a) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Preserve cryptographic package-content verification on EmDash Registry release retries: when a version is already published and a rebuilt tarball differs only in archive timestamps, fetch the published PDS blob, verify its PDS record checksum and size, and compare every unpacked archive entry bit-for-bit alongside listing media checksums.

- [#180](https://github.com/dinkuskit/payments/pull/180) [`8e2316c`](https://github.com/dinkuskit/payments/commit/8e2316cbf0bec754eb1045c6c1a6a2c922425bb9) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Payment settings now refuses a restricted Stripe key that can't read your payments, and names each permission it lacks. Before, such a key could take money that your store never recorded.
  
  The payment schedule no longer answers `ok` when Stripe or Authorize.net refuses to show a payment, refund or dispute: it answers `degraded` with the reason.
  
  An Authorize.net payment or refund that was approved and then failed to settle, or was returned, is now marked for review, and Payment settings shows an alert with the order. Before, it was skipped.

## 0.6.1

### Patch Changes

- [#161](https://github.com/dinkuskit/payments/pull/161) [`2d5def7`](https://github.com/dinkuskit/payments/commit/2d5def7fbaaac56495d90c0642f6b5411c22492f) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Keep Authorize.net refunds, voids, and partial captures from counting as another payment, and reject amounts outside the checkout's exact cent bounds.

- [#162](https://github.com/dinkuskit/payments/pull/162) [`e36e176`](https://github.com/dinkuskit/payments/commit/e36e1762add2b70c27118a772564b7c4d26c4121) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Harden the Authorize.net SAQ A boundary. `X-ANET-Signature` must now be exactly `sha512=` followed by 128 uniformly upper- or lower-case hex digits and is checked with WebCrypto's constant-time HMAC-SHA512 verify over the raw body bytes; a `SHA512=` prefix or mixed-case hex is refused as `invalid_signature`. The browser return hint also refuses credentialed, fragment, or non-ASCII return URLs. A new `accept-hosted-guard` module adds offline checks for the canonical Accept Hosted form URL per mode, store-origin return pages, full-page (no iframe, no card data) hosted payment requests, and an opt-in signed `eventDate` drift check.

- [#150](https://github.com/dinkuskit/payments/pull/150) [`b247ce0`](https://github.com/dinkuskit/payments/commit/b247ce0601867a105c1c87e83d02bffb6d888072) Thanks [@saarius](https://github.com/saarius)! - Keep an Authorize.net payment unconfirmed when its transaction details include an unreadable settlement amount. A later lookup can confirm it from corrected details.

- [#158](https://github.com/dinkuskit/payments/pull/158) [`b013514`](https://github.com/dinkuskit/payments/commit/b013514f8f8fb69ded86bbf9b0e9b8201ce1d5ae) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Ignore validly signed, non-replayed Authorize.net webhooks that are non-transaction events or carry a missing or non-DinkusKit `merchantReferenceId` with HTTP `200` (`{ received: true, ignored: true }`) and zero durable writes or provider lookups, preventing webhook deactivation on shared Authorize.net merchant accounts (for example, an existing storefront or virtual terminal alongside DinkusKit) while preserving signature, replay, and cross-store `site_mismatch` enforcement.

## 0.6.0

### Minor Changes

- [#124](https://github.com/dinkuskit/payments/pull/124) [`06e9e7b`](https://github.com/dinkuskit/payments/commit/06e9e7b139cdfa5890cac00346dd1b2faea5d508) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Authorize.net checkouts are decided from every try, and an extra payment reaches the owner. Payments reads a payment notice's real fields (`payload.id` and `merchantReferenceId`), keeps the first paid try for good, never lets a refund or another checkout's try hide it, and refuses a lookup that changes the checkout it names. Each checkout has one live card form at a time. When a checkout is paid more than once, the Payments page shows "This checkout was paid twice" with the transaction numbers for the owner to refund by hand.

- [#128](https://github.com/dinkuskit/payments/pull/128) [`ffe2cb3`](https://github.com/dinkuskit/payments/commit/ffe2cb3183c9f4a5e4388ab73b00879637a142fb) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - A discounted checkout no longer needs Commerce's old coupon quote. Coupons are their own plugin now, and Commerce works out the discount per line itself: Payments still checks that no line's discount is above its subtotal and that every sum agrees, then charges each line's net amount and the frozen shipping. A pricing snapshot that still carries the old `coupon` quote is refused like any unknown key.

- [#122](https://github.com/dinkuskit/payments/pull/122) [`11b5791`](https://github.com/dinkuskit/payments/commit/11b579189ce23ecefb047b1367b91ef81130b149) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Payment settings offers **Finish setup** when the store is already connected to DinkusKit: one press, no second approval at DinkusKit.com, and the page goes straight on to the business country and Stripe setup. The page also says which business the store is connected to and which DinkusKit plugins share it, and uninstalling Payments cancels only its own DinkusKit key. Needs DinkusKit.com with the Finish setup routes; until then the page shows Connect as before.

- [`146d07a`](https://github.com/dinkuskit/payments/commit/146d07a19acac83184e65d24100e4ee3470b7e92) Thanks [@claude](https://github.com/claude)! - Sales tax from Commerce. A checkout the Tax plugin priced carries `tax` on its pricing and on every line; Payments checks that the lines' tax is never more than the order's and that the total is net merchandise plus shipping plus tax, then charges the tax as one **Sales tax** line after shipping on Stripe's page and sends it as the transaction's `tax` on Authorize.net (also on every fresh card form the pay page mints). A checkout without tax is unchanged and keeps its fingerprint.

### Patch Changes

- [#130](https://github.com/dinkuskit/payments/pull/130) [`b88b060`](https://github.com/dinkuskit/payments/commit/b88b060eb59229984098403f91b7dd07a5d33ad9) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Harden four small spots found in the security audit. One malformed row in the payment-wake queue is now set aside on its own (never acknowledged) instead of stopping every batch behind it, so even a batch full of them cannot keep later wakes waiting. An unexpected error (a runtime or platform failure) now answers `service_unavailable` instead of echoing its internal text, and Payments' own error codes pass through unchanged. The plugin now refuses a Payments status address with a port, matching the setup and provider-identity checks of the same address. The strict field-shape check compares key sets directly instead of joining names with a NUL character. The playground docs now say plainly that its unsalted IP hash keeps the raw address out of storage but is not secret.

- [#130](https://github.com/dinkuskit/payments/pull/130) [`d24192f`](https://github.com/dinkuskit/payments/commit/d24192ff075b1053943208cb12ae25785ad8138b) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - The command-line tool treats `--profile constructor`, `toString` and other names it inherits from JavaScript as unknown profiles, and rejects a profile that is not a JSON object. Its timeout now covers the whole reply, so a reply that stalls after its headers is reported as a timeout (exit 3), and `connect` reports it as an unknown outcome that is safe to repeat. The setup check's leak scan now also catches a DinkusKit store key (`dk_store_`).

- [#123](https://github.com/dinkuskit/payments/pull/123) [`9e42486`](https://github.com/dinkuskit/payments/commit/9e4248685b91fda3b9169639f9a7a589ce6976bd) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Make Authorize.Net `ensureSession` resolve stored attempts authoritatively instead of unconditionally returning `"open"`, preventing paid or expired sessions from being reported as open on retry.

- [#132](https://github.com/dinkuskit/payments/pull/132) [`7e3efba`](https://github.com/dinkuskit/payments/commit/7e3efba4eea655e73a7e374914d0f122e00cd0b4) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Re-check live checkout state after in-flight Authorize.Net gateway calls in `lookup` and `payPage`, evict already-resolved tries first in `recordTransaction`, and add `docs/tla/AuthorizeNetCheckout.tla`.

- [#133](https://github.com/dinkuskit/payments/pull/133) [`e6bf0e4`](https://github.com/dinkuskit/payments/commit/e6bf0e4793911aafb8182eec612ab9cd40eaa49b) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Fix three edge-case bugs in Authorize.net checkout and status decoding:
  
  - Prevent `payPage` from storing or handing out a new card form if a transaction notice arrives while checking earlier tries or minting a replacement token. Each checkout record now counts its payment notices (`notices`, absent on older records and read as 0), so a notice is seen even when the bounded try list rotates back to the same ids.
  - Mark paid tries beyond the 20-item `alsoPaid` cap as settled so `openTries` and `recheck` converge cleanly instead of retrying indefinitely.
  - Enforce `Number.isSafeInteger` on `paidTwice[].total.minor` in `decodeStatus`, matching `testOrder`.

- [#154](https://github.com/dinkuskit/payments/pull/154) [`dde4da9`](https://github.com/dinkuskit/payments/commit/dde4da9d2ce62fdcc9d68092c0da775725f0cfea) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Support full Commerce UUID `attemptId`s (up to 200 characters) in the Authorize.net adapter by allocating a durable, collision-checked `<= 20`-character `{storeTag}.{shortRef}` invoice reference with a reverse lookup index, updating pay-page session routing for full attempt IDs, and preserving backwards compatibility with pre-upgrade legacy short-ID records.

- [#146](https://github.com/dinkuskit/payments/pull/146) [`5a20448`](https://github.com/dinkuskit/payments/commit/5a2044820a45092f3c1f6abbafe0bdb2e463f49f) Thanks [@saarius](https://github.com/saarius)! - Make the Authorize.net checkout handoff clearer and easier to use when the browser does not forward the shopper automatically. **Continue to payment** remains keyboard-accessible and works without JavaScript.

- [#149](https://github.com/dinkuskit/payments/pull/149) [`d11f87c`](https://github.com/dinkuskit/payments/commit/d11f87cdb92cb345f15b0b6d88400aa10e4bd5c1) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Check fast DinkusKit approvals immediately on return instead of skipping polls inside the first interval, and show an explicit error message and **Connect again** button when a DinkusKit connection attempt fails or cannot reach the connection service instead of falling back to the generic unavailable screen.

- [#121](https://github.com/dinkuskit/payments/pull/121) [`24538a9`](https://github.com/dinkuskit/payments/commit/24538a9b1b0bc938edfa2ca528b805897d661ee8) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.5.0 (Cloudflare adapter 1.5.0, plugin CLI 0.13.6, plugin test 0.2.12). The Payments plugin builds byte for byte the same (plugin.mjs 41,780 bytes) and the Payments Worker does not change; the reference article now names EmDash 1.5.0.

- [#131](https://github.com/dinkuskit/payments/pull/131) [`3235499`](https://github.com/dinkuskit/payments/commit/3235499b89a5058948fd2b505f25a74042340caa) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.6.0 (Cloudflare adapter 1.6.0, plugin CLI 0.13.7, plugin test 0.2.13). The Payments plugin builds byte for byte the same (dist/sandbox/plugin.mjs 49,588 bytes) and the Payments Worker does not change; the reference article now says the plugin runs on EmDash 1.5.0 and 1.6.0.

- [#155](https://github.com/dinkuskit/payments/pull/155) [`b296a75`](https://github.com/dinkuskit/payments/commit/b296a751a20544d971ab425efdea19ff3178ce76) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.7.1 (Cloudflare adapter 1.7.1, plugin CLI 0.13.9, plugin test 0.2.15). The Payments plugin builds byte for byte the same (dist/sandbox/plugin.mjs 50,064 bytes) and the Payments Worker does not change; the reference article now says the plugin is built and tested on EmDash 1.7.1 and also runs on 1.5.0 and 1.6.0.

- [#119](https://github.com/dinkuskit/payments/pull/119) [`ebea640`](https://github.com/dinkuskit/payments/commit/ebea640ff51412f22eb8b3bec47baeac8f525f6d) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Let a shopper check out again after Stripe's payment page expires without a card ever being submitted. Stripe creates the payment only when the shopper confirms, so an expired, unpaid checkout with none could never be charged, but Payments answered "unknown" for it and the cart stayed stuck on "Checkout is still pending". It now answers "expired, not paid", and Commerce releases the checkout. When a card was tried, the careful check is unchanged.

- [#143](https://github.com/dinkuskit/payments/pull/143) [`c02297a`](https://github.com/dinkuskit/payments/commit/c02297afa5e19d43394102c7b3971e0d3c652c74) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Honor the binding re-read in checkout session `claim()` and scan past deferred head wakes in `consumeWakeBatchSerial()`.

- [#126](https://github.com/dinkuskit/payments/pull/126) [`a99b597`](https://github.com/dinkuskit/payments/commit/a99b59776e856e6d3d52388ffd472075a4397606) Thanks [@saarius](https://github.com/saarius)! - Keep the business-country form open when a merchant submits it without a supported country. Show what to fix beside the form without contacting Stripe setup.

- [#112](https://github.com/dinkuskit/payments/pull/112) [`17131a7`](https://github.com/dinkuskit/payments/commit/17131a7463e9f09144bf1bda815901a5f879c3c3) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Give the Dinkus Payments sidebar folder and Payment settings page a dollar-coin icon. The page asked for an icon named `activity`, which EmDash's admin icon set (Phosphor) doesn't have, so the folder fell back to a plain folder icon.

- [#130](https://github.com/dinkuskit/payments/pull/130) [`0141c35`](https://github.com/dinkuskit/payments/commit/0141c35c3861fd4bd0c0b79589a667c8697041b2) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Refuse a malformed store name or session on the public Authorize.net notice and pay page addresses before any store record is looked up. A site id must now be the shape DinkusKit.com issues (1-200 letters, digits, `-` or `_`). The store's pass, both public route matchers and the pay page link all apply the same check. The pay page session must also be well formed. Anything else answers 404 without naming a store's Durable Object. A well-formed name is still passed to that store's object, which checks the session or the notice's signature as before; this change does not check whether a store exists.

- [#148](https://github.com/dinkuskit/payments/pull/148) [`f2a7b75`](https://github.com/dinkuskit/payments/commit/f2a7b752293767a7c47262ecc00f3f36f2ad8163) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Remove the internal **Check provider identity** button from the merchant Payments setup screen so store owners only see **Check connection** and **Reconnect** once connected. The backend provider-identity diagnostic endpoint and programmatic action remain intact for operator and test checks.

- [#120](https://github.com/dinkuskit/payments/pull/120) [`96348f3`](https://github.com/dinkuskit/payments/commit/96348f384a3b2f872e7f46676a704ef11cdb4080) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Payment settings moves from the Dinkus Payments sidebar folder to the shared **Store** folder, beside Commerce's Orders and Commerce settings and Ship's Shipments. Only the folder label changes: no permissions, routes or page addresses change.

- [#139](https://github.com/dinkuskit/payments/pull/139) [`8b26ada`](https://github.com/dinkuskit/payments/commit/8b26ada20870dd8387d86f74ff54e6e1ed8c2f25) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - A positive total below Stripe's minimum-amount (for example $0.49) used to leave the shopper's cart frozen: Payments translated Stripe's deterministic HTTP 400 `amount_too_small` into `unknown` and kept the claim, so lookup after Durable Object eviction still answered `unknown` and Commerce left the cart `CHECKOUT_FROZEN`. Payments now durably marks such an attempt as `not-created` (Stripe returned before creating any Checkout Session, and the same idempotency key can only replay that rejection), never creates a session for it again, and answers `not-created` on lookup, so Commerce can unfreeze the cart and the shopper can check out with a qualifying total. Lost responses, 5xx, and generic 4xx still answer `unknown` and keep the claim for a same-key retry, so the lost-response recovery is unchanged.

- [#119](https://github.com/dinkuskit/payments/pull/119) [`ebea640`](https://github.com/dinkuskit/payments/commit/ebea640ff51412f22eb8b3bec47baeac8f525f6d) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Show each item's chosen options on Stripe's payment page. A line from Commerce may carry `options`, such as "Size: M", which Stripe shows in grey under the item name in place of the old "Original catalog quantity" note. The name reads "Wrong Turn Tee", or "Wrong Turn Tee × 2" for two. Items without options get no grey line.

- [#127](https://github.com/dinkuskit/payments/pull/127) [`a517c6c`](https://github.com/dinkuskit/payments/commit/a517c6c21163dfa41b12d4f9b318ebb0ce173c17) Thanks [@saarius](https://github.com/saarius)! - Payment setup shows when the Stripe onboarding link expires and gives merchants a clear action to get a new link if the old one no longer works.

- [#114](https://github.com/dinkuskit/payments/pull/114) [`7e7ce30`](https://github.com/dinkuskit/payments/commit/7e7ce3024186899f22a9366f494c315fb57d06e9) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - The Payments reference now notes that Stripe's setup may show a check such as a CAPTCHA, so an agent setting up a store may need a person to finish that step.

- [#153](https://github.com/dinkuskit/payments/pull/153) [`49a3ab3`](https://github.com/dinkuskit/payments/commit/49a3ab3a4e2b1740cca4e425a7e0b42086da4373) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Keep fully discounted (`$0.00`) merchandise items on Stripe Checkout for paid orders so Stripe's payment page and receipt match Commerce's saved order item-for-item. Free shipping and zero sales tax remain omitted, and in-flight `stripe-whole-line-v1`/`v2` attempts still retry with their original Stripe parameters.

- [#135](https://github.com/dinkuskit/payments/pull/135) [`e74785a`](https://github.com/dinkuskit/payments/commit/e74785ac2f47e037437d58bb73c30c46cb52f6c5) Thanks [@saarius](https://github.com/saarius)! - Don't say checkout is unaffected when Payment setup can't verify the current connection. Keep the reason and recovery action visible.

- [#140](https://github.com/dinkuskit/payments/pull/140) [`1ad7768`](https://github.com/dinkuskit/payments/commit/1ad7768a28f4bc41337dab485d7339278c572b8a) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Let a reconciler read past a full page of older unacknowledged payment notices without acknowledging or dropping them. `GET /v1/checkout/wakes` still returns the same JSON array when no cursor is sent. Send `X-Dinkus-Payments-Include: wake-page`, or pass `cursor` from the previous page, to receive `{ wakes, hasMore, nextCursor }` in `(received_at, event_id)` order. A bad cursor is `400` and leaves every notice where it is.

## 0.5.0

### Minor Changes

- [#106](https://github.com/dinkuskit/payments/pull/106) [`266e5e4`](https://github.com/dinkuskit/payments/commit/266e5e437df00db276d4752501be593792b5ec93) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Payment settings asks a store with no Stripe connection for its business country (from Stripe's supported countries) before Set up Stripe, in test and live mode, so any store can set up Stripe without DinkusKit support. The hosted service saves the country before creating the Stripe account and no longer reads operator-configured test countries; the support-only legacy test recovery route is removed. Authorize.net setup is unchanged.

- [#108](https://github.com/dinkuskit/payments/pull/108) [`5400688`](https://github.com/dinkuskit/payments/commit/5400688aa68629ea5054e5707fcc9fee15abc1e5) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add clearer Registry listing copy, setup and FAQ sections, relevant search
  keywords, a branded icon, an initial-setup screenshot, and a DinkusKit website
  link while retaining the source repository link. Explain Commerce setup and
  test-versus-live payment readiness. Carry the listing files into both release
  staging paths.
  
  Carry listing images through the existing delegated release service with
  checksummed source records and no-clobber GitHub release assets. Keep build
  provenance and approval checks, and verify the published images alongside the
  bundle.

- [#86](https://github.com/dinkuskit/payments/pull/86) [`6b5dc1f`](https://github.com/dinkuskit/payments/commit/6b5dc1ffc87e7b7ba831d55c35fa55b734e54721) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Put the Payments admin page in a "Dinkus Payments" sidebar folder and label it "Payment settings". The page path stays `/status`.

### Patch Changes

- [#87](https://github.com/dinkuskit/payments/pull/87) [`8bec82f`](https://github.com/dinkuskit/payments/commit/8bec82f73814b24565b8b87487851f4724dd39a1) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Validate winning Authorize.net attempt records inside the session-creation transaction and rethrow `attempt_mismatch` on concurrent mismatched calls.

- [#95](https://github.com/dinkuskit/payments/pull/95) [`e38dcc7`](https://github.com/dinkuskit/payments/commit/e38dcc767b615f37b88afb6cd320b6679fb94478) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Keep the last 20 Authorize.net transactions notified for a checkout instead of only the latest. A shopper declined on one card who pays with another stays paid even when the declined try's notice arrives last, a checkout reads unpaid only when every try is unpaid, and a try the provider cannot answer for right now keeps the checkout open without hiding a later paid try.

- [#100](https://github.com/dinkuskit/payments/pull/100) [`d9cdee6`](https://github.com/dinkuskit/payments/commit/d9cdee68be8e5b470d5e564bfea1672485d6eb2a) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Authorize.net shoppers reach the card form through a Payments pay page that posts a fresh form token. Authorize.net opens its form only for a POST, and a token lasts 15 minutes, so the old link could not open it. A declined shopper can retry at once (duplicate window 0), and the checkout stays open until it ends. Unpaid becomes final only after the last card form can no longer be used, and fraud holds stay undecided. Hosted service change; Commerce is unchanged.

- [#105](https://github.com/dinkuskit/payments/pull/105) [`fcad5de`](https://github.com/dinkuskit/payments/commit/fcad5ded1b12ec687868302bd66881e92c04153f) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.4.0 (plugin CLI 0.13.5, plugin test 0.2.11). The Payments plugin and the Payments Worker do not change; the reference article now names EmDash 1.4.0.

- [#104](https://github.com/dinkuskit/payments/pull/104) [`4c567a1`](https://github.com/dinkuskit/payments/commit/4c567a1291f3491a9aebd4b6c316e391f0dd9b7a) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Payment settings tells a store with no Stripe account that owners who already have Stripe can sign in during setup to reuse their details (Stripe's networked onboarding). Payments does not attach an existing account through Connect OAuth.

- [#110](https://github.com/dinkuskit/payments/pull/110) [`4bdcb3e`](https://github.com/dinkuskit/payments/commit/4bdcb3e470f0c42522f7310822d0c7ac2f42e7f6) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Publish the Registry icon and screenshots through the EmDash release-action
  from emdash-cms/emdash#4467, so a new release carries its listing artwork.

- [#109](https://github.com/dinkuskit/payments/pull/109) [`a6bf910`](https://github.com/dinkuskit/payments/commit/a6bf9100259541f94025917e0d2c1bbe64ec6e99) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Centre the Registry icon on a transparent 256 × 256 square so the listing's
  square crop shows the whole Payments logo.

## 0.4.0

### Minor Changes

- [#82](https://github.com/dinkuskit/payments/pull/82) [`0572f9c`](https://github.com/dinkuskit/payments/commit/0572f9cdd758481948190fea882204c234b6714f) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Connect now gives the Payments plugin its own DinkusKit store key, so nothing is pasted: DinkusKit.com hands the key over at the end of Connect, the plugin keeps it in its encrypted Connect setting, and the status page uses it to read payment status. The Store key setting is gone. A missing or unknown key asks for Connect again, and a store whose Commerce plugin is not connected yet is told to connect Commerce first. Needs DinkusKit.com with per-plugin keys deployed first; stores that pasted a key press Connect again once.

## 0.3.0

### Minor Changes

- [#76](https://github.com/dinkuskit/payments/pull/76) [`7371c80`](https://github.com/dinkuskit/payments/commit/7371c80ee0ea23b9c6bee5f89de4958dd605434c) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Payment setup page reads payment status with a fresh pass traded from the store key on every load, the way checkout does, so it shows the current answer after its 5-minute DinkusKit sign-in lapses and to every store admin. Paste the store key from DinkusKit.com's Set up Commerce box into the new Store key setting, as for Ship. Sign in again now appears only when Payments isn't connected for the store or a Stripe change (Set up or resume Stripe, provider identity, recovery) needs it; a missing or refused store key is named instead. The hosted Payments Worker accepts the store's checkout pass on `GET /v1/status` (deploy it before releasing this plugin).

## 0.2.10

### Patch Changes

- [#64](https://github.com/dinkuskit/payments/pull/64) [`bc44f09`](https://github.com/dinkuskit/payments/commit/bc44f098ff43280c8c4c51f4e99c4cd9dc9892e7) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add a disabled-by-default, operator-scoped action that preserves a rejected legacy TEST binding's history and prepares one v2 operation without creating an account. Add explicit confirmation through the existing Registry session; validate and preserve the stored start, matched record and audit digest internally.

## 0.2.9

### Patch Changes

- [#51](https://github.com/dinkuskit/payments/pull/51) [`c5193c6`](https://github.com/dinkuskit/payments/commit/c5193c64daa02b16925b2e0666be4017aad9fff3) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Implement the locked `release-beta-cut-071` release process for `@dinkuskit/payments`:
  
  - Accept both the stable (`dinkus-payments` -> `r_3brsc2on3bu673rn`) and beta (`dinkus-payments-beta` -> `r_sffx6l4z6mpqliki`) EmDash Registry installation identities in the plugin runtime, route manifests, and callback/store-proof contract with `dinkuskit.com`.
  - Add the `@running` Payments setup journey (`src/registry/setup-journey.ts` and `docs/payments-setup-journey.md`) that opens Payment setup, connects with DinkusKit.com in Stripe test mode, clicks `Check connection`, and verifies `Connected: Stripe test mode`.
  - Rework `.github/workflows/emdash-release.yml`, `.github/workflows/release.yml`, `.github/workflows/changeset-check.yml`, `.github/workflows/preview.yml`, `.github/scripts/*`, `scripts/release-flow.mjs`, and `RELEASING.md` to match `release-beta-cut-071` (manual beta cuts, beta-gated release PR promotion, dedicated release GitHub App authentication, OIDC + `actions/attest-build-provenance` + `emdash-cms/emdash/apps/release-action` delegated Registry publishing with PDS record checksum verification and no stored PDS credentials, `< 131072`-byte sandbox bundle check, and `v0.2.8` baseline tag documentation).

- [#56](https://github.com/dinkuskit/payments/pull/56) [`8415c8c`](https://github.com/dinkuskit/payments/commit/8415c8c79a41bf983596b67a7b57e9ab122e7ed2) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Keep connection diagnostics in the recovery-required state after a consumed country repair, matching connection status and preserving the recorded failure detail.

- [#58](https://github.com/dinkuskit/payments/pull/58) [`e523b48`](https://github.com/dinkuskit/payments/commit/e523b48356e1c71b9740516c0b9b4671f53cbef1) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Payment setup page: returning from DinkusKit's Approve finishes sign-in on its own and shows the real payment connection; Continue pressed early waits out DinkusKit's short poll interval instead of showing the same screen; a lapsed 5-minute page sign-in shows the last checked result with its time; a refused Stripe setup names its known reason instead of "not confirmed"; when Stripe needs more information the page points to Set up or resume Stripe, which lists what is missing.
