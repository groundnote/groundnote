import type { EntryKind, StoredReading } from "../contracts/kinds.js";
import { relationsDropped } from "../domain/kinds/dropped-relations.js";
import { readStoredReading } from "../domain/kinds/reading.js";
import { z } from "zod";
import type { Db } from "../db/connection.js";
import { rejectedSimilar } from "../decision/rejected-similar.js";
import { parseRuleRef, ruleRef } from "../domain/ids.js";
import { replacedOf, WINDOW_S, type ReplacedView } from "../domain/provenance.js";
import { chatContext } from "../domain/quote-check.js";
import { RULE_NOT_REDACTED } from "../domain/redacted.js";
import { VALUE_ORDER } from "../domain/value-order.js";
import type { Relation } from "../domain/schemas.js";
import { duplicateHeads } from "../search/duplicates.js";
import { classificationOf, sourceChecksOf, type ClassificationView, type SourceCheckView } from "./policy-queries.js";
import { relationsOf } from "../search/filter.js";
import { currentVersion, VERSION_COLUMNS, type VersionRow } from "../search/rows.js";
import type { SearchSettings } from "../search/search.js";

/*
 * Reads of the approval pages. Unlike `domain/rules.ts` these see rejected rules: the approval
 * channel is the only place where they exist (invariant 8). Nothing here writes.
 */

/** Section 10: up to five previously rejected similar proposals. */
export const REJECTED_SIMILAR_LIMIT = 5;
const DUPLICATES_LIMIT = 3;
/** Excerpts on the page stop here; a mail may be megabytes long. */
export const EXCERPT_LIMIT = 2000;

const Keywords = z.array(z.string());

export interface VersionView {
  id: string;
  version: number;
  kind: EntryKind;
  status: VersionRow["status"];
  statement: string;
  quote: string;
  timestampS: number | null;
  sourceLink: string | null;
  sourceId: string;
  saidAt: string;
  speaker: string | null;
  keywords: string[];
  relations: Relation[];
  validFrom: string;
  validUntil: string | null;
  expiresOn: string | null;
  supersedes: string | null;
  supersededBy: string | null;
  createdAt: string;
  /** The kind's fields as stored; null for rule and note and after a tombstone. */
  details: unknown;
  reading: StoredReading | null;
}

export interface HistoryVersion {
  version: number;
  status: VersionRow["status"];
  statement: string;
  reason: string;
  changedAt: string;
}

export interface DecisionView {
  kind: "confirm" | "reject" | "revoke" | "review" | "retract";
  version: number;
  /** A person grant's e-mail; `null` for the policy and for a service retract. */
  identity: string | null;
  /** The grant id, or `policy@<ruleset>` for an adoption. */
  decidedBy: string;
  origin: "grant" | "auto";
  /** The approval mode of an adoption, `manual` when a trust ground adopted it (architecture.md §17.5); `null` for a decision of a grant. */
  mode: "autonomous" | "classified" | "manual" | null;
  decidedAt: string;
  reason: string | null;
  /** The discard policy that wrote this rejection under its attestation (D465), from its journal row; null for every other. */
  discardPolicy: number | null;
}

export interface SourceView {
  kind: "jamie" | "mail" | "chat" | "notion" | "manual";
  title: string | null;
  sender: string | null;
  occurredAt: string | null;
  link: string | null;
  /** Mail: the text as received; jamie: the window around the quote; chat: the quoted span with its context; manual: none. */
  excerpt: { startS: number | null; speaker: string | null; text: string }[];
  /** The excerpt was cut at `EXCERPT_LIMIT` characters. */
  truncated: boolean;
}

export interface RejectedView {
  id: string;
  statement: string;
  quote: string;
  reason: string;
  identity: string | null;
  decidedAt: string | null;
}

