import assert from "node:assert/strict";
import test from "node:test";
import { assertWakeContext, consumeWakeBatch, decodeWakeListCursor, encodeWakeListCursor, WakeError } from "../src/checkout/wakes.ts";

const first = {
  eventId: "evt_one",
  attemptId: "attempt-one",
  siteId: "site-one",
  bindingRef: "binding-one",
  stripeAccountId: "acct_one",
  mode: "test",
};

function store(events) {
  const acknowledged = new Set();
  const setAside = new Set();
  return {
    pending(limit) {
      return events.filter(event => !acknowledged.has(event.eventId) && !setAside.has(event)).slice(0, limit);
    },
    setAside(eventId) {
      for (const event of events) if (event.eventId === eventId && !acknowledged.has(eventId)) setAside.add(event);
    },
    acknowledge(context) {
      const event = events.find(candidate => candidate.eventId === context.eventId);
      if (!event || Object.keys(context).some(key => event[key] !== context[key])) throw new WakeError("wake_association_mismatch");
      const alreadyAcknowledged = acknowledged.has(context.eventId);
      acknowledged.add(context.eventId);
      return !alreadyAcknowledged;
    },
    acknowledged,
  };
}

test("only canonical event IDs are accepted", () => {
  assertWakeContext(first);
  assert.throws(() => assertWakeContext({ ...first, eventId: "not-an-event" }), /invalid_event_id/);
});

test("false, pending, unknown, and thrown reconciliation results retain events", async () => {
  const events = [
    first,
    { ...first, eventId: "evt_two" },
    { ...first, eventId: "evt_three" },
    { ...first, eventId: "evt_four" },
  ];
  const durable = store(events);
  const result = await consumeWakeBatch(durable, async context => {
    if (context.eventId === "evt_one") return false;
    if (context.eventId === "evt_two") return "pending";
    if (context.eventId === "evt_three") return "unknown";
    throw new Error("commerce_down");
  });
  assert.deepEqual(result, { inspected: 4, acknowledged: 0 });
  assert.deepEqual([...durable.acknowledged], []);
});

test("callback cannot mutate any association field before exact acknowledgement", async () => {
  const durable = store([first, { ...first, eventId: "evt_two" }]);
  for (const field of ["eventId", "attemptId", "siteId", "bindingRef", "stripeAccountId", "mode"]) {
    const seen = [];
    assert.deepEqual(await consumeWakeBatch(durable, async context => {
      seen.push({ ...context });
      assert.equal(Object.isFrozen(context), true);
      context[field] = "wrong-value";
      return true;
    }, 1), { inspected: 2, acknowledged: 0 });
    assert.deepEqual(seen, [first, { ...first, eventId: "evt_two" }]);
    assert.deepEqual([...durable.acknowledged], []);
  }
  assert.deepEqual(await consumeWakeBatch(durable, async context => {
    assert.deepEqual({ ...context }, first);
    return true;
  }, 1), { inspected: 1, acknowledged: 1 });
  assert.deepEqual([...durable.acknowledged], ["evt_one"]);
  for (const field of ["eventId", "attemptId", "siteId", "bindingRef", "stripeAccountId", "mode"]) {
    assert.throws(() => durable.acknowledge({ ...first, [field]: "wrong-value" }), /wake_association_mismatch/);
  }
  assert.deepEqual(await consumeWakeBatch(durable, async context => {
    assert.equal(context.eventId, "evt_two");
    return "pending";
  }), { inspected: 1, acknowledged: 0 });
  assert.deepEqual([...durable.acknowledged], ["evt_one"]);
});

