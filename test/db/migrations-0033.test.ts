import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, tempDir } from "../support/db.js";
import { tombstone } from "../support/redaction.js";

const AT = "2026-11-06T00:00:00Z";
const M = "[redacted, see tombstone]";
const MAIL = "mail:<m1@example.org>";

let db: Db;

const mailSource = (overrides: Record<string, unknown> = {}) =>
  jamieSource({ id: MAIL, kind: "mail", title: "Lieferzeit", thread: MAIL, excerpt: "Bitte erst die Lieferzeit abfragen.", ...overrides });
const mailVersion = (overrides: Record<string, unknown> = {}) => ({
  source_id: MAIL,
  version: 2,
  title: "Lieferzeit neu",
  occurred_at: "2026-03-12T09:00:00Z",
  sender: null,
  link: null,
  excerpt: "Bitte immer erst die Lieferzeit abfragen.",
  fulltext_sha256: "c".repeat(64),
  changes: '["text"]',
  fetched_at: AT,
  feeder: "service:1",
  ...overrides,
});

/** A file as version 32 left it, with a mail and its second version and a meeting. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 32),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  insert(db, "source", mailSource());
  insert(db, "source_version", mailVersion());
});
afterEach(() => {
  db.close();
});

function toLatest(): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

describe("migration 0033 on a version-32 file with data (G4, D412)", () => {
  it("keeps every row and lets a mail, and only a mail, come without a title", () => {
    expect(() => insert(db, "source", mailSource({ id: "mail:<m2@example.org>", thread: null, title: null }))).toThrow(/CHECK/);
    const sources = db.prepare("SELECT * FROM source ORDER BY id").all();
    const versions = db.prepare("SELECT * FROM source_version ORDER BY source_id, version").all();
    toLatest();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare("SELECT * FROM source ORDER BY id").all()).toEqual(sources);
    expect(db.prepare("SELECT * FROM source_version ORDER BY source_id, version").all()).toEqual(versions);
    insert(db, "source", mailSource({ id: "mail:<m2@example.org>", thread: null, title: null }));
    insert(db, "source_version", mailVersion({ version: 3, title: null }));
    expect(() => insert(db, "source", jamieSource({ id: "jamie:m2", title: null }))).toThrow(/CHECK/);
    expect(() => insert(db, "source_version", { ...mailVersion({ source_id: "jamie:m1", title: null, excerpt: null }) })).toThrow("source-shape");
  });

  it("keeps the guards of the rebuilt tables, and a tombstone keeps a missing title missing", () => {
    toLatest();
    insert(db, "source_version", mailVersion({ version: 3, title: null }));
    expect(() => db.prepare("UPDATE source SET title = 'x' WHERE id = ?").run(MAIL)).toThrow("append-only");
    expect(() => db.prepare("DELETE FROM source_version WHERE source_id = ?").run(MAIL)).toThrow("append-only");
    expect(() => insert(db, "source_version", mailVersion({ version: 5 }))).toThrow("version-gap");
    tombstone(db, `source/${MAIL}`);
    expect(db.prepare("SELECT version, title, excerpt FROM source_version WHERE source_id = ? ORDER BY version").all(MAIL)).toEqual([
      { version: 2, title: M, excerpt: M },
      { version: 3, title: null, excerpt: M },
    ]);
    expect(db.prepare("SELECT title FROM source WHERE id = ?").get(MAIL)).toEqual({ title: M });
  });
});
