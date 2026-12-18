import { describe, expect, it } from "vitest";
import { compareUse, type Measured } from "../../../src/quality/nutzen/compare.js";

const f = (numerator: number, denominator: number) => ({ numerator, denominator });

const BASE: Measured = {
  cases_sha256: "a".repeat(64),
  kept_sha256: "d".repeat(64),
  frozen_sha256: "b".repeat(64),
  stages: "ab",
  model: "granite-embedding-97m-multilingual-r2",
  jev_model: null,
  metrics: { top1: f(20, 30), top5: f(26, 30), quote_fidelity: f(120, 120), false_hits: f(1, 8) },
  top5_hits: ["gu-fixture-01", "gu-fixture-02", "gu-fixture-03"],
  unconfirmed_wrong: null,
};

const run = (metrics: Partial<Measured["metrics"]>, top5_hits = BASE.top5_hits): Measured => ({ ...BASE, metrics: { ...BASE.metrics, ...metrics }, top5_hits });

describe("compareUse (SCHNITT §3.2)", () => {
  it("equal numbers are ok, and nothing changed", () => {
    expect(compareUse(BASE, run({}))).toEqual({ verdict: "ok", loud: [], drift: [], changed: { lost: [], won: [] }, wrong: "none" });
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
    ["other cases measured (a bestand list left others out, review R1)", { ...BASE, kept_sha256: "e".repeat(64) }],
    ["a baseline set before the cases measured were kept", { ...BASE, kept_sha256: null }],
  ])("%s: no-baseline, never adopted", (_name, baseline) => {
    expect(compareUse(baseline, run({ top1: f(5, 30) }))).toEqual({ verdict: "no-baseline", loud: [], drift: [], changed: { lost: [], won: [] }, wrong: "none" });
  });

  it("a run with stage c compares only against a baseline of the same JEV model (V-29)", () => {
    const abc = (jev: string): Measured => ({ ...BASE, stages: "abc", jev_model: jev });
    expect(compareUse(abc("jev-1.14.0"), abc("jev-1.16.0")).verdict).toBe("no-baseline");
    expect(compareUse(abc("jev-1.16.0"), abc("jev-1.16.0")).verdict).toBe("ok");
  });

  it("a baseline set before V5 has no default request: its drop alarms nothing until a new baseline set (§17.8)", () => {
    expect(compareUse(BASE, run({ default_top1: f(0, 30), default_top5: f(0, 30) })).verdict).toBe("ok");
    const v5 = { ...BASE, metrics: { ...BASE.metrics, default_top1: f(10, 30), default_top5: f(15, 30) } };
    expect(compareUse(v5, { ...v5, metrics: { ...v5.metrics, default_top1: f(9, 30) } })).toMatchObject({ verdict: "drift", drift: ["default_top1"] });
    expect(compareUse(v5, { ...v5, metrics: { ...v5.metrics, default_top5: f(13, 30) } })).toMatchObject({ verdict: "loud", loud: ["default_top5"] });
  });

  describe("unconfirmed_wrong (§17.8)", () => {
    const judged = (numerator: number, denominator: number): Measured => ({ ...BASE, unconfirmed_wrong: f(numerator, denominator) });

    it("has no basis below 20 judged heads, in the run or in the baseline, nor without a baseline", () => {
      expect(compareUse(judged(0, 25), judged(19, 19))).toMatchObject({ verdict: "ok", wrong: "none" });
      expect(compareUse(judged(0, 19), judged(20, 20))).toMatchObject({ verdict: "ok", wrong: "none" });
      expect(compareUse(null, judged(20, 20))).toMatchObject({ verdict: "no-baseline", wrong: "none" });
    });

    it("compares the share with the baseline's, in heads: one more wrong is drift, two loud, apart from the case verdict", () => {
      expect(compareUse(judged(5, 20), judged(5, 20))).toMatchObject({ verdict: "ok", wrong: "ok" });
      expect(compareUse(judged(5, 20), judged(11, 40))).toMatchObject({ verdict: "ok", wrong: "drift", drift: [] });
      expect(compareUse(judged(5, 20), judged(12, 40))).toMatchObject({ verdict: "ok", wrong: "loud", loud: [] });
      expect(compareUse(judged(5, 20), judged(3, 40))).toMatchObject({ verdict: "ok", wrong: "ok" });
    });

    it("reads across frozen copies, since the verdicts come from a later copy; the case verdict stays no-baseline (R1 of the V5 review)", () => {
      const later = { ...judged(20, 20), frozen_sha256: "c".repeat(64), metrics: { ...BASE.metrics, top1: f(0, 30) } };
      expect(compareUse(judged(0, 20), later)).toEqual({ verdict: "no-baseline", loud: [], drift: [], changed: { lost: [], won: [] }, wrong: "loud" });
      expect(compareUse(judged(0, 20), { ...later, unconfirmed_wrong: f(1, 20) })).toMatchObject({ verdict: "no-baseline", wrong: "drift" });
      expect(compareUse(judged(0, 20), { ...later, unconfirmed_wrong: f(0, 20) })).toMatchObject({ verdict: "no-baseline", wrong: "ok" });
    });
  });

  it("better numbers never move the baseline", () => {
    const baseline = structuredClone(BASE);
    expect(compareUse(baseline, run({ top1: f(30, 30), top5: f(30, 30), false_hits: f(0, 8) })).verdict).toBe("ok");
    expect(baseline).toEqual(BASE);
  });
});
