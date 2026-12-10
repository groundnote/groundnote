import { z } from "zod";
import type { Db } from "../db/connection.js";
import { dayBoundsInZone, dayInZone, todayIn } from "../domain/time.js";

/*
 * Reading the standing discard policy of one scope file (docs/approval-modes.md §17.8, D480, E-046): for the guards on
 * the automatic ways, the shared daily limit, the ops status, `doctor` and the approval page (S5). Read only; the writer is `src/decision/standing-discard.ts`, which no
 * person channel calls yet (S6 attests).
 */

/** What a standing policy discards: a duplicate of an original that still stands, or a proposal held first by `volume`. */
export const STANDING_HITS = ["duplicate", "volume"] as const;
export type StandingHit = (typeof STANDING_HITS)[number];

/**
 * Why a match stayed held: the scope's daily limit, the attesting person's grant no longer active, or a trigger of the
 * writing transaction refused it (the matcher and the database disagree: an original gone, a kept original, a revoked
 * policy, a person's say). The rerun's answer and the matcher read this one list.
 */
export const STANDING_HOLDS = ["daily-limit", "attester-inactive", "refused"] as const;
export type StandingHold = (typeof STANDING_HOLDS)[number];

/**
 * Rejections by every discard policy of one scope file per zone day, set-bound (D465) and standing together. 1000 is the
 * limit of D465: a standing policy discards each new proposal once, so a day's intake stays far below it; only the first
 * day after the attestation meets the backlog (production 24.11.2026: about 2200 in one scope), which it clears over three
 * days instead of at once, so a classifier fault that turned everything into a duplicate costs at most one day's limit.
 */
export const DISCARD_DAILY_LIMIT = 1000;

const PolicyId = z.number().int().positive();

export const StandingDiscardState = z
  .object({
    id: PolicyId,
    state: z.enum(["active", "revoked"]),
    hits: z.array(z.enum(STANDING_HITS)),
    attested_by: z.string(),
    attested_by_identity: z.string(),
    attested_at: z.iso.datetime(),
    revoked_at: z.iso.datetime().nullable(),
    /** Per hit, the proposals the policy discarded so far. */
    discarded: z.partialRecord(z.enum(STANDING_HITS), z.number().int().positive()),
  })
  .strict();
export type StandingDiscardState = z.infer<typeof StandingDiscardState>;

interface PolicyRow {
  id: number;
  hits: string;
  attested_by: string;
  attested_by_identity: string;
  attested_at: string;
  revoked_at: string | null;
}

function stateOf(db: Db, row: PolicyRow): StandingDiscardState {
  const counts = db.prepare("SELECT hit, count(*) AS n FROM standing_discard_rejection WHERE policy_id = ? GROUP BY hit").all(row.id) as { hit: StandingHit; n: number }[];
  return {
    id: row.id,
    state: row.revoked_at === null ? "active" : "revoked",
    hits: row.hits.split("+") as StandingHit[],
    attested_by: row.attested_by,
    attested_by_identity: row.attested_by_identity,
    attested_at: row.attested_at,
    revoked_at: row.revoked_at,
    discarded: Object.fromEntries(counts.map((c) => [c.hit, c.n])),
  };
}

const SELECT = "SELECT p.*, v.revoked_at FROM standing_discard_policy p LEFT JOIN standing_discard_revocation v ON v.policy_id = p.id";

/** Every standing policy of the scope file, oldest first. */
export function standingPolicies(db: Db): StandingDiscardState[] {
  return (db.prepare(`${SELECT} ORDER BY p.id`).all() as PolicyRow[]).map((row) => stateOf(db, row));
}

/** The one standing policy not revoked, read anew at each discard: a revocation stops the next one. */
export function activeStandingPolicy(db: Db): StandingDiscardState | undefined {
  const row = db.prepare(`${SELECT} WHERE v.revoked_at IS NULL`).get() as PolicyRow | undefined;
  return row === undefined ? undefined : stateOf(db, row);
}

/**
 * Proposals were rejected behind this one, or behind one it took the place of: it carries their statement (D480), so no
 * policy rejects it, it does not expire and no newer source version retires it without a successor.
 *
 * Membership of the view `discard_original`, walked back from `ruleId` along `proposal_replaced` (index of scope 0073)
 * instead of reading the view, which builds the closure of the whole journal at each call: 1.3 ms a call at 3000
 * rejections and 14 ms at 30000, so up to 8 s for one rerun page; walked back 0.002 ms (D480, S3).
 */
export function isDiscardOriginal(db: Db, ruleId: string): boolean {
  return (
    db
      .prepare(
        `WITH RECURSIVE back(id) AS (VALUES (?) UNION SELECT x.rule_id FROM proposal_replaced x JOIN back b ON x.by_rule_id = b.id)
         SELECT 1 FROM back b WHERE EXISTS (SELECT 1 FROM standing_discard_rejection j WHERE j.original_rule_id = b.id) LIMIT 1`,
      )
      .get(ruleId) !== undefined
  );
}

/** An original nothing holds any more (a person rejected, revoked or erased it), and what was rejected behind it. */
export interface FallenOriginal {
  original: string;
  rejected: string[];
}

