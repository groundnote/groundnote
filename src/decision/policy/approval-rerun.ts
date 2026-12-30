import type { Db } from "../../db/connection.js";
import type { ScratchCopy } from "../../db/scratch.js";
import { effectivePolicy } from "../../config/approval.js";
import type { Logger } from "../../log.js";
import { isDroppedRelations } from "../../domain/kinds/dropped-relations.js";
import { sourceKindOf } from "../../domain/kinds/stored-request.js";
import { everDismissedByPerson } from "../../trust/grounds.js";
import type { ApprovalRerunAnswer } from "../../trust/rerun-schemas.js";
import type { Classification, ClassifiedRead, DoubtId } from "./classify.js";
import { countDuplicates, measured, noDuplicates } from "./duplicate-measure.js";
import { duplicatePage, type DuplicatePage, type Head } from "./duplicate-original.js";
import { doubtSites, SCRIPT_DOUBTS, SiteMemo, siteKeys, type DoubtSites } from "./doubt-sites.js";
import { resolveWithLimit, type ResolveNotes } from "./intake.js";
import { RULESET } from "./ruleset.js";
import { brakeOf, type BrakeReading } from "../../trust/sample.js";
import { activeStandingPolicy, type StandingHit } from "../../trust/standing-discard.js";
import { standingMatch, type RerunDiscard, type StandingDiscard } from "./standing-match.js";
import { adoptOn, openProposals, rerunOne, TRUST_RERUN_LIMIT, type FollowStep, type RerunOutcome, type StepAdoption, type TrustRerunContext } from "./trust-refresh.js";

/** The reason of the rerun's proposed copies (scope 0066); only this file names it outside the migrations. */
const RERUN_REASON = "policy-rerun:reclassify";

export interface ApprovalRerunRequest {
  after: number;
  dryRun: boolean;
  startedBy: "ops" | "tick";
}

/**
 * The rerun's settings, and the standing discard policy's writer (D480), handed in by `src/main.ts` alone; `onUnattested`
 * sees each held proposal an attestation would discard, with its hits, for the sample of a dry run (E-083).
 */
export type ApprovalRerunContext = TrustRerunContext & {
  discard?: StandingDiscard;
  onUnattested?: (row: Head, classification: Classification, hits: readonly StandingHit[]) => void;
};

const SILENT: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Carries the answer of a dry run out of the transaction it rolls back. */
class DryRunDone extends Error {
  constructor(readonly answer: ApprovalRerunAnswer) {
    super("dry run");
  }
}

/**
 * The approval rerun (docs/approval-modes.md §2, third exception, D455): every open proposal of the page that was never
 * decided is classified again at its current version under the scope's current settings. The trust grounds are asked
 * first, exactly as the trust follow-up does (`rerunOne`); where none holds, the rows of `resolve()` decide, a person's
 * dismissed ask included. Only an outcome `auto` writes: the proposed copy `policy-rerun:reclassify`, its classification,
 * `adopt()` and the run's `approval_rerun_adoption` row. A dry run reads the same page in one transaction and rolls it
 * back, the process log silent, so its answer is what the real run of the page would adopt.
 */
export function rerunApproval(db: Db, scope: string, context: ApprovalRerunContext, request: ApprovalRerunRequest): ApprovalRerunAnswer {
  if (!request.dryRun) return page(db, scope, context, request);
  try {
    db.transaction(() => {
      throw new DryRunDone(page(db, scope, silent(context), request));
    })();
  } catch (error) {
    if (error instanceof DryRunDone) return error.answer;
    throw error;
  }
  throw new Error("dry run ended without an answer");
}

/** The process log, and the log the release of waiting links writes to, silent (security review S2). */
function silent(context: ApprovalRerunContext): ApprovalRerunContext {
  const release = context.release;
  const silentRelease = release === undefined ? undefined : (on: Db, ref: string, at: Date): void => {
          release(on, ref, at, SILENT);
        };
  return { ...context, log: SILENT, release: silentRelease };
}

