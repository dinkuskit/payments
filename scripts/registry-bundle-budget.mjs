import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

/**
 * Internal target for the Payments Registry plugin backend (`dist/sandbox/plugin.mjs`
 * packaged byte-for-byte as `backend.js`): 120 KiB.
 *
 * This deliberately preserves an 8 KiB emergency reserve below the EmDash Registry's
 * 128 KiB (131,072-byte) decompressed per-file ceiling.
 */
export const INTERNAL_PLUGIN_BYTE_TARGET = 122_880;
export const PLUGIN_BYTE_BUDGET = INTERNAL_PLUGIN_BYTE_TARGET;

/**
 * Upstream EmDash Registry decompressed limits (RFC 0001 / @emdash-cms/plugin-cli
 * and @emdash-cms/registry-verification):
 * - per-file decompressed size <= 128 KiB (131,072 bytes)
 * - aggregate decompressed regular-file size <= 256 KiB (262,144 bytes)
 * - regular file count <= 20
 */
export const REGISTRY_MAX_FILE_BYTES = 131_072;
export const EMERGENCY_RESERVE_BYTES = REGISTRY_MAX_FILE_BYTES - INTERNAL_PLUGIN_BYTE_TARGET;
export const REGISTRY_MAX_BUNDLE_BYTES = 262_144;
export const REGISTRY_MAX_FILE_COUNT = 20;

export const DEFAULT_REGISTRY_ARTIFACT = "backend.js";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PLACEHOLDER_VALUES = new Set(["*", "any", "all", "none", "n/a", "na", "tbd", "todo"]);
const FORBIDDEN_EXCEPTION_KEYS = new Set([
  "permanent",
  "bypass",
  "skip",
  "unlimited",
  "blanket",
  "allowAny",
  "maxBytes",
  "budgetOverride",
  "newTargetBytes",
  "ignoreBudget",
]);

const TAR_BLOCK_BYTES = 512;

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readPluginArtifact(filePath) {
  const buffer = await readFile(filePath);
  return {
    path: filePath,
    bytes: buffer.byteLength,
    sha256: sha256Hex(buffer),
    buffer,
  };
}

export function parseIsoDate(value, fieldName = "date") {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${fieldName}: expected YYYY-MM-DD string.`);
  }
  const trimmed = value.trim();
  const match = ISO_DATE_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid ${fieldName} "${value}": expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar ${fieldName} "${value}".`);
  }
  return trimmed;
}

export function resolveEvaluationDate(now = new Date()) {
  if (typeof now === "string") {
    return parseIsoDate(now, "evaluation date");
  }
  if (now instanceof Date) {
    if (Number.isNaN(now.getTime())) {
      throw new Error("Invalid evaluation Date.");
    }
    return now.toISOString().slice(0, 10);
  }
  if (typeof now === "number" && Number.isFinite(now)) {
    return new Date(now).toISOString().slice(0, 10);
  }
  throw new Error("Invalid evaluation date input.");
}

function assertMeaningfulString(value, fieldName) {
  if (typeof value !== "string") {
    throw new Error(`Reserve exception field "${fieldName}" must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || PLACEHOLDER_VALUES.has(trimmed.toLowerCase())) {
    throw new Error(`Reserve exception field "${fieldName}" must be a concrete non-empty value.`);
  }
  return trimmed;
}

function assertSafeNonNegativeInt(value, fieldName) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${fieldName}: expected a non-negative integer.`);
  }
  return value;
}

