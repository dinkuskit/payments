import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

const project = (name: string, include: string, dir?: string) => ({
  plugins: [emdashPluginTest({ dir })],
  test: { name, include: [include], maxWorkers: 1, minWorkers: 1, testTimeout: 30_000 },
});

export default defineConfig({
  test: {
    projects: [
      project("registry", "tests/registry-runtime.test.ts"),
      // No shipped route uses src/direct yet, so a test-only plugin runs it in the sandbox.
      project("direct-ledger", "tests/direct-ledger-runtime.test.ts", "tests/fixtures/direct-ledger"),
    ],
  },
});
