import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { readSourceVersion } from "../../src/domain/source-read.js";
import { insert, jamieSource, tempDir } from "../support/db.js";
import { tombstone } from "../support/redaction.js";

const AT = "2026-11-06T00:00:00Z";
const M = "[redacted, see tombstone]";
const SEGMENTS = "SELECT * FROM source_segment ORDER BY source_id, n";
const VERSION_SEGMENTS = "SELECT * FROM source_version_segment ORDER BY source_id, version, n";

let db: Db;

/** A file as version 30 left it, with a source, its segments and a second version with its own. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 30),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 0, speaker: "Anna", text: "Guten Morgen" });
  insert(db, "source_segment", { source_id: "jamie:m1", n: 2, start_s: 4, speaker: "Ben", text: "Die Lieferzeit erst abfragen." });
  insert(db, "source_version", { source_id: "jamie:m1", version: 2, title: "Weekly", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null, excerpt: null, fulltext_sha256: "c".repeat(64), changes: '["text"]', fetched_at: AT, feeder: "service:1" });
  insert(db, "source_version_segment", { source_id: "jamie:m1", version: 2, n: 1, start_s: 0, speaker: "Anna", text: "Guten Morgen zusammen" });
});
afterEach(() => {
  db.close();
});

function toLatest(): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

describe("migration 0031 on a version-30 file with data (D402)", () => {
  it("keeps every segment row as it was and adds heading_path as NULL", () => {
    expect(schemaVersion(db)).toBe(30);
    const segments = db.prepare(SEGMENTS).all() as Record<string, unknown>[];
    const versioned = db.prepare(VERSION_SEGMENTS).all() as Record<string, unknown>[];
    toLatest();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare(SEGMENTS).all()).toEqual(segments.map((row) => ({ ...row, heading_path: null })));
    expect(db.prepare(VERSION_SEGMENTS).all()).toEqual(versioned.map((row) => ({ ...row, heading_path: null })));
    expect(db.prepare("SELECT n, text, heading_path FROM current_source_segment WHERE source_id = 'jamie:m1' ORDER BY n").all()).toEqual([{ n: 1, text: "Guten Morgen zusammen", heading_path: null }]);
  });

  it("reads an old segment without the key, and a tombstone still clears both tables", () => {
    toLatest();
    expect(readSourceVersion(db, "jamie:m1", 1)?.segments).toEqual([
      { n: 1, start_s: 0, speaker: "Anna", text: "Guten Morgen" },
      { n: 2, start_s: 4, speaker: "Ben", text: "Die Lieferzeit erst abfragen." },
    ]);
    expect(readSourceVersion(db, "jamie:m1", 2)?.segments).toEqual([{ n: 1, start_s: 0, speaker: "Anna", text: "Guten Morgen zusammen" }]);
    tombstone(db, "source/jamie:m1");
    expect(db.prepare("SELECT speaker, text, heading_path FROM source_segment").all()).toEqual([
      { speaker: null, text: M, heading_path: null },
      { speaker: null, text: M, heading_path: null },
    ]);
    expect(db.prepare("SELECT speaker, text, heading_path FROM source_version_segment").all()).toEqual([{ speaker: null, text: M, heading_path: null }]);
  });
});