/** One page of the rerun read in steps: the proposals in their order, each step until a clock passes a time (D499). */
export interface PageRun {
  /** Reads at least one proposal and stops once `clock()` reaches `untilMs`; true once the page is read and its lines logged. */
  step(untilMs: number, clock: () => number): boolean;
  /** The page's answer, what is read so far until `step` answered true. */
  answer(): ApprovalRerunAnswer;
}

/**
 * The real rerun of one page after `after`, on a scratch copy of the scope file (D499): every write of the real run, the
 * run's own rows included, each proposal its own transaction as the real run commits it, so the next page reads what this
 * one adopted, as the tick and the ops rerun do. Only the copy is written, the process log and the release's log stay
 * silent as in a dry run, and the answer is a dry run's: `dry_run: true`, `run: null`, a discard under `would_discard`.
 * Read in steps, so the caller can let the event loop turn between two proposals, which a dry run's one transaction a page
 * cannot.
 */
export function rerunApprovalOnCopy(copy: ScratchCopy, scope: string, context: ApprovalRerunContext, after: number): PageRun {
  return openPage(copy.db, scope, silent(context), { after, dryRun: false, startedBy: "ops" }, true);
}

function page(db: Db, scope: string, context: ApprovalRerunContext, request: ApprovalRerunRequest): ApprovalRerunAnswer {
  const run = openPage(db, scope, context, request, false);
  run.step(Number.POSITIVE_INFINITY, () => 0);
  return run.answer();
}

function openPage(db: Db, scope: string, context: ApprovalRerunContext, request: ApprovalRerunRequest, onCopy: boolean): PageRun {
  const { mode } = effectivePolicy({ approval: context.approval }, scope);
  const run = request.dryRun ? null : startRun(db, request, mode, context.now);
  const answer: ApprovalRerunAnswer = {
    scope,
    mode,
    run: onCopy ? null : run,
    dry_run: request.dryRun || onCopy,
    examined: 0,
    adopted: [],
    adopted_by: {},
    held: {},
    held_exceptions: {},
    held_without_exception: 0,
    held_patterns: {},
    held_doubt_sites: {},
    held_exception_sets: {},
    held_digit_runs: { by_trigger: {}, by_field: {} },
    digit_run_shadow: { would_free: 0, would_leave_no_exception: 0 },
    held_duplicates: noDuplicates(),
    discarded: {},
    would_discard: {},
    would_discard_unattested: {},
    discard_held: {},
    next_after: null,
  };
  const sites: SitePage = { named: new Set(), memo: new SiteMemo(), log: context.log };
  const duplicates = duplicatePage(scope, context);
  const rows = openProposals(db, request.after, null);
  const read = rows.slice(0, TRUST_RERUN_LIMIT);
  // A held proposal stays open and would come first again: the next run starts after the last one read.
  if (rows.length > TRUST_RERUN_LIMIT) answer.next_after = read[read.length - 1]?.seq ?? null;
  // A held proposal writes no classification here, so the limit and the brake are logged once per run.
  const limit: { count: number | null } = { count: null };
  const braked: { brake: { judged: number; wrong: number } | null } = { brake: null };
  // The brake is read once a page (#409 R8): it depends only on the sample items, the decisions on them and the
  // releases. A page adopts open proposals that were never decided, which no sample holds, and writes no person's
  // decision and no release, so nothing it writes can change the brake. A person's verdict or release given while the
  // page runs takes effect from the next page.
  let brake: BrakeReading | undefined;
  const notes: ResolveNotes = {
    onLimit: (count) => {
      limit.count = count;
    },
    onBrake: (held) => {
      braked.brake = held;
    },
    readBrake: () => (brake ??= brakeOf(db, context.now, context.agentEmails)),
  };
  const step = byMode(db, scope, context, notes, duplicates);
  const one = (row: (typeof read)[number]): void => {
    answer.examined += 1;
    const outcome = db.transaction(() => {
      const done = rerunOne(db, scope, row.rule_id, context, notes, step);
      if (done.ref !== null && run !== null) recordAdoption(db, run, done.adoption);
      return done;
    })();
    if (outcome.ref === null && outcome.discard !== undefined && countDiscard(answer, outcome.discard, answer.dry_run)) return;
    if (outcome.ref === null) {
      // One id each: the resolution's basis, a person's dismissal, or `not-open` for a proposal adopted earlier in the page.
      const [reason] = outcome.reasons;
      if (reason === undefined) throw new Error(`${row.rule_id} held without a reason`);
      answer.held[reason] = (answer.held[reason] ?? 0) + 1;
      if (outcome.classified !== undefined) {
        countCurrent(answer, outcome.classified.classification);
        countDoubtSites(outcome.classified, answer, sites);
        countDuplicates(db, row, outcome.classified.classification, answer.held_duplicates, duplicates);
      }
      return;
    }
    answer.adopted.push(outcome.ref);
    duplicates.adopted.add(outcome.adoption.ruleId);
    answer.adopted_by[outcome.adoption.basis] = (answer.adopted_by[outcome.adoption.basis] ?? 0) + 1;
  };
  let next = 0;
  let done = false;
  const finish = (): void => {
    done = true;
    if (limit.count !== null) context.log.info("approval-daily-limit", { scope, count: limit.count });
    if (braked.brake !== null) context.log.info("approval-brake", { scope, ...braked.brake });
    // A halt of the standing discard policy is never silent: one line a run, the answer counts it per reason.
    if (Object.keys(answer.discard_held).length > 0) context.log.warn("standing-discard-held", { scope, ...answer.discard_held });
  };
  return {
    step: (untilMs, clock) => {
      if (done) return true;
      for (const row of read.slice(next)) {
        next += 1;
        one(row);
        if (next < read.length && clock() >= untilMs) return false;
      }
      finish();
      return true;
    },
    answer: () => answer,
  };
}

