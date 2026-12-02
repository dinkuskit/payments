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
    let callbackContext;
    assert.deepEqual(await consumeWakeBatch(durable, async context => {
      callbackContext = context;
      assert.deepEqual({ ...context }, first);
      context[field] = "wrong-value";
      return true;
    }, 1), { inspected: 1, acknowledged: 0 });
    assert.deepEqual({ ...callbackContext }, first);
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
