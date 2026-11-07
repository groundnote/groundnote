import type { EntryRef } from "../contracts/kinds.js";
import type { EntryStatePort, StateResult } from "../contracts/ports.js";
import type { Db } from "../db/connection.js";
import { CONFIRMED_LINK } from "../domain/kinds/recheck.js";

/**
 * Care of the store (docs/memory.md §6), as far as it needs no judgement: when a recheck is due, when a
 * commitment is overdue, which questions an adopted `answers` link closes. Everything here is computed
 * on read or runs through `EntryStatePort`; nothing folds or supersedes an entry.
 */

/** Day a commitment is due, or null: without a due date nothing is overdue, a recheck asks instead (§3). */
export function isOverdue(details: unknown, today: string): boolean {
  if (details === null || typeof details !== "object") return false;
  const { due, state } = details as { due?: unknown; state?: unknown };
  return state === "open" && typeof due === "string" && due !== "none" && due < today;
}

export interface Answer {
  scope: string;
  question: EntryRef;
  answeredBy: EntryRef;
  quote: string;
  sourceRef: string;
}

/**
 * Open questions with a confirmed `answers` link from a confirmed entry (§6: "question answered").
 * A link a person has yet to see is not here; the approval page shows it instead.
 */
export function answeredQuestions(db: Db, scope: string): Answer[] {
  const rows = db
    .prepare(
      `SELECT q.rule_id AS question, q.version AS qv, a.rule_id AS answer, a.version AS av, a.quote, a.source_id
         FROM link l
         JOIN current_version q ON l.to_ref IN ('rule/' || q.rule_id, 'rule/' || q.rule_id || '@' || q.version)
         JOIN current_version a ON l.from_ref = 'rule/' || a.rule_id OR l.from_ref GLOB 'rule/' || a.rule_id || '@*'
        WHERE l.type = 'answers' AND ${CONFIRMED_LINK}
          AND q.kind = 'question' AND q.status = 'confirmed' AND json_extract(q.details, '$.state') = 'open'
          AND a.status = 'confirmed'
        ORDER BY l.seq`,
    )
    .all() as { question: string; qv: number; answer: string; av: number; quote: string; source_id: string }[];
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    if (seen.has(row.question)) return [];
    seen.add(row.question);
    return [{ scope, question: `rule/${row.question}@${String(row.qv)}`, answeredBy: `rule/${row.answer}@${String(row.av)}`, quote: row.quote, sourceRef: `source/${row.source_id}` }];
  });
}

/** Closes each answered question on the decision path, with the answer's own quote as the proven cause. */
export async function applyAnswers(db: Db, scope: string, state: EntryStatePort): Promise<StateResult[]> {
  const results: StateResult[] = [];
  for (const a of answeredQuestions(db, scope)) {
    results.push(await state.answerQuestion(scope, a.question, a.answeredBy, { by: "source", ref: a.sourceRef, quote: a.quote }));
  }
  return results;
}
