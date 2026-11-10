import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert } from "../support/db.js";
import { emptyScope, seed, tombstone, type Row } from "../support/redaction.js";

const AT = "2026-11-09T00:00:00Z";
const M = "[redacted, see tombstone]";

let db: Db;

/** A file as version 37 left it: the redaction seed (proposed, deterministic, human, ended, reviewed, adopted links) and a held link. */
beforeEach(() => {
  db = openConnection(":memory:", { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 37),
    (v) => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: AT });
    },
  );
  seed(db);
  insert(db, "relation_hold", { link_id: "acme-l0004", held_at: AT, clock_from: AT, settled_at: null, outcome: null });
});
afterEach(() => {
  db.close();
});

function toLatest(target: Db = db, through = latestVersion(scopeMigrations)): void {
  migrate(target, scopeMigrations.filter((m) => m.version <= through), () => {
    throw new Error("meta exists");
  });
}

const rows = (target: Db): Row[] => target.prepare("SELECT rowid AS r, * FROM link ORDER BY seq").all() as Row[];
const objects = (target: Db): Row[] => target.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Row[];

function link(seq: number, overrides: Row = {}): Row {
  return {
    seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: "rule/acme-0002", to_ref: "rule/acme-0001", type: "corroborates", origin: "proposed",
    confidence: null, follows_proposal: 1, reason: "Bitte die Lieferzeit erst abfragen.", evidence: "Bitte die Lieferzeit erst abfragen.",
    valid_from: AT, valid_to: null, created_at: AT, created_by: "service:extraction", ...overrides,
  };
}

