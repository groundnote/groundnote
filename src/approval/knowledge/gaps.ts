import { z } from "zod";
import { Channel, EntryLine, type OpenItems } from "../../contracts/output.js";
import { QUALITY_METRICS, type QualityGatePort } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { Instant } from "../../domain/schemas.js";

/**
 * The gap report (docs/memory/view.md): where knowledge is missing, named instead of filled. Local to
 * this package: one page reads it, no agent does, so it is neither contract nor port.
 */

export const GAP_DAYS_DEFAULT = 30;
export const GAP_DAYS_MAX = 90;
/** Groups of terms shown; the page says how many there are in all. */
export const GAP_TERMS_MAX = 50;

const AskedGroup = z.object({ terms: z.array(z.string().min(1)).min(1), count: z.number().int().min(1), last_at: Instant }).strict();
export type AskedGroup = z.infer<typeof AskedGroup>;

export const GapReport = z
  .object({
    scope: z.string().min(1),
    days: z.number().int().min(1).max(GAP_DAYS_MAX),
    /** Searches that found nothing here. `coverage` is not logged; no ref at all stands in for `none`. */
    asked: z.object({ items: z.array(AskedGroup).max(GAP_TERMS_MAX), total: z.number().int().min(0) }).strict(),
    not_connected: z.array(Channel),
    red: z.array(z.enum(QUALITY_METRICS)),
    adoption_paused: z.boolean(),
    proactive_paused: z.boolean(),
    /** Open commitments without a due date among those the open items returned. */
    undated: z.object({ items: z.array(EntryLine), truncated: z.boolean() }).strict(),
  })
  .strict();
export type GapReport = z.infer<typeof GapReport>;

interface AskedRow {
  terms: string;
  count: number;
  last_at: string;
  groups: number;
}

/**
 * Only a question someone put here: a proactive search asks nothing, and a search across scopes that
 * found nothing in this one says nothing about it. Only a lookup counts (`stages.purpose`, written by
 * package `output`): the terms of a search for an incoming message come from that message, and a row
 * without a purpose cannot tell which it was. Terms in any order count as one question. A
 * redaction empties the terms of a row (docs/redaction.md), which takes the row out of this report.
 */
const ASKED_NOTHING_FOUND = `
  WITH asked AS (
    SELECT at,
      (SELECT json_group_array(value ORDER BY value)
         FROM (SELECT DISTINCT value FROM json_each(search_log.terms) WHERE typeof(value) = 'text' AND value <> '')) AS asked_terms
    FROM search_log
    WHERE operation = 'search' AND outcome = 200 AND refs = '[]' AND cross_scope = 0
      AND channel IN ('mcp', 'api') AND json_extract(stages, '$.purpose') = 'lookup' AND at >= ?
  )
  SELECT asked_terms AS terms, count(*) AS count, max(at) AS last_at, count(*) OVER () AS groups
  FROM asked WHERE json_array_length(asked_terms) > 0
  GROUP BY asked_terms ORDER BY count DESC, last_at DESC, asked_terms LIMIT ?`;

const TermList = z.array(z.string().min(1)).min(1);

export function askedNothingFound(db: Db, since: Date): GapReport["asked"] {
  const rows = db.prepare(ASKED_NOTHING_FOUND).all(since.toISOString(), GAP_TERMS_MAX) as AskedRow[];
  return {
    items: rows.map((row) => ({ terms: TermList.parse(JSON.parse(row.terms)), count: row.count, last_at: row.last_at })),
    total: rows[0]?.groups ?? 0,
  };
}

export interface GapInput {
  db: Db;
  scope: string;
  days: number;
  now: Date;
  open: OpenItems;
  quality: QualityGatePort;
}

export function gapReport({ db, scope, days, now, open, quality }: GapInput): GapReport {
  const since = new Date(now.getTime() - days * 86_400_000);
  return GapReport.parse({
    scope,
    days,
    asked: askedNothingFound(db, since),
    not_connected: open.not_connected,
    red: quality.red(scope),
    adoption_paused: quality.adoptionPaused(scope),
    proactive_paused: quality.proactivePaused(scope),
    undated: {
      items: open.commitments.items.filter((item) => item.due === "none").map((item) => item.line),
      truncated: open.commitments.truncated,
    },
  });
}
