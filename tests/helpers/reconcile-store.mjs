import { createAnetClient, createAnetService } from "../../src/direct/anet.ts";
import { createBudget } from "../../src/direct/budget.ts";
import { reconcile } from "../../src/direct/reconcile.ts";
import { acknowledge, createDirectService } from "../../src/direct/service.ts";
import { keyBinding } from "../../src/direct/keys.ts";
import { createStripeClient } from "../../src/direct/stripe.ts";
import { BRIDGE_LIMIT, createBridgeMeter, meterService } from "./bridge-meter.mjs";
import { fakeAnet, LOGIN, MERCHANT, SIGNATURE_KEY, TRANSACTION_KEY } from "./fake-anet.ts";
import { fakeCursors, fakeRows } from "./fake-rows.mjs";
import { ACCOUNT, fakeStripe, TEST_KEY } from "./fake-stripe.ts";

export const NOW = 1_800_000_000_000;
export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const ring = { activeKid: "v1", keys: { v1: "42".repeat(32) } };

/** One store in memory with a clock of its own: the shipped services and schedule, and a stand-in for the provider. */
export async function reconcileStore(provider, { siteUrl = "https://shop.example" } = {}) {
  const at = { now: NOW };
  const now = () => at.now;
  const rows = { attempts: fakeRows(), ledger: fakeRows(), operations: fakeRows(), cursors: fakeCursors() };
  const storage = Object.fromEntries(Object.entries(rows).map(([name, { rows: collection }]) => [name, collection]));
  const isStripe = provider === "stripe";
  const fake = isStripe ? fakeStripe(now) : fakeAnet(now);
  // Time passes while a provider answers. A clock that stands still hides every mistake about "now".
  const answer = fake.fetch;
  fake.fetch = async (...request) => { at.now += 40; const response = await answer(...request); at.now += 60; return response; };
  const secrets = { apiLoginId: LOGIN, transactionKey: TRANSACTION_KEY, signatureKey: SIGNATURE_KEY };
  const settings = { keys: isStripe
    ? { provider, key: TEST_KEY, mode: "test", accountId: ACCOUNT, ready: true, webhook: null, binding: await keyBinding(TEST_KEY, ACCOUNT) }
    : { provider, mode: "test", merchantId: MERCHANT, ...secrets, ready: true, webhook: null, binding: "" } };
  let owners = 0;
  const newId = () => `worker-${++owners}`;
  /** `wrap` may replace the storage and the network, to crash them. */
  const parts = (wrap = {}) => ({ storage: wrap.storage ?? storage, fetch: wrap.fetch ?? fake.fetch });
  const service = wrap => {
    const { storage: from, fetch } = parts(wrap);
    return meterService(
      ({ storage: meteredStorage, fetch: meteredFetch }) => {
        const options = { storage: meteredStorage, ring, now, newId, keys: settings.keys };
        return isStripe
          ? createDirectService({ ...options, stripe: createStripeClient(meteredFetch, TEST_KEY) })
          : createAnetService({ ...options, anet: createAnetClient(meteredFetch, settings.keys) });
      },
      { storage: from, fetch, limit: BRIDGE_LIMIT },
    );
  };
  async function tick(wrap) {
    const { storage: from, fetch } = parts(wrap);
    const outer = createBridgeMeter(BRIDGE_LIMIT, 2);
    const budget = createBudget();
    // The route reads the keys and the proof key first.
    await budget.counted(async () => {})(); await budget.counted(async () => {})();
    try {
      return await reconcile({
        budget,
        storage: budget.storage(outer.wrapStorage(from)),
        fetch: budget.fetch(outer.wrapFn(fetch, "http.fetch")),
        ring,
        keys: settings.keys,
        siteUrl,
        now,
        newId,
        saveWebhook: budget.counted(outer.wrapFn(async webhook => { settings.keys = { ...settings.keys, webhook }; return true; }, "settings.compareAndSet")),
      });
    } finally {
      outer.assertWithinBudget();
    }
  }
  /** As the store's schedule does: a tick each minute, everything handed out given to Commerce and acknowledged. */
  const told = [];
  async function minutes(count, { ack = true } = {}) {
    const answers = [];
    for (let minute = 0; minute < count; minute += 1) {
      at.now += MINUTE;
      const answer = await tick();
      answers.push(answer);
      told.push(...answer.proofs);
      if (ack && answer.proofs.length > 0) await acknowledge(storage, { ledgerIds: answer.proofs.map(({ ledgerId }) => ledgerId) }, at.now);
    }
    return answers;
  }
  const saved = name => [...rows[name].saved.values()];
  return { at, now, rows, storage, fake, settings, service, tick, minutes, told, saved, kinds: () => told.map(({ evidence }) => evidence.operationType) };
}
