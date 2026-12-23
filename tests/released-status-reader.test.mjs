import assert from "node:assert/strict";
import test from "node:test";
import { decodeStatus } from "./helpers/released-status-reader.ts";

test("decodes every status state and preserves only the public status shape", () => {
  for (const state of [
    "disconnected",
    "connecting",
    "setup_required",
    "ready",
    "checking",
    "action_required",
    "recovery_required",
  ]) {
    assert.deepEqual(decodeStatus({ state, mode: "test" }), { state, mode: "test" });
  }
  assert.deepEqual(
    decodeStatus({ state: "ready", mode: "live", bindingRef: "binding-1" }),
    { state: "ready", mode: "live", bindingRef: "binding-1" },
  );
  assert.deepEqual(
    decodeStatus({
      state: "ready",
      mode: "test",
      bindingRef: "binding-1",
      connectionEvidence: { provider: "stripe", mode: "test", result: "verified", accountRef: "acct_one" },
    }),
    {
      state: "ready",
      mode: "test",
      bindingRef: "binding-1",
      connectionEvidence: { provider: "stripe", mode: "test", result: "verified", accountRef: "acct_one" },
    },
  );
  assert.deepEqual(
    decodeStatus({
      state: "ready",
      mode: "test",
      connectionEvidence: { provider: "authorize_net", mode: "test", result: "unsupported" },
    }),
    {
      state: "ready",
      mode: "test",
      connectionEvidence: { provider: "authorize_net", mode: "test", result: "unsupported" },
    },
  );
});

test("rejects provider fields, missing fields, invalid modes, and extra fields", () => {
  for (const value of [
    { state: "ready", mode: "test", providerId: "stripe" },
    { state: "ready" },
    { state: "ready", mode: "sandbox" },
    { state: "ready", mode: "test", connectionEvidence: { provider: "stripe", mode: "test", result: "unsupported" } },
    { state: "checking", mode: "test", connectionEvidence: { provider: "stripe", mode: "test", result: "unknown" } },
    { state: "unknown", mode: "test" },
    { state: "ready", mode: "test", bindingRef: "" },
    { state: "ready", mode: "test", connectionEvidence: { provider: "stripe", mode: "live", result: "verified", accountRef: "acct_one" } },
    { state: "ready", mode: "test", connectionEvidence: { provider: "stripe", mode: "test", result: "verified" } },
    { state: "ready", mode: "test", connectionEvidence: { provider: "stripe", mode: "test", result: "verified", accountRef: "merchant-one" } },
    { state: "ready", mode: "test", connectionEvidence: { provider: "authorize_net", mode: "test", result: "verified" } },
    { state: "ready", mode: "test", connectionEvidence: { provider: "authorize_net", mode: "test", result: "unsupported", accountRef: "merchant-one" } },
    { state: "action_required", mode: "test", connectionEvidence: { provider: "stripe", mode: "test", result: "verified", accountRef: "acct_one" } },
    { state: "ready", mode: "test", connectionEvidence: { provider: "stripe", mode: "test", result: "unknown", accountRef: "acct_one" } },
  ]) {
    assert.throws(() => decodeStatus(value), /invalid_status/);
  }
});

test("legacy status has no fabricated evidence", () => {
  assert.deepEqual(decodeStatus({ state: "ready", mode: "live" }), { state: "ready", mode: "live" });
});


const paidAt = Date.UTC(2026, 9, 11, 14, 31, 5);
const stripeEvidence = { provider: "stripe", mode: "test", result: "verified", accountRef: "acct_one" };
const recorded = { provider: "stripe", total: { currency: "USD", minor: "1200" }, paidAt, state: "recorded" };
function withTestOrder(testOrder, overrides = {}) {
  return { state: "ready", mode: "test", bindingRef: "binding-1", connectionEvidence: stripeEvidence, testOrder, ...overrides };
}

test("decodes the business country only as null or a listed code, never beside Authorize.net", () => {
  for (const businessCountry of [null, "GB"]) {
    const value = { state: "disconnected", mode: "test", businessCountry };
    assert.deepEqual(decodeStatus(value), value);
  }
  for (const businessCountry of ["", "gb", "XX", "toString", 44, ["GB"]]) {
    assert.throws(() => decodeStatus({ state: "disconnected", mode: "test", businessCountry }), /invalid_status/);
  }
  assert.throws(() => decodeStatus({ state: "ready", mode: "test", bindingRef: "b", businessCountry: null,
    connectionEvidence: { provider: "authorize_net", mode: "test", result: "unsupported" } }), /invalid_status/);
});

test("decodes TEST-order evidence only for the connected TEST binding and its provider", () => {
  for (const state of ["awaiting_notice", "awaiting_commerce", "recorded"]) {
    const value = withTestOrder({ ...recorded, state });
    assert.deepEqual(decodeStatus(value), value);
  }
  const authorizeNet = withTestOrder({ ...recorded, provider: "authorize_net" }, {
    connectionEvidence: { provider: "authorize_net", mode: "test", result: "unsupported" },
  });
  assert.deepEqual(decodeStatus(authorizeNet), authorizeNet);
  // The order stays shown while the connection itself is being rechecked.
  const checking = { state: "checking", mode: "test", bindingRef: "binding-1", testOrder: recorded };
  assert.deepEqual(decodeStatus(checking), checking);

  for (const testOrder of [
    { ...recorded, orderNumber: "1001" },
    { provider: "stripe", total: recorded.total, paidAt },
    { ...recorded, provider: "paypal" },
    { ...recorded, total: { currency: "EUR", minor: "1200" } },
    { ...recorded, total: { currency: "USD", minor: "0" } },
    { ...recorded, total: { currency: "USD", minor: "012" } },
    { ...recorded, total: { currency: "USD", minor: 1200 } },
    { ...recorded, total: { currency: "USD", minor: "9007199254740993" } },
    { ...recorded, total: { currency: "USD", minor: "1200", tax: "0" } },
    { ...recorded, paidAt: 0 },
    { ...recorded, paidAt: 1.5 },
    { ...recorded, paidAt: 8_640_000_000_000_001 },
    { ...recorded, paidAt: "2026-10-11" },
    { ...recorded, state: "paid" },
    [],
    null,
  ]) {
    assert.throws(() => decodeStatus(withTestOrder(testOrder)), /invalid_status/);
  }
  assert.throws(() => decodeStatus(withTestOrder(recorded, {
    mode: "live", connectionEvidence: { ...stripeEvidence, mode: "live" },
  })), /invalid_status/);
  assert.throws(() => decodeStatus(withTestOrder(recorded, { bindingRef: undefined })), /invalid_status/);
  assert.throws(() => decodeStatus(withTestOrder({ ...recorded, provider: "authorize_net" })), /invalid_status/);
});

