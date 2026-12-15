import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pinDirectory, stillPinned, type MountGuard, type PinnedDirectory } from "../backup/directory.js";
import type { Config } from "../config/file.js";
import { fts5Tables, tryCompact, type Db } from "../db/connection.js";
import { dropLexicalIndex } from "../db/fts.js";
import type { OpsStore } from "../db/ops-store.js";
import { REDACTED_ADDRESS, REDACTED_TEXT } from "../db/redaction-columns.js";
import { archiveSecond, isArchiveName, isArchiveStray } from "../domain/archive-name.js";
import { normalize, tokensOf } from "../graph/normalize.js";
import { DERIVED_PURGES, type DerivedPurge, type PurgeContext } from "./derived.js";
import { citingRules, parseTarget, removedColumns, removedTexts, type ParsedTarget } from "./targets.js";

/** A target as the purge needs it. Read before its tombstone: afterwards the tokens are gone from the rows. */
export interface PurgeTarget extends ParsedTarget {
  target: string;
  tokens: readonly string[];
}

/** A name is short and telling, running text is not: docs/redaction.md 4.4. */
const MIN_TOKEN = { name: 3, text: 4 } as const;

function tokensOfTexts(texts: readonly string[], minimum: number): string[] {
  return texts
    .filter((text) => text !== REDACTED_TEXT && text !== REDACTED_ADDRESS)
    .flatMap((text) => tokensOf(normalize(text)))
    .filter((token) => Array.from(token).length >= minimum);
}

/** A code for the process log, never a message: SQLite and the file system put text of the input there. */
export function failureCode(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return error instanceof Error ? error.name : "error";
}

export function describeTarget(db: Db, target: string): PurgeTarget {
  const parsed = parseTarget(target);
  if (parsed === undefined) throw new Error("a tombstone names no valid target");
  const tokens = removedColumns(parsed.kind).flatMap((removed) => {
    const { token } = removed.column;
    return token === undefined || token === "none" ? [] : tokensOfTexts(removedTexts(db, parsed, removed), MIN_TOKEN[token]);
  });
  return { ...parsed, target, tokens: [...new Set(tokens)] };
}

/** The rows removed by one entry, or `undefined` when it has no hook for this target. A target may name no row (replay). */
function runHook(db: Db, purge: DerivedPurge, target: PurgeTarget, ctx: PurgeContext): number | undefined {
  switch (target.kind) {
    case "rule": {
      const rule = db.prepare("SELECT id, seq FROM rule WHERE id = ?").get(target.id) as { id: string; seq: number } | undefined;
      return rule === undefined ? undefined : purge.purgeRule?.(db, rule, ctx);
    }
    case "source":
      return purge.purgeSource?.(db, { id: target.id, citing: citingRules(db, target.id) }, ctx);
    case "entity": {
      const entity = db.prepare("SELECT id, seq FROM entity WHERE id = ?").get(target.id) as { id: string; seq: number } | undefined;
      return entity === undefined ? undefined : purge.purgeEntity?.(db, entity, ctx);
    }
    case "link":
      return undefined;
  }
}

function optimize(db: Db, touched: ReadonlySet<string>): void {
  for (const table of fts5Tables(db).filter((name) => touched.has(name))) db.exec(`INSERT INTO "${table}"("${table}") VALUES('optimize')`);
}

const NOT_SCRUBBED = "(coalesce(terms, '[]') <> '[]' OR coalesce(variants, '[]') <> '[]' OR coalesce(stages, '[]') <> '[]')";
const SCRUB = `UPDATE search_log SET
    terms = CASE WHEN terms IS NULL THEN NULL ELSE '[]' END,
    variants = CASE WHEN variants IS NULL THEN NULL ELSE '[]' END,
    stages = CASE WHEN stages IS NULL THEN NULL ELSE '[]' END`;

function rowsNamingTarget(db: Db, target: string): string[] {
  return db
    .prepare(
      `SELECT id FROM search_log WHERE ${NOT_SCRUBBED} AND EXISTS (SELECT 1 FROM json_each(search_log.refs) j
         WHERE j.value = @target OR substr(j.value, 1, length(@target) + 1) = @target || '@')`,
    )
    .pluck()
    .all({ target }) as string[];
}

