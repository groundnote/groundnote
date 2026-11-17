import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendHistory, writePrivate, type HistoryLine } from "../../../eval/nutzen/history.js";
import { main, type RunDeps } from "../../../eval/nutzen/run.js";
import { UseSetError } from "../../../src/quality/nutzen/cases.js";
import { tempDir } from "../../support/db.js";

const f = (numerator: number, denominator: number) => ({ numerator, denominator });
const LINE: HistoryLine = {
  v: 1,
  at: "2026-11-17T06:00:00.000Z",
  scope: "acme",
  commit: "0".repeat(40),
  dirty: false,
  cases_sha256: "a".repeat(64),
  frozen_sha256: "b".repeat(64),
  stages: "a",
  model: null,
  cases: { question: 1, mail: 0, negative: 0 },
  metrics: { top1: f(1, 1), top5: f(1, 1), quote_fidelity: f(1, 1), false_hits: f(0, 0) },
  reported: { by_art: { question: { top1: f(1, 1), top5: f(1, 1) }, mail: { top1: f(0, 0), top5: f(0, 0) } }, recall_at_5: f(1, 1), default_top5: f(0, 1), wrong_top1_message: f(0, 0), fidelity_source_unknown: 0, stage_b_ran: 0, vectors_missing: 0, duration_ms: 1 },
  verdict: "no-baseline",
  changed: { lost: [], won: [] },
  top5_hits: ["gu-fixture-one"],
};

function privateDir(): string {
  const dir = tempDir("groundnote-nutzen-hist-");
  chmodSync(dir, 0o700);
  return dir;
}

describe("the files of stage 1 (SCHNITT §3.1, security review S3, S4)", () => {
  it("appendHistory refuses a history that is a link, and never writes through it", () => {
    const dir = privateDir();
    const target = join(privateDir(), "elsewhere");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, join(dir, "verlauf.jsonl"));
    expect(() => {
      appendHistory(dir, LINE);
    }).toThrow(UseSetError);
    expect(readFileSync(target, "utf8")).toBe("");
  });

  it("appendHistory refuses a history of another mode and appends to a private one", () => {
    const dir = privateDir();
    appendHistory(dir, LINE);
    appendHistory(dir, LINE);
    expect(readFileSync(join(dir, "verlauf.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
    chmodSync(join(dir, "verlauf.jsonl"), 0o644);
    expect(() => {
      appendHistory(dir, LINE);
    }).toThrow("verlauf.jsonl must be mode 600");
  });

  it("writePrivate replaces a stale temporary file or link instead of writing through it", () => {
    const dir = privateDir();
    const target = join(privateDir(), "elsewhere");
    writeFileSync(target, "untouched", { mode: 0o600 });
    symlinkSync(target, join(dir, "baseline.json.tmp"));
    writePrivate(join(dir, "baseline.json"), "{}\n");
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(readFileSync(join(dir, "baseline.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(dir, "baseline.json.tmp"))).toBe(false);
  });

  it("baseline set checks the directories like run and freeze", async () => {
    const dir = privateDir();
    mkdirSync(join(dir, "nutzen", "acme"), { recursive: true, mode: 0o755 });
    chmodSync(join(dir, "nutzen"), 0o700);
    const err: string[] = [];
    const deps: RunDeps = { evalDir: dir, modelDir: join(dir, "models"), now: () => new Date(LINE.at), out: () => undefined, err: (line) => err.push(line), commit: () => ({ commit: LINE.commit, dirty: false }) };
    expect(await main(["baseline", "set", "--scope", "acme"], deps)).toBe(65);
    expect(err).toEqual(["- error=use-dir-unsafe nutzen/acme/ must be mode 700"]);
  });
});
