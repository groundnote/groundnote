import { createHash } from "node:crypto";
import { z } from "zod";
import { join } from "node:path";
import { openConnection, type Db } from "./connection.js";
import { migrate } from "./migrate.js";
import { opsMigrations } from "./migrations/ops/index.js";

export const RIGHTS = ["read", "propose", "decide", "redact", "extract", "handoff", "sealed-write"] as const;
export type Right = (typeof RIGHTS)[number];
export type GrantKind = "person" | "service" | "agent";
export type GrantAuth = "email" | "access-service" | "bearer" | "access-agent" | "agent-bearer";

/** Longest lifetime of an agent grant (D433): `expires_at` lies at most this many days of 24 h after `created_at`. */
export const AGENT_MAX_DAYS = 90;

export interface Grant {
  id: string;
  kind: GrantKind;
  auth: GrantAuth;
  identity: string;
  scopes: string[];
  rights: Right[];
  label: string | null;
  active: boolean;
  createdAt: string;
  disabledAt: string | null;
  /** UTC instant from which an agent grant is refused while it stays active (§5.4); null for person and service. */
  expiresAt: string | null;
}

export type NewGrant =
  | { kind: "person"; auth: "email"; identity: string; scopes: string[]; rights: Right[]; label: string | null }
  | {
      kind: "service";
      auth: "access-service" | "bearer";
      identity: string;
      scopes: string[];
      rights: Right[];
      label: string | null;
    }
  | {
      kind: "agent";
      auth: "access-agent" | "agent-bearer";
      identity: string;
      scopes: string[];
      rights: ["read"];
      label: string | null;
      /** UTC instant (`toISOString` form), after `created_at` and at most {@link AGENT_MAX_DAYS} days later. */
      expiresAt: string;
    };

export interface BackupState {
  scope: string;
  createdAt: string;
  versionCount: number;
  countedAt: string;
  verifiedAt: string | null;
  verifyOk: boolean | null;
  /** Append-only row counts of the last backup that passed verification; the floor for the next. */
  verifiedCounts: Record<string, number> | null;
  /** Last successful copy of this scope by `backup run` (copy only). */
  lastBackupAt: string | null;
  /** The ciphertext the last copy of `backup run` left; verify and probe compare it (docs/redaction.md section 8). */
  lastCopySha256: string | null;
  probedAt: string | null;
  probeOk: boolean | null;
  exportedAt: string | null;
  exportSha256: string | null;
}

export interface ProbeRecord {
  ok: boolean;
  result: unknown;
  /** Only for a passed probe: the restored backup's append-only counts, the next floor. */
  counts: Record<string, number> | null;
  /** The nightly export archive written by this probe, if any. */
  exported: { sha256: string } | null;
}

export type BackupRunKind = "run" | "probe";

export interface BackupRun {
  seq: number;
  kind: BackupRunKind;
  backupKind: "copy" | "litestream";
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  result: unknown;
}

export type NewBackupRun = Omit<BackupRun, "seq">;

export type RedactionCategory = "erasure-request" | "confidential" | "capture-error" | "other";
export type PurgeState = "journaled" | "purged" | "pending" | "litestream";

/** One tombstone in the journal (docs/redaction.md §7): the intent record a scope file converges to. */
export interface JournalEntry {
  id: string;
  scope: string;
  seq: number;
  target: string;
  category: RedactionCategory;
  decidedBy: string;
  decidedByIdentity: string;
  redactedAt: string;
  rotateRequested: boolean;
}

/** One row of the key table: ids and public recipients, never identities (docs/redaction.md section 9). */
export interface ScopeKey {
  scope: string;
  keyId: string;
  recipient: string;
  createdAt: string;
  rotatedAt: string | null;
  discardedAt: string | null;
}

export interface NewKey {
  scope: string;
  keyId: string;
  recipient: string;
}

/** The key that decrypted a copy in a passed verify or probe, and when. */
export interface KeyProof {
  keyId: string;
  at: string;
}

interface ScopeKeyRow {
  scope: string;
  key_id: string;
  recipient: string;
  created_at: string;
  rotated_at: string | null;
  discarded_at: string | null;
}

