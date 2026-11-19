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

/** The judge found this proposal supported by the window of exactly that source version. */
export function supportedAt(db: Db, ruleId: string, ruleVersion: number, sourceVersion: number): boolean {
  return db.prepare("SELECT 1 FROM quote_supported WHERE rule_id = ? AND rule_version = ? AND source_version = ?").get(ruleId, ruleVersion, sourceVersion) !== undefined;
}
