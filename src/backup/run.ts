import { chmodSync, existsSync, lstatSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import type { Config } from "../config/file.js";
import { openUntrusted } from "../db/connection.js";
import { copySchemaProblem } from "../db/copy-schema.js";
import { latestVersion, type Migration } from "../db/migrate.js";
import { opsMigrations } from "../db/migrations/ops/index.js";
import { scopeMigrations } from "../db/migrations/scope/index.js";
import type { OpsStore } from "../db/ops-store.js";
import { ScopeLockedError, type ScopeStore } from "../db/scope-store.js";
import { encryptFile, isPlainSqlite, type KeyIdentity } from "../keys/age.js";
import { INSTANCE_KEY, type KeyDirectory } from "../keys/directory.js";
import { macLine, macPath } from "../keys/mac.js";
import type { RunAnswer } from "./schemas.js";
import { checkedDirectory, pinDirectory, privateSubdirectory, publishFile, removeInside, replaceFile, requirePinned, tempPath, writeFrom, type MountGuard, type PinnedDirectory } from "./directory.js";
import { copyPath, decryptAuthenticated, fileSha256, opsCopyPath, plaintextPath, privateCopy, standingMacLines, usableIdentities } from "./fetch.js";
import { appendOnlyTables, countsAtLeast, inspectFile, type Check } from "./inspect.js";
import type { Snapshot } from "./snapshot.js";

export interface RunDeps {
  dataDir: string;
  mountGuard?: MountGuard;
  backup: Config["backup"];
  /** Configured scope names in config order. */
  configured: readonly string[];
  scopes: ScopeStore;
  ops: OpsStore;
  snapshot: Snapshot;
  now: () => Date;
  keyDir: KeyDirectory;
}

type RunItem = NonNullable<RunAnswer["ops"]>;

const LITESTREAM_MESSAGE = "Litestream replicates continuously; nothing to copy";

/**
 * A scope file without its `backup_state` row (invariant 7) is not copied: `last_backup_at` could
 * not be recorded after the rename, and there is no verified floor to hold the copy to.
 */
const STATE_MISSING = "backup-state-missing: no backup_state row for the scope";

/** The schema against the ops migrations, integrity and a known `schema_version` of an `ops.sqlite` that is not the live one. */
export function inspectOpsFile(path: string): Check[] {
  let db: Database.Database;
  try {
    db = openUntrusted(path);
  } catch (error) {
    return [{ check: "open", ok: false, detail: error instanceof Error ? error.message : String(error) }];
  }
  try {
    const unexpected = copySchemaProblem(db, opsMigrations);
    if (unexpected !== null) return [{ check: "schema-expected", ok: false, detail: unexpected }];
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") return [{ check: "schema-expected", ok: true }, { check: "integrity", ok: false, detail: String(integrity) }];
    const row = db.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get() as { schema_version: number } | undefined;
    const version = row?.schema_version ?? 0;
    const known = version >= 1 && version <= latestVersion(opsMigrations);
    return [
      { check: "schema-expected", ok: true },
      { check: "integrity", ok: true },
      { check: "schema-version", ok: known, detail: String(version) },
    ];
  } catch (error) {
    if (!(error instanceof Database.SqliteError)) throw error;
    return [{ check: "read", ok: false, detail: error.code }];
  } finally {
    db.close();
  }
}

/** Append-only row counts of a file that is not the live one, or the code that kept it from being read. */
export type AppendOnlyCounts = { ok: true; counts: Record<string, number> } | { ok: false; code: string };

function errorCode(error: unknown): string | undefined {
  if (error instanceof Database.SqliteError) return error.code;
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}

/** The schema first: a count runs what the schema holds, and a recursive view never ends. */
export function appendOnlyCounts(path: string, family: readonly Migration[]): AppendOnlyCounts {
  let db: Database.Database;
  try {
    db = openUntrusted(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined) throw error;
    return { ok: false, code };
  }
  try {
    if (copySchemaProblem(db, family) !== null) return { ok: false, code: "schema-unexpected" };
    const counts: Record<string, number> = {};
    for (const table of appendOnlyTables(db)) {
      counts[table] = (db.prepare(`SELECT count(*) AS n FROM "${table.replaceAll('"', '""')}"`).get() as { n: number }).n;
    }
    return { ok: true, counts };
  } catch (error) {
    if (!(error instanceof Database.SqliteError)) throw error;
    return { ok: false, code: error.code };
  } finally {
    db.close();
  }
}

/** Counts of a plaintext copy at the old path, the upgrade case, read in the private `work` folder; `null` when there is none. */
async function plaintextCounts(path: string, work: string, family: readonly Migration[], maxPlainBytes: number): Promise<AppendOnlyCounts | null> {
  const previous = join(work, "previous.sqlite");
  try {
    if (!(await privateCopy(path, previous, maxPlainBytes))) return { ok: false, code: "backup-too-large" };
    return appendOnlyCounts(previous, family);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === undefined) throw error;
    return { ok: false, code };
  } finally {
    rmSync(previous, { force: true });
  }
}

