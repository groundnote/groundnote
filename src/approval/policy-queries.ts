import { z } from "zod";
import type { EntryKind } from "../contracts/kinds.js";
import { ApprovalConfig, effectivePolicy, MANDATORY_EXCEPTIONS, type MandatoryException, type Mode } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import { contradictingRules } from "../decision/policy/classify.js";
import { parseRuleRef } from "../domain/ids.js";
import { RULE_NOT_REDACTED } from "../domain/redacted.js";
import { VALUE_ORDER } from "../domain/value-order.js";
import { dayBoundsInZone, startOfDayInZone, todayIn } from "../domain/time.js";
import { relationsOf } from "../search/filter.js";
import { currentVersion, VERSION_COLUMNS, type VersionRow } from "../search/rows.js";
import type { SearchSettings } from "../search/search.js";
import { entityRef, parseEntityRef } from "../graph/ids.js";
import { adoptedVersions, loadEntity, pathOf, pendingVersions } from "../graph/read.js";
import { openMoveRequests, pendingStructure, type OpenMoveRequest } from "../structure/pending.js";
import { conflictsOf } from "../trust/level.js";

/*
 * Reads of the approval-mode pages (docs/approval-modes.md §10): the exceptions page, the list of
 * auto-adopted rules and the classification of one rule. Ids and stored facts only; nothing here
 * writes, and no text of a secret exists to be read (§5.2).
 */

const DEFAULTS = ApprovalConfig.parse({ mode: "manual" });
const Strings = z.array(z.string());
const Exceptions = z.array(z.enum(MANDATORY_EXCEPTIONS));

/** §10 (1): the order of the groups of mandatory exceptions on the page; a proposal stands in the group of its stored basis (D392). */
export const EXCEPTION_ORDER: readonly MandatoryException[] = [
  "payment",
  "external-sensitive",
  "injection",
  "contradiction",
  "unchecked-quote",
  "uncertain",
  "one-off",
  "access",
  "quote-support",
  "volume",
  "quality-gate",
];

/** `GET /approval/auto` without `since`: this many days before today. */
export const AUTO_DEFAULT_DAYS = 7;

export interface ClassificationView {
  id: number;
  version: number;
  ruleset: string;
  mode: Mode;
  classes: string[];
  exceptions: MandatoryException[];
  patterns: string[];
  detector: string[];
  sender: "internal" | "external" | "none";
  senderBasis: string;
  model: null;
  outcome: "auto" | "review";
  reasons: string[];
  basis: string;
  classifiedAt: string;
}

interface ClassificationRow {
  id: number;
  version: number;
  ruleset: string;
  mode: Mode;
  classes: string;
  exceptions: string;
  patterns: string;
  detector: string;
  sender: ClassificationView["sender"];
  sender_basis: string;
  outcome: ClassificationView["outcome"];
  reasons: string;
  basis: string;
  classified_at: string;
}

const CLASSIFICATION_COLUMNS = `id, version, ruleset, mode, classes, exceptions, patterns, detector, sender, sender_basis,
  outcome, reasons, basis, classified_at`;

function classificationView(row: ClassificationRow): ClassificationView {
  return {
    id: row.id,
    version: row.version,
    ruleset: row.ruleset,
    mode: row.mode,
    classes: Strings.parse(JSON.parse(row.classes)),
    exceptions: Exceptions.parse(JSON.parse(row.exceptions)),
    patterns: Strings.parse(JSON.parse(row.patterns)),
    detector: Strings.parse(JSON.parse(row.detector)),
    sender: row.sender,
    senderBasis: row.sender_basis,
    model: null,
    outcome: row.outcome,
    reasons: Strings.parse(JSON.parse(row.reasons)),
    basis: row.basis,
    classifiedAt: row.classified_at,
  };
}

export type SourceCheckOutcome = "proposed" | "quote-found" | "quote-lost" | "speaker-updated" | "speaker-suspect";

export interface SourceCheckView {
  ruleVersion: number;
  sourceVersion: number;
  outcome: SourceCheckOutcome;
  at: string;
}

