import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { configReference, REFERENCE_PATH } from "../../scripts/config-reference.js";

/** docs/guide/configuration-reference.md is generated from the schema; `pnpm docs:config` writes it. */
describe("configuration reference", () => {
  it("describes every field of groundnote.json", () => {
    expect(configReference().missing).toEqual([]);
  });

  it("matches the generated file", () => {
    expect(readFileSync(REFERENCE_PATH, "utf8")).toBe(configReference().markdown);
  });
});
