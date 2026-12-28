import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { validatePluginBundle } from "@emdash-cms/registry-verification/bundle";

import {
  EMERGENCY_RESERVE_BYTES,
  INTERNAL_PLUGIN_BYTE_TARGET,
  PLUGIN_BYTE_BUDGET,
  REGISTRY_MAX_BUNDLE_BYTES,
  REGISTRY_MAX_FILE_BYTES,
  REGISTRY_MAX_FILE_COUNT,
  checkPluginBytes,
  inspectPluginBytes,
} from "../scripts/build-plugin.mjs";
import {
  evaluatePluginArtifactBudget,
  formatBudgetSummaryLine,
  sha256Hex,
  verifyPackagedRegistryBundle,
} from "../scripts/registry-bundle-budget.mjs";
import {
  MAX_PLUGIN_BUNDLE_BYTES,
  repositoryRoot,
  runReleaseFlowCli,
  verifyBuiltPluginBundleSize,
  verifyPreparedRegistryBundle,
} from "../scripts/release-flow.mjs";

const SYNTHETIC_PLUGIN = "dinkus-payments";
const SYNTHETIC_RELEASE = "0.7.0";
const SYNTHETIC_NOW = "2026-12-28";

function makeSyntheticBackend(totalBytes, fillChar = "a") {
  const prefix = "export default { synthetic: true }; // ";
  assert.ok(totalBytes >= prefix.length, "synthetic backend must fit prefix");
  return Buffer.from(prefix + fillChar.repeat(totalBytes - prefix.length), "utf8");
}

function makeSyntheticManifest(id = SYNTHETIC_PLUGIN, version = SYNTHETIC_RELEASE) {
  return Buffer.from(
    JSON.stringify({
      id,
      version,
      capabilities: ["network:request"],
      allowedHosts: ["api.stripe.com", "api.authorize.net", "apitest.authorize.net"],
      storage: {},
      hooks: [],
      routes: [],
      admin: {
        pages: [],
        widgets: [],
      },
    }),
    "utf8",
  );
}

