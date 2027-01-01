import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  MAX_BUNDLE_FILE_BYTES, MAX_BUNDLE_FILE_COUNT, MAX_BUNDLE_SIZE, validatePluginBundle,
} from "@emdash-cms/registry-verification/bundle";
import { buildSyntheticPlugin } from "./helpers/registry-build.mjs";
import * as build from "../scripts/build-plugin.mjs";
import * as budget from "../scripts/registry-bundle-budget.mjs";
import * as release from "../scripts/release-flow.mjs";

const { repositoryRoot, verifyBuiltPluginBundleSize, verifyPackagedRegistryBundle } = release;
const { INTERNAL_PLUGIN_BYTE_TARGET: target, REGISTRY_MAX_FILE_BYTES: ceiling, sha256Hex } = budget;
const plugin = "dinkus-payments";
const version = "0.7.0";
const now = "2026-12-28";
const bundle = "dist/sandbox/plugin.mjs";
const buildScript = "scripts/build-plugin.mjs";
const releaseScript = "scripts/release-flow.mjs";
const prepareScript = ".github/scripts/prepare-emdash-release.mjs";
const checkPackage = [releaseScript, "check-bundle-size", "--package"];
const manifest = Buffer.from(JSON.stringify({
  id: plugin, version, capabilities: [], allowedHosts: [], storage: {}, hooks: [], routes: [], admin: { pages: [], widgets: [] },
}));

function backend(size, fill = "a") {
  return Buffer.from("export default { synthetic: true }; // ".padEnd(size, fill));
}

function approval(bytes, overrides = {}) {
  return {
    plugin, release: version, artifact: "backend.js", artifactSha256: sha256Hex(bytes),
    extraBytes: bytes.length - target, emergencyCapacityLeftBytes: ceiling - bytes.length,
    merchantBenefit: "Synthetic checkout recovery fix preventing duplicate payment attempts.",
    alternativesTried: ["Trimmed redundant error messages."],
    approvedBy: "@synthetic-maintainer", approvedAt: "2026-12-27",
    recoveryOwner: "@synthetic-owner", recoveryBy: "2027-01-15",
    ...overrides,
  };
}

// Minimal regular-file USTAR fixtures. Exercise the installed Registry verifier, not a mock.
function archive(bytes, extras = {}) {
  const blocks = [];
  for (const [name, body] of Object.entries({ "backend.js": bytes, "manifest.json": manifest, ...extras })) {
    const header = Buffer.alloc(512);
    header.write(name);
    header.write("0000644\0", 100);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.fill(0x20, 148, 156);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "payments-reserve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const builtPluginPath = join(root, bundle);
  const tarballPath = join(root, "synthetic.tar.gz");
  await mkdir(dirname(builtPluginPath), { recursive: true });
  await writeFile(join(root, "dist/sandbox/manifest.json"), manifest);
  await writeFile(join(root, "package.json"), JSON.stringify({ version }));
  return {
    root, builtPluginPath, tarballPath,
    writeBuild: (bytes) => writeFile(builtPluginPath, bytes),
    checkBuild: (options) => verifyBuiltPluginBundleSize(root, bundle, { now, ref: "", ...options }),
    async checkPackage(bytes, options, extras) {
      await writeFile(tarballPath, archive(bytes, extras));
      return verifyPackagedRegistryBundle({
        tarballPath, builtPluginPath, expectedSlug: plugin, expectedVersion: version, now, ...options,
      });
    },
  };
}

function cli(root, args, ref = process.env.GITHUB_REF) {
  return spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_REF: ref },
  });
}

const today = Date.now();
const date = (offset) => new Date(today + offset * 86_400_000).toISOString().slice(0, 10);

