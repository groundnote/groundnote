import type { Db } from "../db/connection.js";
import { normalize } from "./normalize.js";

export const ALIAS_SEPARATOR = " | ";

/** Only writer of `entity_fts` (AT5): rowid = entity.seq, normalized name and aliases of the current version. */
export function writeEntityFts(db: Db, seq: number, name: string, aliases: readonly string[]): void {
  db.prepare("DELETE FROM entity_fts WHERE rowid = ?").run(seq);
  db.prepare("INSERT INTO entity_fts (rowid, name, aliases) VALUES (?, ?, ?)").run(
    seq,
    normalize(name),
    aliases.map(normalize).join(ALIAS_SEPARATOR),
  );
}

/** A redacted entity has no index row, so `entity_resolve` cannot hit it (docs/redaction.md 4.2). Rows removed. */
export function removeEntityFts(db: Db, seq: number): number {
  return db.prepare("DELETE FROM entity_fts WHERE rowid = ?").run(seq).changes;
}
