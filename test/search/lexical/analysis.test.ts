import { describe, expect, it } from "vitest";
import { codeTokens, numberUnitTokens, specialTokens } from "../../../src/search/lexical/codes.js";
import { decompound } from "../../../src/search/lexical/decompound.js";
import { corrections, editDistance } from "../../../src/search/lexical/fuzzy.js";
import { stems } from "../../../src/search/lexical/stem.js";
import { SynonymTable } from "../../../src/search/lexical/synonyms.js";
import { fold, hyphenJoins, umlautTranscriptionVariant, words } from "../../../src/search/lexical/text.js";

describe("text", () => {
  it("folds diacritics and ß like the index", () => {
    expect(fold("Wärmepumpe Straße ÖL")).toBe("warmepumpe strasse ol");
  });

  it("splits like the contract and marks nouns inside a sentence", () => {
    const ws = words("Die Wärmepumpe ist laut. Bitte prüfen!");
    expect(ws.map((w) => w.lower)).toEqual(["die", "wärmepumpe", "ist", "laut", "bitte", "prüfen"]);
    expect(ws.map((w) => w.capitalized)).toEqual([false, true, false, false, false, false]);
  });

  it("joins hyphenated compounds", () => {
    expect(hyphenJoins("Wärmepumpen-Angebot und PV-Anlage")).toEqual(["warmepumpenangebot", "pvanlage"]);
  });

  it("maps ae/oe/ue spellings only after consonants", () => {
    expect(umlautTranscriptionVariant("waermepumpe")).toBe("warmepumpe");
    expect(umlautTranscriptionVariant("zaehlerschrank")).toBe("zahlerschrank");
    expect(umlautTranscriptionVariant("feuer")).toBeNull();
    expect(umlautTranscriptionVariant("queue")).toBeNull();
    expect(umlautTranscriptionVariant("neue")).toBeNull();
  });
});

describe("codes, numbers, units", () => {
  it("canonicalizes codes in every spelling", () => {
    for (const t of ["RAL 9005", "RAL-9005", "ral9005", "RAL9005"]) expect(codeTokens(t)).toEqual(["ral9005"]);
    expect(codeTokens("VDE 0100-410")).toEqual(["vde0100410"]);
    expect(codeTokens("DIN EN 1838")).toEqual(["din1838", "en1838"]);
    expect(codeTokens("Artikel ART-44821, WP-2207")).toEqual(["art44821", "wp2207"]);
  });

  it("does not take ordinary lower-case words for codes", () => {
    expect(codeTokens("haken 9005 und seit 2026")).toEqual([]);
  });

  it("canonicalizes numbers with units", () => {
    expect(numberUnitTokens("11 kW und 22kW")).toEqual(["11kw", "22kw"]);
    expect(numberUnitTokens("11 Kilowatt")).toEqual(["11kw"]);
    expect(numberUnitTokens("1,5 bar")).toEqual(["1p5bar"]);
    expect(numberUnitTokens("bis 4.180 €")).toEqual(["4180eur"]);
    expect(numberUnitTokens("30 % und 5 Prozent")).toEqual(["30pct", "5pct"]);
    expect(numberUnitTokens("55 °C")).toEqual(["55c"]);
    expect(numberUnitTokens("16 mm²")).toEqual(["16mm2"]);
  });

  it("deduplicates special tokens", () => {
    expect(specialTokens("RAL 9005 oder RAL9005, 11 kW")).toEqual(["ral9005", "11kw"]);
  });
});

describe("stems", () => {
  it("indexes German and English stems", () => {
    expect(stems("anträge")).toEqual(["antrag"]);
    expect(stems("pumps")).toContain("pump");
    expect(stems("leaks")).toEqual(["leak"]);
  });
});

describe("decompound", () => {
  it("splits compounds with linking elements", () => {
    expect(decompound(fold("Wärmepumpenförderantrag"))).toEqual(["warme", "pumpe", "forder", "antrag"]);
    expect(decompound(fold("Wartungsverträge"))).toEqual(["wartung", "vertrag"]);
    expect(decompound(fold("Gerüststandzeit"))).toEqual(["gerust", "stand", "zeit"]);
    expect(decompound(fold("Zählerschranktausch"))).toEqual(["zahler", "schrank", "tausch"]);
  });

  it("leaves lexicon words, short words and uncovered words alone", () => {
    expect(decompound("unterschrift")).toEqual([]);
    expect(decompound("pumpe")).toEqual([]);
    expect(decompound("quatschwort")).toEqual([]);
  });

  it("uses extra vocabulary at query time", () => {
    expect(decompound("hubmapkarte")).toEqual([]);
    expect(decompound("hubmapkarte", new Set(["hubmap"]))).toEqual(["hubmap", "karte"]);
  });

  it("never splits off a function word or prefix as a part of its own", () => {
    const vocab = new Set(["macht", "voll", "nahme", "trag", "gabe", "leiter"]);
    for (const word of ["Vollmacht", "Vollzug", "Freigabe", "Freilauf", "Einbau", "Abnahme", "Auftrag", "Ausnahme", "Aufnahme", "Nachtrag", "Vorkasse", "Halbleiter", "Mehrkosten"]) {
      expect(decompound(fold(word)), word).toEqual([]);
      expect(decompound(fold(word), vocab), `${word} with vocabulary`).toEqual([]);
    }
  });

  it("keeps a prefix glued to the word after it and splits the rest", () => {
    expect(decompound(fold("Überspannungsschutz"))).toEqual(["uberspannung", "schutz"]);
    expect(decompound(fold("Vollwärmeschutz"))).toEqual(["vollwarme", "schutz"]);
  });

  it("still splits real compounds", () => {
    expect(decompound(fold("Zählerschrank"))).toEqual(["zahler", "schrank"]);
    expect(decompound(fold("Pufferspeicher"))).toEqual(["puffer", "speicher"]);
    expect(decompound(fold("Nachweispflicht"))).toEqual(["nachweis", "pflicht"]);
  });
});

describe("fuzzy", () => {
  it("computes restricted Damerau-Levenshtein with a bound", () => {
    expect(editDistance("wallbox", "walbox", 2)).toBe(1);
    expect(editDistance("pumpe", "pmupe", 2)).toBe(1);
    expect(editDistance("abc", "xyz", 1)).toBe(2);
  });

  it("corrects by distance, then document frequency, then alphabet", () => {
    const vocab = ["wallbox", "waldbox", "walbox", "wandbox", "garage"];
    const df = (t: string): number => (t === "wallbox" ? 9 : 1);
    expect(corrections("walbox", vocab, df).map((c) => c.term)).toEqual(["wallbox", "waldbox"]);
    expect(corrections("pump", vocab, df)).toEqual([]);
  });
});

describe("synonyms", () => {
  const table = new SynonymTable([["Wärmepumpe", "heat pump"], ["Elektroauto", "E-Auto", "electric car"]]);

  it("matches inflected and multi-word members", () => {
    expect(table.expand(["die", "wärmepumpen"])).toEqual([{ matched: "wärmepumpe", expansions: ["heat pump"], positions: [1] }]);
    expect(table.expand(["my", "heat", "pumps"])).toEqual([{ matched: "heat pump", expansions: ["wärmepumpe"], positions: [1, 2] }]);
  });

  it("returns nothing for unknown words", () => {
    expect(table.expand(["garagentor"])).toEqual([]);
  });
});