export function validateReserveException(exception, context) {
  if (!exception || typeof exception !== "object" || Array.isArray(exception)) {
    throw new Error("Reserve exception must be a JSON object.");
  }

  for (const key of Object.keys(exception)) {
    if (FORBIDDEN_EXCEPTION_KEYS.has(key)) {
      throw new Error(
        `Reserve exception contains forbidden blanket/permanent override field "${key}".`,
      );
    }
  }

  const expectedPlugin = assertMeaningfulString(context?.plugin, "context.plugin");
  const expectedRelease = assertMeaningfulString(context?.release, "context.release");
  if (!SEMVER_PATTERN.test(expectedRelease)) {
    throw new Error(`Invalid context.release "${expectedRelease}": expected semver.`);
  }
  const expectedArtifact = assertMeaningfulString(
    context?.artifact ?? DEFAULT_REGISTRY_ARTIFACT,
    "context.artifact",
  );
  const expectedSha256 =
    typeof context?.sha256 === "string" && SHA256_HEX_PATTERN.test(context.sha256)
      ? context.sha256
      : null;
  if (!expectedSha256) {
    throw new Error("Evaluating a reserve exception requires the measured artifact sha256.");
  }
  const measuredBytes = assertSafeNonNegativeInt(context?.bytes, "context.bytes");
  const evaluationDate = resolveEvaluationDate(context?.now);

  const plugin = assertMeaningfulString(exception.plugin, "plugin");
  if (plugin !== expectedPlugin) {
    throw new Error(
      `Reserve exception plugin mismatch: approved for "${plugin}", measured "${expectedPlugin}".`,
    );
  }

  const release = assertMeaningfulString(exception.release, "release");
  if (!SEMVER_PATTERN.test(release)) {
    throw new Error(`Reserve exception release "${release}" is not valid semver.`);
  }
  if (release !== expectedRelease) {
    throw new Error(
      `Reserve exception release mismatch: approved for "${release}", measured "${expectedRelease}".`,
    );
  }

  const artifact = assertMeaningfulString(exception.artifact, "artifact");
  if (artifact !== expectedArtifact) {
    throw new Error(
      `Reserve exception artifact mismatch: approved for "${artifact}", measured "${expectedArtifact}".`,
    );
  }

  const artifactSha256 = assertMeaningfulString(exception.artifactSha256, "artifactSha256");
  if (!SHA256_HEX_PATTERN.test(artifactSha256)) {
    throw new Error(
      `Reserve exception field "artifactSha256" must be a 64-character lowercase hex SHA-256 digest.`,
    );
  }
  if (artifactSha256 !== expectedSha256) {
    throw new Error(
      `Reserve exception artifact sha256 mismatch: approved for ${artifactSha256}, measured ${expectedSha256} (artifact changed; fresh maintainer review required).`,
    );
  }

  const actualExtraBytes = measuredBytes - INTERNAL_PLUGIN_BYTE_TARGET;
  const actualEmergencyLeft = REGISTRY_MAX_FILE_BYTES - measuredBytes;

  if (
    typeof exception.extraBytes !== "number" ||
    !Number.isSafeInteger(exception.extraBytes) ||
    exception.extraBytes <= 0 ||
    exception.extraBytes > EMERGENCY_RESERVE_BYTES
  ) {
    throw new Error(
      `Reserve exception field "extraBytes" must be an integer between 1 and ${EMERGENCY_RESERVE_BYTES}.`,
    );
  }
  if (exception.extraBytes !== actualExtraBytes) {
    throw new Error(
      `Reserve exception extraBytes mismatch: approved for ${exception.extraBytes} B, measured ${actualExtraBytes} B over the ${INTERNAL_PLUGIN_BYTE_TARGET}-byte internal target (fresh review required).`,
    );
  }

  if (
    typeof exception.emergencyCapacityLeftBytes !== "number" ||
    !Number.isSafeInteger(exception.emergencyCapacityLeftBytes) ||
    exception.emergencyCapacityLeftBytes < 0 ||
    exception.emergencyCapacityLeftBytes > EMERGENCY_RESERVE_BYTES
  ) {
    throw new Error(
      `Reserve exception field "emergencyCapacityLeftBytes" must be an integer between 0 and ${EMERGENCY_RESERVE_BYTES}.`,
    );
  }
  if (exception.emergencyCapacityLeftBytes !== actualEmergencyLeft) {
    throw new Error(
      `Reserve exception emergencyCapacityLeftBytes mismatch: approved for ${exception.emergencyCapacityLeftBytes} B, measured ${actualEmergencyLeft} B remaining below the ${REGISTRY_MAX_FILE_BYTES}-byte Registry per-file ceiling.`,
    );
  }

  const merchantBenefit = assertMeaningfulString(exception.merchantBenefit, "merchantBenefit");

  if (!Array.isArray(exception.alternativesTried) || exception.alternativesTried.length === 0) {
    throw new Error(
      `Reserve exception field "alternativesTried" must be a non-empty array of tried alternatives.`,
    );
  }
  const alternativesTried = exception.alternativesTried.map((entry, index) =>
    assertMeaningfulString(entry, `alternativesTried[${index}]`),
  );

  const approvedBy = assertMeaningfulString(exception.approvedBy, "approvedBy");
  const approvedAt = parseIsoDate(exception.approvedAt, "approvedAt");
  const recoveryOwner = assertMeaningfulString(exception.recoveryOwner, "recoveryOwner");
  const recoveryBy = parseIsoDate(exception.recoveryBy, "recoveryBy");

  if (recoveryBy < approvedAt) {
    throw new Error(
      `Reserve exception recoveryBy (${recoveryBy}) cannot precede approvedAt (${approvedAt}).`,
    );
  }
  if (evaluationDate > recoveryBy) {
    throw new Error(
      `Reserve exception expired on ${recoveryBy} (evaluated on ${evaluationDate}); recover reserve space or obtain fresh maintainer approval.`,
    );
  }

  return {
    plugin,
    release,
    artifact,
    artifactSha256,
    extraBytes: exception.extraBytes,
    emergencyCapacityLeftBytes: exception.emergencyCapacityLeftBytes,
    merchantBenefit,
    alternativesTried,
    approvedBy,
    approvedAt,
    recoveryOwner,
    recoveryBy,
    evaluatedOn: evaluationDate,
  };
}

