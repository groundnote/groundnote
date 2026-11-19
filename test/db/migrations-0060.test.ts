import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openConnection } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, NOW } from "../support/db.js";

// Scope migration 0060: the proof of a sent sighting (architecture.md §17.3, §17.9 S2, E-008 V7a). Invented data only.

const AT = "2026-11-19T09:00:00Z";
const MAIL = "mail:<v7a-0001@example.org>";

function at(version: number): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, scopeMigrations.filter((m) => m.version <= version), (v) => {
    insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
  });
  return db;
}

const sighting = (overrides: Record<string, string | number | null> = {}) => ({ source_id: MAIL, source_version: 1, feeder: "feeder:mail", mailbox: "anna@example.org", folder: "sent", first_seen_at: AT, ...overrides });

describe("migration 0060 sighting proof", () => {
  it("keeps a sighting of 0055 without proof, so it never counts; asks every new sent sighting for one", () => {
    const db = at(55);
    insert(db, "source", jamieSource({ id: MAIL, kind: "mail", title: "Lieferzeit", sender: "anna@example.org", thread: MAIL, excerpt: "Die Lieferzeit beträgt drei Wochen." }));
    insert(db, "source_sighting", sighting());
    migrate(db, scopeMigrations.filter((m) => m.version <= 60), () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(60);
    expect(db.prepare("SELECT folder, proof FROM source_sighting").all()).toEqual([{ folder: "sent", proof: null }]);

    expect(() => insert(db, "source_sighting", sighting({ source_version: 2 }))).toThrow("sighting-proof");
    expect(() => insert(db, "source_sighting", sighting({ source_version: 2, proof: "header" }))).toThrow(/CHECK/);
    expect(() => insert(db, "source_sighting", sighting({ source_version: 2, folder: "received", proof: "graph-folder" }))).toThrow("sighting-proof");
    for (const [i, proof] of ["graph-folder", "graph-delta", "gmail-account", "imap-special-use"].entries()) {
      insert(db, "source_sighting", sighting({ source_version: i + 2, proof }));
    }
    insert(db, "source_sighting", sighting({ folder: "received", proof: null }));
    expect(() => db.prepare("UPDATE source_sighting SET proof = 'graph-folder' WHERE proof IS NULL").run()).toThrow("append-only");
    expect(db.prepare("SELECT count(*) FROM source_sighting WHERE folder = 'sent' AND proof IS NOT NULL").pluck().get()).toBe(4);
  });
});
