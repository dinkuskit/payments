import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlugin } from "@emdash-cms/plugin-cli";
import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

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

const project = (name: string, include: string, dir?: string) => ({
  plugins: [ledgerFixtureCode, emdashPluginTest({ dir })],
  test: { name, include: [include], maxWorkers: 1, minWorkers: 1, testTimeout: 30_000 },
});

export default defineConfig({
  test: {
    projects: [
      project("registry", "tests/registry-runtime.test.ts"),
      project("upgrade", "tests/upgrade-runtime.test.ts"),
      // No shipped route uses src/direct yet, so a test-only plugin runs it in the sandbox.
      project("direct-ledger", "tests/direct-ledger-runtime.test.ts", LEDGER_FIXTURE),
    ],
  },
});