/** Which source version each rule version rested on and how it fared, oldest first (docs/feeders.md §16.2). */
export function sourceChecksOf(db: Db, ruleId: string): SourceCheckView[] {
  const rows = db
    .prepare("SELECT rule_version, source_version, outcome, at FROM rule_source_check WHERE rule_id = ? ORDER BY id")
    .all(ruleId) as { rule_version: number; source_version: number; outcome: SourceCheckOutcome; at: string }[];
  return rows.map((r) => ({ ruleVersion: r.rule_version, sourceVersion: r.source_version, outcome: r.outcome, at: r.at }));
}

/** The newest classification of a rule (its proposal version); `null` before migration 0004. */
export function classificationOf(db: Db, ruleId: string): ClassificationView | null {
  const row = db
    .prepare(`SELECT ${CLASSIFICATION_COLUMNS} FROM classification WHERE rule_id = ? ORDER BY version DESC LIMIT 1`)
    .get(ruleId) as ClassificationRow | undefined;
  return row === undefined ? null : classificationView(row);
}

// ---------------------------------------------------------------- exceptions page

export interface RuleBrief {
  id: string;
  statement: string;
  quote: string;
  status: VersionRow["status"];
}

export interface ExceptionProposal {
  id: string;
  version: number;
  kind: EntryKind;
  statement: string;
  quote: string;
  sourceId: string;
  createdAt: string;
  /** `null`: filed before migration 0004 ("unclassified"). */
  classification: ClassificationView | null;
  /** Only for `contradiction`: the rules it meets, read now (the classification stores ids of patterns, not of rules). */
  contradicts: { supersedes: RuleBrief | null; overlap: RuleBrief[]; duplicate: RuleBrief[] } | null;
  /** Only for the hold `open-conflict` (#404, row 2b): the statements that disagree now, read like the hold reads them. */
  opposed: { rules: RuleBrief[]; more: boolean } | null;
  /** A commitment's `details.due` (a Day or `none`); `null` for every other kind. */
  due: string | null;
}

/** §10 (1): the open proposals held by one first mandatory exception, the stored basis `exception:<e>`. */
export interface ExceptionGroup {
  /** `null`: held by a mandatory exception under another basis (`source-refresh:person-required`), decided one by one. */
  exception: MandatoryException | null;
  proposals: ExceptionProposal[];
}

export interface SecretFindingView {
  id: number;
  sourceId: string | null;
  ruleset: string;
  patterns: string[];
  grantId: string;
  channel: "mcp" | "api";
  foundAt: string;
}

export interface LargeMove {
  id: string;
  type: string;
  name: string;
  subtreeSize: number;
  pathBefore: string[] | null;
  pathAfter: string[];
  changedAt: string;
}

export interface DailyLimitState {
  count: number;
  max: number;
  /** When the `max`-th adoption of today happened; `null` when `max` is 0. */
  reachedAt: string | null;
}

/** docs/feeders.md §16.2: what happened to a source outside the scope. */
export type SourceEventView =
  | { kind: "deleted-upstream"; sourceId: string; at: string; rules: number }
  | { kind: "restored-upstream"; sourceId: string; at: string }
  | { kind: "foreign-copy"; sourceId: string; at: string; actor: string }
  | { kind: "link-unresolved"; sourceId: string; at: string; ruleId: string };

export interface ExceptionsData {
  mode: Mode;
  subtreeMaxNodes: number;
  mandatory: ExceptionGroup[];
  secrets: SecretFindingView[];
  moveRequests: OpenMoveRequest[];
  largeMoves: LargeMove[];
  sourceEvents: SourceEventView[];
  others: ExceptionProposal[];
  dailyLimit: DailyLimitState | null;
}

interface OpenRow extends VersionRow {
  c_id: number | null;
}

function brief(row: VersionRow): RuleBrief {
  return { id: row.rule_id, statement: row.statement, quote: row.quote, status: row.status };
}

function briefOf(db: Db, id: string): RuleBrief | null {
  const row = currentVersion(db, id);
  return row === undefined ? null : brief(row);
}

