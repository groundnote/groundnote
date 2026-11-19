import type { Db } from "../../db/connection.js";
import { isOpenWhereStated, statementKey } from "../../domain/kinds/same-statement.js";
import { requestOf, type StoredRow } from "../../domain/kinds/stored-request.js";
import { RULE_NOT_REDACTED } from "../../domain/redacted.js";
import { latestSourceVersion } from "../../domain/source-read.js";
import { trustGroundsOf } from "../../config/approval.js";
import { duplicateCandidates } from "../../search/duplicates.js";
import { dismissedByPerson } from "../../trust/grounds.js";
import type { TrustRerunAnswer } from "../../trust/rerun-schemas.js";
import { supportedAt } from "../../trust/supported.js";
import { adopt } from "./adopt.js";
import { classify, type Classification } from "./classify.js";
import { independence, recordIndependence, type IndependenceVerdict } from "./independence.js";
import { groundOf, insertClassification, resolveWithLimit, type IntakeContext } from "./intake.js";

/** Proposals one rerun reads at most; `next_after` names where the next run starts. */
export const TRUST_RERUN_LIMIT = 200;

/**
 * Turns the corroborating proposal of a pair into evidence of the head the ground just adopted (`absorbCorroborating` of
 * `src/domain/kinds/proposal-port.ts`, the single writer of `proposal_replaced`), handed in by the caller.
 */
export type AbsorbCorroborating = (db: Db, scope: string, other: { ruleId: string; version: number; sourceId: string }, headId: string, at: Date) => void;

export type TrustRerunContext = Pick<IntakeContext, "now" | "search" | "approval" | "feeders" | "release" | "log" | "gate"> & { absorb: AbsorbCorroborating };

/**
 * The open proposals a ground may still adopt (architecture.md §17.5): open in the sense of every queue (`open_proposal`:
 * not replaced, not expired, D393), never decided, never anything but proposed, not waiting for the judge, not replacing
 * another rule, not erased. Shared by `openProposals` and `followable`.
 */
const FOLLOWED = `c.supersedes IS NULL
          AND NOT EXISTS (SELECT 1 FROM rule_version o WHERE o.rule_id = r.id AND o.status <> 'proposed')
          AND NOT EXISTS (SELECT 1 FROM decision d WHERE d.rule_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM proposal_wait w WHERE w.rule_id = r.id)
          AND ${RULE_NOT_REDACTED}`;

/** The proposals of `FOLLOWED` after `after` in `rule.seq`, of `sources` where given. */
function openProposals(db: Db, after: number, sources: readonly string[] | null): (StoredRow & { seq: number })[] {
  const only = sources === null ? null : JSON.stringify(sources);
  return db
    .prepare(
      `SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id
        WHERE r.seq > ? AND (? IS NULL OR c.source_id IN (SELECT value FROM json_each(?))) AND ${FOLLOWED}
        ORDER BY r.seq
        LIMIT ?`,
    )
    .all(after, only, only, TRUST_RERUN_LIMIT + 1) as (StoredRow & { seq: number })[];
}

/** The follow-up would read `ruleId` (the selection of `openProposals`): what the asks page may promise it (V8b review R1). */
export function followable(db: Db, ruleId: string): boolean {
  return db.prepare(`SELECT 1 FROM rule r JOIN open_proposal c ON c.rule_id = r.id WHERE r.id = ? AND ${FOLLOWED}`).get(ruleId) !== undefined;
}

/**
 * The trust follow-up (architecture.md §17.5, E-008 V7c): every open proposal of the scope is classified again at its
 * current version and resolved with the ground; only an adoption by the ground is written, so a proposal that went to
 * review is never adopted later by mode or class (approval-modes.md §2). The judge's `supported` is read from
 * `quote_supported` for the source's current version, so a newer version of the source needs the judge again.
 */
