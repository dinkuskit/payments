---
"@dinkuskit/payments": patch
---

Fix npm package entrypoints (`main`, `types`, `exports`), declare `peerDependencies` and `engines`, omit Wrangler dry-run worker artifacts and duplicate build directories from the published tarball while including `emdash-plugin.jsonc`, move unused runtime dependencies (`stripe`, `jose`) to `devDependencies`, and update README links and usage instructions.
