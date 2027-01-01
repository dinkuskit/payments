import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { extractTarManifest } from "../.github/scripts/verify-registry-release.mjs";

// The internal target applies to backend.js. Registry limits apply to all decompressed files.
export const INTERNAL_PLUGIN_BYTE_TARGET = 122_880;
export const PLUGIN_BYTE_BUDGET = INTERNAL_PLUGIN_BYTE_TARGET;
export const REGISTRY_MAX_FILE_BYTES = 131_072;
export const EMERGENCY_RESERVE_BYTES = REGISTRY_MAX_FILE_BYTES - INTERNAL_PLUGIN_BYTE_TARGET;
export const REGISTRY_MAX_BUNDLE_BYTES = 262_144;
export const REGISTRY_MAX_FILE_COUNT = 20;
export const DEFAULT_REGISTRY_ARTIFACT = "backend.js";

// Fixed measurement of the Payments backend, not a rolling comparison to main.
export const FIRST_PILOT_BASELINE = Object.freeze({
  commit: "6c61906ba7be4de841cd3b6062e3e8c3360dba67",
  bytes: 113_934,
});
export const BASELINE_OPTIONS = {
  "baseline-bytes": { type: "string" },
  "baseline-file": { type: "string" },
};

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Sandboxed Registry plugins are Block Kit JSON only. React and Kumo belong to trusted native admin entries.
const FORBIDDEN_PACKAGE = String.raw`(?:react|react-dom|@cloudflare\/kumo)(?:\/[^"'\`]*)?`;
const FORBIDDEN_SPECIFIER = new RegExp(`^${FORBIDDEN_PACKAGE}$`);
const FORBIDDEN_REGISTRY_CODE = [
  // import/export from, side-effect import, import() and require(), minified or not.
  new RegExp(String.raw`(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'\`])${FORBIDDEN_PACKAGE}\1`, "g"),
  // A copy of React or Kumo inlined into the bundle.
  /(["'`])react\.(?:transitional\.)?element\1/g,
  /__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED|__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE/g,
  /node_modules\/(?:react|react-dom|@cloudflare\/kumo)\//g,
];

/** Returns each React or Kumo reference found in Registry backend code. */
export function findForbiddenRegistryCode(code) {
  return [...new Set(FORBIDDEN_REGISTRY_CODE.flatMap((pattern) => [...code.matchAll(pattern)].map(([match]) => match)))];
}

function assertBlockKitOnly(bytes, measuredPath) {
  const found = findForbiddenRegistryCode(bytes.toString("utf8"));
  if (found.length) throw new Error(`${measuredPath} must not contain React or Kumo (Block Kit only): ${found.join(", ")}`);
}

/** Walks the sandbox entry's local source graph; packages stay external, so each bare import is checked by name. */
export async function findForbiddenSandboxImports(entry, root = process.cwd()) {
  // Lazy: changeset parsing imports this module before npm ci.
  const { build } = await import("esbuild");
  const { metafile } = await build({
    entryPoints: [entry], absWorkingDir: root, bundle: true, write: false, metafile: true,
    packages: "external", format: "esm", platform: "neutral", logLevel: "silent",
  });
  return Object.entries(metafile.inputs).flatMap(([file, { imports }]) => [
    ...(/\.[jt]sx$/.test(file) ? [`${file} is JSX in the sandbox source graph`] : []),
    ...imports.filter(({ path, external }) => external && FORBIDDEN_SPECIFIER.test(path)).map(({ path }) => `${file} imports ${path}`),
  ]);
}

function byteCount(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${field}: expected a non-negative integer.`);
  }
  return value;
}

export async function loadBaselineBytes(flags) {
  const bytes = flags["baseline-bytes"];
  const file = flags["baseline-file"];
  if (bytes !== undefined && file !== undefined) {
    throw new Error("Specify either --baseline-bytes or --baseline-file, not both.");
  }
  if (bytes !== undefined) {
    if (!/^\d+$/.test(bytes)) throw new Error("Invalid --baseline-bytes: expected a byte count.");
    return byteCount(Number(bytes), "--baseline-bytes");
  }
  if (file === undefined) return null;
  if (file.endsWith(".json")) {
    const report = JSON.parse(await readFile(file, "utf8"));
    return byteCount(
      report?.packagedBackend?.bytes ?? report?.files?.["plugin.mjs"]?.bytes ?? report?.bytes,
      `baseline byte count in ${file}`,
    );
  }
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`Baseline path ${file} is not a regular file.`);
  return info.size;
}

// One optional, source-reviewed record for the build, offline check and release preparation.
export async function loadReserveException(root) {
  const path = join(root, "registry-reserve-exception.json");
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const record = JSON.parse(raw);
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("registry-reserve-exception.json must contain a single approval object.");
  }
  return record;
}

const PLACEHOLDERS = new Set(["*", "any", "all", "none", "n/a", "na", "tbd", "todo"]);
const EXACT_RELEASE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const APPROVAL_FIELDS = new Set([
  "plugin", "release", "scopes", "artifact", "artifactSha256", "extraBytes", "emergencyCapacityLeftBytes",
  "merchantBenefit", "alternativesTried", "approvedBy", "approvedAt", "recoveryOwner", "recoveryBy",
]);

function requireText(value, field) {
  if (typeof value !== "string" || !value.trim() || PLACEHOLDERS.has(value.trim().toLowerCase())) {
    throw new Error(`Reserve exception field "${field}" must be a concrete non-empty value.`);
  }
}

function validateScopeEntry(entry, field) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`Reserve exception ${field} must be a { plugin, release } object.`);
  }
  for (const key of Object.keys(entry)) {
    if (key !== "plugin" && key !== "release") {
      throw new Error(`Unknown reserve exception ${field} field "${key}".`);
    }
  }
  requireText(entry.plugin, `${field}.plugin`);
  if (/[\s*?]/.test(entry.plugin)) {
    throw new Error(`Reserve exception field "${field}.plugin" must be an exact plugin slug without wildcards.`);
  }
  if (typeof entry.release !== "string" || !EXACT_RELEASE.test(entry.release)) {
    throw new Error(`Reserve exception field "${field}.release" must be an exact release version without wildcards.`);
  }
  return entry;
}

function calendarDate(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid calendar ${field}: expected YYYY-MM-DD.`);
  }
  return value;
}

