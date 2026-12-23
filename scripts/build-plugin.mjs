import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 120 KiB. EmDash's Registry refuses `backend.js` at 131,072 bytes, so this
 * leaves 8 KiB of room. `plugin.mjs` is packed as `backend.js` byte for byte.
 */
export const PLUGIN_BYTE_BUDGET = 122_880;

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
  const registryDir = resolve(rootDir, "dist", "registry");
  const sandboxDir = resolve(rootDir, "dist", "sandbox");

  await mkdir(sandboxDir, { recursive: true });
  for (const filename of ["plugin.mjs", "index.mjs", "manifest.json"]) {
    await copyFile(resolve(registryDir, filename), resolve(sandboxDir, filename));
  }

  const size = await checkPluginBytes(resolve(sandboxDir, "plugin.mjs"));
  console.log(`plugin_bytes=${size} budget=${PLUGIN_BYTE_BUDGET} headroom=${PLUGIN_BYTE_BUDGET - size}`);
}
