import type { MountGuard } from "../backup/directory.js";
import type { BackupLock } from "../backup/lock.js";
import type { RunAnswer } from "../backup/schemas.js";
import type { Config } from "../config/file.js";
import type { Db } from "../db/connection.js";
import type { JournalEntry, OpsStore, PurgeState, RedactionCategory } from "../db/ops-store.js";
import type { TargetKind } from "../db/redaction-columns.js";
import { ScopeLockedError, type ScopeStore } from "../db/scope-store.js";
import { tombstoneOf, type Tombstone } from "../domain/redacted.js";
import type { Logger } from "../log.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { derivedRowsOf } from "./derived.js";
import { PREVIEW_LIFETIME_S, signPreview, verifyPreview, type PreviewPayload, type VerifiedPreview } from "./preview.js";
import { archiveCount, clearForeignLog, describeTarget, failureCode, finishPurge, purgeInTransaction, removeWorkLeftovers, type FinishedPurge, scrubbedLogRows, type PurgeTarget, workLeftovers } from "./purge.js";
import type { FollowUpBackup, OldBackups, RedactionPreview } from "./schemas.js";
import { belongsToScope, contentOf, coveredRows, dependentsOf, parseTarget, requiredLinks, stampOf, targetExists, type ContentLine, type ParsedTarget } from "./targets.js";

export type { ContentLine, ContentField } from "./targets.js";

export interface RedactDeps {
  ops: OpsStore;
  scopes: ScopeStore;
  lexical: LexicalOptions;
  backup: Config["backup"];
  log: Logger;
  now: () => Date;
  /** Back-off between compaction attempts; the default waits for real. */
  wait?: (ms: number) => Promise<void>;
  mountGuard?: MountGuard;
}

export type RedactionRefusal = "invalid-target" | "not-found" | "already-redacted" | "required-missing";

/** Nothing was written (docs/redaction.md 5.5, step 7). */
export class RedactionRefused extends Error {
  constructor(readonly code: RedactionRefusal) {
    super(code);
    this.name = "RedactionRefused";
  }
}

export interface RedactRequest {
  scope: string;
  targets: readonly string[];
  category: RedactionCategory;
  rotateKey: boolean;
  /** The person's grant id, `person:…`. */
  decidedBy: string;
  decidedByIdentity: string;
  channel: string;
  /** In the scope transaction, so the access log row commits with the tombstones (5.5, step 9). */
  audit: (db: Db, tombstones: readonly JournalEntry[]) => void;
}

/** What clears the search terms in other scopes after the answer (docs/redaction.md 4.4): in memory, it holds removed text. */
export interface ForeignClearing {
  tokens: readonly string[];
  /** The ids this redaction queued for the other scopes. */
  fresh: ReadonlySet<string>;
}

export interface RedactOutcome {
  tombstones: { id: string; target: string }[];
  removed: Record<string, number>;
  purge: Exclude<PurgeState, "journaled">;
  /** Never part of an answer: its time and its result would tell about the other scopes. */
  foreign: ForeignClearing;
}

const KINDS: readonly TargetKind[] = ["rule", "source", "entity", "link"];

function checkedTargets(db: Db, targets: readonly string[]): ParsedTarget[] {
  return [...new Set(targets)].map((target) => {
    const parsed = parseTarget(target);
    if (parsed === undefined) throw new RedactionRefused("invalid-target");
    if (tombstoneOf(db, target) !== undefined) throw new RedactionRefused("already-redacted");
    if (!targetExists(db, parsed)) throw new RedactionRefused("not-found");
    return parsed;
  });
}

