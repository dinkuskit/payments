import assert from "node:assert/strict";

/** The `cursors` collection: whole rows, saved only over the revision that was read. */
export function fakeCursors() {
  const saved = new Map();
  let revision = 0;
  return { saved, rows: {
    async getVersioned(id) { return structuredClone(saved.get(id) ?? null); },
    async compareAndSet(id, expected, value) {
      if ((saved.get(id)?.revision ?? null) !== expected) return { applied: false };
      saved.set(id, structuredClone({ value, revision: String(revision += 1) }));
      return { applied: true };
    },
  } };
}

/** EmDash plugin storage in memory, for one collection. `calls` lists every method used. */
export function fakeRows(overrides = {}) {
  const saved = new Map();
  const insertedSeq = new Map();
  let nextSeq = 0;
  const calls = [];
  const matches = (row, where) => Object.entries(where).every(([field, want]) => {
    if (want === null) return row[field] == null;
    if (typeof want !== "object") return row[field] === want;
    if (want.in) {
      assert.ok(want.in.length > 0 && want.in.length <= 90, "D1 takes at most 100 values in one query");
      return want.in.includes(row[field]);
    }
    return row[field] !== null && (want.lt === undefined || row[field] < want.lt) && (want.lte === undefined || row[field] <= want.lte) && (want.gte === undefined || row[field] >= want.gte);
  });
  const rows = {
    async get(id) { return structuredClone(saved.get(id) ?? null); },
    async getMany(ids) { return new Map(ids.filter(id => saved.has(id)).map(id => [id, structuredClone(saved.get(id))])); },
    async compareAndSet(id, revision, data) {
      assert.equal(revision, null, "rows are only ever created this way");
      if (saved.has(id)) return { applied: false };
      saved.set(id, structuredClone(data));
      insertedSeq.set(id, ++nextSeq);
      return { applied: true };
    },
    async updateIf(id, { where, set, delta = {} }) {
      const row = saved.get(id);
      if (!row || !matches(row, where)) return { applied: false };
      Object.assign(row, set);
      for (const [field, { inc }] of Object.entries(delta)) row[field] += inc;
      return { applied: true, data: structuredClone(row) };
    },
    async query({ where, limit = 50, orderBy, cursor }) {
      const items = [...saved].filter(([, row]) => matches(row, where)).map(([id, data]) => ({ id, data: structuredClone(data) }));
      if (orderBy && Object.keys(orderBy).length > 0) {
        // As EmDash does: by the field, then the ID, and a cursor is a place in that order, whatever was changed since.
        const [[field, way]] = Object.entries(orderBy);
        const place = ({ id, data }) => `${data[field]} ${id}`;
        items.sort((a, b) => (place(a) < place(b) ? -1 : 1) * (way === "desc" ? -1 : 1));
        const rest = cursor === undefined ? items : items.filter(item => (way === "desc" ? place(item) < cursor : place(item) > cursor));
        const page = rest.slice(0, limit);
        return { items: page, ...(rest.length > limit ? { cursor: place(page.at(-1)) } : {}) };
      }
      // Match EmDash default (created_at, id) seek cursor stability across acks and concurrent appends.
      const seqOf = id => {
        if (!insertedSeq.has(id)) insertedSeq.set(id, ++nextSeq);
        return insertedSeq.get(id);
      };
      const place = ({ id, data }) => `${String(data.createdAt ?? "")}|${String(seqOf(id)).padStart(12, "0")}|${id}`;
      items.sort((a, b) => (place(a) < place(b) ? -1 : 1));
      const rest = cursor === undefined ? items : items.filter(item => place(item) > cursor);
      const page = rest.slice(0, limit);
      return { items: page, ...(rest.length > limit ? { cursor: place(page.at(-1)) } : {}) };
    },
    ...overrides,
  };
  const counted = Object.fromEntries(Object.entries(rows).map(([name, method]) => [name, (...args) => { calls.push(name); return method(...args); }]));
  return { rows: counted, saved, calls };
}