export function rerunTrust(db: Db, scope: string, context: TrustRerunContext, after = 0, sources: readonly string[] | null = null): TrustRerunAnswer {
  const grounds = trustGroundsOf(context.approval, scope);
  const answer: TrustRerunAnswer = { scope, grounds: [...grounds], examined: 0, adopted: [], held: {}, next_after: null };
  if (grounds.length === 0) return answer;
  const rows = openProposals(db, after, sources);
  const read = rows.slice(0, TRUST_RERUN_LIMIT);
  // A held proposal stays open and would come first again: the next run starts after the last one read.
  if (rows.length > TRUST_RERUN_LIMIT) answer.next_after = read[read.length - 1]?.seq ?? null;
  // A held proposal writes no `daily-limit` row, so `limitLoggedToday` never sees one: one line per run instead.
  const limit: { count: number | null } = { count: null };
  const onLimit = (count: number): void => {
    limit.count = count;
  };
  for (const row of read) {
    answer.examined += 1;
    const adopted = db.transaction(() => rerunOne(db, scope, row.rule_id, context, onLimit))();
    if (adopted.ref !== null) answer.adopted.push(adopted.ref);
    else answer.held[adopted.reason] = (answer.held[adopted.reason] ?? 0) + 1;
  }
  if (limit.count !== null) context.log.info("approval-daily-limit", { scope, count: limit.count });
  return answer;
}

/**
 * Trigger (a) of the follow-up (architecture.md §17.5, V7c-2): the sources with a proven `sent` sighting first seen after
 * `since`, and the newest such time, for the next call. Equal times are not read twice, so a sighting stored in the same
 * millisecond as the mark after it was read waits for the operator's rerun.
 */
export function sentSightedSince(db: Db, since: string, upTo: string | null = null): { sources: string[]; until: string | null } {
  const rows = db
    .prepare(
      `SELECT source_id, max(first_seen_at) AS seen FROM source_sighting
        WHERE folder = 'sent' AND proof IS NOT NULL AND first_seen_at > ? AND (? IS NULL OR first_seen_at <= ?) GROUP BY source_id`,
    )
    .all(since, upTo, upTo) as { source_id: string; seen: string }[];
  const until = rows.reduce<string | null>((max, row) => (max === null || row.seen > max ? row.seen : max), null);
  return { sources: rows.map((row) => row.source_id), until };
}

/**
 * Where the automatic follow-up of a scope stands. A sweep reads the sightings in (`since`, `until`], fixed when it starts,
 * page by page after `after` in `rule.seq`; a sighting that comes during the sweep waits for the next one, so no proposal
 * below the cursor is passed over (V7c-2 review R8). `limited`: a page of this sweep held a proposal for the daily limit.
 */
export interface SightingMark {
  since: string;
  until: string | null;
  after: number;
  limited: boolean;
}

export const FIRST_MARK: SightingMark = { since: "", until: null, after: 0, limited: false };

/**
 * One page of the follow-up for the sources sighted as sent in the sweep (V7c security review S2: one page a pass, so a
 * start never reads every proposal at once). At its end the sweep moves past its sightings, unless a page held a
 * proposal for the daily limit: then the same sightings are read again on the next pass (review R4, R9).
 */
export function followSentSightings(db: Db, scope: string, context: TrustRerunContext, mark: SightingMark): { mark: SightingMark; examined: number; adopted: string[] } {
  const sighted = sentSightedSince(db, mark.since, mark.until);
  if (sighted.until === null) return { mark: { since: mark.since, until: null, after: 0, limited: false }, examined: 0, adopted: [] };
  const until = mark.until ?? sighted.until;
  const answer = rerunTrust(db, scope, context, mark.after, sighted.sources);
  const limited = mark.limited || (answer.held["daily-limit"] ?? 0) > 0;
  const next: SightingMark =
    answer.next_after !== null ? { since: mark.since, until, after: answer.next_after, limited } : { since: limited ? mark.since : until, until: null, after: 0, limited: false };
  return { mark: next, examined: answer.examined, adopted: answer.adopted };
}

type RerunOutcome = { ref: string; reason?: never } | { ref: null; reason: string };

/** The current rule version as the follow-up reads it, or undefined once it is no longer followable (adopted, absorbed). */
function followedRow(db: Db, ruleId: string): (StoredRow & { seq: number }) | undefined {
  return db.prepare(`SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id WHERE r.id = ? AND ${FOLLOWED}`).get(ruleId) as
    | (StoredRow & { seq: number })
    | undefined;
}

