import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "jsonc-parser";
import { checkPluginBytes, PLUGIN_BYTE_BUDGET } from "../scripts/build-plugin.mjs";
import {
  acknowledgeLedgerEvent, buildLedgerRecord, claimDueAttempts, claimDueLedgerEvents, claimDueOperations, createAttempt,
  createReversalOperation, insertLedgerEvent, releaseLease, rescheduleDue, saveProgress,
} from "../src/direct/ledger.ts";

// Real storage behavior is proven in direct-ledger-runtime.test.ts. These tests
// cover input rules, call counts and lost answers, which need a fake.
const NOW = 1_800_000_000_000;
const identity = {
  provider: "stripe", merchantAccountId: "acct_demo_001", mode: "test", storeId: "store_demo_001",
  orderId: "ord_demo_1001", lockVersion: 1, amountMinor: 2500, currency: "USD",
};
const event = { ...identity, operationType: "capture", providerOpId: "pi_demo_001", observedAt: NOW };
const attempt = { ...identity, id: "attempt-1", invoiceRef: "invoice-1", dueAt: NOW };
const reversal = { ...identity, id: "command-1", operationType: "void", paymentId: "pi_demo_001", refundRef: "refund-1", dueAt: NOW };
const claimOptions = { now: NOW, limit: 2, leaseMs: 45_000, leaseOwner: "worker" };

function fakeRows(overrides = {}) {
  const saved = new Map();
  const calls = [];
  const matches = (row, where) => Object.entries(where).every(([field, want]) => {
    if (want === null) return row[field] == null;
    if (typeof want !== "object") return row[field] === want;
    return row[field] !== null && (want.lt === undefined || row[field] < want.lt) && (want.lte === undefined || row[field] <= want.lte) && (want.gte === undefined || row[field] >= want.gte);
  });
  const rows = {
    async get(id) { return structuredClone(saved.get(id) ?? null); },
    async compareAndSet(id, revision, data) {
      assert.equal(revision, null, "rows are only ever created this way");
      if (saved.has(id)) return { applied: false };
      saved.set(id, structuredClone(data));
      return { applied: true };
    },
    async updateIf(id, { where, set, delta = {} }) {
      const row = saved.get(id);
      if (!row || !matches(row, where)) return { applied: false };
      Object.assign(row, set);
      for (const [field, { inc }] of Object.entries(delta)) row[field] += inc;
      return { applied: true, data: structuredClone(row) };
    },
    async query({ where, limit, cursor = "0" }) {
      const items = [...saved].filter(([, row]) => matches(row, where)).map(([id, data]) => ({ id, data: structuredClone(data) }));
      items.sort((a, b) => a.data.dueAt < b.data.dueAt ? -1 : 1);
      const end = Number(cursor) + limit;
      return { items: items.slice(Number(cursor), end), ...(items.length > end ? { cursor: String(end) } : {}) };
    },
    ...overrides,
  };
  const counted = Object.fromEntries(Object.entries(rows).map(([name, method]) => [name, (...args) => { calls.push(name); return method(...args); }]));
  return { rows: counted, saved, calls };
}

test("the manifest declares the ledger storage and proof key, and adds no provider host", async () => {
  const read = async path => parse(await readFile(new URL(path, import.meta.url), "utf8"));
  const manifest = await read("../emdash-plugin.jsonc");
  assert.deepEqual(manifest.storage, {
    attempts: { indexes: ["dueAt", "paymentId"], uniqueIndexes: ["invoiceRef"] },
    ledger: { indexes: ["dueAt", "orderId"] },
    operations: { indexes: ["dueAt", "orderId"], uniqueIndexes: ["refundRef"] },
    cursors: { indexes: [] },
  });
  assert.equal(manifest.admin.settingsSchema.host_proof_key.type, "secret");
  assert.deepEqual(manifest.allowedHosts, ["dinkuskit.com", "payments.dinkuskit.com"]);
  // The runtime tests prove the fixture's storage, so it has to be the shipped one.
  const fixture = await read("fixtures/direct-ledger/emdash-plugin.jsonc");
  assert.deepEqual(fixture.storage, manifest.storage);
  assert.deepEqual(fixture.admin.settingsSchema.host_proof_key, manifest.admin.settingsSchema.host_proof_key);
});

test("a ledger row has the agreed ID and starts due, unleased and unacknowledged", () => {
  const at = new Date(NOW).toISOString();
  const { observedAt, ...evidence } = event;
  assert.deepEqual(buildLedgerRecord(event), {
    ...evidence, id: "stripe:acct_demo_001:test:capture:pi_demo_001",
    dueAt: at, leaseUntil: 0, leaseOwner: null, attempts: 0, ackedAt: null, createdAt: at, updatedAt: at,
  });
});