test("build and release re-export shared limits, including the legacy ceiling alias", async (t) => {
  assert.equal(target, 122_880);
  assert.equal(budget.EMERGENCY_RESERVE_BYTES, 8_192);
  assert.equal(ceiling, MAX_BUNDLE_FILE_BYTES);
  assert.equal(budget.REGISTRY_MAX_BUNDLE_BYTES, MAX_BUNDLE_SIZE);
  assert.equal(budget.REGISTRY_MAX_FILE_COUNT, MAX_BUNDLE_FILE_COUNT);
  assert.equal(release.MAX_PLUGIN_BUNDLE_BYTES, ceiling);
  assert.equal(release.verifyPackagedRegistryBundle, budget.verifyPackagedRegistryBundle);
  assert.equal(build.inspectPluginBytes, budget.inspectPluginBytes);

  // Change only the shared module in an isolated copy. Equal literals in either consumer would fail.
  const { root } = await fixture(t);
  for (const file of [buildScript, releaseScript, ".github/scripts/verify-registry-release.mjs"]) {
    await cp(join(repositoryRoot, file), join(root, file));
  }
  const shared = "scripts/registry-bundle-budget.mjs";
  const source = await readFile(join(repositoryRoot, shared), "utf8");
  await writeFile(join(root, shared), source.replace("122_880;", "100;").replace("131_072;", "110;")
    .replace("262_144;", "210;").replace("COUNT = 20;", "COUNT = 5;"));
  for (const script of [buildScript, releaseScript]) {
    const consumer = await import(join(root, script));
    assert.equal(consumer.INTERNAL_PLUGIN_BYTE_TARGET, 100);
    assert.equal(consumer.PLUGIN_BYTE_BUDGET, 100);
    assert.equal(consumer.EMERGENCY_RESERVE_BYTES, 10);
    assert.equal(consumer.REGISTRY_MAX_FILE_BYTES, 110);
    assert.equal(consumer.REGISTRY_MAX_BUNDLE_BYTES, 210);
    assert.equal(consumer.REGISTRY_MAX_FILE_COUNT, 5);
    if (script === releaseScript) assert.equal(consumer.MAX_PLUGIN_BUNDLE_BYTES, 110);
  }
});

test("normal, exact target, one byte over and stale approvals agree across build and release", async (t) => {
  const f = await fixture(t);
  for (const size of [113_934, target]) {
    await f.writeBuild(backend(size));
    assert.equal(await build.checkPluginBytes(f.builtPluginPath), size);
    for (const report of [await f.checkBuild(), await f.checkPackage(backend(size))]) {
      assert.equal(report.status, "within_internal_target");
      assert.equal(report.bytes, size);
      assert.equal(report.remainingInternalBudgetBytes, target - size);
      assert.equal(report.remainingRegistryFileBytes, ceiling - size);
    }
  }
  const over = backend(target + 1);
  await assert.rejects(f.checkBuild({ exception: approval(over) }), /Remove the reserve exception/);
  await f.writeBuild(over);
  const message = /122881 bytes, 1 over the 122880-byte plugin budget.*8191 bytes remaining/;
  await assert.rejects(build.checkPluginBytes(f.builtPluginPath), message);
  await assert.rejects(f.checkBuild(), message);
  await assert.rejects(f.checkPackage(over), message);
});

test("synthetic approvals bind dates, owner, benefit, alternatives, identity, exact bytes and hash", async (t) => {
  const f = await fixture(t);
  const bytes = backend(target + 512);
  const exception = approval(bytes);
  await f.writeBuild(bytes);
  const approved = await f.checkBuild({ exception, baselineBytes: target });
  assert.equal(approved.status, "approved_reserve_exception");
  assert.equal(approved.remainingInternalBudgetBytes, -512);
  assert.equal(approved.remainingRegistryFileBytes, 7_680);
  assert.equal(approved.baselineDeltaBytes, 512);
  assert.equal(approved.exception.approvedBy, exception.approvedBy);
  assert.equal(approved.exception.recoveryOwner, exception.recoveryOwner);
  const deadline = await f.checkPackage(bytes, { exception, now: exception.recoveryBy });
  assert.equal(deadline.status, "approved_reserve_exception");
  await assert.rejects(f.checkPackage(bytes, { exception, now: "2027-01-16" }), /expired on 2027-01-15/);
  await assert.rejects(f.checkBuild({ exception, now: "2026-12-26" }), /not approved until/);
  for (const [patch, error] of [
    [{ recoveryBy: "2026-12-26" }, /cannot precede approvedAt/],
    [{ recoveryBy: "2027-02-30" }, /Invalid calendar recoveryBy/],
    [{ plugin: "dinkus-payments-beta" }, /plugin mismatch/],
    [{ release: "0.7.1" }, /release mismatch/],
    [{ artifact: "manifest.json" }, /artifact mismatch/],
    [{ extraBytes: 513 }, /extraBytes mismatch/],
    [{ emergencyCapacityLeftBytes: 7_679 }, /emergencyCapacityLeftBytes mismatch/],
    [{ merchantBenefit: "" }, /merchantBenefit/],
    [{ alternativesTried: [] }, /alternativesTried/],
    [{ approvedBy: "*" }, /approvedBy/],
    [{ recoveryOwner: " " }, /recoveryOwner/],
    [{ permanent: true }, /Unknown reserve exception field/],
    [{ bypass: true }, /Unknown reserve exception field/],
  ]) {
    await assert.rejects(f.checkBuild({ exception: { ...exception, ...patch } }), error);
  }
  await f.writeBuild(backend(bytes.length, "b"));
  await assert.rejects(f.checkBuild({ exception }), /artifact sha256 mismatch.*fresh maintainer review required/);
});