function contradicts(db: Db, row: VersionRow, settings: SearchSettings, now: Date): ExceptionProposal["contradicts"] {
  const keywords = Strings.parse(JSON.parse(row.keywords));
  const matches = contradictingRules(
    db,
    { statement: row.statement, keywords, relations: relationsOf(row) },
    { ruleId: row.rule_id, now, search: settings },
  );
  const briefs = (ids: readonly string[]): RuleBrief[] => ids.flatMap((id) => briefOf(db, id) ?? []);
  return {
    supersedes: row.supersedes === null ? null : briefOf(db, row.supersedes),
    overlap: briefs(matches.overlap),
    duplicate: briefs(matches.duplicate),
  };
}

/** The open conflicts of a proposal held by row 2b, in view `all`: the person deciding may see held proposals too. */
function opposed(db: Db, ruleId: string): NonNullable<ExceptionProposal["opposed"]> {
  const conflicts = conflictsOf(db, ruleId, "all");
  const rules = conflicts.refs.flatMap((ref) => {
    const parsed = parseRuleRef(ref);
    return parsed === null ? [] : (briefOf(db, parsed.id) ?? []);
  });
  return { rules, more: conflicts.more };
}

const DueDetails = z.object({ due: z.string() });

function dueOf(row: VersionRow): string | null {
  if (row.kind !== "commitment" || row.details === null) return null;
  return DueDetails.parse(JSON.parse(row.details)).due;
}

/** The exception of the stored basis `exception:<e>`, so the server can check the group without classifying again. */
function groupOf(p: ExceptionProposal): MandatoryException | null {
  const basis = p.classification?.basis;
  return EXCEPTION_ORDER.find((e) => basis === `exception:${e}`) ?? null;
}

/** Groups in `EXCEPTION_ORDER`, the group without a basis of its own last; inside a group the order by value it was given (D395). */
function groupMandatory(proposals: readonly ExceptionProposal[]): ExceptionGroup[] {
  const groups = new Map<MandatoryException | null, ExceptionProposal[]>();
  for (const p of proposals) {
    const exception = groupOf(p);
    groups.set(exception, [...(groups.get(exception) ?? []), p]);
  }
  return [...EXCEPTION_ORDER, null].flatMap((exception) => {
    const held = groups.get(exception);
    return held === undefined ? [] : [{ exception, proposals: held }];
  });
}

/** Open proposals of the scope with their classification, in the order by value (D395). */
function openClassified(db: Db): { row: VersionRow; classification: ClassificationView | null }[] {
  const rows = db
    .prepare(
      `SELECT ${VERSION_COLUMNS}, k.id AS c_id FROM rule r JOIN open_proposal c ON c.rule_id = r.id
         LEFT JOIN classification k ON k.rule_id = c.rule_id AND k.version = c.version
       WHERE ${RULE_NOT_REDACTED} ORDER BY ${VALUE_ORDER}`,
    )
    .all() as OpenRow[];
  const byId = db.prepare(`SELECT ${CLASSIFICATION_COLUMNS} FROM classification WHERE id = ?`);
  return rows.map((row) => {
    const found = row.c_id === null ? undefined : (byId.get(row.c_id) as ClassificationRow | undefined);
    return { row, classification: found === undefined ? null : classificationView(found) };
  });
}

function secretFindings(db: Db): SecretFindingView[] {
  const rows = db
    .prepare("SELECT id, source_id, ruleset, patterns, grant_id, channel, found_at FROM secret_finding ORDER BY found_at DESC, id DESC")
    .all() as { id: number; source_id: string | null; ruleset: string; patterns: string; grant_id: string; channel: "mcp" | "api"; found_at: string }[];
  return rows.map((row) => ({
    id: row.id,
    sourceId: row.source_id,
    ruleset: row.ruleset,
    patterns: Strings.parse(JSON.parse(row.patterns)),
    grantId: row.grant_id,
    channel: row.channel,
    foundAt: row.found_at,
  }));
}

