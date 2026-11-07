import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { scopeDbWith } from "../../helpers/migrate-with.js";
import { insert } from "../../support/db.js";
import { seedEntity } from "../../graph/support.js";

const AT = "2026-11-05T10:00:00.000Z";
const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function fresh(): Db {
  const db = scopeDbWith([]);
  open.push(db);
  return db;
}

let seq = 0;
function identifier(db: Db, entity: string, more: Record<string, unknown> = {}): void {
  seq = (db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM entity_identifier").get() as { n: number }).n;
  insert(db, "entity_identifier", {
    seq,
    id: `acme-i${String(seq).padStart(4, "0")}`,
    entity_id: entity,
    kind: "email",
    system: null,
    value: "anna@example.org",
    role_address: 0,
    origin: "deterministic",
    evidence: "source/mail:<a@example.org>",
    display_name: null,
    display_as_of: null,
    valid_from: AT,
    valid_until: null,
    created_by: "code",
    ended_by: null,
    ...more,
  });
}

function archive(db: Db, id: string, version: number): void {
  const row = db.prepare("SELECT * FROM entity_version WHERE id = ? AND version = ?").get(id, version - 1) as Record<string, unknown>;
  insert(db, "entity_version", { ...row, version, status: "archived", valid_to: "2026-11-05", change: "archive", channel: "approval", changed_by: "person:1", changed_at: AT, reason: "merged" });
}

describe("scope migration 0014 (identity)", () => {
  it("is part of the registered migrations", () => {
    const db = fresh();
    expect((db.prepare("SELECT schema_version AS v FROM meta").get() as { v: number }).v).toBeGreaterThanOrEqual(14);
  });

  it("an identifier belongs to at most one active entity, also across the index and the trigger", () => {
    const db = fresh();
    const anna = seedEntity(db, { name: "Anna Beispiel", type: "person" });
    const other = seedEntity(db, { name: "Anna B.", type: "person" });
    identifier(db, anna);
    expect(() => { identifier(db, other); }).toThrow(/identifier-held/);
    expect(() => { identifier(db, other, { value: "ANNA@example.org".toLowerCase() }); }).toThrow(/identifier-held/);
    identifier(db, other, { value: "anna.b@example.org" });
  });

  it("an ended identifier frees its key, and ends only once", () => {
    const db = fresh();
    const anna = seedEntity(db, { name: "Anna Beispiel", type: "person" });
    const other = seedEntity(db, { name: "Bernd Muster", type: "person" });
    identifier(db, anna);
    db.prepare("UPDATE entity_identifier SET valid_until = ?, ended_by = 'merge:acme-m0001' WHERE entity_id = ?").run(AT, anna);
    expect(() => db.prepare("UPDATE entity_identifier SET valid_until = ?, ended_by = 'x' WHERE entity_id = ?").run(AT, anna)).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE entity_identifier SET value = 'x@example.org' WHERE entity_id = ?").run(anna)).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM entity_identifier").run()).toThrow(/append-only/);
    identifier(db, other);
  });

  it("refuses system outside kind external, a role address outside email and an archived holder", () => {
    const db = fresh();
    const anna = seedEntity(db, { name: "Anna Beispiel", type: "person" });
    expect(() => { identifier(db, anna, { kind: "external", value: "123" }); }).toThrow(/CHECK/);
    expect(() => { identifier(db, anna, { kind: "domain", value: "example.org", role_address: 1 }); }).toThrow(/CHECK/);
    archive(db, anna, 2);
    expect(() => { identifier(db, anna, { value: "x@example.org" }); }).toThrow(/entity-archived/);
  });

  it("a split may revive a merged entity, nothing else revives an archived one", () => {
    const db = fresh();
    const from = seedEntity(db, { name: "Anna B.", type: "person" });
    const into = seedEntity(db, { name: "Anna Beispiel", type: "person" });
    archive(db, from, 2);
    const revive = (version: number) => {
      const row = db.prepare("SELECT * FROM entity_version WHERE id = ? AND version = 1").get(from) as Record<string, unknown>;
      insert(db, "entity_version", { ...row, version, status: "active", valid_to: null, change: "revert", channel: "approval", changed_by: "person:1", changed_at: AT, reason: "split" });
    };
    expect(() => { revive(3); }).toThrow(/terminal-state/);
    const person = { decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT };
    insert(db, "entity_merge", { seq: 1, id: "acme-m0001", from_id: from, into_id: into, from_version: 2, ...person, reason: "one person", moved: '{"identifiers":[],"links":[]}' });
    expect(() =>
      insert(db, "entity_merge", { seq: 2, id: "acme-m0002", from_id: from, into_id: into, from_version: 2, ...person, reason: "again", moved: '{"identifiers":[],"links":[]}' }),
    ).toThrow(/merge-open/);
    insert(db, "entity_split", { seq: 1, id: "acme-s0001", merge_id: "acme-m0001", revived_version: 3, ...person, reason: "two people", moved_back: '{"identifiers":[],"links":[]}', undecided: '{"identifiers":[],"links":[]}' });
    revive(3);
    expect((db.prepare("SELECT status FROM entity_current WHERE id = ?").get(from) as { status: string }).status).toBe("active");
  });

  it("a merge names the archive version a person wrote", () => {
    const db = fresh();
    const from = seedEntity(db, { name: "Anna B.", type: "person" });
    const into = seedEntity(db, { name: "Anna Beispiel", type: "person" });
    const person = { decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT };
    expect(() =>
      insert(db, "entity_merge", { seq: 1, id: "acme-m0001", from_id: from, into_id: into, from_version: 2, ...person, reason: "one person", moved: '{"identifiers":[],"links":[]}' }),
    ).toThrow(/merge-version/);
  });
});
