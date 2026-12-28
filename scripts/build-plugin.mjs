import { readFile, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  BASELINE_OPTIONS,
  formatBudgetSummaryLine,
  inspectPluginBytes,
  loadBaselineBytes,
  loadReserveException,
} from "./registry-bundle-budget.mjs";

export {
  DEFAULT_REGISTRY_ARTIFACT,
  EMERGENCY_RESERVE_BYTES,
  FIRST_PILOT_BASELINE,
  INTERNAL_PLUGIN_BYTE_TARGET,
  PLUGIN_BYTE_BUDGET,
  REGISTRY_MAX_BUNDLE_BYTES,
  REGISTRY_MAX_FILE_BYTES,
  REGISTRY_MAX_FILE_COUNT,
  inspectPluginBytes,
} from "./registry-bundle-budget.mjs";

export const EXPECTED_SANDBOX_FILES = Object.freeze([
  "index.mjs",
  "index.d.mts",
  "plugin.mjs",
  "plugin.d.mts",
  "manifest.json",
]);

export async function checkPluginBytes(path, options = {}) {
  const report = await inspectPluginBytes(path, options);
  return report.bytes;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { ...BASELINE_OPTIONS, json: { type: "boolean" } } });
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
  const report = await inspectPluginBytes(resolve(sandboxDir, "plugin.mjs"), {
    measuredPath: "dist/sandbox/plugin.mjs",
    plugin: builtManifest.id,
    release: builtManifest.version,
    baselineBytes: await loadBaselineBytes(values),
    exception: await loadReserveException(rootDir),
  });
  console.log(values.json ? JSON.stringify(report) : formatBudgetSummaryLine(report));
}
