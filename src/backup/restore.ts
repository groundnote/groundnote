import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import type { Config } from "../config/file.js";
import { applyStoragePragmas, openUntrusted } from "../db/connection.js";
import { copySchemaProblem, CopySchemaUnexpected } from "../db/copy-schema.js";
import { opsMigrations } from "../db/migrations/ops/index.js";
import { readDiscardedKeyIds, readOpsFileState, readRedactionJournal, type JournalEntry, type OpsFileState } from "../db/ops-store.js";
import { isPlainSqlite, NotRegularFile } from "../keys/age.js";
import type { LoadedIdentities } from "../keys/directory.js";
import { replayIntoCopy, ReplayRefused, TombstoneConflict } from "../redaction/replay.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { copyCurrent, decryptAuthenticated, fetchBackup, fetchOpsBackup, opsCopyPath, plaintextPath, type BackupKind } from "./fetch.js";
import { countsAtLeast, inspectFile, tombstonesOf, UNREAD, type Check } from "./inspect.js";
import { inspectOpsFile } from "./run.js";
import type { Runner } from "./runner.js";

export type RestoreRefusal = "target-exists" | "target-is-live" | "target-in-scopes-dir" | "target-in-backup-dir" | "target-dir-missing" | "target-dir-unsafe" | "journal-unreadable";

export class RestoreRefused extends Error {
  constructor(
    readonly code: RestoreRefusal,
    message: string,
  ) {
    super(message);
    this.name = "RestoreRefused";
  }
}

export interface RestoreReport {
  ok: boolean;
  scope: string;
  from: BackupKind;
  /** The written file; `null` when a check failed and nothing was written. */
  to: string | null;
  checks: Check[];
  counts: Record<string, number>;
  /** Facts the operator must act on, e.g. that the service would lock the file as is. */
  warnings: string[];
  /** The journal the tombstones came from (docs/redaction.md 7.2); `path` is `null` when there was none. */
  journal: { path: string | null; entries: number; applied: number };
  /** The key that opened the copy; `null` without decryption. */
  key_id: string | null;
  /** Why the newest `ops.sqlite.age` was not compared with the journal (docs/redaction.md 7.2); `null` when it was or there is none to compare. */
  ops_copy_unread: string | null;
}

/** `groundnote restore --ops`; there is no journal to apply, because this file holds it. */
export interface RestoreOpsReport {
  ok: boolean;
  file: "ops.sqlite";
  from: BackupKind;
  /** The written file; `null` when a check failed and nothing was written. */
  to: string | null;
  checks: Check[];
  warnings: string[];
  /** The key that opened the copy; `null` without decryption. */
  key_id: string | null;
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The private folder of a restore lies in the target's parent. Whoever may rename entries there can swap that
 * folder while plaintext goes into it: a foreign owner, or group and others without the sticky bit. Root owns
 * `/tmp` and is no foreign owner.
 */
function refuseUnsafeParent(parent: string): void {
  const { uid, mode } = statSync(parent);
  if (uid !== process.getuid?.() && uid !== 0) throw new RestoreRefused("target-dir-unsafe", `${parent} is not owned by this user`);
  if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) throw new RestoreRefused("target-dir-unsafe", `${parent} is writable by group or others (chmod go-w, or set the sticky bit)`);
}

/** The real paths of the folders that hold copies and archives: everything that lies in them travels with the backups. */
function backupFolders(backup: Config["backup"]): string[] {
  const folders = [...(backup.kind === "copy" ? [backup.directory] : []), ...(backup.export_directory === undefined ? [] : [backup.export_directory])];
  return folders.map((folder) => (existsSync(folder) ? realpathSync(folder) : resolve(folder)));
}

