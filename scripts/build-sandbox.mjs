import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findForbiddenRegistryCode, findForbiddenSandboxImports } from "./registry-bundle-budget.mjs";
import { shareLiterals } from "./share-literals.mjs";

// Both local builds and release prepare compile fresh sources, never a copy of
// dist. Only replace the route graph in the temporary tree; the CLI still owns
// the original plugin.ts, including the MCP probe and schema stripping.
export async function stageSandbox(root, stage) {
  const forbidden = await findForbiddenSandboxImports(join(root, "src/plugin.ts"), root);
  if (forbidden.length) throw new Error(`Forbidden sandbox imports: ${forbidden.join(", ")}`);
  for (const file of ["src", "package.json", "emdash-plugin.jsonc", "tsconfig.json", "README.md", "LICENSE", "assets/registry", "docs/registry"]) {
    if (existsSync(join(root, file))) await cp(join(root, file), join(stage, file), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(stage, "node_modules"), "dir");
  const entry = join(stage, "src/direct/sandbox.ts");
  if (!existsSync(entry)) return; // Standalone plugin entries have no route graph.
  const { outputFiles } = await build({
    entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", target: "esnext",
    minify: true, charset: "utf8", legalComments: "none", write: false,
  });
  const code = outputFiles[0].text;
  if (findForbiddenRegistryCode(code).length) throw new Error("Forbidden React or Kumo in sandbox prebundle");
  await writeFile(join(stage, "src/direct/sandbox.js"), shareLiterals(code));
  await rm(entry);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, "..");
  const stage = await mkdtemp(join(await realpath(tmpdir()), "payments-build-"));
  try {
    await stageSandbox(root, stage);
    const bundle = process.argv[2] === "bundle";
    const outDir = join(root, bundle ? ".tmp/registry-bundle" : "dist/sandbox");
    execFileSync(process.execPath, [join(root, "node_modules/@emdash-cms/plugin-cli/dist/index.mjs"),
      bundle ? "bundle" : "build", "--out-dir", outDir], { cwd: stage, stdio: "inherit" });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