function buildSyntheticTarGz(entries, mtimeSeconds = 1_798_478_400) {
  const blocks = [];
  for (const { name, content } of entries) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(name.length, 100), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${mtimeSeconds.toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header, body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function makeSyntheticException(backendBytes, overrides = {}) {
  const extraBytes = backendBytes.byteLength - INTERNAL_PLUGIN_BYTE_TARGET;
  const emergencyCapacityLeftBytes = REGISTRY_MAX_FILE_BYTES - backendBytes.byteLength;
  return {
    plugin: SYNTHETIC_PLUGIN,
    release: SYNTHETIC_RELEASE,
    artifact: "backend.js",
    artifactSha256: sha256Hex(backendBytes),
    extraBytes,
    emergencyCapacityLeftBytes,
    merchantBenefit: "Synthetic checkout recovery fix preventing duplicate payment attempts.",
    alternativesTried: [
      "Trimmed redundant error strings before requesting reserve space.",
      "Collapsed duplicate helper branches across provider adapters.",
    ],
    approvedBy: "@synthetic-maintainer",
    approvedAt: "2026-12-27",
    recoveryOwner: "@synthetic-owner",
    recoveryBy: "2027-01-15",
    ...overrides,
  };
}

function ensurePluginBuilt() {
  if (!existsSync(join(repositoryRoot, "dist/sandbox/plugin.mjs"))) {
    execFileSync("npm", ["run", "plugin:build"], { cwd: repositoryRoot, stdio: "inherit" });
  }
}

test("build and release scripts share exact internal target, reserve, and upstream Registry limits without drift", () => {
  assert.equal(PLUGIN_BYTE_BUDGET, 122_880);
  assert.equal(INTERNAL_PLUGIN_BYTE_TARGET, 122_880);
  assert.equal(EMERGENCY_RESERVE_BYTES, 8_192);
  assert.equal(REGISTRY_MAX_FILE_BYTES, 131_072);
  assert.equal(MAX_PLUGIN_BUNDLE_BYTES, 131_072);
  assert.equal(REGISTRY_MAX_BUNDLE_BYTES, 262_144);
  assert.equal(REGISTRY_MAX_FILE_COUNT, 20);
  assert.equal(REGISTRY_MAX_FILE_BYTES - INTERNAL_PLUGIN_BYTE_TARGET, EMERGENCY_RESERVE_BYTES);
});

test("normal, exact target (122,880 B), and one byte over target (122,881 B) behave identically across build and release checks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payments-reserve-normal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "dist/sandbox"), { recursive: true });
  await writeFile(join(dir, "dist/sandbox/manifest.json"), makeSyntheticManifest());
  const pluginPath = join(dir, "dist/sandbox/plugin.mjs");

  // 1. Normal build below internal target with baseline delta.
  const normalBuf = makeSyntheticBackend(113_934);
  await writeFile(pluginPath, normalBuf);
  const buildNormal = await inspectPluginBytes(pluginPath, {
    measuredPath: "dist/sandbox/plugin.mjs",
    plugin: SYNTHETIC_PLUGIN,
    release: SYNTHETIC_RELEASE,
    baselineBytes: 113_800,
    now: SYNTHETIC_NOW,
  });
  const releaseNormal = await verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
    baselineBytes: 113_800,
    now: SYNTHETIC_NOW,
  });
  assert.equal(buildNormal.status, "within_internal_target");
  assert.equal(buildNormal.bytes, 113_934);
  assert.equal(buildNormal.baselineBytes, 113_800);
  assert.equal(buildNormal.baselineDeltaBytes, 134);
  assert.equal(buildNormal.remainingInternalBudgetBytes, 8_946);
  assert.equal(buildNormal.remainingRegistryFileBytes, 17_138);
  assert.equal(releaseNormal.remainingInternalBudgetBytes, buildNormal.remainingInternalBudgetBytes);
  assert.equal(releaseNormal.remainingRegistryFileBytes, buildNormal.remainingRegistryFileBytes);
  assert.match(
    formatBudgetSummaryLine(buildNormal),
    /internal_target=122880 remaining_internal_budget=8946 registry_max_file=131072 remaining_registry_file=17138 emergency_reserve=8192/,
  );

  // 2. Exact internal target (122,880 B) passes without exception.
  const exactTargetBuf = makeSyntheticBackend(INTERNAL_PLUGIN_BYTE_TARGET);
  await writeFile(pluginPath, exactTargetBuf);
  assert.equal(await checkPluginBytes(pluginPath), INTERNAL_PLUGIN_BYTE_TARGET);
  const exactRelease = await verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
    now: SYNTHETIC_NOW,
  });
  assert.equal(exactRelease.bytes, 122_880);
  assert.equal(exactRelease.remainingInternalBudgetBytes, 0);
  assert.equal(exactRelease.remainingRegistryFileBytes, 8_192);
  assert.equal(exactRelease.status, "within_internal_target");

  // Stale/unnecessary exception when already within internal target is rejected.
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: makeSyntheticException(makeSyntheticBackend(INTERNAL_PLUGIN_BYTE_TARGET + 1)),
      now: SYNTHETIC_NOW,
    }),
    /Remove the reserve exception/,
  );

  // 3. One byte over internal target (122,881 B) fails closed in BOTH build and release checks.
  const overByOneBuf = makeSyntheticBackend(INTERNAL_PLUGIN_BYTE_TARGET + 1);
  await writeFile(pluginPath, overByOneBuf);
  await assert.rejects(
    checkPluginBytes(pluginPath),
    /122881 bytes, 1 over the 122880-byte plugin budget/,
  );
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", { now: SYNTHETIC_NOW }),
    /122881 bytes, 1 over the 122880-byte plugin budget.*8191 bytes remaining to the 131072-byte EmDash Registry per-file ceiling/,
  );
});