/** The real target path; refuses the live file of a scope, anything in `scopes/` or a backup folder, existing files and an unsafe parent. */
export function resolveTarget(to: string, dataDir: string, scope: string | null, backup: Config["backup"]): string {
  const absolute = resolve(to);
  if (!existsSync(dirname(absolute))) throw new RestoreRefused("target-dir-missing", `${dirname(absolute)} does not exist`);
  const parent = realpathSync(dirname(absolute));
  refuseUnsafeParent(parent);
  const target = join(parent, basename(absolute));
  const scopesDir = existsSync(join(dataDir, "scopes")) ? realpathSync(join(dataDir, "scopes")) : resolve(dataDir, "scopes");
  if (scope !== null && target === join(scopesDir, `${scope}.sqlite`)) throw new RestoreRefused("target-is-live", `${target} is the live scope file`);
  if (target === scopesDir || inside(target, scopesDir)) throw new RestoreRefused("target-in-scopes-dir", `${target} is inside ${scopesDir}`);
  for (const folder of backupFolders(backup)) {
    if (target === folder || inside(target, folder)) throw new RestoreRefused("target-in-backup-dir", `${target} is inside ${folder}: a restored file is plaintext, and none belongs there`);
  }
  for (const path of [target, `${target}-wal`, `${target}-shm`, `${target}-journal`]) {
    if (present(path)) throw new RestoreRefused("target-exists", `${path} exists; restore never overwrites`);
  }
  return target;
}

const Counts = z.record(z.string(), z.number().int().nonnegative());

interface OpsFacts {
  versionCount: number;
  verifiedCounts: Record<string, number>;
  /** `null` also in an `ops.sqlite` older than the column: nothing to compare. */
  lastCopySha256: string | null;
}

function readOpsFacts(dataDir: string, scope: string): OpsFacts | undefined {
  const path = join(dataDir, "ops.sqlite");
  if (!existsSync(path)) return undefined;
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    applyStoragePragmas(db);
    const row = db.prepare("SELECT * FROM backup_state WHERE scope = ?").get(scope) as
      | { version_count: number; verified_counts: string | null; last_copy_sha256?: string | null }
      | undefined;
    if (row === undefined) return undefined;
    const counts = row.verified_counts === null ? {} : Counts.parse(JSON.parse(row.verified_counts));
    return { versionCount: row.version_count, verifiedCounts: counts, lastCopySha256: row.last_copy_sha256 ?? null };
  } finally {
    db.close();
  }
}

/** The entries of an `ops.sqlite` that is not trusted (docs/redaction.md 7.2); `null` when it cannot be read. */
function readJournal(path: string, scope: string): JournalEntry[] | null {
  if (!existsSync(path)) return null;
  let db: Database.Database;
  try {
    db = openUntrusted(path);
  } catch (error) {
    if (error instanceof Database.SqliteError) return null;
    throw error;
  }
  try {
    return readRedactionJournal(db, scope);
  } catch (error) {
    if (error instanceof Database.SqliteError) return null;
    throw error;
  } finally {
    db.close();
  }
}

/** The files that say what is current: the live `ops.sqlite` when there is one, and `--journal`, which must be there when named. */
export function currentOpsFiles(dataDir: string, journal: string | undefined): string[] {
  if (journal !== undefined && !existsSync(journal)) throw new RestoreRefused("journal-unreadable", `${journal} does not exist`);
  const live = join(dataDir, "ops.sqlite");
  return [...(existsSync(live) ? [live] : []), ...(journal === undefined ? [] : [journal])];
}

/** Reads a file of the current state; one that cannot be read or has another schema ends the restore (docs/redaction.md 7.2). */
function readingCurrent<T>(path: string, read: (db: Database.Database) => T): T {
  let db: Database.Database | undefined;
  try {
    db = openUntrusted(path);
    if (copySchemaProblem(db, opsMigrations) !== null) throw new RestoreRefused("journal-unreadable", `${path}: schema-unexpected`);
    return read(db);
  } catch (error) {
    if (error instanceof Database.SqliteError) throw new RestoreRefused("journal-unreadable", `${path}: ${error.code}`);
    throw error;
  } finally {
    db?.close();
  }
}