/** §11: pending agent moves whose subtree (the entity and everything below it) exceeds the limit. */
function largeMoves(db: Db, maxNodes: number): LargeMove[] {
  return pendingStructure(db).flatMap((item) => {
    if (item.kind !== "entity" || item.subtreeSize <= maxNodes) return [];
    const move = item.changes.filter((c) => c.change === "move").at(-1);
    if (move === undefined) return [];
    return [{ id: item.id, type: item.type, name: item.name, subtreeSize: item.subtreeSize, pathBefore: move.pathBefore, pathAfter: move.pathAfter, changedAt: move.changedAt }];
  });
}

function countStructureToday(db: Db, zone: string, now: Date): number {
  const { start, end } = dayBoundsInZone(todayIn(zone, now), zone);
  const row = db
    .prepare("SELECT count(*) AS n FROM structure_adoption WHERE decided_at >= ? AND decided_at < ?")
    .get(start.toISOString(), end.toISOString()) as { n: number };
  return row.n;
}

function countAutoToday(db: Db, zone: string, now: Date): number {
  const { start, end } = dayBoundsInZone(todayIn(zone, now), zone);
  const row = db
    .prepare("SELECT count(*) AS n FROM decision WHERE origin = 'auto' AND decided_at >= ? AND decided_at < ?")
    .get(start.toISOString(), end.toISOString()) as { n: number };
  return row.n;
}

/** §12 as the page sees it: reached when today's adoptions are at the limit in a mode that adopts. */
function dailyLimit(db: Db, mode: Mode, max: number, zone: string, now: Date): DailyLimitState | null {
  if (mode === "manual") return null;
  const count = countAutoToday(db, zone, now);
  if (count < max) return null;
  if (max === 0) return { count, max, reachedAt: null };
  const { start, end } = dayBoundsInZone(todayIn(zone, now), zone);
  const row = db
    .prepare(
      `SELECT decided_at FROM decision WHERE origin = 'auto' AND decided_at >= ? AND decided_at < ?
       ORDER BY decided_at, id LIMIT 1 OFFSET ?`,
    )
    .get(start.toISOString(), end.toISOString(), max - 1) as { decided_at: string } | undefined;
  return { count, max, reachedAt: row?.decided_at ?? null };
}

export interface PolicyConfig {
  approval?: ApprovalConfig | undefined;
}

const SOURCE_EVENTS_SHOWN = 100;
const FINDINGS_COUNTED_MS = 30 * 24 * 60 * 60 * 1000;

function rulesResting(db: Db, sourceId: string): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM rule_version v
       WHERE v.source_id = ? AND v.status IN ('proposed','confirmed')
         AND v.version = (SELECT max(version) FROM rule_version WHERE rule_id = v.rule_id)`,
    )
    .get(sourceId) as { n: number };
  return row.n;
}

function sourceEvents(db: Db): SourceEventView[] {
  const rows = db.prepare("SELECT source_id, kind, actor, ref, at FROM source_event ORDER BY at DESC, id DESC LIMIT ?").all(SOURCE_EVENTS_SHOWN) as {
    source_id: string;
    kind: SourceEventView["kind"];
    actor: string;
    ref: string | null;
    at: string;
  }[];
  return rows.map((row): SourceEventView => {
    const base = { sourceId: row.source_id, at: row.at };
    switch (row.kind) {
      case "deleted-upstream":
        return { kind: row.kind, ...base, rules: rulesResting(db, row.source_id) };
      case "restored-upstream":
        return { kind: row.kind, ...base };
      case "foreign-copy":
        return { kind: row.kind, ...base, actor: row.actor };
      case "link-unresolved":
        return { kind: row.kind, ...base, ruleId: (row.ref ?? "").replace(/^rule\//, "") };
    }
  });
}

/** §16.2: deleted without a later restore, plus foreign copies and unresolved links of the last 30 days. */
function countSourceEvents(db: Db, now: Date): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM source_event e
       WHERE (e.kind = 'deleted-upstream' AND NOT EXISTS (SELECT 1 FROM source_event r WHERE r.source_id = e.source_id AND r.kind = 'restored-upstream' AND r.id > e.id))
          OR (e.kind IN ('foreign-copy','link-unresolved') AND e.at >= ?)`,
    )
    .get(new Date(now.getTime() - FINDINGS_COUNTED_MS).toISOString()) as { n: number };
  return row.n;
}

