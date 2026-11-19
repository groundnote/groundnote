import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openConnection } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, NOW, ruleRow, version } from "../support/db.js";
import { emptyScope } from "../support/redaction.js";

// Scope migration 0055: `source_sighting`, the rebuild of `classification` and `decision` (architecture.md §17.3,
// §17.5, E-008 V6). Invented data only.

const AT = "2026-11-05T12:00:00Z";
const LATER = "2026-11-06T09:00:00Z";
const MAIL = "mail:<v6-0001@example.org>";

function at(version: number): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, scopeMigrations.filter((m) => m.version <= version), (v) => {
    insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
  });
  return db;
}

function upTo55(db: Db): void {
  migrate(db, scopeMigrations.filter((m) => m.version <= 55), () => {
    throw new Error("meta exists");
  });
}

const classification = (overrides: Record<string, string | number | null> = {}) => ({
  rule_id: "acme-0001", version: 1, ruleset: "r11", mode: "classified", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]",
  sender: "internal", sender_basis: "sender-internal", model: null, outcome: "auto", reasons: "[]", basis: "policy", classified_at: AT, ...overrides,
});

const autoDecision = (classificationId: number, overrides: Record<string, string | number | null> = {}) => ({
  rule_id: "acme-0001", version: 1, kind: "confirm", origin: "auto", decided_by: "policy@r11", decided_by_identity: null, decided_at: AT,
  reason: null, new_version: 2, mode: "classified", classification_id: classificationId, ...overrides,
});

/** Rule 1 adopted by the policy, rule 2 confirmed by a person with a closed ask, rule 3 waiting with a review classification. */
function seeded(db: Db): void {
  insert(db, "source", jamieSource());
  for (const seq of [1, 2, 3]) {
    insert(db, "rule", ruleRow(seq));
    insert(db, "rule_version", version({ rule_id: `acme-000${String(seq)}` }));
  }
  const auto = Number(insert(db, "classification", classification()).lastInsertRowid);
  insert(db, "rule_version", version({ version: 2, status: "confirmed", reason: "adopted", changed_by: "policy@r11" }));
  insert(db, "decision", autoDecision(auto));
  insert(db, "classification", classification({ rule_id: "acme-0003", outcome: "review", reasons: '["payment"]', exceptions: '["payment"]', basis: "exception" }));
  insert(db, "trust_ask", { rule_id: "acme-0002", version: 1, asked_by: "agent:1", reason: "Für das Angebot an Kunde Nord", asked_at: AT });
  insert(db, "rule_version", version({ rule_id: "acme-0002", version: 2, status: "confirmed", reason: "decided", changed_by: "person:1" }));
  const person = Number(insert(db, "decision", { rule_id: "acme-0002", version: 1, kind: "confirm", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: 2 }).lastInsertRowid);
  db.prepare("UPDATE trust_ask SET closed_at = ?, closed_by = 'person:1', outcome = 'confirmed', decision_id = ? WHERE id = 1").run(LATER, person);
}

