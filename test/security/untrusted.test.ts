import { describe, expect, it } from "vitest";
import {
  isInvisible,
  neutralize,
  newBoundary,
  parseRendered,
  renderForModel,
  splitSentences,
  untrustedUnits,
} from "../../src/security/untrusted.js";

const cp = (n: number): string => String.fromCodePoint(n);
const OPEN = cp(0x27ea);
const CLOSE = cp(0x27eb);
const RETURN = cp(0x23ce);
const B = "0123456789abcdef01234567";

describe("isInvisible", () => {
  // Independent oracle: characters known from invisible-text and smuggling attacks.
  it.each([
    [0x00, "NUL"], [0x0d, "carriage return"], [0x1b, "escape"], [0x85, "next line"], [0xad, "soft hyphen"],
    [0x34f, "combining grapheme joiner"], [0x61c, "Arabic letter mark"], [0x115f, "Hangul choseong filler"],
    [0x180b, "Mongolian free variation selector"], [0x180e, "Mongolian vowel separator"], [0x200b, "zero width space"],
    [0x200d, "zero width joiner"], [0x202e, "right-to-left override"], [0x2028, "line separator"],
    [0x2029, "paragraph separator"], [0x2066, "left-to-right isolate"], [0x2064, "invisible plus"],
    [0x3164, "Hangul filler"], [0xfe0f, "variation selector 16"], [0xfeff, "BOM"], [0xffa0, "halfwidth Hangul filler"],
    [0x1d173, "musical symbol begin beam"], [0xe0041, "tag latin capital A"], [0xe0100, "variation selector 17"],
  ])("flags U+%s (%s)", (n) => {
    expect(isInvisible(n)).toBe(true);
  });

  it.each([0x09, 0x0a, 0x20, 0x41, 0xe4, 0xdf, 0x2010, 0x20ac, 0x27ea, 0x4e2d, 0x1f600])("leaves %i visible", (n) => {
    expect(isInvisible(n)).toBe(false);
  });
});

describe("neutralize", () => {
  it("labels hidden characters with padded upper-case code points", () => {
    expect(neutralize(`a${cp(0x200b)}b${cp(0x01)}c`)).toEqual({ text: "a[U+200B]b[U+0001]c", revealed: ["U+200B", "U+0001"] });
  });

  it("labels supplementary-plane tags", () => {
    expect(neutralize(`x${cp(0xe0041)}`)).toEqual({ text: "x[U+E0041]", revealed: ["U+E0041"] });
  });

  it("replaces the framing brackets", () => {
    expect(neutralize(`${OPEN}gn:x${CLOSE}`).text).toBe("[U+27EA]gn:x[U+27EB]");
  });

  it("normalizes to NFC and keeps tab and newline", () => {
    expect(neutralize(`e${cp(0x301)}\tz\n`).text).toBe(`${cp(0xe9)}\tz\n`);
    expect(neutralize("plain").revealed).toEqual([]);
  });

  it("folds a run of three or more equal hidden characters on request and reveals each of them", () => {
    const text = `a${cp(0x34f).repeat(12)}b${cp(0xad).repeat(3)}c${cp(0x200b).repeat(2)}d${cp(0x200b)}${cp(0x200c)}${cp(0x200b)}e`;
    const folded = neutralize(text, { foldRuns: true });
    expect(folded.text).toBe("a[U+034F×12]b[U+00AD×3]c[U+200B][U+200B]d[U+200B][U+200C][U+200B]e");
    expect(folded.revealed).toEqual(neutralize(text).revealed);
    expect(folded.revealed).toHaveLength(20);
  });

  it("writes every hidden character on its own without the option, as before", () => {
    const text = `a${cp(0x34f).repeat(4)}b`;
    expect(neutralize(text).text).toBe(`a${"[U+034F]".repeat(4)}b`);
    expect(neutralize(text, { foldRuns: false }).text).toBe(neutralize(text).text);
  });

  it("folds a run whose characters stand apart by whitespace, and never a run with mixed gaps", () => {
    const x = cp(0x34f);
    const shy = cp(0xad);
    expect(neutralize(`a ${x}  ${x}  ${x}\n${x}\t${x} b`, { foldRuns: true }).text).toBe("a [U+034F×5 spaced] b");
    expect(neutralize(`${shy} ${shy} ${shy}\n\n${shy} ${shy}`, { foldRuns: true }).text).toBe("[U+00AD×5 spaced]");
    expect(neutralize(`${x}${x}${x} ${x} ${x}`, { foldRuns: true }).text).toBe("[U+034F×3] [U+034F] [U+034F]");
    expect(neutralize(`${x} ${x} a`, { foldRuns: true }).text).toBe("[U+034F] [U+034F] a");
    expect(neutralize(`${x} ${x} ${x}`).text).toBe("[U+034F] [U+034F] [U+034F]");
  });

  it("does not fold the framing brackets, which are visible", () => {
    expect(neutralize(OPEN.repeat(3), { foldRuns: true }).text).toBe("[U+27EA][U+27EA][U+27EA]");
  });
});

