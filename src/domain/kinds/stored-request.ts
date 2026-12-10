import type { EntryKind } from "../../contracts/kinds.js";
import type { ProposalRequest } from "../proposal-schemas.js";
import { proposedOf } from "./details.js";
import { readStoredReading } from "./reading.js";
import type { ReadStatement } from "./same-statement.js";

const SOURCE_KINDS = ["jamie", "mail", "chat", "notion", "manual"] as const;
type SourceKind = (typeof SOURCE_KINDS)[number];

export function sourceKindOf(id: string): SourceKind | null {
  const prefix = id.slice(0, id.indexOf(":"));
  return (SOURCE_KINDS as readonly string[]).includes(prefix) ? (prefix as SourceKind) : null;
}

/** The columns of `rule_version` a stored proposal is read back from. */
export interface StoredRow {
  rule_id: string;
  version: number;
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
  expires_on: string | null;
  supersedes: string | null;
  status: string;
  details: string | null;
  reading: string | null;
}

/**
 * The stored proposal as a request again: for a classification after the judge answered, and for the look-alike check of
 * the default view (§17.2), which reads the same texts the classification scans (`proposalTexts`).
 */
export function requestOf(scope: string, row: StoredRow): ProposalRequest {
  const kind = sourceKindOf(row.source_id) ?? "manual";
  const stored = readStoredReading(row.reading);
  const reading =
    stored?.context === null || stored?.context === undefined || stored.questions === null
      ? null
      : { context: stored.context.value, questions: stored.questions.value, applies_when: stored.applies_when?.value ?? null };
  const head = {
    scope,
    kind: row.kind,
    statement: row.statement,
    said_at: row.said_at,
    speaker: row.speaker,
    relations: JSON.parse(row.relations) as ProposalRequest["relations"],
    keywords: JSON.parse(row.keywords) as string[],
    valid_from: row.valid_from,
    expires_on: row.expires_on,
    supersedes: row.supersedes,
    details: proposedOf(row.kind, row.details === null ? null : JSON.parse(row.details)),
    reading,
  };
  const source =
    kind === "manual"
      ? { kind, quote: row.quote, link: row.source_link }
      : kind === "jamie"
        ? { kind, id: row.source_id, quote: row.quote, timestamp_s: row.timestamp_s ?? 0, link: row.source_link }
        : { kind, id: row.source_id, quote: row.quote, link: row.source_link };
  return { ...head, source };
}

/** The stored proposal as `sameStatementKey` reads it: `applies_when` also where `requestOf` drops the reading (D481). */
export function storedStatement(scope: string, row: StoredRow): ReadStatement {
  return { ...requestOf(scope, row), applies_when: readStoredReading(row.reading)?.applies_when?.value ?? null };
}
