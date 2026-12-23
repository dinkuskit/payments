import assert from "node:assert/strict";
import { createHmac, hkdfSync } from "node:crypto";
import test from "node:test";
import {
  canonicalFinancialEvent, deriveHostProofKeyHex, FINANCIAL_EVENT_PURPOSE, financialEventEvidence, HOST_PROOF_KEY_SETTING,
  parseHostProofKeyRing, signFinancialEvent, verifyFinancialEvent,
} from "../src/direct/evidence.ts";
import { FINANCIAL_OPERATION_TYPES } from "../src/direct/types.ts";

// The D10 vector shared with DinkusKit Commerce. The root is synthetic.
const root = new Uint8Array(32).fill(0x42);
const DERIVED = "a32ec8a77da49a86ff859c87e03caeed85972b74ee04fdd2fd816a7388f63b3e";
const SIGNATURE = "4c7b9324ee6755d9a950a0e8160b4a521a85150f7ae4cbc66b8874b785135690";
const CANONICAL = '{"amountMinor":2500,"currency":"USD","lockVersion":1,"merchantAccountId":"acct_demo_001","mode":"test","operationType":"capture","orderId":"ord_demo_1001","provider":"stripe","providerOpId":"pi_demo_001","storeId":"store_demo_001"}';
const evidence = Object.freeze({
  storeId: "store_demo_001", providerOpId: "pi_demo_001", provider: "stripe", orderId: "ord_demo_1001",
  operationType: "capture", mode: "test", merchantAccountId: "acct_demo_001", lockVersion: 1, currency: "USD", amountMinor: 2500,
});
const ring = { activeKid: "v1", keys: { v1: await deriveHostProofKeyHex(root, "v1") } };
const proof = await signFinancialEvent(evidence, ring);

test("the shared D10 vector matches exactly", () => {
  assert.equal(HOST_PROOF_KEY_SETTING, "host_proof_key");
  assert.equal(FINANCIAL_EVENT_PURPOSE, "dinkuskit.financial_event.v1");
  assert.equal(ring.keys.v1, DERIVED);
  assert.equal(canonicalFinancialEvent(evidence), CANONICAL);
  assert.deepEqual(proof, { kid: "v1", signature: SIGNATURE });
});

test("Node's own crypto agrees with the derived key and the signature", () => {
  assert.equal(Buffer.from(hkdfSync("sha256", root, "dinkuskit/host-proof", "v1", 32)).toString("hex"), DERIVED);
  assert.equal(createHmac("sha256", Buffer.from(DERIVED, "hex")).update(`${FINANCIAL_EVENT_PURPOSE}\n${CANONICAL}`).digest("hex"), SIGNATURE);
});

test("a proof covers every signed field", async () => {
  assert.equal(await verifyFinancialEvent(evidence, proof, ring), true);
  const altered = {
    amountMinor: 2501, currency: "EUR", lockVersion: 2, merchantAccountId: "acct_demo_002", mode: "live",
    operationType: "full_refund", orderId: "ord_demo_1002", provider: "authorize_net", providerOpId: "pi_demo_002", storeId: "store_demo_002",
  };
  assert.deepEqual(Object.keys(altered), Object.keys(JSON.parse(CANONICAL)));
  for (const [field, value] of Object.entries(altered)) {
    assert.equal(await verifyFinancialEvent({ ...evidence, [field]: value }, proof, ring), false, field);
  }
});

test("a proof made for another purpose or with another key is refused", async () => {
  for (const purpose of ["dinkuskit.financial_event.v2", "dinkuskit.label.v1", ""]) {
    const signature = createHmac("sha256", Buffer.from(DERIVED, "hex")).update(`${purpose}\n${CANONICAL}`).digest("hex");
    assert.equal(await verifyFinancialEvent(evidence, { kid: "v1", signature }, ring), false, purpose);
  }
  const other = { activeKid: "v1", keys: { v1: await deriveHostProofKeyHex(new Uint8Array(32).fill(0x43), "v1") } };
  assert.equal(await verifyFinancialEvent(evidence, proof, other), false);
});

test("unknown key IDs and malformed proofs are refused without throwing", async () => {
  for (const kid of ["v2", "", "toString", "__proto__", "constructor", undefined, 1]) {
    assert.equal(await verifyFinancialEvent(evidence, { kid, signature: SIGNATURE }, ring), false, String(kid));
  }
  for (const signature of ["", SIGNATURE.slice(2), `${SIGNATURE}00`, SIGNATURE.toUpperCase(), `${SIGNATURE}\n`, `zz${SIGNATURE.slice(2)}`, null]) {
    assert.equal(await verifyFinancialEvent(evidence, { kid: "v1", signature }, ring), false, String(signature));
  }
  assert.equal(await verifyFinancialEvent(evidence, null, ring), false);
  assert.equal(await verifyFinancialEvent(null, proof, ring), false);
});

