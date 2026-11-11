import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { Logger } from "../log.js";
import { openConnection, openUntrusted, storagePragmasOf, type Db } from "./connection.js";
import { latestVersion, migrate, MigrationGapError, schemaVersion } from "./migrate.js";
import { scopeMigrations } from "./migrations/scope/index.js";
import type { OpsStore } from "./ops-store.js";

export type LockReason =
  | "not-configured"
  | "file-missing"
  | "quick-check-failed"
  | "schema-unknown"
  | "schema-gap"
  | "scope-mismatch"
  | "versions-missing"
  | "redaction-replay-failed";

/** The scope cannot be served until restart (`503 scope-locked`). */
export class ScopeLockedError extends Error {
  constructor(
    readonly scope: string,
    readonly reason: LockReason,
  ) {
    super(`scope ${scope} is locked: ${reason}`);
    this.name = "ScopeLockedError";
  }
}

/** The scope is configured but `groundnote scope create` has not run yet. */
export class ScopeNotCreatedError extends Error {
  constructor(readonly scope: string) {
    super(`scope ${scope} has not been created`);
    this.name = "ScopeNotCreatedError";
  }
}

export type CreateResult = "created" | "exists" | "not-configured";

export interface ScopeStoreOptions {
  dataDir: string;
  scopes: readonly string[];
  ops: OpsStore;
  now: () => Date;
  log: Logger;
  /** Called after every committed write that went through {@link ScopeStore.recordWrite} (vector index catch-up). */
  onWrite?: (scope: string) => void;
  /** After the open check, before the scope answers (docs/redaction.md §7). A throw locks the scope. */
  afterOpen?: (scope: string, db: Db) => void;
  /**
   * Right after the migrations of an open, in their path: what a migration cannot do in SQL (D411, the rehash of
   * migration 0034). A throw fails this open without a lock; the next open tries again.
   */
  afterMigrate?: (scope: string, db: Db) => void;
}

const SUFFIX = ".sqlite";

/** The file of a scope under the data dir, also for a check that runs before the store exists. */
export function scopeFile(dataDir: string, scope: string): string {
  return join(dataDir, "scopes", `${scope}${SUFFIX}`);
}

/**
 * Rows the empty-file lock counts (invariant 7, D63): rule and entity versions, stored links and
 * reviews. All four only ever grow, so a smaller sum means the file lost data.
 */
export function countVersions(db: Db): number {
  const row = db
    .prepare(
      `SELECT (SELECT count(*) FROM rule_version) + (SELECT count(*) FROM entity_version)
            + (SELECT count(*) FROM link) + (SELECT count(*) FROM review) AS n`,
    )
    .get() as { n: number };
  return row.n;
}

export class ScopeStore {
  private readonly dir: string;
  private readonly configured: ReadonlySet<string>;
  private readonly handles = new Map<string, Db>();
  private readonly locks = new Map<string, LockReason>();

  constructor(private readonly options: ScopeStoreOptions) {
    this.dir = join(options.dataDir, "scopes");
    this.configured = new Set(options.scopes);
  }

  get dataDir(): string {
    return this.options.dataDir;
  }

  path(scope: string): string {
    return scopeFile(this.options.dataDir, scope);
  }

  isConfigured(scope: string): boolean {
    return this.configured.has(scope);
  }

  configuredScopes(): readonly string[] {
    return this.options.scopes;
  }

  /** The scope file exists on disk. */
  exists(scope: string): boolean {
    return this.isConfigured(scope) && existsSync(this.path(scope));
  }

  lockReason(scope: string): LockReason | undefined {
    return this.locks.get(scope);
  }

  /** Files in `data/scopes/` that are not configured scopes; logged as warnings. */
  warnUnknownFiles(): string[] {
    if (!existsSync(this.dir)) return [];
    const unknown = readdirSync(this.dir)
      .filter((f) => f.endsWith(SUFFIX))
      .map((f) => f.slice(0, -SUFFIX.length))
      .filter((name) => !this.configured.has(name))
      .sort();
    for (const file of unknown) {
      this.options.log.warn("scope-file-ignored", { file: `${file}${SUFFIX}` });
    }
    return unknown;
  }

  /** Creates the file, runs migrations, writes `meta` and the `backup_state` row (count 0). */
  create(scope: string): CreateResult {
    if (!this.isConfigured(scope)) return "not-configured";
    if (existsSync(this.path(scope)) || this.options.ops.getBackupState(scope) !== undefined) {
      return "exists";
    }
    mkdirSync(this.dir, { recursive: true });
    const db = openConnection(this.path(scope), { mustExist: false });
    try {
      migrate(db, scopeMigrations, (version) => {
        db.prepare(
          "INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, ?, ?, ?)",
        ).run(scope, version, this.options.now().toISOString());
      }, this.logCompactBusy(scope));
    } finally {
      db.close();
    }
    this.options.ops.insertBackupState(scope);
    return "created";
  }

