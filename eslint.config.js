import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

// Typed linting holds one TypeScript program per tsconfig in memory, and the program of src, test and eval together
// needs more than 2 GB of heap. `pnpm lint` therefore runs one ESLint process per program: src and eval
// (tsconfig.lint-src.json), the tests in test/a* to test/h* (tsconfig.lint-test-a.json), the other tests
// (tsconfig.lint-test-b.json) and the two configuration files, whose program holds the types of typescript-eslint.
// A file that lands in the wrong program fails with "not included in the project".
// The split of the tests by first letter stands in package.json, here and in both test tsconfigs; a mismatch fails.
const testA = "test/{a,b,c,d,e,f,g,h}*/**";

export default defineConfig(
  { ignores: ["dist/", "coverage/", "node_modules/", "tmp/", "site/dist/", "site/.wrangler/"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        project: "./tsconfig.lint-src.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      eqeqeq: "error",
    },
  },
  {
    files: ["test/**"],
    languageOptions: { parserOptions: { project: "./tsconfig.lint-test-b.json" } },
  },
  {
    files: [testA],
    languageOptions: { parserOptions: { project: "./tsconfig.lint-test-a.json" } },
  },
  {
    // The two configuration files are in no tsconfig; the project service gives them a program of their own.
    files: ["eslint.config.js", "stryker.config.mjs"],
    languageOptions: {
      parserOptions: { project: false, projectService: { allowDefaultProject: ["eslint.config.js", "stryker.config.mjs"] } },
    },
  },
  {
    // A plain Node script without a build, outside the TypeScript project like the site; the scripts of
    // test/image run inside the image, which has node but no TypeScript.
    files: ["scripts/**", "test/image/**/*.mjs"],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    // The site is plain JavaScript with its own package, outside the TypeScript project.
    files: ["site/**"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      globals: { ...globals.node, ...globals.serviceworker },
      parserOptions: { projectService: false },
    },
  },
);
