import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { PASSAGE_INDEX_TABLES, passageIndex } from "../../src/db/passages.js";
import { insert, jamieSource, tempDir } from "../support/db.js";

const AT = "2026-11-06T00:00:00Z";
const PAGE = "notion:1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SOURCES = "SELECT * FROM source ORDER BY id";
const SEGMENTS = "SELECT * FROM source_segment ORDER BY source_id, n";

let db: Db;

/** A file as version 31 left it: a meeting and a Notion page with heading paths. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 31),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 0, speaker: "Anna", text: "Die Lieferzeit erst abfragen." });
  insert(db, "source", jamieSource({ id: PAGE, kind: "notion", title: "Lager", sender: null, link: null, feeder: "connector:acme-notion" }));
  insert(db, "source_segment", { source_id: PAGE, n: 1, start_s: 0, speaker: null, text: "Regale", heading_path: JSON.stringify(["Regale"]) });
  insert(db, "source_segment", { source_id: PAGE, n: 2, start_s: 0, speaker: null, text: "Schwere Kartons nach unten.", heading_path: JSON.stringify(["Regale"]) });
});
afterEach(() => {
  db.close();
});

describe("migration 0032 on a version-31 file with data (D403)", () => {
  it("adds the passage tables empty and leaves sources and segments as they were", () => {
    expect(schemaVersion(db)).toBe(31);
    const sources = db.prepare(SOURCES).all();
    const segments = db.prepare(SEGMENTS).all();
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare(SOURCES).all()).toEqual(sources);
    expect(db.prepare(SEGMENTS).all()).toEqual(segments);
    for (const table of PASSAGE_INDEX_TABLES) expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), table).toBe(0);
  });

  it("the first open of the index cuts the Notion page only and records the cut", () => {
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    const index = passageIndex(db, DEFAULT_OPTIONS);
    expect(db.prepare("SELECT source_id, version, passage_no, heading_path, text FROM passage").all()).toEqual([
      { source_id: PAGE, version: 1, passage_no: 1, heading_path: '["Regale"]', text: "Regale\nSchwere Kartons nach unten." },
    ]);
    expect(db.prepare("SELECT key FROM lex_passage_meta WHERE key = 'passages'").pluck().all()).toEqual(["passages"]);
    expect(index.search({ text: "kartons", today: "2026-11-08", includeProposals: false }).candidates).toHaveLength(1);
    expect(index.search({ text: "lieferzeit", today: "2026-11-08", includeProposals: false }).candidates).toHaveLength(0);
  });
});
