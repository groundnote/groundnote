import { describe, expect, it } from "vitest";
import { oneOffAnchor } from "../../../src/decision/policy/one-off.js";
import { superlinearShapes } from "../../support/linear.js";

/** The CPU time of the anchor for growing text, against a fixed ratio: runs in `timed` (vitest.config.ts). */

describe("oneOffAnchor: a near time anchor in a rule or note", () => {
  it("stays linear on long runs of the parts its patterns are built from", () => {
    const shapes = ["am ", "jeden ", " ", "1.", "12.", "ab ", "morgen", "2026-03-", "diese ", "12 "].map((unit) => ({
      name: JSON.stringify(unit),
      of: (chars: number) => unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars),
    }));
    expect(superlinearShapes((text) => oneOffAnchor("rule", text), shapes, 50_000)).toEqual([]);
  }, 300_000);
});