test("131,072 bytes needs exact approval; 131,073 is rejected even with approval", async (t) => {
  const f = await fixture(t);
  const exact = backend(ceiling);
  await f.writeBuild(exact);
  assert.equal((await validatePluginBundle(archive(exact))).success, true);
  await assert.rejects(f.checkPackage(exact), /131072 bytes, 8192 over the 122880-byte plugin budget/);
  const result = await f.checkPackage(exact, { exception: approval(exact) });
  assert.equal(result.remainingInternalBudgetBytes, -8_192);
  assert.equal(result.remainingRegistryFileBytes, 0);
  assert.equal(result.status, "approved_reserve_exception");
  const over = backend(ceiling + 1);
  const exception = approval(over, { emergencyCapacityLeftBytes: 0 });
  await f.writeBuild(over);
  const error = /131073 bytes, 1 over the 131072-byte EmDash Registry per-file ceiling/;
  await assert.rejects(f.checkBuild({ exception }), error);
  await assert.rejects(f.checkPackage(over, { exception }), error);
  assert.equal((await validatePluginBundle(archive(over))).error.code, "BUNDLE_FILE_SIZE_EXCEEDED");
});

test("decompressed aggregate, other files and file count retain inclusive Registry ceilings", async (t) => {
  const f = await fixture(t);
  const bytes = backend(100_000);
  await f.writeBuild(bytes);
  const extras = { "one.txt": Buffer.alloc(100_000), "two.txt": Buffer.alloc(62_144 - manifest.length) };
  const exact = await f.checkPackage(bytes, {}, extras);
  assert.equal(exact.aggregate.totalDecompressedBytes, 262_144);
  assert.equal(exact.aggregate.remainingRegistryBundleBytes, 0);
  extras["one.txt"] = Buffer.alloc(100_001);
  await assert.rejects(f.checkPackage(bytes, {}, extras), /262145 decompressed bytes.*262144-byte/);
  await assert.rejects(f.checkPackage(bytes, {}, { "big.txt": Buffer.alloc(ceiling + 1) }), /big.txt is 131073/);
  const notes = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`note-${i}.txt`, Buffer.from("ok")]));
  assert.equal((await f.checkPackage(bytes, {}, notes)).aggregate.remainingRegistryFileCount, 0);
  notes["extra.txt"] = Buffer.from("extra");
  await assert.rejects(f.checkPackage(bytes, {}, notes), /21 files, exceeding the 20-file/);
});

test("different size or same-size different packaged bytes fail closed", async (t) => {
  const f = await fixture(t);
  await f.writeBuild(backend(113_934));
  await assert.rejects(f.checkPackage(backend(113_935)), /Discrepancy between built plugin.*byteDelta=\+1/);
  await assert.rejects(f.checkPackage(backend(113_934, "b")), /Discrepancy between built plugin.*byteDelta=0/);
});

