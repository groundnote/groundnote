import { describe, expect, it } from "vitest";
import { auc, bestCut, cutAt, type Scored } from "../../eval/prefilter/metrics.js";

const items: Scored[] = [
  { label: 1, score: 0.9 },
  { label: 1, score: 0.8 },
  { label: 1, score: 0.3 },
  { label: 0, score: 0.2 },
  { label: 0, score: 0.1 },
  { label: 0, score: 0.4 },
];

describe("pre-filter measure", () => {
  it("counts kept useful mails and saved extractions below a threshold", () => {
    expect(cutAt(items, 0.25)).toEqual({ threshold: 0.25, usefulKept: 1, usefulLost: 0, emptyCaught: 2, saved: 2 / 6 });
    expect(cutAt(items, 0.5)).toMatchObject({ usefulKept: 2 / 3, usefulLost: 1, emptyCaught: 3, saved: 4 / 6 });
  });

  it("picks the largest threshold that still keeps the asked share of useful mails", () => {
    expect(bestCut(items, 0.98)).toMatchObject({ threshold: 0.3, usefulLost: 0, emptyCaught: 2 });
    expect(bestCut(items, 0.6)).toMatchObject({ threshold: 0.8, usefulLost: 1 });
  });

  it("ranks useful above empty mails with ties counted half", () => {
    expect(auc(items)).toBeCloseTo(8 / 9, 6);
    expect(auc([{ label: 1, score: 0.5 }, { label: 0, score: 0.5 }])).toBe(0.5);
    expect(auc([{ label: 1, score: 0.5 }])).toBeNaN();
  });
});