test("ledger IDs cannot collide through a colon", async () => {
  assert.equal(buildLedgerRecord({ ...event, providerOpId: "a:b" }).id, "stripe:acct_demo_001:test:capture:a:b");
  const { rows } = fakeRows();
  const merchantAccountId = "acct:test";
  assert.throws(() => buildLedgerRecord({ ...event, merchantAccountId }), { code: "invalid_record" });
  await assert.rejects(createAttempt(rows, { ...attempt, merchantAccountId }, NOW), { code: "invalid_record" });
  await assert.rejects(createReversalOperation(rows, { ...reversal, merchantAccountId }, NOW), { code: "invalid_record" });
});

test("facts the ledger could not record are refused before anything is saved", async () => {
  const { rows, calls } = fakeRows();
  for (const change of [{ amountMinor: 1.5 }, { currency: "usd" }, { lockVersion: 0 }, { mode: "sandbox" }]) {
    assert.throws(() => buildLedgerRecord({ ...event, ...change }), { code: "invalid_evidence" });
    await assert.rejects(createAttempt(rows, { ...attempt, ...change }, NOW), { code: "invalid_evidence" });
    await assert.rejects(createReversalOperation(rows, { ...reversal, ...change }, NOW), { code: "invalid_evidence" });
  }
  await assert.rejects(createAttempt(rows, { ...attempt, invoiceRef: "" }, NOW), { code: "invalid_record" });
  await assert.rejects(createAttempt(rows, { ...attempt, dueAt: null }, NOW), { code: "invalid_record" });
  await assert.rejects(createReversalOperation(rows, { ...reversal, operationType: "capture" }, NOW), { code: "invalid_record" });
  await assert.rejects(createReversalOperation(rows, { ...reversal, refundRef: " " }, NOW), { code: "invalid_record" });
  for (const change of [{ currency: "EUR" }, { amountMinor: 0 }, { id: "x".repeat(1025) }]) {
    await assert.rejects(createAttempt(rows, { ...attempt, ...change }, NOW), { code: "invalid_record" });
    await assert.rejects(createReversalOperation(rows, { ...reversal, ...change }, NOW), { code: "invalid_record" });
  }
  assert.throws(() => buildLedgerRecord({ ...event, providerOpId: "x".repeat(1024) }), { code: "invalid_record" });
  assert.deepEqual(calls, []);
});

test("caller data cannot set lease, status or acknowledgement fields", async () => {
  const forged = { leaseUntil: null, leaseOwner: "x", attempts: 9, status: "paid", ackedAt: "now", extra: 1 };
  const { rows } = fakeRows();
  const { record } = await createAttempt(rows, { ...attempt, ...forged }, NOW);
  assert.deepEqual([record.leaseUntil, record.leaseOwner, record.attempts, record.status, "extra" in record], [0, null, 0, "creating", false]);
  const row = buildLedgerRecord({ ...event, ...forged });
  assert.deepEqual([row.leaseUntil, row.leaseOwner, row.attempts, row.ackedAt, "extra" in row], [0, null, 0, null, false]);
});

test("a create whose answer was lost is reported as already saved", async () => {
  const fake = fakeRows();
  const { rows } = fakeRows({
    ...fake.rows,
    async compareAndSet(...args) { await fake.rows.compareAndSet(...args); throw new Error("connection lost"); },
  });
  const result = await insertLedgerEvent(rows, event);
  assert.equal(result.created, false);
  assert.equal(result.conflict, false);
});

test("a storage failure is passed on, not reported as a duplicate", async () => {
  const { rows, saved } = fakeRows({ async compareAndSet() { throw new Error("storage down"); } });
  await assert.rejects(createAttempt(rows, attempt, NOW), /storage down/);
  await assert.rejects(insertLedgerEvent(rows, event), /storage down/);
  saved.set("other", { invoiceRef: attempt.invoiceRef });
  await assert.rejects(createAttempt(rows, attempt, NOW), { code: "duplicate_reference" });
});

test("a claim costs one query and at most `limit` writes, even when every row is lost to a race", async () => {
  const { rows, calls } = fakeRows({ async updateIf() { return { applied: false }; } });
  for (let index = 0; index < 10; index += 1) await insertLedgerEvent(rows, { ...event, providerOpId: `op-${index}` });
  calls.length = 0;
  assert.deepEqual(await claimDueLedgerEvents(rows, claimOptions), []);
  assert.deepEqual(calls, ["query", "updateIf", "updateIf"]);
});

test("rows behind a full page of leased rows can still be claimed", async () => {
  const { rows, saved, calls } = fakeRows();
  for (let index = 0; index < 130; index += 1) await insertLedgerEvent(rows, { ...event, providerOpId: `op-${index}`, observedAt: NOW - 1000 + index });
  for (const row of [...saved.values()].slice(0, 120)) row.leaseUntil = NOW + 45_000;
  calls.length = 0;
  assert.deepEqual((await claimDueLedgerEvents(rows, claimOptions)).map(row => row.providerOpId), ["op-120", "op-121"]);
  assert.deepEqual(calls, ["query", "query", "updateIf", "updateIf"]);
});