/** The strings of a logged `terms` (array) or `variants` (object of arrays), keys included. */
function loggedStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(loggedStrings);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...loggedStrings(inner)]);
  }
  return [];
}

function rowsHoldingToken(db: Db, tokens: ReadonlySet<string>): string[] {
  if (tokens.size === 0) return [];
  const rows = db
    .prepare(`SELECT id, terms, variants FROM search_log WHERE ${NOT_SCRUBBED}`)
    .all() as { id: string; terms: string | null; variants: string | null }[];
  return rows
    .filter((row) => {
      const logged = [row.terms, row.variants].flatMap((json) => (json === null ? [] : loggedStrings(JSON.parse(json))));
      return logged.some((text) => tokensOf(normalize(text)).some((token) => tokens.has(token)));
    })
    .map((row) => row.id);
}

/**
 * The search-log rows a tombstone clears (docs/redaction.md 4.4): every row that names a target, and every
 * row whose terms or variants hold a token of what goes, also a search that found nothing.
 */
export function scrubbedLogRows(db: Db, targets: readonly PurgeTarget[]): string[] {
  const byRef = targets.flatMap((target) => rowsNamingTarget(db, target.target));
  return [...new Set([...byRef, ...rowsHoldingToken(db, new Set(targets.flatMap((target) => target.tokens)))])];
}

/**
 * The log of another scope after the commit (docs/redaction.md 4.4): a search over several scopes wrote one row with
 * one id into each file. So by token, and the twins of the rows its own scope cleared; never by ref, because a ref
 * there names that scope's own target. `false` when a reader kept old bytes in the file. An id from an earlier pass may
 * name a row that pass cleared while the compaction stayed busy, so only `fresh` ids, written just now, may go without one.
 */
export function scrubForeignLog(db: Db, tokens: readonly string[], twins: readonly string[], fresh: ReadonlySet<string> = new Set()): boolean {
  const present = db.prepare(`SELECT 1 FROM search_log WHERE id = ? AND ${NOT_SCRUBBED}`);
  const rows = [...new Set([...rowsHoldingToken(db, new Set(tokens)), ...twins.filter((id) => present.get(id) !== undefined)])];
  const scrub = db.prepare(`${SCRUB} WHERE id = ?`);
  if (rows.length > 0) {
    db.transaction(() => {
      for (const id of rows) scrub.run(id);
    })();
  }
  return rows.length === 0 && twins.every((id) => fresh.has(id)) ? true : tryCompact(db);
}

/**
 * The waiting ids of a scope (docs/redaction.md 4.4). An id goes after a compaction that got through; with Litestream, where
 * a reader is the normal case, after its row: the pages wait for its checkpoint and the reseed. Answers whether it got through.
 */
export function clearForeignLog(ops: Pick<OpsStore, "foreignScrubIds" | "finishForeignScrub">, backup: Config["backup"], scope: string, db: Db, clearing: { tokens: readonly string[]; fresh: ReadonlySet<string> }): boolean {
  const ids = ops.foreignScrubIds(scope);
  const clean = scrubForeignLog(db, clearing.tokens, ids, clearing.fresh);
  if (clean || backup.kind === "litestream") ops.finishForeignScrub(scope, ids);
  return clean;
}

/** Work folders that may hold a plaintext copy of a scope: backup, verify, probe and the nightly quality run (`.eval-*`). */
/** `.standing-*`: a standing dry run's copy of a scope file (D499), which a redaction stops; one left over holds the purge. */
const WORK_FOLDER = /^\.(?:backup|verify|probe|eval|standing)-/;

/** The names, read only. A purge is not done while one lies there. */
export function workLeftovers(dataDir: string): string[] {
  return readdirSync(dataDir).filter((name) => WORK_FOLDER.test(name));
}

/**
 * Removes what a killed run, verify or probe left in the data dir: plaintext copies of whole scope files that a later
 * redaction would not reach (docs/redaction.md 4.4). Only where nothing can be using them, before the first open or under
 * the backup lock. Answers the codes of what could not be removed.
 */
