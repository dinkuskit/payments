import assert from "node:assert/strict";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { env } from "cloudflare:test";
import { isEncryptedPluginSetting } from "emdash";
import { afterEach, beforeEach, test, vi } from "vitest";
import { deriveHostProofKeyHex, verifyFinancialEvent } from "../src/direct/evidence.js";
import type { CreateResult, LedgerFacts, NewAttempt, NewReversalOperation } from "../src/direct/ledger.js";
import type {
  DirectAttemptRecord, FinancialEventEvidence, HostProofKeyRing, ReversalOperationRecord, SettlementLedgerRecord,
  SignedFinancialProof,
} from "../src/direct/types.js";
import { buyButton, buyLock } from "../src/direct/standalone.js";
import type { LedgerCall } from "./fixtures/direct-ledger/src/plugin.js";

// Every call runs src/direct inside EmDash's real sandbox, through the real
// PluginBridge, against a local D1 database.
const NOW = 1_800_000_000_000;
const LEASE = 45_000;
const RACERS = 50;

const encryptionKey = `emdash_enc_v1_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
process.env.EMDASH_ENCRYPTION_KEY = encryptionKey;
(env as unknown as Record<string, unknown>).EMDASH_ENCRYPTION_KEY = encryptionKey;
const db = (env as unknown as { DB: D1Database }).DB;

let host: Awaited<ReturnType<typeof createPluginRuntimeTestHost>>;
beforeEach(async () => { host = await createPluginRuntimeTestHost({ site: { url: "https://shop.example" } }); });
afterEach(async () => { await host.dispose(); });

type Reply<T> = { value: T; error?: undefined } | { value?: undefined; error: string };
async function send<T>(call: LedgerCall): Promise<Reply<T>> {
  const response = await host.actions.routes.request("ledger", { method: "POST", body: call });
  const body = await response.json() as { data: Reply<T> };
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.data;
}
async function ok<T>(call: LedgerCall): Promise<T> {
  const reply = await send<T>(call);
  assert.equal(reply.error, undefined);
  return reply.value as T;
}
const race = <T>(call: (index: number) => LedgerCall, racers = RACERS) =>
  Promise.all(Array.from({ length: racers }, (_, index) => send<T>(call(index))));

const identity = {
  provider: "stripe", merchantAccountId: "acct_demo_001", mode: "test", storeId: "store_demo_001",
  orderId: "ord_demo_1001", lockVersion: 1, amountMinor: 2500, currency: "USD",
} as const;
const event = (changes: Partial<LedgerFacts> = {}): LedgerFacts =>
  ({ ...identity, operationType: "capture", providerOpId: "pi_demo_001", observedAt: NOW, ...changes });
const attempt = (changes: Partial<NewAttempt> = {}): NewAttempt =>
  ({
    ...identity, id: "attempt-1", invoiceRef: "invoice-1", fingerprint: "synthetic-fingerprint", request: "mode=payment",
    requestExpiresAt: 1_800_001_845, dueAt: NOW, ...changes,
  });
const reversal = (changes: Partial<NewReversalOperation> = {}): NewReversalOperation =>
  ({ ...identity, id: "command-1", operationType: "full_refund", attemptId: "attempt-1", paymentId: "pi_demo_001", refundRef: "refund-1", dueAt: NOW, ...changes });
const EVENT_ID = "stripe:acct_demo_001:test:capture:pi_demo_001";

const insert = (changes?: Partial<LedgerFacts>) => ok<CreateResult<SettlementLedgerRecord>>({ op: "event", facts: event(changes) });
const claim = (leaseOwner: string, now = NOW, limit = 1) =>
  ok<SettlementLedgerRecord[]>({ op: "claim", rows: "ledger", options: { now, limit, leaseMs: LEASE, leaseOwner } });
const saved = () => host.inspect.storage.get<SettlementLedgerRecord>("ledger", EVENT_ID);

test("concurrent inserts of one ledger event create exactly one row", async () => {
  const results = await race<CreateResult<SettlementLedgerRecord>>(() => ({ op: "event", facts: event() }));
  assert.equal(results.filter(result => result.value?.created).length, 1);
  assert.equal(results.filter(result => result.value?.created === false && !result.value.conflict).length, RACERS - 1);
  assert.deepEqual((await host.inspect.storage.list("ledger")).map(row => row.id), [EVENT_ID]);
});

test("a repeat with a different amount is flagged and changes nothing", async () => {
  await insert();
  const repeat = await insert({ amountMinor: 9900 });
  assert.ok(!repeat.created && repeat.conflict);
  assert.equal(repeat.existing.amountMinor, 2500);
  assert.equal((await saved())?.amountMinor, 2500);
});

test("concurrent claims of one due row give exactly one lease in every collection", async () => {
  await insert();
  await ok({ op: "attempt", facts: attempt(), now: NOW });
  await ok({ op: "reversal", facts: reversal(), now: NOW });
  for (const rows of ["ledger", "attempts", "operations"] as const) {
    const results = await race<SettlementLedgerRecord[]>(index => (
      { op: "claim", rows, options: { now: NOW, limit: 1, leaseMs: LEASE, leaseOwner: `worker-${index}` } }));
    const won = results.flatMap(result => result.value ?? []);
    assert.equal(won.length, 1, rows);
    assert.equal(won[0].leaseUntil, NOW + LEASE);
    assert.equal(won[0].attempts, 1);
  }
});

test("an expired lease can be taken over, and the old owner can then write nothing", async () => {
  await insert();
  const [first] = await claim("worker-a");
  assert.deepEqual(await claim("worker-b", NOW + LEASE), [], "the lease holds through its last millisecond");
  const later = NOW + LEASE + 1;
  const [second] = await claim("worker-b", later);
  assert.equal(second.leaseOwner, "worker-b");

  const before = await saved();
  assert.equal(await ok({ op: "release", held: first, now: later }), false);
  assert.equal(await ok({ op: "reschedule", held: first, dueAt: null, now: later }), false);
  assert.equal(await ok({ op: "ack", held: first, now: later }), false);
  assert.deepEqual(await saved(), before);

  assert.equal(await ok({ op: "ack", held: second, now: later }), true);
  const acked = await saved();
  assert.equal(acked?.ackedAt, new Date(later).toISOString());
  assert.equal(acked?.dueAt, null);
  assert.equal(await ok({ op: "ack", held: first, now: later + 5 }), true, "already recorded by Commerce");
  assert.deepEqual(await saved(), acked, "a repeated acknowledgement changes nothing");
  assert.deepEqual(await claim("worker-c", later + 10 * LEASE), []);
});

test("a stale claim is refused even when the same owner reclaims in the same millisecond", async () => {
  await insert();
  const [first] = await claim("worker");
  assert.equal(await ok({ op: "release", held: first, now: NOW }), true);
  const [second] = await claim("worker");
  assert.deepEqual([second.leaseOwner, second.leaseUntil], [first.leaseOwner, first.leaseUntil]);
  assert.equal(await ok({ op: "reschedule", held: first, dueAt: null, now: NOW }), false);
  assert.equal(await ok({ op: "reschedule", held: second, dueAt: NOW + 60_000, now: NOW }), true);
  assert.deepEqual(await claim("worker", NOW + 59_999), []);
  assert.equal((await claim("worker", NOW + 60_000))[0].attempts, 3);
});

test("a duplicate invoiceRef or refundRef is refused, and an identical retry is not an error", async () => {
  await ok({ op: "attempt", facts: attempt(), now: NOW });
  await ok({ op: "reversal", facts: reversal(), now: NOW });
  assert.equal((await send({ op: "attempt", facts: attempt({ id: "attempt-2" }), now: NOW })).error, "duplicate_reference");
  assert.equal((await send({ op: "reversal", facts: reversal({ id: "command-2" }), now: NOW })).error, "duplicate_reference");
  const retry = await ok<CreateResult<DirectAttemptRecord>>({ op: "attempt", facts: attempt(), now: NOW + 1 });
  assert.ok(!retry.created && !retry.conflict);
  const changed = await ok<CreateResult<ReversalOperationRecord>>({ op: "reversal", facts: reversal({ amountMinor: 1 }), now: NOW });
  assert.ok(!changed.created && changed.conflict);
  assert.equal((await host.inspect.storage.list("attempts")).length, 1);
  assert.equal((await host.inspect.storage.list("operations")).length, 1);
});

test("concurrent attempts race cleanly on the same ID and on the same invoiceRef", async () => {
  const same = await race<CreateResult<DirectAttemptRecord>>(() => ({ op: "attempt", facts: attempt(), now: NOW }));
  assert.equal(same.filter(result => result.value?.created).length, 1);
  assert.equal(same.filter(result => result.value?.created === false).length, RACERS - 1);

  // Fewer racers: workerd logs a stack trace for each insert the index refuses.
  const shared = await race<CreateResult<DirectAttemptRecord>>(index => (
    { op: "attempt", facts: attempt({ id: `other-${index}`, invoiceRef: "invoice-2" }), now: NOW }), 5);
  assert.equal(shared.filter(result => result.value?.created).length, 1);
  assert.equal(shared.filter(result => result.error === "duplicate_reference").length, 4);
});

test("claims return only due rows, oldest first, and leased rows do not hide the rest", async () => {
  for (const [providerOpId, observedAt] of [["third", NOW - 1], ["first", NOW - 30], ["future", NOW + 1], ["second", NOW - 20]] as const) {
    await insert({ providerOpId, observedAt });
  }
  const ids = async (owner: string, limit: number) => (await claim(owner, NOW, limit)).map(row => row.providerOpId);
  assert.deepEqual(await ids("worker-a", 2), ["first", "second"]);
  assert.deepEqual(await ids("worker-b", 2), ["third"]);
  assert.deepEqual(await ids("worker-c", 2), []);
});

test("a due row behind more than a page of leased rows is found through EmDash's cursor", async () => {
  const last = await insert({ providerOpId: "last" });
  assert.ok(last.created);
  await db.batch(Array.from({ length: 105 }, (_, index) => db.prepare(
    "INSERT INTO _plugin_storage (plugin_id, collection, id, data, revision, created_at, updated_at) VALUES (?, 'ledger', ?, ?, 'r', 'now', 'now')",
  ).bind(host.manifest.id, `leased-${index}`, JSON.stringify({
    ...last.record, id: `leased-${index}`, dueAt: new Date(NOW - 1000).toISOString(), leaseUntil: NOW + LEASE, leaseOwner: "other",
  }))));
  assert.deepEqual((await claim("worker", NOW, 5)).map(row => row.providerOpId), ["last"]);
});

test("the claim query EmDash really runs seeks the dueAt index instead of reading every row", async () => {
  await insert();
  const prepare = vi.spyOn(Object.getPrototypeOf(db) as D1Database, "prepare");
  let sql: string | undefined;
  try {
    await claim("worker");
    sql = prepare.mock.calls.map(([statement]) => statement).find(statement => /^select .*order by/i.test(statement));
  } finally {
    prepare.mockRestore();
  }
  assert.ok(sql, "the claim's query was captured");
  const settled = Array.from({ length: 1000 }, (_, index) => db.prepare(
    "INSERT INTO _plugin_storage (plugin_id, collection, id, data, revision, created_at, updated_at) VALUES (?, 'ledger', ?, ?, 'r', 'now', 'now')",
  ).bind(host.manifest.id, `settled-${index}`, JSON.stringify({ dueAt: null, leaseUntil: 0 })));
  await db.batch(settled);
  const bound = [host.manifest.id, "ledger", new Date(NOW).toISOString(), 101];
  const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...bound).all<{ detail: string }>();
  assert.match(plan.results.map(row => row.detail).join("\n"), /dueAt \(plugin_id=\? AND collection=\? AND <expr><\?\)/);
  const result = await db.prepare(sql).bind(...bound).all();
  assert.equal(result.results.length, 1);
  assert.ok(result.meta.rows_read < 10, `${result.meta.rows_read} rows read`);
});

test("a refund is marked sending and finished only by the worker holding it", async () => {
  await ok({ op: "reversal", facts: reversal(), now: NOW });
  const take = async (leaseOwner: string, now: number) => (await ok<ReversalOperationRecord[]>(
    { op: "claim", rows: "operations", options: { now, limit: 1, leaseMs: LEASE, leaseOwner } }))[0];
  const sending = { status: "sending", sentAt: new Date(NOW).toISOString() } as const;
  const first = await take("worker-a", NOW);
  assert.equal(await ok({ op: "progress", held: first, progress: sending, now: NOW + LEASE, leaseMs: LEASE }), true);
  assert.equal(await take("worker-b", NOW + LEASE + 1), undefined, "saving progress renews the lease");

  const later = NOW + 2 * LEASE + 1;
  assert.equal(await ok({ op: "progress", held: first, progress: sending, now: later, leaseMs: LEASE }), false,
    "an expired lease starts no provider call, even before someone takes over");
  const second = await take("worker-b", later);
  assert.equal(second.status, "sending", "the next worker can see a call may have been made");
  assert.equal(await ok({ op: "progress", held: first, progress: { status: "intent" }, now: later, leaseMs: LEASE }), false);
  assert.equal(await ok({ op: "finish", held: first, progress: { status: "refused" }, now: later }), false);
  assert.equal(await ok({ op: "finish", held: second, progress: { status: "done", providerOpId: "re_demo_001" }, now: later }), true);
  const done = await host.inspect.storage.get<ReversalOperationRecord>("operations", "command-1");
  assert.deepEqual([done?.status, done?.providerOpId, done?.dueAt, done?.leaseOwner], ["done", "re_demo_001", null, null]);
});

test("a whole-row write based on a read from before an update is refused", async () => {
  await insert();
  assert.deepEqual(await ok({ op: "staleRevisionWrite", id: EVENT_ID }), { updated: true, stale: { applied: false } });
});

test("a ledger row is signed on demand with the encrypted key ring, and no proof is stored", async () => {
  const ring: HostProofKeyRing = {
    activeKid: "v1", keys: { v1: await deriveHostProofKeyHex(new Uint8Array(32).fill(0x42), "v1") },
  };
  await insert();
  assert.equal((await send({ op: "sign", id: EVENT_ID })).error, "invalid_key_ring", "no key, no proof");
  await host.actions.plugin.updateSettings({ host_proof_key: JSON.stringify(ring) });
  assert.ok(isEncryptedPluginSetting(await host.inspect.settings.raw("host_proof_key")));

  const before = await saved();
  const { evidence, proof } = await ok<{ evidence: FinancialEventEvidence; proof: SignedFinancialProof }>({ op: "sign", id: EVENT_ID });
  assert.equal(proof.signature, "4c7b9324ee6755d9a950a0e8160b4a521a85150f7ae4cbc66b8874b785135690");
  assert.equal(await verifyFinancialEvent(evidence, proof, ring), true);
  assert.equal(Object.keys(evidence).length, 10);
  assert.deepEqual(await saved(), before);
});

test("standalone Sales reads only a confirmed purchase through the sandbox and leaves D1 untouched", async () => {
  const site = { ...identity, commerce: "absent" } as const;
  const offer = { id: "workshop", revision: 3, name: "Workshop", price: { currency: "USD", minor: "2500" } } as const;
  const lock = buyLock(site, offer, "first", buyButton(site, offer)!.value)!;
  const { orderId, payment: { attemptId: id } } = lock;
  const made = await ok<CreateResult<DirectAttemptRecord>>({ op: "attempt", facts: attempt({ id, orderId }), now: NOW });
  assert.ok(made.created);
  const ids = ["first", "first", "missing"];
  assert.deepEqual(await ok({ op: "sales", site, ids }), []);
  const paid = { ...made.record, status: "paid", paymentId: event().providerOpId };
  await ok({ op: "put", rows: "attempts", id, value: paid });
  assert.equal(await ok({ op: "sales", site, ids }), null);
  await insert({ orderId });
  const before = await saved();
  assert.deepEqual(await ok({ op: "sales", site, ids }), [
    { id: "sale-first", grossMinor: 2500, currency: "USD", recordedAt: new Date(NOW).toISOString() },
  ]);
  assert.equal(await ok({ op: "sales", site: { ...site, commerce: "connected" }, ids }), null);
  assert.deepEqual(await saved(), before);
  assert.deepEqual(await host.inspect.storage.get("attempts", id), paid);
  // Post-capture review keeps the gross sale while leaving D1 untouched.
  const review = { ...paid, status: "review", reason: "payment_chargeback" };
  await ok({ op: "put", rows: "attempts", id, value: review });
  const beforeReview = await saved();
  assert.deepEqual(await ok({ op: "sales", site, ids }), [
    { id: "sale-first", grossMinor: 2500, currency: "USD", recordedAt: new Date(NOW).toISOString() },
  ]);
  assert.deepEqual(await saved(), beforeReview);
  // Unconfirmed review (no paymentId) is excluded; review with missing capture fails closed.
  await ok({ op: "put", rows: "attempts", id, value: { ...review, paymentId: null, reason: "session_mismatch" } });
  assert.deepEqual(await ok({ op: "sales", site, ids }), []);
  const orphanId = buyLock(site, offer, "orphan", buyButton(site, offer)!.value)!.payment.attemptId;
  await ok({ op: "put", rows: "attempts", id: orphanId, value: { ...review, id: orphanId, orderId: "sale-orphan", invoiceRef: "orphan-inv", paymentId: "pi_missing" } });
  assert.equal(await ok({ op: "sales", site, ids: ["orphan"] }), null);
});
