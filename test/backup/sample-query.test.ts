import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectFile } from "../../src/backup/inspect.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import type { Db } from "../../src/db/connection.js";
import { ftsRow } from "../../src/db/fts.js";
import { closeStores, insert, ruleRow, seededScope, tempDir, version } from "../support/db.js";

function addRule(db: Db, seq: number, statement: string): void {
  insert(db, "rule", ruleRow(seq));
  const v = version({ rule_id: `acme-${String(seq).padStart(4, "0")}`, statement });
  insert(db, "rule_version", v);
  const row = ftsRow({ keywords: String(v.keywords), statement, relations: String(v.relations), quote: String(v.quote) });
  db.prepare("INSERT INTO rule_fts (rowid, keywords, statement, relations, quote) VALUES (?, ?, ?, ?, ?)").run(seq, row.keywords, row.statement, row.relations, row.quote);
}

describe("backup inspection: the sample query", () => {
  // Found on 2026-11-19: a scope with more than 1000 rules sharing the first word of the newest rule failed every backup,
  // since the hits came in rowid order and the newest rule, the highest rowid, fell behind the limit.
  it("finds the newest rule when more than 1000 rules share its first word", async () => {
    const { stores, db } = seededScope();
    db.transaction(() => {
      for (let seq = 2; seq <= 1202; seq++) addRule(db, seq, `Pallets rule number ${String(seq)} for the warehouse.`);
    })();
    const snapshot = join(tempDir("groundnote-sample-"), "acme.sqlite");
    await vacuumInto(stores.scopes.path("acme"), snapshot);
    closeStores(stores);
    const check = inspectFile(snapshot, "acme").checks.find((c) => c.check === "sample-query");
    expect(check).toEqual({ check: "sample-query", ok: true, detail: "acme-1202" });
  });
});
