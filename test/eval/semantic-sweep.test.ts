import { describe, expect, it } from "vitest";
import { atThreshold, metrics, type QueryResult } from "../../eval/semantic/harness.js";

function result(id: string, relevant: Record<string, number>, ranked: string[], scores: (number | null)[]): QueryResult {
  return { q: { id, category: "c", text: "t", scopes: ["s"], relevant, forbidden: [], at: "2026-11-05T12:00:00Z" }, ranked, scores, ms: 1, b: "ran", c: "ran" };
}

describe("atThreshold", () => {
  it("drops scored heads below the threshold, keeps unscored heads in place and cuts to the limit", () => {
    const r = result("q1", { r2: 1 }, ["r1", "r2", "p1", "r3"], [0.9, 0.4, null, 0.2]);
    expect(atThreshold([r], 0.5)[0]?.ranked).toEqual(["r1", "p1"]);
    expect(atThreshold([r], 0.3)[0]?.ranked).toEqual(["r1", "r2", "p1"]);
    expect(atThreshold([r], 0, 2)[0]?.ranked).toEqual(["r1", "r2"]);
  });

  it("turns a no-answer query without a kept head into one without a hit", () => {
    const answerable = result("q1", { r1: 1 }, ["r1"], [0.6]);
    const noAnswer = result("q2", {}, ["r9"], [0.45]);
    const at = (t: number) => metrics(atThreshold([answerable, noAnswer], t));
    expect(at(0.4)).toMatchObject({ hit5: 1, noAnswerWithHit: 1 });
    expect(at(0.5)).toMatchObject({ hit5: 1, noAnswerWithHit: 0 });
    expect(at(0.7)).toMatchObject({ hit5: 0, noAnswerWithHit: 0 });
  });

  it("refuses queries over several scopes, which search() interleaves", () => {
    const r = result("q1", {}, ["a1"], [0.9]);
    expect(() => atThreshold([{ ...r, q: { ...r.q, scopes: ["s", "t"] } }], 0.5)).toThrow(/one scope per query/);
  });
});
