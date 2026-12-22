import assert from "node:assert/strict";

/** EmDash plugin storage in memory, for one collection. `calls` lists every method used. */
export function fakeRows(overrides = {}) {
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