export function removeWorkLeftovers(dataDir: string): string[] {
  return workLeftovers(dataDir)
    .flatMap((name) => {
      try {
        rmSync(join(dataDir, name), { recursive: true, force: true });
        return [];
      } catch (error) {
        return [failureCode(error)];
      }
    });
}

export interface PurgeCounts {
  indexRows: number;
  /** Ids of the search-log rows cleared here, for their twins in other scopes. */
  logRows: readonly string[];
}

/** Everything of docs/redaction.md 4.4 that belongs in the transaction of the tombstones; they are in place. */
export function purgeInTransaction(db: Db, targets: readonly PurgeTarget[], ctx: PurgeContext): PurgeCounts {
  const touched = new Set<string>();
  let indexRows = 0;
  for (const target of targets) {
    for (const purge of DERIVED_PURGES) {
      const changed = runHook(db, purge, target, ctx);
      if (changed === undefined) continue;
      indexRows += changed;
      for (const table of purge.tables) touched.add(table);
    }
  }
  optimize(db, touched);
  const scrub = db.prepare(`${SCRUB} WHERE id = ?`);
  const logRows = scrubbedLogRows(db, targets);
  for (const id of logRows) scrub.run(id);
  dropLexicalIndex(db);
  return { indexRows, logRows };
}

interface ArchiveDeletion {
  removed: number;
  failed: boolean;
}

/** `undefined`: the directory cannot be read, so whatever it holds stays. */
function exportNames(directory: string): string[] | undefined {
  try {
    return readdirSync(directory);
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? [] : undefined;
  }
}

/** Every archive of the scope with its `.sha256`, plaintext or encrypted (docs/redaction.md 4.4, D118); a name with the prefix and another ending is a stray. */
export function archiveCount(backup: Config["backup"], scope: string): number {
  if (backup.export_directory === undefined) return 0;
  return exportNames(join(backup.export_directory, scope))?.filter((name) => isArchiveName(name, scope)).length ?? 0;
}

/** What `deleteArchives` leaves and a person has to look at (docs/redaction.md 4.4). */
export function archiveStrays(backup: Config["backup"], scope: string): number {
  if (backup.export_directory === undefined) return 0;
  return exportNames(join(backup.export_directory, scope))?.filter((name) => isArchiveStray(name, scope)).length ?? 0;
}