describe("migration 0038 on a version-37 file with data (D416)", () => {
  it("keeps every row, rowid, id, end and evidence, marks them 0 and leaves the keys intact", () => {
    const before = rows(db);
    const others = objects(db).filter((o) => o.tbl_name !== "link" && o.name !== "link_update_guard");
    // Through 0038 only: a later migration may change other tables (0039 adds columns to extraction_batch).
    toLatest(db, 38);
    expect(schemaVersion(db)).toBe(38);
    const after = rows(db);
    expect(after.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "follows_proposal")))).toEqual(before);
    expect(after.every((r) => r.follows_proposal === 0)).toBe(true);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(objects(db).filter((o) => o.tbl_name !== "link" && o.name !== "link_update_guard")).toEqual(others);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'link_rebuild%'").all()).toEqual([]);
    insert(db, "link", link(5));
    expect(db.prepare("SELECT max(seq) FROM link").pluck().get()).toBe(5);
  });

  it("a second run changes nothing, and a fresh file has the same schema", () => {
    toLatest();
    const migrated = objects(db);
    toLatest();
    expect(objects(db)).toEqual(migrated);
    const fresh = emptyScope();
    expect(objects(fresh)).toEqual(migrated);
    fresh.close();
  });

  it("the CHECK matrix: without the marker the old rule word for word, with it proposed, no number, from a rule", () => {
    toLatest();
    const fails = (overrides: Row): void => {
      expect(() => insert(db, "link", link(5, overrides)), JSON.stringify(overrides)).toThrow(/CHECK|NOT NULL/);
    };
    fails({ follows_proposal: 0 });
    fails({ follows_proposal: 0, origin: "human", confidence: 0.5, created_by: "person:1" });
    fails({ confidence: 0.9 });
    fails({ origin: "human", created_by: "person:1" });
    fails({ origin: "deterministic", created_by: "code" });
    fails({ from_ref: "entity/acme-e0001" });
    fails({ follows_proposal: 2 });
    fails({ follows_proposal: null });
    insert(db, "link", link(5));
    insert(db, "link", link(6, { follows_proposal: 0, confidence: 0.9, to_ref: "rule/acme-0003" }));
    insert(db, "link", link(7, { follows_proposal: 0, origin: "human", created_by: "person:1", to_ref: "entity/acme-e0001", type: "concerns" }));
    insert(db, "link", link(8, { follows_proposal: 0, origin: "deterministic", created_by: "code", reason: null, to_ref: "source/jamie:m1", type: "mentions" }));
  });

  it("every trigger on link fires after the rebuild, and lets a valid write pass", () => {
    toLatest();
    expect(() => insert(db, "link", link(5, { id: "beta-l0005" }))).toThrow(/link-id-not-in-scope/);
    expect(() => insert(db, "link", link(5, { to_ref: "rule/acme-0099" }))).toThrow(/link-endpoint-unknown/);
    db.prepare("INSERT INTO entity_version SELECT id, 2, type, name, aliases, parent_id, 'archived', valid_from, '2026-11-09', evidence, 'archive', 'approval', 'person:1', ?, 'weg' FROM entity_version WHERE id = 'acme-e0004' AND version = 1").run(AT);
    expect(() => insert(db, "link", link(5, { follows_proposal: 0, confidence: 0.8, to_ref: "entity/acme-e0004", type: "concerns" }))).toThrow(/entity-archived/);
    tombstone(db, "rule/acme-0003");
    expect(() => insert(db, "link", link(5, { to_ref: "rule/acme-0003" }))).toThrow(/redacted/);
    tombstone(db, "source/jamie:m2");
    expect(() => insert(db, "link", link(5, { follows_proposal: 0, origin: "human", created_by: "person:1", to_ref: "attachment/jamie:m2#1", type: "mentions" }))).toThrow(/link-endpoint-unknown|redacted/);
    insert(db, "link", link(5));
    expect(() => insert(db, "link", link(6))).toThrow(/UNIQUE/);
    expect(() => db.prepare("DELETE FROM link WHERE id = 'acme-l0005'").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE link SET follows_proposal = 0 WHERE id = 'acme-l0005'").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE link SET confidence = 0.9 WHERE id = 'acme-l0005'").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE link SET reason = 'x' WHERE id = 'acme-l0005'").run()).toThrow(/append-only/);
    db.prepare("UPDATE link SET valid_to = ? WHERE id = 'acme-l0005'").run(AT);
    expect(() => db.prepare("UPDATE link SET valid_to = '2026-11-10T00:00:00Z' WHERE id = 'acme-l0005'").run()).toThrow(/append-only/);
    insert(db, "link", link(6));
    expect(() => insert(db, "relation_hold", { link_id: "acme-l0099", held_at: AT, clock_from: AT, settled_at: null, outcome: null })).toThrow(/FOREIGN KEY/);
    insert(db, "relation_hold", { link_id: "acme-l0006", held_at: AT, clock_from: AT, settled_at: null, outcome: null });
  });

  it("structure_adoption_guard reads the new link: a link that follows a proposal is adopted, an ended one and a same_as are not", () => {
    toLatest();
    insert(db, "link", link(5));
    const classified = { ruleset: "s2", mode: "autonomous", exceptions: "[]", detector: "[]", outcome: "auto", reasons: "[]", basis: "mode-autonomous", classified_at: AT };
    insert(db, "structure_classification", { ...classified, id: 2, target: "link/acme-l0005" });
    insert(db, "structure_adoption", { id: 2, target: "link/acme-l0005", classification_id: 2, mode: "autonomous", decided_by: "policy@s2", decided_at: AT });
    insert(db, "structure_classification", { ...classified, id: 3, target: "link/acme-l0003" });
    expect(() => insert(db, "structure_adoption", { id: 3, target: "link/acme-l0003", classification_id: 3, mode: "autonomous", decided_by: "policy@s2", decided_at: AT })).toThrow(/auto-target-invalid/);
    insert(db, "link", link(6, { follows_proposal: 0, confidence: 0.9, type: "same_as", from_ref: "entity/acme-e0001", to_ref: "entity/acme-e0002" }));
    insert(db, "structure_classification", { ...classified, id: 4, target: "link/acme-l0006" });
    expect(() => insert(db, "structure_adoption", { id: 4, target: "link/acme-l0006", classification_id: 4, mode: "autonomous", decided_by: "policy@s2", decided_at: AT })).toThrow(/auto-link-type/);
  });

  it("a link redacted before the rebuild stays redacted; one redacted after loses reason and evidence and keeps its marker", () => {
    tombstone(db, "link/acme-l0001");
    toLatest();
    expect(db.prepare("SELECT reason, evidence FROM link WHERE id = 'acme-l0001'").get()).toEqual({ reason: M, evidence: null });
    insert(db, "link", link(5));
    tombstone(db, "link/acme-l0005");
    expect(db.prepare("SELECT reason, evidence, follows_proposal FROM link WHERE id = 'acme-l0005'").get()).toEqual({ reason: M, evidence: null, follows_proposal: 1 });
  });
});
