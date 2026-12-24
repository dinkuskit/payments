# Authorize.net SAQ A boundary

Payments keeps Authorize.net stores eligible for PCI DSS v4.0.1 SAQ A by never
receiving, framing or forwarding card data. This page lists the checks that
hold that boundary and the tests that prove them. Store owners still complete
their own SAQ; this page is not a compliance attestation.

The pay page below is the hosted service's, for plugins up to v0.6.1. After that
the store renders its own
([Direct Authorize.net](direct-authorize-net.md#the-pay-page)), and its code has to
keep the same rules.

## What holds the boundary

| Boundary | Where it is enforced | Proof |
| --- | --- | --- |
| Card entry happens only on Authorize.net's canonical Accept Hosted page, reached by a full-page POST: `https://test.authorize.net/payment/payment` in test mode, `https://accept.authorize.net/payment/payment` in live mode. | `authorizeNetEndpoints`, the pay page (`form-action` limited to that mode's Authorize.net origin, `frame-ancestors 'none'`), `assertAcceptHostedFormUrl` | `tests/authorize-net-saq-a.test.mjs` |
| The hosted payment request carries no card or bank fields and no iframe communicator; its return and cancel pages are HTTPS pages on the store's own origins. | `createAuthorizeNetGateway`, `assertFullPageHostedPaymentRequest`, `assertMerchantReturnUrl` | same |
| `X-ANET-Signature` is exactly `sha512=` plus 128 uniformly upper- or lower-case hex digits, verified with WebCrypto's constant-time HMAC-SHA512 verify over the raw request bytes before the body is parsed. | `verifyAnetSignature`, `verifyAuthorizeNetWebhook` | same |
| A signed `notificationId` is accepted once; a caller event ID that differs from it is refused. | `verifyAuthorizeNetWebhook` | same |
| A browser arriving at the return page is a navigation hint only. Paid is decided by a verified notice naming the try plus a server-side Get Transaction Details lookup with the saved amount. | `verifyAuthorizeNetReturn`, the payment port's `lookup` | same |

## Signed event drift

`checkAnetEventFreshness` bounds how old or how far ahead a verified notice's
signed `eventDate` may be. It is opt-in and not wired into the webhook route:
Authorize.net retries failed deliveries, so a window must be chosen to cover
those retries before it can refuse notices. Replay identity remains the signed
`notificationId`.