/** `undefined`: no such folder. Throws for a link or a foreign folder, which a shared export directory can hold. */
function pinnedArchiveFolder(directory: string): PinnedDirectory | undefined {
  try {
    return pinDirectory(directory, "export-directory-invalid");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** A missing root, or with `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1` one without a mount, is a volume that is away, not an empty one. */
function exportRootPresent(root: string, mountGuard: MountGuard | undefined): boolean {
  try {
    statSync(root);
    return mountGuard?.(root) !== true;
  } catch {
    return false;
  }
}

export function deleteArchives(backup: Config["backup"], scope: string, keepAfterSecond?: number, mountGuard?: MountGuard): ArchiveDeletion {
  if (backup.export_directory === undefined) return { removed: 0, failed: false };
  if (!exportRootPresent(backup.export_directory, mountGuard)) return { removed: 0, failed: true };
  const directory = join(backup.export_directory, scope);
  let folder: PinnedDirectory | undefined;
  try {
    folder = pinnedArchiveFolder(directory);
  } catch {
    return { removed: 0, failed: true };
  }
  if (folder === undefined) return { removed: 0, failed: false };
  const present = exportNames(directory);
  if (present === undefined) return { removed: 0, failed: true };
  const names = present.filter((name) => isArchiveName(name, scope));
  let removed = 0;
  let failed = present.some((name) => isArchiveStray(name, scope));
  // In doubt it goes: a name that cannot be read proves nothing, and the second of the tombstone says nothing about the order.
  const kept = (name: string): boolean => keepAfterSecond !== undefined && (archiveSecond(name, scope) ?? Number.NEGATIVE_INFINITY) > keepAfterSecond;
  for (const name of names.filter((candidate) => !kept(candidate))) {
    // A name deleted through a swapped folder would hit whatever carries it there: the purge stays open instead.
    if (!stillPinned(folder)) return { removed, failed: true };
    try {
      rmSync(join(directory, name));
      removed++;
    } catch {
      failed = true;
    }
  }
  return { removed, failed };
}

export type FinishedState = "purged" | "pending" | "litestream";

export interface FinishedPurge {
  state: FinishedState;
  exports: number;
  /** Code of a compaction that failed for another reason than a reader in the way, a full disk for example. */
  failure: string | null;
}

interface Compaction {
  clean: boolean;
  failure: string | null;
}

/**
 * True when nothing held a checkpoint back. Without waiting: every statement here blocks the whole
 * process, and the connection's `busy_timeout` would add seconds per attempt to the back-off below.
 * Never throws: the tombstones are committed, so a failure leaves a purge open (docs/redaction.md 4.4).
 */
function compaction(db: Db): Compaction {
  try {
    return { clean: tryCompact(db), failure: null };
  } catch (error) {
    return { clean: false, failure: failureCode(error) };
  }
}

/** Tombstones each connection's file was compacted clean for: removals are what a compaction is for, and each `VACUUM` rewrites the file. */
const compactedFor = new WeakMap<Db, number>();

/** While only something else holds a purge open, the minutely retry repeats no `VACUUM` (docs/redaction.md 4.4). */
function compactionOnce(db: Db): Compaction {
  let tombstones: number;
  try {
    tombstones = db.prepare("SELECT count(*) FROM redaction").pluck().get() as number;
  } catch (error) {
    return { clean: false, failure: failureCode(error) };
  }
  if (compactedFor.get(db) === tombstones) return { clean: true, failure: null };
  const outcome = compaction(db);
  if (outcome.clean) compactedFor.set(db, tombstones);
  return outcome;
}

function finished(backup: Config["backup"], archives: ArchiveDeletion, { clean, failure }: Compaction): FinishedPurge {
  if (archives.failed || failure !== null) return { state: "pending", exports: archives.removed, failure };
  if (backup.kind === "litestream") return { state: "litestream", exports: archives.removed, failure };
  return { state: clean ? "purged" : "pending", exports: archives.removed, failure };
}

/** What may still hold removed content: archives up to the newest tombstone. A newer one is the clean archive of a later nightly. */
function deleteArchivesBeforeTombstones(db: Db, scope: string, backup: Config["backup"], mountGuard: MountGuard | undefined): ArchiveDeletion {
  let newest: string | null;
  try {
    newest = db.prepare("SELECT max(redacted_at) FROM redaction").pluck().get() as string | null;
  } catch {
    return { removed: 0, failed: true };
  }
  return deleteArchives(backup, scope, Math.floor(Date.parse(newest ?? "") / 1000), mountGuard);
}

/** One attempt, for the synchronous open path and the retry timer; `pending` stays for the next minute. */
export function finishPurgeOnce(db: Db, scope: string, backup: Config["backup"], mountGuard?: MountGuard): FinishedPurge {
  const archives = deleteArchivesBeforeTombstones(db, scope, backup, mountGuard);
  return finished(backup, archives, compactionOnce(db));
}

const COMPACT_RETRIES = 5;
const RETRY_DELAY_MS = 200;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * After the commit of a redaction (docs/redaction.md 4.4): five retries with 200 ms back-off when a
 * checkpoint reports busy. Litestream always reads, so it gets the one attempt of 4.5.
 */
export async function finishPurge(db: Db, scope: string, backup: Config["backup"], wait: (ms: number) => Promise<void> = delay, mountGuard?: MountGuard): Promise<FinishedPurge> {
  const archives = deleteArchives(backup, scope, undefined, mountGuard);
  let attempted = compaction(db);
  for (let attempt = 0; !attempted.clean && attempted.failure === null && backup.kind !== "litestream" && attempt < COMPACT_RETRIES; attempt++) {
    await wait(RETRY_DELAY_MS);
    attempted = compaction(db);
  }
  return finished(backup, archives, attempted);
}
