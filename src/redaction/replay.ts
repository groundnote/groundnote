import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { MountGuard } from "../backup/directory.js";
import type { Config } from "../config/file.js";
import { compact, openConnection, type Db } from "../db/connection.js";
import { CopySchemaUnexpected, copySchemaProblemOf } from "../db/copy-schema.js";
import { migrate } from "../db/migrate.js";
import { scopeMigrations } from "../db/migrations/scope/index.js";
import type { JournalEntry, OpsStore, RedactionCategory } from "../db/ops-store.js";
import type { Logger } from "../log.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { clearForeignLog, describeTarget, failureCode, finishPurgeOnce, purgeInTransaction, removeWorkLeftovers, scrubbedLogRows, workLeftovers, type FinishedState } from "./purge.js";
import { residue, type ResidueHit } from "./residue.js";

export { removeWorkLeftovers };

export interface ReplayDeps {
  ops: OpsStore;
  lexical: LexicalOptions;
  backup: Config["backup"];
  log: Logger;
  dataDir: string;
  /** The configured scopes: the created ones among them can hold a twin (docs/redaction.md 4.4). */
  configured: readonly string[];
  mountGuard?: MountGuard;
}

interface TombstoneRow {
  seq: number;
  id: string;
  target: string;
  category: RedactionCategory;
  decided_by: string;
  decided_by_identity: string;
  redacted_at: string;
}

function tombstonesOf(db: Db): TombstoneRow[] {
  return db
    .prepare("SELECT seq, id, target, category, decided_by, decided_by_identity, redacted_at FROM redaction ORDER BY seq")
    .all() as TombstoneRow[];
}

/** A file that holds a journal id on another target, or swallowed a tombstone: it must not pass as replayed. Names no ref. */
export class TombstoneConflict extends Error {
  constructor(detail: string) {
    super(`tombstone-conflict: ${detail}`);
    this.name = "TombstoneConflict";
  }
}

/**
 * Applies journal entries with their original id, seq, person, category and time; the trigger does the rest.
 * Answers the rows that are really there afterwards: a forged `RAISE(IGNORE)` inserts none and throws.
 */
function applyJournalEntries(db: Db, entries: readonly JournalEntry[], lexical: LexicalOptions): number {
  const ordered = [...entries].sort((a, b) => a.seq - b.seq);
  const targets = ordered.map((entry) => describeTarget(db, entry.target));
  const insert = db.prepare(
    "INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    for (const e of ordered) insert.run(e.seq, e.id, e.target, e.category, e.decidedBy, e.decidedByIdentity, e.redactedAt);
    const swallowed = missingIn(db, ordered).length;
    if (swallowed > 0) throw new TombstoneConflict(`${String(swallowed)} journal entries were not inserted`);
    purgeInTransaction(db, targets, { lexical });
  })();
  return ordered.length;
}

/** The entries the file lacks. The same id on another target is no tombstone of the entry: a decoy, and an error. */
function missingIn(db: Db, journal: readonly JournalEntry[]): JournalEntry[] {
  const present = new Map(tombstonesOf(db).map((row) => [row.id, row.target]));
  const decoys = journal.filter((entry) => present.has(entry.id) && present.get(entry.id) !== entry.target).length;
  if (decoys > 0) throw new TombstoneConflict(`${String(decoys)} journal ids stand on another target in the file`);
  return journal.filter((entry) => !present.has(entry.id));
}

/** The rows a replay is about to clear, for their twins: read before its commit, as in a direct run. */
function queueTwins(deps: ReplayDeps, scope: string, db: Db, entries: readonly JournalEntry[]): void {
  const twins = scrubbedLogRows(db, entries.map((entry) => describeTarget(db, entry.target)));
  const others = deps.configured.filter((other) => other !== scope && existsSync(join(deps.dataDir, "scopes", `${other}.sqlite`)));
  deps.ops.queueForeignScrub(others.flatMap((other) => twins.map((logId) => ({ scope: other, logId }))));
}

const WITHOUT_TOKENS = { tokens: [], fresh: new Set<string>() };

/** The ids that wait for this scope; a failure leaves them for the next attempt and locks nothing (docs/redaction.md 4.4). */
function workOffForeign(deps: ReplayDeps, scope: string, db: Db): void {
  if (deps.ops.foreignScrubIds(scope).length === 0) return;
  try {
    if (!clearForeignLog(deps.ops, deps.backup, scope, db, WITHOUT_TOKENS)) deps.log.warn("redaction-foreign-scrub-failed", { scope, code: "busy" });
  } catch (error) {
    deps.log.warn("redaction-foreign-scrub-failed", { scope, code: failureCode(error) });
  }
}

/** One attempt at an open purge; a failure is logged and leaves it open, it locks nothing (docs/redaction.md 4.4). */
function finishLogged(deps: ReplayDeps, scope: string, db: Db): FinishedState {
  const { state, failure } = finishPurgeOnce(db, scope, deps.backup, deps.mountGuard);
  if (failure !== null) deps.log.error("redaction-purge-failed", { scope, code: failure });
  // Plaintext in a work folder outlives every tombstone: only the retry, under the lock, may end that.
  return workLeftovers(deps.dataDir).length > 0 ? "pending" : state;
}

