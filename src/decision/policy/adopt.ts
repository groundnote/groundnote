import type { Db } from "../../db/connection.js";
import { reindexRule } from "../../db/fts.js";
import { ruleRef } from "../../domain/ids.js";
import type { ReleaseLinks } from "../../domain/release-links.js";
import type { LexicalOptions } from "../../search/lexical/options.js";
import { closeAsks } from "../../trust/asks.js";

export interface Adoptable {
  /** `classification.id` of the `auto` row the decision rests on. */
  id: number;
  ruleset: string;
  /** `manual` only with a trust ground (architecture.md §17.5; trigger `decision_auto_guard`). */
  mode: "autonomous" | "classified" | "manual";
}

export interface AdoptContext {
  now: Date;
  lexical: LexicalOptions;
  /** Named on every call, so no adopting path can leave it out unseen; undefined only where no link can wait. */
  release: ReleaseLinks | undefined;
}

/**
 * §7.2: the next version = the current `proposed` version with status `confirmed`, decision `confirm`
 * of origin `auto` by `policy@<ruleset>` with the mode and the classification of that proposed
 * version. Never changes content and never supersedes (trigger `decision_auto_guard`). Runs inside
 * the transaction of intake or of the source follow-up.
 */
export function adopt(db: Db, ruleId: string, classification: Adoptable, context: AdoptContext): string {
  const by = `policy@${classification.ruleset}`;
  const at = context.now.toISOString();
  const proposed = db.prepare("SELECT version FROM current_version WHERE rule_id = ? AND status = 'proposed'").get(ruleId) as { version: number } | undefined;
  if (proposed === undefined) throw new Error(`rule ${ruleId} has no proposed version to adopt`);
  const next = proposed.version + 1;
  db.prepare(
    `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
       said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
       changed_by, changed_at, details, reading)
     SELECT rule_id, ?, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations,
       keywords, valid_from, NULL, expires_on, supersedes, NULL, 'confirmed', ?, ?, ?, details, reading
     FROM rule_version WHERE rule_id = ? AND version = ?`,
  ).run(next, `auto-adopted by ${by} (${classification.mode})`, by, at, ruleId, proposed.version);
  db.prepare(
    `INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason,
       new_version, mode, classification_id)
     VALUES (?, ?, 'confirm', 'auto', ?, NULL, ?, NULL, ?, ?, ?)`,
  ).run(ruleId, proposed.version, by, at, next, classification.mode, classification.id);
  // An open ask ends with the adoption; the rule now reads as `policy` and may be asked about again (§17.6).
  closeAsks(db, ruleId, { outcome: "adopted", at });
  reindexRule(db, ruleId, context.lexical);
  // As after a person's confirm (decide.ts): an adoption without a person is a confirm too.
  context.release?.(db, ruleRef(ruleId), context.now);
  return ruleRef(ruleId, next);
}
