import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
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
  },
});
