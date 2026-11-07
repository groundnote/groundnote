import type { Db } from "../db/connection.js";
import type { EntryKind } from "../contracts/kinds.js";
import { EntryKind as EntryKindSchema } from "../contracts/kinds.js";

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
}

interface Row {
  kind: string;
  adopted: number;
  retracted: number;
}

export function scopeFacts(db: Db): ScopeFacts {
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
  };
}
