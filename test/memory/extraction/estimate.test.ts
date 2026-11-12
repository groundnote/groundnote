import { describe, expect, it } from "vitest";
import { EXTRACTION_CHARS_PER_TOKEN, neededWithRetry, OUTPUT_TOKENS_EXPECTED, promptNeed, textNeed } from "../../../src/extraction/estimate.js";
import type { NumberedSegment } from "../../../src/extraction/segments.js";

const segment = (n: number, chars: number): NumberedSegment => ({ n, speaker: null, start_s: 0, timed: false, text: "a".repeat(chars) });

describe("the need of a job before its first call (D436)", () => {
  it("yields a fixed number for a fixed prompt: characters over EXTRACTION_CHARS_PER_TOKEN plus the expected output", () => {
    const need = promptNeed([{ system: "s".repeat(3000), user: "u".repeat(6000) }], { type: "object" });
    const schema = JSON.stringify({ type: "object" }).length;
    expect(need).toEqual({ tokens: Math.ceil((9000 + schema) / EXTRACTION_CHARS_PER_TOKEN) + OUTPUT_TOKENS_EXPECTED, largest: need.tokens, windows: 1 });
    expect(promptNeed([{ system: "s".repeat(3000), user: "u".repeat(6000) }], { type: "object" })).toEqual(need);
  });

  it("grows with the characters and counts every window, the largest once more for a retry", () => {
    const small = textNeed([segment(1, 5000)]);
    const larger = textNeed([segment(1, 9000)]);
    expect(larger.tokens).toBeGreaterThan(small.tokens);
    const two = textNeed([segment(1, 15_000), segment(2, 15_000)]);
    expect(two.windows).toBe(2);
    expect(neededWithRetry(two)).toBe(two.tokens + two.largest);
    expect(textNeed([])).toEqual({ tokens: 0, largest: 0, windows: 0 });
  });
});
