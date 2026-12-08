import { configDefaults, defineConfig } from "vitest/config";

/**
 * Every `*.timed.test.ts` compares wall or CPU time with a fixed limit or ratio, so these files run in a
 * group of their own after every other file, one at a time; a time that only stops a hang (a test's
 * timeout, a race against a timer) stays in `unit`. Next to the other files on four workers, the load
 * probes took 541–771 ms in full runs against their 500 ms limit, and an earlier form of the merge
 * clusters came to a ratio of 9.56 against 9. Alone in this group, other sessions on the machine still
 * pushed the load probes to 562 ms at a load of 90: those limits on work (load probes, MCP batch bodies,
 * practice test 2) count reference runs taken beside the work (test/support/reference.ts), and
 * `pnpm test:timed` checks their milliseconds on a quiet machine. The merge clusters (10 000 against
 * 40 000 statements, 2 < ratio < 8) and the linearity checks compare runs with each other.
 */
const TIMED = ["test/**/*.timed.test.ts"];

/**
 * Every `*.image.test.ts` runs a built Docker image (`pnpm test:image` with `GROUNDNOTE_IMAGE`); without
 * that variable its suites skip, and they stay out of `unit` so a unit run never waits for Docker.
 */
const IMAGE = ["test/**/*.image.test.ts"];

export default defineConfig({
  test: {
    globalSetup: ["test/setup/tmp-root.ts"],
    setupFiles: ["test/setup/tmp-per-file.ts", "test/setup/no-network.ts"],
    environment: "node",
    // Several sessions test on one machine at once (73 vitest processes, load 56–74 on 18 cores on
    // 09.11.2026). On test/backup, test/ops and test/search under that load, 4 workers took
    // 126–148 s, 9 took 81–173 s and the default of 17 took 176–292 s. The Mac's test slot that
    // used to cap concurrent runs is gone (dev-setup setup-zielbild, step 2), so each run keeps to a
    // fixed 2; a fixed number rather than a percentage, so a small CI runner does not drop to 1.
    maxWorkers: 2,
    passWithNoTests: true,
    // No test states anything about speed by its timeout, and load spikes on a shared machine reach
    // tens of seconds; work is bounded by counters instead (test/support/work-counters.ts).
    testTimeout: 60_000,
    hookTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [...configDefaults.exclude, ...TIMED, ...IMAGE] },
      },
      {
        extends: true,
        test: { name: "image", include: IMAGE, fileParallelism: false, sequence: { groupOrder: 2 } },
      },
      {
        extends: true,
        // A higher group order starts only once the unit group has finished.
        test: { name: "timed", include: TIMED, fileParallelism: false, sequence: { groupOrder: 1 } },
      },
    ],
  },
});