// Sandboxed Registry plugins are Block Kit JSON only: React and Kumo belong to trusted native admin entries.
test("React and Kumo never reach the built or packaged backend or the sandbox source graph", async (t) => {
  const f = await fixture(t);
  for (const code of ['import{jsx as e}from"react/jsx-runtime";', 'export{Button}from"@cloudflare/kumo";', 'import("react-dom/client");',
    'const e=Symbol.for("react.transitional.element");', "e.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;"]) {
    const bytes = Buffer.from(`${code}export default{};`);
    await f.writeBuild(bytes);
    await assert.rejects(f.checkBuild(), /dist\/sandbox\/plugin\.mjs must not contain React or Kumo \(Block Kit only\)/, code);
    await assert.rejects(f.checkPackage(bytes), /backend\.js must not contain React or Kumo \(Block Kit only\)/, code);
  }
  assert.deepEqual(budget.findForbiddenRegistryCode((await realBackend()).toString("utf8")), []);
  assert.deepEqual(await budget.findForbiddenSandboxImports("src/plugin.ts", repositoryRoot), []);

  await mkdir(join(f.root, "src"));
  const sandbox = async (files) => {
    for (const [name, source] of Object.entries(files)) await writeFile(join(f.root, "src", name), source);
    return budget.findForbiddenSandboxImports("src/plugin.ts", f.root);
  };
  assert.deepEqual(await sandbox({ "plugin.ts": 'import { routes } from "./routes.ts";\nexport default { routes };', "routes.ts": 'import "emdash";\nexport const routes = {};' }), []);
  assert.deepEqual(await sandbox({ "routes.ts": 'import { createRoot } from "react-dom/client";\nexport const routes = { createRoot };' }),
    ["src/routes.ts imports react-dom/client"]);
  assert.deepEqual(await sandbox({ "routes.ts": 'export const routes = { kumo: () => import("@cloudflare/kumo") };' }),
    ["src/routes.ts imports @cloudflare/kumo"]);
  assert.deepEqual(await sandbox({ "routes.ts": 'export { routes } from "./view.tsx";', "view.tsx": "export const routes = { view: <div /> };" }),
    ["src/view.tsx is JSX in the sandbox source graph"]);
});

test("standard build, package check and preparation read one optional reviewed record, never CLI approvals or clocks", async (t) => {
  const f = await fixture(t);
  const { root } = f;
  const bytes = await buildSyntheticPlugin(root, version, target + 512);
  const ref = `refs/tags/v${version}`;
  assert.match(cli(root, [buildScript], "refs/tags/v0.7.1").stderr, /Stable tag .* does not match package.json/);
  assert.match(cli(root, [buildScript], "refs/tags/v0.8.0-beta").stderr, /Invalid release tag/);
  const record = approval(bytes, { approvedAt: date(-2), recoveryBy: date(1) });
  const path = join(root, "registry-reserve-exception.json");
  await writeFile(path, JSON.stringify(record));
  const commands = [[buildScript], [releaseScript, "check-bundle-size"], checkPackage, [prepareScript]];
  for (const args of commands) {
    const run = cli(root, args, ref);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /approved_reserve_exception/);
    for (const flag of ["--now=2026-12-28", "--exception-file=other.json"]) {
      const rejected = cli(root, [...args, flag], ref);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr, /Unknown option/);
    }
  }
  await writeFile(path, JSON.stringify({ ...record, recoveryBy: date(-1) }));
  for (const args of commands) assert.match(cli(root, args, ref).stderr, /Reserve exception expired/);
  await writeFile(path, "null");
  await assert.rejects(f.checkBuild(), /single approval object/);
});

