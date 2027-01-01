import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transform } from "esbuild";
import { repositoryRoot } from "../scripts/release-flow.mjs";
import { shareLiterals } from "../scripts/share-literals.mjs";
import { copyBuildInputs } from "./helpers/registry-build.mjs";

async function run(code) {
  return (await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`)).default;
}

async function checkSharing(code) {
  const shared = shareLiterals(code);
  assert.notEqual(shared, code);
  assert.equal(shareLiterals(code), shared);
  assert.equal(shareLiterals(shared), shared);
  const expected = await run(code);
  assert.deepEqual(await run(shared), expected);
  const compact = await transform(shared, { format: "esm", minify: true });
  assert.deepEqual(await run(compact.code), expected);
  return shared;
}

test("computed keys retain receivers, optional chains, getter counts, destructuring and prototype syntax", async () => {
  const shared = await checkSharing(`
    let reads = 0;
    const base = { get longFieldName() { return ++reads; }, longMethodName() { return this.longFieldName } };
    const obj = { __proto__: base, savedAttemptId: 1, ["__proto__"]: 2 };
    const {savedAttemptId: before, longFieldName: value} = obj;
    obj.savedAttemptId++;
    const missing = null;
    export default [before, obj.savedAttemptId, value, obj.longFieldName, obj?.longFieldName,
      obj.longMethodName(), obj?.longMethodName(), missing?.longMethodName(), reads,
      Object.keys(obj), obj.__proto__, delete obj.savedAttemptId, "savedAttemptId" in obj];
  `);
  assert.match(shared, /__proto__: base/);
  assert.match(shared, /obj\?\.\[__paymentLiteral/);
});

test("directives, escapes, shorthand, private names, tagged templates and keyword boundaries survive pooling", async () => {
  const shared = await checkSharing(`"use strict";
    const __paymentLiteral0 = 7, longFieldName = "longFieldName";
    const obj = {longFieldName, "escaped\\u0020value": "escaped value"};
    class Box { #longFieldName = 3; read() { return this.#longFieldName } }
    const raw = strings => strings.raw[0];
    function key(){return"longFieldName"}
    export default [obj.longFieldName, key(), "longFieldName"in obj, __paymentLiteral0,
      new Box().read(), raw\`escaped\\u0020value\`, obj["escaped value"], "escaped value",
      "🍊\\n\\ud800", "🍊\\n\\ud800", "🍊\\n\\ud800", "🍊\\n\\ud800"];
  `);
  assert.ok(shared.startsWith('"use strict";'));
  assert.match(shared, /#longFieldName/);
});

test("module strings and import attributes stay literal; invalid or dynamic scopes aren't rewritten", () => {
  const declarations = `import data from "longModuleName" with {type:"json"};
    export {data as "longModuleName"}; const load = () => import("longModuleName");`;
  const code = `${declarations} const ids = ["longModuleName", "longModuleName", "longModuleName"];`;
  const shared = shareLiterals(code);
  assert.notEqual(shared, code);
  assert.ok(shared.includes(declarations));
  assert.equal(shareLiterals(`${code}eval(data)`), `${code}eval(data)`);
  assert.throws(() => shareLiterals("const broken = ;"), SyntaxError);
});

test("independent build and release preparation produce identical optimized bytes and preserve the CLI manifest", async t => {
  // Don't race other test files or rely on a pre-existing dist.
  const root = await mkdtemp(join(await realpath(tmpdir()), "payments-sharing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await copyBuildInputs(root);
  for (const path of ["package.json", "tsconfig.json", "src"]) {
    await cp(join(repositoryRoot, path), join(root, path), { recursive: true });
  }
  const options = { cwd: root, env: { ...process.env, GITHUB_REF: "", GITHUB_OUTPUT: "" } };
  execFileSync(process.execPath, ["node_modules/@emdash-cms/plugin-cli/dist/index.mjs", "build", "--out-dir", "plain"], options);
  execFileSync("npm", ["run", "plugin:build"], options);
  const built = await readFile(join(root, "dist/sandbox/plugin.mjs"));
  assert.ok(built.length < (await readFile(join(root, "plain/plugin.mjs"))).length);
  assert.deepEqual(await readFile(join(root, "dist/sandbox/manifest.json")), await readFile(join(root, "plain/manifest.json")));
  const report = JSON.parse(execFileSync(process.execPath, ["scripts/release-flow.mjs", "check-bundle-size", "--package"], options));
  assert.equal(report.packagedBackend.bytes, built.length);
  assert.deepEqual(report.discrepancy, { matches: true, byteDelta: 0, sha256Matches: true });
});