export function evaluatePluginArtifactBudget({
  bytes,
  sha256 = null,
  artifact = DEFAULT_REGISTRY_ARTIFACT,
  measuredPath = artifact,
  plugin = null,
  release = null,
  baselineBytes = null,
  exception = null,
  now = new Date(),
}) {
  const measuredBytes = assertSafeNonNegativeInt(bytes, "bytes");
  const resolvedBaseline =
    baselineBytes === null || baselineBytes === undefined
      ? null
      : assertSafeNonNegativeInt(baselineBytes, "baselineBytes");
  const baselineDeltaBytes = resolvedBaseline === null ? null : measuredBytes - resolvedBaseline;
  const remainingInternalBudgetBytes = INTERNAL_PLUGIN_BYTE_TARGET - measuredBytes;
  const remainingRegistryFileBytes = REGISTRY_MAX_FILE_BYTES - measuredBytes;

  if (measuredBytes > REGISTRY_MAX_FILE_BYTES) {
    const overCeiling = measuredBytes - REGISTRY_MAX_FILE_BYTES;
    throw new Error(
      `${measuredPath} is ${measuredBytes} bytes, ${overCeiling} over the ${REGISTRY_MAX_FILE_BYTES}-byte EmDash Registry per-file ceiling (internal target: ${INTERNAL_PLUGIN_BYTE_TARGET} bytes; reserve exceptions cannot exceed the upstream Registry ceiling)`,
    );
  }

  if (measuredBytes <= INTERNAL_PLUGIN_BYTE_TARGET) {
    if (exception !== null && exception !== undefined) {
      throw new Error(
        `Remove the reserve exception for ${measuredPath}: ${measuredBytes} bytes is already within the ${INTERNAL_PLUGIN_BYTE_TARGET}-byte internal target (${remainingInternalBudgetBytes} bytes remaining).`,
      );
    }
    return {
      artifact,
      measuredPath,
      plugin,
      release,
      bytes: measuredBytes,
      sha256,
      baselineBytes: resolvedBaseline,
      baselineDeltaBytes,
      internalTargetBytes: INTERNAL_PLUGIN_BYTE_TARGET,
      emergencyReserveBytes: EMERGENCY_RESERVE_BYTES,
      registryMaxFileBytes: REGISTRY_MAX_FILE_BYTES,
      remainingInternalBudgetBytes,
      remainingRegistryFileBytes,
      status: "within_internal_target",
      exception: null,
    };
  }

  const overInternal = measuredBytes - INTERNAL_PLUGIN_BYTE_TARGET;
  if (exception === null || exception === undefined) {
    throw new Error(
      `${measuredPath} is ${measuredBytes} bytes, ${overInternal} over the ${INTERNAL_PLUGIN_BYTE_TARGET}-byte plugin budget (${remainingRegistryFileBytes} bytes remaining to the ${REGISTRY_MAX_FILE_BYTES}-byte EmDash Registry per-file ceiling; a scoped maintainer-approved reserve exception is required)`,
    );
  }

  const validatedException = validateReserveException(exception, {
    plugin,
    release,
    artifact,
    sha256,
    bytes: measuredBytes,
    now,
  });

  return {
    artifact,
    measuredPath,
    plugin: validatedException.plugin,
    release: validatedException.release,
    bytes: measuredBytes,
    sha256,
    baselineBytes: resolvedBaseline,
    baselineDeltaBytes,
    internalTargetBytes: INTERNAL_PLUGIN_BYTE_TARGET,
    emergencyReserveBytes: EMERGENCY_RESERVE_BYTES,
    registryMaxFileBytes: REGISTRY_MAX_FILE_BYTES,
    remainingInternalBudgetBytes,
    remainingRegistryFileBytes,
    status: "approved_reserve_exception",
    exception: validatedException,
  };
}