function journalEntries(db: Db, targets: readonly ParsedTarget[], request: RedactRequest, at: string): JournalEntry[] {
  const { max } = db.prepare("SELECT coalesce(max(seq), 0) AS max FROM redaction").get() as { max: number };
  return targets.map((target, i) => {
    const seq = max + 1 + i;
    return {
      id: `${request.scope}-t${String(seq).padStart(4, "0")}`,
      scope: request.scope,
      seq,
      target: `${target.kind}/${target.id}`,
      category: request.category,
      decidedBy: request.decidedBy,
      decidedByIdentity: request.decidedByIdentity,
      redactedAt: at,
      rotateRequested: request.rotateKey,
    };
  });
}

function sumCounts(counts: readonly Record<string, number>[]): Record<string, number> {
  const sum: Record<string, number> = {};
  for (const one of counts) for (const [key, n] of Object.entries(one)) sum[key] = (sum[key] ?? 0) + n;
  return sum;
}


function plusDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** What older copies still hold (docs/redaction.md 5.4): the retention names both days. */
export function oldBackups(ops: Pick<OpsStore, "currentKeyId">, scope: string, retentionDays: number, today: string, redactedOn: string): OldBackups {
  return {
    oldest_state: plusDays(today, -retentionDays),
    readable_until: plusDays(redactedOn, retentionDays),
    key_id: ops.currentKeyId(scope),
  };
}

/** The same for the answer after the commit: the tombstones stand, so a failed read costs the key id, never the answer. */
export function oldBackupsAfterCommit(deps: { ops: OpsStore; log: Logger }, scope: string, retentionDays: number, today: string): OldBackups {
  try {
    return oldBackups(deps.ops, scope, retentionDays, today, today);
  } catch (error) {
    deps.log.error("redaction-purge-failed", { scope, code: failureCode(error) });
    return oldBackups({ currentKeyId: () => null }, scope, retentionDays, today, today);
  }
}

export interface PreviewDeps {
  ops: OpsStore;
  backup: Config["backup"];
  secret: string;
  now: () => Date;
  retentionDays: number;
  today: string;
}

export interface PreviewPage {
  preview: RedactionPreview;
  content: ContentLine[];
}

/** The signed preview of one target (docs/redaction.md 5.2, 5.4). Read only; the caller has checked the scope. */
export function previewRedaction(deps: PreviewDeps, db: Db, input: { scope: string; target: string; identity: string }): PreviewPage {
  const parsed = parseTarget(input.target);
  if (parsed === undefined || !belongsToScope(parsed, input.scope)) throw new RedactionRefused("invalid-target");
  if (tombstoneOf(db, input.target) !== undefined) throw new RedactionRefused("already-redacted");
  if (!targetExists(db, parsed)) throw new RedactionRefused("not-found");
  const { dependents, truncated } = dependentsOf(db, parsed);
  const offered = dependents.map((dependent) => dependent.ref);
  const stamp = Object.fromEntries([input.target, ...offered].map((ref) => [ref, stampOfRef(db, ref)]));
  const payload: PreviewPayload = {
    v: 1,
    scope: input.scope,
    primary: input.target,
    offered,
    stamp,
    identity: input.identity,
    exp: Math.floor(deps.now().getTime() / 1000) + PREVIEW_LIFETIME_S,
  };
  return {
    preview: {
      preview: signPreview(deps.secret, payload),
      scope: input.scope,
      target: input.target,
      affected: {
        ...coveredRows(db, parsed),
        index_rows: derivedRowsOf(db, parsed),
        log_rows: scrubbedLogRows(db, [describeTarget(db, input.target)]).length,
        exports: archiveCount(deps.backup, input.scope),
      },
      dependents,
      dependents_truncated: truncated,
      old_backups: oldBackups(deps.ops, input.scope, deps.retentionDays, deps.today, deps.today),
    },
    content: contentOf(db, parsed),
  };
}

function stampOfRef(db: Db, ref: string): ReturnType<typeof stampOf> {
  const parsed = parseTarget(ref);
  if (parsed === undefined) throw new Error("a preview offers no invalid target");
  return stampOf(db, parsed);
}

