import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendHistory, baselineOf, historyOf, writePrivate, type HistoryLineV2 } from "../../../eval/nutzen/history.js";
import { main, type RunDeps } from "../../../eval/nutzen/run.js";
import { UseSetError } from "../../../src/quality/nutzen/cases.js";
import { tempDir } from "../../support/db.js";

const f = (numerator: number, denominator: number) => ({ numerator, denominator });
const LINE: HistoryLineV2 = {
  v: 2,
  at: "2026-11-17T06:00:00.000Z",
  scope: "acme",
  commit: "0".repeat(40),
  dirty: false,
  cases_sha256: "a".repeat(64),
  frozen_sha256: "b".repeat(64),
  stages: "a",
  model: null,
  jev_model: null,
  cases: { question: 1, mail: 0, negative: 0 },
  metrics: { top1: f(1, 1), top5: f(1, 1), quote_fidelity: f(1, 1), false_hits: f(0, 0), default_top1: f(0, 1), default_top5: f(0, 1) },
  reported: {
    by_art: { question: { top1: f(1, 1), top5: f(1, 1) }, mail: { top1: f(0, 0), top5: f(0, 0) } },
    recall_at_5: f(1, 1),
    default_confirmed_share: f(0, 1),
    unconfirmed_off_target: f(1, 1),
    unconfirmed_wrong: f(0, 0),
    unconfirmed_unjudged: 0,
    wrong_top1_message: f(0, 0),
    fidelity_source_unknown: 0,
    stage_b_ran: 0,
    vectors_missing: 0,
    duration_ms: 1,
  },
  verdict: "no-baseline",
  changed: { lost: [], won: [] },
  top5_hits: ["gu-fixture-one"],
  unconfirmed_refs: ["rule/acme-0001@1"],
  wrong_verdict: "none",
};

/** A line as written before V5: `default_top5` reported, no refs. */
const LINE_V1 = {
  ...LINE,
  v: 1,
  metrics: { top1: f(1, 1), top5: f(1, 1), quote_fidelity: f(1, 1), false_hits: f(0, 0) },
  reported: { by_art: LINE.reported.by_art, recall_at_5: f(1, 1), default_top5: f(0, 1), wrong_top1_message: f(0, 0), fidelity_source_unknown: 0, stage_b_ran: 0, vectors_missing: 0, duration_ms: 1 },
  unconfirmed_refs: undefined,
  wrong_verdict: undefined,
};

function ownDir(): string {
  const dir = tempDir("groundnote-nutzen-hist-");
  chmodSync(dir, 0o700);
  return dir;
}

describe("the files of stage 1 (SCHNITT §3.1, security review S3, S4)", () => {
  it("appendHistory refuses a history that is a link, and never writes through it", () => {
    const dir = ownDir();
    const target = join(ownDir(), "elsewhere");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, join(dir, "verlauf.jsonl"));
    expect(() => {
      appendHistory(dir, LINE);
    }).toThrow(UseSetError);
    expect(readFileSync(target, "utf8")).toBe("");
  });

  it("appendHistory refuses a history of another mode and appends to one of mode 600", () => {
    const dir = ownDir();
    appendHistory(dir, LINE);
    appendHistory(dir, LINE);
    expect(readFileSync(join(dir, "verlauf.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
    chmodSync(join(dir, "verlauf.jsonl"), 0o644);
    expect(() => {
      appendHistory(dir, LINE);
    }).toThrow("verlauf.jsonl must be mode 600");
  });

  it("reads a history line written before V5 beside a new one; its baseline has no default request and no verdicts (§17.8)", () => {
    const dir = ownDir();
    writeFileSync(join(dir, "verlauf.jsonl"), `${JSON.stringify(LINE_V1)}\n`, { mode: 0o600 });
    appendHistory(dir, LINE);
    const lines = historyOf(dir, "acme");
    expect(lines.map(({ line, entry }) => [line, entry.v])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    const [old, current] = lines.map(({ entry }) => baselineOf(entry, new Date(LINE.at)));
    expect(old).toMatchObject({ v: 1, metrics: LINE_V1.metrics });
    expect(old).not.toHaveProperty("unconfirmed_wrong");
    expect(current).toMatchObject({ v: 2, metrics: LINE.metrics, unconfirmed_wrong: f(0, 0) });
  });

  it("writePrivate replaces a stale temporary file or link instead of writing through it", () => {
    const dir = ownDir();
    const target = join(ownDir(), "elsewhere");
    writeFileSync(target, "untouched", { mode: 0o600 });
    symlinkSync(target, join(dir, "baseline.json.tmp"));
    writePrivate(join(dir, "baseline.json"), "{}\n");
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(readFileSync(join(dir, "baseline.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(dir, "baseline.json.tmp"))).toBe(false);
  });

  it("baseline set checks the directories like run and freeze", async () => {
    const dir = ownDir();
    mkdirSync(join(dir, "nutzen", "acme"), { recursive: true, mode: 0o755 });
    chmodSync(join(dir, "nutzen"), 0o700);
    const err: string[] = [];
    const deps: RunDeps = { evalDir: dir, modelDir: join(dir, "models"), now: () => new Date(LINE.at), out: () => undefined, err: (line) => err.push(line), commit: () => ({ commit: LINE.commit, dirty: false }), typesafeKey: () => null, fetch: () => Promise.reject(new Error("no network in this test")) };
    expect(await main(["baseline", "set", "--scope", "acme"], deps)).toBe(65);
    expect(err).toEqual(["- error=use-dir-unsafe nutzen/acme/ must be mode 700"]);
  });
});