/**
 * The keys an `ops.sqlite` records as discarded for an owner, from every file given; a discard in any one counts. A file
 * that cannot be read closes the restore, because reading it as "none" would open a destroyed key again. A file older
 * than the key table is readable and records none.
 */
export function discardedKeyIds(paths: readonly string[], owner: string): Set<string> {
  const discarded = new Set<string>();
  for (const path of paths) {
    for (const keyId of readingCurrent(path, (db) => readDiscardedKeyIds(db, owner))) discarded.add(keyId);
  }
  return discarded;
}

/** Everything of `current` that `copy` does not hold, across every file of the current state. */
function lacking(current: readonly OpsFileState[], copy: OpsFileState, part: "entries" | "discards"): number {
  return new Set(current.flatMap((state) => [...state[part]].filter((item) => !copy[part].has(item)))).size;
}

/**
 * `restore --ops` against what exists now (docs/redaction.md 7.2): by count, as in a scope. A grant someone disabled
 * and the copy holds as active refuses nothing, because it is the operator's to disable again, but it never goes unsaid.
 */
function opsCopyAgainstCurrent(path: string, current: readonly OpsFileState[], accept: boolean, warnings: string[]): Check {
  if (current.length === 0) return { check: "journal-newer", ok: true, detail: "no live ops.sqlite and no --journal: nothing to compare" };
  const db = openUntrusted(path);
  let copy: OpsFileState;
  try {
    copy = readOpsFileState(db);
  } finally {
    db.close();
  }
  const again = [...new Set(current.flatMap((state) => [...state.disabled].filter((id) => copy.active.has(id))))].sort();
  if (again.length > 0) warnings.push(`disabled grants are active again: ${again.join(", ")}`);
  const entries = lacking(current, copy, "entries");
  const discards = lacking(current, copy, "discards");
  if (entries === 0 && discards === 0) return { check: "journal-newer", ok: true };
  const detail = `journal-not-newer: the copy lacks ${String(entries)} journal entries and ${String(discards)} key discards of the current state`;
  if (!accept) return { check: "journal-newer", ok: false, detail };
  if (entries > 0) warnings.push(LOST_TOMBSTONES);
  if (discards > 0) warnings.push(`${String(discards)} discarded keys count as usable again in this file: discard them again`);
  return { check: "journal-newer", ok: true, detail: `accepted: ${detail}` };
}

interface Tombstone {
  id: string;
  target: string;
}

/** What the journal lacks of what `held` names, by count. A tombstone is its id and its target. */
function missingCount(held: readonly Tombstone[], journal: readonly JournalEntry[]): number {
  const pair = (tombstone: Tombstone): string => `${tombstone.id}\0${tombstone.target}`;
  const known = new Set(journal.map(pair));
  return held.filter((tombstone) => !known.has(pair(tombstone))).length;
}

/**
 * Verify and probe: every tombstone of the copy is in the journal, because the live journal is never
 * older than a backup of it (docs/redaction.md section 8).
 */
export function tombstonesSubset(path: string, journal: readonly JournalEntry[]): Check {
  try {
    const missing = missingCount(tombstonesOf(path), journal);
    return missing === 0 ? { check: "tombstones-subset", ok: true } : { check: "tombstones-subset", ok: false, detail: `${String(missing)} tombstones are not in the journal` };
  } catch (error) {
    if (!(error instanceof Database.SqliteError)) throw error;
    return { check: "tombstones-subset", ok: false, detail: error.code };
  }
}

interface NewestOpsCopy {
  entries: JournalEntry[];
  /** Why it was not read; `null` when it was, or a Litestream backup has none. */
  unread: string | null;
}

