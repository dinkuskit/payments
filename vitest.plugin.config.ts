import { rmSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlugin } from "@emdash-cms/plugin-cli";
import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

import { stageSandbox } from "./scripts/build-sandbox.mjs";

// The harness rebuilds from source, not dist. Exercise the same staged graph as release prepare.
const sandbox = await mkdtemp(join(await realpath(tmpdir()), "payments-runtime-"));
process.once("exit", () => rmSync(sandbox, { recursive: true, force: true }));
await stageSandbox(import.meta.dirname, sandbox);

const LEDGER_FIXTURE = "tests/fixtures/direct-ledger";

/** The compiled ledger fixture as a string, so the upgrade test can run it on the Payments database. */
const ledgerFixtureCode = {
  name: "ledger-fixture-code",
  resolveId: (id: string) => id === "virtual:ledger-fixture-code" ? `\0${id}` : null,
  async load(id: string) {
    if (id !== "\0virtual:ledger-fixture-code") return null;
    const outDir = await mkdtemp(join(tmpdir(), "ledger-fixture-"));
    try {
      const { files } = await buildPlugin({ dir: LEDGER_FIXTURE, outDir });
      return `export default ${JSON.stringify(await readFile(files.runtime, "utf8"))};`;
    } finally { await rm(outDir, { recursive: true, force: true }); }
  },
};

/** What Astro's build puts behind these names for a store that uses EmDash's own sign-in. */
const astroModules: Record<string, string> = {
  "astro:middleware": "export const defineMiddleware = handler => handler;",
  "virtual:emdash/auth": "export const authenticate = undefined;",
};
const astroBuild = {
  name: "astro-build-modules",
  resolveId: (id: string) => Object.hasOwn(astroModules, id) ? `\0${id}` : null,
  load: (id: string) => id.startsWith("\0") ? astroModules[id.slice(1)] ?? null : null,
};

const project = (name: string, include: string, dir?: string) => ({
  plugins: [astroBuild, ledgerFixtureCode, emdashPluginTest({ dir: dir ?? sandbox })],
  test: { name, include: [include], maxWorkers: 1, minWorkers: 1, testTimeout: 30_000 },
});

export default defineConfig({
  test: {
    projects: [
      project("registry", "tests/registry-runtime.test.ts"),
      project("upgrade", "tests/upgrade-runtime.test.ts"),
      project("direct-stripe", "tests/direct-stripe-runtime.test.ts"),
      project("direct-anet", "tests/direct-anet-runtime.test.ts"),
      project("direct-reconcile", "tests/direct-reconcile-runtime.test.ts"),
      // A test-only plugin that reaches ledger steps no shipped route exposes on its own.
      project("direct-ledger", "tests/direct-ledger-runtime.test.ts", LEDGER_FIXTURE),
    ],
  },
});
