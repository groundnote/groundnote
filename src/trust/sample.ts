import type Database from "better-sqlite3";
import type { Db } from "../db/connection.js";
import { ruleRef } from "../domain/ids.js";

/*
 * The read side of the weekly sample (D458): verdicts and the brake, read by every resolution that reaches row 4b and by
 * the weekly list. Writes nothing; the draw and the release live in `src/decision/policy/sample.ts`, which only the ops
 * wiring reaches.
 */

/**
 * The brake of the weekly sample (docs/approval-modes.md §2 row 4b, D458): over the items of the samples drawn in the
 * last `window_days` whose adoption had basis `policy`, at least `min_judged` judged and more than `wrong_share` of them
 * wrong. Constants in code, not config: a brake an operator can loosen in a file is no brake (M4).
 */
export const SAMPLE_BRAKE = { window_days: 28, min_judged: 5, wrong_share: 0.2 } as const;

/** A sample item's verdict, read from the decisions after the draw, never stored (architecture.md §17.1 invariant 1). */
export type SampleVerdict = "open" | "right" | "wrong" | "withdrawn";

export const MS_PER_DAY = 86_400_000;

export interface SampledRow {
  rule_id: string;
  version: number;
  decision_id: number;
  week: string;
  drawn_at: string;
  adopted_at: string;
  /** The ground of the adoption (`classification.trust`), null for an adoption by mode or class (basis `policy`). */
  ground: string | null;
  verdict: SampleVerdict;
  /** When the verdict was given; null while open or withdrawn without a decision. */
  judged_at: string | null;
}

/**
 * Whether a version after the adopted one, up to `upTo` (null: every one), is no longer the adopted statement: not
 * `confirmed`, or another kind, statement, quote, source, details or validity. A copy that changes only the speaker (a
 * source refresh, feeders.md §13.2) keeps the statement, so the sample does not lose it (#409 S2).
 */
const CHANGED_AFTER = `SELECT 1 FROM rule_version v JOIN rule_version a ON a.rule_id = v.rule_id AND a.version = @adopted
  WHERE v.rule_id = @rule AND v.version > a.version AND (@upTo IS NULL OR v.version <= @upTo)
    AND NOT (v.status = 'confirmed' AND v.kind IS a.kind AND v.statement IS a.statement AND v.quote IS a.quote
      AND v.source_id IS a.source_id AND v.details IS a.details AND v.valid_from IS a.valid_from AND v.valid_until IS a.valid_until)
  LIMIT 1`;

/** Whether the adopted statement of `ruleId` at `adopted` changed or left `confirmed` after it, up to `upTo`. */
export function adoptedStatementChanged(db: Db, ruleId: string, adopted: number, upTo: number | null): boolean {
  return db.prepare(CHANGED_AFTER).get({ rule: ruleId, adopted, upTo }) !== undefined;
}

type Statement = Database.Statement;

/** The first decision on a rule after the adoption drawn and after the draw; `decision_rule_id` (scope 0067) serves it. */
export const FIRST_DECISION_AFTER = `SELECT kind, version, decided_by GLOB 'person:*' AS person, decided_by_identity AS identity, decided_at FROM decision
  WHERE rule_id = ? AND id > ? AND decided_at >= ? ORDER BY id LIMIT 1`;

/** The statements a verdict reads, prepared once per call over many items (#409 R8). */
interface VerdictReads {
  first: Statement;
  changed: Statement;
  redacted: Statement;
  agentEmails: ReadonlySet<string>;
}

function verdictReads(db: Db, agentEmails: ReadonlySet<string>): VerdictReads {
  return {
    first: db.prepare(FIRST_DECISION_AFTER),
    changed: db.prepare(CHANGED_AFTER),
    redacted: db.prepare("SELECT 1 FROM redaction WHERE target = ?"),
    agentEmails,
  };
}

/**
 * The first decision on the rule after the draw. A person's (`decided_by person:*`, not an e-mail of `access.agent_emails`,
 * D431; E-029: a spoken yes counts when it decides through `attest()`/`retract()` with a person grant) on the adopted
 * statement: `review`/`confirm` is right, `revoke`/`retract` wrong. A verdict once given stays, also after a later
 * redaction or demotion of the rule (#409 R9): the brake it engaged holds until a person releases it. Without a verdict, a
 * decision on a changed or demoted version, any other decision, a service grant's retract, a changed statement or a
 * redaction withdraws the item; nothing is open.
 */