/** Everything `GET /approval/exceptions` shows for one scope. */
export function exceptionsData(db: Db, scope: string, config: PolicyConfig, settings: SearchSettings, now: Date): ExceptionsData {
  const approval = config.approval ?? DEFAULTS;
  const { mode } = effectivePolicy(config, scope);
  const proposals = openClassified(db).map(({ row, classification }): ExceptionProposal => ({
    id: row.rule_id,
    version: row.version,
    kind: row.kind,
    statement: row.statement,
    quote: row.quote,
    sourceId: row.source_id,
    createdAt: row.created_at,
    classification,
    contradicts: classification?.exceptions.includes("contradiction") === true ? contradicts(db, row, settings, now) : null,
    opposed: classification?.basis === "open-conflict" ? opposed(db, row.rule_id) : null,
    due: dueOf(row),
  }));
  const mandatory = groupMandatory(proposals.filter((p) => (p.classification?.exceptions.length ?? 0) > 0));
  return {
    mode,
    subtreeMaxNodes: approval.subtree_max_nodes,
    mandatory,
    secrets: secretFindings(db),
    largeMoves: largeMoves(db, approval.subtree_max_nodes),
    moveRequests: openMoveRequests(db),
    sourceEvents: sourceEvents(db),
    others: proposals.filter((p) => (p.classification?.exceptions.length ?? 0) === 0),
    dailyLimit: dailyLimit(db, mode, approval.max_auto_per_day, settings.zone, now),
  };
}

export interface ScopeCounts {
  mode: Mode;
  /** Open proposals with a mandatory exception, secret findings, large-subtree moves and source events (docs/feeders.md §16.2). */
  exceptions: number;
  autoToday: number;
  /** Entities and links the policy adopted today. */
  structureToday: number;
}

/** The counts `GET /approval` shows per scope (§10). */
export function scopeCounts(db: Db, scope: string, config: PolicyConfig, zone: string, now: Date): ScopeCounts {
  const approval = config.approval ?? DEFAULTS;
  const withException = openClassified(db).filter((p) => (p.classification?.exceptions.length ?? 0) > 0).length;
  const secrets = (db.prepare("SELECT count(*) AS n FROM secret_finding").get() as { n: number }).n;
  return {
    mode: effectivePolicy(config, scope).mode,
    exceptions: withException + secrets + largeMoves(db, approval.subtree_max_nodes).length + openMoveRequests(db).length + countSourceEvents(db, now),
    autoToday: countAutoToday(db, zone, now),
    structureToday: countStructureToday(db, zone, now),
  };
}

// ---------------------------------------------------------------- auto-adopted list

export type AutoState = "auto" | "retracted" | "revoked" | "superseded" | "person-reviewed" | "moved-to-review";

export interface AutoAdoption {
  id: string;
  /** The version the policy confirmed. */
  version: number;
  decidedAt: string;
  statement: string;
  quote: string;
  sourceId: string;
  mode: Mode;
  basis: string;
  ruleset: string;
  state: AutoState;
  /** Drawn for the weekly sample (D458). */
  sampled: boolean;
  /** The rule as it is now: what a revoke form names. */
  current: { version: number; status: VersionRow["status"]; validFrom: string };
}

export interface RetractView {
  id: string;
  version: number;
  statement: string;
  decidedAt: string;
  decidedBy: string;
  identity: string | null;
  reason: string;
}

export interface AutoData {
  since: string;
  adoptions: AutoAdoption[];
  retracts: RetractView[];
}

/**
 * The bulk revoke that wrote `version` of a rule (D478), counted from the stored decisions of this person: one call
 * decides all its rules at one time with one reason. Null unless such a decision is stored, so a made-up address shows nothing.
 */
