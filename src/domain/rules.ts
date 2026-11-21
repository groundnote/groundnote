import { z } from "zod";
import type { EntryKind } from "../contracts/kinds.js";
import type { Config } from "../config/file.js";
import { lexicalOptions } from "../config/lexical.js";
import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError } from "../db/scope-store.js";
import { buildBundle } from "../search/bundle.js";
import { hasRelation, relationsOf } from "../search/filter.js";
import { markOf, redactedRead, RULE_NOT_REDACTED } from "./redacted.js";
import { currentVersion, currentVersionsNotRejected, VERSION_COLUMNS, type VersionRow } from "../search/rows.js";
import type { Bundle } from "../search/schemas.js";
import type { ScopeOpener, SearchRunSettings, SearchSettings } from "../search/search.js";
import { ruleRef, scopeOfRuleId, sourceRef } from "./ids.js";
import type { Redacted, RedactedMark, Relation } from "./schemas.js";
import { todayIn } from "./time.js";

/*
 * Read paths over rules (section 6, `GET /v1/rules*`, `GET /v1/status`), shared by the HTTP routes
 * and the MCP tools. The scope check and the `search_log` row stay with the channel; these functions
 * run after the scope was admitted. Invariant 8: a rejected rule does not exist here.
 */

export type AddressableStatus = "proposed" | "confirmed" | "superseded";
const ADDRESSABLE: readonly AddressableStatus[] = ["proposed", "confirmed", "superseded"];

export interface RuleReadDeps {
  scopes: ScopeOpener;
  settings: SearchSettings;
  now: () => Date;
}

/** The search settings of `groundnote.json` (zone, synonyms, languages, lexical stage, minimum coverage, recheck interval). */
export function searchSettings(config: Config): SearchRunSettings {
  return {
    zone: config.zone,
    synonyms: config.search.synonyms,
    languages: config.search.languages,
    minCoverage: config.search.min_coverage,
    recheckAfterDays: config.recheck_after_days,
    proposedMinConfidence: config.graph.proposed_min_confidence,
    lexical: lexicalOptions(config.search.lexical, config.search.synonyms, config.search.languages),
  };
}

interface FullVersionRow extends VersionRow {
  reason: string;
  changed_by: string;
  changed_at: string;
}

const FULL_COLUMNS = `${VERSION_COLUMNS}, c.reason, c.changed_by, c.changed_at`;

/** `rule_version` as the API shows it (section 6.5). `changed_by` is a grant id. */
export interface RuleVersionOut {
  ref: string;
  rule_id: string;
  version: number;
  kind: EntryKind;
  statement: string;
  source: {
    kind: "jamie" | "mail" | "chat" | "notion" | "manual";
    id: string;
    quote: string;
    timestamp_s: number | null;
    link: string | null;
    /** The source has a tombstone: `quote` is the marker, the statement stays (docs/redaction.md 5.6). */
    redacted?: RedactedMark;
  };
  said_at: string;
  speaker: string | null;
  relations: Relation[];
  keywords: string[];
  valid_from: string;
  valid_until: string | null;
  expires_on: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  status: AddressableStatus;
  reason: string;
  changed_by: string;
  changed_at: string;
}

/** A decision without the decider's e-mail; that is shown only in the approval UI. */
export interface DecisionOut {
  kind: "confirm" | "reject" | "revoke" | "review" | "retract";
  /** `auto`: the policy adopted the version (docs/approval-modes.md §9). */
  origin: "grant" | "auto";
  /** The approval mode of an `auto` decision, `manual` when a trust ground adopted it (architecture.md §17.5); null for a grant. */
  mode: "autonomous" | "classified" | "manual" | null;
  version: number;
  decided_by: string;
  decided_at: string;
  reason: string | null;
  new_version: number | null;
  /** The discard policy that wrote this rejection under the attestation of the person named in `decided_by` (D465); null otherwise. */
  discard_policy: number | null;
}

const Keywords = z.array(z.string());

function sourceKind(sourceId: string): RuleVersionOut["source"]["kind"] {
  if (sourceId.startsWith("jamie:")) return "jamie";
  if (sourceId.startsWith("mail:")) return "mail";
  if (sourceId.startsWith("chat:")) return "chat";
  if (sourceId.startsWith("notion:")) return "notion";
  if (sourceId.startsWith("manual:")) return "manual";
  throw new Error(`unknown source kind of ${sourceId}`);
}

