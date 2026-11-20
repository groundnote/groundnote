import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { addRule } from "../search/support.js";
import { closeStores, insert, jamieSource, openStores, tempDir, type Stores } from "../support/db.js";

// Scope migration 0066: the approval rerun's own proposed version and its journal (approval-modes.md §2, third
// exception, D455). Invented data only.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const AT = "2026-11-20T09:00:00Z";

function withProposal(): { db: Db; ruleId: string } {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  insert(db, "source", jamieSource());
  const ruleId = addRule(db, { status: "proposed", sourceId: "jamie:m1", quote: "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.", timestampS: 10 });
  return { db, ruleId };
}

/** A copy of version `from` as version `from + 1`, with the given changes. */
function copy(db: Db, ruleId: string, from: number, changes: { reason?: string; changedBy?: string; status?: string; statement?: string } = {}): void {
  db.prepare(
    `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
       said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
       changed_by, changed_at, details, reading)
     SELECT rule_id, version + 1, kind, coalesce(?, statement), source_id, quote, timestamp_s, source_link, said_at, speaker, relations,
       keywords, valid_from, NULL, expires_on, supersedes, NULL, ?, ?, ?, ?, details, reading
     FROM rule_version WHERE rule_id = ? AND version = ?`,
  ).run(changes.statement ?? null, changes.status ?? "proposed", changes.reason ?? "policy-rerun:reclassify", changes.changedBy ?? "policy@r15", AT, ruleId, from);
}

function run(db: Db): number {
  return Number(db.prepare("INSERT INTO approval_rerun (started_at, started_by, after_seq, mode, ruleset) VALUES (?, 'ops', 0, 'autonomous', 'r15')").run(AT).lastInsertRowid);
}

/** The rerun's adoption of version 2 as version 3, as `adopt()` writes it. */
function adopted(db: Db, ruleId: string, origin: "auto" | "grant" = "auto"): number {
  const classification =
    origin === "auto"
      ? Number(
          insert(db, "classification", {
            rule_id: ruleId, version: 2, ruleset: "r15", mode: "autonomous", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]", sender: "internal",
            sender_basis: "dmarc-pass", model: null, outcome: "auto", reasons: "[]", basis: "mode-autonomous", classified_at: AT, trust: null, trust_bases: "[]",
          }).lastInsertRowid,
        )
      : null;
  copy(db, ruleId, 2, { status: "confirmed", reason: "auto-adopted by policy@r15 (autonomous)", changedBy: origin === "auto" ? "policy@r15" : "person:anna@example.org" });
  const decision = insert(db, "decision", {
    rule_id: ruleId,
    version: 2,
    kind: "confirm",
    origin,
    decided_by: origin === "auto" ? "policy@r15" : "person:anna@example.org",
    decided_by_identity: origin === "auto" ? null : "anna@example.org",
    decided_at: AT,
    reason: null,
    new_version: 3,
    mode: origin === "auto" ? "autonomous" : null,
    classification_id: classification,
  });
  return Number(decision.lastInsertRowid);
}

describe("migration 0066: approval rerun version and journal", () => {
  it("admits a proposed copy marked policy-rerun:reclassify by the policy only, and nothing that differs", () => {
    const { db, ruleId } = withProposal();
    expect(() => {
      copy(db, ruleId, 1, { changedBy: "person:anna@example.org" });
    }).toThrow("invalid-transition");
    expect(() => {
      copy(db, ruleId, 1, { changedBy: "feeder-refresh@feeder:mail" });
    }).toThrow("invalid-transition");
    expect(() => {
      copy(db, ruleId, 1, { statement: "Haken nie ohne Lieferzeit bestellen." });
    }).toThrow("refresh-changed-content");
    expect(() => {
      copy(db, ruleId, 1, { reason: "policy-rerun:other" });
    }).toThrow("invalid-transition");
    copy(db, ruleId, 1);
    // The trust follow-up's mark of 0062 stays admitted beside it.
    copy(db, ruleId, 2, { reason: "trust-refresh:reclassify" });
    expect(db.prepare("SELECT version, reason FROM rule_version WHERE rule_id = ? ORDER BY version").all(ruleId)).toEqual([
      { version: 1, reason: expect.any(String) as unknown },
      { version: 2, reason: "policy-rerun:reclassify" },
      { version: 3, reason: "trust-refresh:reclassify" },
    ]);
  });

  it("refuses the mark after a confirmed version", () => {
    const { db, ruleId } = withProposal();
    copy(db, ruleId, 1, { status: "confirmed", reason: "confirmed by a person", changedBy: "person:anna@example.org" });
    expect(() => {
      copy(db, ruleId, 2);
    }).toThrow(/invalid-transition|refresh-changed-content/);
  });

  it("keeps runs and adoptions append-only, an adoption bound to an auto decision of the confirmed version, once", () => {
    const { db, ruleId } = withProposal();
    expect(() => db.prepare("INSERT INTO approval_rerun (started_at, started_by, after_seq, mode, ruleset) VALUES (?, 'agent', 0, 'autonomous', 'r15')").run(AT)).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO approval_rerun (started_at, started_by, after_seq, mode, ruleset) VALUES (?, 'ops', 0, 'autonomous', '2026-v1')").run(AT)).toThrow(/CHECK/);
    const id = run(db);
    copy(db, ruleId, 1);
    const decision = adopted(db, ruleId);
    const record = (version: number, decisionId: number) => db.prepare("INSERT INTO approval_rerun_adoption (run_id, rule_id, version, decision_id) VALUES (?, ?, ?, ?)").run(id, ruleId, version, decisionId);
    expect(() => record(2, decision)).toThrow("not-an-auto-adoption");
    record(3, decision);
    expect(() => record(3, decision)).toThrow(/UNIQUE/);
    expect(() => db.prepare("INSERT INTO approval_rerun_adoption (run_id, rule_id, version, decision_id) VALUES (99, ?, 3, ?)").run(ruleId, decision)).toThrow(/UNIQUE|FOREIGN KEY/);
    for (const table of ["approval_rerun", "approval_rerun_adoption"]) {
      expect(() => db.prepare(`UPDATE ${table} SET rowid = rowid`).run(), table).toThrow("append-only");
      expect(() => db.prepare(`DELETE FROM ${table}`).run(), table).toThrow("append-only");
    }
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("refuses an adoption row for an auto confirm of another copy than the rerun's", () => {
    const { db, ruleId } = withProposal();
    const id = run(db);
    copy(db, ruleId, 1, { reason: "trust-refresh:reclassify" });
    const decision = adopted(db, ruleId);
    expect(() => db.prepare("INSERT INTO approval_rerun_adoption (run_id, rule_id, version, decision_id) VALUES (?, ?, 3, ?)").run(id, ruleId, decision)).toThrow("not-an-auto-adoption");
  });

  it("refuses an adoption row for a person's confirm", () => {
    const { db, ruleId } = withProposal();
    const id = run(db);
    copy(db, ruleId, 1, { reason: "trust-refresh:reclassify" });
    const decision = adopted(db, ruleId, "grant");
    expect(() => db.prepare("INSERT INTO approval_rerun_adoption (run_id, rule_id, version, decision_id) VALUES (?, ?, 3, ?)").run(id, ruleId, decision)).toThrow("not-an-auto-adoption");
  });
});