export interface RulePage {
  scope: string;
  current: VersionView;
  source: SourceView;
  supersedes: VersionView | null;
  duplicates: VersionView[];
  /**
   * D437: quotes of the same source the extraction found again for this statement; kept as evidence, not as a proposal.
   * A successor of a replaced head (D393, D410) counts the predecessor's quotes too, of older versions as well.
   */
  furtherEvidence: number;
  /** D502: relations the extraction left out of the statement for their kind; only their number is kept. */
  relationsDropped: number;
  rejectedSimilar: RejectedView[];
  versions: HistoryVersion[];
  /** docs/feeders.md §16.2: the `rule_source_check` history, oldest first. */
  sourceChecks: SourceCheckView[];
  decisions: DecisionView[];
  /** The first other open proposal of the scope in the order by value (D395), for "Next open proposal". */
  nextProposal: string | null;
  /** Who filed version 1: the reason written then (`proposed via <channel>`) and the grant id. */
  proposedBy: { reason: string; grant: string };
  /** docs/approval-modes.md §10: every column of its classification; `null` before migration 0004. */
  classification: ClassificationView | null;
  /** When the current version expired untouched (D393), `null` while it is open or decided. */
  expiredAt: string | null;
  /** Why and by what this proposal was replaced (D393, D410), `null` while nothing replaced it. */
  replaced: ReplacedView | null;
}

function view(row: VersionRow): VersionView {
  return {
    id: row.rule_id,
    version: row.version,
    kind: row.kind,
    status: row.status,
    statement: row.statement,
    quote: row.quote,
    timestampS: row.timestamp_s,
    sourceLink: row.source_link,
    sourceId: row.source_id,
    saidAt: row.said_at,
    speaker: row.speaker,
    keywords: Keywords.parse(JSON.parse(row.keywords)),
    relations: relationsOf(row),
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    expiresOn: row.expires_on,
    supersedes: row.supersedes,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    details: row.details === null ? null : JSON.parse(row.details),
    reading: readStoredReading(row.reading),
  };
}

interface SourceRow {
  kind: SourceView["kind"];
  title: string | null;
  sender: string | null;
  occurred_at: string | null;
  link: string | null;
  excerpt: string | null;
}

interface ShownSegment {
  n: number;
  start_s: number;
  speaker: string | null;
  text: string;
}

