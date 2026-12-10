import { createHash } from "node:crypto";
import type { Db } from "../../db/connection.js";
import { statementKey } from "../../domain/kinds/same-statement.js";
import { requestOf, type StoredRow } from "../../domain/kinds/stored-request.js";

/*
 * The pair key of every version as an index (scope 0075, P-10703): what one call of the standing discard policy reads its
 * heads and partners by, so it reads every row with the key of its proposal, as the rerun's whole-scope read does (AM14).
 */

export const keyHash = (key: string): string => createHash("sha256").update(key).digest("hex");

/**
 * Keys every version written since the last call, up to the last one. `rule_version` is append-only and its rowid grows,
 * so afterwards every version has its row in `statement_key`, a version without a key (D437) none. Runs in the caller's
 * transaction; the first call after the migration, a restore or an import keys the whole stock once.
 */
export function keyStatements(db: Db, scope: string): void {
  const through = db.prepare("SELECT through_rowid FROM statement_key_mark WHERE singleton = 1").pluck().get() as number;
  const rows = db.prepare("SELECT rowid AS key_rowid, * FROM rule_version WHERE rowid > ? ORDER BY rowid").all(through) as (StoredRow & { key_rowid: number })[];
  const last = rows.at(-1);
  if (last === undefined) return;
  const insert = db.prepare("INSERT OR REPLACE INTO statement_key (rule_id, version, key_hash) VALUES (?, ?, ?)");
  for (const row of rows) {
    const key = statementKey(row.kind, requestOf(scope, row));
    if (key !== null) insert.run(row.rule_id, row.version, keyHash(key));
  }
  db.prepare("UPDATE statement_key_mark SET through_rowid = ? WHERE singleton = 1").run(last.key_rowid);
}