test("beta tag binds the actual build, release checks and prepared backend to one 124000-byte approval", async (t) => {
  const { root, builtPluginPath } = await fixture(t);
  const beta = "dinkus-payments-beta";
  const tagVersion = "0.8.0-beta.2";
  const ref = `refs/tags/v${tagVersion}`;
  const selector = ["--slug", beta, "--version", tagVersion];
  const bytes = await buildSyntheticPlugin(root, version, 124_000);
  assert.equal(bytes.length, 124_000);
  const path = join(root, "registry-reserve-exception.json");
  const record = approval(bytes, { plugin: beta, release: tagVersion, approvedAt: date(-2), recoveryBy: date(1) });
  await writeFile(path, JSON.stringify(record));

  // The delegated job builds with the gated ref, then passes the matching flags to preparation.
  const output = execFileSync("npm", ["run", "plugin:build"], {
    cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_REF: ref, GITHUB_OUTPUT: "" },
  });
  assert.match(output, /bytes=124000 .*status=approved_reserve_exception/);
  assert.deepEqual(await readFile(builtPluginPath), bytes);
  const source = JSON.parse(await readFile(join(root, "dist/sandbox/manifest.json"), "utf8"));
  assert.equal(source.id, plugin);
  assert.equal(source.version, version);
  const prepare = [prepareScript, ...selector];
  const prepared = cli(root, prepare, ref);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.match(prepared.stdout, /backend_matches_build=true status=approved_reserve_exception/);
  const tarball = `.emdash-release/${beta}-${tagVersion}.tar.gz`;
  const build = [buildScript, "--json"];
  const check = [releaseScript, "check-bundle-size"];
  const verify = [...check, "--tarball", tarball];
  for (const args of [build, check, checkPackage, verify]) {
    const result = cli(root, args, ref);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.plugin, beta);
    assert.equal(report.release, tagVersion);
    assert.equal(report.sha256, sha256Hex(bytes));
    assert.equal(report.bytes, 124_000);
    assert.equal(report.remainingInternalBudgetBytes, -1_120);
    assert.equal(report.remainingRegistryFileBytes, 7_072);
    assert.equal(report.baselineDeltaBytes, 10_066);
    assert.equal(report.status, "approved_reserve_exception");
    if (args === verify) {
      assert.equal(report.discrepancy.matches, true);
      t.diagnostic(`${report.plugin}@${report.release} ${budget.formatBudgetSummaryLine(report)}`);
    }
  }
  // No tag means a source build, not permission for the record to select its own release.
  assert.match(cli(root, build, "refs/heads/main").stderr, /plugin mismatch/);
  assert.match(cli(root, build, "refs/tags/v0.8.0-beta.3").stderr, /release mismatch/);
  assert.match(cli(root, verify, "refs/tags/v0.8.0-beta.3").stderr, /BUNDLE_VERSION_MISMATCH/);
  assert.match(cli(root, [...prepare, `${plugin}@${version}`], ref).stderr, /selector conflicts/);
  for (const args of [check, checkPackage, verify, [prepareScript]]) {
    assert.match(cli(root, [...args, "--slug", plugin], ref).stderr, /Release slug/);
    assert.match(cli(root, [...args, "--version", "0.8.0-beta.3"], ref).stderr, /does not match.*tag/);
  }
  for (const [patch, error] of [
    [{ plugin, release: version }, /plugin mismatch/],
    [{ release: "0.8.0-beta.1" }, /release mismatch/],
    [{ artifactSha256: "0".repeat(64) }, /artifact sha256 mismatch/],
    [{ recoveryBy: date(-1) }, /Reserve exception expired/],
  ]) {
    await writeFile(path, JSON.stringify({ ...record, ...patch }));
    for (const args of [build, check, prepare, checkPackage, verify]) {
      const denied = cli(root, args, ref);
      assert.notEqual(denied.status, 0);
      assert.match(denied.stderr, error);
    }
  }
});

