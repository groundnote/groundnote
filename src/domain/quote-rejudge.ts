import type { Db } from "../db/connection.js";

/**
 * The single writer and reader of `quote_rejudge` and `quote_rejudge_run` (scope 0069, D470): the answers of the
 * quote-support judge asked again by `approval rejudge`, and its runs.
 */

/** What a judge call answered; `budget` and `off` never reach the judge, an attachment never goes to it (D414). */
export type RejudgeVerdict = "supported" | "partial" | "unsupported" | "failed";

/** Why a run stopped before the end of its page; null when it read the page to the end. */
export const REJUDGE_HALTS = ["daily-limit", "budget-half", "budget", "judge-pending", "support-off"] as const;
export type RejudgeHalt = (typeof REJUDGE_HALTS)[number];

/** Judge calls of the rejudge per scope and UTC day (E-037, option A): some 0.03 USD at most a day and scope. */
export const REJUDGE_DAILY_LIMIT = 500;

/** The final answer (anything but `failed`) for the rule `r.id`'s current version and its source's current version, if any. */
const finalAnswer = (verdict: string): string => `EXISTS (SELECT 1 FROM quote_rejudge q
    JOIN current_version v ON v.rule_id = q.rule_id AND v.version = q.rule_version
    JOIN current_source s ON s.id = v.source_id AND s.version = q.source_version
   WHERE q.rule_id = r.id AND ${verdict})`;

/**
 * True for the rule `r.id` once the judge gave a final answer for its current version and its source's current version
 * (D470, S2): one draw per pair, only `failed` is asked again (`quote_rejudge_final` holds one such row per pair).
 */
export const QUOTE_REJUDGE_FINAL = finalAnswer("q.verdict <> 'failed'");

/**
 * True for the rule `r.id` when the final answer for its current versions is `supported`: then the kept exception
 * `quote-support` falls (D470). An answer for an older version of either counts for nothing.
 */
export const QUOTE_SUPPORT_LIFTED = finalAnswer("q.verdict = 'supported'");

export function quoteSupportLifted(db: Db, ruleId: string): boolean {
  const row = db.prepare(`SELECT ${QUOTE_SUPPORT_LIFTED} AS lifted FROM rule r WHERE r.id = ?`).get(ruleId) as { lifted: number } | undefined;
  return row?.lifted === 1;
}

export function recordRejudge(
  db: Db,
  row: { ruleId: string; ruleVersion: number; sourceVersion: number; windowFrom: "segments" | "excerpt" | "quote"; verdict: RejudgeVerdict; at: Date },
): void {
  db.prepare("INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    row.ruleId,
    row.ruleVersion,
    row.sourceVersion,
    row.windowFrom,
    row.verdict,
    row.at.toISOString(),
  );
}

/**
 * The final answers on `from` for the proposed copy `to` of the same text (D489): a held copy of the approval rerun
 * changes no word of statement or quote, so the answer stays final for the copy and `quote-support` stays lifted where
 * it was. Each row keeps its judge's time; `rejudgedSince` counts a carried answer once.
 */
export function carryRejudge(db: Db, ruleId: string, from: number, to: number): void {
  db.prepare(
    `INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at)
     SELECT rule_id, ?, source_version, window_from, verdict, judged_at FROM quote_rejudge
      WHERE rule_id = ? AND rule_version = ? AND verdict <> 'failed' ORDER BY seq`,
  ).run(to, ruleId, from);
}

/**
 * Judge calls of the rejudge in this scope file since `since` (an instant): what its daily limit counts. An answer
 * carried to a held copy (`carryRejudge`) repeats one of an earlier version of the rule to the time, so it is no call.
 */
export function rejudgedSince(db: Db, since: Date): number {
  return (
    db
      .prepare(
        `SELECT count(*) AS n FROM quote_rejudge q WHERE q.judged_at >= ?
            AND NOT EXISTS (SELECT 1 FROM quote_rejudge o WHERE o.rule_id = q.rule_id AND o.rule_version < q.rule_version
                              AND o.source_version = q.source_version AND o.window_from = q.window_from AND o.verdict = q.verdict
                              AND o.judged_at = q.judged_at)`,
      )
      .get(since.toISOString()) as { n: number }
  ).n;
}

export interface RejudgeRun {
  finishedAt: string;
  examined: number;
  judged: number;
  supported: number;
  halted: RejudgeHalt | null;
}

export function recordRejudgeRun(db: Db, run: Omit<RejudgeRun, "finishedAt"> & { at: Date; after: number }): number {
  const result = db
    .prepare("INSERT INTO quote_rejudge_run (finished_at, after_seq, examined, judged, supported, halted) VALUES (?, ?, ?, ?, ?, ?)")
    .run(run.at.toISOString(), run.after, run.examined, run.judged, run.supported, run.halted);
  return Number(result.lastInsertRowid);
}

/** The newest finished run of the scope, for `doctor` (`approval-rejudge`); null before the first. */
export function lastRejudgeRun(db: Db): RejudgeRun | null {
  const row = db.prepare("SELECT finished_at, examined, judged, supported, halted FROM quote_rejudge_run ORDER BY id DESC LIMIT 1").get() as
    | { finished_at: string; examined: number; judged: number; supported: number; halted: RejudgeHalt | null }
    | undefined;
  return row === undefined ? null : { finishedAt: row.finished_at, examined: row.examined, judged: row.judged, supported: row.supported, halted: row.halted };
}
