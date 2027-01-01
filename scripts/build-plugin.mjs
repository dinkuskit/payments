import { rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BASELINE_OPTIONS, findForbiddenSandboxImports, formatBudgetSummaryLine, inspectPluginBytes, loadBaselineBytes } from "./registry-bundle-budget.mjs";
import { verifyBuiltPluginBundleSize } from "./release-flow.mjs";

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

  const forbidden = await findForbiddenSandboxImports(resolve(rootDir, "src/plugin.ts"), rootDir);
  if (forbidden.length) {
    throw new Error(`The sandboxed Registry plugin is Block Kit only; React and Kumo belong to native admin entries:\n${forbidden.join("\n")}`);
  }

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

  const report = await verifyBuiltPluginBundleSize(rootDir, "dist/sandbox/plugin.mjs", {
    baselineBytes: await loadBaselineBytes(values),
  });
  console.log(values.json ? JSON.stringify(report) : formatBudgetSummaryLine(report));
}
