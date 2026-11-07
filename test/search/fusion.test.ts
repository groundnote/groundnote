import { describe, expect, it } from "vitest";
import { rrf, RRF_K } from "../../src/search/fusion.js";

describe("rrf", () => {
  it("sums 1 / (60 + rank) over the lists that contain the key", () => {
    expect(RRF_K).toBe(60);
    const scores = rrf([
      ["a", "both"],
      ["both", "b"],
    ]);
    expect(scores.get("a")).toBe(1 / 61);
    expect(scores.get("both")).toBe(1 / 62 + 1 / 61);
    expect(scores.get("b")).toBe(1 / 62);
    expect(scores.size).toBe(3);
  });

  it("ranks a key found by both lists above keys found by one", () => {
    const scores = rrf([[1, 2, 3], [3]]);
    const order = [...scores].sort((x, y) => y[1] - x[1]).map(([k]) => k);
    expect(order).toEqual([3, 1, 2]);
  });

  it("counts a repeat in one list once and takes a custom k", () => {
    expect(rrf([["x", "x"]]).get("x")).toBe(1 / 61);
    expect(rrf([["x"]], 1).get("x")).toBe(1 / 2);
    expect(rrf([]).size).toBe(0);
  });

  it("keeps six decimals distinct for neighbouring ranks of rank.rrf", () => {
    const scores = rrf([Array.from({ length: 200 }, (_, i) => i)]);
    const rounded = [...scores.values()].map((s) => Number(s.toFixed(6)));
    expect(new Set(rounded).size).toBe(200);
    expect(rounded[0]).toBe(0.016393);
  });
});