export function bulkRevocation(db: Db, written: { id: string; version: number }, grantId: string): { count: number; at: string } | null {
  const row = db
    .prepare(
      `SELECT count(*) AS count, w.decided_at AS at FROM decision w
         JOIN decision d ON d.kind = 'revoke' AND d.origin = 'grant' AND d.decided_by = w.decided_by AND d.decided_at = w.decided_at AND d.reason IS w.reason
       WHERE w.rule_id = ? AND w.new_version = ? AND w.kind = 'revoke' AND w.origin = 'grant' AND w.decided_by = ?`,
    )
    .get(written.id, written.version, grantId) as { count: number; at: string | null };
  return row.at === null ? null : { count: row.count, at: row.at };
}

/** The default `since` of `GET /approval/auto`: `AUTO_DEFAULT_DAYS` before today in the zone. */
export function defaultSince(zone: string, now: Date): string {
  const today = todayIn(zone, now);
  return new Date(Date.parse(`${today}T00:00:00Z`) - AUTO_DEFAULT_DAYS * 86_400_000).toISOString().slice(0, 10);
}

/**
 * What became of an adoption: the first retract or revoke after it wins, then a successor that
 * replaced the rule (its current version `superseded`, written by the successor's confirm, which
 * leaves no decision on this rule), then the follow-up of a changed source that took it back to
 * `proposed` (docs/feeders.md §13.1), then a person's review, which also ends such a demotion.
 */
function stateAfter(db: Db, ruleId: string, decisionId: number, current: VersionRow["status"]): AutoState {
  const later = db.prepare("SELECT kind, origin FROM decision WHERE rule_id = ? AND id > ? ORDER BY id").all(ruleId, decisionId) as {
    kind: string;
    origin: string;
  }[];
  const ended = later.find((d) => d.kind === "retract" || d.kind === "revoke");
  if (ended !== undefined) return ended.kind === "retract" ? "retracted" : "revoked";
  if (current === "superseded") return "superseded";
  if (current === "proposed") return "moved-to-review";
  return later.some((d) => d.origin === "grant" && (d.kind === "confirm" || d.kind === "review" || d.kind === "reject")) ? "person-reviewed" : "auto";
}

/** Everything `GET /approval/auto` shows: adoptions and retracts since the start of `since` in the zone, newest first. */
export function autoData(db: Db, since: string, zone: string): AutoData {
  const start = startOfDayInZone(since, zone).toISOString();
  const rows = db
    .prepare(
      `SELECT d.id AS decision_id, d.rule_id, d.new_version, d.decided_at, d.mode, k.basis, k.ruleset, v.statement, v.quote, v.source_id,
              EXISTS (SELECT 1 FROM auto_sample_item i WHERE i.decision_id = d.id) AS sampled
         FROM decision d JOIN classification k ON k.id = d.classification_id
         JOIN rule_version v ON v.rule_id = d.rule_id AND v.version = d.new_version
       WHERE d.origin = 'auto' AND d.decided_at >= ? AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || d.rule_id) ORDER BY d.decided_at DESC, d.id DESC`,
    )
    .all(start) as {
    decision_id: number;
    rule_id: string;
    new_version: number;
    decided_at: string;
    mode: Mode;
    basis: string;
    ruleset: string;
    statement: string;
    quote: string;
    source_id: string;
    sampled: number;
  }[];
  const adoptions = rows.map((row): AutoAdoption => {
    const now = currentVersion(db, row.rule_id);
    if (now === undefined) throw new Error(`adopted rule ${row.rule_id} has no current version`);
    return {
      id: row.rule_id,
      version: row.new_version,
      decidedAt: row.decided_at,
      statement: row.statement,
      quote: row.quote,
      sourceId: row.source_id,
      mode: row.mode,
      basis: row.basis,
      ruleset: row.ruleset,
      state: stateAfter(db, row.rule_id, row.decision_id, now.status),
      sampled: row.sampled === 1,
      current: { version: now.version, status: now.status, validFrom: now.valid_from },
    };
  });
  const retracts = db
    .prepare(
      `SELECT d.rule_id, d.version, v.statement, d.decided_at, d.decided_by, d.decided_by_identity, d.reason
         FROM decision d JOIN rule_version v ON v.rule_id = d.rule_id AND v.version = d.version
       WHERE d.kind = 'retract' AND d.decided_at >= ? AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || d.rule_id) ORDER BY d.decided_at DESC, d.id DESC`,
    )
    .all(start) as { rule_id: string; version: number; statement: string; decided_at: string; decided_by: string; decided_by_identity: string | null; reason: string }[];
  return {
    since,
    adoptions,
    retracts: retracts.map((r) => ({
      id: r.rule_id,
      version: r.version,
      statement: r.statement,
      decidedAt: r.decided_at,
      decidedBy: r.decided_by,
      identity: r.decided_by_identity,
      reason: r.reason,
    })),
  };
}

