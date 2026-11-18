import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";
import { CONFIG_FILES, TEST_A } from "./scripts/lint-parts.mjs";

// Typed linting holds one TypeScript program per tsconfig in memory, and the program of src, test and eval together
// needs more than 2 GB of heap. `pnpm lint` (scripts/lint.mjs) therefore runs one ESLint process per program: src and
// eval (tsconfig.lint-src.json), the tests in TEST_A (tsconfig.lint-test-a.json), the other tests
// (tsconfig.lint-test-b.json) and the configuration files, whose program holds the types of typescript-eslint.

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
    files: [TEST_A],
    languageOptions: { parserOptions: { project: "./tsconfig.lint-test-a.json" } },
  },
  {
    // The configuration files are in no tsconfig; the project service gives them a program of their own.
    files: CONFIG_FILES,
    languageOptions: { parserOptions: { project: false, projectService: { allowDefaultProject: CONFIG_FILES } } },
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