test("narrowly approved reserve exception passes; expired, mismatched, altered, and blanket exceptions fail closed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payments-reserve-exceptions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "dist/sandbox"), { recursive: true });
  await writeFile(join(dir, "dist/sandbox/manifest.json"), makeSyntheticManifest());

  const pluginPath = join(dir, "dist/sandbox/plugin.mjs");
  const tarballPath = join(dir, "synthetic-bundle.tar.gz");
  const backendBuf = makeSyntheticBackend(INTERNAL_PLUGIN_BYTE_TARGET + 512);
  await writeFile(pluginPath, backendBuf);
  await writeFile(
    tarballPath,
    buildSyntheticTarGz([
      { name: "backend.js", content: backendBuf },
      { name: "manifest.json", content: makeSyntheticManifest() },
    ]),
  );

  const validException = makeSyntheticException(backendBuf);

  // Narrowly approved exception succeeds before and on recoveryBy date.
  const approvedBuild = await verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
    exception: validException,
    baselineBytes: INTERNAL_PLUGIN_BYTE_TARGET,
    now: "2026-12-28",
  });
  assert.equal(approvedBuild.status, "approved_reserve_exception");
  assert.equal(approvedBuild.remainingInternalBudgetBytes, -512);
  assert.equal(approvedBuild.remainingRegistryFileBytes, 7_680);
  assert.equal(approvedBuild.baselineDeltaBytes, 512);
  assert.equal(approvedBuild.exception.approvedBy, "@synthetic-maintainer");
  assert.equal(approvedBuild.exception.recoveryOwner, "@synthetic-owner");

  const approvedOnDeadline = await verifyPackagedRegistryBundle({
    tarballPath,
    builtPluginPath: pluginPath,
    expectedSlug: SYNTHETIC_PLUGIN,
    expectedVersion: SYNTHETIC_RELEASE,
    exception: validException,
    baselineBytes: INTERNAL_PLUGIN_BYTE_TARGET,
    now: "2027-01-15",
  });
  assert.equal(approvedOnDeadline.status, "approved_reserve_exception");
  assert.equal(approvedOnDeadline.discrepancy.matches, true);
  assert.equal(approvedOnDeadline.remainingInternalBudgetBytes, -512);
  assert.equal(approvedOnDeadline.remainingRegistryFileBytes, 7_680);

  // Expired one day after recoveryBy.
  await assert.rejects(
    verifyPackagedRegistryBundle({
      tarballPath,
      builtPluginPath: pluginPath,
      expectedSlug: SYNTHETIC_PLUGIN,
      expectedVersion: SYNTHETIC_RELEASE,
      exception: validException,
      now: "2027-01-16",
    }),
    /expired on 2027-01-15/,
  );

  // Invalid recoveryBy < approvedAt and invalid calendar date.
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: { ...validException, recoveryBy: "2026-12-26" },
      now: "2026-12-26",
    }),
    /cannot precede approvedAt/,
  );
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: { ...validException, recoveryBy: "2027-02-30" },
      now: SYNTHETIC_NOW,
    }),
    /Invalid calendar recoveryBy/,
  );

  // Mismatched plugin, release, artifact, extraBytes, emergencyCapacityLeftBytes.
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: { ...validException, plugin: "dinkus-payments-beta" },
      now: SYNTHETIC_NOW,
    }),
    /plugin mismatch/,
  );
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: { ...validException, release: "0.7.1" },
      now: SYNTHETIC_NOW,
    }),
    /release mismatch/,
  );
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: { ...validException, artifact: "manifest.json" },
      now: SYNTHETIC_NOW,
    }),
    /artifact mismatch/,
  );
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: { ...validException, extraBytes: 513 },
      now: SYNTHETIC_NOW,
    }),
    /extraBytes mismatch/,
  );
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: { ...validException, emergencyCapacityLeftBytes: 7_679 },
      now: SYNTHETIC_NOW,
    }),
    /emergencyCapacityLeftBytes mismatch/,
  );

  // Artifact changes by 1 byte at identical size -> sha256 mismatch requires fresh review.
  const mutatedSameSize = makeSyntheticBackend(INTERNAL_PLUGIN_BYTE_TARGET + 512, "b");
  assert.equal(mutatedSameSize.byteLength, backendBuf.byteLength);
  await writeFile(pluginPath, mutatedSameSize);
  await assert.rejects(
    verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
      exception: validException,
      now: SYNTHETIC_NOW,
    }),
    /artifact sha256 mismatch.*fresh maintainer review required/,
  );

  // Missing governance fields or wildcard / permanent blanket overrides are rejected.
  await writeFile(pluginPath, backendBuf);
  for (const [label, broken] of [
    ["missing merchantBenefit", { ...validException, merchantBenefit: "" }],
    ["empty alternativesTried", { ...validException, alternativesTried: [] }],
    ["wildcard approvedBy", { ...validException, approvedBy: "*" }],
    ["missing recoveryOwner", { ...validException, recoveryOwner: "   " }],
    ["permanent override key", { ...validException, permanent: true }],
    ["blanket bypass key", { ...validException, bypass: true }],
  ]) {
    await assert.rejects(
      verifyBuiltPluginBundleSize(dir, "dist/sandbox/plugin.mjs", {
        exception: broken,
        now: SYNTHETIC_NOW,
      }),
      Error,
      `expected rejection for ${label}`,
    );
  }
});