test("scoped approval carries one 124000-byte artifact across main, beta and stable without editing the record", async (t) => {
  const { root, builtPluginPath } = await fixture(t);
  const beta = "dinkus-payments-beta";
  const betaVersion = "0.8.0-beta.2";
  const stableVersion = "0.8.0";
  const bytes = await buildSyntheticPlugin(root, version, 124_000);
  const sha = sha256Hex(bytes);
  const { plugin: _plugin, release: _release, ...base } = approval(bytes, {
    approvedAt: date(-2),
    recoveryBy: date(1),
  });
  const scopes = [
    { plugin, release: version },
    { plugin: beta, release: betaVersion },
    { plugin, release: stableVersion },
  ];
  const record = { ...base, scopes };
  const path = join(root, "registry-reserve-exception.json");
  await writeFile(path, JSON.stringify(record));

  const buildJson = [buildScript, "--json"];
  const check = [releaseScript, "check-bundle-size"];

  // Phase 1: main-branch build and checks before Cut beta.
  for (const args of [buildJson, check, checkPackage]) {
    const res = cli(root, args, "refs/heads/main");
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.plugin, plugin);
    assert.equal(report.release, version);
    assert.equal(report.sha256, sha);
    assert.equal(report.status, "approved_reserve_exception");
  }

  // Phase 2: tagged beta build, prepare and verify.
  const betaRef = `refs/tags/v${betaVersion}`;
  const betaPrepare = [prepareScript, "--slug", beta, "--version", betaVersion];
  const betaTarball = `.emdash-release/${beta}-${betaVersion}.tar.gz`;
  assert.equal(cli(root, betaPrepare, betaRef).status, 0);
  for (const args of [buildJson, check, checkPackage, [...check, "--tarball", betaTarball]]) {
    const res = cli(root, args, betaRef);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.plugin, beta);
    assert.equal(report.release, betaVersion);
    assert.equal(report.sha256, sha);
    assert.equal(report.status, "approved_reserve_exception");
  }

  // Phase 3: stable promotion bumps package.json/manifest version without editing the exception file.
  async function rebuildVersion(nextVersion) {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    await writeFile(join(root, "package.json"), JSON.stringify({ ...pkg, version: nextVersion }));
    execFileSync(process.execPath, ["node_modules/@emdash-cms/plugin-cli/dist/index.mjs", "build", "--out-dir", "dist/sandbox"], {
      cwd: root, env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_REF: "" },
    });
    return readFile(builtPluginPath);
  }
  const stableBytes = await rebuildVersion(stableVersion);
  assert.deepEqual(stableBytes, bytes);
  assert.deepEqual(await readFile(builtPluginPath), bytes);
  const stableRef = `refs/tags/v${stableVersion}`;
  const stablePrepare = [prepareScript, "--slug", plugin, "--version", stableVersion];
  const stableTarball = `.emdash-release/${plugin}-${stableVersion}.tar.gz`;
  assert.equal(cli(root, stablePrepare, stableRef).status, 0);
  for (const args of [buildJson, check, checkPackage, [...check, "--tarball", stableTarball]]) {
    const res = cli(root, args, stableRef);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.plugin, plugin);
    assert.equal(report.release, stableVersion);
    assert.equal(report.sha256, sha);
    assert.equal(report.status, "approved_reserve_exception");
  }
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), record);

  // Unapproved phases fail closed (and release selection stays independent of scopes).
  assert.match(cli(root, buildJson, "refs/tags/v0.8.0-beta.3").stderr, /scope mismatch.*0\.8\.0-beta\.3 is not approved/);
  assert.match(cli(root, buildJson, "refs/tags/v0.8.1").stderr, /Stable tag v0\.8\.1 does not match package\.json/);
  await rebuildVersion("0.8.1");
  assert.match(cli(root, buildJson, "refs/tags/v0.8.1").stderr, /scope mismatch.*0\.8\.1 is not approved/);
  // Restore 0.8.0 bytes for validation tests below.
  await rebuildVersion(stableVersion);
  for (const [invalid, pattern] of [
    [{ ...record, artifactSha256: "0".repeat(64) }, /artifact sha256 mismatch/],
    [{ ...record, scopes: [] }, /non-empty array/],
    [{ ...record, scopes: scopes[0] }, /non-empty array/],
    [{ ...record, scopes: [scopes[2], scopes[2]] }, /Duplicate reserve exception scope/],
    [{ ...record, scopes: [{ plugin: "dinkus-*", release: stableVersion }] }, /without wildcards/],
    [{ ...record, scopes: [{ plugin: "dinkus-payments-?", release: stableVersion }] }, /without wildcards/],
    [{ ...record, scopes: [{ plugin: "*", release: stableVersion }] }, /concrete non-empty/],
    [{ ...record, scopes: [{ plugin, release: "0.8.*" }] }, /exact release version without wildcards/],
    [{ ...record, scopes: [{ plugin, release: "0.8.0-beta.*" }] }, /exact release version without wildcards/],
    [{ ...record, scopes: [{ plugin, release: stableVersion, extra: true }] }, /Unknown reserve exception scopes\[0\] field/],
    [{ ...record, scopes: [null] }, /must be a \{ plugin, release \} object/],
    [{ ...record, plugin, release: stableVersion }, /either top-level plugin\/release or scopes, not both/],
    [{ ...record, plugin }, /either top-level plugin\/release or scopes, not both/],
    [{ ...record, release: stableVersion }, /either top-level plugin\/release or scopes, not both/],
    [base, /plugin mismatch/],
    [{ ...record, scopes: [{ plugin: beta, release: betaVersion }] }, /scope mismatch.*dinkus-payments@0\.8\.0 is not approved/],
  ]) {
    await writeFile(path, JSON.stringify(invalid));
    const denied = cli(root, buildJson, stableRef);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, pattern);
  }
});

async function realBackend() {
  if (!existsSync(join(repositoryRoot, bundle))) {
    execFileSync("npm", ["run", "plugin:build"], { cwd: repositoryRoot, stdio: "inherit" });
  }
  return readFile(join(repositoryRoot, bundle));
}

