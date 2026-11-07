import { compact, isBusyError, type Db } from "./connection.js";

export interface Migration {
  version: number;
  sql: string;
  /** Once after this migration committed: {@link compact}. A crash before it needs no record. */
  afterCommit?: "vacuum";
  /** Runs first, in the migration's transaction, on the schema the file really has. Throws to abort. */
  build?: (db: Db) => string;
}

export class UnknownSchemaVersionError extends Error {
  constructor(
    readonly found: number,
    readonly known: number,
  ) {
    super(`schema_version ${String(found)} is newer than the known ${String(known)}`);
    this.name = "UnknownSchemaVersionError";
  }
}

/** A known migration at or below `schema_version` never ran in this file (docs/feeders.md §5.1). */
export class MigrationGapError extends Error {
  constructor(
    readonly missing: readonly number[],
    readonly found: number,
  ) {
    super(`migrations ${missing.join(", ")} never ran in this file, which is at schema_version ${String(found)}`);
    this.name = "MigrationGapError";
  }
}

export function latestVersion(migrations: readonly Migration[]): number {
  return migrations.reduce((max, m) => Math.max(max, m.version), 0);
}

/** 0 for a file without `meta` (fresh), otherwise `meta.schema_version`. */
export function schemaVersion(db: Db): number {
  const table = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (table === undefined) return 0;
  const row = db.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get() as
    | { schema_version: number }
    | undefined;
  return row?.schema_version ?? 0;
}

/** A reader in the way of `compact` is no failed open (docs/redaction.md 4.1): the caller logs it. */
function runAfterCommit(db: Db, migration: Migration, onCompactBusy?: (version: number) => void): void {
  if (migration.afterCommit !== "vacuum") return;
  let busy: boolean;
  try {
    busy = compact(db).busy;
  } catch (error) {
    if (!isBusyError(error)) throw error;
    busy = true;
  }
  if (busy) onCompactBusy?.(migration.version);
}

export const LEDGER_SQL = "CREATE TABLE schema_applied (version INTEGER PRIMARY KEY, applied_at TEXT)";

/**
 * The runner's own ledger of what ran in this file. A file from before the ledger is filled once
 * with every known migration up to its `schema_version`, the only state that can be shown; those
 * rows have no `applied_at`.
 */
function ensureLedger(db: Db, migrations: readonly Migration[], current: number): void {
  const present = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_applied'")
    .get();
  if (present !== undefined) return;
  db.transaction(() => {
    db.exec(LEDGER_SQL);
    const insert = db.prepare("INSERT INTO schema_applied (version, applied_at) VALUES (?, NULL)");
    for (const m of migrations) if (m.version <= current) insert.run(m.version);
  })();
}

/**
 * Applies every migration above the current schema version, each in its own transaction.
 * `createMeta` writes the `meta` row after the first migration created the table. A known
 * migration at or below that version which the ledger does not list stops the run with
 * `MigrationGapError`: skipping it would leave the file without its schema, silently.
 */
export function migrate(
  db: Db,
  migrations: readonly Migration[],
  createMeta: (version: number) => void,
  onCompactBusy?: (version: number) => void,
): void {
  const known = latestVersion(migrations);
  const current = schemaVersion(db);
  if (current > known) throw new UnknownSchemaVersionError(current, known);
  ensureLedger(db, migrations, current);
  const applied = new Set(
    (db.prepare("SELECT version FROM schema_applied").all() as { version: number }[]).map((row) => row.version),
  );
  const missing = migrations
    .filter((m) => m.version <= current && !applied.has(m.version))
    .map((m) => m.version)
    .sort((a, b) => a - b);
  if (missing.length > 0) throw new MigrationGapError(missing, current);
  const pending = migrations
    .filter((m) => m.version > current)
    .sort((a, b) => a.version - b.version);
  for (const m of pending) {
    db.transaction(() => {
      if (m.build !== undefined) db.exec(m.build(db));
      db.exec(m.sql);
      const updated = db
        .prepare("UPDATE meta SET schema_version = ? WHERE singleton = 1")
        .run(m.version);
      if (updated.changes === 0) createMeta(m.version);
      db.prepare("INSERT INTO schema_applied (version, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").run(m.version);
    })();
    runAfterCommit(db, m, onCompactBusy);
  }
}
