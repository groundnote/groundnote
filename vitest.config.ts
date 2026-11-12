import { configDefaults, defineConfig } from "vitest/config";

/**
 * Files that time work against a fixed limit, so they run in a group of their own after every other
 * file, one at a time. The load probes time a search behind 600 quote probes: next to the other files
 * on four workers, single searches took 541–771 ms in full runs against the 500 ms limit; on their own
 * all 17 tests passed. The merge clusters take CPU time for 2000 and 8000 statements on one entity:
 * in a full run the ratio came to 9.56 against the limit of 9, on its own it passed.
 */
const TIMED = ["test/http/load-probes.test.ts", "test/identity/candidates-growth.test.ts"];

export default defineConfig({
  test: {
    globalSetup: ["test/setup/tmp-root.ts"],
    setupFiles: ["test/setup/tmp-per-file.ts", "test/setup/no-network.ts"],
    environment: "node",
    // Several sessions test on one machine at once (73 vitest processes, load 56–74 on 18 cores on
    // 09.11.2026). On test/backup, test/ops and test/search under that load, 4 workers took
    // 126–148 s, 9 took 81–173 s and the default of 17 took 176–292 s. A fixed 4 rather than a
    // percentage, so a 4-core CI runner keeps 4 instead of 1.
    maxWorkers: 4,
    passWithNoTests: true,
    // No test states anything about speed by its timeout, and load spikes on a shared machine reach
    // tens of seconds; work is bounded by counters instead (test/support/work-counters.ts).
    testTimeout: 60_000,
    hookTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [...configDefaults.exclude, ...TIMED] },
      },
      {
        extends: true,
        // A higher group order starts only once the unit group has finished.
        test: { name: "timed", include: TIMED, fileParallelism: false, sequence: { groupOrder: 1 } },
      },
    ],
  },
});