function toScopeKey(row: ScopeKeyRow): ScopeKey {
  return { scope: row.scope, keyId: row.key_id, recipient: row.recipient, createdAt: row.created_at, rotatedAt: row.rotated_at, discardedAt: row.discarded_at };
}

export interface VerifyRecord {
  ok: boolean;
  result: unknown;
  /** Only for a passed verification; a failed one keeps the previous floor. */
  counts: Record<string, number> | null;
}

interface GrantRow {
  id: string;
  kind: GrantKind;
  auth: GrantAuth;
  identity: string;
  scopes: string;
  rights: string;
  label: string | null;
  active: number;
  created_at: string;
  disabled_at: string | null;
  expires_at: string | null;
}

interface BackupStateRow {
  scope: string;
  created_at: string;
  version_count: number;
  counted_at: string;
  verified_at: string | null;
  verify_ok: number | null;
  verified_counts: string | null;
  last_backup_at: string | null;
  last_copy_sha256: string | null;
  probed_at: string | null;
  probe_ok: number | null;
  exported_at: string | null;
  export_sha256: string | null;
}

interface BackupRunRow {
  seq: number;
  kind: BackupRunKind;
  backup_kind: "copy" | "litestream";
  started_at: string;
  finished_at: string;
  ok: number;
  result: string;
}

function toBackupRun(row: BackupRunRow): BackupRun {
  return {
    seq: row.seq,
    kind: row.kind,
    backupKind: row.backup_kind,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ok: row.ok === 1,
    result: JSON.parse(row.result) as unknown,
  };
}

const flag = (value: number | null): boolean | null => (value === null ? null : value === 1);

const Counts = z.record(z.string(), z.number().int().nonnegative());

/** Identity stored for a service bearer: SHA-256 hex. The plaintext is never stored. */
export function bearerIdentity(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Rights as canonical JSON array (fixed order, no duplicates), as the `grant` CHECK expects. */
export function canonicalRights(rights: readonly Right[]): Right[] {
  return RIGHTS.filter((r) => rights.includes(r));
}

function parseStringArray(json: string): string[] {
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) {
    throw new Error("grant column is not a string array");
  }
  return value;
}

function isRight(value: string): value is Right {
  return (RIGHTS as readonly string[]).includes(value);
}

function toGrant(row: GrantRow): Grant {
  const rights = parseStringArray(row.rights);
  if (!rights.every(isRight)) throw new Error(`grant ${row.id} has an unknown right`);
  return {
    id: row.id,
    kind: row.kind,
    auth: row.auth,
    identity: row.identity,
    scopes: parseStringArray(row.scopes),
    rights,
    label: row.label,
    active: row.active === 1,
    createdAt: row.created_at,
    disabledAt: row.disabled_at,
    expiresAt: row.expires_at,
  };
}

/**
 * The `expires_at` of a new grant, or a RangeError: an agent's must be a UTC instant in `toISOString` form after
 * `createdAt` and at most {@link AGENT_MAX_DAYS} days later. The caller (`POST /ops/grants`) bounds whole days.
 */
function grantExpiry(input: NewGrant, createdAt: Date): string | null {
  if (input.kind !== "agent") return null;
  const expires = new Date(input.expiresAt);
  if (Number.isNaN(expires.getTime()) || expires.toISOString() !== input.expiresAt) {
    throw new RangeError("agent grant expires_at is not a UTC instant");
  }
  const lifetime = expires.getTime() - createdAt.getTime();
  if (lifetime <= 0 || lifetime > AGENT_MAX_DAYS * 86_400_000) {
    throw new RangeError(`agent grant expires_at is not within ${String(AGENT_MAX_DAYS)} days after creation`);
  }
  return input.expiresAt;
}

const OPS_FILE = "ops.sqlite";

interface JournalRow {
  id: string;
  scope: string;
  seq: number;
  target: string;
  category: RedactionCategory;
  decided_by: string;
  decided_by_identity: string;
  redacted_at: string;
  rotate_requested: number;
}

/**
 * The journal of one scope, in `seq` order, on any handle of an `ops.sqlite`: also read-only on a file
 * older than ops migration 0005, which knows no redaction.
 */