test("Authorize.net wakes are consumable without an empty Stripe account", async () => {
  const authorizeNet = {
    eventId: "evt_anetn1",
    attemptId: "attempt-anet",
    siteId: "site-one",
    bindingRef: "binding-one",
    authorizeNetMerchantId: "merchant-one",
    mode: "test",
  };
  assertWakeContext(authorizeNet);
  assert.throws(
    () => assertWakeContext({ ...first, stripeAccountId: "" }),
    /invalid_wake_context/,
  );
  assert.throws(
    () => assertWakeContext({ ...authorizeNet, stripeAccountId: "acct_one" }),
    /invalid_wake_context/,
  );
  const durable = store([authorizeNet]);
  assert.deepEqual(await consumeWakeBatch(durable, async context => {
    assert.deepEqual({ ...context }, authorizeNet);
    assert.equal(Object.prototype.hasOwnProperty.call(context, "stripeAccountId"), false);
    return true;
  }), { inspected: 1, acknowledged: 1 });
});

test("all six wake fields are required before reconciliation is called", async () => {
  for (const field of ["eventId", "attemptId", "siteId", "bindingRef", "stripeAccountId", "mode"]) {
    const malformed = { ...first };
    delete malformed[field];
    assert.throws(() => assertWakeContext(malformed), /invalid_wake_context|invalid_event_id/);
  }
  const seen = [];
  const durable = store([{ ...first, siteId: undefined }, { ...first, eventId: "evt_two" }]);
  // The malformed row is set aside on its own; it never reaches reconciliation and
  // does not stop the good row behind it.
  assert.deepEqual(await consumeWakeBatch(durable, async context => {
    seen.push(context.eventId);
    return true;
  }), { inspected: 2, acknowledged: 1 });
  assert.deepEqual(seen, ["evt_two"]);
});

test("malformed rows that fill a batch are set aside, so the next bounded call reaches the good row", async () => {
  const bad = Array.from({ length: 25 }, (_, index) => ({ ...first, eventId: `evt_bad${index}`, mode: "production" }));
  const durable = store([...bad, { ...first, eventId: "evt_good" }]);
  const seen = [];
  const reconcile = async context => (seen.push(context.eventId), true);
  assert.deepEqual(await consumeWakeBatch(durable, reconcile), { inspected: 25, acknowledged: 0 });
  assert.deepEqual(await consumeWakeBatch(durable, reconcile), { inspected: 1, acknowledged: 1 });
  assert.deepEqual(seen, ["evt_good"]);
  // With a batch of one, a single bad head row costs one call, not every call.
  const one = store([{ ...first, siteId: "" }, { ...first, eventId: "evt_two" }]);
  assert.deepEqual(await consumeWakeBatch(one, reconcile, 1), { inspected: 1, acknowledged: 0 });
  assert.deepEqual(await consumeWakeBatch(one, reconcile, 1), { inspected: 1, acknowledged: 1 });
  assert.deepEqual([...one.acknowledged], ["evt_two"]);
});

test("unresolved head rows cannot monopolize a bounded batch", async () => {
  const durable = store([
    { ...first, eventId: "evt_stuck1" },
    { ...first, eventId: "evt_stuck2" },
    { ...first, eventId: "evt_ready1" },
    { ...first, eventId: "evt_ready2" },
  ]);
  const seen = [];
  const result = await consumeWakeBatch(durable, async context => {
    seen.push(context.eventId);
    if (context.eventId === "evt_stuck1") return "pending";
    if (context.eventId === "evt_stuck2") throw new Error("commerce_down");
    return true;
  }, 2);
  // Both stuck rows head the queue, so the batch scans past them instead of
  // spending every slot on work that cannot advance, and reaches the ready rows.
  assert.deepEqual(result, { inspected: 4, acknowledged: 2 });
  assert.deepEqual(seen, ["evt_stuck1", "evt_stuck2", "evt_ready1", "evt_ready2"]);
  assert.deepEqual([...durable.acknowledged], ["evt_ready1", "evt_ready2"]);
  // The stuck rows stay pending and retry on the next call; order is intact.
  assert.deepEqual(await consumeWakeBatch(durable, async () => "pending", 2), { inspected: 2, acknowledged: 0 });
  assert.deepEqual([...durable.acknowledged], ["evt_ready1", "evt_ready2"]);
});