test("rows leased before a storage error are still returned", async () => {
  const fake = fakeRows();
  for (const providerOpId of ["one", "two"]) await insertLedgerEvent(fake.rows, { ...event, providerOpId });
  let writes = 0;
  const failAfter = count => ({ ...fake.rows, async updateIf(...args) {
    if ((writes += 1) > count) throw new Error("storage down");
    return fake.rows.updateIf(...args);
  } });
  assert.equal((await claimDueLedgerEvents(failAfter(1), claimOptions)).length, 1);
  writes = 0;
  await assert.rejects(claimDueLedgerEvents(failAfter(0), { ...claimOptions, leaseOwner: "other" }), /storage down/);
});

test("bad claim options are refused before storage is read", async () => {
  const { rows, calls } = fakeRows();
  for (const change of [
    { limit: 0 }, { limit: 21 }, { limit: 1.5 }, { leaseMs: 0 }, { leaseMs: -1 }, { leaseMs: Infinity }, { leaseMs: Number.MAX_SAFE_INTEGER },
    { leaseOwner: "" }, { now: NaN }, { now: 0 },
  ]) await assert.rejects(claimDueAttempts(rows, { ...claimOptions, ...change }), { code: "invalid_claim" });
  assert.deepEqual(calls, []);
});

test("a row nobody claimed cannot be released, rescheduled or acknowledged", async () => {
  const { rows, saved } = fakeRows();
  const { record } = await insertLedgerEvent(rows, event);
  assert.equal(await releaseLease(rows, record, NOW), false);
  assert.equal(await rescheduleDue(rows, record, null, NOW), false);
  assert.equal(await acknowledgeLedgerEvent(rows, record, NOW), false);
  assert.equal(await acknowledgeLedgerEvent(rows, { ...record, id: "missing" }, NOW), false);
  assert.deepEqual(saved.get(record.id), record);
});

test("a whole row or an empty value cannot be saved as progress", async () => {
  const { rows, saved, calls } = fakeRows();
  await createReversalOperation(rows, reversal, NOW);
  const [held] = await claimDueOperations(rows, claimOptions);
  const before = structuredClone(saved.get(held.id));
  calls.length = 0;
  for (const progress of [{ ...held, status: "sending" }, { attempts: 0 }, { status: null }, { status: "" }, { status: "paid" }, { providerOpId: " " },
    { paymentId: null }, { paymentId: "pi_other" }, null]) {
    await assert.rejects(saveProgress(rows, held, progress, { now: NOW, leaseMs: 45_000 }), { code: "invalid_record" });
    await assert.rejects(rescheduleDue(rows, held, null, NOW, progress), { code: "invalid_record" });
  }
  await assert.rejects(saveProgress(rows, held, { status: "sending" }, { now: NOW, leaseMs: 0 }), { code: "invalid_record" });
  await insertLedgerEvent(rows, event);
  const [ledgerRow] = await claimDueLedgerEvents(rows, claimOptions);
  calls.length = 0;
  await assert.rejects(rescheduleDue(rows, ledgerRow, null, NOW, { providerOpId: null }), { code: "invalid_record" });
  assert.deepEqual(calls, []);
  assert.deepEqual(saved.get(held.id), before);
});

test("progress skips undefined fields and allows each kind of row its own", async () => {
  const { rows, saved } = fakeRows();
  await createReversalOperation(rows, reversal, NOW);
  const [operation] = await claimDueOperations(rows, claimOptions);
  assert.equal(await rescheduleDue(rows, operation, null, NOW, { status: "done", providerOpId: "re_demo_001", reason: undefined }), true);
  assert.equal(saved.get(operation.id).status, "done");
  await createAttempt(rows, attempt, NOW);
  const [claimed] = await claimDueAttempts(rows, claimOptions);
  assert.equal(await saveProgress(rows, claimed, { status: "open", paymentId: "pi_demo_001" }, { now: NOW, leaseMs: 45_000 }), true);
  assert.equal(saved.get(claimed.id).paymentId, "pi_demo_001");
  await assert.rejects(saveProgress(rows, claimed, { status: "sending" }, { now: NOW, leaseMs: 45_000 }), { code: "invalid_record" });
});

test("a build over the 120 KiB plugin budget fails", async t => {
  const dir = await mkdtemp(join(tmpdir(), "payments-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "plugin.mjs");
  assert.equal(PLUGIN_BYTE_BUDGET, 120 * 1024);
  await writeFile(path, Buffer.alloc(PLUGIN_BYTE_BUDGET));
  assert.equal(await checkPluginBytes(path), PLUGIN_BYTE_BUDGET);
  await writeFile(path, Buffer.alloc(PLUGIN_BYTE_BUDGET + 1));
  await assert.rejects(checkPluginBytes(path), /122881 bytes, 1 over the 122880-byte plugin budget/);
});
