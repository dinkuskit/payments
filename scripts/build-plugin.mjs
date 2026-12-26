import { rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 120 KiB. EmDash's Registry refuses `backend.js` at 131,072 bytes, so this
 * leaves 8 KiB of room. `plugin.mjs` is packed as `backend.js` byte for byte.
 */
export const PLUGIN_BYTE_BUDGET = 122_880;

export const EXPECTED_SANDBOX_FILES = Object.freeze([
  "index.mjs",
  "index.d.mts",
  "plugin.mjs",
  "plugin.d.mts",
  "manifest.json",
]);

export async function checkPluginBytes(path) {
  const { size } = await stat(path);
  if (size > PLUGIN_BYTE_BUDGET) {
    throw new Error(
      `${path} is ${size} bytes, ${size - PLUGIN_BYTE_BUDGET} over the ${PLUGIN_BYTE_BUDGET}-byte plugin budget`,
    );
  }
  return size;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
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

  const size = await checkPluginBytes(resolve(sandboxDir, "plugin.mjs"));
  console.log(`plugin_bytes=${size} budget=${PLUGIN_BYTE_BUDGET} headroom=${PLUGIN_BYTE_BUDGET - size}`);
}
