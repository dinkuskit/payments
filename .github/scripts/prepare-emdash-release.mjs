import { execFileSync } from "node:child_process";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  BASELINE_OPTIONS,
  formatBudgetSummaryLine,
  inspectPluginBytes,
  loadBaselineBytes,
  loadReserveException,
  verifyPackagedRegistryBundle,
} from "../../scripts/registry-bundle-budget.mjs";
import { resolveBundleRelease } from "../../scripts/release-flow.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ...BASELINE_OPTIONS,
    "out-dir": { type: "string", default: ".emdash-release" },
    "github-output": { type: "string" },
    version: { type: "string" },
    slug: { type: "string" },
    name: { type: "string" },
  },
});
if (positionals.length > 1) throw new Error("Expected at most one release selector.");
if (positionals.length) {
  const match = /^(.+)@([^@]+)$/.exec(positionals[0]);
  if (!match) throw new Error(`Invalid release selector "${positionals[0]}". Expected <slug>@<version>.`);
  if ((values.slug !== undefined && values.slug !== match[1]) ||
      (values.version !== undefined && values.version !== match[2])) {
    throw new Error("Release selector conflicts with --slug or --version.");
  }
  values.slug = match[1];
  values.version = match[2];
}

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const githubOutput = values["github-output"] ?? process.env.GITHUB_OUTPUT;
const releaseDir = resolve(rootDir, values["out-dir"]);

const pluginConfig = JSON.parse(await readFile(resolve(rootDir, "emdash-plugin.jsonc"), "utf8"));

const builtPluginPath = resolve(rootDir, "dist/sandbox/plugin.mjs");

const pluginStats = await stat(builtPluginPath).catch(() => null);
if (!pluginStats?.isFile()) {
  throw new Error(
    "Missing dist/sandbox/plugin.mjs. Run `npm run build` before preparing the EmDash Registry release package.",
  );
}

const { plugin: releaseSlug, release: releaseVersion, name, rootPackage } = await resolveBundleRelease(rootDir, values);
const releaseName = values.name?.trim() || name;
const selector = `${releaseSlug}@${releaseVersion}`;

const baselineBytes = await loadBaselineBytes(values);
const exception = await loadReserveException(rootDir);
await inspectPluginBytes(builtPluginPath, {
  measuredPath: "dist/sandbox/plugin.mjs",
  plugin: releaseSlug,
  release: releaseVersion,
  baselineBytes,
  exception,
});

const stagedPluginConfig = {
  ...pluginConfig,
  slug: releaseSlug,
  name: releaseName,
  version: releaseVersion,
};

const stagedPackageJson = {
  name: rootPackage.name,
  version: releaseVersion,
  description: rootPackage.description,
  type: "module",
  engines: rootPackage.engines,
  license: rootPackage.license,
  repository: rootPackage.repository,
};

// The CLI matches the entry by its resolved path when stripping build-only schemas.
const tempDir = await mkdtemp(join(await realpath(tmpdir()), "payments-release-"));
try {
  // The CLI strips MCP declarations from plugin.mjs. Probe the same source
  // and locked dependencies again or the Registry loses its tool manifest.
  await cp(join(rootDir, "src"), join(tempDir, "src"), { recursive: true });
  await symlink(join(rootDir, "node_modules"), join(tempDir, "node_modules"), "dir");

  for (const filename of ["README.md", "LICENSE", "tsconfig.json"]) {
    const sourcePath = resolve(rootDir, filename);
    const stats = await stat(sourcePath).catch(() => null);
    if (stats?.isFile()) {
      await copyFile(sourcePath, join(tempDir, filename));
    }
  }
  for (const directory of ["docs/registry", "assets/registry"]) {
    const sourcePath = resolve(rootDir, directory);
    const stats = await stat(sourcePath).catch(() => null);
    if (stats?.isDirectory()) {
      await cp(sourcePath, join(tempDir, directory), { recursive: true });
    }
  }

  await writeFile(
    join(tempDir, "emdash-plugin.jsonc"),
    `${JSON.stringify(stagedPluginConfig, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(tempDir, "package.json"),
    `${JSON.stringify(stagedPackageJson, null, 2)}\n`,
    "utf8",
  );

  const receiptPath = join(tempDir, "github-output");
  const cliPath = resolve(rootDir, "node_modules/@emdash-cms/plugin-cli/dist/index.mjs");
  execFileSync(
    process.execPath,
    [cliPath, "release", "prepare", selector, "--dir", tempDir, "--out-dir", ".emdash-release"],
    {
      cwd: tempDir,
      env: { ...process.env, GITHUB_OUTPUT: receiptPath },
      stdio: "inherit",
    },
  );

  const receiptLines = (await readFile(receiptPath, "utf8")).trim().split("\n").filter(Boolean);
  const fields = Object.fromEntries(
    receiptLines.map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }),
  );

  const expectedBundle = `.emdash-release/${releaseSlug}-${releaseVersion}.tar.gz`;
  if (
    fields["package-slug"] !== releaseSlug ||
    fields.version !== releaseVersion ||
    fields["publisher-did"] !== pluginConfig.publisher ||
    fields["plugin-directory"] !== "." ||
    fields["bundle-file"] !== expectedBundle
  ) {
    throw new Error("Official release preparation returned unexpected metadata.");
  }

  const stagedBundlePath = join(tempDir, expectedBundle);
  const packagedReport = await verifyPackagedRegistryBundle({
    tarballPath: stagedBundlePath,
    displayTarballPath: expectedBundle,
    builtPluginPath,
    displayBuiltPluginPath: "dist/sandbox/plugin.mjs",
    expectedSlug: releaseSlug,
    expectedVersion: releaseVersion,
    baselineBytes,
    exception,
  });

  await rm(releaseDir, { recursive: true, force: true });
  await mkdir(releaseDir, { recursive: true });

  const bundleFilename = basename(expectedBundle);
  const outputBundlePath = resolve(releaseDir, bundleFilename);
  await copyFile(stagedBundlePath, outputBundlePath);
  await writeFile(
    resolve(releaseDir, "emdash-plugin.jsonc"),
    `${JSON.stringify(stagedPluginConfig, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    resolve(releaseDir, "package.json"),
    `${JSON.stringify(stagedPackageJson, null, 2)}\n`,
    "utf8",
  );

  fields["bundle-file"] = outputBundlePath;
  fields.selector = selector;
  if (Object.values(fields).some((value) => /[\r\n]/.test(String(value)))) {
    throw new Error("Invalid release output metadata.");
  }

  if (githubOutput) {
    await appendFile(
      githubOutput,
      Object.entries(fields)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
      "utf8",
    );
  }

  console.log(
    `Prepared EmDash Registry release bundle at ${outputBundlePath} for ${selector} (${formatBudgetSummaryLine({ ...packagedReport, measuredPath: outputBundlePath })}).`,
  );
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