test("official Registry preparation keeps both MCP schemas alongside the byte-identical backend", async (t) => {
  const built = await realBackend();
  const source = JSON.parse(await readFile(join(repositoryRoot, "dist/sandbox/manifest.json"), "utf8"));
  const out = await mkdtemp(join(tmpdir(), "payments-mcp-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const run = cli(repositoryRoot, [prepareScript, "--out-dir", join(out, "release")], "");
  assert.equal(run.status, 0, run.stderr);
  const bytes = await readFile(join(out, "release", `${source.id}-${source.version}.tar.gz`));
  const result = await validatePluginBundle(bytes);
  assert.equal(result.success, true);
  assert.deepEqual(result.value.manifest.mcp.tools.map(tool => tool.name), ["payments_status_show", "payments_sales_summary"]);
  assert.deepEqual(result.value.manifest.mcp, source.mcp);
  assert.deepEqual(Buffer.from(result.value.backend), built);
});

test("default CI command reports signed first-pilot delta, real packaged identity and both margins", async () => {
  const built = await realBackend();
  const run = cli(repositoryRoot, checkPackage);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.artifact, "backend.js");
  assert.equal(report.builtPlugin.path, bundle);
  assert.equal(report.builtPlugin.bytes, built.length);
  assert.equal(report.packagedBackend.bytes, built.length);
  assert.equal(report.packagedBackend.sha256, sha256Hex(built));
  assert.deepEqual(report.discrepancy, { matches: true, byteDelta: 0, sha256Matches: true });
  assert.equal(report.baselineSource, "first-pilot@6c61906ba7be4de841cd3b6062e3e8c3360dba67");
  assert.equal(report.baselineBytes, 113_934);
  assert.equal(report.baselineDeltaBytes, built.length - 113_934);
  assert.equal(report.remainingInternalBudgetBytes, 122_880 - built.length);
  assert.equal(report.remainingRegistryFileBytes, 131_072 - built.length);
  assert.ok(report.aggregate.totalDecompressedBytes <= 262_144);
  assert.ok(report.aggregate.fileCount <= 20);
  if (built.length <= target) {
    assert.equal(report.status, "within_internal_target");
    assert.equal(report.exception, null);
  } else {
    assert.equal(report.status, "approved_reserve_exception");
    assert.equal(report.exception.artifactSha256, sha256Hex(built));
  }
  const summary = budget.formatBudgetSummaryLine(report);
  assert.equal(run.stderr.trim(), summary);
  assert.match(summary, /registry_artifact=backend\.js bytes=\d+ .*baseline_bytes=113934 baseline_delta=[+-]\d+ /);
  assert.match(summary, /internal_target=122880 remaining_internal_budget=-?\d+ registry_max_file=131072 remaining_registry_file=\d+/);
  const buildReport = JSON.parse(cli(repositoryRoot, [buildScript, "--json"]).stdout);
  for (const field of ["plugin", "release", "sha256", "bytes", "baselineSource", "baselineDeltaBytes", "remainingInternalBudgetBytes", "remainingRegistryFileBytes"]) {
    assert.equal(buildReport[field], report[field]);
  }
});

test("provided baselines replace the fixed snapshot for reporting only", async (t) => {
  const { root } = await fixture(t);
  const baseline = join(root, "baseline.json");
  const output = join(root, "github-output");
  const bytes = (await realBackend()).length;
  await writeFile(baseline, JSON.stringify({ packagedBackend: { bytes: bytes + 3 } }));
  const run = cli(repositoryRoot, [...checkPackage, "--baseline-file", baseline, "--github-output", output]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).baselineSource, "provided");
  assert.match(run.stderr, /baseline_delta=-3 /);
  const outputs = await readFile(output, "utf8");
  assert.match(outputs, /^artifact=backend\.js$/m);
  assert.match(outputs, /^backendMatchesBuild=true$/m);
  assert.match(outputs, /^baselineDeltaBytes=-3$/m);
  const buildRun = cli(repositoryRoot, [buildScript, "--baseline-bytes", String(bytes - 2)]);
  assert.match(buildRun.stdout, /baseline_source=provided .*baseline_delta=\+2 /);
  await assert.rejects(release.runReleaseFlowCli(["check-bundle-size", "--baseline-file", baseline, "--baseline-bytes", "1"]), /not both/);
});