test("upstream 131,072-byte per-file boundary passes only with exact narrow approval; 131,073 bytes is rejected even with approval", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payments-reserve-upstream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "dist/sandbox"), { recursive: true });
  await writeFile(join(dir, "dist/sandbox/manifest.json"), makeSyntheticManifest());

  // Exact upstream per-file boundary: 131,072 bytes (8,192 B over internal target, 0 B Registry room left).
  const exactCeilingBuf = makeSyntheticBackend(REGISTRY_MAX_FILE_BYTES);
  const pluginPath = join(dir, "dist/sandbox/plugin.mjs");
  const exactTarball = join(dir, "exact-ceiling.tar.gz");
  await writeFile(pluginPath, exactCeilingBuf);
  await writeFile(
    exactTarball,
    buildSyntheticTarGz([
      { name: "backend.js", content: exactCeilingBuf },
      { name: "manifest.json", content: makeSyntheticManifest() },
    ]),
  );

  // Confirm upstream verifier itself accepts exact 131,072-byte backend.js.
  const upstreamExact = await validatePluginBundle(new Uint8Array(await readFile(exactTarball)), {
    expectedSlug: SYNTHETIC_PLUGIN,
    expectedVersion: SYNTHETIC_RELEASE,
  });
  assert.equal(upstreamExact.success, true);

  // Without approval, 131,072 B is rejected against the 122,880 B internal target.
  await assert.rejects(
    verifyPackagedRegistryBundle({
      tarballPath: exactTarball,
      builtPluginPath: pluginPath,
      expectedSlug: SYNTHETIC_PLUGIN,
      expectedVersion: SYNTHETIC_RELEASE,
      now: SYNTHETIC_NOW,
    }),
    /131072 bytes, 8192 over the 122880-byte plugin budget/,
  );

  // With exact narrow approval (extraBytes: 8192, emergencyCapacityLeftBytes: 0), 131,072 B passes.
  const exactApproval = makeSyntheticException(exactCeilingBuf);
  assert.equal(exactApproval.extraBytes, EMERGENCY_RESERVE_BYTES);
  assert.equal(exactApproval.emergencyCapacityLeftBytes, 0);
  const ceilingReport = await verifyPackagedRegistryBundle({
    tarballPath: exactTarball,
    builtPluginPath: pluginPath,
    expectedSlug: SYNTHETIC_PLUGIN,
    expectedVersion: SYNTHETIC_RELEASE,
    exception: exactApproval,
    now: SYNTHETIC_NOW,
  });
  assert.equal(ceilingReport.bytes, 131_072);
  assert.equal(ceilingReport.remainingInternalBudgetBytes, -8_192);
  assert.equal(ceilingReport.remainingRegistryFileBytes, 0);
  assert.equal(ceilingReport.status, "approved_reserve_exception");

  // One byte above upstream ceiling: 131,073 bytes MUST fail EVEN WITH approval.
  const overCeilingBuf = makeSyntheticBackend(REGISTRY_MAX_FILE_BYTES + 1);
  const overTarball = join(dir, "over-ceiling.tar.gz");
  await writeFile(pluginPath, overCeilingBuf);
  await writeFile(
    overTarball,
    buildSyntheticTarGz([
      { name: "backend.js", content: overCeilingBuf },
      { name: "manifest.json", content: makeSyntheticManifest() },
    ]),
  );

  const overCeilingApproval = makeSyntheticException(overCeilingBuf, {
    extraBytes: EMERGENCY_RESERVE_BYTES + 1,
    emergencyCapacityLeftBytes: 0,
  });
  assert.throws(
    () =>
      evaluatePluginArtifactBudget({
        bytes: overCeilingBuf.byteLength,
        sha256: sha256Hex(overCeilingBuf),
        artifact: "backend.js",
        measuredPath: "dist/sandbox/plugin.mjs",
        plugin: SYNTHETIC_PLUGIN,
        release: SYNTHETIC_RELEASE,
        exception: overCeilingApproval,
        now: SYNTHETIC_NOW,
      }),
    /131073 bytes, 1 over the 131072-byte EmDash Registry per-file ceiling/,
  );
  await assert.rejects(
    verifyPackagedRegistryBundle({
      tarballPath: overTarball,
      builtPluginPath: pluginPath,
      expectedSlug: SYNTHETIC_PLUGIN,
      expectedVersion: SYNTHETIC_RELEASE,
      exception: overCeilingApproval,
      now: SYNTHETIC_NOW,
    }),
    /131073 bytes, 1 over the 131072-byte EmDash Registry per-file ceiling/,
  );

  const upstreamOver = await validatePluginBundle(new Uint8Array(await readFile(overTarball)));
  assert.equal(upstreamOver.success, false);
  assert.equal(upstreamOver.error.code, "BUNDLE_FILE_SIZE_EXCEEDED");
});

