import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";
import type { JournalHead } from "./statements.js";

/**
 * The host's check of a holder's journal head (docs/architecture.md §16.18 4i-4a, S1/R1, S7, R9, R11): the head of an
 * outcome, a hello or a poll against the heads the host took for that holder and `state_id` (ops migration 0045). The
 * holder's chain has no anchor at its end, so the host is that anchor: a cut, emptied or rewritten end shows here at the
 * next head the holder sends.
 */

/** `behind`: the head stepped back, now or before, under this `state_id` (d4, d5). */
export type JournalVerdict = "ok" | "behind";

/**
 * Where a head comes from. An outcome is checked against the outcomes' head only: the spool sends an outcome decided
 * before a later hello or poll, so its head may lie below theirs (R1 of the 4i-4a review). A hello or a poll is checked
 * against the greater of both.
 */
export type HeadSource = "outcome" | "channel";

interface Level {
  lines: number;
  sha256: string;
}

interface Row {
  outcome_lines: number | null;
  outcome_sha256: string | null;
  channel_lines: number | null;
  channel_sha256: string | null;
  seq: number;
  behind_at: string | null;
}

/**
 * A step back against a stored head: fewer lines, as many with another last line, or one more whose `prev` is not the
 * stored last line (R11). Two or more lines further on the host cannot check the lines between; it takes the new head.
 */
function stepsBack(stored: Level, head: JournalHead): boolean {
  if (head.journal_lines < stored.lines) return true;
  if (head.journal_lines === stored.lines) return head.journal_sha256 !== stored.sha256;
  return head.journal_lines === stored.lines + 1 && head.journal_prev !== stored.sha256;
}

function levelOf(lines: number | null, sha256: string | null): Level | null {
  return lines === null || sha256 === null ? null : { lines, sha256 };
}

/**
 * The stored heads a head of `source` is checked against: for an outcome the outcomes' head, and the channel's head too
 * once the outcome is at least as long (S2 of the second security review: a spooled outcome below it stays untouched);
 * the greater of both otherwise.
 */
function againstOf(row: Row, source: HeadSource, head: JournalHead): Level[] {
  const outcome = levelOf(row.outcome_lines, row.outcome_sha256);
  const channel = levelOf(row.channel_lines, row.channel_sha256);
  if (source === "outcome") return [outcome, channel !== null && head.journal_lines >= channel.lines ? channel : null].filter((level): level is Level => level !== null);
  const levels = [outcome, channel].filter((level): level is Level => level !== null);
  const greatest = Math.max(...levels.map((level) => level.lines));
  return levels.filter((level) => level.lines === greatest);
}

export class HolderJournals {
  constructor(
    private readonly db: Db,
    private readonly log: Logger,
  ) {}

  /**
   * Checks `head` for `holder` and keeps it in the level of `source` when it is further on, in one transaction of the ops
   * file. A step back marks the `state_id` for good and raises the alarm once; every later head under it is `behind`.
   * So is a head of a `state_id` the holder had before another (S1 of the 4i-4a security review): only a new `state_id`
   * starts anew (d5), since a fresh state releases nothing before `keyholder resume` (U2, V1). Every change of the
   * `state_id` a holder comes with raises an alarm of its own (R9).
   */
  check(holder: string, head: JournalHead, source: HeadSource, now: Date): JournalVerdict {
    const at = now.toISOString();
    const lines = source === "outcome" ? "outcome_lines" : "channel_lines";
    const sha256 = source === "outcome" ? "outcome_sha256" : "channel_sha256";
    const result = this.db
      .transaction((): { verdict: JournalVerdict; changedFrom: string | null; marked: boolean } => {
        const stored = this.db
          .prepare("SELECT outcome_lines, outcome_sha256, channel_lines, channel_sha256, seq, behind_at FROM sealed_holder_journal WHERE holder_id = ? AND state_id = ?")
          .get(holder, head.state_id) as Row | undefined;
        const current = this.db.prepare("SELECT state_id, seq FROM sealed_holder_journal WHERE holder_id = ? ORDER BY seq DESC LIMIT 1").get(holder) as { state_id: string; seq: number } | undefined;
        const changedFrom = current !== undefined && current.state_id !== head.state_id ? current.state_id : null;
        const seq = changedFrom !== null && current !== undefined ? current.seq + 1 : (stored?.seq ?? 1);
        if (stored === undefined) {
          this.db
            .prepare(`INSERT INTO sealed_holder_journal (holder_id, state_id, ${lines}, ${sha256}, seq, behind_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?)`)
            .run(holder, head.state_id, head.journal_lines, head.journal_sha256, seq, at);
          return { verdict: "ok", changedFrom, marked: false };
        }
        // A return to an earlier `state_id` marks only that one: its `seq` stays, so the newest stays current (R8 of the
        // second review).
        if (stored.behind_at !== null || changedFrom !== null || againstOf(stored, source, head).some((level) => stepsBack(level, head))) {
          this.db.prepare("UPDATE sealed_holder_journal SET behind_at = coalesce(behind_at, ?), updated_at = ? WHERE holder_id = ? AND state_id = ?").run(at, at, holder, head.state_id);
          return { verdict: "behind", changedFrom, marked: stored.behind_at === null };
        }
        const own = levelOf(source === "outcome" ? stored.outcome_lines : stored.channel_lines, source === "outcome" ? stored.outcome_sha256 : stored.channel_sha256);
        if (own === null || head.journal_lines > own.lines) {
          this.db.prepare(`UPDATE sealed_holder_journal SET ${lines} = ?, ${sha256} = ?, updated_at = ? WHERE holder_id = ? AND state_id = ?`).run(head.journal_lines, head.journal_sha256, at, holder, head.state_id);
        }
        return { verdict: "ok", changedFrom, marked: false };
      })
      .immediate();
    if (result.changedFrom !== null) this.log.error("sealed-holder-state-changed", { holder, from: result.changedFrom, to: head.state_id });
    if (result.marked) this.log.error("sealed-holder-journal-behind", { holder, state_id: head.state_id, source, lines: head.journal_lines });
    return result.verdict;
  }
}
