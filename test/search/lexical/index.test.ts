import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { decompound } from "../../../src/search/lexical/decompound.js";
import { LexicalIndex, LexicalIndexMismatchError, type LexicalDoc } from "../../../src/search/lexical/index.js";
import { CONTRACT_FEATURES, DEFAULT_FEATURES, type LexicalFeatures } from "../../../src/search/lexical/options.js";
import { countCalls } from "../../support/work-counters.js";

const TODAY = "2026-11-05";

/** What splitting and stemming a word consists of. */
const TEXT_WORK = [
  [String.prototype, "slice"],
  [String.prototype, "substring"],
  [String.prototype, "charAt"],
  [String.prototype, "charCodeAt"],
  [Set.prototype, "has"],
  [Map.prototype, "get"],
] as const;

function doc(seq: number, statement: string, extra: Partial<LexicalDoc> = {}): LexicalDoc {
  return { seq, keywords: "", statement, relations: "", quote: "", status: "confirmed", validFrom: "2026-01-01", validUntil: null, ...extra };
}

const RULES: LexicalDoc[] = [
  doc(1, "Haken in RAL 9005, tiefschwarz, liefern.", { keywords: "Haken Farbe" }),
  doc(2, "Förderung für Wärmepumpen läuft über die KfW; der Antrag muss vor der Auftragsvergabe gestellt werden."),
  doc(3, "Wallbox-Anfragen: 11 kW sind beim Netzbetreiber meldepflichtig, 22 kW genehmigungspflichtig."),
  doc(4, "Zählerschrank vor jeder Wallbox-Installation prüfen."),
  doc(5, "Eine Bankverbindung nur schriftlich ändern, nie auf telefonischen Zuruf."),
  doc(6, "Roof leaks take priority: be on site within 24 hours."),
  doc(7, "Anzahlung 30 % bei Auftragserteilung.", { status: "superseded", validUntil: "2026-06-30", validFrom: "2025-01-01" }),
  doc(8, "Anzahlung 20 % bei Auftragserteilung.", { validFrom: "2026-07-01" }),
  doc(9, "Bei Luft im Heizsystem zuerst entlüften und den Anlagendruck auf 1,5 bar prüfen."),
];

function index(features: Partial<LexicalFeatures> = {}, rules = RULES): LexicalIndex {
  const db = new Database(":memory:");
  const idx = new LexicalIndex(db, { features: { ...DEFAULT_FEATURES, ...features } });
  for (const r of rules) idx.upsert(r);
  return idx;
}

function top(idx: LexicalIndex, text: string, n = 3): number[] {
  return idx.search({ text, today: TODAY }).candidates.slice(0, n).map((c) => c.seq);
}

