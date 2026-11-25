import Database from "better-sqlite3";

export type Db = Database.Database;

/**
 * On every handle of a scope or ops file, read-only ones too (docs/redaction.md 4.1). Freed cells and
 * pages are overwritten with zeros, and large sorts stay in memory, because the OS temp directory may
 * lie outside the encrypted volume. Both are per connection, not stored in the file.
 */
export function applyStoragePragmas(db: Db): void {
  db.pragma("secure_delete = ON");
  db.pragma("temp_store = MEMORY");
}

/** What `applyStoragePragmas` left on a handle, as SQLite reports it now (`doctor` check `secure-delete`). */
export function storagePragmasOf(db: Db): { secure_delete: number; temp_store: number } {
  return { secure_delete: db.pragma("secure_delete", { simple: true }) as number, temp_store: db.pragma("temp_store", { simple: true }) as number };
}

function checkpointWasBusy(db: Db): boolean {
  const rows = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
  return rows.some((row) => row.busy !== 0);
}

/**
 * Moves the WAL into the file, rewrites the file from live content only and empties the WAL again, so
 * nothing removed before survives in free pages or WAL frames (docs/redaction.md 4.1). `busy` says a
 * reader held a checkpoint back, in which case old frames may still lie in the WAL. Not in a transaction.
 */
export function compact(db: Db): { busy: boolean } {
  const before = checkpointWasBusy(db);
  db.exec("VACUUM");
  const after = checkpointWasBusy(db);
  return { busy: before || after };
}

/**
 * `run`, its error answered by `answer` for a caller that goes on without it, except an error that cost the caller its
 * transaction (D482), which is thrown on: after a full disk, an I/O error or no memory SQLite rolls back all of it, and
 * what the caller writes next would be stored for good, the adoptions of a dry run too.
 */
export function answerError<T>(db: Db, run: () => T, answer: (error: unknown) => T): T {
  const within = db.inTransaction;
  try {
    return run();
  } catch (error) {
    if (db.inTransaction !== within) throw error;
    return answer(error);
  }
}

/** SQLite's busy family: better-sqlite3 hands out the extended code, such as `SQLITE_BUSY_SNAPSHOT`. */
export function isBusyError(error: unknown): boolean {
  return error instanceof Database.SqliteError && (error.code === "SQLITE_BUSY" || error.code.startsWith("SQLITE_BUSY_"));
}

/** `compact` without waiting; `false` when a reader, such as Litestream, is in the way, before the `VACUUM` that could not finish the job. */
export function tryCompact(db: Db): boolean {
  const timeout = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma("busy_timeout = 0");
  try {
    return !checkpointWasBusy(db) && !compact(db).busy;
  } catch (error) {
    if (isBusyError(error)) return false;
    throw error;
  } finally {
    db.pragma(`busy_timeout = ${String(timeout)}`);
  }
}

/** Every FTS5 table of the file; `fts5vocab` instances are not among them. */
export function fts5Tables(db: Db): string[] {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%USING fts5(%'").pluck().all() as string[];
}

/**
 * Opens a file that is not the live one (a backup, a restored copy) as untrusted: read-only, so no
 * trigger can fire; `trusted_schema = OFF`, so views, triggers, defaults and index expressions in its
 * schema cannot call unsafe functions; `cell_size_check = ON`, so a crafted page is an error and not a
 * wrong read. Extension loading stays off (never enabled here).
 */
export function openUntrusted(path: string): Db {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.pragma("trusted_schema = OFF");
    db.pragma("cell_size_check = ON");
    applyStoragePragmas(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** A database of its own in memory, with the pragmas of every handle. */
export function openInMemory(): Db {
  const db = new Database(":memory:");
  applyStoragePragmas(db);
  return db;
}

/** Opens a file with the pragmas every Groundnote connection uses (architecture section 4). */
export function openConnection(path: string, options: { mustExist: boolean }): Db {
  const db = new Database(path, { fileMustExist: options.mustExist });
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    db.pragma("synchronous = NORMAL");
    db.pragma("foreign_keys = ON");
    // INSERT OR REPLACE deletes the conflicting row without firing DELETE triggers unless
    // recursive triggers are on; without this the append-only triggers can be bypassed.
    db.pragma("recursive_triggers = ON");
    applyStoragePragmas(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