function classifyRow(db: Db, scope: string, row: StoredRow, context: TrustRerunContext, replaces: readonly string[]): Classification {
  const classification = classify(db, requestOf(scope, row), {
    ruleId: row.rule_id,
    replaces,
    now: context.now,
    search: context.search,
    approval: context.approval,
    ...(context.gate === undefined ? {} : { gate: context.gate }),
  });
  if (classification.error !== null) context.log.error("classify-error", { name: classification.error });
  return classification;
}

/** Condition 7 of §17.3 and the pair rule of §17.4: the judge's `supported` for the source's current version. */
function supportedNow(db: Db, row: StoredRow): boolean {
  const sourceVersion = latestSourceVersion(db, row.source_id);
  return sourceVersion !== undefined && supportedAt(db, row.rule_id, row.version, sourceVersion);
}

/** Candidates for a pair that the duplicate search reads; the same bound as a repeat of a confirmed head (V8). */
const PAIR_CANDIDATES = 20;

const SOURCE_NOT_REDACTED = "NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'source/' || c.source_id)";

/**
 * The followable proposals of other sources with the same statement key as `row` (§17.4, decision A), oldest first: the
 * same kind, a commitment or question only while open, neither source redacted.
 */
function sameStatement(db: Db, scope: string, row: StoredRow, context: TrustRerunContext): (StoredRow & { seq: number })[] {
  const wanted = statementKey(row.kind, requestOf(scope, row));
  if (wanted === null || !isOpenWhereStated(row)) return [];
  if (db.prepare(`SELECT 1 FROM rule_version c WHERE c.rule_id = ? AND c.version = ? AND ${SOURCE_NOT_REDACTED}`).get(row.rule_id, row.version) === undefined) return [];
  const read = db.prepare(`SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id WHERE r.id = ? AND c.kind = ? AND c.source_id <> ? AND ${FOLLOWED} AND ${SOURCE_NOT_REDACTED}`);
  return duplicateCandidates(db, { statement: row.statement, keywords: [] }, [row.rule_id], context.search, context.now, PAIR_CANDIDATES)
    .map((candidate) => read.get(candidate.row.rule_id, row.kind, row.source_id) as (StoredRow & { seq: number }) | undefined)
    .filter((other): other is StoredRow & { seq: number } => other !== undefined && isOpenWhereStated(other) && statementKey(other.kind, requestOf(scope, other)) === wanted)
    .sort((a, b) => a.seq - b.seq);
}

type PairVerdict = { holds: true; other: StoredRow; check: IndependenceVerdict; classification: Classification } | { holds: false; basis: string };

/**
 * The ground `two-sources` for `head` (architecture.md §17.4, decision A of the coordinator 2026-11-19): a newer followable
 * proposal of another source with the same statement, both found supported by the judge, the pair independent. Each
 * statement is classified with the others of its statement excluded: they are the same statement, so their
 * `contra-duplicate` is what the pair absorbs, while every other exception stops it (condition 8).
 */
function twoSources(db: Db, scope: string, head: StoredRow & { seq: number }, headSupported: boolean, context: TrustRerunContext): PairVerdict {
  if (!trustGroundsOf(context.approval, scope).includes("two-sources")) return { holds: false, basis: "two-off" };
  if (dismissedByPerson(db, head.rule_id)) return { holds: false, basis: "ask-dismissed" };
  const same = sameStatement(db, scope, head, context);
  const newer = same.filter((other) => other.seq > head.seq);
  if (newer.length === 0) return { holds: false, basis: "two-no-second-source" };
  if (!headSupported) return { holds: false, basis: "two-not-supported" };
  const ids = same.map((other) => other.rule_id);
  const settings = { approval: context.approval, feeders: context.feeders };
  const classification = classifyRow(db, scope, head, context, ids);
  let first: string | null = null;
  for (const other of newer) {
    if (!supportedNow(db, other)) {
      first ??= "two-not-supported";
      continue;
    }
    if (dismissedByPerson(db, other.rule_id)) {
      first ??= "ask-dismissed";
      continue;
    }
    const otherClassification = classifyRow(db, scope, other, context, [head.rule_id, ...ids.filter((id) => id !== other.rule_id)]);
    const check = independence(db, scope, { row: head, classification }, { row: other, classification: otherClassification }, settings);
    if (check.verdict === "independent") return { holds: true, other, check, classification };
    first ??= check.basis;
  }
  return { holds: false, basis: first ?? "two-no-second-source" };
}

