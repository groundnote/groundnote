import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, inject } from "vitest";

/**
 * Each test file gets its own folder below the run root as `TMPDIR`, so `tmpdir()` in tests, in
 * the code under test and in spawned processes lands there, and the folder goes with the file
 * instead of piling up until the run ends.
 */
const dir = mkdtempSync(join(inject("tmpRunRoot"), "f-"));
const previous = process.env.TMPDIR;
process.env.TMPDIR = dir;

afterAll(() => {
  if (previous === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previous;
  rmSync(dir, { recursive: true, force: true });
});
