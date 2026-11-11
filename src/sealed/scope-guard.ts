import { existsSync } from "node:fs";
import { isSealedScope, type SealedConfig } from "../config/sealed.js";
import { openUntrusted, type Db } from "../db/connection.js";

/**
 * A scope that holds sealed rows but is no longer under `sealed.scopes` (condition of the 3a security review,
 * architecture.md §16.13): without the block entry its name rules and its refusals would silently stop binding, so start
 * refuses it instead; doctor reads no scope file and shows the service down (approved deviation, D428). Sealed rows are a
 * stored epoch or an entry; neither is ever deleted.
 */
export function holdsSealedRows(db: Db): boolean {
  // A file before migration 0040 has no sealed table, so it holds no sealed row.
  const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('sealed_recipient_set', 'sealed_entry')").get() as { n: number };
  if (tables.n < 2) return false;
  return db.prepare("SELECT 1 AS hit FROM sealed_recipient_set UNION ALL SELECT 1 FROM sealed_entry LIMIT 1").get() !== undefined;
}

/** Read only and closed again, before anything else opens the file: the check writes nothing and migrates nothing. */
function fileHoldsSealedRows(path: string): boolean {
  const db = openUntrusted(path);
  try {
    return holdsSealedRows(db);
  } finally {
    db.close();
  }
}

/** The configured scopes outside `sealed.scopes` whose file exists and holds sealed rows; `fileOf` names a scope's file. */
export function removedSealedScopes(scopes: readonly string[], sealed: SealedConfig | undefined, fileOf: (scope: string) => string): string[] {
  return scopes.filter((scope) => !isSealedScope(sealed, scope) && existsSync(fileOf(scope)) && fileHoldsSealedRows(fileOf(scope)));
}
