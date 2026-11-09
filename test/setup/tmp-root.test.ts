import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, inject, it } from "vitest";
import { RUN_MARKER, RUN_PREFIX, STALE_AFTER_MS, createRunRoot, sweepStaleRuns } from "./tmp-runs.js";

const NOW = Date.now();
const age = (path: string, ms: number): void => {
  utimesSync(path, (NOW - ms) / 1000, (NOW - ms) / 1000);
};
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid;

describe("stale run roots", () => {
  it("removes only own run roots idle for more than an hour whose process is gone", () => {
    const base = mkdtempSync(join(tmpdir(), "sweep-"));
    const stale = createRunRoot(base);
    writeFileSync(join(stale, RUN_MARKER), `${String(deadPid())}\n`);
    mkdirSync(join(stale, "f-1"));
    age(stale, STALE_AFTER_MS + 1000);
    const idleButAlive = createRunRoot(base);
    age(idleButAlive, STALE_AFTER_MS * 2);
    const young = createRunRoot(base);
    writeFileSync(join(young, RUN_MARKER), `${String(deadPid())}\n`);
    age(young, STALE_AFTER_MS - 60_000);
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
    const link = join(base, `${RUN_PREFIX}link`);
    symlinkSync(stale, link);

    expect(sweepStaleRuns(base, NOW)).toEqual([stale]);
    const kept = [idleButAlive, young, foreign, markerAsFolder, other, link].map((p) => p.slice(base.length + 1));
    expect(readdirSync(base).sort()).toEqual(kept.sort());
  });
});

describe("this test file", () => {
  it("runs with TMPDIR set to a folder of its own directly below the run root", () => {
    const dir = process.env.TMPDIR ?? "";
    expect(join(dir, "..")).toBe(inject("tmpRunRoot"));
    expect(tmpdir()).toBe(dir);
  });
});

const run = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
// Files that make temp folders through the shared helpers (`tempDir`, the CLI harness) and through
// mkdtemp in the test itself. None binds a socket, which would not fit `sun_path` this deep.
const LITTERING_FILES = ["test/backup/backup.test.ts", "test/config/file.test.ts", "test/ops/cli-config.test.ts"];

interface JsonReport {
  success: boolean;
  testResults: unknown[];
}

describe("a complete vitest run", () => {
  it("leaves nothing in the temp folder or below the run root base", async () => {
    const temp = mkdtempSync(join(tmpdir(), "nested-"));
    const reportFile = join(mkdtempSync(join(tmpdir(), "report-")), "report.json");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    await run(
      process.execPath,
      ["node_modules/vitest/vitest.mjs", "run", "--maxWorkers=2", "--reporter=json", `--outputFile=${reportFile}`, ...LITTERING_FILES],
      { cwd: REPO, env: { ...env, TMPDIR: temp, GROUNDNOTE_TEST_TMP_BASE: temp } },
    );
    const report = JSON.parse(readFileSync(reportFile, "utf8")) as JsonReport;
    expect(report.success).toBe(true);
    expect(report.testResults).toHaveLength(LITTERING_FILES.length);
    expect(readdirSync(temp)).toEqual([]);
  });
});
