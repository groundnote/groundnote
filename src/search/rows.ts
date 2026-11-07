import type { EntryKind } from "../contracts/kinds.js";
import type { Db } from "../db/connection.js";
import { RULE_NOT_REDACTED } from "../domain/redacted.js";

export type VersionStatus = "proposed" | "confirmed" | "superseded" | "rejected";

/** The current version of a rule joined with its `rule` row. */
export interface VersionRow {
  seq: number;
  rule_id: string;
  created_at: string;
  version: number;
  /** Every kind of docs/memory.md §3 (D295). */
  kind: EntryKind;
  statement: string;
  source_id: string;
  quote: string;
  timestamp_s: number | null;
  source_link: string | null;
  said_at: string;
  speaker: string | null;
  relations: string;
  keywords: string;
  valid_from: string;
  valid_until: string | null;
  expires_on: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  status: VersionStatus;
  /** JSON of the kind's stored shape and of `StoredReading` (docs/memory.md §3); NULL for rule and note. */
  details: string | null;
  reading: string | null;
}

export const VERSION_COLUMNS = `r.seq, r.created_at, c.rule_id, c.version, c.kind, c.statement,
  c.source_id, c.quote, c.timestamp_s, c.source_link, c.said_at, c.speaker, c.relations, c.keywords,
  c.valid_from, c.valid_until, c.expires_on, c.supersedes, c.superseded_by, c.status, c.details, c.reading`;

export function currentVersion(db: Db, ruleId: string): VersionRow | undefined {
  return db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?`,
    )
    .get(ruleId) as VersionRow | undefined;
}

/** Current versions of every rule in the scope that is neither rejected nor redacted, by `seq`. */
export function currentVersionsNotRejected(db: Db): VersionRow[] {
  return db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id
       WHERE c.status <> 'rejected' AND ${RULE_NOT_REDACTED} ORDER BY r.seq`,
    )
    .all() as VersionRow[];
}
