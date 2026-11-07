import { describe, expect, it } from "vitest";
import { fitAnswer } from "../../../src/knowledge/read.js";

const cut = (v: { head: string; items: string[] }, perList: number) => ({ head: v.head, items: v.items.slice(0, perList) });
const size = (v: { head: string; items: string[] }) => JSON.stringify(v).length;

describe("fitAnswer keeps MCP_ANSWER_MAX_CHARS as a hard cap", () => {
  it("halves the lists until the answer fits", () => {
    const value = { head: "h", items: Array.from({ length: 100 }, (_, i) => `item-${String(i)}`) };
    const fitted = fitAnswer(value, cut, size, 200);
    expect(fitted).not.toBeNull();
    expect(size(fitted ?? value)).toBeLessThanOrEqual(200);
  });

  it("answers null when even empty lists stay over the cap, never an answer above it", () => {
    expect(fitAnswer({ head: "x".repeat(500), items: ["a"] }, cut, size, 200)).toBeNull();
  });
});
