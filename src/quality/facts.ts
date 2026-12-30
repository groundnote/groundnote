import type { Db } from "../db/connection.js";
import type { EntryKind } from "../contracts/kinds.js";
import { EntryKind as EntryKindSchema } from "../contracts/kinds.js";
import { NO_RELATION_DROPPED } from "../domain/kinds/dropped-relations.js";
import { statementKey } from "../domain/kinds/same-statement.js";

/** What the nightly run reads from the copy of a scope file itself; counts and refs, no text. */
export interface AdoptionRow {
  kind: EntryKind;
  adopted: number;
  retracted: number;
}

export interface ScopeFacts {
  /** Refs of entries whose latest version is `superseded`. */
  superseded(): ReadonlySet<string>;
  /**
   * Entries per kind (of their first version) that the policy adopted, among those `proposals` counts,
   * and how many of them were retracted since; so `adopted` never exceeds `proposals`.
   */
  adoption(): readonly AdoptionRow[];
  /** Entries that started as a proposal: the base of `autonomy_rate`. */
  proposals(): number;
  /**
   * `duplicates_against_store` (D437): of the extraction's proposals that replace nothing, those whose `statementKey`
   * equals one filed before them, from the same source and speaker or only from another source. A successor of an expired
   * or outdated proposal (D393, D410) and an agent's proposal (D351) are wanted, so neither counts. Reported only, no target.
   */
  repeats(): { same_source: Count; other_source: Count };
}

interface Count {
  numerator: number;
  denominator: number;
}

interface FiledRow {
  rule_id: string;
  kind: string;
  statement: string;
  source_id: string;
  speaker: string | null;
  relations: string;
  details: string | null;
  expires_on: string | null;
  /** It lost a relation, so it repeats nothing (D502). */
  cut: 0 | 1;
}

function repeatsOf(rows: readonly FiledRow[]): { same_source: Count; other_source: Count } {
  const seen = new Map<string, { sources: Set<string>; said: Set<string> }>();
  let same = 0;
  let other = 0;
  for (const row of rows) {
    const kind = EntryKindSchema.parse(row.kind);
    const key = statementKey(kind, { statement: row.statement, relations: JSON.parse(row.relations), details: row.details === null ? null : JSON.parse(row.details), expires_on: row.expires_on });
    if (key === null || row.cut === 1) continue;
    const before = seen.get(key) ?? { sources: new Set<string>(), said: new Set<string>() };
    // The same claim of another speaker of the source is a statement of its own, as in the proposal port (D437).
    const said = JSON.stringify([row.source_id, row.speaker]);
    if (before.said.has(said)) same += 1;
    else if ([...before.sources].some((source) => source !== row.source_id)) other += 1;
    before.sources.add(row.source_id);
    before.said.add(said);
    seen.set(key, before);
  }
  return { same_source: { numerator: same, denominator: rows.length }, other_source: { numerator: other, denominator: rows.length } };
}

interface Row {
  kind: string;
  adopted: number;
  retracted: number;
}

/** `extractionGrant`: the grant `rule_version.changed_by` names for a proposal of the extraction (D437). */
export function scopeFacts(db: Db, extractionGrant: string): ScopeFacts {
  return {
    superseded() {
      const rows = db
        .prepare<[], { rule_id: string }>(
          `SELECT v.rule_id FROM rule_version v
           WHERE v.status = 'superseded'
             AND v.version = (SELECT max(version) FROM rule_version WHERE rule_id = v.rule_id)`,
        )
        .all();
      return new Set(rows.map((row) => `rule/${row.rule_id}`));
    },
    adoption() {
      const rows = db
        .prepare<[], Row>(
          `SELECT p.kind AS kind, count(DISTINCT d.rule_id) AS adopted,
                  count(DISTINCT CASE WHEN EXISTS (
                    SELECT 1 FROM decision r WHERE r.rule_id = d.rule_id AND r.kind = 'retract' AND r.id > d.id
                  ) THEN d.rule_id END) AS retracted
           FROM decision d JOIN rule_version p ON p.rule_id = d.rule_id AND p.version = 1 AND p.status = 'proposed'
           WHERE d.origin = 'auto' AND d.kind = 'confirm'
           GROUP BY p.kind ORDER BY p.kind`,
        )
        .all();
      return rows.map((row) => ({ kind: EntryKindSchema.parse(row.kind), adopted: row.adopted, retracted: row.retracted }));
    },
    proposals() {
      return db.prepare<[], { n: number }>("SELECT count(*) AS n FROM rule_version WHERE version = 1 AND status = 'proposed'").get()?.n ?? 0;
    },
    repeats() {
      const rows = db
        .prepare<[string], FiledRow>(
          `SELECT v.rule_id, v.kind, v.statement, v.source_id, v.speaker, v.relations, v.details, v.expires_on, NOT (${NO_RELATION_DROPPED}) AS cut
           FROM rule r JOIN rule_version v ON v.rule_id = r.id AND v.version = 1
           WHERE v.status = 'proposed' AND v.changed_by = ?
             AND NOT EXISTS (SELECT 1 FROM proposal_replaced p WHERE p.by_rule_id = r.id) ORDER BY r.seq`,
        )
        .all(extractionGrant);
      return repeatsOf(rows);
    },
  };
}
