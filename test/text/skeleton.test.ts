import { describe, expect, it } from "vitest";
import { hasUnusualCharacter, hasMixedScript, INVISIBLE_FORMAT, INVISIBLE_FORMATS, nameSkeleton, skeleton } from "../../src/text/skeleton.js";

describe("skeleton", () => {
  it("folds look-alikes, invisible characters, umlauts and marks", () => {
    expect(skeleton("Асmе GmbH")).toBe("Acme GmbH");
    expect(skeleton("Ac­m​e")).toBe("Acme");
    expect(skeleton("Müller Café")).toBe("Mueller Cafe");
  });
});

describe("a composed look-alike", () => {
  it("in a name folds the base letter first, so the mark on it reads as on the Latin letter", () => {
    expect(nameSkeleton("\u04e6BB")).toBe("oebb");
    expect(nameSkeleton("\u0412\u04d2\u041a\u041e")).toBe("baeko");
  });

  it("folds the same way in the skeleton of the ruleset since r9, so a mark no longer hides the base letter", () => {
    expect(skeleton("\u04e6BB")).toBe("OeBB");
    expect(skeleton("\u04d0KIA")).toBe("AKIA");
    expect(skeleton("\u0386Iza")).toBe("AIza");
    expect(skeleton("\u03ac\u0453")).toBe("a\u0433");
  });
});

describe("nameSkeleton", () => {
  it.each([
    ["ИВАН", "Иван"],
    ["МОСКВА", "Москва"],
    ["Семёнов", "Семенов"],
    ["ӦВВ", "ÖBB"],
    ["ВӒКО", "BÄKO"],
    ["\u03b1\u03c2", "\u03b1\u03c3"],
    ["Acme", "\u0410\u0421\u041c\u0415"],
  ])("%s and %s are one form", (a, b) => {
    expect(nameSkeleton(a)).toBe(nameSkeleton(b));
  });

  it("the small letter of the ruleset wins where a capital says otherwise", () => {
    // `ν` reads as v, though `Ν` reads as N; `υ` as u, though `Υ` as Y.
    expect(nameSkeleton("\u039d\u03bd")).toBe("vv");
    expect(nameSkeleton("\u03a5\u03c5")).toBe("uu");
  });

  it("stays lowercase and keeps what is no letter", () => {
    expect(nameSkeleton("Müller & Söhne")).toBe("mueller & soehne");
  });
});

describe("what no letter check sees", () => {
  it.each([
    ["B\u0b66sch", "an Oriya digit zero"],
    ["B\u0e50sch", "a Thai digit zero"],
    ["G\u0966\u0966gle", "Devanagari digit zeros"],
    ["Acm\u212e", "an estimated sign"],
    ["\u237aCE", "an APL alpha"],
    ["\u20acuro", "a euro sign"],
    ["Acme\ue000", "a private use character"],
    ["Bau \u2013 Nord", "a dash, a cheap false alarm"],
    ["V\u0c02lv\u0c02", "a Telugu anusvara, which reads as o and which removing the marks would hide"],
    ["\u0d82tt\u0d82", "a Sinhala anusvara"],
    ["U\u0abe\u0abea", "a Gujarati vowel sign"],
    ["\u20dds\u20dd", "an enclosing circle"],
    ["\u022aBB", "two marks on one letter, past the umlaut"],
    ["O\u0323\u0308BB", "two marks spelled out"],
    ["T\u0170V", "a double acute, which reads as an umlaut"],
    ["\u020cBB", "a double grave"],
    ["L\u0335OT", "an overlay, which reads as a Polish l"],
    ["O\u0338l", "an overlay, which reads as a Danish o"],
  ])("%j counts: %s", (name) => {
    expect(hasUnusualCharacter(name)).toBe(true);
  });
});

