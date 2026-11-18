import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openConnection } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, NOW, ruleRow, version } from "../support/db.js";
import { emptyScope, tombstone } from "../support/redaction.js";

// Scope migration 0052 `trust_ask` (architecture.md §17.6, D445, E-008 V3a). Invented data only.

const AT = "2026-11-05T12:00:00Z";
const LATER = "2026-11-06T09:00:00Z";

function seeded(db: Db = emptyScope()): Db {
  insert(db, "source", jamieSource());
  for (const seq of [1, 2]) {
    insert(db, "rule", ruleRow(seq));
    insert(db, "rule_version", version({ rule_id: `acme-000${String(seq)}` }));
  }
  return db;
}

const ask = (overrides: Record<string, string | number | null> = {}) => ({ rule_id: "acme-0001", version: 1, asked_by: "agent:1", reason: "Für das Angebot an Kunde Nord", asked_at: AT, ...overrides });

function confirmed(db: Db, ruleId: string, kind = "confirm", by = "person:1"): number {
  insert(db, "rule_version", version({ rule_id: ruleId, version: 2, status: kind === "reject" ? "rejected" : "confirmed", reason: "decided", changed_by: by }));
  return Number(insert(db, "decision", { rule_id: ruleId, version: 1, kind, origin: "grant", decided_by: by, decided_by_identity: "anna@example.org", decided_at: AT, reason: kind === "reject" ? "falsch" : null, new_version: 2 }).lastInsertRowid);
}

const close = (db: Db, values: Record<string, string | number | null>, id = 1) =>
  db.prepare(`UPDATE trust_ask SET ${Object.keys(values).map((k) => `${k} = @${k}`).join(", ")} WHERE id = @id`).run({ ...values, id });

describe("migration 0052 trust_ask", () => {
  it("has the table and the partial unique index: one open ask per rule", () => {
    const db = seeded();
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'trust_ask_one_open'").pluck().get()).toBe("CREATE UNIQUE INDEX trust_ask_one_open ON trust_ask(rule_id) WHERE closed_at IS NULL");
    insert(db, "trust_ask", ask());
    expect(() => insert(db, "trust_ask", ask({ asked_by: "person:2" }))).toThrow(/UNIQUE/);
    close(db, { closed_at: LATER, closed_by: "person:1", outcome: "dismissed" });
    insert(db, "trust_ask", ask({ asked_by: "person:2" }));
    expect(db.prepare("SELECT count(*) FROM trust_ask WHERE rule_id = 'acme-0001'").pluck().get()).toBe(2);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'trust_ask_decision'").pluck().get()).toBe("CREATE INDEX trust_ask_decision ON trust_ask(decision_id) WHERE decision_id IS NOT NULL");
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'search_log_operation_at'").pluck().get()).toBe("CREATE INDEX search_log_operation_at ON search_log(operation, at)");
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT count(*) FROM search_log WHERE grant_id = 'agent:1' AND operation = 'ask_operator' AND outcome = 200 AND at >= '2026-11-05' AND at < '2026-11-06'").all() as { detail: string }[];
    expect(plan.map((p) => p.detail).join(" ")).toContain("search_log_operation_at");
  });

  it("refuses an insert that carries any field of the close (R1)", () => {
    const db = seeded();
    const decision = confirmed(db, "acme-0001");
    for (const closing of [{ closed_at: AT }, { closed_by: "person:1" }, { outcome: "adopted" }, { decision_id: decision }, { closed_at: AT, closed_by: "person:1", outcome: "dismissed" }]) {
      expect(() => insert(db, "trust_ask", ask({ version: 2, ...closing })), JSON.stringify(closing)).toThrow("ask-opens");
    }
    expect(db.prepare("SELECT count(*) FROM trust_ask").pluck().get()).toBe(0);
  });

  it("refuses a short reason, a service asker, a delete and a second close", () => {
    const db = seeded();
    expect(() => insert(db, "trust_ask", ask({ reason: "  kurz    " }))).toThrow(/CHECK/);
    expect(() => insert(db, "trust_ask", ask({ asked_by: "service:1" }))).toThrow(/CHECK/);
    insert(db, "trust_ask", ask());
    expect(() => db.prepare("DELETE FROM trust_ask").run()).toThrow("append-only");
    expect(() => close(db, { reason: "Ein anderer Grund für die Frage" })).toThrow("append-only");
    expect(() => close(db, { asked_by: "agent:2" })).toThrow("append-only");
    expect(() => close(db, { closed_at: LATER, outcome: "dismissed" })).toThrow(/CHECK/);
    close(db, { closed_at: LATER, outcome: "adopted" });
    expect(() => close(db, { closed_at: "2026-11-07T09:00:00Z" })).toThrow("append-only");
  });

  it("binds decision_id to a decision of the same rule, matching kind and person", () => {
    const db = seeded();
    insert(db, "trust_ask", ask());
    const other = confirmed(db, "acme-0002");
    expect(() => close(db, { closed_at: LATER, closed_by: "person:1", outcome: "confirmed", decision_id: other })).toThrow("append-only");
    const own = confirmed(db, "acme-0001");
    expect(() => close(db, { closed_at: LATER, closed_by: "person:1", outcome: "rejected", decision_id: own })).toThrow("append-only");
    expect(() => close(db, { closed_at: LATER, closed_by: "person:2", outcome: "confirmed", decision_id: own })).toThrow("append-only");
    expect(() => close(db, { closed_at: LATER, closed_by: "person:1", outcome: "dismissed", decision_id: own })).toThrow("append-only");
    close(db, { closed_at: LATER, closed_by: "person:1", outcome: "confirmed", decision_id: own });
    expect(db.prepare("SELECT outcome, decision_id FROM trust_ask").get()).toEqual({ outcome: "confirmed", decision_id: own });
  });

  it("a rule tombstone marks the reason of an open and a closed ask, and refuses a new one", () => {
    const db = seeded();
    insert(db, "trust_ask", ask());
    tombstone(db, "rule/acme-0001");
    expect(db.prepare("SELECT reason FROM trust_ask").pluck().get()).toBe("[redacted, see tombstone]");
    close(db, { closed_at: LATER, closed_by: "person:1", outcome: "dismissed" });
    expect(() => insert(db, "trust_ask", ask())).toThrow("redacted");
  });

  it("a file at 0051 migrates to 0052 with no gap and keeps its rows", () => {
    const db = openConnection(":memory:", { mustExist: false });
    migrate(db, scopeMigrations.filter((m) => m.version <= 51), (v) => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
    });
    seeded(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'trust_ask'").get()).toBeUndefined();
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(latestVersion(scopeMigrations)).toBe(52);
    expect(schemaVersion(db)).toBe(52);
    expect(db.prepare("SELECT version FROM schema_applied WHERE version >= 51 ORDER BY version").all()).toEqual([{ version: 51 }, { version: 52 }]);
    expect(db.prepare("SELECT count(*) FROM rule_version").pluck().get()).toBe(2);
    insert(db, "trust_ask", ask());
    tombstone(db, "rule/acme-0002");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
