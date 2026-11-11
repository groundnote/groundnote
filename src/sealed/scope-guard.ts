import { isSealedScope, type SealedConfig } from "../config/sealed.js";
import type { Db } from "../db/connection.js";

/**
 * A scope that holds sealed rows but is no longer under `sealed.scopes` (condition of the 3a security review,
 * architecture.md §16.13): without the block entry its name rules and its refusals would silently stop binding, so start
 * and doctor refuse it instead. Sealed rows are a stored epoch or an entry; neither is ever deleted.
 */
export function holdsSealedRows(db: Db): boolean {
  return db.prepare("SELECT 1 AS hit FROM sealed_recipient_set UNION ALL SELECT 1 FROM sealed_entry LIMIT 1").get() !== undefined;
}

/** The configured scopes outside `sealed.scopes` whose file holds sealed rows; `open` is called only for existing files. */
export function removedSealedScopes(scopes: readonly string[], sealed: SealedConfig | undefined, exists: (scope: string) => boolean, open: (scope: string) => Db): string[] {
  return scopes.filter((scope) => !isSealedScope(sealed, scope) && exists(scope) && holdsSealedRows(open(scope)));
}
