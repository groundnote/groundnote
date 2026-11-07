import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config/file.js";
import type { OpsStore } from "../db/ops-store.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { compareExports } from "./compare.js";
import { copyCurrent, fetchBackup, usableIdentities } from "./fetch.js";
import type { KeyDirectory } from "../keys/directory.js";
import { countsAtLeast, inspectFile, UNREAD, type Check } from "./inspect.js";
import { replayChecks, tombstonesSubset } from "./restore.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import type { Runner } from "./runner.js";
import type { Snapshot } from "./snapshot.js";

export interface VerifyDeps {
  dataDir: string;
  zone: string;
  backup: Config["backup"];
  scopes: ScopeStore;
  ops: OpsStore;
  runner: Runner;
  /** `VACUUM INTO` of the live file in a worker thread, so the service keeps answering (section 11). */
  snapshot: Snapshot;
  now: () => Date;
  lexical: LexicalOptions;
  keyDir: KeyDirectory;
}

export interface SourceReport {
  source: "live-snapshot" | "copy" | "litestream";
  ok: boolean;
  checks: Check[];
  counts: Record<string, number>;
}

export interface ScopeReport {
  scope: string;
  ok: boolean;
  checked_at: string;
  sources: SourceReport[];
  /** Rules that differ between live and backup only because they changed after the backup. */
  exceptions: string[];
}

export interface VerifyReport {
  ok: boolean;
  scopes: ScopeReport[];
}

function report(source: SourceReport["source"], checks: Check[], counts: Record<string, number>): SourceReport {
  return { source, ok: checks.every((c) => c.ok), checks, counts };
}

/** The live baseline through the snapshot worker; the open check first, so a locked scope is not read. */
async function liveSnapshot(deps: VerifyDeps, scope: string, path: string): Promise<Check> {
  try {
    deps.scopes.open(scope);
  } catch (error) {
    if (error instanceof ScopeLockedError) return { check: "snapshot", ok: false, detail: `scope-locked: ${error.reason}` };
    if (error instanceof ScopeNotCreatedError) return { check: "snapshot", ok: false, detail: "scope not created" };
    throw error;
  }
  try {
    await deps.snapshot(deps.scopes.path(scope), path);
    return { check: "snapshot", ok: true };
  } catch (error) {
    return { check: "snapshot", ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Verifies one scope (backup.md "Verify"): a `VACUUM INTO` snapshot of the live file (worker thread) as baseline,
 * the newest backup fetched into a temporary file, both checked (integrity, `meta.scope`, sample
 * query, counts), rule exports compared. The temporary files live in the private data dir and are
 * removed afterwards; the result goes to `backup_state`.
 */
export async function verifyScope(deps: VerifyDeps, scope: string): Promise<ScopeReport> {
  const at = deps.now();
  const state = deps.ops.getBackupState(scope);
  const tmp = mkdtempSync(join(deps.dataDir, ".verify-"));
  try {
    const livePath = join(tmp, "live.sqlite");
    const backupPath = join(tmp, "backup.sqlite");

    const liveChecks = [await liveSnapshot(deps, scope, livePath)];
    const live = liveChecks[0]?.ok === true ? inspectFile(livePath, scope) : UNREAD;
    liveChecks.push(...live.checks);
    if (live.checks.length > 0) {
      const remembered = state?.versionCount ?? 0;
      liveChecks.push(
        live.versions >= remembered
          ? { check: "versions-remembered", ok: true }
          : { check: "versions-remembered", ok: false, detail: `${String(live.versions)} < ${String(remembered)}` },
      );
    }

    const kind = deps.backup.kind;
    const fetched = await fetchBackup({
      kind,
      directory: deps.backup.kind === "copy" ? deps.backup.directory : null,
      livePath: deps.scopes.path(scope),
      scope,
      out: backupPath,
      runner: deps.runner,
      identities: await usableIdentities(deps.keyDir, deps.ops, scope),
      maxPlainBytes: deps.backup.max_plain_bytes,
    });
    const backupChecks = [fetched.check];
    const recorded = state?.lastCopySha256 ?? null;
    if (fetched.sha256 !== null && recorded !== null) backupChecks.push(copyCurrent(fetched.sha256, recorded));
    const backup = fetched.check.ok ? inspectFile(backupPath, scope) : UNREAD;
    backupChecks.push(...backup.checks);
    let exceptions: string[] = [];
    const readable = (checks: Check[]): boolean => checks.length > 1 && checks.every((c) => c.ok);
    if (readable(backupChecks)) {
      const tables = backup.appendOnly;
      backupChecks.push(countsAtLeast(backup.counts, state?.verifiedCounts ?? {}, tables, "not-older-than-last-verified"));
      const journal = deps.ops.redactionJournal(scope);
      const subset = tombstonesSubset(backupPath, journal);
      backupChecks.push(subset);
      const replayed = subset.ok ? replayChecks(backupPath, journal, { lexical: deps.lexical, dataDir: deps.dataDir }).checks : [];
      backupChecks.push(...replayed);
      if (subset.ok && replayed.every((c) => c.ok) && readable(liveChecks)) {
        backupChecks.push(countsAtLeast(live.counts, backup.counts, tables, "not-ahead-of-live"));
        const comparison = compareExports(livePath, backupPath, deps.zone, at);
        backupChecks.push(comparison.check);
        exceptions = comparison.exceptions;
      }
    }

    const appendOnlyCounts = Object.fromEntries(backup.appendOnly.map((t) => [t, backup.counts[t] ?? 0]));
    const sources = [report("live-snapshot", liveChecks, live.counts), report(kind, backupChecks, backup.counts)];
    const result: ScopeReport = { scope, ok: sources.every((s) => s.ok), checked_at: at.toISOString(), sources, exceptions };
    if (state !== undefined) deps.ops.recordVerify(scope, { ok: result.ok, result, counts: result.ok ? appendOnlyCounts : null });
    if (state !== undefined && result.ok && fetched.keyId !== null) deps.ops.recordProven(scope, { keyId: fetched.keyId, at: deps.now().toISOString() });
    return result;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Every created scope, or the one named. */
export async function verifyBackups(deps: VerifyDeps, scopes: readonly string[]): Promise<VerifyReport> {
  const reports: ScopeReport[] = [];
  for (const s of scopes) reports.push(await verifyScope(deps, s));
  return { ok: reports.length > 0 && reports.every((r) => r.ok), scopes: reports };
}
