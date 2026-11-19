import { describe, expect, it } from "vitest";
import { maxCostUsd } from "../../../src/config/memory/prices.js";
import { EXTRACTION_CHARS_PER_TOKEN, grantEstimateUsd, neededWithRetry, OUTPUT_TOKENS_EXPECTED, promptNeed, textNeed } from "../../../src/extraction/estimate.js";
import { SYSTEM_PROMPT_CHARS } from "../../../src/extraction/prompt.js";
import { WINDOW_MAX_CHARS, type NumberedSegment } from "../../../src/extraction/segments.js";

const segment = (n: number, chars: number): NumberedSegment => ({ n, speaker: null, start_s: 0, timed: false, text: "a".repeat(chars) });

describe("the need of a job before its first call (D436)", () => {
  it("yields a fixed number for a fixed prompt: characters over EXTRACTION_CHARS_PER_TOKEN plus the expected output", () => {
    const need = promptNeed([{ system: "s".repeat(3000), user: "u".repeat(6000) }], { type: "object" }, 1);
    const schema = JSON.stringify({ type: "object" }).length;
    expect(need).toEqual({ tokens: Math.ceil((9000 + schema) / EXTRACTION_CHARS_PER_TOKEN) + OUTPUT_TOKENS_EXPECTED, largest: need.tokens, windows: 1 });
    expect(promptNeed([{ system: "s".repeat(3000), user: "u".repeat(6000) }], { type: "object" }, 1)).toEqual(need);
  });

  it("grows with the characters and counts every window, the largest once more for a retry", () => {
    const small = textNeed([segment(1, 5000)], 1);
    const larger = textNeed([segment(1, 9000)], 1);
    expect(larger.tokens).toBeGreaterThan(small.tokens);
    const two = textNeed([segment(1, (WINDOW_MAX_CHARS * 3) / 4), segment(2, (WINDOW_MAX_CHARS * 3) / 4)], 1);
    expect(two.windows).toBe(2);
    expect(neededWithRetry(two)).toBe(two.tokens + two.largest);
    expect(textNeed([], 1)).toEqual({ tokens: 0, largest: 0, windows: 0 });
  });
});

describe("what the grant of a measured job is expected to cost (D446)", () => {
  const flat = { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 4 };
  const opus = { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 5 };

  it("books the expected output of every call and the retry at the output rate and the rest at the input rate", () => {
    // 2 windows and the retry: 3 × 4 000 output at 20 USD, 88 000 input at 4 USD.
    expect(grantEstimateUsd(100_000, 2, flat)).toBeCloseTo(0.592, 12);
    expect(grantEstimateUsd(100_000, 2, flat)).toBeLessThan(maxCostUsd(100_000, flat));
  });

  it("books the system prompt of every call as a cache write", () => {
    const written = 3 * Math.ceil(SYSTEM_PROMPT_CHARS / EXTRACTION_CHARS_PER_TOKEN);
    expect(grantEstimateUsd(100_000, 2, opus)).toBeCloseTo(0.592 + written * (5 - 4) / 1_000_000, 12);
  });

  it("books a grant below its output share all at the output rate", () => {
    expect(grantEstimateUsd(5_000, 2, opus)).toBeCloseTo(0.1, 12);
    expect(grantEstimateUsd(0, 0, opus)).toBe(0);
  });
});