test("after rotation the new key signs and older proofs still verify until their key is removed", async () => {
  const v2 = await deriveHostProofKeyHex(root, "v2");
  assert.notEqual(v2, DERIVED);
  const rotated = { activeKid: "v2", keys: { v1: DERIVED, v2 } };
  const renewed = await signFinancialEvent(evidence, rotated);
  assert.equal(renewed.kid, "v2");
  assert.notEqual(renewed.signature, SIGNATURE);
  assert.equal(await verifyFinancialEvent(evidence, renewed, rotated), true);
  assert.equal(await verifyFinancialEvent(evidence, proof, rotated), true);
  assert.equal(await verifyFinancialEvent(evidence, { ...proof, kid: "v2" }, rotated), false);
  assert.equal(await verifyFinancialEvent(evidence, proof, { activeKid: "v2", keys: { v2 } }), false);
});

test("evidence Commerce would refuse is never signed", async () => {
  const bad = {
    amountMinor: [-1, 1.5, NaN, Infinity, 2 ** 53, "2500", null],
    lockVersion: [0, -1, 1.5, "1"],
    currency: ["", "usd", "USDT", null],
    mode: ["sandbox", "", undefined],
    operationType: ["refund", "authorize", "toString", undefined],
    provider: ["paypal", ""],
    orderId: ["", "  ", 7], storeId: [""], merchantAccountId: [""], providerOpId: ["", null],
  };
  for (const [field, values] of Object.entries(bad)) for (const value of values) {
    await assert.rejects(signFinancialEvent({ ...evidence, [field]: value }, ring), { code: "invalid_evidence" }, `${field}=${value}`);
    assert.equal(await verifyFinancialEvent({ ...evidence, [field]: value }, proof, ring), false);
  }
  for (const operationType of FINANCIAL_OPERATION_TYPES) {
    const event = { ...evidence, operationType };
    assert.equal(await verifyFinancialEvent(event, await signFinancialEvent(event, ring), ring), true, operationType);
  }
});

test("only the ten signed fields leave a ledger row", () => {
  const row = { ...evidence, id: "row", leaseOwner: "worker", ackedAt: null };
  assert.equal(JSON.stringify(financialEventEvidence(row)), CANONICAL);
});

test("fields the proof does not cover are refused, and a broken key ring never throws from verify", async () => {
  assert.equal(await verifyFinancialEvent({ ...evidence, ackedAt: null }, proof, ring), false);
  assert.equal(await verifyFinancialEvent(evidence, { ...proof, note: "x" }, ring), false);
  const hidden = Object.defineProperty({ ...evidence, extra: "unsigned" }, "storeId", { enumerable: false });
  assert.equal(await verifyFinancialEvent(hidden, proof, ring), false);
  for (const broken of [null, {}, { activeKid: "v1", keys: null }, { activeKid: "v1", keys: { v1: "short" } }]) {
    assert.equal(await verifyFinancialEvent(evidence, proof, broken), false);
    await assert.rejects(signFinancialEvent(evidence, broken), { code: "invalid_key_ring" });
  }
  await assert.rejects(signFinancialEvent(evidence, { activeKid: " ", keys: { " ": DERIVED } }), { code: "invalid_key_ring" });
});

test("the key ring setting is read strictly and its errors hold no key material", () => {
  assert.deepEqual(parseHostProofKeyRing(JSON.stringify(ring)), ring);
  for (const setting of [
    "", "null", "[]", DERIVED, "{}", JSON.stringify({ activeKid: "v2", keys: { v1: DERIVED } }),
    JSON.stringify({ activeKid: "toString", keys: { v1: DERIVED } }), JSON.stringify({ activeKid: "v1", keys: [DERIVED] }),
    JSON.stringify({ activeKid: "v1", keys: { v1: DERIVED.toUpperCase() } }), JSON.stringify({ activeKid: "v1", keys: { v1: DERIVED.slice(2) } }),
    JSON.stringify({ activeKid: "v1", keys: { v1: DERIVED, v0: "short" } }),
  ]) {
    assert.throws(() => parseHostProofKeyRing(setting), error => {
      assert.equal(error.code, "invalid_key_ring");
      assert.equal(error.cause, undefined);
      return !error.message.includes(DERIVED.slice(0, 8));
    });
  }
});

test("a short root secret cannot make a key", async () => {
  await assert.rejects(deriveHostProofKeyHex(new Uint8Array(31), "v1"), { code: "invalid_root_key" });
  await assert.rejects(deriveHostProofKeyHex(root, ""), { code: "invalid_key_ring" });
});
