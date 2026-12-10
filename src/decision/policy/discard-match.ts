import { createHash } from "node:crypto";
import { MAX_ENTRIES_PER_SOURCE } from "../../contracts/extraction.js";
import type { Db } from "../../db/connection.js";
import type { StoredRow } from "../../domain/kinds/stored-request.js";
import { dayBoundsInZone } from "../../domain/time.js";
import type { Logger } from "../../log.js";
import type { DiscardFilter } from "../../trust/discard-schemas.js";
import { isDiscardOriginal } from "../../trust/standing-discard.js";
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
export type DiscardSkip = "exception-changed" | "person-ask" | "commitment-due" | "changed-since-attestation" | "discard-original";

/** What reading a policy needs: the settings the classification runs with, the zone from `search`. */
export type DiscardReading = PairReading & {
  /** {@link DISCARD_COUNT_MAX} unless a test sets it. */
  countMax?: number;
};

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
 * waiting, not erased) after `after` in `rule.seq`, that the stored fields of the filter
 * admit and whose source holds more than `MAX_ENTRIES_PER_SOURCE` entries (the condition of `volume`, read cheaply first).
 */
export function discardCandidates(db: Db, filter: DiscardFilter, bounds: { after: number; zone: string; limit: number }): DiscardCandidate[] {
  const sources = filter.source_ids === null ? null : JSON.stringify(filter.source_ids);
  const before = filter.extracted_before === null ? null : dayBoundsInZone(filter.extracted_before, bounds.zone).start.toISOString();
  return db
    .prepare(
      `SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id
        WHERE r.seq > ? AND ${FOLLOWED}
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
export function dueCommitment(row: StoredRow): boolean {
  if (row.kind !== "commitment" || row.details === null) return false;
  const due = (JSON.parse(row.details) as { due?: unknown }).due;
  return typeof due === "string" && due !== "none";
}

/** A person asked about the proposal, open or closed: a discard policy leaves it to them (§17). */
export function personAsked(db: Db, ruleId: string): boolean {
  return db.prepare("SELECT 1 FROM trust_ask WHERE rule_id = ? AND asked_by GLOB 'person:*'").get(ruleId) !== undefined;
}

/**
 * Why the policy leaves `row` alone now, or null where it matches: a person asked about it (any ask of a person, open or
 * closed), a commitment with a due date, an original the standing policy rejected others behind (D480), a version
 * written after the attestation (`attestedAt`, null before it), or a first exception other than `volume` under the
 * current ruleset with the kept exceptions (`classifyRow`, D464).
 */
export function discardSkip(db: Db, scope: string, row: DiscardCandidate, context: DiscardReading, attestedAt: string | null): DiscardSkip | null {
  if (attestedAt !== null && changedSince(db, row.rule_id, attestedAt)) return "changed-since-attestation";
  if (personAsked(db, row.rule_id)) return "person-ask";
  if (dueCommitment(row)) return "commitment-due";
  if (isDiscardOriginal(db, row.rule_id)) return "discard-original";
  const [first] = classifyRow(db, scope, row, context, []).exceptions;
  return first === "volume" ? null : "exception-changed";
}

/** One proposal of a matched set: the version the dry run read. */
export interface DiscardMember {
  rule_id: string;
  version: number;
}

export type DiscardMatch = { ok: true; members: DiscardMember[]; skipped: Record<string, number>; matchSha256: string } | { ok: false; code: "too-many-candidates" };

/** The hash of a matched set a person attests beside its count (#432 S1): the scope and every `<rule>@<version>`, sorted. */
export function matchHash(scope: string, members: readonly DiscardMember[]): string {
  const lines = members.map((m) => `${m.rule_id}@${String(m.version)}`).sort();
  return createHash("sha256").update(JSON.stringify({ scope, members: lines })).digest("hex");
}

/**
 * The dry run of a draft (§17): every candidate there is now, read with the same skips as the apply, the process log
 * silent; the members are the set an attestation binds the policy to. Reads at most {@link DISCARD_COUNT_MAX} candidates.
 */
export function matchDiscard(db: Db, scope: string, filter: DiscardFilter, context: DiscardReading): DiscardMatch {
  const silent = { ...context, log: SILENT };
  const max = context.countMax ?? DISCARD_COUNT_MAX;
  const rows = discardCandidates(db, filter, { after: 0, zone: context.search.zone, limit: max + 1 });
  if (rows.length > max) return { ok: false, code: "too-many-candidates" };
  const skipped: Record<string, number> = {};
  const members: DiscardMember[] = [];
  for (const row of rows) {
    const skip = discardSkip(db, scope, row, silent, null);
    if (skip === null) members.push({ rule_id: row.rule_id, version: row.version });
    else skipped[skip] = (skipped[skip] ?? 0) + 1;
  }
  return { ok: true, members, skipped, matchSha256: matchHash(scope, members) };
}

/**
 * The members of an attested policy that are still open and followable, after `after` in `rule.seq` (#432 S1): the apply
 * reads only these, whatever the filter would match now; the fresh classification and the skips narrow them further.
 */
export function memberCandidates(db: Db, policyId: number, after: number, limit: number): DiscardCandidate[] {
  return db
    .prepare(
      `SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id
         JOIN discard_policy_member m ON m.rule_id = r.id AND m.policy_id = ?
        WHERE r.seq > ? AND ${FOLLOWED}
        ORDER BY r.seq
        LIMIT ?`,
    )
    .all(policyId, after, limit) as DiscardCandidate[];
}

/** What an attested policy would still reject now: its open members with the skips of the apply, the log silent. */
export function remainingDiscard(db: Db, scope: string, policyId: number, attestedAt: string, context: DiscardReading): { count: number; skipped: Record<string, number> } {
  const silent = { ...context, log: SILENT };
  const skipped: Record<string, number> = {};
  let count = 0;
  for (const row of memberCandidates(db, policyId, 0, DISCARD_COUNT_MAX)) {
    const skip = discardSkip(db, scope, row, silent, attestedAt);
    if (skip === null) count += 1;
    else skipped[skip] = (skipped[skip] ?? 0) + 1;
  }
  return { count, skipped };
}
