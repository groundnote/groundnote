import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup/no-network.ts"],
    environment: "node",
    passWithNoTests: true,
    // No test states anything about speed by its timeout, and load spikes on a shared machine reach
    // tens of seconds; work is bounded by counters instead (test/support/work-counters.ts).
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