/**
 * On every open of a live scope (docs/redaction.md §7): the file converges to the journal, the journal
 * learns what only the file knows, and open post-commit purges finish. A throw locks the scope. A second
 * run changes nothing.
 */
export function replayIntoLive(deps: ReplayDeps, scope: string, db: Db): void {
  const journal = deps.ops.redactionJournal(scope);
  const missing = missingIn(db, journal);
  if (missing.length > 0) {
    queueTwins(deps, scope, db, missing);
    applyJournalEntries(db, missing, deps.lexical);
    // No tokens to clear other scopes with: they would be removed content in `ops.sqlite` (docs/redaction.md 4.4).
    deps.log.warn("redaction-foreign-scrub-skipped", { scope, count: missing.length });
  }

  const known = new Set(journal.map((entry) => entry.id));
  const unknown = tombstonesOf(db).filter((row) => !known.has(row.id));
  if (unknown.length > 0) {
    deps.ops.adoptTombstones(
      unknown.map((row) => ({
        id: row.id,
        scope,
        seq: row.seq,
        target: row.target,
        category: row.category,
        decidedBy: row.decided_by,
        decidedByIdentity: row.decided_by_identity,
        redactedAt: row.redacted_at,
        rotateRequested: false,
      })),
    );
  }

  workOffForeign(deps, scope, db);
  const open = deps.ops.openPurges(scope);
  if (missing.length === 0 && open.length === 0 && unknown.length === 0) return;
  if (missing.length > 0 || open.length > 0) {
    const state = finishLogged(deps, scope, db);
    deps.ops.setPurgeState([...new Set([...open, ...missing.map((entry) => entry.id)])], state);
  }
  deps.log.info("redaction-replayed", { scope, applied: missing.length, journaled: unknown.length });
}

/**
 * The retry of `src/main.ts`: an entry stays open until a compaction gets through (docs/redaction.md 4.4).
 * `journaled` too: a scope that answers holds the tombstone, only its state could not be written after the commit.
 * Under the backup lock, because a work folder of a running job looks like a leftover; while a job holds it, the next minute.
 */
export function retryPendingPurges(deps: ReplayDeps, lock: { tryAcquire(job: "redact"): (() => void) | null }, open: (scope: string) => Db): void {
  const scopes = [...new Set([...deps.ops.pendingPurgeScopes(), ...deps.ops.foreignScrubScopes()])];
  if (scopes.length === 0) return;
  const release = lock.tryAcquire("redact");
  if (release === null) return;
  try {
    for (const code of removeWorkLeftovers(deps.dataDir)) deps.log.error("work-leftover-remove-failed", { code });
    for (const scope of scopes) {
      try {
        const db = open(scope);
        const stillOpen = deps.ops.openPurges(scope);
        if (stillOpen.length > 0) deps.ops.setPurgeState(stillOpen, finishLogged(deps, scope, db));
        workOffForeign(deps, scope, db);
      } catch (error) {
        deps.log.warn("redaction-purge-retry-failed", { scope, code: error instanceof Error ? error.name : "error" });
      }
    }
  } finally {
    release();
  }
}

export class ReplayRefused extends Error {
  constructor(readonly code: "target-in-scopes-dir") {
    super(code);
    this.name = "ReplayRefused";
  }
}

function refuseScopesDir(path: string, dataDir: string): void {
  const scopes = join(dataDir, "scopes");
  const real = existsSync(scopes) ? realpathSync(scopes) : resolve(scopes);
  const absolute = resolve(path);
  const parent = existsSync(dirname(absolute)) ? realpathSync(dirname(absolute)) : dirname(absolute);
  const rel = relative(real, parent);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) throw new ReplayRefused("target-in-scopes-dir");
}

export interface CopyReplay {
  applied: number;
  /** Non-empty: the failed check `tombstones-applied`. */
  residue: ResidueHit[];
}

/**
 * Brings a copy, never a live file, to the journal before it is linked or compared (docs/redaction.md
 * §7). The file is untrusted and may be older than the code, so its schema is read before it is opened for
 * writing; a trigger of its own would run in this process.
 */
export function replayIntoCopy(path: string, journal: readonly JournalEntry[], options: { lexical: LexicalOptions; dataDir: string }): CopyReplay {
  refuseScopesDir(path, options.dataDir);
  const unexpected = copySchemaProblemOf(path);
  if (unexpected !== null) throw new CopySchemaUnexpected(unexpected);
  const db = openConnection(path, { mustExist: true });
  try {
    db.pragma("trusted_schema = OFF");
    db.pragma("cell_size_check = ON");
    migrate(db, scopeMigrations, () => {
      throw new Error("a copy has no meta row");
    });
    const missing = missingIn(db, journal);
    const applied = missing.length > 0 ? applyJournalEntries(db, missing, options.lexical) : 0;
    const hits = residue(db, journal.map((entry) => entry.target));
    if (hits.length === 0) compact(db);
    return { applied, residue: hits };
  } finally {
    db.close();
  }
}
