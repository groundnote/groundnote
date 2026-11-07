import { afterEach, describe, expect, it } from "vitest";
import type { StoredReading } from "../../../src/contracts/kinds.js";
import { openConnection, type Db } from "../../../src/db/connection.js";
import { reindexRule } from "../../../src/db/fts.js";
import { migrate } from "../../../src/db/migrate.js";
import { scopeMigrations } from "../../../src/db/migrations/scope/index.js";
import { DEFAULT_OPTIONS } from "../../../src/search/lexical/options.js";
import { embeddingText, readingText, type EmbeddingSource } from "../../../src/search/semantic/text.js";
import { runStageA } from "../../../src/search/stage-a.js";
import { closeStores, insert, jamieSource, NOW, openStores, ruleRow, tempDir, version, type Stores } from "../../support/db.js";

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const RULE = "acme-0001";
const SPEAKER = "Dora Sprecherin";
const LINK = "https://jamie.example.org/m1#t=120";
const READING: StoredReading = {
  context: { value: "Gilt beim Bestellen von Befestigungsmaterial für die Montagetrupps.", origin: "extractor" },
  questions: {
    value: [
      { lang: "de", text: "Wie lange dauert die Beschaffung von Fassadenhaken?" },
      { lang: "en", text: "Which supplier lead time applies to anchors?" },
    ],
    origin: "extractor",
  },
  applies_when: { value: "Whenever a crew orders mounting brackets.", origin: "person" },
};

/** A proposed rule `acme-0001` from meeting `jamie:m1` with reading fields, speaker and link. */
function scopeWithReading(): Db {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  insert(db, "source", jamieSource());
  insert(db, "rule", ruleRow(1));
  insert(db, "rule_version", version({ speaker: SPEAKER, source_link: LINK, reading: JSON.stringify(READING) }));
  reindexRule(db, RULE, DEFAULT_OPTIONS);
  return db;
}

function stageA(db: Db, text: string): string[] {
  return runStageA(db, DEFAULT_OPTIONS, { text, terms: undefined, day: "2026-11-05", includeProposals: true }).hits.map((h) => h.row.rule_id);
}

function current(db: Db): EmbeddingSource & { quote: string } {
  return db
    .prepare("SELECT statement, keywords, relations, reading, source_id, said_at, quote FROM current_version WHERE rule_id = ?")
    .get(RULE) as EmbeddingSource & { quote: string };
}

describe("reading fields in search stage a", () => {
  it("finds an entry by a word of a German and of an English question", () => {
    const db = scopeWithReading();
    expect(stageA(db, "Beschaffung")).toEqual([RULE]);
    expect(stageA(db, "anchors")).toEqual([RULE]);
    expect(stageA(db, "Montagetrupps")).toEqual([RULE]);
    const fts = db.prepare("SELECT rowid FROM rule_fts WHERE rule_fts MATCH ?").pluck();
    expect(fts.all("reading:anchors")).toEqual([1]);
    expect(fts.all("statement:anchors")).toEqual([]);
  });

  it("forgets the reading words once the rule is redacted", () => {
    const db = scopeWithReading();
    db.prepare(
      "INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (1, 'acme-t0001', ?, 'other', 'person:1', 'anna@example.org', ?)",
    ).run(`rule/${RULE}`, NOW.toISOString());
    reindexRule(db, RULE, DEFAULT_OPTIONS);
    expect(current(db).reading).toBeNull();
    expect(stageA(db, "Beschaffung")).toEqual([]);
    expect(stageA(db, "anchors")).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM rule_fts WHERE rule_fts MATCH 'anchors'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM lex_word WHERE lex_word MATCH 'anchors'").pluck().get()).toBe(0);
  });
});

describe("reading fields in the embedding text", () => {
  it("holds context, questions, applies_when, source kind and month, but no quote, speaker or link", () => {
    const db = scopeWithReading();
    const row = current(db);
    const text = embeddingText(row);
    expect(text).toContain(READING.context?.value);
    for (const q of READING.questions?.value ?? []) expect(text).toContain(q.text);
    expect(text).toContain(READING.applies_when?.value);
    expect(text.split("\n").at(-1)).toBe("jamie, 2026-03");
    expect(text).not.toContain(row.quote);
    expect(text).not.toContain("schwarzen");
    expect(text).not.toContain(SPEAKER);
    expect(text).not.toContain(LINK);
    expect(text).not.toContain("m1");
  });

  it("leaves the reading lines out for an entry without reading fields", () => {
    const db = scopeWithReading();
    const text = embeddingText({ ...current(db), reading: null });
    expect(text).toBe("Ask for the delivery time before ordering black hooks.\nhaken, lieferzeit\nproduct Haken RAL 9005\njamie, 2026-03");
  });
});

describe("migration 0013", () => {
  it("rebuilds rule_fts with the reading of the current version and empties the derived lex tables", () => {
    const db = openConnection(":memory:", { mustExist: false });
    const meta = (v: number): void => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
    };
    migrate(db, scopeMigrations.filter((m) => m.version < 13), meta);
    insert(db, "source", jamieSource());
    insert(db, "rule", ruleRow(1));
    insert(db, "rule_version", version({ reading: JSON.stringify(READING) }));
    insert(db, "rule_fts", { rowid: 1, keywords: "haken lieferzeit", statement: "Ask for the delivery time.", relations: "product Haken", quote: "Zitat" });
    insert(db, "lex_doc", { seq: 1, status: "proposed", valid_from: "2026-03-12", valid_until: null });
    migrate(db, scopeMigrations, meta);
    expect(db.prepare("SELECT statement, reading FROM rule_fts WHERE rowid = 1").get()).toEqual({
      statement: "Ask for the delivery time.",
      reading: readingText(JSON.stringify(READING)),
    });
    expect(db.prepare("SELECT count(*) FROM lex_doc").pluck().get()).toBe(0);
    expect(db.prepare("SELECT v FROM rule_fts_config WHERE k = 'secure-delete'").pluck().get()).toBe(1);
    db.close();
  });
});