function validateReserveException(record, report, now) {
  for (const key of Object.keys(record)) {
    if (!APPROVAL_FIELDS.has(key)) throw new Error(`Unknown reserve exception field "${key}".`);
  }
  const { plugin, release, artifact, sha256 } = report;
  requireText(plugin, "measured plugin");
  requireText(release, "measured release");
  if (!EXACT_RELEASE.test(release) || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("A reserve exception requires the exact release and measured SHA-256.");
  }
  const hasScopes = Object.hasOwn(record, "scopes");
  const hasSingle = Object.hasOwn(record, "plugin") || Object.hasOwn(record, "release");
  if (hasScopes && hasSingle) {
    throw new Error("Reserve exception must specify either top-level plugin/release or scopes, not both.");
  }
  if (hasScopes) {
    if (!Array.isArray(record.scopes) || !record.scopes.length) {
      throw new Error("Reserve exception scopes must be a non-empty array of exact { plugin, release } entries.");
    }
    const seen = new Set();
    let matched = false;
    for (const [index, entry] of record.scopes.entries()) {
      const valid = validateScopeEntry(entry, `scopes[${index}]`);
      const key = `${valid.plugin}@${valid.release}`;
      if (seen.has(key)) {
        throw new Error(`Duplicate reserve exception scope "${key}".`);
      }
      seen.add(key);
      if (valid.plugin === plugin && valid.release === release) matched = true;
    }
    if (!matched) {
      throw new Error(`Reserve exception scope mismatch: ${plugin}@${release} is not approved; fresh maintainer review required.`);
    }
  } else {
    if (record.plugin !== plugin) {
      throw new Error(`Reserve exception plugin mismatch: expected ${plugin}; fresh review required.`);
    }
    if (record.release !== release) {
      throw new Error(`Reserve exception release mismatch: expected ${release}; fresh review required.`);
    }
  }
  const expected = {
    artifact,
    extraBytes: -report.remainingInternalBudgetBytes,
    emergencyCapacityLeftBytes: report.remainingRegistryFileBytes,
  };
  for (const [field, measured] of Object.entries(expected)) {
    if (record[field] !== measured) {
      throw new Error(`Reserve exception ${field} mismatch: expected ${measured}; fresh review required.`);
    }
  }
  if (record.artifactSha256 !== sha256) {
    throw new Error(`Reserve exception artifact sha256 mismatch: measured ${sha256}; fresh maintainer review required.`);
  }
  for (const field of ["merchantBenefit", "approvedBy", "recoveryOwner"]) requireText(record[field], field);
  if (!Array.isArray(record.alternativesTried) || !record.alternativesTried.length) {
    throw new Error("Reserve exception alternativesTried must list the alternatives tried.");
  }
  for (const alternative of record.alternativesTried) requireText(alternative, "alternativesTried");

  const approvedAt = calendarDate(record.approvedAt, "approvedAt");
  const recoveryBy = calendarDate(record.recoveryBy, "recoveryBy");
  const evaluatedOn = calendarDate(now instanceof Date ? now.toISOString().slice(0, 10) : now, "evaluation date");
  if (recoveryBy < approvedAt) throw new Error("Reserve exception recoveryBy cannot precede approvedAt.");
  if (evaluatedOn < approvedAt) throw new Error(`Reserve exception not approved until ${approvedAt}.`);
  if (evaluatedOn > recoveryBy) throw new Error(`Reserve exception expired on ${recoveryBy}.`);
  return { ...record, evaluatedOn };
}

