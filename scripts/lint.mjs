#!/usr/bin/env node
/**
 * `pnpm lint`: one ESLint process per part of scripts/lint-parts.mjs, one after the other, so no process holds more
 * than one TypeScript program. Extra arguments (`--fix`, a formatter) go to every part. Every part runs; the exit
 * code is the first non-zero one.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { PARTS } from "./lint-parts.mjs";

// The package exports no ./bin path; its bin entry sits next to package.json.
const eslint = join(dirname(createRequire(import.meta.url).resolve("eslint/package.json")), "bin", "eslint.js");
let code = 0;
for (const part of PARTS) {
  const run = spawnSync(process.execPath, [eslint, ...part.args, ...process.argv.slice(2)], { stdio: "inherit" });
  const status = run.status ?? 1;
  if (status !== 0) {
    process.stderr.write(`lint: part "${part.name}" ended with exit ${String(status)}\n`);
    if (code === 0) code = status;
  }
}
process.exit(code);