test("aggregate decompressed size (262,144 B) and file-count (20) ceilings remain enforced", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payments-reserve-aggregate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const manifestBuf = makeSyntheticManifest();
  const backendBuf = makeSyntheticBackend(100_000);
  const pluginPath = join(dir, "plugin.mjs");
  await writeFile(pluginPath, backendBuf);

  // Exact aggregate 262,144 B across 4 files (every file <= 122,880 B) passes.
  const remainingForExtras = REGISTRY_MAX_BUNDLE_BYTES - backendBuf.byteLength - manifestBuf.byteLength;
  const extra1Len = 100_000;
  const extra2Len = remainingForExtras - extra1Len;
  assert.ok(extra2Len > 0 && extra2Len <= INTERNAL_PLUGIN_BYTE_TARGET);

  const exactAggregateTar = join(dir, "exact-aggregate.tar.gz");
  await writeFile(
    exactAggregateTar,
    buildSyntheticTarGz([
      { name: "backend.js", content: backendBuf },
      { name: "manifest.json", content: manifestBuf },
      { name: "extra-1.txt", content: Buffer.alloc(extra1Len, 0x78) },
      { name: "extra-2.txt", content: Buffer.alloc(extra2Len, 0x79) },
    ]),
  );
  const exactAggReport = await verifyPackagedRegistryBundle({
    tarballPath: exactAggregateTar,
    builtPluginPath: pluginPath,
    expectedSlug: SYNTHETIC_PLUGIN,
    expectedVersion: SYNTHETIC_RELEASE,
    now: SYNTHETIC_NOW,
  });
  assert.equal(exactAggReport.aggregate.totalDecompressedBytes, REGISTRY_MAX_BUNDLE_BYTES);
  assert.equal(exactAggReport.aggregate.remainingRegistryBundleBytes, 0);

  // 1 byte over aggregate 262,144 B fails even though every file is <= 122,880 B.
  const overAggregateTar = join(dir, "over-aggregate.tar.gz");
  await writeFile(
    overAggregateTar,
    buildSyntheticTarGz([
      { name: "backend.js", content: backendBuf },
      { name: "manifest.json", content: manifestBuf },
      { name: "extra-1.txt", content: Buffer.alloc(extra1Len, 0x78) },
      { name: "extra-2.txt", content: Buffer.alloc(extra2Len + 1, 0x79) },
    ]),
  );
  await assert.rejects(
    verifyPackagedRegistryBundle({
      tarballPath: overAggregateTar,
      builtPluginPath: pluginPath,
      expectedSlug: SYNTHETIC_PLUGIN,
      expectedVersion: SYNTHETIC_RELEASE,
      now: SYNTHETIC_NOW,
    }),
    /262145 decompressed bytes.*262144-byte EmDash Registry aggregate ceiling/,
  );

  // Exact file count (20 files) passes; 21 files fails.
  const smallBackend = makeSyntheticBackend(1_024);
  await writeFile(pluginPath, smallBackend);
  const twentyFiles = [
    { name: "backend.js", content: smallBackend },
    { name: "manifest.json", content: manifestBuf },
    ...Array.from({ length: 18 }, (_, i) => ({
      name: `note-${String(i + 1).padStart(2, "0")}.txt`,
      content: "ok\n",
    })),
  ];
  const exactCountTar = join(dir, "exact-count.tar.gz");
  await writeFile(exactCountTar, buildSyntheticTarGz(twentyFiles));
  const exactCountReport = await verifyPackagedRegistryBundle({
    tarballPath: exactCountTar,
    builtPluginPath: pluginPath,
    expectedSlug: SYNTHETIC_PLUGIN,
    expectedVersion: SYNTHETIC_RELEASE,
    now: SYNTHETIC_NOW,
  });
  assert.equal(exactCountReport.aggregate.fileCount, 20);
  assert.equal(exactCountReport.aggregate.remainingRegistryFileCount, 0);

  const overCountTar = join(dir, "over-count.tar.gz");
  await writeFile(
    overCountTar,
    buildSyntheticTarGz([...twentyFiles, { name: "note-19.txt", content: "extra\n" }]),
  );
  await assert.rejects(
    verifyPackagedRegistryBundle({
      tarballPath: overCountTar,
      builtPluginPath: pluginPath,
      expectedSlug: SYNTHETIC_PLUGIN,
      expectedVersion: SYNTHETIC_RELEASE,
      now: SYNTHETIC_NOW,
    }),
    /21 files, exceeding the 20-file EmDash Registry ceiling/,
  );
});