function addressable(status: VersionRow["status"]): AddressableStatus {
  if (status === "rejected") throw new Error("rejected version reached a read path");
  return status;
}

function versionOut(db: Db, row: FullVersionRow): RuleVersionOut {
  const lost = markOf(db, sourceRef(row.source_id));
  return {
    ref: ruleRef(row.rule_id, row.version),
    rule_id: row.rule_id,
    version: row.version,
    kind: row.kind,
    statement: row.statement,
    source: {
      kind: sourceKind(row.source_id),
      id: row.source_id,
      quote: row.quote,
      timestamp_s: row.timestamp_s,
      link: row.source_link,
      ...(lost === undefined ? {} : { redacted: lost }),
    },
    said_at: row.said_at,
    speaker: row.speaker,
    relations: relationsOf(row),
    keywords: Keywords.parse(JSON.parse(row.keywords)),
    valid_from: row.valid_from,
    valid_until: row.valid_until,
    expires_on: row.expires_on,
    supersedes: row.supersedes,
    superseded_by: row.superseded_by,
    status: addressable(row.status),
    reason: row.reason,
    changed_by: row.changed_by,
    changed_at: row.changed_at,
  };
}

function scopeOf(id: string): string {
  const scope = scopeOfRuleId(id);
  if (scope === null) throw new RangeError(`not a rule id: ${id}`);
  return scope;
}

/** The number of a rule id is `rule.seq` (section 4.3). */
function seqOf(id: string): number {
  scopeOf(id);
  return Number(id.slice(id.lastIndexOf("-") + 1));
}

/**
 * The version a read path may show: the current one, or `version` if given and stored. Undefined
 * if the rule is unknown, the version is unknown, or the rule is rejected (invariant 8).
 */
export function findVisibleVersion(db: Db, id: string, version: number | null): VersionRow | undefined {
  const current = currentVersion(db, id);
  if (current === undefined || current.status === "rejected") return undefined;
  if (version === null) return current;
  return db
    .prepare(`SELECT ${VERSION_COLUMNS} FROM rule r JOIN rule_version c ON c.rule_id = r.id
              WHERE r.id = ? AND c.version = ?`)
    .get(id, version) as VersionRow | undefined;
}

export interface ListRulesInput {
  scope: string;
  status: AddressableStatus | null;
  relation: { kind: Relation["kind"]; name: string } | null;
  limit: number;
  /** Rule id; the page starts after its `seq`. */
  after: string | null;
}

export interface ListRulesResult {
  scope: string;
  rules: RuleVersionOut[];
  next: string | null;
}

/** `GET /v1/rules`: current versions of the scope by `seq`, never rejected ones. */
export function listRules(deps: { scopes: ScopeOpener }, input: ListRulesInput): ListRulesResult {
  if (input.after !== null && scopeOf(input.after) !== input.scope) {
    throw new RangeError(`after ${input.after} is not in scope ${input.scope}`);
  }
  const db = deps.scopes.open(input.scope);
  const statuses = input.status === null ? ADDRESSABLE : [input.status];
  const rows = db
    .prepare(
      `SELECT ${FULL_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id
       WHERE r.seq > ? AND c.status IN (SELECT value FROM json_each(?)) AND ${RULE_NOT_REDACTED} ORDER BY r.seq`,
    )
    .iterate(input.after === null ? 0 : seqOf(input.after), JSON.stringify(statuses)) as IterableIterator<FullVersionRow>;
  const page: FullVersionRow[] = [];
  for (const row of rows) {
    if (input.relation !== null && !hasRelation(row, input.relation)) continue;
    page.push(row);
    if (page.length > input.limit) break;
  }
  const more = page.length > input.limit;
  const rules = page.slice(0, input.limit);
  const last = rules.at(-1);
  return {
    scope: input.scope,
    rules: rules.map((row) => versionOut(db, row)),
    next: more && last !== undefined ? last.rule_id : null,
  };
}

/** The outward part of a rule's classification: no patterns, detector, classes or sender basis. */
export interface ClassificationOut {
  outcome: "auto" | "review";
  reasons: string[];
  ruleset: string;
  mode: "autonomous" | "classified" | "manual";
  classified_at: string;
}