test("a stuck prefix longer than one batch still reaches the ready rows behind it", async () => {
  const stuck = Array.from({ length: 30 }, (_, index) => ({ ...first, eventId: `evt_stuck${index}` }));
  const ready = Array.from({ length: 5 }, (_, index) => ({ ...first, eventId: `evt_ready${index}` }));
  const durable = store([...stuck, ...ready]);
  const seen = [];
  const result = await consumeWakeBatch(durable, async context => {
    seen.push(context.eventId);
    return context.eventId.startsWith("evt_stuck") ? "unknown" : true;
  });
  assert.deepEqual(result, { inspected: 35, acknowledged: 5 });
  assert.deepEqual(seen, [...stuck, ...ready].map(event => event.eventId));
  assert.deepEqual([...durable.acknowledged], ready.map(event => event.eventId));
});

test("overlapping consumers reconcile an event once and count only its ACK", async () => {
  const durable = store([first]);
  let callbackCalls = 0;
  let release;
  const callbackStarted = new Promise(resolve => { release = resolve; });
  let allowCallback;
  const callbackGate = new Promise(resolve => { allowCallback = resolve; });
  const reconcile = async context => {
    callbackCalls++;
    release();
    await callbackGate;
    assert.equal(context.eventId, "evt_one");
    return true;
  };

  const firstConsumer = consumeWakeBatch(durable, reconcile);
  await callbackStarted;
  const secondConsumer = consumeWakeBatch(durable, reconcile);
  allowCallback();

  assert.deepEqual(await Promise.all([firstConsumer, secondConsumer]), [
    { inspected: 1, acknowledged: 1 },
    { inspected: 0, acknowledged: 0 },
  ]);
  assert.equal(callbackCalls, 1);
});

test("a conditional ACK that changes zero rows is not counted", async () => {
  const durable = store([first]);
  durable.acknowledge(first);
  assert.deepEqual(await consumeWakeBatch(durable, async () => true), {
    inspected: 0,
    acknowledged: 0,
  });

  const conditionalStore = {
    pending: () => [first],
    acknowledge: () => false,
  };
  assert.deepEqual(await consumeWakeBatch(conditionalStore, async () => true), {
    inspected: 1,
    acknowledged: 0,
  });
});

test("deferred rows and malformed rows share one exact settlement budget", async () => {
  const events = [
    { ...first, eventId: "evt_pending" },
    { ...first, eventId: "evt_ready1" },
    { ...first, eventId: "evt_ready2" },
    { ...first, eventId: "evt_ready3" },
    { ...first, eventId: "evt_ready4" },
  ];
  const durable = store(events);
  const seen = [];
  const result = await consumeWakeBatch(durable, async context => {
    seen.push(context.eventId);
    if (context.eventId === "evt_pending") return "pending";
    return true;
  }, 2);
  assert.deepEqual(result, { inspected: 3, acknowledged: 2 });
  assert.deepEqual(seen, ["evt_pending", "evt_ready1", "evt_ready2"]);
  assert.deepEqual([...durable.acknowledged], ["evt_ready1", "evt_ready2"]);
  const untouched = await consumeWakeBatch(durable, async context => {
    seen.push(context.eventId);
    if (context.eventId === "evt_pending") return "pending";
    return true;
  }, 2);
  assert.deepEqual(untouched, { inspected: 3, acknowledged: 2 });
  assert.deepEqual(seen.slice(-3), ["evt_pending", "evt_ready3", "evt_ready4"]);
  assert.deepEqual([...durable.acknowledged], ["evt_ready1", "evt_ready2", "evt_ready3", "evt_ready4"]);

  const bad = { ...first, eventId: "evt_bad", mode: "production" };
  const mixed = store([
    { ...first, eventId: "evt_deferred" },
    { ...bad, eventId: "evt_bad" },
    { ...first, eventId: "evt_readyA" },
    { ...first, eventId: "evt_readyB" },
    { ...first, eventId: "evt_readyC" },
  ]);
  const mixedSeen = [];
  const mixedResult = await consumeWakeBatch(mixed, async context => {
    mixedSeen.push(context.eventId);
    if (context.eventId === "evt_deferred") return "unknown";
    return true;
  }, 2);
  assert.deepEqual(mixedResult, { inspected: 3, acknowledged: 1 });
  assert.deepEqual(mixedSeen, ["evt_deferred", "evt_readyA"]);
  assert.deepEqual([...mixed.acknowledged], ["evt_readyA"]);
  const secondMixed = await consumeWakeBatch(mixed, async context => {
    mixedSeen.push(context.eventId);
    if (context.eventId === "evt_deferred") return "unknown";
    return true;
  }, 2);
  assert.deepEqual(secondMixed, { inspected: 3, acknowledged: 2 });
  assert.deepEqual([...mixed.acknowledged], ["evt_readyA", "evt_readyB", "evt_readyC"]);

  const malformedFirst = store([
    { ...first, eventId: "evt_bad1", mode: "production" },
    { ...first, eventId: "evt_good1" },
    { ...first, eventId: "evt_good2" },
  ]);
  const seen3 = [];
  const result3 = await consumeWakeBatch(malformedFirst, async context => {
    seen3.push(context.eventId);
    return true;
  }, 2);
  assert.deepEqual(result3, { inspected: 2, acknowledged: 1 });
  assert.deepEqual(seen3, ["evt_good1"]);
  assert.deepEqual([...malformedFirst.acknowledged], ["evt_good1"]);
});

