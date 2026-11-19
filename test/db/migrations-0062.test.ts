import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { addRule } from "../search/support.js";
import { closeStores, insert, jamieSource, openStores, tempDir, type Stores } from "../support/db.js";

// Scope migration 0062: the trust follow-up's own proposed version and the judge's kept `supported` (architecture.md
// §17.5, E-008 V7c). Invented data only.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const AT = "2026-11-19T09:00:00Z";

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
  ).run(changes.statement ?? null, changes.status ?? "proposed", changes.reason ?? "trust-refresh:reclassify", changes.changedBy ?? "policy@2026-11-v1", AT, ruleId, from);
}

describe("migration 0062: trust follow-up version and kept support", () => {
  it("admits a proposed copy marked trust-refresh:reclassify by the policy, and nothing that differs", () => {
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
      copy(db, ruleId, 1, { reason: "trust-refresh:other" });
    }).toThrow("invalid-transition");
    copy(db, ruleId, 1);
    expect(db.prepare("SELECT version, status, reason FROM rule_version WHERE rule_id = ? ORDER BY version").all(ruleId)).toEqual([
      { version: 1, status: "proposed", reason: expect.any(String) as unknown },
      { version: 2, status: "proposed", reason: "trust-refresh:reclassify" },
    ]);
  });

  it("refuses the mark after a confirmed version", () => {
    const { db, ruleId } = withProposal();
    copy(db, ruleId, 1, { status: "confirmed", reason: "confirmed by a person", changedBy: "person:anna@example.org" });
    expect(() => {
      copy(db, ruleId, 2);
    }).toThrow(/invalid-transition|refresh-changed-content/);
  });

  it("keeps a verdict per rule version, append-only, bound to an existing version", () => {
    const { db, ruleId } = withProposal();
    insert(db, "quote_supported", { rule_id: ruleId, rule_version: 1, source_version: 1, judged_at: AT });
    expect(() => insert(db, "quote_supported", { rule_id: ruleId, rule_version: 7, source_version: 1, judged_at: AT })).toThrow(/FOREIGN KEY/);
    expect(() => db.prepare("UPDATE quote_supported SET source_version = 2").run()).toThrow("append-only");
    expect(() => db.prepare("DELETE FROM quote_supported").run()).toThrow("append-only");
  });
});