/**
 * The held proposal's reasons under the current ruleset (D464): every exception and pattern id of the classification this
 * page computed, which a held proposal never stores, so its stored classification and the approval page keep the reasons
 * of the version's own classification. Ids and counts only, never text.
 */
function countCurrent(answer: ApprovalRerunAnswer, classification: Classification): void {
  if (classification.exceptions.length === 0) answer.held_without_exception += 1;
  else {
    const set = [...classification.exceptions].sort().join("+");
    answer.held_exception_sets[set] = (answer.held_exception_sets[set] ?? 0) + 1;
  }
  for (const exception of classification.exceptions) answer.held_exceptions[exception] = (answer.held_exceptions[exception] ?? 0) + 1;
  for (const pattern of new Set(classification.patterns)) answer.held_patterns[pattern] = (answer.held_patterns[pattern] ?? 0) + 1;
}

const SITED_DOUBTS: readonly string[] = [...SCRIPT_DOUBTS, "digit-run"];

/** What the sites of one page share: the code points it names (any further one counts as `other`) and the texts it read. */
interface SitePage {
  named: Set<number>;
  memo: SiteMemo;
  log: Logger;
}

/**
 * Where the held proposal's text doubts stand (D466), on the request and the source facts the counted classification
 * read (for a pair of `two-sources`, the pair's, which may be the partner's), only for the doubts it raises. A
 * measurement that decides nothing: where the sites cannot be read, each such doubt counts as `<doubt>|<kind>|unread`
 * and the page goes on, the classification untouched.
 */
function countDoubtSites(classified: ClassifiedRead, answer: ApprovalRerunAnswer, page: SitePage): void {
  const { classification, request, facts } = classified;
  const raised = new Set(classification.patterns);
  const doubts = SITED_DOUBTS.filter((doubt) => raised.has(doubt));
  if (doubts.length === 0) return;
  const kind = request.source.kind;
  const sites = facts === null ? null : readSites(classified, facts, page);
  const keys = sites === null ? doubts.map((doubt) => `${doubt}|${kind}|unread`) : siteKeys(sites, kind, raised, page.named);
  for (const key of keys) answer.held_doubt_sites[key] = (answer.held_doubt_sites[key] ?? 0) + 1;
  if (sites !== null && raised.has("digit-run")) countDigitRuns(sites, classification, answer);
}