/**
 * The copy `target` replaces, decrypted into the private `work` directory: `null` when there is
 * none, else its counts or why they cannot be read. The floor keeps coming from the real file, which
 * also proves daily that the copy is readable (docs/redaction.md section 8, step 4).
 */
async function previousCounts(deps: RunDeps, target: string, identities: readonly KeyIdentity[], work: string, family: readonly Migration[]): Promise<AppendOnlyCounts | null> {
  if (!existsSync(target)) return plaintextCounts(plaintextPath(target), work, family, deps.backup.max_plain_bytes);
  const previous = join(work, "previous.sqlite");
  try {
    if (isPlainSqlite(target)) return { ok: false, code: "copy-not-encrypted" };
    const opened = await decryptAuthenticated(target, previous, identities, deps.backup.max_plain_bytes);
    return opened.ok ? appendOnlyCounts(previous, family) : { ok: false, code: opened.code };
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined) throw error;
    return { ok: false, code };
  } finally {
    rmSync(previous, { force: true });
  }
}

/**
 * No regression (11.1 step 3): every append-only count of the snapshot is at least the larger of
 * the copy it replaces and the floor a passed verify or probe recorded. A previous copy that exists
 * but cannot be read fails the check: an unknown floor never lets a snapshot replace it.
 */
async function noRegression(deps: RunDeps, target: string, identities: readonly KeyIdentity[], snapshot: string, work: string, verified: Readonly<Record<string, number>>, family: readonly Migration[]): Promise<Check> {
  const floor: Record<string, number> = { ...verified };
  const previous = await previousCounts(deps, target, identities, work, family);
  if (previous?.ok === false) return { check: "no-regression", ok: false, detail: `previous copy unreadable: ${previous.code}` };
  for (const [table, n] of Object.entries(previous?.counts ?? {})) floor[table] = Math.max(floor[table] ?? 0, n);
  const next = appendOnlyCounts(snapshot, family);
  if (!next.ok) return { check: "no-regression", ok: false, detail: `snapshot unreadable: ${next.code}` };
  return countsAtLeast(next.counts, floor, [...new Set([...Object.keys(floor), ...Object.keys(next.counts)])], "no-regression");
}

function failedDetail(checks: readonly Check[]): string | undefined {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length === 0) return undefined;
  return failed.map((c) => (c.detail === undefined ? c.check : `${c.check}: ${c.detail}`)).join("; ");
}

/**
 * The detail of an item whose copy has a plaintext copy beside it. A run never deletes one: the name goes through a folder
 * that may have been swapped since the start of the run, and a removal through `scopes` swapped for the live folder would
 * delete the live file (docs/redaction.md section 8, step 7).
 */
function plaintextLeft(target: string): { detail: string } | undefined {
  const plain = plaintextPath(target);
  return lstatSync(plain, { throwIfNoEntry: false }) === undefined ? undefined : { detail: `plaintext copy left: delete ${plain} by hand` };
}

/**
 * One file (docs/redaction.md section 8): snapshot into a private `.backup-*` folder of the data dir, so
 * no plaintext ever enters `backup.directory`; inspect it; refuse a file too large or a shrunken state;
 * encrypt by stream to the owner's current key in that folder, with MAC and hash over those bytes, because
 * whoever may write to `backup.directory` can swap a file there during the run and nothing read back from it may
 * be signed; those bytes next to the target; the `.mac` with the new line and the one of the copy still in place,
 * because the two files cannot change at once; rename, fsync the directory; the `.sha256` of the ciphertext; the
 * `.mac` with the new line alone; name a plaintext copy that lies beside it. Any failure, a crash too, keeps the old
 * copy provable. `folder` is the parent of `target`: nothing here renames or removes through it once it is another folder.
 */
