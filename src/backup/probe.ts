import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import type { Config } from "../config/file.js";
import { openUntrusted } from "../db/connection.js";
import type { OpsStore } from "../db/ops-store.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { archiveFileName } from "../domain/archive-name.js";
import { buildExport, exportArchive, sha256Hex } from "../export/export.js";
import { decryptBuffer, encryptBuffer } from "../keys/age.js";
import { INSTANCE_KEY, type KeyDirectory } from "../keys/directory.js";
import type { ProbeAnswer } from "./schemas.js";
import { compareExports } from "./compare.js";
import { checkedDirectory, privateSubdirectory, writeNew, type MountGuard } from "./directory.js";
import { fetchOpsBackup, usableIdentities } from "./fetch.js";
import { countsAtLeast, inspectFile, type Check } from "./inspect.js";
import { restoreScope } from "./restore.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { inspectOpsFile } from "./run.js";
import type { Runner } from "./runner.js";
import type { Snapshot } from "./snapshot.js";

export interface ProbeDeps {
  dataDir: string;
  mountGuard?: MountGuard;
  zone: string;
  backup: Config["backup"];
  scopes: ScopeStore;
  ops: OpsStore;
  runner: Runner;
  snapshot: Snapshot;
  now: () => Date;
  lexical: LexicalOptions;
  keyDir: KeyDirectory;
}

type ScopeProbe = ProbeAnswer["scopes"][number];
type ExportOut = NonNullable<ScopeProbe["export"]>;

/** What the restored `ops.sqlite` remembers per scope; `null` when it could not be restored. */
type PairFloors = Map<string, number> | null;

function restoredFloors(path: string): Map<string, number> {
  const db = openUntrusted(path);
  try {
    const rows = db.prepare("SELECT scope, version_count FROM backup_state").all() as { scope: string; version_count: number }[];
    return new Map(rows.map((r) => [r.scope, r.version_count]));
  } finally {
    db.close();
  }
}

function pairConsistent(floors: PairFloors, scope: string, versions: number): Check {
  if (floors === null) return { check: "pair-consistent", ok: false, detail: "the ops.sqlite backup could not be restored" };
  const floor = floors.get(scope);
  if (floor === undefined) return { check: "pair-consistent", ok: false, detail: "no backup_state row in the restored ops.sqlite" };
  return versions >= floor
    ? { check: "pair-consistent", ok: true }
    : { check: "pair-consistent", ok: false, detail: `${String(versions)} < ${String(floor)}` };
}