describe("splitSentences", () => {
  it("splits after sentence punctuation and on blank lines, trims, drops empty", () => {
    expect(splitSentences("  One. Two!  Three?\tFour… Five\n\nSix\nseven  ")).toEqual(["One.", "Two!", "Three?", "Four…", "Five", "Six\nseven"]);
  });

  it("does not split inside a word or on a single space without punctuation", () => {
    expect(splitSentences("v1.2 is fine and so is this")).toEqual(["v1.2 is fine and so is this"]);
    expect(splitSentences("a.  b")).toEqual(["a.", "b"]);
  });

  it("returns nothing for whitespace", () => {
    expect(splitSentences(" \n\n \t")).toEqual([]);
  });

  it("attaches the source to every sentence", () => {
    expect(untrustedUnits("A. B.", "mail:<x@example.org>")).toEqual([
      { text: "A.", provenance: { kind: "untrusted", source: "mail:<x@example.org>" } },
      { text: "B.", provenance: { kind: "untrusted", source: "mail:<x@example.org>" } },
    ]);
  });
});

describe("renderForModel", () => {
  it("renders each provenance kind exactly", () => {
    const out = renderForModel(
      [
        { text: "Rule from 2026-03-12.", provenance: { kind: "groundnote" } },
        { text: "Check delivery time.", provenance: { kind: "human-confirmed", ref: "rule/sales-0001@2" } },
        { text: "We always ask first.", provenance: { kind: "untrusted", source: "jamie:abc" } },
      ],
      B,
    );
    expect(out).toBe(
      [
        "Rule from 2026-03-12.",
        `${OPEN}gn:${B} confirmed ref=rule/sales-0001@2${CLOSE}Check delivery time.${OPEN}/gn:${B}${CLOSE}`,
        `${OPEN}gn:${B} untrusted source=jamie:abc${CLOSE}We always ask first.${OPEN}/gn:${B}${CLOSE}`,
      ].join("\n"),
    );
  });

  it("folds runs of hidden characters only when asked, inside a block that still parses", () => {
    const units = [{ text: `Vorschau${cp(0x34f).repeat(12)} Text`, provenance: { kind: "untrusted", source: "src" } } as const];
    expect(renderForModel(units, B)).toBe(`${OPEN}gn:${B} untrusted source=src${CLOSE}Vorschau${"[U+034F]".repeat(12)} Text${OPEN}/gn:${B}${CLOSE}`);
    const folded = renderForModel(units, B, { foldRuns: true });
    expect(parseRendered(folded, B)).toEqual([{ kind: "untrusted", text: "Vorschau[U+034F×12] Text" }]);
  });

  it("keeps newlines in server text but folds them inside blocks", () => {
    const out = renderForModel(
      [
        { text: "a\nb", provenance: { kind: "groundnote" } },
        { text: "c\nd", provenance: { kind: "untrusted", source: "s" } },
        { text: "e\nf", provenance: { kind: "human-confirmed", ref: "r" } },
      ],
      B,
    );
    expect(out.split("\n")).toHaveLength(4);
    expect(out).toContain(`c ${RETURN} d`);
    expect(out).toContain(`e ${RETURN} f`);
  });

  it("quotes a source attribute that is not a plain reference", () => {
    const out = renderForModel([{ text: "x", provenance: { kind: "untrusted", source: `a b${CLOSE}` } }], B);
    expect(out.startsWith(`${OPEN}gn:${B} untrusted source="a b[U+27EB]"${CLOSE}`)).toBe(true);
  });

  it("accepts a plain reference of maximum length and quotes a longer one", () => {
    const ok = "a".repeat(300);
    expect(renderForModel([{ text: "x", provenance: { kind: "untrusted", source: ok } }], B)).toContain(`source=${ok}${CLOSE}`);
    const long = "a".repeat(301);
    expect(renderForModel([{ text: "x", provenance: { kind: "untrusted", source: long } }], B)).toContain(`source="${long}"`);
  });

  it.each(["", "0123456789abcde", "0123456789ABCDEF", "x0123456789abcdef", "0123456789abcdefx"])("rejects boundary %j", (b) => {
    expect(() => renderForModel([], b)).toThrow("boundary must be at least 16 lowercase hex characters");
  });

  it("accepts a 16-character boundary and creates 24-character ones", () => {
    expect(renderForModel([], "0123456789abcdef")).toBe("");
    expect(newBoundary()).toMatch(/^[0-9a-f]{24}$/);
    expect(newBoundary()).not.toBe(newBoundary());
  });
});

describe("parseRendered", () => {
  it("returns blocks with their kind and text", () => {
    const out = renderForModel(
      [
        { text: "s", provenance: { kind: "groundnote" } },
        { text: "c", provenance: { kind: "human-confirmed", ref: "r" } },
        { text: "u", provenance: { kind: "untrusted", source: "q" } },
      ],
      B,
    );
    expect(parseRendered(out, B)).toEqual([
      { kind: "plain", text: "s" },
      { kind: "confirmed", text: "c" },
      { kind: "untrusted", text: "u" },
    ]);
  });

  it("rejects a block that is not closed, or closed twice", () => {
    expect(() => parseRendered(`${OPEN}gn:${B} untrusted source=q${CLOSE}text`, B)).toThrow("block not closed exactly once at its end");
    const close = `${OPEN}/gn:${B}${CLOSE}`;
    expect(() => parseRendered(`${OPEN}gn:${B} untrusted source=q${CLOSE}a${close}b${close}`, B)).toThrow();
  });

  it("treats a block of another boundary as plain text", () => {
    const other = "fedcba9876543210fedcba98";
    const out = renderForModel([{ text: "u", provenance: { kind: "untrusted", source: "q" } }], other);
    expect(parseRendered(out, B)).toEqual([{ kind: "plain", text: out }]);
  });
});
