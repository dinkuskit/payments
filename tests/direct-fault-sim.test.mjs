import assert from "node:assert/strict";
import test from "node:test";
import { verifyFinancialEvent } from "../src/direct/evidence.ts";
import { acknowledge } from "../src/direct/service.ts";
import { anetInput, anetNotice } from "./helpers/fake-anet.ts";
import { startInput } from "./helpers/fake-stripe.ts";
import { DAY, HOUR, MINUTE, reconcileStore, ring } from "./helpers/reconcile-store.mjs";

/*
 * D16: one order's whole life, thousands of times over, against the shipped
 * services and schedule. Workers die before and after every write and call,
 * answers are lost, notices are late, doubled, out of order or never sent, lists
 * are cut short, and starts, returns, notices, ticks and refunds run at once.
 * Then the trouble stops, and the schedule alone has to put everything right.
 *
 * TRIALS=10000 runs the release gate. TRIAL=<n> repeats one, with what happened.
 */
const TRIALS = Number(process.env.TRIALS ?? 500);
const ONLY = process.env.TRIAL === undefined ? null : Number(process.env.TRIAL);
const ATTEMPT = "attempt-1001";
const COMMAND = "refund-1";
const OVER = ["done", "refused", "review"];

function random(seed) {
  let state = (seed + 0x9e3779b9) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
class Died extends Error {}

async function trial(provider, seed, log) {
  const next = random(seed * 2 + (provider === "stripe" ? 0 : 1));
  const chance = share => next() < share;
  const isStripe = provider === "stripe";
  const f = await reconcileStore(provider);
  const { fake, at } = f;
  let trouble = true;
  const faults = { died: 0, lost: 0, shrunk: 0, late54: 0, takeovers: 0 };

  /** One request's own worker: its storage and network, until it dies. */
  function worker() {
    let dead = false;
    const breathe = async () => { for (let turns = Math.floor(next() * 4); turns > 0; turns -= 1) await null; };
    const step = async work => {
      await breathe();
      if (dead) throw new Died();
      const die = () => { dead = true; faults.died += 1; throw new Died(); };
      if (trouble && chance(0.025)) die();
      const answer = await work();
      if (trouble && chance(0.025)) die();
      return answer;
    };
    const storage = Object.fromEntries(Object.entries(f.storage).map(([name, rows]) =>
      [name, Object.fromEntries(Object.entries(rows).map(([method, call]) => [method, (...args) => step(() => call(...args))]))]));
    const fetch = (url, init) => step(async () => {
      if (trouble && chance(0.05)) { faults.lost += 1; throw new TypeError("never sent"); }
      const answer = await fake.fetch(url, init);
      if (trouble && chance(0.08)) { faults.lost += 1; throw new TypeError("answer lost"); }
      return answer;
    });
    return { storage, fetch };
  }
  if (!isStripe) fake.before = request => {
    if (!trouble) return undefined;
    if (request.body?.transactionRequest?.transactionType === "refundTransaction" && chance(0.3)) {
      faults.late54 += 1;
      return Response.json({ transactionResponse: { responseCode: "3", transId: "0", errors: [{ errorCode: "54" }] }, messages: { resultCode: "Error" } });
    }
    if (request.name === "getUnsettledTransactionListRequest" && !request.body.status && fake.transactions.length > 0 && chance(0.15)) {
      faults.shrunk += 1;
      return Response.json({ messages: { resultCode: "Ok" }, transactions: [], totalNumInResultSet: fake.transactions.length });
    }
    return undefined;
  };

  // ---- everyone who calls -------------------------------------------------
  const commerce = new Map();
  let page = null, reversal = null;
  const say = (...what) => { if (log) log(new Date(at.now).toISOString().slice(5, 19), ...what); };
  async function receive(events) {
    for (const { ledgerId, evidence, proof } of events) {
      assert.equal(await verifyFinancialEvent(evidence, proof, ring), true, "a proof Commerce would refuse");
      const known = commerce.get(ledgerId);
      if (known) assert.deepEqual(evidence, known, "one event told in two ways");
      else { commerce.set(ledgerId, evidence); say("commerce", evidence.operationType, evidence.amountMinor); }
    }
    // Commerce saved them, but its word may not come back.
    if (events.length === 0 || (trouble && chance(0.2))) return;
    await acknowledge(worker().storage, { ledgerIds: events.slice(0, 8).map(({ ledgerId }) => ledgerId) }, at.now).catch(expected);
  }
  /** Only a death or a provider that can't be reached may end a request early. */
  function expected(error) {
    if (!(error instanceof Died) && !/Died|unreachable|list_incomplete|transaction_not_found/.test(`${error?.name} ${error?.message}`)) throw error;
    return null;
  }
  const guarded = async work => { try { return await work(); } catch (error) { return expected(error); } };
  const input = (isStripe ? startInput : anetInput)();
  const start = () => guarded(async () => {
    const answer = await f.service(worker()).start(input);
    assert.deepEqual(answer.events, []);
    if (isStripe ? answer.outcome === "open" && answer.session?.redirectUrl : answer.formToken) page = answer;
    if (["expired-unpaid", "not-created"].includes(answer.outcome)) said.add(answer.outcome);
  });
  const said = new Set();
  const hear = answer => {
    if (["expired-unpaid", "not-created"].includes(answer.outcome)) said.add(answer.outcome);
    return receive(answer.events);
  };
  const verify = () => guarded(async () => hear(await f.service(worker()).verify(ATTEMPT)));
  const notices = [];
  const deliver = notice => guarded(async () => {
    const { result } = await f.service(worker()).webhook(notice);
    if (result) await hear(result);
  });
  const reverse = () => guarded(async () => {
    const answer = await f.service(worker()).reverse({ commandId: COMMAND, attemptId: ATTEMPT, amountMinor: reversal });
    await receive(answer.events);
  });
  const tick = () => guarded(async () => {
    const answer = await f.tick(worker());
    assert.ok(answer.summary.calls <= 30, `${answer.summary.calls} calls in one tick`);
    assert.notEqual(answer.summary.problem, "internal", "a defect, not an outage");
    for (const { outcome } of answer.summary.ended) said.add(outcome);
    await receive(answer.proofs);
    return answer;
  });
  const notify = (type, object) => {
    if (chance(0.45)) return;
    const notice = isStripe ? { id: `evt_${notices.length}`, livemode: false, type, data: { object: structuredClone(object) } }
      : { id: String(notices.length), payload: anetNotice(type, object), transaction: null, transactionId: object.transId, invoiceReference: object.invoice };
    for (let copies = chance(0.25) ? 2 : 1; copies > 0; copies -= 1) notices.push({ due: at.now + next() * next() * 3 * HOUR, notice });
  };

  // ---- what happens at the provider ---------------------------------------
  const ends = ["pay", "pay", "pay", "pay", "abandon", ...(isStripe ? [] : ["hold", "decline", "twice"])];
  const plan = {
    end: ends[Math.floor(next() * ends.length)], payAfter: next() * (chance(0.8) ? 8 : 28) * MINUTE, approve: chance(0.6),
    after: ["nothing", "reverse", "reverse", "reverse", "by hand", "dispute"][Math.floor(next() * 6)],
    whole: chance(0.6), bounces: chance(0.25), settleAt: at.now + next() * DAY,
  };
  say("plan", JSON.stringify(plan));
  let paid = null, held = null, acted = false, byHand = null, bouncedAt = Infinity, lastSettle = plan.settleAt;
  const begun = at.now;
  function world() {
    if (isStripe) for (const session of fake.sessions.values()) {
      if (session.status === "open" && at.now >= Number(session.expires_at) * 1000) { fake.expire(session.id); notify("checkout.session.expired", session); say("page expired"); }
    } else if (at.now >= lastSettle) { fake.settle(); lastSettle += DAY; say("settled"); }

    const usable = page && (isStripe ? fake.session().status === "open" : at.now < begun + 30 * MINUTE);
    if (usable && !paid && !held && at.now >= begun + plan.payAfter) {
      if (isStripe) { if (plan.end === "pay") { paid = fake.pay(); notify("checkout.session.completed", fake.session()); say("paid", paid); } }
      else if (plan.end === "hold") { held = fake.hold(); notify("fraud.held", held); say("held"); }
      else if (plan.end !== "abandon") {
        if (plan.end === "decline") fake.decline();
        paid = fake.pay(); notify("authcapture.created", paid); say("paid", paid.transId);
        if (plan.end === "twice") { const second = fake.pay(); notify("authcapture.created", second); say("paid again", second.transId); }
      }
    }
    if (held && !held.batchId && held.status.startsWith("FDS") && at.now >= begun + 2 * HOUR) {
      Object.assign(held, plan.approve ? { status: "capturedPendingSettlement", code: 1 } : { status: "declined", code: 2 });
      notify(plan.approve ? "fraud.approved" : "fraud.declined", held);
      if (plan.approve) paid = held;
      say("hold", held.status);
    }
    const known = f.rows.attempts.saved.get(ATTEMPT)?.status === "paid";
    if (paid && known && !acted && chance(0.3)) {
      acted = true;
      if (plan.after === "reverse") reversal = plan.whole ? 2500 : 900;
      else if (plan.after === "by hand" && isStripe) { byHand = fake.refundInDashboard(paid, 700); notify("refund.created", byHand); }
      else if (plan.after === "by hand" && paid.status === "settledSuccessfully") { byHand = fake.refundInInterface(paid.transId, 700); notify("refund.created", byHand); }
      else if (plan.after === "by hand") acted = false;
      else if (plan.after === "dispute" && isStripe) fake.dispute(paid, "needs_response");
      else if (plan.after === "dispute" && paid.status === "settledSuccessfully") paid.status = "chargeback";
      else if (plan.after === "dispute") acted = false;
      if (acted) say("then", plan.after);
      if (byHand && plan.bounces) bouncedAt = at.now + 6 * MINUTE;
    }
    if (byHand && at.now >= bouncedAt && (isStripe || !byHand.batchId)) {
      bouncedAt = Infinity;
      if (isStripe) fake.settleRefund(byHand, "failed"); else fake.voidInInterface(byHand.transId);
      say("refund came back");
    }
  }

  // ---- trouble ------------------------------------------------------------
  for (let turn = 0; turn < 40; turn += 1) {
    // Short steps meet live leases, long ones take over dead workers' leases. Later on they reach settlement.
    at.now += Math.floor(chance(0.4) ? next() * 40_000 : turn < 14 || chance(0.4) ? next() * 2 * MINUTE : next() * 3 * HOUR);
    world();
    const calls = [tick];
    if (chance(0.2)) calls.push(tick);
    if (!page && at.now < begun + 20 * MINUTE) { calls.push(start); if (chance(0.5)) calls.push(start); }
    if (chance(0.3) && f.rows.attempts.saved.has(ATTEMPT)) calls.push(verify);
    if (reversal && chance(0.7)) { calls.push(reverse); if (chance(0.3)) calls.push(reverse); }
    for (const item of notices.filter(({ due }) => due <= at.now)) { notices.splice(notices.indexOf(item), 1); calls.push(() => deliver(item.notice)); }
    calls.sort(() => next() - 0.5);
    await Promise.all(calls.map(call => call()));
  }

  // ---- calm: only the schedule is left ------------------------------------
  trouble = false;
  notices.length = 0;
  if (reversal && !f.rows.operations.saved.has(COMMAND)) reversal = null;
  faults.takeovers = [...f.rows.attempts.saved.values(), ...f.rows.operations.saved.values()].filter(row => row.leaseOwner).length;
  // A refund may have to wait for settlement, but the lists of what just happened are read again every few minutes. Were
  // they not, each checkout's own late look would still find most of it, and hide that.
  const listed = () => (isStripe ? fake.count("GET", "/v1/events") : fake.requests.filter(({ name, body }) => name === "getUnsettledTransactionListRequest" && !body.status).length);
  for (const [ticks, wait] of [[14, MINUTE], [30, 12 * MINUTE], [40, HOUR + MINUTE], [14, MINUTE]]) {
    const before = listed();
    for (let count = 0; count < ticks; count += 1) {
      at.now += wait;
      world();
      const answer = await tick();
      assert.ok(answer, "a tick failed without any trouble");
      for (let calls = 0; answer.more && calls < 3; calls += 1) if (!(await tick()).more) break;
    }
    if (f.rows.attempts.saved.size > 0) assert.ok(listed() - before >= ticks / 4, `${listed() - before} looks at the newest events in ${ticks} ticks`);
  }

  // ---- what must be true --------------------------------------------------
  const [attempt] = f.saved("attempts");
  const [operation] = f.saved("operations");
  const ledger = f.saved("ledger");
  const of = (...types) => ledger.filter(row => types.includes(row.operationType));
  const ids = rows => rows.map(row => row.providerOpId).sort();
  if (!attempt) {
    assert.equal(isStripe ? fake.sessions.size : fake.tokens.length, 0, "a page nobody knows of");
    return { end: "never saved", faults };
  }
  if (isStripe) assert.ok(fake.sessions.size <= 1, `${fake.sessions.size} sessions for one attempt`);

  // Refunds: the one command moved money once at most, whatever was repeated.
  const refunds = isStripe ? fake.refunds : fake.transactions.filter(tx => tx.type === "refundTransaction");
  const commanded = isStripe ? refunds.filter(item => item.metadata.dinkus_command) : refunds.filter(item => item.invoice);
  assert.ok(commanded.length <= 1, `${commanded.length} refunds for one command`);
  const voided = isStripe ? [] : fake.transactions.filter(tx => tx.type !== "refundTransaction" && tx.status === "voided");
  assert.ok(commanded.length + voided.length <= 1, "a refund and a void for one command");
  if (operation) {
    assert.ok(OVER.includes(operation.status), `the refund is left ${operation.status}: ${operation.reason}`);
    const moved = commanded.length + voided.length;
    if (operation.status === "done") assert.equal(moved, 1, "done, and nothing was given back");
    else {
      assert.equal(moved, 0, `money was given back, and the refund says ${operation.status}: ${operation.reason}`);
      // The only honest doubt: Authorize.net may have the refund, and it can't be found. It is never sent again.
      assert.deepEqual([provider, operation.status, operation.reason], ["authorize_net", "review", "refund_unconfirmed"]);
    }
  }

  // Payments: everything taken is on record with a proof, and nothing else is.
  const captures = isStripe ? [...fake.intents.values()].map(item => item.id)
    : fake.transactions.filter(tx => tx.type !== "refundTransaction" && ["capturedPendingSettlement", "settledSuccessfully", "voided", "chargeback"].includes(tx.status)).map(tx => tx.transId);
  assert.deepEqual(ids(of("capture")), captures.sort(), "payments taken and payments on record differ");
  const stands = refunds.filter(item => (isStripe ? item.status === "succeeded" : item.status !== "voided")).map(item => String(item.id ?? item.transId));
  const onRecord = ids(of("full_refund", "partial_refund"));
  for (const refund of stands) assert.ok(onRecord.includes(refund), "a refund is missing");
  const bounced = onRecord.filter(refund => !stands.includes(refund));
  for (const refund of bounced) assert.ok(refunds.some(item => String(item.id ?? item.transId) === refund), "a refund nobody made");
  assert.deepEqual(ids(of("void")), voided.map(tx => tx.transId).sort());
  const disputes = isStripe ? fake.disputes.map(item => item.id) : fake.transactions.filter(tx => tx.status === "chargeback").map(tx => tx.transId);
  assert.deepEqual(ids(of("dispute_opened")), disputes.sort());

  for (const row of ledger) {
    assert.ok(row.ackedAt && commerce.has(row.id), `Commerce never heard of ${row.operationType}`);
  }
  assert.equal(commerce.size, ledger.length);

  if (captures.length === 0) {
    assert.ok(["expired", "not_created"].includes(attempt.status), `nobody paid, and the attempt is ${attempt.status}: ${attempt.reason}`);
  } else {
    const given = [...of("full_refund", "partial_refund", "void", "dispute_opened")].reduce((sum, row) => sum + row.amountMinor, 0);
    const wanted = disputes.includes(attempt.paymentId) ? ["review", "payment_chargeback"]
      : bounced.length ? ["review", isStripe ? "refund_failed" : "refund_voided"]
      : ["paid", captures.length > 1 && captures.length * 2500 - given > 2500 ? "paid_twice" : null];
    assert.deepEqual([attempt.status, attempt.reason], wanted);
    // Nobody was ever told that a paid order was not.
    assert.deepEqual([...said], [], "a paid order was called unpaid");
  }
  const stuck = [...f.saved("attempts"), ...f.saved("operations"), ...ledger].filter(row => row.leaseUntil >= at.now);
  assert.equal(stuck.length, 0, "a lease outlived its worker");
  const end = captures.length === 0 ? attempt.status : `${captures.length > 1 ? "paid twice" : "paid"}${operation ? `, refund ${operation.status}` : ""}` +
    `${bounced.length ? ", refund came back" : ""}${disputes.length ? ", disputed" : ""}${byHand && !bounced.length ? ", refunded by hand" : ""}`;
  return { end, faults };
}

for (const provider of ["stripe", "authorize_net"]) {
  test(`D16 ${provider}: ${ONLY ?? TRIALS} seeded trials end with no money moved twice, no wrong ending and no payment lost`, { timeout: 3_600_000 }, async () => {
    const ends = {}, faults = {}, failures = [];
    for (let seed = ONLY ?? 0; seed <= (ONLY ?? TRIALS - 1); seed += 1) {
      try {
        const done = await trial(provider, seed, ONLY === null ? null : console.log);
        ends[done.end] = (ends[done.end] ?? 0) + 1;
        for (const [name, count] of Object.entries(done.faults)) faults[name] = (faults[name] ?? 0) + count;
      } catch (error) {
        failures.push(`TRIAL=${seed}: ${error.message.split("\n").slice(0, 12).join(" ")}`);
        if (ONLY !== null || failures.length > 20) break;
      }
    }
    console.log(`[D16 ${provider}] trials=${ONLY === null ? TRIALS : 1} failures=${failures.length} faults=${JSON.stringify(faults)}`);
    console.log(`[D16 ${provider}] endings=${JSON.stringify(Object.fromEntries(Object.entries(ends).sort(([, a], [, b]) => b - a)))}`);
    assert.deepEqual(failures, []);
  });
}
