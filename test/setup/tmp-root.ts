import { rmSync } from "node:fs";
import type { TestProject } from "vitest/node";
import { createRunRoot, sweepStaleRuns } from "./tmp-runs.js";

declare module "vitest" {
  export interface ProvidedContext {
    tmpRunRoot: string;
  }
}

/**
 * The run root lies below /tmp, not below `tmpdir()`: on macOS `$TMPDIR` is about 50 bytes long
 * and tests already bind `ops.sock` at around 93 of the 104 bytes `sun_path` allows, so nesting
 * below it does not fit. `GROUNDNOTE_TEST_TMP_BASE` moves the base, for the test that proves a
 * run leaves nothing behind.
 */
const base = process.env.GROUNDNOTE_TEST_TMP_BASE ?? "/tmp";

/**
 * Global setup: Vitest calls it once for every project of a run (see the projects in
 * vitest.config.ts), so a run holds one run root per project, each removed at the end; see
 * test/setup/tmp-runs.ts.
 */
export default function setup(project: TestProject): () => void {
  sweepStaleRuns(base, Date.now());
  const root = createRunRoot(base);
  project.provide("tmpRunRoot", root);
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
}
