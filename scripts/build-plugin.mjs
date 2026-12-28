import { readFile, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_REGISTRY_ARTIFACT,
  EMERGENCY_RESERVE_BYTES,
  INTERNAL_PLUGIN_BYTE_TARGET,
  PLUGIN_BYTE_BUDGET,
  REGISTRY_MAX_BUNDLE_BYTES,
  REGISTRY_MAX_FILE_BYTES,
  REGISTRY_MAX_FILE_COUNT,
  evaluatePluginArtifactBudget,
  formatBudgetSummaryLine,
  loadBaselineBytes,
  loadExceptionFile,
  readPluginArtifact,
} from "./registry-bundle-budget.mjs";

/**
 * 120 KiB internal target. EmDash's Registry allows decompressed files up to
 * 128 KiB (131,072 bytes) and refuses anything larger, so this leaves an 8 KiB
 * emergency reserve. `plugin.mjs` is packed as `backend.js` byte for byte.
 */
export {
  DEFAULT_REGISTRY_ARTIFACT,
  EMERGENCY_RESERVE_BYTES,
  INTERNAL_PLUGIN_BYTE_TARGET,
  PLUGIN_BYTE_BUDGET,
  REGISTRY_MAX_BUNDLE_BYTES,
  REGISTRY_MAX_FILE_BYTES,
  REGISTRY_MAX_FILE_COUNT,
};

export const EXPECTED_SANDBOX_FILES = Object.freeze([
  "index.mjs",
  "index.d.mts",
  "plugin.mjs",
  "plugin.d.mts",
  "manifest.json",
]);

export async function inspectPluginBytes(path, options = {}) {
  const artifactInfo = await readPluginArtifact(path);
  return evaluatePluginArtifactBudget({
    bytes: artifactInfo.bytes,
    sha256: artifactInfo.sha256,
    artifact: options.artifact ?? DEFAULT_REGISTRY_ARTIFACT,
    measuredPath: options.measuredPath ?? path,
    plugin: options.plugin ?? null,
    release: options.release ?? null,
    baselineBytes: options.baselineBytes ?? null,
    exception: options.exception ?? null,
    now: options.now,
  });
}

export async function checkPluginBytes(path, options = {}) {
  const report = await inspectPluginBytes(path, options);
  return report.bytes;
}

function parseArgs(argv) {
  const options = {
    baselineBytes: null,
    baselineFile: null,
    exceptionFile: null,
    now: undefined,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--baseline-bytes") {
      options.baselineBytes = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith("--baseline-bytes=")) {
      options.baselineBytes = arg.slice("--baseline-bytes=".length);
    } else if (arg === "--baseline-file") {
      options.baselineFile = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith("--baseline-file=")) {
      options.baselineFile = arg.slice("--baseline-file=".length);
    } else if (arg === "--exception-file") {
      options.exceptionFile = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith("--exception-file=")) {
      options.exceptionFile = arg.slice("--exception-file=".length);
    } else if (arg === "--now") {
      options.now = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--now=")) {
      options.now = arg.slice("--now=".length);
    } else if (arg === "--json") {
      options.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const distDir = resolve(rootDir, "dist");
  const sandboxDir = resolve(distDir, "sandbox");

  // Clean up any stale legacy outputs outside dist/sandbox from older builds.
  for (const stale of ["registry", "worker.js", "worker.js.map", "README.md"]) {
    await rm(resolve(distDir, stale), { recursive: true, force: true });
  }

  for (const filename of EXPECTED_SANDBOX_FILES) {
    const info = await stat(resolve(sandboxDir, filename));
    if (!info.isFile() || info.size === 0) {
      throw new Error(`Expected non-empty built plugin artifact at dist/sandbox/${filename}`);
    }
  }

  const builtManifest = JSON.parse(await readFile(resolve(sandboxDir, "manifest.json"), "utf8"));
  const baselineBytes = await loadBaselineBytes({
    baselineBytes: args.baselineBytes,
    baselineFile: args.baselineFile,
  });
  const exception = await loadExceptionFile(args.exceptionFile);

  const report = await inspectPluginBytes(resolve(sandboxDir, "plugin.mjs"), {
    measuredPath: "dist/sandbox/plugin.mjs",
    plugin: builtManifest.id,
    release: builtManifest.version,
    baselineBytes,
    exception,
    now: args.now,
  });

  if (args.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(formatBudgetSummaryLine(report));
  }
}