/** For `doctor` and the approval page: ids only. Nothing is brought back by itself. */
export function fallenOriginals(db: Db): FallenOriginal[] {
  const rows = db.prepare("SELECT original_rule_id AS original, rule_id FROM standing_discard_rejection WHERE original_rule_id IS NOT NULL ORDER BY decision_id").all() as { original: string; rule_id: string }[];
  const behind = new Map<string, string[]>();
  for (const row of rows) {
    const group = behind.get(row.original);
    if (group === undefined) behind.set(row.original, [row.rule_id]);
    else group.push(row.rule_id);
  }
  const held = db.prepare(
    `WITH RECURSIVE holder(id) AS (VALUES (?) UNION SELECT x.by_rule_id FROM proposal_replaced x JOIN holder h ON x.rule_id = h.id WHERE x.by_rule_id IS NOT NULL)
     SELECT 1 FROM holder h JOIN current_version o ON o.rule_id = h.id
      WHERE NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || o.rule_id)
        AND (o.status = 'confirmed' OR EXISTS (SELECT 1 FROM open_proposal q WHERE q.rule_id = o.rule_id)) LIMIT 1`,
  );
  return [...behind].map(([original, rejected]) => ({ original, rejected })).filter(({ original }) => held.get(original) === undefined).filter(({ original }) => !behindStanding(db, original, held));
}

/** A fallen original that was itself rejected behind another one that stands: the statement is held there. */
function behindStanding(db: Db, original: string, held: ReturnType<Db["prepare"]>): boolean {
  const next = db.prepare("SELECT original_rule_id FROM standing_discard_rejection WHERE rule_id = ? AND original_rule_id IS NOT NULL").pluck();
  const seen = new Set<string>();
  for (let at = next.get(original) as string | undefined; at !== undefined && !seen.has(at); at = next.get(at) as string | undefined) {
    if (held.get(at) !== undefined) return true;
    seen.add(at);
  }
  return false;
}

/** Rejections by every discard policy of this scope file in the zone day of `now` (see {@link DISCARD_DAILY_LIMIT}). */
export function discardRejectionsToday(db: Db, zone: string, now: Date): number {
  const { start, end } = dayBoundsInZone(todayIn(zone, now), zone);
  const [from, to] = [start.toISOString(), end.toISOString()];
  const setBound = db.prepare("SELECT count(*) FROM discard_policy_run r JOIN discard_policy_rejection j ON j.run_id = r.id WHERE r.started_at >= ? AND r.started_at < ?").pluck().get(from, to) as number;
  const standing = db.prepare("SELECT count(*) FROM standing_discard_rejection WHERE discarded_at >= ? AND discarded_at < ?").pluck().get(from, to) as number;
  return setBound + standing;
}

/** Days of the zone that `standing_discards.by_day` of the ops status and the approval page show, today last. */
export const STANDING_DAYS = 7;

/** One zone day and per hit what the standing policies rejected on it; a hit without a rejection is absent. */
export interface StandingDay {
  day: string;
  discarded: Partial<Record<StandingHit, number>>;
}

/**
 * Per policy, the last {@link STANDING_DAYS} zone days up to the day of `now`, oldest first, each day present. Read from
 * `discarded_at`, which scope 0073 binds to the decision's time, and counted by the day of the zone as the daily limit
 * counts ({@link discardRejectionsToday}), so a day of 23 or 25 hours counts as one.
 */
export function standingDiscardsByDay(db: Db, zone: string, now: Date): Map<number, StandingDay[]> {
  const days: string[] = [];
  for (let at = todayIn(zone, now); days.length < STANDING_DAYS; at = dayBefore(at)) days.unshift(at);
  const [first, last] = [days[0] ?? "", days.at(-1) ?? ""];
  const rows = db
    .prepare("SELECT policy_id, hit, discarded_at FROM standing_discard_rejection WHERE discarded_at >= ? AND discarded_at < ?")
    .all(dayBoundsInZone(first, zone).start.toISOString(), dayBoundsInZone(last, zone).end.toISOString()) as { policy_id: number; hit: StandingHit; discarded_at: string }[];
  const byPolicy = new Map<number, StandingDay[]>();
  for (const policy of db.prepare("SELECT id FROM standing_discard_policy ORDER BY id").pluck().all() as number[]) {
    byPolicy.set(policy, days.map((day) => ({ day, discarded: {} })));
  }
  for (const row of rows) {
    const day = byPolicy.get(row.policy_id)?.find((d) => d.day === dayInZone(new Date(row.discarded_at), zone));
    if (day !== undefined) day.discarded[row.hit] = (day.discarded[row.hit] ?? 0) + 1;
  }
  return byPolicy;
}

/** The calendar day before `day`; days are `YYYY-MM-DD`, so the step is in UTC and needs no zone. */
function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Rejections behind the originals that fell ({@link fallenOriginals}): what `doctor` warns about. */
export function rejectedBehindFallen(db: Db): number {
  return fallenOriginals(db).reduce((sum, f) => sum + f.rejected.length, 0);
}