/** The entries of the scope in the newest `ops.sqlite.age`; without them the journal comparison is weaker, so the code goes to the report. */
async function newestOpsCopy(input: { scope: string; backup: Config["backup"]; opsIdentities: LoadedIdentities }, scratch: string): Promise<NewestOpsCopy> {
  if (input.backup.kind !== "copy") return { entries: [], unread: null };
  const unread = (code: string): NewestOpsCopy => ({ entries: [], unread: code });
  const copy = opsCopyPath(input.backup.directory);
  if (!existsSync(copy)) return unread(existsSync(plaintextPath(copy)) ? "copy-not-encrypted" : "copy-missing");
  try {
    if (isPlainSqlite(copy)) return unread("copy-not-encrypted");
  } catch (error) {
    if (error instanceof NotRegularFile) return unread(error.code);
    throw error;
  }
  if (!input.opsIdentities.ok) return unread(input.opsIdentities.code);
  if (input.opsIdentities.identities.length === 0) return unread("key-missing");
  const opened = await decryptAuthenticated(copy, scratch, input.opsIdentities.identities, input.backup.max_plain_bytes);
  if (!opened.ok) return unread(opened.code);
  const entries = readJournal(scratch, input.scope);
  return entries === null ? unread("copy-unreadable") : { entries, unread: null };
}

const LOST_TOMBSTONES = "tombstones may be lost: no journal newer than the restored state";

/**
 * Before anything is linked (docs/redaction.md 7.2): the journal must know every tombstone of the copy and
 * every entry of the newest ops copy, or a rewound state could bring removed content back. Names what is
 * missing by count, never by target; `accept` turns the refusal into the report's warning.
 */
function journalNewer(journal: readonly JournalEntry[] | null, held: readonly Tombstone[], newest: readonly JournalEntry[], accept: boolean, warnings: string[]): Check {
  const lostTombstones = missingCount(held, journal ?? []);
  const lostEntries = missingCount(newest, journal ?? []);
  if (journal !== null && lostTombstones === 0 && lostEntries === 0) return { check: "journal-newer", ok: true };
  const detail = journal === null ? "journal-not-newer: no journal" : `journal-not-newer: lacks ${String(lostTombstones)} tombstones of the copy and ${String(lostEntries)} entries of the newest ops copy`;
  if (!accept) return { check: "journal-newer", ok: false, detail };
  warnings.push(LOST_TOMBSTONES);
  return { check: "journal-newer", ok: true, detail: `accepted: ${detail}` };
}

/**
 * A copy may predate a redaction: it gets the journal's tombstones before it is linked or compared
 * (docs/redaction.md §7). Never throws for a broken file: a failure is the named check.
 */
export function replayChecks(path: string, journal: readonly JournalEntry[], options: { lexical: LexicalOptions; dataDir: string }): { checks: Check[]; applied: number } {
  try {
    const replay = replayIntoCopy(path, journal, options);
    const replayed: Check = { check: "tombstones-replayed", ok: true, detail: `${String(replay.applied)} replayed` };
    if (replay.residue.length === 0) return { checks: [replayed, { check: "tombstones-applied", ok: true }], applied: replay.applied };
    const places = replay.residue.map((hit) => `${hit.place}: ${String(hit.rows)}`).join(", ");
    return { checks: [replayed, { check: "tombstones-applied", ok: false, detail: `rows left: ${places}` }], applied: replay.applied };
  } catch (error) {
    if (error instanceof ReplayRefused || !(error instanceof Error)) throw error;
    if (error instanceof CopySchemaUnexpected) return { checks: [{ check: "schema-expected", ok: false, detail: error.message }], applied: 0 };
    const detail = error instanceof Database.SqliteError ? error.code : error instanceof TombstoneConflict ? error.message : error.name;
    return { checks: [{ check: "tombstones-applied", ok: false, detail }], applied: 0 };
  }
}

export interface RestoreOpsInput {
  dataDir: string;
  from: BackupKind;
  to: string;
  backup: Config["backup"];
  runner: Runner;
  /** Identities of `@instance`. */
  identities: LoadedIdentities;
  /** `--journal <path>`: an `ops.sqlite` to compare with, next to the live one. */
  journal?: string | undefined;
  /** `--accept-lost-tombstones`: the failed `journal-newer` becomes warnings. */
  acceptLostTombstones?: boolean | undefined;
}

