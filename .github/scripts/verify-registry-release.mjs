import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const DEFAULT_REGISTRY_URL = "https://emdash-registry.pages.dev";
const RELEASE_COLLECTION = "com.emdashcms.experimental.package.release";
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const MAX_COMPRESSED_BUNDLE_BYTES = 5 * 1024 * 1024;
const MAX_UNCOMPRESSED_BUNDLE_BYTES = 10 * 1024 * 1024;
const ARCHIVE_BYTE_DRIFT_REASONS = new Set(["package checksum differs", "package blob size differs"]);

export function computePackageChecksum(bytes) {
  const digest = createHash("sha256").update(bytes).digest();
  const multihash = Buffer.concat([Buffer.from([0x12, 0x20]), digest]);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of multihash) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return `b${out}`;
}

export function parseSelector(selector) {
  const at = selector?.lastIndexOf("@") ?? -1;
  if (at <= 0 || at === selector.length - 1) return null;
  return { slug: selector.slice(0, at), version: selector.slice(at + 1) };
}

export function recordMatches(value, expected) {
  const reasons = [];
  if (!value || typeof value !== "object") return { ok: false, reasons: ["record is not an object"] };
  if (value.package !== expected.slug) reasons.push(`package is ${JSON.stringify(value.package)}`);
  if (value.version !== expected.version) reasons.push(`version is ${JSON.stringify(value.version)}`);
  const artifact = value.artifacts?.package;
  if (!artifact || typeof artifact !== "object") {
    reasons.push("artifacts.package is missing");
  } else {
    if (artifact.checksum !== expected.checksum) reasons.push("package checksum differs");
    if (artifact.blob?.size !== expected.size) reasons.push("package blob size differs");
    if (artifact.blob?.mimeType !== "application/gzip") reasons.push("package blob is not gzip");
  }
  if (expected.media) {
    for (const [slot, images] of Object.entries(expected.media)) {
      const published = slot === "screenshots" ? value.artifacts?.screenshots ?? [] : value.artifacts?.[slot] ? [value.artifacts[slot]] : [];
      if (published.length !== images.length) reasons.push(`${slot} count differs`);
      for (let index = 0; index < images.length; index += 1) {
        const actual = published[index];
        const image = images[index];
        if (!actual || actual.checksum !== image.checksum || actual.blob?.size !== image.size || actual.blob?.mimeType !== image.contentType) {
          reasons.push(`${slot}[${index}] media differs`);
        }
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export async function expectedListingMedia(manifestPath) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const media = {};
  for (const slot of ["icon", "banner", "screenshots"]) {
    const entries = slot === "screenshots" ? manifest.release?.artifacts?.screenshots ?? [] : manifest.release?.artifacts?.[slot] ? [manifest.release.artifacts[slot]] : [];
    media[slot] = await Promise.all(entries.map(async ({ file }) => {
      const bytes = await readFile(file);
      const contentType = /\.webp$/i.test(file) ? "image/webp" : /\.png$/i.test(file) ? "image/png" : "image/jpeg";
      return { checksum: computePackageChecksum(bytes), size: bytes.length, contentType };
    }));
  }
  return media;
}

export async function resolvePdsEndpoint(publisherDid, fetchImpl = fetch) {
  const url = publisherDid.startsWith("did:plc:")
    ? `https://plc.directory/${publisherDid}`
    : publisherDid.startsWith("did:web:")
      ? `https://${publisherDid.slice("did:web:".length).split(":").join("/")}/.well-known/did.json`
      : null;
  if (!url) throw new Error(`unsupported publisher DID method: ${publisherDid}`);
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`DID resolution failed with HTTP ${response.status}`);
  const document = await response.json();
  const service = document?.service?.find(
    (entry) => entry?.id === "#atproto_pds" || entry?.id === `${publisherDid}#atproto_pds`,
  );
  if (!service?.serviceEndpoint) throw new Error("publisher DID has no #atproto_pds service");
  return service.serviceEndpoint;
}

export async function fetchReleaseRecord(pds, publisherDid, slug, version, fetchImpl = fetch) {
  const url = new URL(`${pds.replace(/\/$/, "")}/xrpc/com.atproto.repo.getRecord`);
  url.searchParams.set("repo", publisherDid);
  url.searchParams.set("collection", RELEASE_COLLECTION);
  url.searchParams.set("rkey", `${slug}:${version}`);
  const response = await fetchImpl(url);
  if (response.status === 400) {
    const body = await response.json().catch(() => null);
    if (body?.error === "RecordNotFound") return null;
  }
  if (!response.ok) throw new Error(`getRecord failed with HTTP ${response.status}`);
  const record = await response.json();
  const expectedUri = `at://${publisherDid}/${RELEASE_COLLECTION}/${slug}:${version}`;
  if (record?.uri !== expectedUri) throw new Error("getRecord returned an unexpected record URI");
  return record;
}

export async function fetchReleaseBlob(pds, publisherDid, cid, fetchImpl = fetch) {
  const url = new URL(`${pds.replace(/\/$/, "")}/xrpc/com.atproto.sync.getBlob`);
  url.searchParams.set("did", publisherDid);
  url.searchParams.set("cid", cid);
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`getBlob failed with HTTP ${response.status}`);

  const contentLengthHeader = response.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_COMPRESSED_BUNDLE_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`getBlob response exceeds ${MAX_COMPRESSED_BUNDLE_BYTES} bytes`);
    }
  }

  let bytes;
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_COMPRESSED_BUNDLE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error(`getBlob response exceeds ${MAX_COMPRESSED_BUNDLE_BYTES} bytes`);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = Buffer.concat(chunks, totalBytes);
  } else {
    bytes = Buffer.from(await response.arrayBuffer());
  }

  if (bytes.byteLength === 0 || bytes.byteLength > MAX_COMPRESSED_BUNDLE_BYTES) {
    throw new Error(`getBlob returned invalid bundle size: ${bytes.byteLength}`);
  }
  return bytes;
}

