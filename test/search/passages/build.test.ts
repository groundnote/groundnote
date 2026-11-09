import { describe, expect, it } from "vitest";
import { buildPassages, passageEmbeddingText, PASSAGE_TARGET_CHARS } from "../../../src/search/passages/build.js";

describe("passages of a page (D403)", () => {
  it("one per heading section; short segments of a section join, a new path opens a new passage", () => {
    const passages = buildPassages([
      { n: 1, text: "Einkauf", heading_path: ["Einkauf"] },
      { n: 2, text: "Haken nur über den Einkauf.", heading_path: ["Einkauf"] },
      { n: 3, text: "Preise", heading_path: ["Einkauf", "Preise"] },
      { n: 4, text: "Haken: 3 Euro", heading_path: ["Einkauf", "Preise"] },
      { n: 5, text: "Ohne Überschrift." },
    ]);
    expect(passages).toEqual([
      { passage_no: 1, heading_path: ["Einkauf"], seg_from: 1, seg_to: 2, text: "Einkauf\nHaken nur über den Einkauf." },
      { passage_no: 2, heading_path: ["Einkauf", "Preise"], seg_from: 3, seg_to: 4, text: "Preise\nHaken: 3 Euro" },
      { passage_no: 3, heading_path: [], seg_from: 5, seg_to: 5, text: "Ohne Überschrift." },
    ]);
  });

  it("splits near the target at a sentence end, never across a section, and every part stays within it", () => {
    const sentence = "Das ist ein Satz mit einigen Wörtern darin. ";
    const long = sentence.repeat(60);
    const passages = buildPassages([{ n: 1, text: long, heading_path: ["A"] }, { n: 2, text: "Kurz.", heading_path: ["B"] }]);
    const a = passages.filter((p) => p.heading_path[0] === "A");
    expect(a.length).toBeGreaterThan(1);
    for (const p of a) {
      expect(p.text.length).toBeLessThanOrEqual(PASSAGE_TARGET_CHARS);
      expect(p.text.endsWith(".")).toBe(true);
    }
    expect(a.map((p) => p.text).join(" ")).toBe(long.trim());
    expect(passages.at(-1)).toMatchObject({ heading_path: ["B"], text: "Kurz." });
  });

  it("always moves on: a word longer than the target, and a surrogate pair at the cut", () => {
    expect(buildPassages([{ n: 1, text: "x".repeat(2000) }], 900).map((p) => p.text.length)).toEqual([900, 900, 200]);
    const emoji = `${"a".repeat(899)}😀${"b".repeat(10)}`;
    const parts = buildPassages([{ n: 1, text: emoji }], 900).map((p) => p.text);
    expect(parts.join("")).toBe(emoji);
    expect(parts.every((p) => !/[\uD800-\uDBFF]$/u.test(p))).toBe(true);
  });

  it("embeds title and path in front, without the title twice", () => {
    expect(passageEmbeddingText("Lieferanten", ["Lieferanten", "Preise"], "Haken: 3 Euro")).toBe("Lieferanten › Preise\nHaken: 3 Euro");
    expect(passageEmbeddingText("Wiki", [], "Text")).toBe("Wiki\nText");
  });
});
