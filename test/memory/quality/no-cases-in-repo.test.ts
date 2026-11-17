import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caseIds, evalDirOf, evalScopes, loadEvalSet } from "../../../src/quality/eval-set.js";
import { filesNamingCases } from "../../../src/quality/leak-check.js";
import { loadUseCases, useScopes, type UseCase } from "../../../src/quality/nutzen/cases.js";
import { tempDir } from "../../support/db.js";

const ROOT = join(import.meta.dirname, "../../..");

function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "")
    .map((file) => join(ROOT, file));
}

/** Every case id, however short; texts and quotes from 12 characters, so a common word is no hit. */
function useNeedles(cases: readonly UseCase[]): string[] {
  return cases.flatMap((item) => [item.id, ...[item.text, ...item.expected.map((e) => e.quote)].filter((text) => text.length >= 12)]);
}

/** docs/memory.md §10: no case of the operator's eval set is in the repository. */
describe("the operator's eval set stays out of the repository", () => {
  const dir = evalDirOf(process.env);

  it.skipIf(!existsSync(dir))("no tracked file names a case id of the set", () => {
    const ids = evalScopes(dir).flatMap((scope) => caseIds(loadEvalSet(dir, scope)));
    expect(filesNamingCases(trackedFiles(), ids)).toEqual([]);
  });

  /** The search set of phase 1 (`dataset.json`) has short query ids, so its texts and rule ids are searched instead. */
  it.skipIf(!existsSync(join(dir, "dataset.json")))("no tracked file holds a statement, quote, query or rule id of the search set", () => {
    const data = JSON.parse(readFileSync(join(dir, "dataset.json"), "utf8")) as {
      rules?: { id?: string; statement?: string; quote?: string }[];
      queries?: { text?: string }[];
    };
    const texts = [
      ...(data.rules ?? []).flatMap((rule) => [rule.statement, rule.quote, rule.id]),
      ...(data.queries ?? []).map((query) => query.text),
    ].filter((text): text is string => typeof text === "string" && text.length >= 8);
    expect(texts.length).toBeGreaterThan(0);
    expect(filesNamingCases(trackedFiles(), texts)).toEqual([]);
  });

  /** eval/nutzen/SCHNITT.md §1: the use watch's cases, by id, text and expected quote. */
  it.skipIf(useScopes(dir).length === 0)("no tracked file holds a case id, text or expected quote of the use watch", () => {
    const texts = useNeedles(useScopes(dir).flatMap((scope) => loadUseCases(dir, scope).file.cases));
    expect(texts.length).toBeGreaterThan(0);
    expect(filesNamingCases(trackedFiles(), texts)).toEqual([]);
  });

  it("the search finds a use watch id, and only the file that names it", () => {
    const needles = useNeedles([{ id: "gu-ab12", art: "question", text: "kurz", expected: [{ quote: "a quote of more than twelve", source: { id: "mail:<x@example.org>" } }] }]);
    expect(needles).toEqual(["gu-ab12", "a quote of more than twelve"]);
    const work = tempDir("groundnote-leak-");
    writeFileSync(join(work, "short.md"), "the id gu-ab12 is short");
    expect(filesNamingCases([join(work, "short.md")], needles)).toEqual([join(work, "short.md")]);
    writeFileSync(join(work, "a.md"), "gu-fixture-other-case");
    writeFileSync(join(work, "b.json"), '{ "id": "gu-fixture-leaked-use-case" }');
    expect(filesNamingCases([join(work, "a.md"), join(work, "b.json")], ["gu-fixture-leaked-use-case"])).toEqual([join(work, "b.json")]);
  });

  it("the search finds an id, and only the file that names it", () => {
    const work = tempDir("groundnote-leak-");
    writeFileSync(join(work, "a.md"), "nothing here");
    writeFileSync(join(work, "b.ts"), 'const id = "gq-fixture-leaked-case";');
    expect(filesNamingCases([join(work, "a.md"), join(work, "b.ts"), join(work, "missing")], ["gq-fixture-leaked-case"])).toEqual([join(work, "b.ts")]);
    expect(filesNamingCases([join(work, "b.ts")], [])).toEqual([]);
  });
});