/** A `VACUUM INTO` snapshot of the live scope through the worker; a locked scope is not read. */
async function liveSnapshot(deps: ProbeDeps, scope: string, path: string): Promise<Check> {
  try {
    deps.scopes.open(scope);
    await deps.snapshot(deps.scopes.path(scope), path);
    return { check: "live-snapshot", ok: true };
  } catch (error) {
    if (error instanceof ScopeLockedError) return { check: "live-snapshot", ok: false, detail: `scope-locked: ${error.reason}` };
    if (error instanceof ScopeNotCreatedError) return { check: "live-snapshot", ok: false, detail: "scope not created" };
    return { check: "live-snapshot", ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The nightly archive of the **restored** file (11.2 step 4, D94, D118), to the scope's current key only,
 * never overwriting an existing one. It is decrypted once and compared, so a passed probe proves the
 * archive can be read. The check's detail is what a throw here says: it names no key material.
 */
async function writeExport(deps: ProbeDeps, exportDir: string, scope: string, restoredPath: string, at: Date): Promise<{ out: ExportOut; keyId: string }> {
  const key = deps.ops.currentKey(scope);
  if (!deps.keyDir.configured || key === undefined) throw new Error("key-missing");
  const db = openUntrusted(restoredPath);
  let archive: Buffer;
  try {
    archive = exportArchive(buildExport(db, { zone: deps.zone, now: at }));
  } finally {
    db.close();
  }
  if (archive.length > deps.backup.max_plain_bytes) throw new Error("backup-too-large");
  const cipher = await encryptBuffer(archive, key.recipient);
  const loaded = await deps.keyDir.load(scope);
  if (!loaded.ok) throw new Error(loaded.detail);
  const current = loaded.identities.filter((identity) => identity.keyId === key.keyId);
  if (!(await decryptBuffer(cipher, current)).plain.equals(archive)) throw new Error("export-roundtrip-failed");
  const directory = privateSubdirectory(exportDir, scope, "export-directory-invalid");
  const file = join(directory, archiveFileName(scope, at));
  const sha256 = sha256Hex(cipher);
  writeNew(file, cipher);
  writeNew(`${file}.sha256`, Buffer.from(`${sha256}  ${basename(file)}\n`, "utf8"));
  return { out: { file, bytes: cipher.length, sha256 }, keyId: key.keyId };
}

interface ScopeOutcome {
  probe: ScopeProbe;
  /** Append-only counts of the restored file: the next floor when the probe passed. */
  counts: Record<string, number>;
  /** The key a passed probe proved: the one that opened the copy, with Litestream the one the archive went to. */
  provenKeyId: string | null;
}

async function probeScope(deps: ProbeDeps, scope: string, tmp: string, at: Date, floors: PairFloors, exportDir: string | null): Promise<ScopeOutcome> {
  const restoredPath = join(tmp, `${scope}.sqlite`);
  const restore = await restoreScope({
    dataDir: deps.dataDir,
    scope,
    from: deps.backup.kind,
    to: restoredPath,
    backup: deps.backup,
    runner: deps.runner,
    lexical: deps.lexical,
    identities: await usableIdentities(deps.keyDir, deps.ops, scope),
    drill: true,
  });
  const checks: Check[] = [...restore.checks];
  let exceptions: string[] = [];
  let counts: Record<string, number> = {};
  if (restore.ok) {
    const restored = inspectFile(restoredPath, scope);
    counts = Object.fromEntries(restored.appendOnly.map((t) => [t, restored.counts[t] ?? 0]));
    checks.push(pairConsistent(floors, scope, restored.versions));
    const livePath = join(tmp, `${scope}.live.sqlite`);
    const snapshot = await liveSnapshot(deps, scope, livePath);
    checks.push(snapshot);
    const live = snapshot.ok ? inspectFile(livePath, scope) : undefined;
    const unreadable = live?.checks.find((c) => !c.ok);
    if (unreadable !== undefined) checks.push({ ...unreadable, check: `live-${unreadable.check}` });
    if (live !== undefined && unreadable === undefined) {
      checks.push(countsAtLeast(live.counts, restored.counts, restored.appendOnly, "not-ahead-of-live"));
      const comparison = compareExports(livePath, restoredPath, deps.zone, at);
      checks.push(comparison.check);
      exceptions = comparison.exceptions;
    }
  }
  let exported: ExportOut | null = null;
  let provenKeyId = restore.key_id;
  if (exportDir !== null && checks.every((c) => c.ok)) {
    try {
      const written = await writeExport(deps, exportDir, scope, restoredPath, at);
      exported = written.out;
      provenKeyId ??= written.keyId;
      checks.push({ check: "export", ok: true, detail: exported.file });
    } catch (error) {
      checks.push({ check: "export", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  const ok = checks.every((c) => c.ok);
  return { probe: { scope, ok, checks, exceptions, export: exported }, counts, provenKeyId };
}

/**
 * `POST /ops/backup/probe` (architecture 11.2): the daily restore drill through the real restore
 * path into a throw-away `.probe-*` directory inside the data dir, removed in every case. Throws
 * `BackupRefused` (`backup-directory-invalid`, `export-directory-invalid`) before anything is read.
 */
export async function probeBackups(deps: ProbeDeps, scopes: readonly string[]): Promise<ProbeAnswer> {
  const at = deps.now();
  const mounts = deps.mountGuard === undefined ? {} : { mountGuard: deps.mountGuard };
  if (deps.backup.kind === "copy") checkedDirectory(deps.backup.directory, deps.dataDir, "backup-directory-invalid", { private: true, ...mounts });
  const exportDir = deps.backup.export_directory === undefined ? null : checkedDirectory(deps.backup.export_directory, deps.dataDir, "export-directory-invalid", { private: false, ...mounts });
  const tmp = mkdtempSync(join(deps.dataDir, ".probe-"));
  try {
    chmodSync(tmp, 0o700);
    const opsPath = join(tmp, "ops.sqlite");
    const fetched = await fetchOpsBackup({
      kind: deps.backup.kind,
      directory: deps.backup.kind === "copy" ? deps.backup.directory : null,
      livePath: join(deps.dataDir, "ops.sqlite"),
      out: opsPath,
      runner: deps.runner,
      identities: await usableIdentities(deps.keyDir, deps.ops, INSTANCE_KEY),
      maxPlainBytes: deps.backup.max_plain_bytes,
    });
    const opsChecks = fetched.check.ok ? [fetched.check, ...inspectOpsFile(opsPath)] : [fetched.check];
    const opsOk = opsChecks.length > 1 && opsChecks.every((c) => c.ok);
    let floors: PairFloors = null;
    if (opsOk) {
      try {
        floors = restoredFloors(opsPath);
      } catch (error) {
        if (!(error instanceof Database.SqliteError)) throw error;
        opsChecks.push({ check: "read", ok: false, detail: error.code });
      }
    }

    const outcomes: ScopeOutcome[] = [];
    for (const scope of scopes) outcomes.push(await probeScope(deps, scope, tmp, at, floors, exportDir));
    for (const { probe, counts, provenKeyId } of outcomes) {
      if (deps.ops.getBackupState(probe.scope) === undefined) continue;
      deps.ops.recordProbe(probe.scope, {
        ok: probe.ok,
        result: probe,
        counts: probe.ok ? counts : null,
        exported: probe.export === null ? null : { sha256: probe.export.sha256 },
      });
      if (probe.ok && provenKeyId !== null) deps.ops.recordProven(probe.scope, { keyId: provenKeyId, at: deps.now().toISOString() });
    }
    const ops = { ok: opsChecks.every((c) => c.ok), checks: opsChecks, key_id: fetched.keyId };
    const answer: ProbeAnswer = {
      ok: ops.ok && outcomes.length > 0 && outcomes.every((o) => o.probe.ok),
      kind: deps.backup.kind,
      checked_at: at.toISOString(),
      ops,
      scopes: outcomes.map((o) => o.probe),
    };
    deps.ops.appendBackupRun({
      kind: "probe",
      backupKind: answer.kind,
      startedAt: answer.checked_at,
      finishedAt: deps.now().toISOString(),
      ok: answer.ok,
      result: answer,
    });
    return answer;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
