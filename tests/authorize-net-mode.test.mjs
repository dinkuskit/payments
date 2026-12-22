import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { authorizeNetConfig } from "../src/authorize-net/config.ts";
import {
  AUTHORIZE_NET_HOSTED_PRODUCTION_URL,
  authorizeNetEndpoints,
  authorizeNetMode,
  createAuthorizeNetFetchTransport,
} from "../src/authorize-net/checkout.ts";
import { createHostedHandler } from "../src/hosted/http.ts";
import { authorizeNetPayPagePath } from "../src/hosted/manifest.ts";

const bindings = {
  AUTHORIZE_NET_API_LOGIN_ID: "fixture-login",
  AUTHORIZE_NET_TRANSACTION_KEY: "fixture-transaction",
  AUTHORIZE_NET_SIGNATURE_KEY: "fixture-signature",
  AUTHORIZE_NET_MERCHANT_ID: "fixture-merchant",
};
const live = { ...bindings, AUTHORIZE_NET_MODE: "live" };

test("only literal live selects the production API and Accept Hosted pair", () => {
  assert.deepEqual(authorizeNetConfig(live), { mode: "live", merchantId: "fixture-merchant" });
  assert.deepEqual(authorizeNetEndpoints("live"), {
    api: "https://api.authorize.net/xml/v1/request.api",
    hosted: "https://accept.authorize.net/payment/payment",
  });
});

test("every other mode value falls back to the sandbox pair", () => {
  for (const mode of [undefined, null, "", " ", "test", "sandbox", "LIVE", "Live", "live ", " live", "production", 1, true, ["live"], new String("live")]) {
    assert.equal(authorizeNetMode(mode), "test");
    assert.equal(authorizeNetConfig({ ...bindings, AUTHORIZE_NET_MODE: mode }).mode, "test");
    assert.deepEqual(authorizeNetEndpoints(mode), {
      api: "https://apitest.authorize.net/xml/v1/request.api",
      hosted: "https://test.authorize.net/payment/payment",
    });
  }
});

test("both modes require all three secrets; errors contain only codes", () => {
  for (const mode of ["test", "live"]) {
    for (const field of ["AUTHORIZE_NET_API_LOGIN_ID", "AUTHORIZE_NET_TRANSACTION_KEY", "AUTHORIZE_NET_SIGNATURE_KEY"]) {
      for (const value of [undefined, "", " \t", " padded", 123]) {
        assert.throws(() => authorizeNetConfig({ ...bindings, AUTHORIZE_NET_MODE: mode, [field]: value }), { message: "missing_credentials" });
      }
    }
  }
});

test("the public merchant ID is never a secret key, and live never falls back to the login", () => {
  const refused = { message: "invalid_merchant_id" };
  for (const mode of ["test", "live"]) {
    for (const value of [live.AUTHORIZE_NET_TRANSACTION_KEY, live.AUTHORIZE_NET_SIGNATURE_KEY, " \t", " padded", 123, "x".repeat(201)]) {
      assert.throws(() => authorizeNetConfig({ ...bindings, AUTHORIZE_NET_MODE: mode, AUTHORIZE_NET_MERCHANT_ID: value }), refused);
    }
  }
  for (const value of [undefined, "", live.AUTHORIZE_NET_API_LOGIN_ID]) {
    assert.throws(() => authorizeNetConfig({ ...live, AUTHORIZE_NET_MERCHANT_ID: value }), refused);
    assert.deepEqual(authorizeNetConfig({ ...bindings, AUTHORIZE_NET_MERCHANT_ID: value }), { mode: "test", merchantId: "fixture-login" });
  }
});

test("a redirect from the API is refused and the credentials are never forwarded", async t => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    if (request.url === "/followed") return response.end("{}");
    response.writeHead(Number(request.url.slice(1)), { location: "/followed" }).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  for (const status of [301, 302, 303, 307, 308]) {
    const transport = createAuthorizeNetFetchTransport({ endpoint: `http://127.0.0.1:${server.address().port}/${status}` });
    await assert.rejects(transport.request({ transactionKey: "fixture-transaction" }), { message: "authorize_net_transport" });
  }
  assert.deepEqual(seen, ["/301", "/302", "/303", "/307", "/308"]);
});

test("the pay page allows its form only to the origin it posts to, and refuses any other form URL", async () => {
  const visit = hostedUrl => createHostedHandler({
    authenticate: async () => { throw new Error("no pass needed"); },
    service: () => { throw new Error("unused"); },
    authorizeNetPayPage: async () => ({ action: "post", hostedUrl, token: "fixture-form" }),
  })(new Request(`https://payments.example${authorizeNetPayPagePath("store-a")}/${"a".repeat(32)}.attempt-one`));

  const page = await visit(AUTHORIZE_NET_HOSTED_PRODUCTION_URL);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /form-action https:\/\/accept\.authorize\.net;/);
  assert.match(await page.text(), /<form method="post" action="https:\/\/accept\.authorize\.net\/payment\/payment">/);

  const refused = await visit("https://accept.authorize.net.example/payment/payment");
  assert.equal(refused.status, 503);
  assert.doesNotMatch(await refused.text(), /fixture-form/);
});
