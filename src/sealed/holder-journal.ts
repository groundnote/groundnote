import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";
import type { JournalHead } from "./statements.js";

/**
 * The host's check of a holder's journal head (docs/architecture.md §16.18 4i-4a, S1/R1, S7, R9, R11): the head of an
 * outcome, a hello or a poll against the greatest one the host took for that holder and `state_id` (ops migration 0045).
 * The holder's chain has no anchor at its end, so the host is that anchor: a cut, emptied or rewritten end shows here at
 * the next head the holder sends.
 */

/** `behind`: the head stepped back, now or before, under this `state_id` (d4, d5). */
export type JournalVerdict = "ok" | "behind";

interface Row {
  lines: number;
  sha256: string;
  seq: number;
  behind_at: string | null;
}

/**
 * A step back against the stored head: fewer lines, as many with another last line, or one more whose `prev` is not the
 * stored last line (R11). Two or more lines further on the host cannot check the lines between; it takes the new head.
 */
function stepsBack(stored: Row, head: JournalHead): boolean {
  if (head.journal_lines < stored.lines) return true;
  if (head.journal_lines === stored.lines) return head.journal_sha256 !== stored.sha256;
  return head.journal_lines === stored.lines + 1 && head.journal_prev !== stored.sha256;
}

export class HolderJournals {
  constructor(
    private readonly db: Db,
    private readonly log: Logger,
  ) {}

  /**
   * Checks `head` for `holder` and keeps it when it is further on, in one transaction of the ops file. A step back marks
   * the `state_id` for good and raises the alarm once; every later head under it is `behind`, until the holder comes with
   * a new `state_id` (d5), which starts anew, since a fresh state releases nothing before `keyholder resume` (U2, V1).
   * Every change of the `state_id` a holder comes with raises an alarm of its own (R9).
   */
  check(holder: string, head: JournalHead, now: Date): JournalVerdict {
    const at = now.toISOString();
    const result = this.db
      .transaction((): { verdict: JournalVerdict; changedFrom: string | null; marked: Row | null } => {
        const stored = this.db.prepare("SELECT lines, sha256, seq, behind_at FROM sealed_holder_journal WHERE holder_id = ? AND state_id = ?").get(holder, head.state_id) as Row | undefined;
        const current = this.db.prepare("SELECT state_id, seq FROM sealed_holder_journal WHERE holder_id = ? ORDER BY seq DESC LIMIT 1").get(holder) as { state_id: string; seq: number } | undefined;
        const changedFrom = current !== undefined && current.state_id !== head.state_id ? current.state_id : null;
        const seq = changedFrom !== null && current !== undefined ? current.seq + 1 : (stored?.seq ?? 1);
        if (stored === undefined) {
          this.db
            .prepare("INSERT INTO sealed_holder_journal (holder_id, state_id, lines, sha256, seq, behind_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?)")
            .run(holder, head.state_id, head.journal_lines, head.journal_sha256, seq, at);
          return { verdict: "ok", changedFrom, marked: null };
        }
        if (stored.behind_at !== null || stepsBack(stored, head)) {
          this.db.prepare("UPDATE sealed_holder_journal SET seq = ?, behind_at = coalesce(behind_at, ?), updated_at = ? WHERE holder_id = ? AND state_id = ?").run(seq, at, at, holder, head.state_id);
          return { verdict: "behind", changedFrom, marked: stored.behind_at === null ? stored : null };
        }
        if (head.journal_lines > stored.lines || changedFrom !== null) {
          this.db
            .prepare("UPDATE sealed_holder_journal SET lines = ?, sha256 = ?, seq = ?, updated_at = ? WHERE holder_id = ? AND state_id = ?")
            .run(head.journal_lines, head.journal_sha256, seq, at, holder, head.state_id);
        }
        return { verdict: "ok", changedFrom, marked: null };
      })
      .immediate();
    if (result.changedFrom !== null) this.log.error("sealed-holder-state-changed", { holder, from: result.changedFrom, to: head.state_id });
    if (result.marked !== null) {
      this.log.error("sealed-holder-journal-behind", { holder, state_id: head.state_id, stored_lines: result.marked.lines, lines: head.journal_lines });
    }
    return result.verdict;
  }
}