test("packaged backend.js discrepancy against measured build output fails closed with exact delta and hashes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payments-reserve-discrepancy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const manifestBuf = makeSyntheticManifest();
  const builtBuf = makeSyntheticBackend(113_934, "a");
  const builtPath = join(dir, "plugin.mjs");
  await writeFile(builtPath, builtBuf);

  // 1. Different byte length (+1 byte in packaged backend.js).
  const largerPackaged = makeSyntheticBackend(113_935, "a");
  const sizeDriftTar = join(dir, "size-drift.tar.gz");
  await writeFile(
    sizeDriftTar,
    buildSyntheticTarGz([
      { name: "backend.js", content: largerPackaged },
      { name: "manifest.json", content: manifestBuf },
    ]),
  );
  await assert.rejects(
    verifyPackagedRegistryBundle({
      tarballPath: sizeDriftTar,
      builtPluginPath: builtPath,
      expectedSlug: SYNTHETIC_PLUGIN,
      expectedVersion: SYNTHETIC_RELEASE,
      now: SYNTHETIC_NOW,
    }),
    /Discrepancy between built plugin.*byteDelta=\+1/,
  );

  // 2. Identical byte length, different content (SHA-256 mismatch).
  const mutatedPackaged = makeSyntheticBackend(113_934, "b");
  const hashDriftTar = join(dir, "hash-drift.tar.gz");
  await writeFile(
    hashDriftTar,
    buildSyntheticTarGz([
      { name: "backend.js", content: mutatedPackaged },
      { name: "manifest.json", content: manifestBuf },
    ]),
  );
  await assert.rejects(
    verifyPackagedRegistryBundle({
      tarballPath: hashDriftTar,
      builtPluginPath: builtPath,
      expectedSlug: SYNTHETIC_PLUGIN,
      expectedVersion: SYNTHETIC_RELEASE,
      now: SYNTHETIC_NOW,
    }),
    /Discrepancy between built plugin.*byteDelta=0/,
  );
});