  /** Opens a scope after the open check of section 4.3; cached until `close()`. */
  open(scope: string): Db {
    const locked = this.locks.get(scope);
    if (locked !== undefined) throw new ScopeLockedError(scope, locked);
    const cached = this.handles.get(scope);
    if (cached !== undefined) return cached;
    if (!this.isConfigured(scope)) this.lock(scope, "not-configured");

    const remembered = this.options.ops.getBackupState(scope);
    if (!existsSync(this.path(scope))) {
      if (remembered === undefined) throw new ScopeNotCreatedError(scope);
      this.lock(scope, "file-missing");
    }

    let db: Db;
    try {
      db = openConnection(this.path(scope), { mustExist: true });
    } catch (error) {
      if (error instanceof Database.SqliteError) this.lock(scope, "quick-check-failed");
      throw error;
    }
    try {
      this.check(scope, db, remembered?.versionCount ?? 0);
    } catch (error) {
      db.close();
      throw error;
    }
    this.handles.set(scope, db);
    return db;
  }

  /**
   * Reads a scope file without opening it for the service: read-only, no migration, no check and no cached handle, so
   * the first request still opens and checks the file as before. Undefined for a missing file. The start reads open
   * Message Batches through it (D415).
   */
  peek<T>(scope: string, read: (db: Db) => T): T | undefined {
    if (!existsSync(this.path(scope))) return undefined;
    // Read-only with the storage pragmas of every handle; the live file is read like any other here, nothing is written.
    const db = openUntrusted(this.path(scope));
    try {
      return read(db);
    } finally {
      db.close();
    }
  }

  /** Raises the remembered version count after a committed write to the scope. */
  recordWrite(scope: string): void {
    this.options.ops.raiseVersionCount(scope, countVersions(this.open(scope)));
    this.options.onWrite?.(scope);
  }

  /**
   * The journal holds a redaction this file did not take, and the process goes on: nothing of the scope
   * is served until a restart replays it (docs/redaction.md §7).
   */
  lockAfterFailedRedaction(scope: string): void {
    this.handles.get(scope)?.close();
    this.handles.delete(scope);
    this.locks.set(scope, "redaction-replay-failed");
    this.options.log.error("scope-locked", { scope, reason: "redaction-replay-failed" });
  }

  /** The live pragmas of every open handle, for `GET /ops/status`. */
  storagePragmas(): { file: string; secure_delete: number; temp_store: number }[] {
    return [...this.handles].map(([scope, db]) => ({ file: `scopes/${scope}.sqlite`, ...storagePragmasOf(db) }));
  }

  close(): void {
    for (const db of this.handles.values()) db.close();
    this.handles.clear();
  }

  private check(scope: string, db: Db, rememberedVersions: number): void {
    let quick: unknown;
    try {
      quick = db.pragma("quick_check", { simple: true });
    } catch (error) {
      if (error instanceof Database.SqliteError) this.lock(scope, "quick-check-failed");
      throw error;
    }
    if (quick !== "ok") this.lock(scope, "quick-check-failed");

    const version = schemaVersion(db);
    if (version === 0 || version > latestVersion(scopeMigrations)) this.lock(scope, "schema-unknown");
    const meta = db.prepare("SELECT scope FROM meta WHERE singleton = 1").get() as
      | { scope: string }
      | undefined;
    if (meta?.scope !== scope) this.lock(scope, "scope-mismatch");
    try {
      migrate(db, scopeMigrations, () => {
        throw new Error("an existing scope file has no meta row");
      }, this.logCompactBusy(scope));
    } catch (error) {
      if (error instanceof MigrationGapError) this.lock(scope, "schema-gap");
      throw error;
    }
    this.options.afterMigrate?.(scope, db);

    if (countVersions(db) < rememberedVersions) this.lock(scope, "versions-missing");
    this.runAfterOpen(scope, db);
  }

  private runAfterOpen(scope: string, db: Db): void {
    try {
      this.options.afterOpen?.(scope, db);
    } catch (error) {
      // the code only: a message of a forged file is no log line
      this.options.log.error("redaction-replay-failed", { scope, code: error instanceof Database.SqliteError ? error.code : "error" });
      this.lock(scope, "redaction-replay-failed");
    }
  }

  private logCompactBusy(scope: string): (version: number) => void {
    return (version) => {
      this.options.log.warn("compact-busy", { scope, version });
    };
  }

  private lock(scope: string, reason: LockReason): never {
    this.locks.set(scope, reason);
    this.options.log.error("scope-locked", { scope, reason });
    throw new ScopeLockedError(scope, reason);
  }
}