function shownSegments(db: Db, kind: SourceView["kind"], row: VersionRow): ShownSegment[] {
  if (kind === "chat" || kind === "notion") {
    const all = db.prepare("SELECT n, start_s, speaker, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(row.source_id) as ShownSegment[];
    return chatContext(all, row.quote);
  }
  if (kind !== "jamie" || row.timestamp_s === null) return [];
  return db
    .prepare(
      `SELECT n, start_s, speaker, text FROM current_source_segment
       WHERE source_id = ? AND start_s BETWEEN ? AND ? ORDER BY n`,
    )
    .all(row.source_id, row.timestamp_s - WINDOW_S, row.timestamp_s + WINDOW_S) as ShownSegment[];
}

function sourceOf(db: Db, row: VersionRow): SourceView {
  const source = db
    .prepare("SELECT kind, title, sender, occurred_at, link, substr(excerpt, 1, ?) AS excerpt FROM current_source WHERE id = ?")
    .get(EXCERPT_LIMIT + 1, row.source_id) as SourceRow | undefined;
  if (source === undefined) throw new Error(`source of ${row.rule_id} is missing`);
  const base = { kind: source.kind, title: source.title, sender: source.sender, occurredAt: source.occurred_at, link: source.link };
  if (source.kind === "mail") {
    const text = source.excerpt ?? "";
    return { ...base, excerpt: [{ startS: null, speaker: null, text: text.slice(0, EXCERPT_LIMIT) }], truncated: text.length > EXCERPT_LIMIT };
  }
  const segments = shownSegments(db, source.kind, row);
  const excerpt: SourceView["excerpt"] = [];
  let left = EXCERPT_LIMIT;
  for (const segment of segments) {
    if (left <= 0) break;
    excerpt.push({ startS: segment.start_s, speaker: segment.speaker, text: segment.text.slice(0, left) });
    left -= segment.text.length;
  }
  return { ...base, excerpt, truncated: left < 0 || excerpt.length < segments.length };
}

/** Stage a over the scope with the statement and keywords, proposals included, the rule itself excluded. */
function duplicatesOf(db: Db, row: VersionView, settings: SearchSettings, now: Date): VersionView[] {
  // The rule a proposal replaces is shown in its own block, not again as a duplicate.
  const exclude = row.supersedes === null ? [row.id] : [row.id, row.supersedes];
  return duplicateHeads(db, row, exclude, settings, now, DUPLICATES_LIMIT).map(view);
}

interface RejectDecisionRow {
  decided_by_identity: string;
  decided_at: string;
}

function rejectDecision(db: Db, id: string): RejectDecisionRow | undefined {
  return db
    .prepare(
      `SELECT decided_by_identity, decided_at FROM decision WHERE rule_id = ? AND kind = 'reject'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(id) as RejectDecisionRow | undefined;
}

function firstVersion(db: Db, id: string): { reason: string; grant: string } {
  const row = db.prepare("SELECT reason, changed_by FROM rule_version WHERE rule_id = ? AND version = 1").get(id) as
    | { reason: string; changed_by: string }
    | undefined;
  if (row === undefined) throw new Error(`rule ${id} has no version 1`);
  return { reason: row.reason, grant: row.changed_by };
}

function nextProposal(db: Db, id: string): string | null {
  const next = db
    .prepare(
      `SELECT r.id FROM rule r JOIN open_proposal c ON c.rule_id = r.id
       WHERE r.id <> ? AND ${RULE_NOT_REDACTED} ORDER BY ${VALUE_ORDER} LIMIT 1`,
    )
    .get(id) as { id: string } | undefined;
  return next?.id ?? null;
}

/**
 * The newest decision on `id` if it confirmed or rejected the rule, for the notice after "Confirm, next" and
 * "Reject, next" (D394); `null` for an unknown, redacted or undecided rule, so the notice rests on stored state.
 */
export function decidedKind(db: Db, id: string): "confirm" | "reject" | null {
  const row = db
    .prepare(
      `SELECT d.kind FROM decision d JOIN rule r ON r.id = d.rule_id
       WHERE d.rule_id = ? AND ${RULE_NOT_REDACTED} ORDER BY d.id DESC LIMIT 1`,
    )
    .get(id) as { kind: string } | undefined;
  return row?.kind === "confirm" || row?.kind === "reject" ? row.kind : null;
}

/** Everything `GET /approval/rules/:id` shows; `undefined` for an unknown rule. */
export function rulePage(db: Db, scope: string, id: string, settings: SearchSettings, now: Date): RulePage | undefined {
  const row = currentVersion(db, id);
  if (row === undefined) return undefined;
  const current = view(row);
  const predecessor = row.supersedes === null ? undefined : currentVersion(db, row.supersedes);
  const similar = rejectedSimilar(db, { id, statement: row.statement, keywords: current.keywords }, settings, REJECTED_SIMILAR_LIMIT);
  const versions = db
    .prepare("SELECT version, status, statement, reason, changed_at FROM rule_version WHERE rule_id = ? ORDER BY version")
    .all(id) as { version: number; status: VersionRow["status"]; statement: string; reason: string; changed_at: string }[];
  const decisions = db
    .prepare(
      `SELECT kind, version, decided_by, decided_by_identity, origin, mode, decided_at, reason, (SELECT r.policy_id FROM discard_policy_rejection j JOIN discard_policy_run r ON r.id = j.run_id WHERE j.decision_id = decision.id) AS discard_policy FROM decision WHERE rule_id = ? ORDER BY id`,
    )
    .all(id) as {
    kind: DecisionView["kind"];
    version: number;
    decided_by: string;
    decided_by_identity: string | null;
    origin: DecisionView["origin"];
    mode: DecisionView["mode"];
    decided_at: string;
    reason: string | null;
    discard_policy: number | null;
  }[];
  return {
    scope,
    current,
    source: sourceOf(db, row),
    supersedes: predecessor === undefined ? null : view(predecessor),
    duplicates: row.status === "proposed" ? duplicatesOf(db, current, settings, now) : [],
    // The first key is the quote the entry was filed with; every further one is evidence of D437. Only hashes are kept.
    furtherEvidence: Math.max(0, (db.prepare("SELECT count(*) FROM proposal_key WHERE rule_id = ?").pluck().get(id) as number) - 1),
    relationsDropped: relationsDropped(db, id),
    rejectedSimilar: similar.map((hit) => {
      const parsed = parseRuleRef(hit.ref);
      if (parsed === null) throw new Error(`rejected-similar returned an invalid ref: ${hit.ref}`);
      const ruleIdOfHit = parsed.id;
      const decided = rejectDecision(db, ruleIdOfHit);
      const quoted = currentVersion(db, ruleIdOfHit);
      return {
        id: ruleIdOfHit,
        statement: hit.statement,
        quote: quoted?.quote ?? "",
        reason: hit.reason,
        identity: decided?.decided_by_identity ?? null,
        decidedAt: decided?.decided_at ?? null,
      };
    }),
    nextProposal: nextProposal(db, id),
    expiredAt: (db.prepare("SELECT expired_at FROM expired_proposal WHERE rule_id = ? AND version = ?").pluck().get(id, row.version) as string | undefined) ?? null,
    replaced: replacedOf(db, id),
    proposedBy: firstVersion(db, id),
    versions: versions.map((v) => ({ version: v.version, status: v.status, statement: v.statement, reason: v.reason, changedAt: v.changed_at })),
    sourceChecks: sourceChecksOf(db, id),
    decisions: decisions.map((d) => ({
      kind: d.kind,
      version: d.version,
      identity: d.decided_by_identity,
      decidedBy: d.decided_by,
      origin: d.origin,
      mode: d.mode,
      decidedAt: d.decided_at,
      reason: d.reason,
      discardPolicy: d.discard_policy,
    })),
    classification: classificationOf(db, id),
  };
}

export interface OpenProposal {
  id: string;
  kind: EntryKind;
  statement: string;
  saidAt: string;
  speaker: string | null;
  sourceKind: string;
  supersedes: string | null;
  createdAt: string;
  /** A proposal's current version is version 1: its reason and grant say who filed it. */
  proposedBy: { reason: string; grant: string };
}

/** Open proposals of one scope, in the order by value (D395). */
export function openProposals(db: Db): OpenProposal[] {
  const rows = db
    .prepare(
      `SELECT ${VERSION_COLUMNS}, c.reason, c.changed_by FROM rule r JOIN open_proposal c ON c.rule_id = r.id
       WHERE ${RULE_NOT_REDACTED} ORDER BY ${VALUE_ORDER}`,
    )
    .all() as (VersionRow & { reason: string; changed_by: string })[];
  return rows.map((row) => ({
    id: row.rule_id,
    kind: row.kind,
    statement: row.statement,
    saidAt: row.said_at,
    speaker: row.speaker,
    sourceKind: row.source_id.slice(0, row.source_id.indexOf(":")),
    supersedes: row.supersedes,
    createdAt: row.created_at,
    proposedBy: { reason: row.reason, grant: row.changed_by },
  }));
}

/** Rejected proposals of one scope, newest decision first. */
export function rejectedProposals(db: Db): RejectedView[] {
  const rows = db
    .prepare(
      `SELECT c.rule_id, c.statement, c.quote, c.reason, d.decided_by_identity, d.decided_at
       FROM rule r JOIN current_version c ON c.rule_id = r.id
       LEFT JOIN decision d ON d.rule_id = r.id AND d.kind = 'reject'
       WHERE c.status = 'rejected' AND ${RULE_NOT_REDACTED} ORDER BY d.decided_at DESC, r.seq DESC`,
    )
    .all() as { rule_id: string; statement: string; quote: string; reason: string; decided_by_identity: string | null; decided_at: string | null }[];
  return rows.map((row) => ({
    id: row.rule_id,
    statement: row.statement,
    quote: row.quote,
    reason: row.reason,
    identity: row.decided_by_identity,
    decidedAt: row.decided_at,
  }));
}

/** The refs a page view touched, for its `search_log` row. */
export function pageRefs(page: RulePage): string[] {
  return [ruleRef(page.current.id, page.current.version)];
}
