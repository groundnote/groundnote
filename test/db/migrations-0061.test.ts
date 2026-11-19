import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openConnection } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, NOW } from "../support/db.js";

// Scope migration 0061: the text form of a sent sighting (architecture.md §17.3, condition 5; E-008 V7b). Invented data only.

const AT = "2026-11-19T09:00:00Z";
const MAIL = "mail:<v7b-0061@example.org>";

function at(version: number): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, scopeMigrations.filter((m) => m.version <= version), (v) => {
    insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
  });
  return db;
}

const sighting = (overrides: Record<string, string | number | null> = {}) => ({ source_id: MAIL, source_version: 1, feeder: "feeder:mail", mailbox: "anna@example.org", folder: "sent", first_seen_at: AT, proof: "gmail-account", ...overrides });

describe("migration 0061 sighting text form", () => {
  it("keeps a sent sighting of 0060 without a text form, so it never carries the ground; asks every new one for its form", () => {
    const db = at(60);
    insert(db, "source", jamieSource({ id: MAIL, kind: "mail", title: "Verpackung", sender: "anna@example.org", thread: MAIL, excerpt: "Schwarze Haken einzeln verpacken." }));
    insert(db, "source_sighting", sighting());
    migrate(db, scopeMigrations.filter((m) => m.version <= 61), () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(61);
    expect(db.prepare("SELECT folder, text_form FROM source_sighting").all()).toEqual([{ folder: "sent", text_form: null }]);

    expect(() => insert(db, "source_sighting", sighting({ source_version: 2 }))).toThrow("sighting-text-form");
    expect(() => insert(db, "source_sighting", sighting({ source_version: 2, text_form: "rtf" }))).toThrow(/CHECK/);
    expect(() => insert(db, "source_sighting", sighting({ folder: "received", proof: null, text_form: "plain" }))).toThrow("sighting-text-form");
    for (const [i, form] of ["plain", "graph-text", "html"].entries()) insert(db, "source_sighting", sighting({ source_version: i + 2, text_form: form }));
    insert(db, "source_sighting", sighting({ folder: "received", proof: null, text_form: null }));
    expect(() => db.prepare("UPDATE source_sighting SET text_form = 'plain' WHERE text_form IS NULL").run()).toThrow("append-only");
  });
});
