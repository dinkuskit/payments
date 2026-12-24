import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "jsonc-parser";

// Payments runs inside each store, so nobody needs the hosted service or a second listing (issue #97).
const root = new URL("../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");

/** The hosted service's address and its own routes. Stripe's `/v1/...` paths are not among them. */
const HOSTED = /payments\.dinkuskit\.com|\/v1\/(?:connect|status|checkout|existing-binding|webhooks|pay)\b/;

test("one Registry listing serves every store, without open network access", async () => {
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith("emdash-plugin")), ["emdash-plugin.jsonc"]);
  const { slug, name, capabilities } = parse(await read("emdash-plugin.jsonc"));
  assert.deepEqual({ slug, name, capabilities }, { slug: "dinkus-payments", name: "DinkusKit Payments", capabilities: ["network:request"] });
});

test("a file that names the hosted service first says that it is only for plugins up to v0.6.1", async () => {
  const docs = (await readdir(new URL("docs/", root), { recursive: true })).filter(name => name.endsWith(".md")).map(name => `docs/${name}`);
  const scoped = new Map();
  for (const path of ["README.md", "FEATURE_MAP.md", "wrangler.production.jsonc", ...docs]) {
    const text = await read(path);
    const hosted = text.search(HOSTED);
    if (hosted !== -1) scoped.set(path, text.slice(0, hosted).includes("0.6.1"));
  }
  assert.ok(scoped.has("docs/DEPLOY.md") && scoped.has("wrangler.production.jsonc"), "the hosted service is still found where it is described");
  assert.deepEqual([...scoped].filter(([, first]) => !first).map(([path]) => path), [], "these read as if every store needs the hosted service");
});