/** The required dependents of `primary` the targets leave out (D416): a redaction without them is refused. */
export function requiredMissing(db: Db, primary: string, targets: readonly string[]): string[] {
  const parsed = parseTarget(primary);
  if (parsed === undefined) return [];
  return requiredLinks(db, parsed).filter((link) => !targets.includes(link));
}

export function checkPreview(secret: string, token: string, identity: string, now: Date): VerifiedPreview {
  return verifyPreview(secret, token, identity, now);
}

/**
 * Step 7: append-only means any change of a target shows up in its stamp. A merge confirmed after the preview changes
 * no stamp, so the entities offered now must all have been offered then: else a duplicate would escape (D233). The
 * same holds for a link that copies a removed quote and was filed after the preview (D416).
 */
export function stampUnchanged(db: Db, payload: PreviewPayload): boolean {
  const primary = parseTarget(payload.primary);
  if (primary === undefined) return false;
  const offered = new Set(payload.offered);
  if (dependentsOf(db, primary).dependents.some((d) => (d.kind === "entity" || d.required) && !offered.has(d.ref))) return false;
  return Object.entries(payload.stamp).every(([ref, stamp]) => {
    const now = stampOfRef(db, ref);
    return now.rows === stamp.rows && now.max_version === stamp.max_version && now.max_decision === stamp.max_decision;
  });
}

export interface FollowUpDeps {
  lock: BackupLock;
  /** The release of the lock the redaction still holds: it passes to the follow-up here. */
  release: () => void;
  run: () => Promise<RunAnswer>;
  backup: Config["backup"];
  log: Logger;
  /** The clearing of the other scopes: first, so the new copy holds none of it; awaited before the run. */
  scrub: () => void | Promise<void>;
  /** Settles when the answer has left: nothing here may be measurable in it. */
  answered: Promise<void>;
}

/**
 * Takes over the backup lock the redaction holds and returns at once. After the answer: the clearing of the other scopes,
 * then the run that replaces the newest copy (docs/redaction.md 4.4, 7.1). Both outcomes reach the process log and
 * `last_backup_at`, never the request that started them. `litestream` has no run.
 */
export function startFollowUpBackup(deps: FollowUpDeps, scope: string): FollowUpBackup {
  const litestream = deps.backup.kind === "litestream";
  deps.lock.handOver(litestream ? "redact" : "run");
  void deps.answered
    .then(async () => {
      try {
        await deps.scrub();
      } catch (error) {
        deps.log.error("redaction-foreign-scrub-failed", { scope, code: failureCode(error) });
      }
    })
    .then(async () => {
      if (litestream) return;
      const answer = await deps.run();
      if (!answer.ok) deps.log.error("redaction-backup-failed", { scope, code: "backup-run-failed" });
    })
    .catch((error: unknown) => {
      deps.log.error("redaction-backup-failed", { scope, code: failureCode(error) });
    })
    .finally(deps.release);
  return litestream ? "litestream" : "started";
}

export interface RedactionView {
  tombstones: Tombstone[];
  rows: Record<string, number>;
  purge: Exclude<PurgeState, "journaled">;
  rotation: "requested" | "not-requested";
  oldBackups: OldBackups;
  /** Set when a run after the last of these tombstones holds a copy without them (docs/redaction.md 7.1). */
  backupAt: string | null;
}

interface TombstoneRow {
  id: string;
  target: string;
  category: RedactionCategory;
  decided_by: string;
  decided_by_identity: string;
  redacted_at: string;
}

