import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { EXPECTED_SANDBOX_FILES } from "../scripts/build-plugin.mjs";
import { repositoryRoot } from "../scripts/repo-contract.mjs";

function ensurePluginBuilt() {
  const missing = EXPECTED_SANDBOX_FILES.some(
    (filename) => !existsSync(join(repositoryRoot, "dist", "sandbox", filename)),
  );
  if (missing) {
    execFileSync("npm", ["run", "plugin:build"], { cwd: repositoryRoot, stdio: "inherit" });
  }
}

test("package.json declares valid ESM/TS entrypoints, peerDependencies, engines, and zero unused runtime deps", async () => {
  const pkg = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));

  assert.equal(pkg.main, "./dist/sandbox/index.mjs");
  assert.equal(pkg.types, "./dist/sandbox/index.d.mts");
  assert.deepEqual(pkg.exports, {
    ".": {
      types: "./dist/sandbox/index.d.mts",
      default: "./dist/sandbox/index.mjs",
    },
    "./sandbox": {
      types: "./dist/sandbox/plugin.d.mts",
      default: "./dist/sandbox/plugin.mjs",
    },
    "./package.json": "./package.json",
  });
  assert.deepEqual(pkg.files, ["dist/sandbox", "emdash-plugin.jsonc", "README.md", "LICENSE"]);
  assert.deepEqual(pkg.engines, { node: ">=24.15.0 <25" });
  assert.deepEqual(pkg.peerDependencies, { emdash: ">=1.5.0 <2" });
  assert.equal(pkg.devDependencies.emdash, "1.8.0");
  assert.equal(pkg.dependencies, undefined);
  assert.ok(pkg.devDependencies.stripe, "stripe stays available in devDependencies for worker/tests");
  assert.ok(pkg.devDependencies.jose, "jose stays available in devDependencies for worker/tests");
  assert.equal(pkg.homepage, "https://github.com/dinkuskit/payments#readme");
  assert.deepEqual(pkg.bugs, { url: "https://github.com/dinkuskit/payments/issues" });
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes("emdash-plugin"));
});

test("npm pack ships only clean EmDash plugin artifacts plus emdash-plugin.jsonc without worker or duplicate files", async () => {
  ensurePluginBuilt();

  const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  const [packInfo] = JSON.parse(raw);
  const packedPaths = packInfo.files.map((entry) => entry.path).sort();

  assert.deepEqual(packedPaths, [
    "LICENSE",
    "README.md",
    "dist/sandbox/index.d.mts",
    "dist/sandbox/index.mjs",
    "dist/sandbox/manifest.json",
    "dist/sandbox/plugin.d.mts",
    "dist/sandbox/plugin.mjs",
    "emdash-plugin.jsonc",
    "package.json",
  ]);
  assert.ok(
    packInfo.unpackedSize < 250_000,
    `expected clean unpacked tarball size < 250 KB, got ${packInfo.unpackedSize} bytes`,
  );

  // Confirm no external runtime imports of stripe/jose in shipped JS entrypoints.
  for (const rel of ["dist/sandbox/index.mjs", "dist/sandbox/plugin.mjs"]) {
    const code = await readFile(join(repositoryRoot, rel), "utf8");
    assert.doesNotMatch(code, /\b(?:from|require\s*\()\s*["'](?:stripe|jose)["']/);
  }

  // Confirm built entrypoints load in Node ESM and match the descriptor entrypoint.
  const { default: descriptor } = await import(
    pathToFileURL(join(repositoryRoot, "dist/sandbox/index.mjs")).href
  );
  assert.equal(descriptor.id, "dinkus-payments");
  assert.equal(descriptor.entrypoint, "@dinkuskit/payments/sandbox");

  const { default: sandboxPlugin } = await import(
    pathToFileURL(join(repositoryRoot, "dist/sandbox/plugin.mjs")).href
  );
  assert.ok(sandboxPlugin?.routes?.admin, "sandbox plugin exports admin route");
  assert.ok(sandboxPlugin?.routes?.["settlement/start"], "sandbox plugin exports settlement routes");
});

test("README has accurate host link, npm usage instructions, and no stale refs", async () => {
  const readme = await readFile(join(repositoryRoot, "README.md"), "utf8");
  assert.match(readme, /https:\/\/github\.com\/dinkuskit\/host\b/);
  assert.match(readme, /npm install @dinkuskit\/payments/);
  assert.match(readme, /@dinkuskit\/payments\/sandbox/);
  assert.doesNotMatch(readme, /template-store\/tree\/main\/packages\/host/);
  assert.doesNotMatch(readme, /no released store does\s+yet/i);
  assert.doesNotMatch(readme, /node bin\/dinkus-payments\.mjs/);
  assert.doesNotMatch(readme, /payments-standalone-direction-042|payments-cli-scaffold-032/);
});
