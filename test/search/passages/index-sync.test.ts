import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { lexicalIndex } from "../../../src/db/fts.js";
import { storeAndRefresh } from "../../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { parseConfig } from "../../../src/config/file.js";
import { DEFAULT_OPTIONS } from "../../../src/search/lexical/options.js";
import { dropPassageIndex, passageIndex, passageResidue, purgeSourcePassages } from "../../../src/db/passages.js";
import { derivedRowsOf } from "../../../src/redaction/derived.js";
import { missingPassageVectors, writePassageVectors } from "../../../src/search/semantic/passage-store.js";
import { MODELS } from "../../../src/search/semantic/models.js";
import { validConfig } from "../../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { jamieRequest } from "../../domain/sources-fixtures.js";

const PAGE = "notion:0f1e2d3c-4b5a-4968-8776-655443322110";
const SPEC = { ...MODELS["granite-embedding-311m-multilingual-r2"], dims: 4 };
const SEARCH = searchSettings(parseConfig(validConfig()));
const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

let stores: Stores;
let db: Db;
beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  db = stores.scopes.open("acme");
});
afterEach(() => {
  closeStores(stores);
});

function page(texts: { text: string; path?: string[] }[], edited = "2026-11-02T08:00:00.000Z"): SourceRequest {
  return SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: PAGE, title: "Lieferanten", occurred_at: edited, sender: null, link: "https://www.notion.so/x" },
    segments: texts.map(({ text, path }) => ({ start_s: 0, speaker: null, text, ...(path === undefined ? {} : { heading_path: path }) })),
    attachments: [],
  });
}

function store(request: SourceRequest) {
  const result = storeAndRefresh(db, request, { feeder: "connector:acme-notion", now: NOW, search: SEARCH, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
  if (!result.ok) throw new Error(result.conflict);
  return result;
}

const passages = () => db.prepare("SELECT version, passage_no, heading_path, text FROM passage ORDER BY seq").all();
const search = (text: string) => passageIndex(db, SEARCH.lexical).search({ text, today: "2026-11-08", includeProposals: false }).candidates.map((c) => c.seq);

describe("the passage index in the store path (D403)", () => {
  it("a stored Notion page is cut into passages and found by stage a in the same transaction", () => {
    const result = store(page([{ text: "Einkauf", path: ["Einkauf"] }, { text: "Schwarze Haken nur über den Einkauf bestellen.", path: ["Einkauf"] }]));
    expect(result.passages).toBe(true);
    expect(passages()).toEqual([{ version: 1, passage_no: 1, heading_path: '["Einkauf"]', text: "Einkauf\nSchwarze Haken nur über den Einkauf bestellen." }]);
    expect(search("haken bestellen")).toHaveLength(1);
  });

  it("a new version replaces the passages; an unchanged passage keeps its vector, a changed one is embedded again", () => {
    store(page([{ text: "Erster Absatz bleibt.", path: ["A"] }, { text: "Zweiter Absatz.", path: ["B"] }]));
    const rows = missingPassageVectors(db, SPEC);
    writePassageVectors(db, rows.map((r) => ({ seq: r.seq, model: SPEC.id, dims: 4, textSha256: r.textSha256, vector: new Float32Array([1, 0, 0, 0]) })), NOW);
    expect(missingPassageVectors(db, SPEC)).toEqual([]);
    store(page([{ text: "Erster Absatz bleibt.", path: ["A"] }, { text: "Zweiter Absatz, geändert.", path: ["B"] }], "2026-11-03T08:00:00.000Z"));
    expect(passages()).toEqual([
      { version: 2, passage_no: 1, heading_path: '["A"]', text: "Erster Absatz bleibt." },
      { version: 2, passage_no: 2, heading_path: '["B"]', text: "Zweiter Absatz, geändert." },
    ]);
    expect(missingPassageVectors(db, SPEC).map((r) => r.text)).toEqual(["Lieferanten › B\nZweiter Absatz, geändert."]);
    expect(search("zweiter")).toHaveLength(1);
  });

  it("an unchanged repeat writes nothing; a source of another kind gets no passages", () => {
    store(page([{ text: "Text." }]));
    expect(store(page([{ text: "Text." }])).passages).toBe(false);
    const jamie = storeAndRefresh(db, SourceRequest.parse(jamieRequest()), { feeder: "service:1", now: NOW, search: SEARCH, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
    expect(jamie.ok && jamie.passages).toBe(false);
    expect(db.prepare("SELECT DISTINCT source_id FROM passage").pluck().all()).toEqual([PAGE]);
  });

  it("passages never move the rule search: the rules' vocabulary and document count stay as they were", () => {
    const words = () => db.prepare("SELECT count(*) FROM lex_word_vocab").pluck().get();
    lexicalIndex(db, DEFAULT_OPTIONS);
    const before = { words: words(), docs: db.prepare("SELECT count(*) FROM lex_doc").pluck().get() };
    store(page([{ text: "Ein ganz eigenes Vokabular nur für Passagen." }]));
    expect({ words: words(), docs: db.prepare("SELECT count(*) FROM lex_doc").pluck().get() }).toEqual(before);
  });

  it("the purge leaves no passage, lexical row or vector of the source", () => {
    store(page([{ text: "Geheimer Absatz.", path: ["Geheim"] }]));
    const rows = missingPassageVectors(db, SPEC);
    writePassageVectors(db, rows.map((r) => ({ seq: r.seq, model: SPEC.id, dims: 4, textSha256: r.textSha256, vector: new Float32Array([1, 0, 0, 0]) })), NOW);
    purgeSourcePassages(db, PAGE);
    for (const table of ["passage", "vec_passage", "lex_passage_doc", "lex_passage_word", "lex_passage_stem", "lex_passage_tri"]) {
      expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), table).toBe(0);
    }
  });

  it("a Notion page stored by another feeder gets no passages, also not on a rebuild", () => {
    const copied = storeAndRefresh(db, page([{ text: "Kopie aus fremder Datei." }]), { feeder: "service:1", now: NOW, search: SEARCH, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
    expect(copied.ok && copied.passages).toBe(false);
    db.exec("DELETE FROM lex_passage_meta;");
    passageIndex(db, SEARCH.lexical);
    expect(passages()).toEqual([]);
  });

  it("the redaction preview counts passages and vectors; the residue counts orphans of a halted purge", () => {
    store(page([{ text: "Erster.", path: ["A"] }, { text: "Zweiter.", path: ["B"] }]));
    const rows = missingPassageVectors(db, SPEC);
    writePassageVectors(db, rows.slice(0, 1).map((r) => ({ seq: r.seq, model: SPEC.id, dims: 4, textSha256: r.textSha256, vector: new Float32Array([1, 0, 0, 0]) })), NOW);
    const preview = (): number => derivedRowsOf(db, { kind: "source", id: PAGE });
    const withPassages = preview();
    expect(passageResidue(db, PAGE)).toBe(2);
    db.pragma("foreign_keys = OFF");
    db.prepare("DELETE FROM passage").run();
    db.pragma("foreign_keys = ON");
    expect(withPassages - preview()).toBe(3);
    expect(passageResidue(db, PAGE)).toBe(3);
  });

  it("a file stored before D403 is cut on first open of the index", () => {
    store(page([{ text: "Schon gespeichert." }]));
    db.exec("DELETE FROM passage; DELETE FROM lex_passage_meta;");
    dropPassageIndex(db);
    expect(search("gespeichert")).toHaveLength(1);
    expect(db.prepare("SELECT text FROM passage").pluck().all()).toEqual(["Schon gespeichert."]);
  });
});
