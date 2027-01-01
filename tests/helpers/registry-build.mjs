import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { repositoryRoot } from "../../scripts/release-flow.mjs";

export async function copyBuildInputs(root) {
  for (const path of ["scripts/build-sandbox.mjs", "scripts/share-literals.mjs",
    "scripts/build-plugin.mjs", "scripts/release-flow.mjs", "scripts/registry-bundle-budget.mjs",
    ".github/scripts/prepare-emdash-release.mjs", ".github/scripts/verify-registry-release.mjs",
    "emdash-plugin.jsonc", "docs/registry", "assets/registry", "LICENSE", "README.md"]) {
    await cp(join(repositoryRoot, path), join(root, path), { recursive: true });
  }
  await symlink(join(repositoryRoot, "node_modules"), join(root, "node_modules"), "dir");
}

// Fixed-version release fixtures must not inherit a real checkout's tag or reserve record.
export async function buildSyntheticPlugin(root, version, size) {
  await copyBuildInputs(root);
  const pkg = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
  await writeFile(join(root, "package.json"), JSON.stringify({ ...pkg, version }));
  await mkdir(join(root, "src"), { recursive: true });
  async function compile(length) {
    await writeFile(join(root, "src/plugin.ts"), `export default { routes: { admin: () => "${"a".repeat(length)}" } };`);
    execFileSync(process.execPath, ["node_modules/@emdash-cms/plugin-cli/dist/index.mjs", "build", "--out-dir", "dist/sandbox"], {
      cwd: root, env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_REF: "" },
    });
    return readFile(join(root, "dist/sandbox/plugin.mjs"));
  }
  // Calibrate the source literal, never pad or rewrite the compiled artifact.
  const first = await compile(1);
  return size === undefined ? first : compile(size - first.length + 1);
}
