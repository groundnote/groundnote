import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { RUN_MARKER, RUN_PREFIX, STALE_AFTER_MS, createRunRoot, sweepStaleRuns } from "./tmp-runs.js";

const NOW = Date.now();
const age = (path: string, ms: number): void => { utimesSync(path, (NOW - ms) / 1000, (NOW - ms) / 1000); };

describe("stale run roots", () => {
  it("removes only own run roots idle for more than an hour", () => {
    const base = mkdtempSync(join(tmpdir(), "sweep-"));
    const stale = createRunRoot(base);
    mkdirSync(join(stale, "f-1"));
    age(stale, STALE_AFTER_MS + 1000);
    const live = createRunRoot(base);
    age(live, STALE_AFTER_MS - 60_000);
    const foreign = join(base, `${RUN_PREFIX}foreign`);
    mkdirSync(foreign);
    age(foreign, STALE_AFTER_MS * 2);
    const markerAsFolder = join(base, `${RUN_PREFIX}odd`);
    mkdirSync(join(markerAsFolder, RUN_MARKER), { recursive: true });
    age(markerAsFolder, STALE_AFTER_MS * 2);
    const other = join(base, "groundnote-db-old");
    mkdirSync(other);
    writeFileSync(join(other, RUN_MARKER), "");
    age(other, STALE_AFTER_MS * 2);
    symlinkSync(stale, join(base, `${RUN_PREFIX}link`));

    expect(sweepStaleRuns(base, NOW)).toEqual([stale]);
    expect(readdirSync(base).sort()).toEqual(
      [live, foreign, markerAsFolder, other, join(base, `${RUN_PREFIX}link`)].map((p) => p.slice(base.length + 1)).sort(),
    );
  });
});

const run = promisify(execFile);
// Files that make temp folders through every path: the shared helper, mkdtemp in the test, and
// spawned processes that inherit TMPDIR. None binds a socket, which would not fit `sun_path` this deep.
const LITTERING_FILES = ["test/backup/backup.test.ts", "test/config/file.test.ts", "test/ops/cli-config.test.ts"];

describe("a complete vitest run", () => {
  it("leaves nothing in the temp folder or below the run root base", async () => {
    const temp = mkdtempSync(join(tmpdir(), "nested-"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    await run(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--maxWorkers=2", ...LITTERING_FILES], {
      env: { ...env, TMPDIR: temp, GROUNDNOTE_TEST_TMP_BASE: temp },
    });
    expect(readdirSync(temp)).toEqual([]);
  });
});