export async function loadExceptionFile(exceptionPath) {
  if (!exceptionPath) return null;
  const raw = await readFile(exceptionPath, "utf8");
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Failed to parse reserve exception JSON at ${exceptionPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function loadBaselineBytes({ baselineBytes = null, baselineFile = null } = {}) {
  if (
    baselineBytes !== null &&
    baselineBytes !== undefined &&
    baselineBytes !== "" &&
    baselineFile
  ) {
    throw new Error("Specify either --baseline-bytes or --baseline-file, not both.");
  }

  if (baselineBytes !== null && baselineBytes !== undefined && baselineBytes !== "") {
    const parsed = Number(baselineBytes);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`Invalid --baseline-bytes "${baselineBytes}": expected a non-negative integer.`);
    }
    return parsed;
  }

  if (baselineFile) {
    if (String(baselineFile).endsWith(".json")) {
      const parsed = JSON.parse(await readFile(baselineFile, "utf8"));
      const candidate =
        parsed?.packagedBackend?.bytes ??
        parsed?.files?.["plugin.mjs"]?.bytes ??
        parsed?.bytes;
      if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 0) {
        throw new Error(
          `Baseline JSON file ${baselineFile} does not contain a valid non-negative integer byte count.`,
        );
      }
      return candidate;
    }
    const info = await stat(baselineFile);
    if (!info.isFile()) {
      throw new Error(`Baseline path ${baselineFile} is not a regular file.`);
    }
    return info.size;
  }

  return null;
}

function readTarString(slice) {
  const zero = slice.indexOf(0);
  const end = zero === -1 ? slice.length : zero;
  return new TextDecoder("utf-8", { fatal: true }).decode(slice.subarray(0, end));
}

function normalizeTarEntryName(rawName, isDirectory) {
  const stripped = rawName.replace(/^\.\/+/, "");
  const cleaned = isDirectory ? stripped.replace(/\/+$/, "") : stripped;
  return cleaned;
}