export type ReadRuleResult =
  | {
      kind: "found";
      ref: string;
      bundle: Bundle;
      versions: RuleVersionOut[];
      decisions: DecisionOut[];
      classification: ClassificationOut | null;
    }
  | { kind: "redacted"; redacted: Redacted }
  | { kind: "not-found" };

function classificationOf(db: Db, id: string): ClassificationOut | null {
  const row = db
    .prepare("SELECT outcome, reasons, ruleset, mode, classified_at FROM classification WHERE rule_id = ? ORDER BY id DESC LIMIT 1")
    .get(id) as (Omit<ClassificationOut, "reasons"> & { reasons: string }) | undefined;
  if (row === undefined) return null;
  return { ...row, reasons: z.array(z.string()).parse(JSON.parse(row.reasons)) };
}

/**
 * `GET /v1/rules/:id`: the current version (or `version`) as a bundle without rank, every version
 * oldest first and every decision in order.
 */
export function readRule(deps: RuleReadDeps, input: { id: string; version: number | null }): ReadRuleResult {
  const scope = scopeOf(input.id);
  const db = deps.scopes.open(scope);
  const row = findVisibleVersion(db, input.id, input.version);
  if (row === undefined) return { kind: "not-found" };
  const redacted = redactedRead(db, ruleRef(row.rule_id));
  if (redacted !== undefined) return { kind: "redacted", redacted };

  const { settings } = deps;
  const now = deps.now();
  const bundle = buildBundle(
    db,
    { row, rankA: null, rankB: null, rankRrf: null, rankReranker: null, foundVia: [], coverage: null, matchedTerms: null },
    {
      scope,
      zone: settings.zone,
      now,
      recheckAfterDays: settings.recheckAfterDays,
      visibility: { today: todayIn(settings.zone, now), asOf: null, includeProposals: false },
      conflictView: "default",
      proposedMinConfidence: settings.proposedMinConfidence,
      visibleRules: () => currentVersionsNotRejected(db),
    },
  );
  const versions = db
    .prepare(`SELECT ${FULL_COLUMNS} FROM rule r JOIN rule_version c ON c.rule_id = r.id
              WHERE r.id = ? ORDER BY c.version`)
    .all(input.id) as FullVersionRow[];
  const decisions = db
    .prepare(`SELECT kind, origin, mode, version, decided_by, decided_at, reason, new_version, (SELECT r.policy_id FROM discard_policy_rejection j JOIN discard_policy_run r ON r.id = j.run_id WHERE j.decision_id = decision.id) AS discard_policy FROM decision
              WHERE rule_id = ? ORDER BY id`)
    .all(input.id) as DecisionOut[];
  return {
    kind: "found",
    ref: ruleRef(row.rule_id, row.version),
    bundle,
    versions: versions.map((version) => versionOut(db, version)),
    decisions,
    classification: classificationOf(db, input.id),
  };
}

export interface StatusCounts {
  proposed: number;
  confirmed: number;
  superseded: number;
  rejected: number;
}

/** `counts` is null for a locked scope: a locked file does not answer (invariant 7). */
export interface ScopeStatus {
  scope: string;
  counts: StatusCounts | null;
  locked: boolean;
}

/** `GET /v1/status` per scope; also returns the opened handles for the `search_log` rows. */
export function scopeStatuses(
  deps: { scopes: ScopeOpener },
  scopes: readonly string[],
): { scopes: ScopeStatus[]; opened: Db[] } {
  const opened: Db[] = [];
  const statuses = scopes.map((scope): ScopeStatus => {
    let db: Db;
    try {
      db = deps.scopes.open(scope);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) {
        return { scope, counts: null, locked: true };
      }
      throw error;
    }
    opened.push(db);
    const counts: StatusCounts = { proposed: 0, confirmed: 0, superseded: 0, rejected: 0 };
    const rows = db
      .prepare("SELECT status, count(*) AS n FROM current_version GROUP BY status")
      .all() as { status: VersionRow["status"]; n: number }[];
    for (const { status, n } of rows) counts[status] = n;
    return { scope, counts, locked: false };
  });
  return { scopes: statuses, opened };
}