test("reproducible offline packaging check verifies real built dist/sandbox/plugin.mjs against packaged backend.js", async (t) => {
  ensurePluginBuilt();
  const dir = await mkdtemp(join(tmpdir(), "payments-reserve-real-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const built = await readFile(join(repositoryRoot, "dist/sandbox/plugin.mjs"));
  const baselineReportPath = join(dir, "baseline.json");
  await writeFile(
    baselineReportPath,
    JSON.stringify({ bytes: built.byteLength, sha256: sha256Hex(built) }),
    "utf8",
  );
  const githubOutputPath = join(dir, "github-output.txt");

  const logs = [];
  const report = await runReleaseFlowCli(
    [
      "check-bundle-size",
      "--package",
      "--baseline-file",
      baselineReportPath,
      "--github-output",
      githubOutputPath,
    ],
    {
      root: repositoryRoot,
      log: (line) => logs.push(line),
    },
  );

  assert.equal(report.kind, "registry-bundle-budget-report");
  assert.equal(report.artifact, "backend.js");
  assert.equal(report.builtPlugin.path, "dist/sandbox/plugin.mjs");
  assert.equal(report.builtPlugin.bytes, built.byteLength);
  assert.equal(report.packagedBackend.bytes, built.byteLength);
  assert.equal(report.packagedBackend.sha256, sha256Hex(built));
  assert.deepEqual(report.discrepancy, { matches: true, byteDelta: 0, sha256Matches: true });
  assert.equal(report.baselineBytes, built.byteLength);
  assert.equal(report.baselineDeltaBytes, 0);
  assert.equal(report.internalTargetBytes, 122_880);
  assert.equal(report.registryMaxFileBytes, 131_072);
  assert.equal(report.remainingInternalBudgetBytes, 122_880 - built.byteLength);
  assert.equal(report.remainingRegistryFileBytes, 131_072 - built.byteLength);
  assert.ok(report.aggregate.totalDecompressedBytes <= 262_144);
  assert.ok(report.aggregate.fileCount <= 20);
  assert.equal(report.status, "within_internal_target");
  assert.equal(report.exception, null);

  const ghOutputs = await readFile(githubOutputPath, "utf8");
  assert.match(ghOutputs, /^artifact=backend\.js$/m);
  assert.match(ghOutputs, /^internalTargetBytes=122880$/m);
  assert.match(ghOutputs, /^registryMaxFileBytes=131072$/m);
  assert.match(ghOutputs, /^backendMatchesBuild=true$/m);
  assert.match(ghOutputs, /^baselineDeltaBytes=0$/m);

  // Direct API call matches CLI behavior.
  const direct = await verifyPreparedRegistryBundle({
    root: repositoryRoot,
    baselineBytes: built.byteLength,
  });
  assert.equal(direct.packagedBackend.sha256, report.packagedBackend.sha256);
  assert.equal(direct.remainingInternalBudgetBytes, report.remainingInternalBudgetBytes);
  assert.equal(direct.remainingRegistryFileBytes, report.remainingRegistryFileBytes);

  // scripts/build-plugin.mjs CLI reports identical bytes, sha256, and separated margins.
  const buildCliJson = JSON.parse(
    execFileSync(
      process.execPath,
      [
        join(repositoryRoot, "scripts/build-plugin.mjs"),
        "--json",
        "--baseline-bytes",
        String(built.byteLength),
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    ),
  );
  assert.equal(buildCliJson.bytes, report.packagedBackend.bytes);
  assert.equal(buildCliJson.sha256, report.packagedBackend.sha256);
  assert.equal(buildCliJson.remainingInternalBudgetBytes, report.remainingInternalBudgetBytes);
  assert.equal(buildCliJson.remainingRegistryFileBytes, report.remainingRegistryFileBytes);
  assert.equal(buildCliJson.baselineDeltaBytes, 0);
  assert.equal(buildCliJson.status, "within_internal_target");
});
