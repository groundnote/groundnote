/**
 * The split of `pnpm lint` into one ESLint process per TypeScript program (eslint.config.js explains why), in one
 * place: scripts/lint.mjs runs these parts, and eslint.config.js picks each test file's tsconfig from TEST_A. The two
 * test tsconfigs repeat the letters as their own patterns; a file in the wrong program fails with "was not found".
 */
export const TEST_A = "test/{a,b,c,d,e,f,g,h}*/**";

export const CONFIG_FILES = ["eslint.config.js", "stryker.config.mjs", ".pnpmfile.mjs"];

/** The arguments of each ESLint process; together they lint every file exactly once. */
export const PARTS = [
  { name: "src and eval", args: ["--ignore-pattern", "test/**", ...CONFIG_FILES.flatMap((f) => ["--ignore-pattern", f]), "."] },
  { name: "tests a–h", args: [TEST_A] },
  { name: "other tests", args: ["--ignore-pattern", TEST_A, "test"] },
  { name: "configuration files", args: CONFIG_FILES },
];
