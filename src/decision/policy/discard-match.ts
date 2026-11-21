import { createHash } from "node:crypto";
import { MAX_ENTRIES_PER_SOURCE } from "../../contracts/extraction.js";
import type { Db } from "../../db/connection.js";
import type { StoredRow } from "../../domain/kinds/stored-request.js";
import { dayBoundsInZone } from "../../domain/time.js";
import type { Logger } from "../../log.js";
import type { DiscardFilter } from "../../trust/discard-schemas.js";
import { classifyRow, FOLLOWED, type PairReading } from "./trust-refresh.js";

/*
 * Which open proposals a discard policy matches (docs/approval-modes.md §17, D465): read only, shared by the preview and
 * the attestation (`src/decision/discard-attest.ts`) and the apply (`src/decision/discard-apply.ts`). The filter is
 * declarative and never reads content: the first exception of the classification computed now under the current ruleset
 * (way B of #404, D464: never the stored one), and the source, kind and time of the proposal.
 */

/** Proposals one apply page reads per policy at most. */
export const DISCARD_PAGE = 200;

/** Candidates a count reads at most: a broader policy is refused, so a person never attests a count nobody computed. */
export const DISCARD_COUNT_MAX = 5000;

/** Why a candidate is left alone (§17): it is neither rejected nor counted. */
export type DiscardSkip = "exception-changed" | "person-ask" | "commitment-due" | "changed-since-attestation";

/** What reading a policy needs: the settings the classification runs with, the zone from `search`. */
export type DiscardReading = PairReading;

export type DiscardCandidate = StoredRow & { seq: number };

export const SILENT: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** The hash a person attests: the scope and the filter in one canonical form, source ids sorted. */
export function policyHash(scope: string, filter: DiscardFilter): string {
  const canonical = {
    scope,
    exception: filter.exception,
    source_ids: filter.source_ids === null ? null : [...filter.source_ids].sort(),
    source_kind: filter.source_kind,
    proposal_kind: filter.proposal_kind,
    extracted_before: filter.extracted_before,
    action: filter.action,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * The followable proposals (the selection of the trust follow-up and the approval rerun: open, never decided, not
 * waiting, not erased) after `after` in `rule.seq` and at most `cutoff` where given, that the stored fields of the filter
 * admit and whose source holds more than `MAX_ENTRIES_PER_SOURCE` entries (the condition of `volume`, read cheaply first).
 */
export function discardCandidates(db: Db, filter: DiscardFilter, bounds: { after: number; cutoff: number | null; zone: string; limit: number }): DiscardCandidate[] {
  const sources = filter.source_ids === null ? null : JSON.stringify(filter.source_ids);
  const before = filter.extracted_before === null ? null : dayBoundsInZone(filter.extracted_before, bounds.zone).start.toISOString();
  return db
    .prepare(
      `SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id
        WHERE r.seq > ? AND (? IS NULL OR r.seq <= ?) AND ${FOLLOWED}
          AND (? IS NULL OR c.source_id IN (SELECT value FROM json_each(?)))
          AND (? IS NULL OR substr(c.source_id, 1, length(?) + 1) = ? || ':')
          AND (? IS NULL OR c.kind = ?)
          AND (? IS NULL OR (SELECT f.changed_at FROM rule_version f WHERE f.rule_id = r.id AND f.version = 1) < ?)
          AND (SELECT count(*) FROM rule_version v WHERE v.version = 1 AND v.source_id = c.source_id) > ?
        ORDER BY r.seq
        LIMIT ?`,
    )
    .all(
      bounds.after,
      bounds.cutoff,
      bounds.cutoff,
      sources,
      sources,
      filter.source_kind,
      filter.source_kind,
      filter.source_kind,
      filter.proposal_kind,
      filter.proposal_kind,
      before,
      before,
      MAX_ENTRIES_PER_SOURCE,
      bounds.limit,
    ) as DiscardCandidate[];
}

/** A version written after the attestation by anything but the policy's content-identical copies (scope 0062, 0066). */
function changedSince(db: Db, ruleId: string, attestedAt: string): boolean {
  return db.prepare("SELECT 1 FROM rule_version WHERE rule_id = ? AND changed_at > ? AND changed_by NOT GLOB 'policy@*'").get(ruleId, attestedAt) !== undefined;
}

/** A commitment with a due date is never rejected as a group (P3, `bulk.ts`): it would drop a debt someone owes. */
function dueCommitment(row: StoredRow): boolean {
  if (row.kind !== "commitment" || row.details === null) return false;
  const due = (JSON.parse(row.details) as { due?: unknown }).due;
  return typeof due === "string" && due !== "none";
}

/**
 * Why the policy leaves `row` alone now, or null where it matches: a person asked about it (any ask of a person, open or
 * closed), a commitment with a due date, a version written after the attestation (`attestedAt`, null before it), or a
 * first exception other than `volume` under the current ruleset with the kept exceptions (`classifyRow`, D464).
 */
export function discardSkip(db: Db, scope: string, row: DiscardCandidate, context: DiscardReading, attestedAt: string | null): DiscardSkip | null {
  if (attestedAt !== null && changedSince(db, row.rule_id, attestedAt)) return "changed-since-attestation";
  if (db.prepare("SELECT 1 FROM trust_ask WHERE rule_id = ? AND asked_by GLOB 'person:*'").get(row.rule_id) !== undefined) return "person-ask";
  if (dueCommitment(row)) return "commitment-due";
  const [first] = classifyRow(db, scope, row, context, []).exceptions;
  return first === "volume" ? null : "exception-changed";
}

export type DiscardCount = { ok: true; count: number; skipped: Record<string, number> } | { ok: false; code: "too-many-candidates" };

/**
 * The dry run a person sees before attesting (§17): every candidate up to `cutoff` (none: every proposal there is now)
 * read with the same skips as the apply, the process log silent. Reads at most {@link DISCARD_COUNT_MAX} candidates.
 */
export function countDiscard(db: Db, scope: string, filter: DiscardFilter, context: DiscardReading, cutoff: { seq: number; attestedAt: string } | null): DiscardCount {
  const silent = { ...context, log: SILENT };
  const rows = discardCandidates(db, filter, { after: 0, cutoff: cutoff?.seq ?? null, zone: context.search.zone, limit: DISCARD_COUNT_MAX + 1 });
  if (rows.length > DISCARD_COUNT_MAX) return { ok: false, code: "too-many-candidates" };
  const skipped: Record<string, number> = {};
  let count = 0;
  for (const row of rows) {
    const skip = discardSkip(db, scope, row, silent, cutoff?.attestedAt ?? null);
    if (skip === null) count += 1;
    else skipped[skip] = (skipped[skip] ?? 0) + 1;
  }
  return { ok: true, count, skipped };
}
