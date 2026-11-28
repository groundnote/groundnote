import type { Db } from "../db/connection.js";

/**
 * The single writer and reader of `quote_supported` (scope 0062, architecture.md §17.5, E-008 V7c): the judge's
 * `supported` for a waiting proposal, bound to the source version whose window it saw.
 */

export function recordSupported(db: Db, entry: { ruleId: string; ruleVersion: number; sourceVersion: number; at: Date }): void {
  db.prepare("INSERT OR IGNORE INTO quote_supported (rule_id, rule_version, source_version, judged_at) VALUES (?, ?, ?, ?)").run(
    entry.ruleId,
    entry.ruleVersion,
    entry.sourceVersion,
    entry.at.toISOString(),
  );
}

/**
 * The judge's verdicts on `from` for the proposed copy `to` of the same text (D489): a held copy of the approval rerun
 * changes no word of statement or quote, so the judge's `supported` holds for it unchanged, with its own time.
 */
export function carrySupported(db: Db, ruleId: string, from: number, to: number): void {
  db.prepare(
    `INSERT OR IGNORE INTO quote_supported (rule_id, rule_version, source_version, judged_at)
     SELECT rule_id, ?, source_version, judged_at FROM quote_supported WHERE rule_id = ? AND rule_version = ?`,
  ).run(to, ruleId, from);
}

/** The judge found this proposal supported by the window of exactly that source version. */
export function supportedAt(db: Db, ruleId: string, ruleVersion: number, sourceVersion: number): boolean {
  return db.prepare("SELECT 1 FROM quote_supported WHERE rule_id = ? AND rule_version = ? AND source_version = ?").get(ruleId, ruleVersion, sourceVersion) !== undefined;
}