/** The result page: the tombstones of one request share person and time, because a request has one clock reading. */
export function redactionView(deps: { ops: OpsStore; retentionDays: number; zoneDay: (at: string) => string; today: string }, db: Db, scope: string, id: string): RedactionView | undefined {
  const first = db.prepare("SELECT decided_by, redacted_at FROM redaction WHERE id = ?").get(id) as { decided_by: string; redacted_at: string } | undefined;
  if (first === undefined) return undefined;
  const rows = db
    .prepare("SELECT id, target, category, decided_by, decided_by_identity, redacted_at FROM redaction WHERE decided_by = ? AND redacted_at = ? ORDER BY seq")
    .all(first.decided_by, first.redacted_at) as TombstoneRow[];
  const covered = rows.flatMap((row) => {
    const parsed = parseTarget(row.target);
    return parsed === undefined ? [] : [coveredRows(db, parsed)];
  });
  const ids = new Set(rows.map((row) => row.id));
  const journal = deps.ops.redactionJournal(scope).filter((entry) => ids.has(entry.id));
  const state = deps.ops.purgeState(id);
  const last = deps.ops.getBackupState(scope)?.lastBackupAt ?? null;
  return {
    tombstones: rows.map((row) => ({ id: row.id, target: row.target, category: row.category, decidedBy: row.decided_by, decidedByIdentity: row.decided_by_identity, redactedAt: row.redacted_at })),
    rows: sumCounts(covered),
    purge: state === undefined || state === "journaled" ? "pending" : state,
    rotation: journal.some((entry) => entry.rotateRequested) ? "requested" : "not-requested",
    oldBackups: oldBackups(deps.ops, scope, deps.retentionDays, deps.today, deps.zoneDay(first.redacted_at)),
    backupAt: last !== null && last >= first.redacted_at ? last : null,
  };
}

/** The scopes that can hold a twin: created, or locked with a file of unknown state. */
function otherScopes(scopes: ScopeStore, scope: string): string[] {
  return scopes.configuredScopes().filter((other) => other !== scope && (scopes.exists(other) || scopes.lockReason(other) !== undefined));
}

/**
 * Every other scope, each on its own; a scope that cannot be cleared is named in the process log, and no answer counts
 * them. After the answer and under the backup lock (docs/redaction.md 4.4). A reader is the normal case with Litestream.
 */
export function scrubOtherScopes(deps: Pick<RedactDeps, "ops" | "scopes" | "backup" | "log">, scope: string, foreign: ForeignClearing): void {
  const failed = (other: string, code: string): void => {
    deps.log.error("redaction-foreign-scrub-failed", { scope: other, code });
  };
  const busy = (other: string): void => {
    if (deps.backup.kind === "litestream") deps.log.warn("redaction-foreign-scrub-failed", { scope: other, code: "busy" });
    else failed(other, "busy");
  };
  for (const other of otherScopes(deps.scopes, scope)) {
    try {
      if (!clearForeignLog(deps.ops, deps.backup, other, deps.scopes.open(other), foreign)) busy(other);
    } catch (error) {
      failed(other, error instanceof ScopeLockedError ? "scope-locked" : failureCode(error));
    }
  }
}

/**
 * Every work copy left in the data dir goes, under the backup lock the follow-up holds, once the standing dry runs have
 * stopped (D499). Fail closed: a copy that could not go holds the purge of these tombstones at `pending`, and the retry
 * removes it under the lock. Here and not in the route, which may not import `purge.ts` (docs/redaction.md §6).
 */
export function removeLeftoversOrHoldPurge(deps: Pick<RedactDeps, "ops" | "scopes" | "log">, ids: readonly string[]): void {
  const stuck = removeWorkLeftovers(deps.scopes.dataDir);
  for (const code of stuck) deps.log.error("work-leftover-remove-failed", { code });
  if (stuck.length > 0 || workLeftovers(deps.scopes.dataDir).length > 0) deps.ops.setPurgeState(ids, "pending");
}

/**
 * Everything after the commit (docs/redaction.md 4.4). The tombstones stand, so nothing here fails the request:
 * what did not get done stays an open purge in the journal for the retry of `src/main.ts`, and the log has the code.
 */
