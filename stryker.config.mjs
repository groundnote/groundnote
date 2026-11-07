// Mutation testing of the modules whose failure would break a security or data invariant.
// Target: mutation score >= 80 % overall ("break" below fails the run).
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: [
    "src/security/**/*.ts",
    "src/db/**/*.ts",
    "src/config/**/*.ts",
    "!src/db/migrations/**/index.ts",
  ],
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  thresholds: { high: 90, low: 80, break: 80 },
  concurrency: 6,
  timeoutMS: 20000,
  ignoreStatic: true,
};