function verdictOf(reads: VerdictReads, row: { rule_id: string; version: number; decision_id: number; drawn_at: string }): { verdict: SampleVerdict; at: string | null } {
  const first = reads.first.get(row.rule_id, row.decision_id, row.drawn_at) as { kind: string; version: number; person: number; identity: string | null; decided_at: string } | undefined;
  if (first !== undefined) {
    const person = first.person === 1 && (first.identity === null || !reads.agentEmails.has(first.identity.toLowerCase()));
    const changedBefore = reads.changed.get({ rule: row.rule_id, adopted: row.version, upTo: first.version }) !== undefined;
    if (!person || changedBefore) return { verdict: "withdrawn", at: first.decided_at };
    if (first.kind === "review" || first.kind === "confirm") return { verdict: "right", at: first.decided_at };
    if (first.kind === "revoke" || first.kind === "retract") return { verdict: "wrong", at: first.decided_at };
    return { verdict: "withdrawn", at: first.decided_at };
  }
  if (reads.redacted.get(ruleRef(row.rule_id)) !== undefined) return { verdict: "withdrawn", at: null };
  const changed = reads.changed.get({ rule: row.rule_id, adopted: row.version, upTo: null }) !== undefined;
  return changed ? { verdict: "withdrawn", at: null } : { verdict: "open", at: null };
}

/** The verdict of one sampled item as the brake reads it; the sample judge asks it right before each of its calls (D479). */
export function sampleVerdictOf(db: Db, item: { rule_id: string; version: number; decision_id: number; drawn_at: string }, agentEmails: ReadonlySet<string>): SampleVerdict {
  return verdictOf(verdictReads(db, agentEmails), item).verdict;
}

const SAMPLED = `SELECT i.rule_id, i.version, i.decision_id, s.week, s.drawn_at, d.decided_at AS adopted_at, c.trust AS ground
  FROM auto_sample_item i JOIN auto_sample s ON s.id = i.sample_id JOIN decision d ON d.id = i.decision_id
  LEFT JOIN classification c ON c.id = d.classification_id`;

function withVerdicts(db: Db, rows: Omit<SampledRow, "verdict" | "judged_at">[], agentEmails: ReadonlySet<string>): SampledRow[] {
  const reads = verdictReads(db, agentEmails);
  return rows.map((row) => {
    const { verdict, at } = verdictOf(reads, row);
    return { ...row, verdict, judged_at: at };
  });
}

/** The items of the samples drawn since `since`, newest sample first, with their verdicts. */
export function sampledSince(db: Db, since: Date, agentEmails: ReadonlySet<string>): SampledRow[] {
  const rows = db.prepare(`${SAMPLED} WHERE s.drawn_at >= ? ORDER BY s.id DESC, i.rule_id`).all(since.toISOString()) as Omit<SampledRow, "verdict" | "judged_at">[];
  return withVerdicts(db, rows, agentEmails);
}

/** The items of every sample still open, however old, newest sample first: no decision on the rule since the draw. */
export function openSampled(db: Db, agentEmails: ReadonlySet<string>): SampledRow[] {
  const rows = db
    .prepare(`${SAMPLED} WHERE NOT EXISTS (SELECT 1 FROM decision n WHERE n.rule_id = i.rule_id AND n.id > i.decision_id AND n.decided_at >= s.drawn_at) ORDER BY s.id DESC, i.rule_id`)
    .all() as Omit<SampledRow, "verdict" | "judged_at">[];
  return withVerdicts(db, rows, agentEmails).filter((row) => row.verdict === "open");
}

export interface BrakeReading {
  engaged: boolean;
  /** Judged and wrong items by `policy`: when engaged as at the moment it engaged, else in the window ending now. */
  judged: number;
  wrong: number;
  wrong_by_ground: number;
  /** The verdict that engaged the brake, which a release must be newer than; null while not engaged. */
  engaged_at: string | null;
}

interface Judged {
  drawn_at: string;
  judged_at: string;
  wrong: boolean;
}

const tripped = (judged: number, wrong: number): boolean => judged >= SAMPLE_BRAKE.min_judged && wrong > judged * SAMPLE_BRAKE.wrong_share;
const windowStart = (at: string): string => new Date(Date.parse(at) - SAMPLE_BRAKE.window_days * MS_PER_DAY).toISOString();

/**
 * The first verdict after `released` at which the brake engages, in one pass over the verdicts in time order (#409 R8):
 * an item enters the window with its verdict and leaves it once it was drawn more than 28 days before, each once, so
 * the pass is linear after the two sorts. At each verdict time the condition is read before and after the verdicts of
 * that instant; it engages where it holds after them and a verdict was wrong or it did not hold before.
 */
