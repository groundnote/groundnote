import type { Db } from "../../db/connection.js";
import { isOpenWhereStated, statementKey } from "../../domain/kinds/same-statement.js";
import { requestOf, type StoredRow } from "../../domain/kinds/stored-request.js";
import { RULE_NOT_REDACTED } from "../../domain/redacted.js";
import { latestSourceVersion } from "../../domain/source-read.js";
import { trustGroundsOf } from "../../config/approval.js";
import { duplicateCandidates } from "../../search/duplicates.js";
import { dismissedByPerson } from "../../trust/grounds.js";
import type { TrustRerunAnswer } from "../../trust/rerun-schemas.js";
import { carrySupported, supportedAt } from "../../trust/supported.js";
import { reindexRule } from "../../db/fts.js";
import { carryRejudge } from "../../domain/quote-rejudge.js";
import { carryVectors } from "../../search/semantic/vector-store.js";
import { adopt } from "./adopt.js";
import { classifyRead, withKeptExceptions, type Classification, type ClassifiedRead } from "./classify.js";
import { independence, recordIndependence, type IndependenceBasis } from "./independence.js";
import { groundOf, insertClassification, resolveWithLimit, type IntakeContext, type ResolveNotes } from "./intake.js";
import type { GroundAnswer, Resolution } from "./resolve.js";

/** Proposals one rerun reads at most; `next_after` names where the next run starts. */
export const TRUST_RERUN_LIMIT = 200;

/**
 * Turns the corroborating proposal of a pair into evidence of the head the ground just adopted (`absorbCorroborating` of
 * `src/domain/kinds/proposal-port.ts`, the single writer of `proposal_replaced`), handed in by the caller.
 */
export type AbsorbCorroborating = (db: Db, scope: string, other: { ruleId: string; version: number; sourceId: string }, headId: string, at: Date) => void;

export type TrustRerunContext = Pick<IntakeContext, "now" | "search" | "approval" | "feeders" | "release" | "log" | "gate" | "agentEmails"> & { absorb: AbsorbCorroborating };

/** What reading the ground `two-sources` needs, without the writers of an adoption: the asks page reads it too (V9b). */
export type PairReading = Pick<TrustRerunContext, "now" | "search" | "approval" | "feeders" | "log" | "gate">;

/**
 * The open proposals a ground may still adopt (architecture.md §17.5): open in the sense of every queue (`open_proposal`:
 * not replaced, not expired, D393), never decided, never anything but proposed, not waiting for the judge, not replacing
 * another rule, not erased. Shared by `openProposals` and `followable`.
 */
export const FOLLOWED = `c.supersedes IS NULL
          AND NOT EXISTS (SELECT 1 FROM rule_version o WHERE o.rule_id = r.id AND o.status <> 'proposed')
          AND NOT EXISTS (SELECT 1 FROM decision d WHERE d.rule_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM proposal_wait w WHERE w.rule_id = r.id)
          AND ${RULE_NOT_REDACTED}`;

/**
 * The proposals of `FOLLOWED` after `after` in `rule.seq`, of `sources` where given; one more than a page, so the caller
 * sees whether more remain. Shared with the approval rerun (`approval-rerun.ts`, D455).
 */