describe("hasUnusualCharacter", () => {
  it.each([
    ["\ua4ee\ua4da\ua4df\ua4f0", "Lisu"],
    ["\u2c80\u2ca4\u2c98\u2c88", "Coptic"],
    ["M\u0251zd\u0251", "a Latin alpha, which no table folds"],
    ["\u1d00\u1d04\u1d0d\u1d07", "Latin small capitals"],
    ["\u0410\u0421\u041c\u0415", "Cyrillic, every letter a look-alike"],
    ["\u04e6\u0412\u0412", "Cyrillic with a mark"],
    ["\u0413\u0430\u0437\u043f\u0440\u043e\u043c", "Cyrillic"],
    ["S\u00f8ren", "a Latin letter without a Latin base"],
    ["\u6771\u4eac", "Han"],
    ["\u0410\u0441m\u0435", "mixed"],
  ])("%s is foreign: %s", (name) => {
    expect(hasUnusualCharacter(name)).toBe(true);
  });

  it.each([
    ["Acme GmbH & Co. KG", "ASCII"],
    ["Müller", "an umlaut"],
    ["Straße", "a sharp s"],
    ["Café Crème", "marks"],
    ["\uff21cme", "fullwidth Latin, which NFKC folds"],
    ["Team 7 (Nord)", "digits and punctuation"],
    ["Ac\u00adme", "something invisible"],
  ])("%s is not foreign: %s", (name) => {
    expect(hasUnusualCharacter(name)).toBe(false);
  });
});

describe("hasMixedScript", () => {
  it.each([
    ["Асmе", "two scripts inside a word"],
    ["Асmе GmbH", "two scripts inside a word, a Latin word beside it"],
    ["Асе GmbH", "a Cyrillic word beside a Latin word"],
    ["Αcme", "Greek and Latin"],
    ["Ꭺcme", "Cherokee and Latin"],
    ["Աcme", "Armenian and Latin"],
    ["A​сme", "split by a zero-width space"],
    ["Ａсme", "fullwidth Latin, which NFKC folds"],
  ])("%s is mixed: %s", (name) => {
    expect(hasMixedScript(name)).toBe(true);
  });

  it.each([
    ["Müller", "Latin with an umlaut"],
    ["Acme GmbH & Co. KG", "Latin"],
    ["Иван", "Cyrillic only"],
    ["Асе", "Cyrillic only, every letter a look-alike"],
    ["ΑΘΗΝΑ", "Greek only"],
    ["Team 7 (Nord)", "digits and punctuation take no side"],
    ["東京 Acme", "a script without look-alikes beside Latin"],
    ["Acme ҂", "a Cyrillic sign that is no letter"],
    ["", "nothing"],
  ])("%s is not mixed: %s", (name) => {
    expect(hasMixedScript(name)).toBe(false);
  });
});

describe("INVISIBLE_FORMAT", () => {
  const hex = (ch: string): string => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}`;

  it.each(["\u00ad", "\u061c", "\u180e", "\u200b", "\u200f", "\u202a", "\u202e", "\u2060", "\u2064", "\u2066", "\u2069", "\u206a", "\u206f", "\ufeff", "\ufff9", "\ufffb", "\u{e0001}", "\u{e0041}"].map((ch) => [hex(ch), ch]))("%s is one", (_, ch) => {
    expect(INVISIBLE_FORMAT.test(`a${ch}b`)).toBe(true);
  });

  it.each(["\u034f", "\u115f", "\u17b4", "\u3164", "\uffa0", "\ufff0", "\u{e0002}"].map((ch) => [hex(ch), ch]))("the default-ignorable %s is one", (_, ch) => {
    expect(INVISIBLE_FORMAT.test(`Ac${ch}me`)).toBe(true);
  });

  it.each(["\u200a", "\u2010", "\u2029", "\u202f", "\ufefe", "\ufe0f", "\u{e0100}"].map((ch) => [hex(ch), ch]))("the neighbour %s is none", (_, ch) => {
    expect(INVISIBLE_FORMAT.test(`a${ch}b`)).toBe(false);
  });

  it("holds no state between tests, and the global form removes every one", () => {
    for (let i = 0; i < 3; i += 1) expect(INVISIBLE_FORMAT.test("\u200b")).toBe(true);
    expect("\u202eA\u200bc\ufeffme\u2069".replace(INVISIBLE_FORMATS, "")).toBe("Acme");
  });
});