export function inspectTarGzEntries(compressedBytes) {
  const tarBytes = gunzipSync(compressedBytes);
  const entries = [];
  let offset = 0;

  while (offset + TAR_BLOCK_BYTES <= tarBytes.byteLength) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    let allZero = true;
    for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const namePart = readTarString(header.subarray(0, 100));
    const prefixPart = readTarString(header.subarray(345, 500));
    const fullName = prefixPart ? `${prefixPart}/${namePart}` : namePart;

    const sizeOctal = readTarString(header.subarray(124, 136)).trim();
    const size = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid tar entry size for "${fullName}".`);
    }

    const typeFlag = header[156];
    const type = typeFlag === 0 ? "0" : String.fromCharCode(typeFlag);
    const bodyStart = offset + TAR_BLOCK_BYTES;
    const bodyEnd = bodyStart + size;
    const nextOffset = bodyStart + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    if (nextOffset > tarBytes.byteLength) {
      throw new Error(`Truncated tar entry "${fullName}".`);
    }

    if (type === "0") {
      const normalized = normalizeTarEntryName(fullName, false);
      const data = tarBytes.subarray(bodyStart, bodyEnd);
      entries.push({
        name: normalized,
        bytes: data.byteLength,
        sha256: sha256Hex(data),
        data,
      });
    }

    offset = nextOffset;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  const totalDecompressedBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    entries,
    fileCount: entries.length,
    totalDecompressedBytes,
  };
}

export async function verifyPackagedRegistryBundle({
  tarballPath,
  displayTarballPath = tarballPath,
  builtPluginPath = null,
  displayBuiltPluginPath = builtPluginPath,
  expectedSlug,
  expectedVersion,
  baselineBytes = null,
  exception = null,
  now = new Date(),
}) {
  const compressedBuffer = await readFile(tarballPath);
  const tarballSha256 = sha256Hex(compressedBuffer);
  const inspected = inspectTarGzEntries(compressedBuffer);

  if (inspected.fileCount > REGISTRY_MAX_FILE_COUNT) {
    throw new Error(
      `Packaged Registry bundle ${displayTarballPath} contains ${inspected.fileCount} files, exceeding the ${REGISTRY_MAX_FILE_COUNT}-file EmDash Registry ceiling.`,
    );
  }

  for (const entry of inspected.entries) {
    if (entry.bytes > REGISTRY_MAX_FILE_BYTES) {
      const overCeiling = entry.bytes - REGISTRY_MAX_FILE_BYTES;
      throw new Error(
        `Packaged Registry bundle file ${entry.name} in ${displayTarballPath} is ${entry.bytes} bytes, ${overCeiling} over the ${REGISTRY_MAX_FILE_BYTES}-byte EmDash Registry per-file ceiling (reserve exceptions cannot exceed the upstream Registry ceiling).`,
      );
    }
  }

  if (inspected.totalDecompressedBytes > REGISTRY_MAX_BUNDLE_BYTES) {
    const overTotal = inspected.totalDecompressedBytes - REGISTRY_MAX_BUNDLE_BYTES;
    throw new Error(
      `Packaged Registry bundle ${displayTarballPath} totals ${inspected.totalDecompressedBytes} decompressed bytes across ${inspected.fileCount} files, ${overTotal} over the ${REGISTRY_MAX_BUNDLE_BYTES}-byte EmDash Registry aggregate ceiling.`,
    );
  }

  const { validatePluginBundle } = await import("@emdash-cms/registry-verification/bundle");
  const upstreamResult = await validatePluginBundle(new Uint8Array(compressedBuffer), {
    ...(expectedSlug !== undefined ? { expectedSlug } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  });
  if (!upstreamResult.success) {
    throw new Error(
      `Upstream EmDash Registry bundle validation failed for ${displayTarballPath}: ${upstreamResult.error.code} (${upstreamResult.error.message})`,
    );
  }

  const packagedBackendEntry = inspected.entries.find(
    (entry) => entry.name === DEFAULT_REGISTRY_ARTIFACT,
  );
  if (!packagedBackendEntry) {
    throw new Error(
      `Packaged Registry bundle ${displayTarballPath} is missing ${DEFAULT_REGISTRY_ARTIFACT}.`,
    );
  }

  let builtPlugin = null;
  let discrepancy = null;
  if (builtPluginPath) {
    const built = await readPluginArtifact(builtPluginPath);
    builtPlugin = {
      path: displayBuiltPluginPath,
      bytes: built.bytes,
      sha256: built.sha256,
    };
    const byteDelta = packagedBackendEntry.bytes - built.bytes;
    const sha256Matches = packagedBackendEntry.sha256 === built.sha256;
    const matches = byteDelta === 0 && sha256Matches;
    discrepancy = {
      matches,
      byteDelta,
      sha256Matches,
    };
    if (!matches) {
      throw new Error(
        `Discrepancy between built plugin (${displayBuiltPluginPath}: ${built.bytes} bytes, sha256=${built.sha256}) and packaged ${DEFAULT_REGISTRY_ARTIFACT} (${displayTarballPath}: ${packagedBackendEntry.bytes} bytes, sha256=${packagedBackendEntry.sha256}, byteDelta=${byteDelta > 0 ? `+${byteDelta}` : byteDelta}).`,
      );
    }
  }

  const manifest = upstreamResult.value.manifest;
  const budget = evaluatePluginArtifactBudget({
    bytes: packagedBackendEntry.bytes,
    sha256: packagedBackendEntry.sha256,
    artifact: DEFAULT_REGISTRY_ARTIFACT,
    measuredPath: `${displayTarballPath}:${DEFAULT_REGISTRY_ARTIFACT}`,
    plugin: manifest.id,
    release: manifest.version,
    baselineBytes,
    exception,
    now,
  });

  return {
    kind: "registry-bundle-budget-report",
    plugin: manifest.id,
    release: manifest.version,
    artifact: DEFAULT_REGISTRY_ARTIFACT,
    measuredPath: displayTarballPath,
    tarball: {
      path: displayTarballPath,
      compressedBytes: compressedBuffer.byteLength,
      sha256: tarballSha256,
    },
    builtPlugin,
    packagedBackend: {
      artifact: DEFAULT_REGISTRY_ARTIFACT,
      bytes: packagedBackendEntry.bytes,
      sha256: packagedBackendEntry.sha256,
    },
    discrepancy,
    bytes: budget.bytes,
    sha256: budget.sha256,
    baselineBytes: budget.baselineBytes,
    baselineDeltaBytes: budget.baselineDeltaBytes,
    internalTargetBytes: budget.internalTargetBytes,
    emergencyReserveBytes: budget.emergencyReserveBytes,
    registryMaxFileBytes: budget.registryMaxFileBytes,
    remainingInternalBudgetBytes: budget.remainingInternalBudgetBytes,
    remainingRegistryFileBytes: budget.remainingRegistryFileBytes,
    aggregate: {
      totalDecompressedBytes: inspected.totalDecompressedBytes,
      registryMaxBundleBytes: REGISTRY_MAX_BUNDLE_BYTES,
      remainingRegistryBundleBytes: REGISTRY_MAX_BUNDLE_BYTES - inspected.totalDecompressedBytes,
      fileCount: inspected.fileCount,
      registryMaxFileCount: REGISTRY_MAX_FILE_COUNT,
      remainingRegistryFileCount: REGISTRY_MAX_FILE_COUNT - inspected.fileCount,
    },
    files: inspected.entries.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
    status: budget.status,
    exception: budget.exception,
  };
}

export function formatBudgetSummaryLine(report) {
  const parts = [
    `artifact=${report.measuredPath}`,
    `registry_artifact=${report.artifact}`,
    `bytes=${report.bytes}`,
  ];
  if (report.sha256) parts.push(`sha256=${report.sha256}`);
  if (report.baselineBytes !== null && report.baselineBytes !== undefined) {
    const sign = report.baselineDeltaBytes > 0 ? "+" : "";
    parts.push(`baseline_bytes=${report.baselineBytes}`);
    parts.push(`baseline_delta=${sign}${report.baselineDeltaBytes}`);
  }
  parts.push(`internal_target=${report.internalTargetBytes}`);
  parts.push(`remaining_internal_budget=${report.remainingInternalBudgetBytes}`);
  parts.push(`registry_max_file=${report.registryMaxFileBytes}`);
  parts.push(`remaining_registry_file=${report.remainingRegistryFileBytes}`);
  parts.push(`emergency_reserve=${report.emergencyReserveBytes}`);
  if (report.aggregate) {
    parts.push(`total_decompressed_bytes=${report.aggregate.totalDecompressedBytes}`);
    parts.push(`remaining_registry_bundle=${report.aggregate.remainingRegistryBundleBytes}`);
    parts.push(`file_count=${report.aggregate.fileCount}/${report.aggregate.registryMaxFileCount}`);
  }
  if (report.discrepancy) {
    parts.push(`backend_matches_build=${report.discrepancy.matches}`);
  }
  parts.push(`status=${report.status}`);
  return parts.join(" ");
}