export function openProposals(db: Db, after: number, sources: readonly string[] | null): (StoredRow & { seq: number })[] {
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
  // The follow-up adopts by a ground only, which the brake never holds (row 4b sits after row 2a).
  const notes: ResolveNotes = {
    onLimit: (count) => {
      limit.count = count;
    },
    onBrake: () => undefined,
  };
  for (const row of read) {
    answer.examined += 1;
    const adopted = db.transaction(() => rerunOne(db, scope, row.rule_id, context, notes))();
    if (adopted.ref !== null) answer.adopted.push(adopted.ref);
    else for (const reason of adopted.reasons) answer.held[reason] = (answer.held[reason] ?? 0) + 1;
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

/** An adoption of a step: the ref of the confirmed version, the rule, the proposed copy the decision confirmed and its basis. */
export interface StepAdoption {
  ref: string;
  ruleId: string;
  decided: number;
  basis: string;
}

/**
 * `classified`: the classification under the current ruleset that decided the hold, as this step computed it and never
 * stored (way B of #404, D464), with the request and the source facts it read (D466): the proposal's own, or the pair's
 * with the partner excluded where `two-sources` held, which may be the partner's; absent where the proposal was no longer open.
 */
export type RerunOutcome = { ref: string; adoption: StepAdoption; reasons?: never; classified?: never } | { ref: null; reasons: string[]; classified?: ClassifiedRead };

/** Reason of the proposed copy a later classification writes: the trust follow-up's (0062) or the approval rerun's (0066). */
export type CopyReason = "trust-refresh:reclassify" | "policy-rerun:reclassify";

/**
 * What one step does beside the grounds. `reason` marks its copies; `otherwise` decides a proposal no ground carries:
 * `ground` is the first failing answer of the grounds asked, null where none was, `held` the ids the trust follow-up
 * reports for it.
 */
export interface FollowStep {
  reason: CopyReason;
  otherwise: (row: StoredRow & { seq: number }, classification: Classification, ground: GroundAnswer | null, held: string[]) => RerunOutcome;
}

/** The trust follow-up's step: only a ground adopts; a proposal it does not carry stays as it is. */
const TRUST_STEP: FollowStep = { reason: "trust-refresh:reclassify", otherwise: (_row, _classification, _ground, held) => ({ ref: null, reasons: held }) };

/** The current rule version as the follow-up reads it, or undefined once it is no longer followable (adopted, absorbed). */
function followedRow(db: Db, ruleId: string): (StoredRow & { seq: number }) | undefined {
  return db.prepare(`SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id WHERE r.id = ? AND ${FOLLOWED}`).get(ruleId) as
    | (StoredRow & { seq: number })
    | undefined;
}

/** The classification of `row` under the current ruleset with the kept exceptions (D455), never stored; shared with the discard policy (D465). */
export function classifyRow(db: Db, scope: string, row: StoredRow, context: PairReading, replaces: readonly string[]): Classification {
  return classifyRowRead(db, scope, row, context, replaces).classification;
}

/** `classifyRow` with the request and the source facts the classification read (D466). */
function classifyRowRead(db: Db, scope: string, row: StoredRow, context: PairReading, replaces: readonly string[]): ClassifiedRead {
  const read = classifyRead(db, requestOf(scope, row), {
    ruleId: row.rule_id,
    replaces,
    now: context.now,
    search: context.search,
    approval: context.approval,
    ...(context.gate === undefined ? {} : { gate: context.gate }),
  });
  if (read.classification.error !== null) context.log.error("classify-error", { name: read.classification.error });
  return { ...read, classification: withKeptExceptions(db, row.rule_id, read.classification) };
}

/** Condition 7 of §17.3 and the pair rule of §17.4: the judge's `supported` for the source's current version. */
function supportedNow(db: Db, row: StoredRow): boolean {
  const sourceVersion = latestSourceVersion(db, row.source_id);
  return sourceVersion !== undefined && supportedAt(db, row.rule_id, row.version, sourceVersion);
}

/** Candidates for a pair that the duplicate search reads; the same bound as a repeat of a confirmed head (V8). */
const PAIR_CANDIDATES = 20;

export const SOURCE_NOT_REDACTED = "NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'source/' || c.source_id)";

/**
 * The followable proposals of other sources with the same statement key as `row` (§17.4, decision A), oldest first: the
 * same kind, a commitment or question only while open, neither source redacted.
 */
function sameStatement(db: Db, scope: string, row: StoredRow, context: PairReading, keys?: StatementSources): (StoredRow & { seq: number })[] {
  const wanted = statementKey(row.kind, requestOf(scope, row));
  if (wanted === null || !isOpenWhereStated(row)) return [];
  // No other source of the scope says it: the search below could only come back empty (V9b).
  if (keys !== undefined && ![...(keys.get(`${row.kind} ${wanted}`) ?? [])].some((source) => source !== row.source_id)) return [];
  if (db.prepare(`SELECT 1 FROM rule_version c WHERE c.rule_id = ? AND c.version = ? AND ${SOURCE_NOT_REDACTED}`).get(row.rule_id, row.version) === undefined) return [];
  const read = db.prepare(`SELECT c.*, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id WHERE r.id = ? AND c.kind = ? AND c.source_id <> ? AND ${FOLLOWED} AND ${SOURCE_NOT_REDACTED}`);
  return duplicateCandidates(db, { statement: row.statement, keywords: [] }, [row.rule_id], context.search, context.now, PAIR_CANDIDATES)
    .map((candidate) => read.get(candidate.row.rule_id, row.kind, row.source_id) as (StoredRow & { seq: number }) | undefined)
    .filter((other): other is StoredRow & { seq: number } => other !== undefined && isOpenWhereStated(other) && statementKey(other.kind, requestOf(scope, other)) === wanted)
    .sort((a, b) => a.seq - b.seq);
}

/** Pairs one proposal is checked in at most per run: each costs two classifications (security review V9, S3). */
const PAIR_CHECKS = 5;

/** The first failing id of `two-sources` (§17.4): its own, a person's dismissal, or a failing condition of independence. */
export type TwoSourcesBasis = "two-off" | "two-no-second-source" | "two-not-supported" | "ask-dismissed" | "two-partner-dismissed" | Exclude<IndependenceBasis, "indep-ok">;

type PairVerdict = { holds: true; confirm: StoredRow; absorb: StoredRow; classified: ClassifiedRead } | { holds: false; basis: TwoSourcesBasis };

/**
 * The ground `two-sources` for `row` (architecture.md §17.4, decision A of the coordinator 2026-11-19): a followable
 * proposal of another source with the same statement, older or newer, both found supported by the judge, neither
 * dismissed by a person, the pair independent. The ground confirms the operator's side in its own words and keeps the
 * other as evidence (security review V9, blocker 2). Each side is classified with the other alone excluded: their
 * `contra-duplicate` is what the pair absorbs, while a third proposal of the statement holds both for a person (review R1).
 */
function twoSources(db: Db, scope: string, row: StoredRow & { seq: number }, rowSupported: boolean, context: PairReading, keys?: StatementSources): PairVerdict {
  if (!trustGroundsOf(context.approval, scope).includes("two-sources")) return { holds: false, basis: "two-off" };
  if (dismissedByPerson(db, row.rule_id)) return { holds: false, basis: "ask-dismissed" };
  // Before the search, the cost of a page that asks every open ask (V9b).
  if (!rowSupported) return { holds: false, basis: "two-not-supported" };
  const partners = sameStatement(db, scope, row, context, keys);
  if (partners.length === 0) return { holds: false, basis: "two-no-second-source" };
  const settings = { approval: context.approval, feeders: context.feeders };
  let first: TwoSourcesBasis | null = null;
  let checks = 0;
  for (const other of partners) {
    if (!supportedNow(db, other)) {
      first ??= "two-not-supported";
      continue;
    }
    if (dismissedByPerson(db, other.rule_id)) {
      first ??= "two-partner-dismissed";
      continue;
    }
    // Only a pair checked for independence counts against the bound (review R12).
    if (checks === PAIR_CHECKS) break;
    checks += 1;
    const [a, b] = other.seq < row.seq ? [other, row] : [row, other];
    let read: [ClassifiedRead, ClassifiedRead] | undefined;
    // Read once, and only after conditions 1, 2, 4–6 and 3 hold (security review V9, S3).
    const both = (): [ClassifiedRead, ClassifiedRead] => (read ??= [classifyRowRead(db, scope, a, context, [b.rule_id]), classifyRowRead(db, scope, b, context, [a.rule_id])]);
    const classified = (): [Classification, Classification] => [both()[0].classification, both()[1].classification];
    const check = independence(db, scope, a, b, classified, settings);
    if (check.verdict === "dependent") {
      first ??= check.basis;
      continue;
    }
    const [readA, readB] = both();
    return check.confirm === "a" ? { holds: true, confirm: a, absorb: b, classified: readA } : { holds: true, confirm: b, absorb: a, classified: readB };
  }
  return { holds: false, basis: first ?? "two-no-second-source" };
}

/** One classification per version: a later verdict gets a version of its own, a proposed copy (scope 0062, 0066). */
function reclassifiedCopy(db: Db, row: StoredRow, ruleset: string, now: Date, reason: CopyReason): number {
  const version = row.version + 1;
  db.prepare(
    `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
       said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
       changed_by, changed_at, details, reading)
     SELECT rule_id, ?, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations,
       keywords, valid_from, NULL, expires_on, supersedes, NULL, 'proposed', ?, ?, ?, details, reading
     FROM rule_version WHERE rule_id = ? AND version = ?`,
  ).run(version, reason, `policy@${ruleset}`, now.toISOString(), row.rule_id, row.version);
  return version;
}

/**
 * Writes the copy, its classification and the adoption; the copy's version is the one the decision confirmed. Shared with
 * the approval rerun, whose copies carry its own reason.
 */
export function adoptOn(db: Db, row: StoredRow, classification: Classification, resolution: Resolution, context: TrustRerunContext, reason: CopyReason): StepAdoption {
  const version = reclassifiedCopy(db, row, classification.ruleset, context.now, reason);
  const classificationId = insertClassification(db, row.rule_id, version, classification, resolution, context.now);
  const ref = adopt(db, row.rule_id, { id: classificationId, ruleset: classification.ruleset, mode: resolution.mode }, { now: context.now, lexical: context.search.lexical, release: context.release });
  return { ref, ruleId: row.rule_id, decided: version, basis: resolution.basis };
}

/** What a classification decides and the stored one is compared on: neither the ruleset nor the resolution is. */
const DECIDING = ["classes", "exceptions", "patterns", "detector"] as const;

/**
 * The approval rerun's held proposal (D489): where its classification under the current ruleset differs from the newest
 * stored one up to its version in classes, exceptions, patterns, detector or sender, the proposed copy with its
 * classification and resolution (outcome `review`). The copy's text is the version's, so what is bound to the version
 * goes with it: the judge's `supported`, the final answer of the rejudge (else `quote-support` would be raised again and
 * the next run write the next copy) and the embedding (else stage b would miss it until the next catch-up); the search
 * rows are rebuilt as for any new version. Without a change it writes nothing, so a page run every day does not grow the
 * file. The copy's version, or null when nothing was written.
 */
export function holdOn(
  db: Db,
  row: StoredRow & { seq: number },
  classification: Classification,
  resolution: Resolution,
  context: Pick<TrustRerunContext, "now" | "search">,
  reason: CopyReason,
): number | null {
  const { now } = context;
  const stored = db
    .prepare("SELECT classes, exceptions, patterns, detector, sender, sender_basis FROM classification WHERE rule_id = ? AND version <= ? ORDER BY id DESC LIMIT 1")
    .get(row.rule_id, row.version) as (Record<(typeof DECIDING)[number], string> & { sender: string; sender_basis: string }) | undefined;
  const same =
    stored?.sender === classification.sender &&
    stored.sender_basis === classification.senderBasis &&
    DECIDING.every((column) => stored[column] === JSON.stringify(classification[column]));
  if (same) return null;
  const version = reclassifiedCopy(db, row, classification.ruleset, now, reason);
  insertClassification(db, row.rule_id, version, classification, resolution, now);
  carrySupported(db, row.rule_id, row.version, version);
  carryRejudge(db, row.rule_id, row.version, version);
  carryVectors(db, row.seq, row.version, version);
  reindexRule(db, row.rule_id, context.search.lexical);
  return version;
}

/**
 * The follow-up of one proposal: `operator-self` on it, then `two-sources` on a pair it belongs to, which may confirm its
 * partner instead; where neither holds, the step's `otherwise`. `reasons`: the first failing id of each ground asked
 * (review R7). Shared with the approval rerun, which asks the grounds first exactly so (D455).
 */
export function rerunOne(db: Db, scope: string, ruleId: string, context: TrustRerunContext, notes: ResolveNotes, step: FollowStep = TRUST_STEP): RerunOutcome {
  const row = followedRow(db, ruleId);
  // Adopted or absorbed by a pair earlier in the same run.
  if (row === undefined) return { ref: null, reasons: ["not-open"] };
  const request = requestOf(scope, row);
  const supported = supportedNow(db, row);
  const plainRead = classifyRowRead(db, scope, row, context, []);
  const plain = plainRead.classification;
  const self = groundOf(db, request, row.rule_id, plain, { approval: context.approval, feeders: context.feeders, supported });
  const limits = { approval: context.approval, zone: context.search.zone, now: context.now, agentEmails: context.agentEmails, ...notes };
  if (self?.holds === true) {
    const resolution = resolveWithLimit(db, plain, scope, row.rule_id, { ...limits, ground: self });
    if (resolution.outcome !== "auto" || resolution.trust === undefined) return { ref: null, reasons: [resolution.basis], classified: plainRead };
    const adoption = adoptOn(db, row, plain, resolution, context, step.reason);
    return { ref: adoption.ref, adoption };
  }
  const pair = twoSources(db, scope, row, supported, context);
  if (!pair.holds) {
    const held = self === null ? [pair.basis] : pair.basis === "two-off" ? [self.basis] : [self.basis, pair.basis];
    const failed: GroundAnswer | null = self ?? (pair.basis === "two-off" ? null : { holds: false, basis: pair.basis });
    const outcome = step.otherwise(row, plain, failed, held);
    return outcome.ref === null ? { ...outcome, classified: plainRead } : outcome;
  }
  const { classification } = pair.classified;
  const resolution = resolveWithLimit(db, classification, scope, pair.confirm.rule_id, { ...limits, ground: { holds: true, ground: "two-sources" } });
  // The pair's classification, the partner excluded, is what the resolution read: `plain` meets the partner as a duplicate.
  if (resolution.outcome !== "auto" || resolution.trust === undefined) return { ref: null, reasons: [resolution.basis], classified: pair.classified };
  const adoption = adoptOn(db, pair.confirm, classification, resolution, context, step.reason);
  recordIndependence(db, pair.confirm.rule_id, adoption.decided, pair.absorb.source_id, context.now);
  context.absorb(db, scope, { ruleId: pair.absorb.rule_id, version: pair.absorb.version, sourceId: pair.absorb.source_id }, pair.confirm.rule_id, context.now);
  return { ref: adoption.ref, adoption };
}

/**
 * Trigger (b) of §17.5 under decision A: after the judge settled `ruleId`, the pairs it belongs to are resolved, older
 * and newer partners alike. Runs inside the caller's transaction; the daily limit holds a pair until a later trigger.
 */
export function followPair(db: Db, scope: string, ruleId: string, context: TrustRerunContext): string[] {
  if (!trustGroundsOf(context.approval, scope).includes("two-sources")) return [];
  const outcome = rerunOne(db, scope, ruleId, context, {
    onLimit: (count) => {
      context.log.info("approval-daily-limit", { scope, count });
    },
    onBrake: () => undefined,
  });
  return outcome.ref === null ? [] : [outcome.ref];
}

/**
 * The ground `two-sources` of one proposal as the asks page shows it (architecture.md §17.6, V9b), read only: null where
 * the follow-up would not read the proposal; `confirms` the statement an adoption would confirm, this one or the
 * operator's partner, which would keep this one as its evidence.
 */
export function twoSourcesNow(db: Db, scope: string, ruleId: string, context: PairReading, keys?: StatementSources): { holds: true; confirms: string } | { holds: false; basis: TwoSourcesBasis } | null {
  const row = followedRow(db, ruleId);
  if (row === undefined) return null;
  const pair = twoSources(db, scope, row, supportedNow(db, row), context, keys);
  return pair.holds ? { holds: true, confirms: pair.confirm.rule_id } : { holds: false, basis: pair.basis };
}

/** Per kind and statement key, the sources of the scope's followed proposals that state it (V9b). */
export type StatementSources = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * One read of every followed proposal of the scope by statement key, for a reader that asks the pair of many: a
 * proposal whose key no other source shares is answered without the search (§17.4 condition "same statement").
 */
export function statementSources(db: Db, scope: string): StatementSources {
  const rows = db.prepare(`SELECT c.* FROM rule r JOIN open_proposal c ON c.rule_id = r.id WHERE ${FOLLOWED} AND ${SOURCE_NOT_REDACTED}`).all() as StoredRow[];
  const keys = new Map<string, Set<string>>();
  for (const row of rows) {
    const key = isOpenWhereStated(row) ? statementKey(row.kind, requestOf(scope, row)) : null;
    if (key === null) continue;
    const sources = keys.get(`${row.kind} ${key}`) ?? new Set<string>();
    sources.add(row.source_id);
    keys.set(`${row.kind} ${key}`, sources);
  }
  return keys;
}
