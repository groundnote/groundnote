import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { allSegments, chatContext, normalizeQuote, quoteSpan, quoteStarts, type WindowSegment } from "../../src/domain/quote-check.js";
import { quoteFound } from "./quote-evidence.js";

const segs = (...texts: string[]): WindowSegment[] => texts.map((text, i) => ({ n: i + 1, start_s: i, text }));
const LONG = "bei den schwarzen Haken erst die Lieferzeit abfragen";

const part = fc.oneof(
  fc.constantFrom("Haken", "Lieferzeit", "...", "!", " ", "\n", "“", "Σ", "ς", "ß", "İ", "ﬁ", "é", "̈", "한", "﻿", " ", "Ⅷ", "abfragen"),
  fc.string({ unit: "binary", maxLength: 12 }),
);
const segmentText = fc.array(part, { maxLength: 6 }).map((p) => p.join(" "));

describe("quoteSpan", () => {
  it("names the first and last segment the quote touches", () => {
    expect(quoteSpan(segs("Guten Morgen", LONG, "Danke"), LONG)).toEqual({ first: 2, last: 2 });
    expect(quoteSpan(segs("bei den schwarzen", "Haken erst die", "Lieferzeit abfragen", "Danke"), LONG)).toEqual({ first: 1, last: 3 });
  });

  it("ignores the order of the input, works in n order", () => {
    expect(quoteSpan([{ n: 2, start_s: 0, text: "Haken erst die Lieferzeit abfragen" }, { n: 1, start_s: 0, text: "bei den schwarzen" }], LONG)).toEqual({ first: 1, last: 2 });
  });

  it("skips punctuation-only segments, also inside the span", () => {
    expect(quoteSpan(segs("...", "bei den schwarzen", "!!!", "Haken erst die Lieferzeit abfragen", "?"), LONG)).toEqual({ first: 2, last: 4 });
    expect(quoteSpan(segs("...", "!!!"), LONG)).toBeNull();
    expect(quoteSpan([], LONG)).toBeNull();
  });

  it("counts a quote that occurs twice at its first occurrence", () => {
    expect(quoteSpan(segs("Hallo", LONG, "Pause", LONG), LONG)).toEqual({ first: 2, last: 2 });
  });

  it("refuses what the quote check refuses: too short after normalizing, or absent", () => {
    expect(quoteSpan(segs("Haken!!!!!!!!!!!!!!!!!!!!"), "Haken!!!!!!!!!!!!!!!!!!!!")).toBeNull();
    expect(quoteSpan(segs("etwas ganz anderes steht hier in der Zeile"), LONG)).toBeNull();
  });

  it("is non-null iff quoteFound is true, on a quote taken from the text", () => {
    fc.assert(
      fc.property(fc.array(segmentText, { maxLength: 6 }), fc.nat(), fc.nat(), (texts, a, b) => {
        const segments = segs(...texts);
        const joined = allSegments(segments);
        const from = joined.length === 0 ? 0 : a % joined.length;
        const quote = joined.slice(from, from + 20 + (b % 80));
        const span = quoteSpan(segments, quote);
        expect(span !== null).toBe(quoteFound(quote, { kind: "chat", segments }));
        if (span !== null) expect(span.first).toBeLessThanOrEqual(span.last);
      }),
      { numRuns: 500 },
    );
  });

  it("is non-null iff quoteFound is true, on an unrelated quote (Unicode fuzz)", () => {
    fc.assert(
      fc.property(fc.array(segmentText, { maxLength: 5 }), fc.string({ unit: "binary", maxLength: 60 }), (texts, quote) => {
        const segments = segs(...texts);
        expect(quoteSpan(segments, quote) !== null).toBe(quoteFound(quote, { kind: "chat", segments }));
      }),
      { numRuns: 500 },
    );
  });

  it("the normalized join is the same text the quote check searches", () => {
    fc.assert(
      fc.property(fc.array(segmentText, { maxLength: 6 }), (texts) => {
        const pieces = texts.map(normalizeQuote).filter((t) => t !== "");
        expect(pieces.join(" ")).toBe(normalizeQuote(texts.join(" ")));
      }),
      { numRuns: 500 },
    );
  });

  it("chatContext takes the span with five segments on each side", () => {
    const texts = Array.from({ length: 20 }, (_, i) => `Zeile ${String(i + 1)}`);
    texts[10] = LONG;
    expect(chatContext(segs(...texts), LONG).map((s) => s.n)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(chatContext(segs(LONG, "b"), LONG).map((s) => s.n)).toEqual([1, 2]);
    expect(chatContext(segs("nichts davon"), LONG)).toEqual([]);
  });
});

describe("quoteStarts", () => {
  it("names the segment each place of the quote starts in, also over a segment end and for a word cut at a line end", () => {
    expect([...quoteStarts(segs(LONG, "Pause", `Nein: ${LONG}`, "bei den schwarzen Haken", "erst die Lieferzeit abfragen"), LONG)]).toEqual([1, 3, 4]);
    expect([...quoteStarts(segs("Hallo", "bei den schwar-\nzen Haken erst die Lieferzeit abfragen", LONG), LONG)].sort()).toEqual([2, 3]);
    expect([...quoteStarts(segs(`${LONG} ${LONG}`), LONG)]).toEqual([1]);
    expect([...quoteStarts(segs("nichts davon"), LONG)]).toEqual([]);
    expect([...quoteStarts([], LONG)]).toEqual([]);
  });

  it("has a place from a segment on exactly where the quote is found in the segments from there on", () => {
    const piece = fc.constantFrom(LONG, "bei den schwarzen Haken", "erst die Lieferzeit abfragen", "bei den schwar-\nzen Haken", "...", "Pause", `${LONG}, ${LONG}`);
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }), (texts) => {
        const segments = segs(...texts);
        const starts = quoteStarts(segments, LONG);
        for (let from = 0; from <= segments.length; from++) {
          const first = quoteSpan(segments.slice(from), LONG)?.first;
          expect([...starts].some((n) => n > from)).toBe(first !== undefined);
          if (first !== undefined) expect(starts.has(first)).toBe(true);
        }
      }),
    );
  });
});