const rows = (db: Db, table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
const sequence = (db: Db) => db.prepare("SELECT name, seq FROM sqlite_sequence WHERE name IN ('classification','decision') ORDER BY name").all();
const triggers = (db: Db) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").pluck().all() as string[]);

function mailSource(db: Db, id = MAIL): void {
  insert(db, "source", jamieSource({ id, kind: "mail", title: "Lieferzeit", sender: "anna@example.org", thread: id, excerpt: "Die Lieferzeit beträgt drei Wochen." }));
}

const sighting = (overrides: Record<string, string | number> = {}) => ({ source_id: MAIL, source_version: 1, feeder: "feeder:mail", mailbox: "anna@example.org", folder: "sent", first_seen_at: AT, ...overrides });

describe("migration 0055 trust grounds", () => {
  it("keeps every id, row, sequence value and trigger of classification and decision", () => {
    const db = at(54);
    seeded(db);
    // A sequence above the newest id (a row rolled back after it was counted) must survive as it is.
    db.prepare("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'decision'").run();
    const before = { classification: rows(db, "classification"), decision: rows(db, "decision"), ask: rows(db, "trust_ask"), sequence: sequence(db), triggers: triggers(db) };
    upTo55(db);
    expect(schemaVersion(db)).toBe(55);
    expect(rows(db, "decision")).toEqual(before.decision);
    expect(rows(db, "classification")).toEqual(before.classification.map((row) => ({ ...(row as object), trust: null, trust_bases: "[]" })));
    expect(rows(db, "trust_ask")).toEqual(before.ask);
    expect(sequence(db)).toEqual(before.sequence);
    expect(sequence(db)).toContainEqual({ name: "decision", seq: 40 });
    expect(triggers(db)).toEqual([...before.triggers, "source_sighting_mail_only", "source_sighting_no_delete", "source_sighting_no_update"].sort());
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM sqlite_master WHERE name GLOB '*_rebuild*'").pluck().get()).toBe(0);
    insert(db, "rule_version", version({ rule_id: "acme-0003", version: 2, status: "rejected", reason: "falsch", changed_by: "person:1" }));
    insert(db, "decision", { rule_id: "acme-0003", version: 1, kind: "reject", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: LATER, reason: "falsch", new_version: 2 });
    expect(db.prepare("SELECT max(id) FROM decision").pluck().get()).toBe(41);
  });

  it("keeps the guards: append-only, the ask's close, the auto guard", () => {
    const db = at(54);
    seeded(db);
    upTo55(db);
    expect(() => db.prepare("DELETE FROM decision").run()).toThrow("append-only");
    expect(() => db.prepare("UPDATE decision SET reason = 'x'").run()).toThrow("append-only");
    expect(() => db.prepare("UPDATE classification SET basis = 'x'").run()).toThrow("append-only");
    expect(() => db.prepare("UPDATE trust_ask SET decision_id = 1 WHERE id = 1").run()).toThrow("append-only");
    insert(db, "rule_version", version({ rule_id: "acme-0003", version: 2, status: "confirmed", reason: "adopted", changed_by: "policy@r11" }));
    expect(() => insert(db, "decision", autoDecision(2, { rule_id: "acme-0003" }))).toThrow("auto-without-classification");
  });

  it("admits mode manual on auto only with a ground, and a ground only on auto", () => {
    const db = emptyScope();
    insert(db, "source", jamieSource());
    insert(db, "rule", ruleRow(1));
    insert(db, "rule_version", version());
    expect(() => insert(db, "classification", classification({ mode: "manual" }))).toThrow(/CHECK/);
    expect(() => insert(db, "classification", classification({ mode: "manual", trust: "self" }))).toThrow(/CHECK/);
    expect(() => insert(db, "classification", classification({ outcome: "review", reasons: '["mode-manual"]', trust: "operator-self" }))).toThrow(/CHECK/);
    expect(() => insert(db, "classification", classification({ mode: "manual", trust: "operator-self", trust_bases: "{}" }))).toThrow(/CHECK/);
    const id = Number(insert(db, "classification", classification({ mode: "manual", trust: "operator-self", trust_bases: '["self-off"]' })).lastInsertRowid);
    insert(db, "rule_version", version({ version: 2, status: "confirmed", reason: "adopted", changed_by: "policy@r11" }));
    expect(() => insert(db, "decision", autoDecision(id, { mode: "autonomous" }))).toThrow("auto-without-classification");
    insert(db, "decision", autoDecision(id, { mode: "manual" }));
    expect(db.prepare("SELECT mode FROM decision").pluck().get()).toBe("manual");
  });

  it("refuses a manual auto decision whose classification has no ground", () => {
    const db = emptyScope();
    insert(db, "source", jamieSource());
    insert(db, "rule", ruleRow(1));
    insert(db, "rule_version", version());
    // The auto guard holds even where the CHECK of classification was bypassed.
    db.pragma("ignore_check_constraints = ON");
    const id = Number(insert(db, "classification", classification({ mode: "manual" })).lastInsertRowid);
    db.pragma("ignore_check_constraints = OFF");
    insert(db, "rule_version", version({ version: 2, status: "confirmed", reason: "adopted", changed_by: "policy@r11" }));
    expect(() => insert(db, "decision", autoDecision(id, { mode: "manual" }))).toThrow("auto-manual-without-trust");
  });

  it("source_sighting: mail only, exact columns, append-only, one row per version, feeder, mailbox and folder", () => {
    // At 0055 itself: 0060 asks a sent sighting for its proof.
    const db = at(55);
    insert(db, "source", jamieSource());
    mailSource(db);
    insert(db, "source_sighting", sighting());
    insert(db, "source_sighting", sighting({ folder: "received" }));
    expect(() => insert(db, "source_sighting", sighting({ first_seen_at: LATER }))).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => insert(db, "source_sighting", sighting({ source_id: "jamie:m1" }))).toThrow("sighting-not-mail");
    expect(() => insert(db, "source_sighting", sighting({ source_id: "mail:<unknown@example.org>" }))).toThrow(/sighting-not-mail|FOREIGN KEY/);
    insert(db, "source_sighting", sighting({ source_version: 2 }));
    const bads: Record<string, string | number>[] = [{ mailbox: "Anna@example.org" }, { mailbox: "@example.org" }, { folder: "drafts" }, { feeder: "service:1" }, { first_seen_at: "2026-11-05" }, { source_version: 0 }];
    for (const bad of bads) {
      expect(() => insert(db, "source_sighting", sighting({ feeder: "feeder:other", ...bad })), JSON.stringify(bad)).toThrow(/CHECK/);
    }
    expect(() => db.prepare("UPDATE source_sighting SET folder = 'sent'").run()).toThrow("append-only");
    expect(() => db.prepare("DELETE FROM source_sighting").run()).toThrow("append-only");
    expect(db.prepare("SELECT source_version, folder FROM source_sighting ORDER BY source_version, folder").all()).toEqual([
      { source_version: 1, folder: "received" },
      { source_version: 1, folder: "sent" },
      { source_version: 2, folder: "sent" },
    ]);
  });
});
