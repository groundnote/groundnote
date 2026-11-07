import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { buildMatch, prefixPhrase } from "../../src/search/fts-query.js";
import { extractTerms, MAX_TERMS, MAX_TEXT_TERMS } from "../../src/search/terms.js";
import { MAX_VARIANTS, variantsFor } from "../../src/search/variants.js";

describe("extractTerms", () => {
  it("normalizes, drops short tokens and stopwords, dedupes", () => {
    expect(extractTerms({ text: "Die HAKEN, die Haken! x ＲＡＬ-9005 and the Lieferzeit" }, ["de", "en"])).toEqual([
      "haken",
      "ral",
      "9005",
      "lieferzeit",
    ]);
  });

  it("uses only the configured languages' stopwords", () => {
    expect(extractTerms({ text: "the und" }, ["de"])).toEqual(["the"]);
    expect(extractTerms({ text: "the und" }, ["en"])).toEqual(["und"]);
  });

  it("puts given terms first as phrases and caps text terms at 12, all at 20", () => {
    const text = Array.from({ length: 30 }, (_, i) => `wort${String(i)}`).join(" ");
    const fromText = extractTerms({ text }, ["de"]);
    expect(fromText).toHaveLength(MAX_TEXT_TERMS);
    const given = Array.from({ length: 15 }, (_, i) => `Begriff ${String(i)}`);
    const both = extractTerms({ text: `begriff wort0 ${text}`, terms: given }, ["de"]);
    expect(both[0]).toBe("begriff 0");
    expect(both).toHaveLength(MAX_TERMS);
    expect(both[15]).toBe("begriff");
  });
});

describe("variantsFor", () => {
  const synonyms = [["schwarz", "tiefschwarz", "RAL 9005"], ["Haken", "Hook"]];

  it("orders term, synonyms, spellings, stem and caps at 6", () => {
    expect(variantsFor("haken", synonyms, ["de", "en"])).toEqual(["haken", "hook", "hak"]);
    expect(variantsFor("ral 9005", synonyms, ["de"])).toEqual(["ral 9005", "schwarz", "tiefschwarz"]);
    expect(variantsFor("größe", [], ["de"])).toEqual(["größe", "groesse", "größ"]);
    expect(variantsFor("groesse", [], ["de"])).toEqual(["groesse", "größe", "groess"]);
    const many = [["a1", "a2", "a3", "a4", "a5", "a6", "a7"]];
    expect(variantsFor("a1", many, ["de"])).toHaveLength(MAX_VARIANTS);
  });

  it("strips the longest suffix once, keeping a stem of at least 3 characters", () => {
    expect(variantsFor("lieferzeiten", [], ["de"])).toEqual(["lieferzeiten", "lieferzeit"]);
    expect(variantsFor("ordering", [], ["en"])).toEqual(["ordering", "order"]);
    expect(variantsFor("kindern", [], ["de"])).toEqual(["kindern", "kind"]);
    expect(variantsFor("ordering", [], ["de"])).toEqual(["ordering"]);
    expect(variantsFor("rote", [], ["de"])).toEqual(["rote", "rot"]);
    expect(variantsFor("ohne", [], ["de"])).toEqual(["ohne", "ohn"]);
    expect(variantsFor("ein", [], ["de"])).toEqual(["ein"]);
  });
});

describe("fts query", () => {
  const db = new Database(":memory:");
  db.exec("CREATE VIRTUAL TABLE t USING fts5(a, tokenize = 'unicode61 remove_diacritics 2')");
  db.prepare("INSERT INTO t (a) VALUES (?)").run("schwarze Haken RAL 9005");

  it("builds quoted prefix phrases joined by OR", () => {
    expect(prefixPhrase('ral "9005')).toBe('"ral 9005"*');
    expect(prefixPhrase("*:()")).toBeNull();
    expect(buildMatch(["haken", "HAKEN", "ral 9005", '"'])).toBe('"haken"* OR "ral 9005"*');
    expect(buildMatch([])).toBeNull();
  });

  it("never produces an FTS syntax error for hostile input", () => {
    const hostile = ['"', '""', "NEAR(a b, 1)", "a* b*", "a:b", "a AND b", "(", ")", "^a", "-a", "a + b", "{a b}: c"];
    for (const input of hostile) {
      const match = buildMatch([input]);
      if (match === null) continue;
      expect(() => db.prepare("SELECT rowid FROM t WHERE t MATCH ?").all(match)).not.toThrow();
    }
    expect(db.prepare("SELECT rowid FROM t WHERE t MATCH ?").all(buildMatch(["schwarz"]))).toHaveLength(1);
  });
});
