import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = join(here, "..");

export const WORKFLOW_SHA_PIN_PATTERN = /^[^\s@#]+\/[^\s@#]+@[0-9a-f]{40}$/;

const requiredFiles = [
  ".changeset/README.md",
  ".changeset/config.json",
  ".gitattributes",
  ".github/scripts/check-changeset.mjs",
  ".github/scripts/emdash-dispatch-gate.mjs",
  ".github/scripts/ensure-emdash-workflow-connection.mjs",
  ".github/scripts/prepare-emdash-release.mjs",
  ".github/scripts/publish-pkg-pr-new.mjs",
  ".github/scripts/verify-registry-release.mjs",
  ".github/workflows/changeset-check.yml",
  ".github/workflows/clawsweeper-dispatch.yml",
  ".github/workflows/emdash-release.yml",
  ".github/workflows/preview.yml",
  ".github/workflows/release.yml",
  ".github/workflows/repo-contract.yml",
  ".gitignore",
  ".grilltrack/.gitignore",
  ".grilltrack/events.jsonl",
  ".grilltrack/ledger.json",
  ".nvmrc",
  "AGENTS.md",
  "CLAUDE.md",
  "FEATURE_MAP.md",
  "LICENSE",
  "README.md",
  "bin/verify-payments",
  "docs/CHARTER.md",
  "docs/DEPLOY.md",
  "docs/README.md",
  "docs/RELEASING.md",
  "package-lock.json",
  "package.json",
  "scripts/release-authority-proof.mjs",
  "scripts/release-flow.mjs",
];

const forbiddenSegments = new Set([
  ".env",
  ".npmrc",
  ".pi",
  "data",
  "node_modules",
  "plans",
  "runs",
]);

const forbiddenExtensions = new Set([
  ".db",
  ".key",
  ".p12",
  ".pem",
  ".pfx",
  ".sql",
  ".sqlite",
]);

async function walk(root, directory = root) {
  const paths = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await walk(root, absolute)));
    else paths.push(relative(root, absolute));
  }
  return paths;
}

export function auditWorkflowActionPins(workflowContent, relPath = ".github/workflows/unknown.yml") {
  const findings = [];
  const lines = String(workflowContent).replace(/\r\n/g, "\n").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const match = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/.exec(line);
    if (!match) continue;
    const usesTarget = match[1].trim().replace(/^["']|["']$/g, "");
    if (usesTarget.startsWith("./")) {
      continue;
    }
    if (!WORKFLOW_SHA_PIN_PATTERN.test(usesTarget)) {
      findings.push(
        `workflow action not pinned to 40-char commit SHA in ${relPath}:${idx + 1} (${usesTarget})`,
      );
    }
  }
  return findings;
}

export async function auditRepository(root = repositoryRoot) {
  const findings = [];
  const files = await walk(root);

  for (const required of requiredFiles) {
    if (!files.includes(required)) findings.push(`missing required file: ${required}`);
  }

  for (const path of files) {
    const segments = path.split("/");
    if (segments.some((segment) => forbiddenSegments.has(segment))) {
      findings.push(`forbidden public path: ${path}`);
    }
    if (segments.some((segment) => segment.startsWith(".env."))) {
      findings.push(`forbidden environment path: ${path}`);
    }
    const extension = path.includes(".") ? `.${path.split(".").at(-1)}` : "";
    if (forbiddenExtensions.has(extension)) {
      findings.push(`forbidden sensitive-data path: ${path}`);
    }
    if (
      path.startsWith(".github/workflows/") &&
      (path.endsWith(".yml") || path.endsWith(".yaml"))
    ) {
      const workflowContent = await readFile(join(root, path), "utf8");
      findings.push(...auditWorkflowActionPins(workflowContent, path));
    }
  }

  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (manifest.name !== "@dinkuskit/payments") {
    findings.push("package name must be @dinkuskit/payments");
  }
  if (
    !/^(?:0\.(?:2\.(?:[89]|[1-9]\d+)|[3-9]\.\d+|[1-9]\d*\.\d+)|[1-9]\d*\.\d+\.\d+)$/.test(
      String(manifest.version ?? ""),
    )
  ) {
    findings.push("package version must be a valid semver >= 0.2.8");
  }
  if (manifest.private === true) findings.push("package must be public for the approved release");
  if (manifest.license !== "MIT") findings.push("package license must be MIT");
  if (manifest.repository?.url !== "git+https://github.com/dinkuskit/payments.git") {
    findings.push("package repository must be dinkuskit/payments");
  }
  const expectedFiles = ["dist/sandbox", "emdash-plugin.jsonc", "README.md", "LICENSE"];
  if (JSON.stringify(manifest.files) !== JSON.stringify(expectedFiles)) {
    findings.push(`package files must be ${JSON.stringify(expectedFiles)}`);
  }
  if (manifest.main !== "./dist/sandbox/index.mjs") {
    findings.push("package main must be ./dist/sandbox/index.mjs");
  }
  if (manifest.types !== "./dist/sandbox/index.d.mts") {
    findings.push("package types must be ./dist/sandbox/index.d.mts");
  }
  const expectedExports = {
    ".": {
      types: "./dist/sandbox/index.d.mts",
      default: "./dist/sandbox/index.mjs",
    },
    "./sandbox": {
      types: "./dist/sandbox/plugin.d.mts",
      default: "./dist/sandbox/plugin.mjs",
    },
    "./package.json": "./package.json",
  };
  if (JSON.stringify(manifest.exports) !== JSON.stringify(expectedExports)) {
    findings.push("package exports must expose '.', './sandbox' (with types and default), and './package.json'");
  }
  if (manifest.engines?.node !== ">=24.15.0 <25") {
    findings.push("package engines.node must be >=24.15.0 <25");
  }
  if (!manifest.peerDependencies?.emdash || manifest.peerDependencies.emdash !== manifest.devDependencies?.emdash) {
    findings.push("package peerDependencies.emdash must match devDependencies.emdash");
  }
  if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) {
    findings.push("package must not declare unused runtime dependencies for the prebundled sandbox plugin");
  }
  if (manifest.homepage !== "https://github.com/dinkuskit/payments#readme") {
    findings.push("package homepage must point to https://github.com/dinkuskit/payments#readme");
  }
  if (manifest.bugs?.url !== "https://github.com/dinkuskit/payments/issues") {
    findings.push("package bugs.url must point to https://github.com/dinkuskit/payments/issues");
  }
  if (!Array.isArray(manifest.keywords) || manifest.keywords.length === 0) {
    findings.push("package keywords must be a non-empty array");
  }

  const expectedDinkusKit = {
    pluginId: "dinkus-payments",
    providerSelection: "one-active-per-store",
    demoProviders: ["stripe", "authorize_net"],
    demoCurrencies: ["USD"],
    providerFallback: false,
    currencyConversion: false,
  };
  if (JSON.stringify(manifest.dinkuskit) !== JSON.stringify(expectedDinkusKit)) {
    findings.push("manifest must retain the confirmed provider and currency scaffold contract");
  }

  return findings;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const findings = await auditRepository();
  if (findings.length) {
    for (const finding of findings) console.error(finding);
    process.exitCode = 1;
  } else {
    console.log("public_repository_contract=clean");
  }
}