export function readRedactionJournal(db: Db, scope: string): JournalEntry[] {
  const present = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'redaction_log'").get();
  if (present === undefined) return [];
  const rows = db.prepare("SELECT * FROM redaction_log WHERE scope = ? ORDER BY seq").all(scope) as JournalRow[];
  return rows.map((row) => ({
    id: row.id,
    scope: row.scope,
    seq: row.seq,
    target: row.target,
    category: row.category,
    decidedBy: row.decided_by,
    decidedByIdentity: row.decided_by_identity,
    redactedAt: row.redacted_at,
    rotateRequested: row.rotate_requested === 1,
  }));
}

const hasTable = (db: Db, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** The keys an `ops.sqlite` records as discarded for an owner; also on a handle of a file that is not the live one, which may predate the table. */
export function readDiscardedKeyIds(db: Db, owner: string): string[] {
  if (!hasTable(db, "scope_key")) return [];
  return db.prepare("SELECT key_id FROM scope_key WHERE scope = ? AND discarded_at IS NOT NULL").pluck().all(owner) as string[];
}

/** What `restore --ops` compares between a copy and the current state (docs/redaction.md 7.2); ids and refs only. */
export interface OpsFileState {
  entries: ReadonlySet<string>;
  discards: ReadonlySet<string>;
  disabled: ReadonlySet<string>;
  active: ReadonlySet<string>;
}

/** The same on a handle of any `ops.sqlite`; a file older than a table records nothing of it. */
export function readOpsFileState(db: Db): OpsFileState {
  const pairs = (sql: string): Set<string> => new Set((db.prepare(sql).all() as { a: string; b: string }[]).map((row) => `${row.a}\0${row.b}`));
  const grants = (active: number): Set<string> => new Set(db.prepare("SELECT id FROM grant WHERE active = ?").pluck().all(active) as string[]);
  return {
    entries: hasTable(db, "redaction_log") ? pairs("SELECT id AS a, target AS b FROM redaction_log") : new Set(),
    discards: hasTable(db, "scope_key") ? pairs("SELECT scope AS a, key_id AS b FROM scope_key WHERE discarded_at IS NOT NULL") : new Set(),
    disabled: grants(0),
    active: grants(1),
  };
}

/** A search-log row to clear in another scope: its id is random and holds no content (docs/redaction.md 4.4). */
export interface ForeignScrub {
  scope: string;
  logId: string;
}

export class OpsStore {
  private constructor(
    readonly db: Db,
    private readonly now: () => Date,
  ) {}

  static open(dataDir: string, now: () => Date): OpsStore {
    const db = openConnection(join(dataDir, OPS_FILE), { mustExist: false });
    try {
      migrate(db, opsMigrations, (version) => {
        db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(
          version,
          now().toISOString(),
        );
      });
    } catch (error) {
      db.close();
      throw error;
    }
    return new OpsStore(db, now);
  }

  close(): void {
    this.db.close();
  }

  /** A second active grant for the same `(auth, identity)` throws `SQLITE_CONSTRAINT_UNIQUE` (`409 grant-exists`). */
  createGrant(input: NewGrant): Grant {
    const insert = this.db.transaction((): Grant => {
      const createdAt = this.now();
      const expiresAt = grantExpiry(input, createdAt);
      const next = this.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM grant").get() as {
        seq: number;
      };
      const id = `${input.kind}:${String(next.seq)}`;
      this.db
        .prepare(
          `INSERT INTO grant (seq, id, kind, auth, identity, scopes, rights, label, active, created_at, disabled_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?)`,
        )
        .run(
          next.seq,
          id,
          input.kind,
          input.auth,
          input.identity,
          JSON.stringify([...new Set(input.scopes)].sort()),
          JSON.stringify(canonicalRights(input.rights)),
          input.label,
          createdAt.toISOString(),
          expiresAt,
        );
      const created = this.getGrant(id);
      if (created === undefined) throw new Error(`grant ${id} vanished after insert`);
      return created;
    });
    return insert();
  }

  getGrant(id: string): Grant | undefined {
    const row = this.db.prepare("SELECT * FROM grant WHERE id = ?").get(id) as GrantRow | undefined;
    return row === undefined ? undefined : toGrant(row);
  }

  findActiveGrant(auth: GrantAuth, identity: string): Grant | undefined {
    const row = this.db
      .prepare("SELECT * FROM grant WHERE auth = ? AND identity = ? AND active = 1")
      .get(auth, identity) as GrantRow | undefined;
    return row === undefined ? undefined : toGrant(row);
  }

  /** Disables a grant for good. Disabling a disabled grant changes nothing. */
  disableGrant(id: string): Grant | undefined {
    const grant = this.getGrant(id);
    if (!grant?.active) return grant;
    this.db
      .prepare("UPDATE grant SET active = 0, disabled_at = ? WHERE id = ?")
      .run(this.now().toISOString(), id);
    return this.getGrant(id);
  }

  getBackupState(scope: string): BackupState | undefined {
    const row = this.db.prepare("SELECT * FROM backup_state WHERE scope = ?").get(scope) as
      | BackupStateRow
      | undefined;
    if (row === undefined) return undefined;
    return {
      scope: row.scope,
      createdAt: row.created_at,
      versionCount: row.version_count,
      countedAt: row.counted_at,
      verifiedAt: row.verified_at,
      verifyOk: flag(row.verify_ok),
      verifiedCounts: row.verified_counts === null ? null : Counts.parse(JSON.parse(row.verified_counts)),
      lastBackupAt: row.last_backup_at,
      lastCopySha256: row.last_copy_sha256,
      probedAt: row.probed_at,
      probeOk: flag(row.probe_ok),
      exportedAt: row.exported_at,
      exportSha256: row.export_sha256,
    };
  }

  /** Grants in `seq` order: active only unless `all`; `scope` keeps those that hold it. */
  listGrants(filter: { scope?: string | undefined; all?: boolean | undefined } = {}): Grant[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM grant WHERE (? = 1 OR active = 1)
           AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(grant.scopes) WHERE value = ?)) ORDER BY seq`,
      )
      .all(filter.all === true ? 1 : 0, filter.scope ?? null, filter.scope ?? null) as GrantRow[];
    return rows.map(toGrant);
  }

  /** A successful copy of the scope by `backup run` (11.1), with the key and the hash of its ciphertext. */
  recordBackup(scope: string, at: string, copy: { keyId: string; sha256: string }): void {
    const updated = this.db
      .prepare("UPDATE backup_state SET last_backup_at = ?, last_copy_key_id = ?, last_copy_sha256 = ? WHERE scope = ?")
      .run(at, copy.keyId, copy.sha256, scope);
    if (updated.changes !== 1) throw new Error(`no backup_state row for scope ${scope}`);
  }

  /** A passed verify or probe decrypted a copy with this key: what `key discard` asks for. */
  recordProven(scope: string, proof: KeyProof): void {
    const updated = this.db.prepare("UPDATE backup_state SET proven_key_id = ?, proven_at = ? WHERE scope = ?").run(proof.keyId, proof.at, scope);
    if (updated.changes !== 1) throw new Error(`no backup_state row for scope ${scope}`);
  }

  provenKey(scope: string): KeyProof | undefined {
    const row = this.db.prepare("SELECT proven_key_id, proven_at FROM backup_state WHERE scope = ?").get(scope) as
      | { proven_key_id: string | null; proven_at: string | null }
      | undefined;
    if (row === undefined || row.proven_key_id === null || row.proven_at === null) return undefined;
    return { keyId: row.proven_key_id, at: row.proven_at };
  }

  /** The instance key has no `backup_state` row: its proof is `$.ops.key_id` of the newest passed probe. */
  provenInstanceKey(): KeyProof | undefined {
    const row = this.db
      .prepare("SELECT finished_at, json_extract(result, '$.ops.key_id') AS key_id FROM backup_run WHERE kind = 'probe' AND ok = 1 ORDER BY seq DESC LIMIT 1")
      .get() as { finished_at: string; key_id: string | null } | undefined;
    if (row === undefined || row.key_id === null) return undefined;
    return { keyId: row.key_id, at: row.finished_at };
  }

  currentKey(scope: string): ScopeKey | undefined {
    const row = this.db.prepare("SELECT * FROM scope_key WHERE scope = ? AND rotated_at IS NULL").get(scope) as ScopeKeyRow | undefined;
    return row === undefined ? undefined : toScopeKey(row);
  }

  getKey(scope: string, keyId: string): ScopeKey | undefined {
    const row = this.db.prepare("SELECT * FROM scope_key WHERE scope = ? AND key_id = ?").get(scope, keyId) as ScopeKeyRow | undefined;
    return row === undefined ? undefined : toScopeKey(row);
  }

  listKeys(scope: string | undefined): ScopeKey[] {
    const rows = this.db
      .prepare("SELECT * FROM scope_key WHERE ? IS NULL OR scope = ? ORDER BY scope, created_at, key_id")
      .all(scope ?? null, scope ?? null) as ScopeKeyRow[];
    return rows.map(toScopeKey);
  }

  discardedKeyIds(scope: string): Set<string> {
    const rows = this.db.prepare("SELECT key_id FROM scope_key WHERE scope = ? AND discarded_at IS NOT NULL").all(scope) as { key_id: string }[];
    return new Set(rows.map((row) => row.key_id));
  }

  /** The first key of a scope; the caller has checked that it has no current one. */
  createKey(key: NewKey): ScopeKey {
    this.insertKey(key);
    const created = this.getKey(key.scope, key.keyId);
    if (created === undefined) throw new Error("key row is gone after insert");
    return created;
  }

  /** New key current, previous gets `rotated_at`, in one transaction. */
  rotateKey(key: NewKey): ScopeKey {
    return this.db.transaction((): ScopeKey => {
      this.db.prepare("UPDATE scope_key SET rotated_at = ? WHERE scope = ? AND rotated_at IS NULL").run(this.now().toISOString(), key.scope);
      return this.createKey(key);
    })();
  }

  /** Records `discarded_at`; a key discarded before keeps its first time. */
  discardKey(scope: string, keyId: string): ScopeKey {
    this.db.prepare("UPDATE scope_key SET discarded_at = ? WHERE scope = ? AND key_id = ? AND discarded_at IS NULL").run(this.now().toISOString(), scope, keyId);
    const key = this.getKey(scope, keyId);
    if (key === undefined) throw new Error("no such key");
    return key;
  }

  private insertKey(key: NewKey): void {
    this.db
      .prepare("INSERT INTO scope_key (scope, key_id, recipient, created_at) VALUES (?, ?, ?, ?)")
      .run(key.scope, key.keyId, key.recipient, this.now().toISOString());
  }

  /** The outcome of a restore probe (11.2); floor and export only move on success. */
  recordProbe(scope: string, record: ProbeRecord): void {
    const at = this.now().toISOString();
    const passed = record.ok ? record : { counts: null, exported: null };
    const updated = this.db
      .prepare(
        `UPDATE backup_state SET probed_at = ?, probe_ok = ?, probe_result = ?,
           verified_counts = coalesce(?, verified_counts),
           exported_at = CASE WHEN ? IS NULL THEN exported_at ELSE ? END,
           export_sha256 = coalesce(?, export_sha256) WHERE scope = ?`,
      )
      .run(
        at,
        record.ok ? 1 : 0,
        JSON.stringify(record.result),
        passed.counts === null ? null : JSON.stringify(passed.counts),
        passed.exported?.sha256 ?? null,
        at,
        passed.exported?.sha256 ?? null,
        scope,
      );
    if (updated.changes !== 1) throw new Error(`no backup_state row for scope ${scope}`);
  }

  /** Appends one `backup_run` row (append-only) and returns it. */
  appendBackupRun(run: NewBackupRun): BackupRun {
    const inserted = this.db
      .prepare(
        "INSERT INTO backup_run (kind, backup_kind, started_at, finished_at, ok, result) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(run.kind, run.backupKind, run.startedAt, run.finishedAt, run.ok ? 1 : 0, JSON.stringify(run.result));
    return { seq: Number(inserted.lastInsertRowid), ...run };
  }

  lastBackupRun(kind: BackupRunKind): BackupRun | undefined {
    const row = this.db.prepare("SELECT * FROM backup_run WHERE kind = ? ORDER BY seq DESC LIMIT 1").get(kind) as
      | BackupRunRow
      | undefined;
    return row === undefined ? undefined : toBackupRun(row);
  }

  /** `finished_at` of the newest run whose copy of `ops.sqlite` succeeded (4.2, `ops_backup_at`). */
  opsBackupAt(): string | null {
    const row = this.db
      .prepare(
        "SELECT finished_at FROM backup_run WHERE kind = 'run' AND json_extract(result, '$.ops.ok') = 1 ORDER BY seq DESC LIMIT 1",
      )
      .get() as { finished_at: string } | undefined;
    return row?.finished_at ?? null;
  }

  insertBackupState(scope: string): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        "INSERT INTO backup_state (scope, created_at, version_count, counted_at) VALUES (?, ?, 0, ?)",
      )
      .run(scope, at, at);
  }

  /** Stores the outcome of a backup verification; the counts floor only moves on success. */
  recordVerify(scope: string, record: VerifyRecord): void {
    const updated = this.db
      .prepare(
        `UPDATE backup_state SET verified_at = ?, verify_ok = ?, verify_result = ?,
           verified_counts = coalesce(?, verified_counts) WHERE scope = ?`,
      )
      .run(
        this.now().toISOString(),
        record.ok ? 1 : 0,
        JSON.stringify(record.result),
        record.counts === null ? null : JSON.stringify(record.counts),
        scope,
      );
    if (updated.changes !== 1) throw new Error(`no backup_state row for scope ${scope}`);
  }

  /** Remembers the version count of a scope after a committed write; never lowers it. */
  raiseVersionCount(scope: string, count: number): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO backup_state (scope, created_at, version_count, counted_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (scope) DO UPDATE SET version_count = excluded.version_count, counted_at = excluded.counted_at
         WHERE excluded.version_count >= backup_state.version_count`,
      )
      .run(scope, at, count, at);
  }

  /**
   * Writes tombstones to the journal before the scope transaction (docs/redaction.md §7): state `journaled`. With them, in
   * one transaction, the search-log ids to clear in other scopes (4.4), so a crash after the commit keeps them.
   */
  journalRedactions(entries: readonly JournalEntry[], foreign: readonly ForeignScrub[] = []): void {
    this.db.transaction(() => {
      this.insertJournal(entries, "journaled");
      this.queueForeignScrub(foreign);
    })();
  }

  /** The search-log ids a replay is about to clear (docs/redaction.md 4.4); a replay after a crash writes the same ones. */
  queueForeignScrub(rows: readonly ForeignScrub[]): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO redaction_foreign_scrub (scope, log_id, created_at) VALUES (?, ?, ?)");
    const at = this.now().toISOString();
    this.db.transaction(() => {
      for (const row of rows) insert.run(row.scope, row.logId, at);
    })();
  }

  foreignScrubIds(scope: string): string[] {
    return this.db.prepare("SELECT log_id FROM redaction_foreign_scrub WHERE scope = ? ORDER BY log_id").pluck().all(scope) as string[];
  }

  /** Scopes the retry timer of `src/main.ts` has to clear. */
  foreignScrubScopes(): string[] {
    return this.db.prepare("SELECT DISTINCT scope FROM redaction_foreign_scrub ORDER BY scope").pluck().all() as string[];
  }

  finishForeignScrub(scope: string, ids: readonly string[]): void {
    const remove = this.db.prepare("DELETE FROM redaction_foreign_scrub WHERE scope = ? AND log_id = ?");
    this.db.transaction(() => {
      for (const id of ids) remove.run(scope, id);
    })();
  }

  /** The oldest id still waiting in a scope (`doctor`, docs/redaction.md section 11). */
  oldestForeignScrubAt(scope: string): string | null {
    return this.db.prepare("SELECT min(created_at) FROM redaction_foreign_scrub WHERE scope = ?").pluck().get(scope) as string | null;
  }

  /** Tombstones of a scope file the journal lacks (an `ops.sqlite` older than the file): already purged there. */
  adoptTombstones(entries: readonly JournalEntry[]): void {
    this.insertJournal(entries, "purged");
  }

  private insertJournal(entries: readonly JournalEntry[], state: PurgeState): void {
    const log = this.db.prepare(
      `INSERT INTO redaction_log (id, scope, seq, target, category, decided_by, decided_by_identity, redacted_at, rotate_requested)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const purge = this.db.prepare("INSERT INTO redaction_purge (id, state, updated_at) VALUES (?, ?, ?)");
    const at = this.now().toISOString();
    this.db.transaction(() => {
      for (const e of entries) {
        log.run(e.id, e.scope, e.seq, e.target, e.category, e.decidedBy, e.decidedByIdentity, e.redactedAt, e.rotateRequested ? 1 : 0);
        purge.run(e.id, state, at);
      }
    })();
  }

  redactionJournal(scope: string): JournalEntry[] {
    return readRedactionJournal(this.db, scope);
  }

  /** Ids of the scope's tombstones whose post-commit purge is still open, in `seq` order. */
  openPurges(scope: string, states: readonly PurgeState[] = ["journaled", "pending"]): string[] {
    const rows = this.db
      .prepare(
        `SELECT l.id FROM redaction_log l JOIN redaction_purge p ON p.id = l.id
         WHERE l.scope = ? AND p.state IN (SELECT value FROM json_each(?)) ORDER BY l.seq`,
      )
      .all(scope, JSON.stringify(states)) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Scopes the retry timer of `src/main.ts` has to look at. */
  pendingPurgeScopes(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT l.scope FROM redaction_log l JOIN redaction_purge p ON p.id = l.id
         WHERE p.state IN ('journaled', 'pending') ORDER BY l.scope`,
      )
      .all() as { scope: string }[];
    return rows.map((row) => row.scope);
  }

  /** The newest tombstone of a scope in the journal; what doctor compares with `last_backup_at` (docs/redaction.md 7.1). */
  newestRedactionAt(scope: string): string | null {
    const row = this.db.prepare("SELECT max(redacted_at) AS at FROM redaction_log WHERE scope = ?").get(scope) as { at: string | null };
    return row.at;
  }

  /** Purge states of a scope's tombstones and the oldest one still `journaled` or `pending` (`doctor`, docs/redaction.md section 11). */
  purgeSummary(scope: string): { states: Record<PurgeState, number>; oldestOpenAt: string | null } {
    const rows = this.db
      .prepare(
        `SELECT p.state AS state, count(*) AS n, min(l.redacted_at) AS oldest FROM redaction_log l JOIN redaction_purge p ON p.id = l.id
         WHERE l.scope = ? GROUP BY p.state`,
      )
      .all(scope) as { state: PurgeState; n: number; oldest: string }[];
    const states: Record<PurgeState, number> = { journaled: 0, pending: 0, litestream: 0, purged: 0 };
    for (const row of rows) states[row.state] = row.n;
    const open = rows.filter((row) => row.state === "journaled" || row.state === "pending").map((row) => row.oldest);
    return { states, oldestOpenAt: open.length === 0 ? null : open.reduce((a, b) => (b < a ? b : a)) };
  }

  /** A redaction asked for a rotation that the key created at `since` has not answered yet (docs/redaction.md 5.4). */
  rotationRequestedSince(scope: string, since: string): boolean {
    return this.db.prepare("SELECT 1 FROM redaction_log WHERE scope = ? AND rotate_requested = 1 AND redacted_at > ? LIMIT 1").get(scope, since) !== undefined;
  }

  /** The scope's current key; `null` without one (docs/redaction.md 5.4). */
  currentKeyId(scope: string): string | null {
    const row = this.db.prepare("SELECT key_id FROM scope_key WHERE scope = ? AND rotated_at IS NULL").get(scope) as { key_id: string } | undefined;
    return row?.key_id ?? null;
  }

  purgeState(id: string): PurgeState | undefined {
    const row = this.db.prepare("SELECT state FROM redaction_purge WHERE id = ?").get(id) as { state: PurgeState } | undefined;
    return row?.state;
  }

  setPurgeState(ids: readonly string[], state: PurgeState): void {
    const update = this.db.prepare("UPDATE redaction_purge SET state = ?, updated_at = ? WHERE id = ?");
    const at = this.now().toISOString();
    this.db.transaction(() => {
      for (const id of ids) update.run(state, at, id);
    })();
  }
}