function readSites({ classification, request }: ClassifiedRead, facts: NonNullable<ClassifiedRead["facts"]>, page: SitePage): DoubtSites | null {
  try {
    return doubtSites(request, facts, classification.sender === "external", page.memo);
  } catch (error) {
    page.log.error("doubt-sites-error", { name: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

/** Every doubt id, so that a new one cannot be missed by `heldOnlyByDigitRun`. */
const DOUBT_IDS: Record<DoubtId, true> = {
  "scan-truncated": true,
  "non-ascii-digits": true,
  "mixed-script": true,
  "combining-mark": true,
  "foreign-letter": true,
  "amount-words": true,
  "digit-run": true,
  "attachment-unreadable": true,
  "classifier-error": true,
};
const OTHER_DOUBTS: ReadonlySet<string> = new Set(Object.keys(DOUBT_IDS).filter((doubt) => doubt !== "digit-run"));

/** Whether the classification would raise no mandatory exception without `digit-run`: `uncertain` alone, and for it no other doubt nor a lost relation. */
const heldOnlyByDigitRun = (classification: Classification): boolean =>
  classification.exceptions.every((exception) => exception === "uncertain") && !classification.patterns.some((pattern) => OTHER_DOUBTS.has(pattern) || isDroppedRelations(pattern));

/**
 * The measurement of `digit-run` (D474) on the sites `countDoubtSites` read: per rule of §5.3b and per field each key once
 * a proposal, and the r18 candidate as a shadow that decides nothing. A proposal counts as freed only where every text
 * that raises `digit-run` under `r17` would raise it no more.
 */
function countDigitRuns(sites: DoubtSites, classification: Classification, answer: ApprovalRerunAnswer): void {
  const { by_trigger: byTrigger, by_field: byField } = answer.held_digit_runs;
  const texts = sites.digit.flatMap((site) => site.texts.map((text) => ({ ...text, place: site.place })));
  for (const trigger of new Set(texts.flatMap((text) => text.triggers))) byTrigger[trigger] = (byTrigger[trigger] ?? 0) + 1;
  for (const field of new Set(texts.map((text) => `${text.place}|${text.field}`))) byField[field] = (byField[field] ?? 0) + 1;
  if (texts.length === 0 || texts.some((text) => text.candidate)) return;
  answer.digit_run_shadow.would_free += 1;
  if (heldOnlyByDigitRun(classification)) answer.digit_run_shadow.would_leave_no_exception += 1;
}

/**
 * The rows of `resolve()` after the grounds (2b to 6): an open conflict, mode `manual`, a held class, a deadline, the
 * engaged sample brake and the daily limit hold the proposal; a person's dismissed ask of any version stops it for good,
 * also after a newer source version, which lifts it for the grounds only (§17.3 1a).
 */
function byMode(db: Db, scope: string, context: ApprovalRerunContext, notes: ResolveNotes, duplicates: DuplicatePage): FollowStep {
  return {
    reason: RERUN_REASON,
    otherwise: (row, classification, ground): RerunOutcome => {
      if (everDismissedByPerson(db, row.rule_id)) return { ref: null, reasons: ["ask-dismissed"] };
      const resolution = resolveWithLimit(db, classification, scope, row.rule_id, { approval: context.approval, zone: context.search.zone, now: context.now, agentEmails: context.agentEmails, ...notes, ground });
      if (resolution.outcome !== "auto") return { ref: null, reasons: [resolution.basis], ...discardHeld(db, row, classification, context, duplicates) };
      // resolve() yields auto in mode manual only with a ground, and a manual source always raises unchecked-quote.
      if (resolution.mode === "manual" || (sourceKindOf(row.source_id) ?? "manual") === "manual") throw new Error("auto outcome without a mode or a source");
      const adoption = adoptOn(db, row, classification, resolution, context, RERUN_REASON);
      return { ref: adoption.ref, adoption };
    },
  };
}

/**
 * The standing discard policy on a proposal the rows of `resolve()` held, with the proposal's own classification (D480):
 * the writer where a policy is active, which a dry run rolls back with the page; without one, measured as D481 in a real
 * run too (its reads rolled back), every hit an attestation of that hit alone would discard it by, without limit and
 * attester (review R1): a duplicate with `volume` first counts under `duplicate`, `volume` and `volume-any`, so each
 * count is the one its attestation shows. `onUnattested` hands each such proposal to the sample of
 * `approval standing-discard sample`, which reads the same predicate.
 */
function discardHeld(db: Db, row: Head, classification: Classification, context: ApprovalRerunContext, page: DuplicatePage): { discard?: RerunDiscard } {
  if (activeStandingPolicy(db) !== undefined) {
    const outcome = context.discard?.(db, row, classification, page, "rerun") ?? null;
    return outcome === null ? {} : { discard: outcome };
  }
  const hits = unattestedHits(db, row, classification, page);
  if (hits.length === 0) return {};
  context.onUnattested?.(row, classification, hits);
  return { discard: { unattested: hits } };
}

/** Each hit an attestation of that hit alone would discard `row` by, in the order of `STANDING_HITS` (review R1). */
export function unattestedHits(db: Db, row: Head, classification: Classification, page: DuplicatePage): StandingHit[] {
  const hits: StandingHit[] = [];
  if (measured(db, page, () => standingMatch(db, row, classification, ["duplicate"], page), null) !== null) hits.push("duplicate");
  // `volume-any` alone matches `volume` at any place; where it stands first, `volume` alone matches it too.
  if (classification.exceptions.includes("volume") && measured(db, page, () => standingMatch(db, row, classification, ["volume-any"], page), null) !== null) {
    if (classification.exceptions[0] === "volume") hits.push("volume");
    hits.push("volume-any");
  }
  return hits;
}

/** Counts what the policy did; true where the proposal is gone from the held ones (discarded, or would be in a dry run). */
function countDiscard(answer: ApprovalRerunAnswer, discard: RerunDiscard, dryRun: boolean): boolean {
  if ("held" in discard) {
    answer.discard_held[discard.held] = (answer.discard_held[discard.held] ?? 0) + 1;
    return false;
  }
  if ("unattested" in discard) {
    for (const hit of discard.unattested) answer.would_discard_unattested[hit] = (answer.would_discard_unattested[hit] ?? 0) + 1;
    return false;
  }
  // A dry run discards as the real one would and rolls it back with the page: it only counts.
  const counts = dryRun ? answer.would_discard : answer.discarded;
  counts[discard.discarded] = (counts[discard.discarded] ?? 0) + 1;
  return true;
}

function startRun(db: Db, request: ApprovalRerunRequest, mode: string, now: Date): number {
  const result = db
    .prepare("INSERT INTO approval_rerun (started_at, started_by, after_seq, mode, ruleset) VALUES (?, ?, ?, ?, ?)")
    .run(now.toISOString(), request.startedBy, request.after, mode, RULESET);
  return Number(result.lastInsertRowid);
}

/** The confirmed version `adopt()` wrote on the copy and its decision. */
function recordAdoption(db: Db, run: number, adoption: StepAdoption): void {
  const decision = db.prepare("SELECT id, new_version FROM decision WHERE rule_id = ? AND version = ? AND origin = 'auto' AND kind = 'confirm'").get(adoption.ruleId, adoption.decided) as
    | { id: number; new_version: number }
    | undefined;
  if (decision === undefined) throw new Error(`adoption of ${adoption.ruleId}@${String(adoption.decided)} has no decision`);
  db.prepare("INSERT INTO approval_rerun_adoption (run_id, rule_id, version, decision_id) VALUES (?, ?, ?, ?)").run(run, adoption.ruleId, decision.new_version, decision.id);
}