function readTarString(block, start, length) {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? length : nul).toString("utf8");
}

function readTarOctal(block, start, length) {
  const raw = readTarString(block, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal field: ${JSON.stringify(raw)}`);
  }
  return Number.parseInt(raw, 8);
}

function parsePaxHeaders(payload) {
  const headers = {};
  let offset = 0;
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    if (space === -1) throw new Error("Malformed PAX extended header");
    const recordLength = Number.parseInt(payload.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isInteger(recordLength) || recordLength <= 0 || offset + recordLength > payload.length) {
      throw new Error("Invalid PAX extended header length");
    }
    const line = payload.subarray(space + 1, offset + recordLength).toString("utf8").replace(/\n$/, "");
    const eq = line.indexOf("=");
    if (eq !== -1) {
      headers[line.slice(0, eq)] = line.slice(eq + 1);
    }
    offset += recordLength;
  }
  return headers;
}

export function extractTarManifest(gzipBytes) {
  const tar = gunzipSync(gzipBytes, { maxOutputLength: MAX_UNCOMPRESSED_BUNDLE_BYTES });
  const entries = [];
  const seenNames = new Set();
  let pendingPax = null;
  let offset = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }

    const expectedChecksum = readTarOctal(header, 148, 8);
    let actualChecksum = 0;
    for (let i = 0; i < 512; i += 1) {
      actualChecksum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (actualChecksum !== expectedChecksum) {
      throw new Error(`Invalid tar header checksum at offset ${offset}`);
    }

    const rawType = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const headerSize = readTarOctal(header, 124, 12);
    const entrySize = pendingPax?.size !== undefined ? Number.parseInt(pendingPax.size, 10) : headerSize;
    if (!Number.isInteger(entrySize) || entrySize < 0) {
      throw new Error(`Invalid tar entry size at offset ${offset}`);
    }
    const dataStart = offset + 512;
    const dataEnd = dataStart + entrySize;
    if (dataEnd > tar.length) {
      throw new Error(`Truncated tar entry at offset ${offset}`);
    }

    const payload = tar.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(entrySize / 512) * 512;
    offset = dataStart + paddedSize;

    if (rawType === "x") {
      pendingPax = parsePaxHeaders(payload);
      continue;
    }
    if (rawType === "g") {
      continue;
    }

    const namePart = readTarString(header, 0, 100);
    const prefixPart = readTarString(header, 345, 155);
    const name = pendingPax?.path ?? (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    pendingPax = null;

    if (!name) {
      throw new Error("Tar archive contains an unnamed entry");
    }
    if (seenNames.has(name)) {
      throw new Error(`Tar archive contains duplicate entry "${name}"`);
    }
    seenNames.add(name);

    const type = rawType === "0" ? "file" : rawType === "5" ? "directory" : rawType;
    const sha256 = createHash("sha256").update(payload).digest("hex");
    entries.push({ name, type, size: entrySize, sha256 });
  }

  if (entries.length === 0) {
    throw new Error("Tar archive contains no entries");
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return entries;
}

export function archivesHaveIdenticalContents(publishedGzipBytes, expectedGzipBytes) {
  let publishedEntries;
  let expectedEntries;
  try {
    publishedEntries = extractTarManifest(publishedGzipBytes);
    expectedEntries = extractTarManifest(expectedGzipBytes);
  } catch (error) {
    return {
      ok: false,
      reasons: [`failed to compare archive contents: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  const reasons = [];
  const publishedByName = new Map(publishedEntries.map((entry) => [entry.name, entry]));
  const expectedByName = new Map(expectedEntries.map((entry) => [entry.name, entry]));

  for (const [name, expectedEntry] of expectedByName) {
    const actualEntry = publishedByName.get(name);
    if (!actualEntry) {
      reasons.push(`published archive is missing ${name}`);
      continue;
    }
    if (actualEntry.type !== expectedEntry.type) {
      reasons.push(`published archive entry ${name} type differs (${actualEntry.type} vs ${expectedEntry.type})`);
    }
    if (actualEntry.size !== expectedEntry.size) {
      reasons.push(`published archive entry ${name} size differs (${actualEntry.size} vs ${expectedEntry.size})`);
    }
    if (actualEntry.sha256 !== expectedEntry.sha256) {
      reasons.push(`published archive entry ${name} content differs`);
    }
  }
  for (const name of publishedByName.keys()) {
    if (!expectedByName.has(name)) {
      reasons.push(`published archive has unexpected entry ${name}`);
    }
  }

  return { ok: reasons.length === 0, entryCount: expectedEntries.length, reasons };
}

export async function verifyPublishedRecordAgainstBundle({
  pds,
  publisherDid,
  record,
  expected,
  bundleBytes,
  alreadyPublished = false,
  fetchImpl = fetch,
}) {
  const strictResult = recordMatches(record.value, expected);
  if (strictResult.ok) {
    return { ok: true, mode: "exact", checksum: expected.checksum, reasons: [] };
  }
  if (!alreadyPublished) {
    return { ok: false, mode: "exact", reasons: strictResult.reasons };
  }

  const nonDriftReasons = strictResult.reasons.filter((reason) => !ARCHIVE_BYTE_DRIFT_REASONS.has(reason));
  if (nonDriftReasons.length > 0) {
    return { ok: false, mode: "already_published", reasons: strictResult.reasons };
  }

  const artifact = record.value.artifacts?.package;
  const cid = artifact?.blob?.ref?.$link;
  if (typeof cid !== "string" || !cid) {
    return { ok: false, mode: "already_published", reasons: ["published package blob CID is missing"] };
  }

  let publishedBytes;
  try {
    publishedBytes = await fetchReleaseBlob(pds, publisherDid, cid, fetchImpl);
  } catch (error) {
    return {
      ok: false,
      mode: "already_published",
      reasons: [`failed to fetch published package blob: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (computePackageChecksum(publishedBytes) !== artifact.checksum) {
    return { ok: false, mode: "already_published", reasons: ["fetched published blob checksum does not match PDS record"] };
  }
  if (publishedBytes.byteLength !== artifact.blob.size) {
    return { ok: false, mode: "already_published", reasons: ["fetched published blob size does not match PDS record"] };
  }

  const contentCheck = archivesHaveIdenticalContents(publishedBytes, bundleBytes);
  if (!contentCheck.ok) {
    return { ok: false, mode: "already_published", reasons: contentCheck.reasons };
  }

  return {
    ok: true,
    mode: "already_published_content_verified",
    checksum: artifact.checksum,
    entryCount: contentCheck.entryCount,
    reasons: [],
  };
}

export function parseArgs(argv, env = process.env) {
  const options = {
    registryUrl: env.EMDASH_REGISTRY_URL || DEFAULT_REGISTRY_URL,
    slug: env.EMDASH_PLUGIN_SLUG || undefined,
    version: env.RELEASE_VERSION || undefined,
    publisherDid: env.PUBLISHER_DID || undefined,
    selector: env.EMDASH_RELEASE_SELECTOR || undefined,
    bundleFile: env.BUNDLE_FILE || undefined,
    mediaManifest: undefined,
    alreadyPublished: env.EMDASH_ALREADY_PUBLISHED === "true",
    attempts: Number.parseInt(env.VERIFY_ATTEMPTS || "20", 10),
    delayMs: Number.parseInt(env.VERIFY_DELAY_MS || "15000", 10),
  };

  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--registry-url") {
      options.registryUrl = argv[index + 1] ?? options.registryUrl;
      index += 1;
    } else if (arg.startsWith("--registry-url=")) {
      options.registryUrl = arg.slice("--registry-url=".length);
    } else if (arg === "--slug") {
      options.slug = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--slug=")) {
      options.slug = arg.slice("--slug=".length);
    } else if (arg === "--version") {
      options.version = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--version=")) {
      options.version = arg.slice("--version=".length);
    } else if (arg === "--publisher-did") {
      options.publisherDid = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--publisher-did=")) {
      options.publisherDid = arg.slice("--publisher-did=".length);
    } else if (arg === "--selector") {
      options.selector = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--selector=")) {
      options.selector = arg.slice("--selector=".length);
    } else if (arg === "--bundle-file") {
      options.bundleFile = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--bundle-file=")) {
      options.bundleFile = arg.slice("--bundle-file=".length);
    } else if (arg === "--attempts") {
      options.attempts = Number.parseInt(argv[index + 1] ?? "20", 10);
      index += 1;
    } else if (arg === "--media-manifest") {
      options.mediaManifest = argv[++index];
    } else if (arg === "--already-published") {
      options.alreadyPublished = true;
    } else if (arg.startsWith("--already-published=")) {
      const flagValue = arg.slice("--already-published=".length);
      if (flagValue !== "true" && flagValue !== "false") {
        throw new Error(`Invalid --already-published value "${flagValue}". Expected "true" or "false".`);
      }
      options.alreadyPublished = flagValue === "true";
    } else if (arg.startsWith("--attempts=")) {
      options.attempts = Number.parseInt(arg.slice("--attempts=".length), 10);
    } else if (arg === "--delay-ms") {
      options.delayMs = Number.parseInt(argv[index + 1] ?? "15000", 10);
      index += 1;
    } else if (arg.startsWith("--delay-ms=")) {
      options.delayMs = Number.parseInt(arg.slice("--delay-ms=".length), 10);
    } else if (!arg.startsWith("-")) {
      positionals.push(arg);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (positionals.length === 3) {
    [options.publisherDid, options.selector, options.bundleFile] = positionals;
  } else if (positionals.length > 0) {
    throw new Error(
      "Usage: verify-registry-release.mjs <publisher-did> <slug@version> <bundle-file> (or --slug <slug> --version <version>)",
    );
  }

  if (options.selector) {
    const parsed = parseSelector(options.selector);
    if (!parsed) {
      throw new Error(`Invalid release selector "${options.selector}". Expected <slug>@<version>.`);
    }
    options.slug = options.slug ?? parsed.slug;
    options.version = options.version ?? parsed.version;
  }

  return options;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasPublishedVersion(payload, version) {
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const root = payload.plugin && typeof payload.plugin === "object" ? payload.plugin : payload;
  if (root.version === version || root.latestVersion === version || root.latest_version === version) {
    return true;
  }

  const candidates = [root.versions, root.releases, payload.versions, payload.releases];
  for (const list of candidates) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const entry of list) {
      if (typeof entry === "string" && entry === version) {
        return true;
      }
      if (entry && typeof entry === "object" && entry.version === version) {
        return true;
      }
    }
  }

  return false;
}

async function verifyPdsRelease({
  publisherDid,
  slug,
  version,
  bundleFile,
  mediaManifest,
  alreadyPublished = false,
  attempts,
  delayMs,
  fetchImpl = fetch,
}) {
  const bytes = await readFile(bundleFile);
  const expected = {
    slug,
    version,
    checksum: computePackageChecksum(bytes),
    size: bytes.byteLength,
    ...(mediaManifest ? { media: await expectedListingMedia(mediaManifest) } : {}),
  };
  const pds = await resolvePdsEndpoint(publisherDid, fetchImpl);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const record = await fetchReleaseRecord(pds, publisherDid, slug, version, fetchImpl);
    if (record) {
      const result = await verifyPublishedRecordAgainstBundle({
        pds,
        publisherDid,
        record,
        expected,
        bundleBytes: bytes,
        alreadyPublished,
        fetchImpl,
      });
      if (result.ok) {
        const suffix =
          result.mode === "exact"
            ? ""
            : ` mode=${result.mode} verified_entries=${result.entryCount}`;
        console.log(
          `registry_release_verified=${slug}@${version} uri=${record.uri} cid=${record.cid} checksum=${result.checksum}${suffix}`,
        );
        return;
      }
      console.error(
        `::error::Registry record for ${slug}@${version} does not match the prepared bundle: ${result.reasons.join("; ")}`,
      );
      process.exit(1);
    }
    if (attempt < attempts) {
      await sleep(delayMs);
    }
  }

  console.error(
    `::error::Registry record for ${slug}@${version} did not appear within ${attempts} attempts.`,
  );
  process.exit(1);
}

async function verifyRegistryHttp({ registryUrl, slug, version, attempts, delayMs, fetchImpl = fetch }) {
  const normalizedBaseUrl = registryUrl.replace(/\/+$/, "");
  const pluginUrl = `${normalizedBaseUrl}/api/v1/plugins/${encodeURIComponent(slug)}`;

  let lastStatus = "no-response";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(pluginUrl, {
        headers: { accept: "application/json" },
      });
      lastStatus = `HTTP ${response.status}`;

      if (response.ok) {
        const payload = await response.json();
        if (hasPublishedVersion(payload, version)) {
          console.log(`Verified ${slug}@${version} in EmDash Registry (${pluginUrl}) on attempt ${attempt}.`);
          return;
        }
        lastStatus = `HTTP 200 (version ${version} not yet listed)`;
      }
    } catch (error) {
      lastStatus = error instanceof Error ? error.message : String(error);
    }

    if (attempt < attempts) {
      console.log(
        `Attempt ${attempt}/${attempts}: ${slug}@${version} not yet indexed (${lastStatus}); retrying in ${delayMs}ms...`,
      );
      await sleep(delayMs);
    }
  }

  throw new Error(
    `Timed out waiting for ${slug}@${version} to appear at ${pluginUrl} after ${attempts} attempts (last status: ${lastStatus}).`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { registryUrl, slug, version, publisherDid, bundleFile, mediaManifest, alreadyPublished, attempts, delayMs } =
    parseArgs(process.argv.slice(2));

  if (!slug || !version) {
    throw new Error("Both --slug and --version (or <publisher-did> <slug@version> <bundle-file>) are required.");
  }

  if (publisherDid && bundleFile) {
    await verifyPdsRelease({
      publisherDid,
      slug,
      version,
      bundleFile,
      mediaManifest,
      alreadyPublished,
      attempts,
      delayMs,
    });
  } else {
    await verifyRegistryHttp({ registryUrl, slug, version, attempts, delayMs });
  }
}
