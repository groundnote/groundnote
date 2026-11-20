import type { Db } from "../db/connection.js";
import { ruleRef } from "../domain/ids.js";
import { tombstoneOf } from "../domain/redacted.js";

/*
 * The read side of the weekly sample (D458): verdicts and the brake, read by every resolution that reaches row 4b and by
 * the weekly list. Writes nothing; the draw and the release live in `src/decision/policy/sample.ts`, which only the ops wiring reaches.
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
  /** When the verdict was given; null while open. */
  judged_at: string | null;
}

/**
 * The first decision on the rule after the draw. A person's (`decided_by person:*`, E-029: a spoken yes counts when it
 * decides through `attest()`/`retract()` with a person grant): `review`/`confirm` is right, `revoke`/`retract` wrong. Any
 * other decision, a service grant's retract, a newer version or a redaction withdraws the item; nothing is open.
 */
function verdictOf(db: Db, row: { rule_id: string; version: number; decision_id: number; drawn_at: string }): { verdict: SampleVerdict; at: string | null } {
  const first = db
    .prepare("SELECT kind, decided_by GLOB 'person:*' AS person, decided_at FROM decision WHERE rule_id = ? AND id > ? AND decided_at >= ? ORDER BY id LIMIT 1")
    .get(row.rule_id, row.decision_id, row.drawn_at) as { kind: string; person: number; decided_at: string } | undefined;
  if (first !== undefined) {
    if (first.person === 1 && (first.kind === "review" || first.kind === "confirm")) return { verdict: "right", at: first.decided_at };
    if (first.person === 1 && (first.kind === "revoke" || first.kind === "retract")) return { verdict: "wrong", at: first.decided_at };
    return { verdict: "withdrawn", at: first.decided_at };
  }
  if (tombstoneOf(db, ruleRef(row.rule_id)) !== undefined) return { verdict: "withdrawn", at: null };
  const current = db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(row.rule_id) as number | undefined;
  return current === row.version ? { verdict: "open", at: null } : { verdict: "withdrawn", at: null };
}

/** The items of the samples drawn since `since`, newest sample first, with their verdicts. */
export function sampledSince(db: Db, since: Date): SampledRow[] {
  const rows = db
    .prepare(
      `SELECT i.rule_id, i.version, i.decision_id, s.week, s.drawn_at, d.decided_at AS adopted_at, c.trust AS ground
         FROM auto_sample_item i JOIN auto_sample s ON s.id = i.sample_id JOIN decision d ON d.id = i.decision_id
         LEFT JOIN classification c ON c.id = d.classification_id
        WHERE s.drawn_at >= ? ORDER BY s.id DESC, i.rule_id`,
    )
    .all(since.toISOString()) as Omit<SampledRow, "verdict" | "judged_at">[];
  return rows.map((row) => {
    const { verdict, at } = verdictOf(db, row);
    return { ...row, verdict, judged_at: at };
  });
}

export interface BrakeReading {
  engaged: boolean;
  judged: number;
  wrong: number;
  wrong_by_ground: number;
  /** The newest `wrong` verdict of an adoption by `policy`, which a release must be newer than. */
  newest_wrong_at: string | null;
}

/**
 * The brake of a scope file now (row 4b): read on every resolution that would adopt by mode or class. Trust grounds are
 * not braked; their wrong items are counted apart. A release lifts it until the next wrong verdict.
 */
export function brakeOf(db: Db, now: Date): BrakeReading {
  const items = sampledSince(db, new Date(now.getTime() - SAMPLE_BRAKE.window_days * MS_PER_DAY));
  const policy = items.filter((item) => item.ground === null);
  const judged = policy.filter((item) => item.verdict === "right" || item.verdict === "wrong").length;
  const wrongs = policy.filter((item) => item.verdict === "wrong");
  const wrong = wrongs.length;
  const wrong_by_ground = items.filter((item) => item.ground !== null && item.verdict === "wrong").length;
  const newest_wrong_at = wrongs.map((item) => item.judged_at ?? "").sort().at(-1) ?? null;
  const tripped = judged >= SAMPLE_BRAKE.min_judged && wrong > judged * SAMPLE_BRAKE.wrong_share;
  if (!tripped || newest_wrong_at === null) return { engaged: false, judged, wrong, wrong_by_ground, newest_wrong_at };
  const released = db.prepare("SELECT 1 FROM sample_brake_release WHERE released_at > ? LIMIT 1").get(newest_wrong_at) !== undefined;
  return { engaged: !released, judged, wrong, wrong_by_ground, newest_wrong_at };
}


/** Days a drawn item may stay open before `doctor` warns (`approval-sample`); silence never brakes (#404 question 5). */
export const SAMPLE_OPEN_WARN_DAYS = 14;

/** What `doctor` reads of a scope file through the ops status: items open too long and the brake. */
export function sampleFacts(db: Db, now: Date): { open_overdue: number; brake: { engaged: boolean; judged: number; wrong: number } } {
  const before = new Date(now.getTime() - SAMPLE_OPEN_WARN_DAYS * MS_PER_DAY).toISOString();
  const open_overdue = sampledSince(db, new Date(0)).filter((item) => item.verdict === "open" && item.drawn_at < before).length;
  const { engaged, judged, wrong } = brakeOf(db, now);
  return { open_overdue, brake: { engaged, judged, wrong } };
}

/** The answer of `releaseBrake` (`src/decision/policy/sample.ts`), read by the ops route. */
export type ReleaseOutcome = { ok: true; released_at: string } | { ok: false; status: 409; code: "brake-not-engaged" } | { ok: false; status: 422; code: "secret-detected" };
