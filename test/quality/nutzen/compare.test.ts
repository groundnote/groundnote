import { describe, expect, it } from "vitest";
import { compareUse, type Measured } from "../../../src/quality/nutzen/compare.js";

const f = (numerator: number, denominator: number) => ({ numerator, denominator });

const BASE: Measured = {
  cases_sha256: "a".repeat(64),
  frozen_sha256: "b".repeat(64),
  stages: "ab",
  model: "granite-embedding-97m-multilingual-r2",
  metrics: { top1: f(20, 30), top5: f(26, 30), quote_fidelity: f(120, 120), false_hits: f(1, 8) },
  top5_hits: ["gu-fixture-01", "gu-fixture-02", "gu-fixture-03"],
};

const run = (metrics: Partial<Measured["metrics"]>, top5_hits = BASE.top5_hits): Measured => ({ ...BASE, metrics: { ...BASE.metrics, ...metrics }, top5_hits });

describe("compareUse (SCHNITT §3.2)", () => {
  it("equal numbers are ok, and nothing changed", () => {
    expect(compareUse(BASE, run({}))).toEqual({ verdict: "ok", loud: [], drift: [], changed: { lost: [], won: [] } });
  });

  it.each([
    ["top1", { top1: f(19, 30) }, "drift"],
    ["top1", { top1: f(18, 30) }, "loud"],
    ["top5", { top5: f(25, 30) }, "drift"],
    ["top5", { top5: f(24, 30) }, "loud"],
    ["false_hits", { false_hits: f(2, 8) }, "drift"],
    ["false_hits", { false_hits: f(3, 8) }, "loud"],
    ["quote_fidelity", { quote_fidelity: f(119, 120) }, "loud"],
    ["quote_fidelity", { quote_fidelity: f(124, 125) }, "loud"],
  ] as const)("%s moved by %o is %s", (metric, metrics, verdict) => {
    const result = compareUse(BASE, run(metrics));
    expect(result.verdict).toBe(verdict);
    expect(verdict === "loud" ? result.loud : result.drift).toEqual([metric]);
  });

  it("more faithful heads in a larger denominator are no loss", () => {
    expect(compareUse(BASE, run({ quote_fidelity: f(130, 130) })).verdict).toBe("ok");
  });

  it("loud beats drift when both happen", () => {
    expect(compareUse(BASE, run({ top1: f(19, 30), top5: f(24, 30) }))).toMatchObject({ verdict: "loud", loud: ["top5"], drift: ["top1"] });
  });

  it("names the cases that lost or won a top-5 hit", () => {
    const result = compareUse(BASE, run({ top5: f(26, 30) }, ["gu-fixture-01", "gu-fixture-03", "gu-fixture-04"]));
    expect(result.changed).toEqual({ lost: ["gu-fixture-02"], won: ["gu-fixture-04"] });
  });

  it.each([
    ["no baseline", null],
    ["other cases", { ...BASE, cases_sha256: "c".repeat(64) }],
    ["another frozen copy", { ...BASE, frozen_sha256: "c".repeat(64) }],
    ["another model", { ...BASE, model: "granite-embedding-311m-multilingual-r2" }],
    ["other stages", { ...BASE, stages: "a" as const, model: null }],
  ])("%s: no-baseline, never adopted", (_name, baseline) => {
    expect(compareUse(baseline, run({ top1: f(5, 30) }))).toEqual({ verdict: "no-baseline", loud: [], drift: [], changed: { lost: [], won: [] } });
  });

  it("better numbers never move the baseline", () => {
    const baseline = structuredClone(BASE);
    expect(compareUse(baseline, run({ top1: f(30, 30), top5: f(30, 30), false_hits: f(0, 8) })).verdict).toBe("ok");
    expect(baseline).toEqual(BASE);
  });
});