export function evaluatePluginArtifactBudget({
  bytes, sha256, measuredPath = DEFAULT_REGISTRY_ARTIFACT, plugin, release,
  baselineBytes = null, exception = null, now = new Date(),
}) {
  byteCount(bytes, "bytes");
  const baseline = baselineBytes === null ? FIRST_PILOT_BASELINE.bytes : byteCount(baselineBytes, "baselineBytes");
  const report = {
    artifact: DEFAULT_REGISTRY_ARTIFACT,
    measuredPath, plugin, release, bytes, sha256,
    baselineSource: baselineBytes === null ? `first-pilot@${FIRST_PILOT_BASELINE.commit}` : "provided",
    baselineBytes: baseline,
    baselineDeltaBytes: bytes - baseline,
    internalTargetBytes: INTERNAL_PLUGIN_BYTE_TARGET,
    emergencyReserveBytes: EMERGENCY_RESERVE_BYTES,
    registryMaxFileBytes: REGISTRY_MAX_FILE_BYTES,
    remainingInternalBudgetBytes: INTERNAL_PLUGIN_BYTE_TARGET - bytes,
    remainingRegistryFileBytes: REGISTRY_MAX_FILE_BYTES - bytes,
  };
  if (report.remainingRegistryFileBytes < 0) {
    throw new Error(
      `${measuredPath} is ${bytes} bytes, ${-report.remainingRegistryFileBytes} over the ${REGISTRY_MAX_FILE_BYTES}-byte EmDash Registry per-file ceiling (no exceptions).`,
    );
  }
  if (report.remainingInternalBudgetBytes >= 0) {
    if (exception !== null) throw new Error(`Remove the reserve exception for ${measuredPath}: already within target.`);
    return { ...report, status: "within_internal_target", exception: null };
  }
  if (exception === null) {
    throw new Error(
      `${measuredPath} is ${bytes} bytes, ${-report.remainingInternalBudgetBytes} over the ${INTERNAL_PLUGIN_BYTE_TARGET}-byte plugin budget (${report.remainingRegistryFileBytes} bytes remaining to the ${REGISTRY_MAX_FILE_BYTES}-byte EmDash Registry per-file ceiling; a scoped maintainer-approved reserve exception is required)`,
    );
  }
  return {
    ...report,
    status: "approved_reserve_exception",
    exception: validateReserveException(exception, report, now),
  };
}

export async function inspectPluginBytes(path, options = {}) {
  const built = await readFile(path);
  assertBlockKitOnly(built, options.measuredPath ?? path);
  return evaluatePluginArtifactBudget({
    ...options,
    measuredPath: options.measuredPath ?? path,
    bytes: built.byteLength,
    sha256: sha256Hex(built),
  });
}

