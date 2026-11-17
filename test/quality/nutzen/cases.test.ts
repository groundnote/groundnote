import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadUseCases, MAX_CASE_FILE_BYTES, UseCaseFile, UseSetError, useScopes } from "../../../src/quality/nutzen/cases.js";
import { tempDir } from "../../support/db.js";

const QUOTE = "Bei den schwarzen Haken erst die Lieferzeit abfragen";
const SECRET_TEXT = "gu-fixture-a-text-that-must-not-reach-a-message";

function validFile(scope = "acme"): Record<string, unknown> {
  return {
    version: 1,
    scope,
    cases: [
      { id: "gu-fixture-positive", art: "question", text: "Was gilt bei schwarzen Haken?", expected: [{ quote: QUOTE, source: { id: "mail:<gu-fixture@example.org>", title: "Haken" } }] },
      { id: "gu-fixture-negative", art: "mail", text: "Betreff\n\nNichts dazu im Bestand.", expected: [] },
    ],
  };
}

/** `<evalDir>/nutzen/<scope>/cases.json` with the modes of §1. */
function evalDirWith(content: unknown, scope = "acme"): string {
  const dir = tempDir("groundnote-nutzen-");
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "nutzen", scope), { recursive: true, mode: 0o700 });
  chmodSync(join(dir, "nutzen"), 0o700);
  chmodSync(join(dir, "nutzen", scope), 0o700);
  const file = join(dir, "nutzen", scope, "cases.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
  chmodSync(file, 0o600);
  return dir;
}

function refusal(dir: string, scope = "acme"): UseSetError {
  try {
    loadUseCases(dir, scope);
  } catch (error) {
    if (error instanceof UseSetError) return error;
    throw error;
  }
  throw new Error("the loader accepted the file");
}

describe("the case file of the use watch (SCHNITT §1)", () => {
  it("loads a valid file with a positive and a negative case and hashes its bytes", () => {
    const loaded = loadUseCases(evalDirWith(validFile()), "acme");
    expect(loaded.file.cases.map((c) => c.id)).toEqual(["gu-fixture-positive", "gu-fixture-negative"]);
    expect(loaded.file.cases[1]?.expected).toEqual([]);
    expect(loaded.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists the scope directories that hold a case file", () => {
    const dir = evalDirWith(validFile());
    mkdirSync(join(dir, "nutzen", "beta"), { mode: 0o700 });
    expect(useScopes(dir)).toEqual(["acme"]);
    expect(useScopes(tempDir())).toEqual([]);
  });

  it.each([
    ["an id without the gu- prefix", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [{ ...(f.cases as object[])[0], id: "gq-fixture-positive" }] })],
    ["an id too short", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [{ ...(f.cases as object[])[0], id: "gu-p01" }] })],
    ["an unknown key", (f: ReturnType<typeof validFile>) => ({ ...f, extra: true })],
    ["an unknown key in a case", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [{ ...(f.cases as object[])[0], kind: "rule" }] })],
    ["a source of another kind", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [{ id: "gu-fixture-notion", art: "question", text: "x", expected: [{ quote: QUOTE, source: { id: "notion:abc" } }] }] })],
    ["a quote below 20 characters after normalisation", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [{ id: "gu-fixture-short", art: "question", text: "x", expected: [{ quote: "a . b . c . d . e . f . g", source: { id: "mail:<x@example.org>" } }] }] })],
    ["no case", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [] })],
    ["21 expected statements", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [{ id: "gu-fixture-many", art: "question", text: "x", expected: Array.from({ length: 21 }, () => ({ quote: QUOTE, source: { id: "mail:<x@example.org>" } })) }] })],
    ["a case id used twice", (f: ReturnType<typeof validFile>) => ({ ...f, cases: [(f.cases as object[])[0], (f.cases as object[])[0]] })],
  ])("refuses %s, naming the file and a path but no value", (_name, change) => {
    const content = change(validFile());
    expect(UseCaseFile.safeParse(content).success).toBe(false);
    const error = refusal(evalDirWith(content));
    expect(error.code).toBe("use-set-invalid");
    expect(error.message).toMatch(/^nutzen\/acme\/cases\.json/);
    expect(error.message).not.toContain(QUOTE);
    expect(error.message).not.toContain("gu-");
  });

  it("refuses a file above MAX_CASE_FILE_BYTES before reading it, naming no value", () => {
    const content = JSON.stringify({ ...validFile(), padding: SECRET_TEXT.repeat(Math.ceil(MAX_CASE_FILE_BYTES / SECRET_TEXT.length)) });
    const error = refusal(evalDirWith(content));
    expect(error).toMatchObject({ code: "use-set-invalid", message: "nutzen/acme/cases.json is larger than 4 MiB" });
  });

  it("refuses a file whose scope is not its directory", () => {
    const error = refusal(evalDirWith(validFile("beta")));
    expect(error.message).toBe("nutzen/acme/cases.json: scope");
  });

  it("refuses a file that is no JSON without quoting it", () => {
    const error = refusal(evalDirWith(`{"text": "${SECRET_TEXT}"`));
    expect(error.message).toBe("nutzen/acme/cases.json is no JSON");
  });

  it("refuses a directory other than 700 and a file other than 600", () => {
    const dir = evalDirWith(validFile());
    chmodSync(join(dir, "nutzen", "acme"), 0o750);
    expect(refusal(dir)).toMatchObject({ code: "use-dir-unsafe", message: "nutzen/acme/ must be mode 700" });
    chmodSync(join(dir, "nutzen", "acme"), 0o700);
    chmodSync(join(dir, "nutzen"), 0o755);
    expect(refusal(dir)).toMatchObject({ code: "use-dir-unsafe", message: "nutzen/ must be mode 700" });
    chmodSync(join(dir, "nutzen"), 0o700);
    chmodSync(join(dir, "nutzen", "acme", "cases.json"), 0o640);
    expect(refusal(dir)).toMatchObject({ code: "use-dir-unsafe", message: "nutzen/acme/cases.json must be mode 600" });
  });

  it("refuses directories and files of another owner", () => {
    const dir = evalDirWith(validFile());
    const own = process.getuid?.() ?? 0;
    vi.spyOn(process, "getuid").mockReturnValue(own + 1);
    try {
      expect(refusal(dir)).toMatchObject({ code: "use-dir-unsafe", message: "the eval directory belongs to another user" });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
