import assert from "node:assert/strict";
import test from "node:test";
import { authorizeNetConfig } from "../src/authorize-net/config.ts";
import { authorizeNetEndpoints, createAuthorizeNetGateway } from "../src/authorize-net/checkout.ts";

const bindings = {
  AUTHORIZE_NET_API_LOGIN_ID: "fixture-login",
  AUTHORIZE_NET_TRANSACTION_KEY: "fixture-transaction",
  AUTHORIZE_NET_SIGNATURE_KEY: "fixture-signature",
  AUTHORIZE_NET_MERCHANT_ID: "fixture-merchant",
};

test("omitted mode, sandbox and legacy test share the TEST binding and sandbox endpoints", () => {
  for (const mode of [undefined, "sandbox", "test"]) {
    assert.equal(authorizeNetConfig({ ...bindings, AUTHORIZE_NET_MODE: mode }).mode, "test");
    assert.deepEqual(authorizeNetEndpoints(mode), {
      api: "https://apitest.authorize.net/xml/v1/request.api",
      hosted: "https://test.authorize.net/payment/payment",
    });
  }
});

test("only literal live selects the production API and Accept Hosted pair", () => {
  const live = authorizeNetConfig({ ...bindings, AUTHORIZE_NET_MODE: "live" });
  assert.deepEqual(live, { mode: "live", merchantId: "fixture-merchant" });
  assert.deepEqual(authorizeNetEndpoints(live.mode), {
    api: "https://api.authorize.net/xml/v1/request.api",
    hosted: "https://accept.authorize.net/payment/payment",
  });
  for (const mode of [null, "", " ", "LIVE", "live ", " live", "production", 1, true, ["live"]]) {
    assert.throws(() => authorizeNetConfig({ ...bindings, AUTHORIZE_NET_MODE: mode }), { message: "invalid_mode" });
    assert.throws(() => authorizeNetEndpoints(mode), { message: "invalid_mode" });
  }
});

test("live requires all secrets and a distinct public merchant ID; errors contain only codes", () => {
  const live = { ...bindings, AUTHORIZE_NET_MODE: "live" };
  for (const field of Object.keys(bindings)) {
    for (const value of [undefined, "", " \t", " padded", 123]) {
      assert.throws(() => authorizeNetConfig({ ...live, [field]: value }), {
        message: field === "AUTHORIZE_NET_MERCHANT_ID" ? "invalid_merchant_id" : "missing_credentials",
      });
    }
  }
  for (const value of [live.AUTHORIZE_NET_API_LOGIN_ID, live.AUTHORIZE_NET_TRANSACTION_KEY, live.AUTHORIZE_NET_SIGNATURE_KEY, "x".repeat(201)]) {
    assert.throws(() => authorizeNetConfig({ ...live, AUTHORIZE_NET_MERCHANT_ID: value }), { message: "invalid_merchant_id" });
  }
  assert.throws(() => createAuthorizeNetGateway({ mode: "live", merchantCurrency: "USD", apiLoginId: " ", transactionKey: "fixture" }),
    { message: "missing_credentials" });
});
