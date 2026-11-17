import { describe, expect, it } from "vitest";
import { normalizeQuote } from "../../../src/domain/quote-check.js";
import { hits, hitsAny } from "../../../src/quality/nutzen/match.js";

const MAIL = "mail:<gu-fixture-hooks@example.org>";
const CITED = "Bei den schwarzen Haken erst die Lieferzeit abfragen";
const expected = (quote = CITED, id = MAIL) => ({ quote, source: { id } });

describe("the hit rule of the use watch (SCHNITT §2.1)", () => {
  it("a stored quote that holds the cited sentence hits, however long", () => {
    const long = `Kurz zur Info vorab. ${CITED}, sonst warten die Kunden wochenlang auf ihre Bestellung und rufen dauernd an.`;
    expect(hits({ id: MAIL, quote: long }, expected())).toBe(true);
  });

  it("a stored quote held by the cited sentence hits when it is at least half as long", () => {
    expect(hits({ id: MAIL, quote: "schwarzen Haken erst die Lieferzeit abfragen" }, expected())).toBe(true);
    expect(hits({ id: MAIL, quote: "die Lieferzeit" }, expected())).toBe(false);
  });

  it("the half-length bound is inclusive: exactly half hits, one character less misses", () => {
    const half = "st die Lieferzeit abfragen";
    const less = "t die Lieferzeit abfragen";
    expect(normalizeQuote(half).length * 2).toBe(normalizeQuote(CITED).length);
    expect(normalizeQuote(less).length * 2).toBe(normalizeQuote(CITED).length - 2);
    expect(hits({ id: MAIL, quote: half }, expected())).toBe(true);
    expect(hits({ id: MAIL, quote: less }, expected())).toBe(false);
  });

  it("the same wording from another source is a miss", () => {
    expect(hits({ id: "mail:<gu-fixture-other@example.org>", quote: CITED }, expected())).toBe(false);
  });

  it("another source is a miss in both directions of containment", () => {
    const other = "mail:<gu-fixture-other@example.org>";
    expect(hits({ id: other, quote: `Kurz vorab. ${CITED}, sonst warten alle.` }, expected())).toBe(false);
    expect(hits({ id: other, quote: "schwarzen Haken erst die Lieferzeit abfragen" }, expected())).toBe(false);
    expect(hits({ id: "jamie:gu-fixture-hooks", quote: CITED }, expected(CITED, "mail:<gu-fixture-hooks@example.org>"))).toBe(false);
  });

  it("reads both sides normalised: case, punctuation, whitespace, mail markers, a hyphen at a line end", () => {
    expect(hits({ id: MAIL, quote: "BEI den  schwarzen\nHaken, erst die Lieferzeit abfragen!" }, expected())).toBe(true);
    expect(hits({ id: MAIL, quote: "> Bei den schwarzen Haken\n> erst die Lieferzeit abfragen" }, expected())).toBe(true);
    expect(hits({ id: MAIL, quote: "Bei den schwarzen Haken erst die Liefer-\nzeit abfragen" }, expected())).toBe(true);
  });

  it("an empty stored quote never hits", () => {
    expect(hits({ id: MAIL, quote: " ... " }, expected())).toBe(false);
  });

  it("kind is not part of the rule: any of several expected statements counts", () => {
    const other = expected("Die Lieferung kommt immer dienstags am Vormittag", "jamie:gu-fixture-weekly");
    expect(hitsAny({ id: "jamie:gu-fixture-weekly", quote: "die Lieferung kommt immer dienstags am Vormittag" }, [expected(), other])).toBe(true);
    expect(hitsAny({ id: MAIL, quote: "nichts davon" }, [expected(), other])).toBe(false);
  });
});