export type StructureAutoState = "auto" | "person-confirmed" | "reverted" | "rejected" | "archived";

export interface StructureAdoptionView {
  target: string;
  kind: "entity" | "link";
  /** Entity path, or both ends of the link. */
  text: string;
  mode: Mode;
  basis: string;
  decidedAt: string;
  state: StructureAutoState;
  /** Later adoptions a take-back of this version takes with it. */
  later?: number;
  /** What a person posts to take it back; null when it can no longer be taken back this way. */
  retract: { target: string; verdict: "revert" | "reject" } | null;
  /** For an adoption a revert no longer reaches: the entity can still be archived. */
  archive: { id: string; version: number } | null;
}

function linkText(db: Db, id: string): string {
  const link = db.prepare("SELECT type, from_ref, to_ref FROM link WHERE id = ?").get(id) as { type: string; from_ref: string; to_ref: string } | undefined;
  return link === undefined ? id : `${link.type}: ${link.from_ref} → ${link.to_ref}`;
}

/** The second list of `GET /approval/auto` (docs/structure-adoption.md §7). */
export function autoStructure(db: Db, since: string, zone: string): StructureAdoptionView[] {
  const start = startOfDayInZone(since, zone).toISOString();
  const rows = db
    .prepare(
      `SELECT a.target, a.mode, a.decided_at, c.basis,
              (SELECT r.verdict FROM review r WHERE r.target = a.target ORDER BY r.seq DESC LIMIT 1) AS verdict
         FROM structure_adoption a
         JOIN structure_classification c ON c.id = a.classification_id
       WHERE a.decided_at >= ? ORDER BY a.decided_at DESC, a.id DESC`,
    )
    .all(start) as { target: string; mode: Mode; decided_at: string; basis: string; verdict: "confirm" | "reject" | "revert" | null }[];
  return rows.map((row): StructureAdoptionView => {
    const state: StructureAutoState =
      row.verdict === "confirm" ? "person-confirmed" : row.verdict === "reject" ? "rejected" : row.verdict === "revert" ? "reverted" : "auto";
    const common = { target: row.target, mode: row.mode, basis: row.basis, decidedAt: row.decided_at, state };
    if (row.target.startsWith("link/")) {
      return { ...common, kind: "link", text: linkText(db, row.target.slice("link/".length)), retract: state === "auto" ? { target: row.target, verdict: "reject" } : null, archive: null };
    }
    const ref = parseEntityRef(row.target);
    const entity = ref === null ? undefined : loadEntity(db, ref.id);
    const version = ref?.version ?? null;
    if (ref === null || version === null || entity === undefined) throw new Error(`adoption target ${row.target} is unknown`);
    const text = pathOf(db, ref.id).map((p) => p.name).join(" › ");
    const shown = state === "auto" && entity.status === "archived" ? "archived" : state;
    const adopted = adoptedVersions(db, ref.id);
    const open = adopted.includes(version) && pendingVersions(db, ref.id).length === 0;
    const later = adopted.filter((v) => v > version).length;
    const { change } = db.prepare("SELECT change FROM entity_version WHERE id = ? AND version = ?").get(ref.id, version) as { change: string };
    const live = shown === "auto";
    return {
      ...common,
      state: shown,
      kind: "entity",
      text: `${text} (version ${String(version)}, ${change})`,
      later,
      retract: live && open ? { target: entityRef(ref.id, version), verdict: "revert" } : null,
      archive: live && !open ? { id: ref.id, version: entity.version } : null,
    };
  });
}