test("pending and failed reconciliation release the store for retries", async () => {
  const durable = store([first]);
  let calls = 0;
  const pendingThenRetry = [
    consumeWakeBatch(durable, async () => {
      calls++;
      return "pending";
    }),
    consumeWakeBatch(durable, async () => {
      calls++;
      return true;
    }),
  ];
  assert.deepEqual(await Promise.all(pendingThenRetry), [
    { inspected: 1, acknowledged: 0 },
    { inspected: 1, acknowledged: 1 },
  ]);
  assert.equal(calls, 2);

  const failedStore = store([first]);
  const failed = consumeWakeBatch(failedStore, async () => { throw new Error("temporary"); });
  const retry = consumeWakeBatch(failedStore, async () => true);
  assert.deepEqual(await Promise.all([failed, retry]), [
    { inspected: 1, acknowledged: 0 },
    { inspected: 1, acknowledged: 1 },
  ]);
});

test("limit=1 over many deferred wakes avoids quadratic prefix scans and bounds scan work", async () => {
  const deferred = Array.from({ length: 50 }, (_, index) => ({ ...first, eventId: `evt_def${index}` }));
  const ready = { ...first, eventId: "evt_ready" };
  const events = [...deferred, ready];
  const base = store(events);
  let pendingCalls = 0;
  let rowsRead = 0;
  const instrumented = {
    pending(limit) {
      pendingCalls++;
      const rows = base.pending(limit);
      rowsRead += rows.length;
      return rows;
    },
    acknowledge: context => base.acknowledge(context),
    setAside: eventId => base.setAside(eventId),
  };
  const result = await consumeWakeBatch(instrumented, async context => context.eventId === "evt_ready", 1);
  assert.deepEqual(result, { inspected: 51, acknowledged: 1 });
  assert.deepEqual([...base.acknowledged], ["evt_ready"]);
  // Geometric windowing reaches row 51 in O(log N) calls and O(N) total rows read (not 51 calls / 1,326 rows).
  assert.ok(pendingCalls <= 8, `expected <= 8 pending() calls, got ${pendingCalls}`);
  assert.ok(rowsRead <= 160, `expected <= 160 total rows read, got ${rowsRead}`);

  // A deep backlog of only deferred wakes stops at the per-call deferred scan bound instead of scanning unboundedly.
  const deep = Array.from({ length: 250 }, (_, index) => ({ ...first, eventId: `evt_deep${index}` }));
  const deepBase = store(deep);
  let deepCalls = 0;
  let deepRows = 0;
  const deepStore = {
    pending(limit) {
      deepCalls++;
      const rows = deepBase.pending(limit);
      deepRows += rows.length;
      return rows;
    },
    acknowledge: context => deepBase.acknowledge(context),
    setAside: eventId => deepBase.setAside(eventId),
  };
  const bounded = await consumeWakeBatch(deepStore, async () => "pending", 1);
  assert.deepEqual(bounded, { inspected: 100, acknowledged: 0 });
  assert.ok(deepCalls <= 10, `expected <= 10 pending() calls, got ${deepCalls}`);
  assert.ok(deepRows <= 300, `expected <= 300 total rows read, got ${deepRows}`);
});