export interface RestoreInput {
  dataDir: string;
  scope: string;
  from: BackupKind;
  to: string;
  backup: Config["backup"];
  runner: Runner;
  lexical: LexicalOptions;
  identities: LoadedIdentities;
  /** `--journal <path>`: an `ops.sqlite`, opened read-only as untrusted. Else `<data dir>/ops.sqlite`. */
  journal?: string | undefined;
  /** `--accept-lost-tombstones`: the failed `journal-newer` becomes a warning. */
  acceptLostTombstones?: boolean | undefined;
  /** Identities of `@instance`, to read the newest ops copy the journal must not lag behind. */
  opsIdentities?: LoadedIdentities | undefined;
  /** `backup probe`: always the live journal, a missing tombstone is the failed `tombstones-subset`. */
  drill?: boolean | undefined;
}

/** `finally` does not run on a signal, and what `run` leaves in `path` is plaintext. A signal nobody else handles still ends the process. */
async function removedAfter<T>(path: string, run: () => Promise<T>): Promise<T> {
  const remove = (): void => {
    rmSync(path, { recursive: true, force: true });
  };
  const handlers = (["SIGINT", "SIGTERM"] as const).map((signal) => {
    const handler = (): void => {
      remove();
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.once(signal, handler);
    return { signal, handler };
  });
  try {
    return await run();
  } finally {
    for (const { signal, handler } of handlers) process.off(signal, handler);
    remove();
  }
}

/**
 * `groundnote restore --to <path>` (backup.md "Restore", docs/redaction.md 7.2): decrypts the newest
 * backup of a scope into a private folder next to the target, checks it, applies the journal's
 * tombstones, checks it again and only then links it to the target, which must not exist (no
 * overwrite, also not by a race). Runs without the service.
 */
export async function restoreScope(input: RestoreInput): Promise<RestoreReport> {
  const target = resolveTarget(input.to, input.dataDir, input.scope, input.backup);
  const work = mkdtempSync(join(dirname(target), `.${basename(target)}.restore-`));
  return removedAfter(work, async () => {
    chmodSync(work, 0o700);
    return restoreThrough(input, target, join(work, "restored.sqlite"), join(work, "newest-ops.sqlite"));
  });
}

/**
 * `groundnote restore --ops --to <path>` (backup.md "Restore", docs/redaction.md section 8): the same authenticated
 * decryption as a scope copy, the schema against the ops migrations, the comparison with what exists now, then a link
 * to a target that must not exist. `ops.sqlite` holds the grants and keys, so a copy that proves nothing must not come back.
 */
export async function restoreOps(input: RestoreOpsInput): Promise<RestoreOpsReport> {
  const target = resolveTarget(input.to, input.dataDir, null, input.backup);
  const current = currentOpsFiles(input.dataDir, input.journal).map((path) => readingCurrent(path, readOpsFileState));
  const work = mkdtempSync(join(dirname(target), `.${basename(target)}.restore-`));
  return removedAfter(work, async () => {
    chmodSync(work, 0o700);
    const partial = join(work, "restored.sqlite");
    const fetched = await fetchOpsBackup({
      kind: input.from,
      directory: input.backup.kind === "copy" ? input.backup.directory : null,
      livePath: join(input.dataDir, "ops.sqlite"),
      out: partial,
      runner: input.runner,
      identities: input.identities,
      maxPlainBytes: input.backup.max_plain_bytes,
    });
    const warnings: string[] = [];
    if (fetched.check.ok) chmodSync(partial, 0o600);
    const checks = fetched.check.ok ? [fetched.check, ...inspectOpsFile(partial)] : [fetched.check];
    if (checks.length > 1 && checks.every((c) => c.ok)) checks.push(opsCopyAgainstCurrent(partial, current, input.acceptLostTombstones === true, warnings));
    const ok = checks.every((c) => c.ok);
    if (ok) linkSync(partial, target);
    return { ok, file: "ops.sqlite", from: input.from, to: ok ? target : null, checks, warnings, key_id: fetched.keyId };
  });
}

async function restoreThrough(input: RestoreInput, target: string, partial: string, scratch: string): Promise<RestoreReport> {
  const warnings: string[] = [];
  let opsCopyUnread: string | null = null;
  const journalPath = input.journal ?? join(input.dataDir, "ops.sqlite");
  const journal = readJournal(journalPath, input.scope);
  const fetched = await fetchBackup({
    kind: input.from,
    directory: input.backup.kind === "copy" ? input.backup.directory : null,
    livePath: join(input.dataDir, "scopes", `${input.scope}.sqlite`),
    scope: input.scope,
    out: partial,
    runner: input.runner,
    identities: input.identities,
    maxPlainBytes: input.backup.max_plain_bytes,
  });
  // The umask of `litestream restore` must not reach the target; the mode carries over with the link.
  if (fetched.check.ok) chmodSync(partial, 0o600);
  const checks = [fetched.check];
  const facts = fetched.check.ok ? readOpsFacts(input.dataDir, input.scope) : undefined;
  const recorded = facts?.lastCopySha256 ?? null;
  if (fetched.sha256 !== null && recorded !== null) {
    const current = copyCurrent(fetched.sha256, recorded);
    if (input.drill === true) checks.push(current);
    else if (!current.ok) warnings.push("this copy is not the newest one backup run recorded: an older state, or the file was replaced");
  }
  let inspection = fetched.check.ok ? inspectFile(partial, input.scope) : UNREAD;
  checks.push(...inspection.checks);
  let applied = 0;
  if (checks.length > 1 && checks.every((c) => c.ok)) {
    if (facts === undefined) {
      warnings.push("no backup_state for this scope in ops.sqlite: restore ops.sqlite first; counts were not checked");
    } else if (inspection.versions < facts.versionCount) {
      warnings.push(
        `the service would lock this file: ${String(inspection.versions)} versions, ops.sqlite remembers ${String(facts.versionCount)}; restore ops.sqlite afterwards, tombstones are kept`,
      );
    }
    if (input.drill === true) {
      checks.push(tombstonesSubset(partial, journal ?? []));
    } else {
      const newest = input.opsIdentities === undefined ? { entries: [], unread: null } : await newestOpsCopy({ scope: input.scope, backup: input.backup, opsIdentities: input.opsIdentities }, scratch);
      opsCopyUnread = newest.unread;
      if (newest.unread !== null) warnings.push(`the newest ops copy was not read: ${newest.unread}`);
      checks.push(journalNewer(journal, tombstonesOf(partial), newest.entries, input.acceptLostTombstones === true, warnings));
    }
    if (checks.every((c) => c.ok)) {
      const replay = replayChecks(partial, journal ?? [], { lexical: input.lexical, dataDir: input.dataDir });
      applied = replay.applied;
      checks.push(...replay.checks);
    }
    if (checks.every((c) => c.ok)) {
      inspection = inspectFile(partial, input.scope);
      for (const c of inspection.checks) if (!c.ok) checks.push({ ...c, check: `replayed-${c.check}` });
      if (facts !== undefined) checks.push(countsAtLeast(inspection.counts, facts.verifiedCounts, inspection.appendOnly, "not-older-than-last-verified"));
    }
  }
  const ok = checks.every((c) => c.ok);
  if (ok) linkSync(partial, target);
  return {
    ok,
    scope: input.scope,
    from: input.from,
    to: ok ? target : null,
    checks,
    counts: inspection.counts,
    warnings,
    journal: { path: journal === null ? null : journalPath, entries: journal?.length ?? 0, applied },
    key_id: fetched.keyId,
    ops_copy_unread: opsCopyUnread,
  };
}