async function copyOne(
  deps: RunDeps,
  source: string,
  target: string,
  folder: PinnedDirectory,
  owner: string,
  inspect: (path: string) => Check[],
  verified: Readonly<Record<string, number>>,
  family: readonly Migration[],
): Promise<RunItem> {
  const failed = (detail: string): RunItem => ({ ok: false, file: target, bytes: null, detail });
  const key = deps.ops.currentKey(owner);
  if (!deps.keyDir.configured || key === undefined) return failed("key-missing");
  const loaded = await usableIdentities(deps.keyDir, deps.ops, owner);
  if (!loaded.ok) return failed(loaded.code);
  const signer = loaded.identities.find((identity) => identity.keyId === key.keyId);
  // Checked before anything is encrypted: a copy to a recipient nobody here can open would replace a readable one.
  if (signer?.recipient !== key.recipient) return failed("key-missing");
  const work = mkdtempSync(join(deps.dataDir, ".backup-"));
  const partial = tempPath(target);
  try {
    chmodSync(work, 0o700);
    const snapshot = join(work, basename(plaintextPath(target)));
    await deps.snapshot(source, snapshot);
    const inspected = failedDetail(inspect(snapshot));
    if (inspected !== undefined) return failed(inspected);
    if (statSync(snapshot).size > deps.backup.max_plain_bytes) return failed("backup-too-large");
    const regression = failedDetail([await noRegression(deps, target, loaded.identities, snapshot, work, verified, family)]);
    if (regression !== undefined) return failed(regression);
    const sealed = join(work, "sealed.age");
    await encryptFile(snapshot, sealed, key.recipient);
    const mac = await macLine(sealed, signer);
    const sha256 = await fileSha256(sealed);
    const bytes = statSync(sealed).size;
    requirePinned(folder);
    await writeFrom(sealed, partial);
    const standing = existsSync(target) ? await standingMacLines(target, loaded.identities) : [];
    replaceFile(folder, macPath(target), Buffer.from(`${[mac, ...standing].join("\n")}\n`, "utf8"));
    publishFile(folder, partial, target);
    replaceFile(folder, `${target}.sha256`, Buffer.from(`${sha256}  ${basename(target)}\n`, "utf8"));
    replaceFile(folder, macPath(target), Buffer.from(`${mac}\n`, "utf8"));
    return { ok: true, file: target, bytes, key_id: key.keyId, sha256, ...plaintextLeft(target) };
  } catch (error) {
    // Contract 11.1: any failure of one file fails its item and keeps the previous copy.
    return failed(error instanceof Error ? error.message : String(error));
  } finally {
    removeInside(folder, partial);
    rmSync(work, { recursive: true, force: true });
  }
}

/** The open check of 4.3 for a created scope; a locked scope is not copied (11.1 step 4). */
function lockOf(deps: RunDeps, scope: string): string | undefined {
  try {
    deps.scopes.open(scope);
    return undefined;
  } catch (error) {
    if (error instanceof ScopeLockedError) return `scope-locked: ${error.reason}`;
    if (error instanceof Database.SqliteError) return `scope-locked: ${deps.scopes.lockReason(scope) ?? error.code}`;
    throw error;
  }
}

/**
 * `POST /ops/backup/run` (architecture 11.1). `copy`: `ops.sqlite` first, then every created scope
 * in config order, each a consistent, inspected snapshot that never replaces a fuller copy.
 * `litestream`: nothing to copy. Either way one `backup_run` row records the answer.
 * Throws `BackupRefused` (`backup-directory-invalid`) before anything is written.
 */
export async function runBackup(deps: RunDeps): Promise<RunAnswer> {
  const startedAt = deps.now().toISOString();
  const finish = (answer: RunAnswer): RunAnswer => {
    deps.ops.appendBackupRun({
      kind: "run",
      backupKind: answer.kind,
      startedAt: answer.started_at,
      finishedAt: answer.finished_at,
      ok: answer.ok,
      result: answer,
    });
    return answer;
  };
  if (deps.backup.kind === "litestream") {
    return finish({
      ok: true,
      kind: "litestream",
      ran: false,
      started_at: startedAt,
      finished_at: deps.now().toISOString(),
      message: LITESTREAM_MESSAGE,
      ops: null,
      scopes: [],
    });
  }

  const directory = checkedDirectory(deps.backup.directory, deps.dataDir, "backup-directory-invalid", { private: true, ...(deps.mountGuard === undefined ? {} : { mountGuard: deps.mountGuard }) });
  const top = pinDirectory(directory, "backup-directory-invalid");
  const copies = pinDirectory(privateSubdirectory(directory, "scopes", "backup-directory-invalid"), "backup-directory-invalid");

  const ops = await copyOne(deps, join(deps.dataDir, "ops.sqlite"), opsCopyPath(directory), top, INSTANCE_KEY, inspectOpsFile, {}, opsMigrations);
  const scopes: RunAnswer["scopes"] = [];
  for (const scope of deps.configured.filter((s) => deps.scopes.exists(s))) {
    const file = copyPath(directory, scope);
    const state = deps.ops.getBackupState(scope);
    const refused = lockOf(deps, scope) ?? (state === undefined ? STATE_MISSING : undefined);
    if (refused !== undefined) {
      scopes.push({ scope, ok: false, file, bytes: null, detail: refused });
      continue;
    }
    const item = await copyOne(deps, deps.scopes.path(scope), file, copies, scope, (path) => inspectFile(path, scope).checks, state?.verifiedCounts ?? {}, scopeMigrations);
    if (item.key_id !== undefined && item.sha256 !== undefined) deps.ops.recordBackup(scope, deps.now().toISOString(), { keyId: item.key_id, sha256: item.sha256 });
    scopes.push({ scope, ...item });
  }
  return finish({
    ok: ops.ok && scopes.every((s) => s.ok),
    kind: "copy",
    ran: true,
    started_at: startedAt,
    finished_at: deps.now().toISOString(),
    ops,
    scopes,
  });
}