function cursorToken(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

test("a wake cursor is a stable position on one binding and rejects tampering", () => {
  const position = { eventId: "evt_boundary", wokeAt: 1_800_000_000_100 };
  const cursor = encodeWakeListCursor("binding-one", position);
  assert.equal(cursor, encodeWakeListCursor("binding-one", position));
  assert.deepEqual(decodeWakeListCursor(cursor, "binding-one"), position);
  assert.equal(cursor, cursorToken({ bindingRef: "binding-one", eventId: position.eventId, v: 1, wokeAt: position.wokeAt }));
  const rejected = [
    "",
    "not-a-cursor",
    cursor.slice(0, -1),
    `${cursor}=`,
    cursorToken({ eventId: position.eventId, wokeAt: position.wokeAt, v: 1, bindingRef: "binding-one" }),
    cursorToken({ bindingRef: "binding-one", eventId: position.eventId, v: 1, wokeAt: position.wokeAt, extra: true }),
    cursorToken({ bindingRef: "binding-two", eventId: position.eventId, v: 1, wokeAt: position.wokeAt }),
    cursorToken({ bindingRef: "binding-one", eventId: "notice", v: 1, wokeAt: position.wokeAt }),
    cursorToken({ bindingRef: "binding-one", eventId: position.eventId, v: 2, wokeAt: position.wokeAt }),
    cursorToken({ bindingRef: "binding-one", eventId: position.eventId, v: 1, wokeAt: 1.5 }),
    ` ${cursor}`,
  ];
  for (const value of rejected) {
    assert.throws(() => decodeWakeListCursor(value, "binding-one"), /invalid_wake_cursor/, value);
  }
  assert.throws(() => decodeWakeListCursor(cursor, "binding-two"), /invalid_wake_cursor/);
  assert.throws(() => encodeWakeListCursor("binding-one", { eventId: "evt_", wokeAt: 1 }), /invalid_wake_cursor/);
});

test("encodeWakeListCursor enforces the same maximum cursor length as decodeWakeListCursor", () => {
  const utf8Binding = "\u2603".repeat(200);
  const atLimit = { eventId: `evt_${"a".repeat(117)}`, wokeAt: 1 };
  const exactCursor = encodeWakeListCursor(utf8Binding, atLimit);
  assert.equal(exactCursor.length, 1024);
  assert.deepEqual(decodeWakeListCursor(exactCursor, utf8Binding), atLimit);

  const overUtf8 = { eventId: `evt_${"a".repeat(118)}`, wokeAt: 1 };
  assert.throws(() => encodeWakeListCursor(utf8Binding, overUtf8), /invalid_wake_cursor/);
  assert.throws(
    () => decodeWakeListCursor(cursorToken({ bindingRef: utf8Binding, eventId: overUtf8.eventId, v: 1, wokeAt: overUtf8.wokeAt }), utf8Binding),
    /invalid_wake_cursor/,
  );

  const escapedBinding = "\u0000".repeat(200);
  assert.throws(() => encodeWakeListCursor(escapedBinding, { eventId: "evt_one", wokeAt: 1 }), /invalid_wake_cursor/);
  assert.throws(
    () => decodeWakeListCursor(cursorToken({ bindingRef: escapedBinding, eventId: "evt_one", v: 1, wokeAt: 1 }), escapedBinding),
    /invalid_wake_cursor/,
  );
});
