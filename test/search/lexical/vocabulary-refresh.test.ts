import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { LexicalIndex, type LexicalDoc } from "../../../src/search/lexical/index.js";

// The standing dry run writes and searches inside one transaction per page and rolls it back (D498, #576): the cached
// vocabulary must give the answer of a freshly loaded one at every search, inside the transaction, after a savepoint
// rolled back within it and in the next transaction after the rollback. These cases guard any change that reads fewer
// terms anew per search, and the statement cache of the candidates' rows.

const TODAY = "2026-11-05";

function doc(seq: number, statement: string): LexicalDoc {
  return { seq, keywords: "", statement, relations: "", quote: "", status: "proposed", validFrom: "2026-01-01", validUntil: null };
}

const STOCK = [
  doc(1, "Die Bauteile der Reihe Nord kommen aus dem Lager Ost."),
  doc(2, "Wallbox-Anfragen über 11 kW meldet der Netzbetreiber."),
  doc(3, "Zählerschrank vor jeder Wallbox-Installation prüfen."),
  doc(4, "Anzahlung 20 % bei Auftragserteilung."),
];
const PROBES = ["Bauteile Lager", "Wallbox Zählerschrank", "Gartenzaun Nachbar", "Lager Gartenzaun Wallbox"];

function fresh(db: Database.Database, text: string): unknown {
  return new LexicalIndex(db).search({ text, today: TODAY });
}

function same(idx: LexicalIndex, db: Database.Database): void {
  for (const text of PROBES) expect(idx.search({ text, today: TODAY })).toEqual(fresh(db, text));
}

describe("the cached vocabulary between writes and searches of one connection (D498)", () => {
  it("answers as a fresh index at every search inside a transaction that writes between them", () => {
    const db = new Database(":memory:");
    const idx = new LexicalIndex(db);
    for (const d of STOCK) idx.upsert(d);
    same(idx, db);
    expect(() => {
      db.transaction(() => {
        idx.upsert(doc(10, "Gartenzaun am Lager nur nach Absprache mit dem Nachbarn."));
        same(idx, db);
        idx.upsert(doc(11, "Der Nachbar liefert die Bauteile für den Gartenzaun."));
        same(idx, db);
        idx.remove(3);
        same(idx, db);
        throw new Error("rollback");
      })();
    }).toThrow("rollback");
    same(idx, db);
  });

  it("reads back what a savepoint rolled back inside the transaction", () => {
    const db = new Database(":memory:");
    const idx = new LexicalIndex(db);
    for (const d of STOCK) idx.upsert(d);
    db.transaction(() => {
      expect(() => {
        db.transaction(() => {
          idx.upsert(doc(10, "Gartenzaun am Lager, im Savepoint zurückgerollt."));
          same(idx, db);
          throw new Error("savepoint");
        })();
      }).toThrow("savepoint");
      same(idx, db);
      idx.upsert(doc(11, "Wallbox am Gartenzaun."));
      same(idx, db);
    })();
    same(idx, db);
  });

  it("reads back a rolled-back transaction in the next one, with no search between them, as the dry run's pages do", () => {
    const db = new Database(":memory:");
    const idx = new LexicalIndex(db);
    for (const d of STOCK) idx.upsert(d);
    for (const page of [0, 1, 2]) {
      expect(() => {
        db.transaction(() => {
          same(idx, db);
          idx.upsert(doc(10 + page, `Gartenzaun ${String(page)} am Lager des Nachbarn.`));
          same(idx, db);
          throw new Error("rollback");
        })();
      }).toThrow("rollback");
    }
    same(idx, db);
  });
});