function firstTrip(items: readonly Judged[], released: string | null): { at: string; judged: number; wrong: number } | null {
  const byJudged = [...items].sort((a, b) => a.judged_at.localeCompare(b.judged_at));
  const byDrawn = [...items].sort((a, b) => a.drawn_at.localeCompare(b.drawn_at));
  const state = new Map<Judged, "in" | "out">();
  let judged = 0;
  let wrong = 0;
  let leave = 0;
  for (let i = 0; i < byJudged.length; ) {
    const at = byJudged[i]?.judged_at ?? "";
    const from = windowStart(at);
    for (; leave < byDrawn.length && (byDrawn[leave]?.drawn_at ?? "") < from; leave++) {
      const old = byDrawn[leave];
      if (old === undefined) break;
      if (state.get(old) === "in") {
        judged -= 1;
        if (old.wrong) wrong -= 1;
      }
      state.set(old, "out");
    }
    const before = tripped(judged, wrong);
    let anyWrong = false;
    for (; i < byJudged.length && byJudged[i]?.judged_at === at; i++) {
      const item = byJudged[i];
      if (item === undefined || state.get(item) === "out") continue;
      state.set(item, "in");
      judged += 1;
      if (item.wrong) {
        wrong += 1;
        anyWrong = true;
      }
    }
    if ((released === null || at > released) && tripped(judged, wrong) && (anyWrong || !before)) return { at, judged, wrong };
  }
  return null;
}

/**
 * The brake of a scope file now (row 4b): read on every resolution that would adopt by mode or class. It engages at a
 * verdict after which, over the items drawn in the 28 days before, at least 5 are judged and more than 20 % wrong: a
 * wrong verdict, or the verdict that first meets the condition. Once engaged it holds until a person releases it, also
 * when the wrong items leave the window (#409 R2); a release lifts it until it engages again. Trust grounds are not
 * braked; their wrong items are counted apart.
 */
export function brakeOf(db: Db, now: Date, agentEmails: ReadonlySet<string>): BrakeReading {
  const released = db.prepare("SELECT max(released_at) FROM sample_brake_release").pluck().get() as string | null;
  const since = released === null ? new Date(0) : new Date(Date.parse(windowStart(released)));
  const items = sampledSince(db, since, agentEmails);
  const judgedItems: Judged[] = items
    .filter((item) => item.ground === null && (item.verdict === "right" || item.verdict === "wrong") && item.judged_at !== null)
    .map((item) => ({ drawn_at: item.drawn_at, judged_at: item.judged_at ?? "", wrong: item.verdict === "wrong" }));
  const from = windowStart(now.toISOString());
  const wrong_by_ground = items.filter((item) => item.ground !== null && item.verdict === "wrong" && item.drawn_at >= from).length;
  const trip = firstTrip(judgedItems, released);
  if (trip !== null) return { engaged: true, judged: trip.judged, wrong: trip.wrong, wrong_by_ground, engaged_at: trip.at };
  const current = judgedItems.filter((item) => item.drawn_at >= from && item.judged_at <= now.toISOString());
  return { engaged: false, judged: current.length, wrong: current.filter((item) => item.wrong).length, wrong_by_ground, engaged_at: null };
}

/** Days a drawn item may stay open before `doctor` warns (`approval-sample`); silence never brakes (#404 question 5). */
export const SAMPLE_OPEN_WARN_DAYS = 14;

/**
 * What `doctor` reads of a scope file through the ops status: open items drawn longer than 14 days ago, the same items
 * the requests page lists (#409 R1), and the brake.
 */
export function sampleFacts(db: Db, now: Date, agentEmails: ReadonlySet<string>): { open_overdue: number; brake: { engaged: boolean; judged: number; wrong: number } } {
  const before = new Date(now.getTime() - SAMPLE_OPEN_WARN_DAYS * MS_PER_DAY).toISOString();
  const open_overdue = openSampled(db, agentEmails).filter((item) => item.drawn_at < before).length;
  const { engaged, judged, wrong } = brakeOf(db, now, agentEmails);
  return { open_overdue, brake: { engaged, judged, wrong } };
}

/** Who releases the brake: a person grant, named by its id and verified e-mail, never an agent application's (D431). */
export interface BrakeReleaser {
  grantId: string;
  identity: string;
  /** `access.agent_emails`: such an e-mail never releases, whatever its grant. */
  agentEmails: ReadonlySet<string>;
}

/** The answer of `releaseBrake` (`src/decision/policy/sample.ts`), read by the ops route. */
export type ReleaseOutcome =
  | { ok: true; released_at: string; judged: number; wrong: number }
  | { ok: false; status: 403; code: "not-a-person" }
  | { ok: false; status: 409; code: "brake-not-engaged" }
  | { ok: false; status: 422; code: "secret-detected" };