describe("LexicalIndex", () => {
  it("contract mode finds direct matches and misses compounds", () => {
    const idx = index(CONTRACT_FEATURES);
    expect(top(idx, "Haken")[0]).toBe(1);
    expect(top(idx, "Wärmepumpenförderantrag")).toEqual([]);
  });

  it("finds compounds, codes, units and umlaut spellings with the default features", () => {
    const idx = index();
    expect(top(idx, "Wärmepumpenförderantrag")[0]).toBe(2);
    expect(top(idx, "RAL9005")[0]).toBe(1);
    expect(top(idx, "11 Kilowatt melden")[0]).toBe(3);
    expect(top(idx, "Zaehlerschrank")[0]).toBe(4);
    expect(top(idx, "1,5 bar")[0]).toBe(9);
  });

  it("does not match a prefix compound through its split parts", () => {
    const idx = index({}, [
      ...RULES,
      doc(20, "Wer den Speicher voll macht, meldet es dem Netzbetreiber."),
      doc(21, "Den Zug zur Baustelle früh buchen."),
    ]);
    expect(top(idx, "Vollmacht", 10)).not.toContain(20);
    expect(top(idx, "Vollzug", 10)).not.toContain(21);
  });

  it("corrects typos against the vocabulary", () => {
    const idx = index();
    const res = idx.search({ text: "Walbox", today: TODAY });
    expect(res.candidates.map((c) => c.seq)).toContain(3);
    expect(res.variants.walbox).toContain("wallbox");
  });

  it("expands synonyms across languages", () => {
    const idx = index();
    expect(top(idx, "Ladestation am Haus")).toContain(3);
    expect(top(idx, "Dach undicht, es tropft")[0]).toBe(6);
  });

  it("ranks the valid version above the superseded one", () => {
    const idx = index();
    const order = top(idx, "Anzahlung Auftragserteilung", 2);
    expect(order).toEqual([8, 7]);
  });

  it("treats FTS syntax in the input as text", () => {
    const idx = index();
    for (const text of ['"', 'Haken" OR "x', "NEAR(a b)", "Haken*", "statement: Haken", "a AND b", "^Haken", "(", "-"]) {
      expect(() => idx.search({ text, today: TODAY })).not.toThrow();
    }
    expect(top(idx, 'Haken" OR "Wallbox')[0]).toBeDefined();
    const res = idx.search({ text: 'x" OR "', terms: ['a"b'], today: TODAY });
    expect(res.terms).toContain("a b");
  });

  it("treats FTS syntax, empty phrases and control characters in given terms as text", () => {
    for (const features of [DEFAULT_FEATURES, CONTRACT_FEATURES]) {
      const idx = index(features);
      for (const terms of [["a b"], ["ha\u0000ken"], ['"'], ["NEAR(a b)"], ["x* OR y"], [" "], ['Haken" OR "Wallbox']]) {
        expect(() => idx.search({ terms, today: TODAY }), JSON.stringify(terms)).not.toThrow();
      }
      expect(idx.search({ terms: ["ha\u0000ken"], today: TODAY }).terms).toEqual(["ha ken"]);
    }
  });

  it("finds the sharp s in both directions in contract mode (section 7.2)", () => {
    const idx = index(CONTRACT_FEATURES, [doc(1, "Zufahrt über die Straße freihalten."), doc(2, "Hauptstrasse sperren.")]);
    expect(idx.search({ text: "Strasse", today: TODAY }).candidates.map((c) => c.seq)).toContain(1);
    expect(idx.search({ text: "Straße", today: TODAY }).candidates.map((c) => c.seq)).toContain(1);
  });

  it("keeps the contract variants (golden)", () => {
    const idx = index(CONTRACT_FEATURES);
    expect(idx.search({ text: "Zählerschränke", today: TODAY }).variants).toEqual({ "zählerschränke": ["zählerschränke", "zaehlerschraenke", "zählerschränk"] });
    expect(idx.search({ terms: ["Wallbox Installationen"], today: TODAY }).variants).toEqual({ "wallbox installationen": ["wallbox installationen", "wallbox installation"] });
  });

  it("keeps proposals out of the pool unless asked for (section 7.4)", () => {
    const idx = index({}, [doc(1, "Gartenzaun streichen.", { status: "proposed" }), doc(2, "Gartenzaun prüfen.")]);
    expect(idx.search({ text: "Gartenzaun", today: TODAY }).candidates.map((c) => c.seq)).toEqual([2]);
    expect(idx.search({ text: "Gartenzaun", today: TODAY, includeProposals: true }).candidates.map((c) => c.seq).sort()).toEqual([1, 2]);
  });

  it("reports found_via and coverage for phrases", () => {
    const idx = index();
    const head = idx.search({ terms: ["Wallbox Installation"], today: TODAY }).candidates.find((c) => c.seq === 4);
    expect(head?.foundVia).toContain("wallbox installation");
    expect(head?.coverage).toBe(1);
  });

  describe("found_via names words, not stems", () => {
    const rules = [
      ...RULES,
      doc(10, "Frames are painted matte black before delivery.", { keywords: "frame paint" }),
      doc(11, "Kupferrohre vor dem Einbau spülen."),
    ];
    const foundVia = (text: string, seq: number): string[] | undefined =>
      index({}, rules).search({ text, today: TODAY }).candidates.find((c) => c.seq === seq)?.foundVia;

    it("names the query word that matched by stem or inflection (en)", () => {
      expect(foundVia("frame", 10)).toEqual(["frame"]);
      expect(foundVia("painting frames", 10)).toEqual(["frames", "painting"]);
    });

    it("names the query word that matched by stem or inflection (de)", () => {
      expect(foundVia("Zählerschränke", 4)).toEqual(["zählerschränke"]);
      expect(foundVia("Kupferrohr", 11)).toEqual(["kupferrohr"]);
    });

    it("names a compound part as the query word spells it", () => {
      const via = foundVia("Wärmepumpenförderantrag", 2);
      expect(via).toEqual(["antrag", "förder", "wärmepumpen"]);
      expect(via).not.toContain("warmepump");
    });

    it("names the corrected word for a typo, not the typo", () => {
      expect(foundVia("Walbox", 3)).toEqual(["wallbox"]);
      expect(foundVia("Bankverbindnug", 5)).toEqual(["bankverbindung"]);
    });

    it("keeps synonym expansions as phrases (de and en)", () => {
      expect(foundVia("Ladestation", 3)).toEqual(["wallbox"]);
      expect(foundVia("Dach undicht", 6)).toEqual(["leak", "roof"]);
      expect(foundVia("schwarze Haken", 10)).toContain("black");
    });

    it("stays sorted and free of duplicates", () => {
      for (const [text, seq] of [["painting frames", 10], ["Wallbox Zählerschrank prüfen", 4], ["Wärmepumpenförderantrag", 2]] as const) {
        const via = foundVia(text, seq) ?? [];
        expect(via).toEqual([...new Set(via)].sort());
      }
    });
  });

  it("bounds compound splitting on very long words", () => {
    let lookups = 0;
    const counting = {
      has: () => {
        lookups += 1;
        return false;
      },
    };
    expect(decompound("hausbau".repeat(1000), counting)).toEqual([]);
    expect(lookups).toBe(0);
    expect(decompound("hausbau".repeat(4), counting)).not.toBeNull();
    expect(lookups).toBeGreaterThan(0);
    const work = (repeats: number): number => {
      const idx = index();
      const long = "hausbau".repeat(repeats);
      return countCalls(TEXT_WORK, () => {
        idx.search({ text: long, today: TODAY });
        idx.upsert(doc(20, `Regel ${long}`));
      });
    };
    const short = work(100);
    expect(short).toBeGreaterThan(0);
    expect(work(1000)).toBeLessThanOrEqual(short * 15);
  });

  it("refuses an index built with other features, and rebuilds it", () => {
    const db = new Database(":memory:");
    const a = new LexicalIndex(db, { features: CONTRACT_FEATURES });
    for (const r of RULES) a.upsert(r);
    expect(() => new LexicalIndex(db)).toThrow(LexicalIndexMismatchError);
    const b = new LexicalIndex(db, { features: CONTRACT_FEATURES });
    expect(b.search({ text: "Haken", today: TODAY }).candidates[0]?.seq).toBe(1);
  });

  it("returns nothing for empty or stopword-only text", () => {
    const idx = index();
    expect(idx.search({ text: "und die der", today: TODAY }).candidates).toEqual([]);
  });

  it("is deterministic and reports found_via and coverage", () => {
    const a = index().search({ text: "Wallbox Zählerschrank prüfen", today: TODAY });
    const b = index().search({ text: "Wallbox Zählerschrank prüfen", today: TODAY });
    expect(a).toEqual(b);
    const head = a.candidates[0];
    expect(head?.seq).toBe(4);
    expect(head?.foundVia).toEqual(expect.arrayContaining(["wallbox", "zählerschrank"]));
    expect(head?.coverage).toBeGreaterThan(0.9);
    expect(head?.matchedTerms).toBe(3);
  });

  it("removes rules from every sub-index", () => {
    const idx = index();
    idx.remove(1);
    expect(top(idx, "RAL 9005 Haken")).not.toContain(1);
  });

  it("re-reads the vocabulary after writes", () => {
    const idx = index();
    expect(idx.search({ text: "Gartenzaun", today: TODAY }).candidates).toEqual([]);
    idx.upsert(doc(10, "Gartenzaun nur nach Absprache mit dem Nachbarn setzen."));
    expect(top(idx, "Gartenzaun")[0]).toBe(10);
  });

  it("keeps the cached vocabulary equal to a fresh load after writes and a rollback", () => {
    const db = new Database(":memory:");
    const idx = new LexicalIndex(db);
    for (const r of RULES) idx.upsert(r);
    const probe = ["Walbox Zählerschrank", "Gartenzaun Nachbar", "Anzahlung", "Strasse Gartenzaun"];
    probe.forEach((text) => idx.search({ text, today: TODAY }));
    idx.upsert(doc(10, "Gartenzaun nur nach Absprache mit dem Nachbarn an der Straße setzen."));
    idx.remove(4);
    expect(() => {
      db.transaction(() => {
        idx.upsert(doc(11, "Walbox-Testregel, die zurückgerollt wird."));
        throw new Error("rollback");
      })();
    }).toThrow("rollback");
    const fresh = new LexicalIndex(db);
    for (const text of probe) expect(idx.search({ text, today: TODAY })).toEqual(fresh.search({ text, today: TODAY }));
  });

  it("does not keep counts read inside a transaction that rolls back", () => {
    const db = new Database(":memory:");
    const idx = new LexicalIndex(db);
    for (const r of RULES) idx.upsert(r);
    idx.search({ text: "Walbox", today: TODAY });
    expect(() => {
      db.transaction(() => {
        idx.upsert(doc(11, "Gartenzaun an der Wallbox, wird zurückgerollt."));
        idx.search({ text: "Gartenzaun", today: TODAY });
        throw new Error("rollback");
      })();
    }).toThrow("rollback");
    const fresh = new LexicalIndex(db);
    for (const text of ["Walbox Gartenzaun", "Gartenzaun", "Gartenzaum"]) {
      expect(idx.search({ text, today: TODAY })).toEqual(fresh.search({ text, today: TODAY }));
    }
  });

  it("takes key terms from long texts instead of the first twelve words", () => {
    const mail =
      "Hallo zusammen, ich hoffe, es geht Ihnen gut und Sie hatten ein schönes Wochenende. Wir waren mit den " +
      "Kindern im Urlaub an der See, das Wetter war leider durchwachsen, aber schön war es trotzdem. Jetzt aber " +
      "zu meinem eigentlichen Anliegen: Wir haben letzte Woche ein neues Konto eröffnet. Bitte ändern Sie unsere " +
      "Bankverbindung für die nächste Abbuchung. Vielen Dank und freundliche Grüße";
    const withKeys = index().search({ text: mail, today: TODAY });
    expect(withKeys.terms).toContain("bankverbindung");
    expect(withKeys.terms.length).toBeLessThanOrEqual(6);
    expect(withKeys.candidates[0]?.seq).toBe(5);
    const contract = index({ keyterms: false }).search({ text: mail, today: TODAY });
    expect(contract.terms).not.toContain("bankverbindung");
  });
});

describe("suggestSynonyms", () => {
  it("suggests quote/statement word pairs from confirmed rules only, as suggestions", async () => {
    const { suggestSynonyms } = await import("../../../src/search/lexical/learn.js");
    const rules = [
      doc(1, "Wallbox vor Montage prüfen.", { quote: "die Ladestation schauen wir uns vorher an" }),
      doc(2, "Wallbox nur mit Zählerschrank-Check.", { quote: "bei jeder Ladestation den Kasten ansehen" }),
      doc(3, "Wallbox anmelden.", { quote: "Ladestation muss gemeldet werden", status: "proposed" }),
    ];
    const db = new Database(":memory:");
    const idx = new LexicalIndex(db);
    for (const r of rules) idx.upsert(r);
    const s = suggestSynonyms(db);
    const pair = s.find((x) => x.spoken === "ladestation" && x.written === "wallbox");
    expect(pair?.support).toBe(2);
    expect(pair?.examples).toEqual([1, 2]);
    expect(suggestSynonyms(db, { known: [["Ladestation", "Wallbox"]] }).some((x) => x.spoken === "ladestation" && x.written === "wallbox")).toBe(false);
  });
});
