import type { Db } from "../../src/db/connection.js";
import { ftsRow } from "../../src/db/fts.js";
import { insert, ruleRow, seededScope, version, type Stores } from "../support/db.js";

function index(db: Db, seq: number, v: Record<string, string | number | null>): void {
  const row = ftsRow({ keywords: String(v.keywords), statement: String(v.statement), relations: String(v.relations), quote: String(v.quote) });
  db.prepare("DELETE FROM rule_fts WHERE rowid = ?").run(seq);
  db.prepare("INSERT INTO rule_fts (rowid, keywords, statement, relations, quote) VALUES (?, ?, ?, ?, ?)").run(seq, row.keywords, row.statement, row.relations, row.quote);
}

/**
 * Scope `acme`: acme-0001 confirmed (v2, decision confirm), acme-0002 rejected (decision reject),
 * acme-0003 proposed. Times in March (CET) and July (CEST).
 */
export function richScope(): { stores: Stores; db: Db } {
  const s = seededScope();
  const { db } = s;
  const v2 = version({ version: 2, status: "confirmed", reason: "confirmed", changed_by: "person:2", changed_at: "2026-03-14T16:02:11Z" });
  insert(db, "rule_version", v2);
  insert(db, "decision", { rule_id: "acme-0001", version: 1, kind: "confirm", origin: "grant", decided_by: "person:2", decided_by_identity: "anna@example.org", decided_at: "2026-03-14T16:02:11Z", reason: null, new_version: 2 });
  index(db, 1, v2);
  insert(db, "rule", ruleRow(2));
  insert(db, "rule_version", version({ rule_id: "acme-0002", statement: "Never ship hooks without the safety leaflet.", changed_at: "2026-07-01T08:00:00Z" }));
  insert(db, "rule_version", version({ rule_id: "acme-0002", version: 2, status: "rejected", reason: "wrong | line\n## History", changed_by: "person:2", changed_at: "2026-07-02T08:00:00Z" }));
  insert(db, "decision", { rule_id: "acme-0002", version: 1, kind: "reject", origin: "grant", decided_by: "person:2", decided_by_identity: "anna@example.org", decided_at: "2026-07-02T08:00:00Z", reason: "wrong | line\n## History", new_version: 2 });
  insert(db, "rule", ruleRow(3));
  const v3 = version({ rule_id: "acme-0003", statement: "Pallets\n## History\nfake heading inside a statement.", changed_at: "2026-07-03T08:00:00Z" });
  insert(db, "rule_version", v3);
  index(db, 3, v3);
  s.stores.scopes.recordWrite("acme");
  return s;
}

/** Adds a rule after a backup was taken: the verify must name it, not fail on it. */
export function addLaterRule(db: Db): void {
  insert(db, "rule", ruleRow(4));
  const v = version({ rule_id: "acme-0004", statement: "Later rule about crates and lids.", changed_at: "2026-10-01T08:00:00Z" });
  insert(db, "rule_version", v);
  index(db, 4, v);
}
