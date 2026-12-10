import { createHash } from "node:crypto";
import type { Db } from "../../db/connection.js";
import { STATEMENT_KEY_VERSION, statementKey } from "../../domain/kinds/same-statement.js";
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
 *
 * Hashes of another {@link STATEMENT_KEY_VERSION} would let a changed key miss a partner the rerun sees, so they go and the
 * stock is keyed anew. A version whose rule or source has a tombstone is no head and no partner (`HOLDS`), and its wording
 * or `details` are gone: it gets no row (docs/redaction.md 4.2), as `source_reading` keeps nothing of an erased source.
 */
export function keyStatements(db: Db, scope: string): void {
  const mark = db.prepare("SELECT through_rowid, key_version FROM statement_key_mark WHERE singleton = 1").get() as { through_rowid: number; key_version: number };
  if (mark.key_version !== STATEMENT_KEY_VERSION) {
    db.prepare("DELETE FROM statement_key").run();
    db.prepare("UPDATE statement_key_mark SET through_rowid = 0, key_version = ? WHERE singleton = 1").run(STATEMENT_KEY_VERSION);
    mark.through_rowid = 0;
  }
  const rows = db
    .prepare(
      `SELECT rowid AS key_rowid, EXISTS (SELECT 1 FROM redaction x WHERE x.target IN ('rule/' || v.rule_id, 'source/' || v.source_id)) AS erased, v.*
         FROM rule_version v WHERE rowid > ? ORDER BY rowid`,
    )
    .all(mark.through_rowid) as (StoredRow & { key_rowid: number; erased: 0 | 1 })[];
  const last = rows.at(-1);
  if (last === undefined) return;
  const insert = db.prepare("INSERT OR REPLACE INTO statement_key (rule_id, version, key_hash) VALUES (?, ?, ?)");
  for (const row of rows) {
    if (row.erased === 1) continue;
    const key = statementKey(row.kind, requestOf(scope, row));
    if (key !== null) insert.run(row.rule_id, row.version, keyHash(key));
  }
  db.prepare("UPDATE statement_key_mark SET through_rowid = ? WHERE singleton = 1").run(last.key_rowid);
}

