import { execFile } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { tempDir } from "../support/db.js";
import { pdfBomb } from "../fixtures/feeders/pdf.js";

/**
 * The memory of stopped PDF parses in the built image (docs/memory/sources.md, "PDF text layer"). The
 * image runs on glibc, whose malloc arenas kept the freed pages of a parse that ran in a worker thread
 * of the service: about 230 MB after the first stopped bomb, about 445 MB from the second on (arm64,
 * 2026-11-18). That happens only under glibc, so only a run of the image shows it.
 *
 * Runs only with `GROUNDNOTE_IMAGE` (`pnpm test:image`), optionally `GROUNDNOTE_IMAGE_PLATFORM` for
 * `docker run --platform`; `GROUNDNOTE_REQUIRE_IMAGE=1` (CI) fails a run without an image instead of
 * skipping it.
 */

const IMAGE = process.env.GROUNDNOTE_IMAGE ?? "";
const PLATFORM = process.env.GROUNDNOTE_IMAGE_PLATFORM ?? "";
const PROBE_DIR = resolve(import.meta.dirname);
const BOMBS = 8;

/**
 * A retained glibc thread arena grows in heaps of 64 MiB (HEAP_MAX_SIZE on 64-bit), so one kept heap
 * already crosses this; the service itself grew by 6 to 15 MB over eight bombs once the parse had a
 * process of its own.
 */
const KEPT_BOUND_BYTES = 64 * 1024 * 1024;

const execFileP = promisify(execFile);

interface ProbeOutput {
  start: number;
  reads: { reason: string; rss: number }[];
}

it.runIf(IMAGE === "" && process.env.GROUNDNOTE_REQUIRE_IMAGE === "1")("has an image to run against", () => {
  expect.fail("GROUNDNOTE_REQUIRE_IMAGE=1 needs GROUNDNOTE_IMAGE");
});

describe.skipIf(IMAGE === "")(`image ${IMAGE}${PLATFORM === "" ? "" : ` (${PLATFORM})`}, PDF memory`, () => {
  it(`keeps no memory of ${String(BOMBS)} PDF bombs, each stopped at the memory bound`, async () => {
    const dir = tempDir("groundnote-pdf-memory-");
    // The image's user (10001) reads the bomb through a read-only bind mount.
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "bomb.pdf"), pdfBomb(400), { mode: 0o644 });
    const platform = PLATFORM === "" ? [] : ["--platform", PLATFORM];
    const { stdout } = await execFileP(
      "docker",
      ["run", "--rm", ...platform, "--network", "none", "-v", `${PROBE_DIR}:/test:ro`, "-v", `${dir}:/m:ro`, "--workdir", "/app", "--entrypoint", "node", IMAGE, "/test/pdf-memory-probe.mjs", "/m/bomb.pdf", String(BOMBS)],
      { timeout: 5 * 60_000 },
    );
    const probe = JSON.parse(stdout.trim()) as ProbeOutput;
    expect(probe.reads.map((read) => read.reason)).toEqual(Array.from({ length: BOMBS }, () => "too-much-memory"));
    const kept = probe.reads.map((read) => read.rss - probe.start);
    expect(Math.max(...kept)).toBeLessThan(KEPT_BOUND_BYTES);
  }, 6 * 60_000);
});
