import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caseIds, EvalSetError, evalDirOf, evalScopes, loadEvalSet } from "../../../src/quality/eval-set.js";
import { captureCase, evalDir, writeSet } from "./support.js";

const EXAMPLE = join(import.meta.dirname, "../../../eval/quality/example");

describe("the eval set format", () => {
  it("reads the example of every suite", () => {
    const set = loadEvalSet(EXAMPLE, "acme");
    expect([set.search.length, set.capture.length, set.resolution.length, set.page.length, set.open.length]).toEqual([2, 12, 1, 1, 1]);
    expect(set.capture.filter((c) => c.expected.length === 0).map((c) => c.id)).toEqual([
      "gq-example-capture-advert-newsletter",
      "gq-example-capture-circular",
      "gq-example-capture-balance-notice",
      "gq-example-capture-test-message",
    ]);
    expect(caseIds(set).every((id) => id.startsWith("gq-example-"))).toBe(true);
    expect(evalScopes(EXAMPLE)).toEqual(["acme"]);
  });

  it("leaves a missing suite empty", () => {
    const dir = evalDir();
    cpSync(join(EXAMPLE, "acme", "page.json"), join(dir, "page.json"));
    writeSet(dir, "acme", {});
    expect(loadEvalSet(dir, "acme").page).toEqual([]);
  });

  it("names a file and a path when a case is wrong, never its text", () => {
    const dir = evalDir();
    writeSet(dir, "acme", { capture: [{ ...captureCase, expected: [{ kind: "commitment", quote: "Bernd!" }] }] });
    expect(() => loadEvalSet(dir, "acme")).toThrow(EvalSetError);
    try {
      loadEvalSet(dir, "acme");
    } catch (error) {
      expect((error as Error).message).toBe("capture.json: cases.0.expected.0.quote");
    }
  });

  it("refuses a pack of another scope, a doubled id and a file that is no JSON", () => {
    const dir = evalDir();
    writeSet(dir, "beta", { capture: [captureCase] });
    expect(() => loadEvalSet(dir, "beta")).toThrow(/another scope/);
    writeSet(dir, "acme", { page: [{ id: "gq-fixture-same", entity: "entity/acme-e0001", expected: ["rule/acme-0001"] }], open: [{ id: "gq-fixture-same", from: "2026-01-01", until: null, commitments: [], questions: [] }] });
    expect(() => loadEvalSet(dir, "acme")).toThrow(/twice/);
    writeFileSync(join(dir, "acme", "search.json"), "{");
    expect(() => loadEvalSet(dir, "acme")).toThrow(/no JSON/);
  });

  it("takes the directory from GROUNDNOTE_EVAL_DIR", () => {
    expect(evalDirOf({ GROUNDNOTE_EVAL_DIR: "/srv/eval" })).toBe("/srv/eval");
    expect(evalDirOf({})).toMatch(/\.groundnote-eval$/);
  });
});