/** One classification per version: the ground's verdict gets a version of its own, a proposed copy (scope 0062). */
function reclassifiedCopy(db: Db, row: StoredRow, ruleset: string, now: Date): number {
  const version = row.version + 1;
  db.prepare(
    `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
       said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
       changed_by, changed_at, details, reading)
     SELECT rule_id, ?, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations,
       keywords, valid_from, NULL, expires_on, supersedes, NULL, 'proposed', 'trust-refresh:reclassify', ?, ?, details, reading
     FROM rule_version WHERE rule_id = ? AND version = ?`,
  ).run(version, `policy@${ruleset}`, now.toISOString(), row.rule_id, row.version);
  return version;
}

function rerunOne(db: Db, scope: string, ruleId: string, context: TrustRerunContext, onLimit: (count: number) => void): RerunOutcome {
  const row = followedRow(db, ruleId);
  // Adopted or absorbed by a pair earlier in the same run.
  if (row === undefined) return { ref: null, reason: "not-open" };
  const request = requestOf(scope, row);
  const supported = supportedNow(db, row);
  const plain = classifyRow(db, scope, row, context, []);
  const self = groundOf(db, request, row.rule_id, plain, { approval: context.approval, feeders: context.feeders, supported });
  const limits = { approval: context.approval, zone: context.search.zone, now: context.now, onLimit };
  if (self?.holds === true) {
    const resolution = resolveWithLimit(db, plain, scope, { ...limits, ground: self });
    if (resolution.outcome !== "auto" || resolution.trust === undefined) return { ref: null, reason: resolution.basis };
    const version = reclassifiedCopy(db, row, plain.ruleset, context.now);
    const classificationId = insertClassification(db, row.rule_id, version, plain, resolution, context.now);
    return { ref: adopt(db, row.rule_id, { id: classificationId, ruleset: plain.ruleset, mode: resolution.mode }, { now: context.now, lexical: context.search.lexical, release: context.release }) };
  }
  const pair = twoSources(db, scope, row, supported, context);
  if (!pair.holds) return { ref: null, reason: self === null ? pair.basis : self.basis };
  const resolution = resolveWithLimit(db, pair.classification, scope, { ...limits, ground: { holds: true, ground: "two-sources" } });
  if (resolution.outcome !== "auto" || resolution.trust === undefined) return { ref: null, reason: resolution.basis };
  const version = reclassifiedCopy(db, row, pair.classification.ruleset, context.now);
  recordIndependence(db, row.rule_id, version, pair.other.source_id, pair.check, context.now);
  const classificationId = insertClassification(db, row.rule_id, version, pair.classification, resolution, context.now);
  const ref = adopt(db, row.rule_id, { id: classificationId, ruleset: pair.classification.ruleset, mode: resolution.mode }, { now: context.now, lexical: context.search.lexical, release: context.release });
  context.absorb(db, scope, { ruleId: pair.other.rule_id, version: pair.other.version, sourceId: pair.other.source_id }, row.rule_id, context.now);
  return { ref };
}

/**
 * Trigger (b) of §17.5 under decision A: after the judge settled `ruleId`, the pairs it may complete are resolved, the
 * older proposals of its statement first (each is the head of a pair with it), then `ruleId` as a head. Runs inside the
 * caller's transaction; the daily limit holds a pair until the operator's rerun or a later trigger.
 */
export function followPair(db: Db, scope: string, ruleId: string, context: TrustRerunContext): string[] {
  if (!trustGroundsOf(context.approval, scope).includes("two-sources")) return [];
  const row = followedRow(db, ruleId);
  if (row === undefined) return [];
  const heads = [...sameStatement(db, scope, row, context).filter((other) => other.seq < row.seq), row];
  const onLimit = (count: number): void => {
    context.log.info("approval-daily-limit", { scope, count });
  };
  for (const head of heads) {
    const outcome = rerunOne(db, scope, head.rule_id, context, onLimit);
    if (outcome.ref !== null) return [outcome.ref];
  }
  return [];
}