export async function verifyPackagedRegistryBundle({
  tarballPath, displayTarballPath = tarballPath,
  builtPluginPath, displayBuiltPluginPath = builtPluginPath,
  expectedSlug, expectedVersion, baselineBytes, exception, now,
}) {
  const compressed = await readFile(tarballPath);
  const files = extractTarManifest(compressed)
    .filter(({ type }) => type === "file")
    .map(({ name, size, sha256 }) => ({ name: name.replace(/^\.\//, ""), bytes: size, sha256 }));
  const totalDecompressedBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (files.length > REGISTRY_MAX_FILE_COUNT) {
    throw new Error(`${displayTarballPath} contains ${files.length} files, exceeding the ${REGISTRY_MAX_FILE_COUNT}-file EmDash Registry ceiling.`);
  }
  for (const { name, bytes } of files) {
    if (bytes > REGISTRY_MAX_FILE_BYTES) {
      throw new Error(`${name} is ${bytes} bytes, ${bytes - REGISTRY_MAX_FILE_BYTES} over the ${REGISTRY_MAX_FILE_BYTES}-byte EmDash Registry per-file ceiling.`);
    }
  }
  if (totalDecompressedBytes > REGISTRY_MAX_BUNDLE_BYTES) {
    throw new Error(`${displayTarballPath} totals ${totalDecompressedBytes} decompressed bytes, exceeding the ${REGISTRY_MAX_BUNDLE_BYTES}-byte EmDash Registry aggregate ceiling.`);
  }

  // Only packaging needs installed dependencies; changeset parsing runs before npm ci.
  const { validatePluginBundle } = await import("@emdash-cms/registry-verification/bundle");
  const result = await validatePluginBundle(new Uint8Array(compressed), { expectedSlug, expectedVersion });
  if (!result.success) {
    throw new Error(`Upstream EmDash Registry bundle validation failed for ${displayTarballPath}: ${result.error.code} (${result.error.message})`);
  }
  const { backend, manifest } = result.value;
  assertBlockKitOnly(Buffer.from(backend), `${displayTarballPath} ${DEFAULT_REGISTRY_ARTIFACT}`);
  const built = await readFile(builtPluginPath);
  const builtPlugin = { path: displayBuiltPluginPath, bytes: built.byteLength, sha256: sha256Hex(built) };
  const packagedBackend = { artifact: DEFAULT_REGISTRY_ARTIFACT, bytes: backend.byteLength, sha256: sha256Hex(backend) };
  const byteDelta = backend.byteLength - built.byteLength;
  if (!built.equals(backend)) {
    throw new Error(
      `Discrepancy between built plugin (${displayBuiltPluginPath}: ${built.byteLength} bytes, sha256=${builtPlugin.sha256}) and packaged ${DEFAULT_REGISTRY_ARTIFACT} (${displayTarballPath}: ${backend.byteLength} bytes, sha256=${packagedBackend.sha256}, byteDelta=${byteDelta > 0 ? "+" : ""}${byteDelta}).`,
    );
  }
  const budget = evaluatePluginArtifactBudget({
    ...packagedBackend,
    measuredPath: displayTarballPath,
    plugin: manifest.id,
    release: manifest.version,
    baselineBytes, exception, now,
  });
  return {
    ...budget,
    kind: "registry-bundle-budget-report",
    tarball: { path: displayTarballPath, compressedBytes: compressed.byteLength, sha256: sha256Hex(compressed) },
    builtPlugin,
    packagedBackend,
    discrepancy: { matches: true, byteDelta, sha256Matches: builtPlugin.sha256 === packagedBackend.sha256 },
    aggregate: {
      totalDecompressedBytes,
      registryMaxBundleBytes: REGISTRY_MAX_BUNDLE_BYTES,
      remainingRegistryBundleBytes: REGISTRY_MAX_BUNDLE_BYTES - totalDecompressedBytes,
      fileCount: files.length,
      registryMaxFileCount: REGISTRY_MAX_FILE_COUNT,
      remainingRegistryFileCount: REGISTRY_MAX_FILE_COUNT - files.length,
    },
    files,
  };
}

export function formatBudgetSummaryLine(report) {
  const parts = [
    `artifact=${report.measuredPath}`,
    `registry_artifact=${report.artifact}`,
    `bytes=${report.bytes}`,
    `sha256=${report.sha256}`,
    `baseline_source=${report.baselineSource}`,
    `baseline_bytes=${report.baselineBytes}`,
    `baseline_delta=${report.baselineDeltaBytes >= 0 ? "+" : ""}${report.baselineDeltaBytes}`,
    `internal_target=${report.internalTargetBytes}`,
    `remaining_internal_budget=${report.remainingInternalBudgetBytes}`,
    `registry_max_file=${report.registryMaxFileBytes}`,
    `remaining_registry_file=${report.remainingRegistryFileBytes}`,
    `emergency_reserve=${report.emergencyReserveBytes}`,
  ];
  if (report.aggregate) {
    parts.push(`total_decompressed_bytes=${report.aggregate.totalDecompressedBytes}`);
    parts.push(`remaining_registry_bundle=${report.aggregate.remainingRegistryBundleBytes}`);
    parts.push(`file_count=${report.aggregate.fileCount}/${report.aggregate.registryMaxFileCount}`);
    parts.push(`backend_matches_build=${report.discrepancy.matches}`);
  }
  parts.push(`status=${report.status}`);
  return parts.join(" ");
}