async function settleAfterCommit(deps: RedactDeps, scope: string, db: Db, ids: readonly string[], workLeft: boolean): Promise<FinishedPurge> {
  const logFailure = (code: string): void => {
    deps.log.error("redaction-purge-failed", { scope, code });
  };
  try {
    deps.scopes.recordWrite(scope);
  } catch (error) {
    logFailure(failureCode(error));
  }
  const purge = await finishPurge(db, scope, deps.backup, deps.wait, deps.mountGuard);
  if (purge.failure !== null) logFailure(purge.failure);
  // Plaintext still lies in a work folder: not purged, whatever the file says (the retry removes it under the lock).
  const settled: FinishedPurge = workLeft ? { ...purge, state: "pending" } : purge;
  try {
    deps.ops.setPurgeState(ids, settled.state);
    return settled;
  } catch (error) {
    logFailure(failureCode(error));
    return { ...settled, state: "pending" };
  }
}

/**
 * The only writer of new tombstones outside replay (docs/redaction.md 5.5, steps 7 to 11): journal, then
 * one scope transaction with tombstones, purge and audit, then the post-commit purge. The caller holds
 * the backup lock and has checked the preview.
 */
export async function redact(deps: RedactDeps, request: RedactRequest): Promise<RedactOutcome> {
  const db = deps.scopes.open(request.scope);
  const targets = checkedTargets(db, request.targets);
  // Checked here as well as in the route, for every caller; before the journal, so a refusal leaves nothing to replay (D416).
  if (targets.some((target) => requiredLinks(db, target).some((link) => !request.targets.includes(link)))) throw new RedactionRefused("required-missing");
  const entries = journalEntries(db, targets, request, deps.now().toISOString());
  const purgeTargets: PurgeTarget[] = entries.map((entry) => describeTarget(db, entry.target));
  const rows = sumCounts(targets.map((target) => coveredRows(db, target)));

  const stuck = removeWorkLeftovers(deps.scopes.dataDir);
  for (const code of stuck) deps.log.error("work-leftover-remove-failed", { code });

  // Read before the commit, which clears them: what the crash after it leaves is what the next open works off.
  const twins = scrubbedLogRows(db, purgeTargets);
  const others = otherScopes(deps.scopes, request.scope);
  deps.ops.journalRedactions(entries, others.flatMap((scope) => twins.map((logId) => ({ scope, logId }))));
  const insert = db.prepare(
    "INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  let counts;
  try {
    counts = db.transaction(() => {
      for (const e of entries) insert.run(e.seq, e.id, e.target, e.category, e.decidedBy, e.decidedByIdentity, e.redactedAt);
      const purged = purgeInTransaction(db, purgeTargets, { lexical: deps.lexical });
      request.audit(db, entries);
      return purged;
    })();
  } catch (error) {
    // The journal holds what the file did not take: nothing of the scope answers until a restart replays it (docs/redaction.md §7).
    deps.log.error("redaction-failed", { scope: request.scope, code: failureCode(error) });
    deps.scopes.lockAfterFailedRedaction(request.scope);
    throw error;
  }

  const ids = entries.map((entry) => entry.id);
  const finished = await settleAfterCommit(deps, request.scope, db, ids, stuck.length > 0);
  const kinds = KINDS.map((kind) => `${kind}:${String(targets.filter((target) => target.kind === kind).length)}`);
  // never a ref (a mail id can hold an address), never a text; a log field is a scalar
  deps.log.info("redaction", { grant: request.decidedBy, channel: request.channel, scope: request.scope, tombstones: ids.join(","), kinds: kinds.join(","), category: request.category, purge: finished.state });
  return {
    tombstones: entries.map((entry) => ({ id: entry.id, target: entry.target })),
    removed: { ...rows, index_rows: counts.indexRows, log_rows: counts.logRows.length, exports: finished.exports },
    purge: finished.state,
    foreign: { tokens: [...new Set(purgeTargets.flatMap((target) => target.tokens))], fresh: new Set(twins) },
  };
}
