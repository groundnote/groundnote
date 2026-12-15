import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db/connection.js";
import { dayBoundsInZone, todayIn } from "../domain/time.js";

/*
 * Reading the standing discard policy of one scope file (docs/approval-modes.md §17.8, D480, E-046): for the guards on
 * the automatic ways, the shared daily limit, the ops status, `doctor` and the approval page (S5), and the bodies of the
 * person's attestation and revocation (S6). Read only; the writer is `src/decision/standing-discard.ts`.
 */

/**
 * What a standing policy discards: a duplicate of an original that still stands, a proposal held first by `volume`, or,
 * attested apart (`volume-any`, E-083, migration 0077), one held by `volume` wherever it stands among its exceptions.
 * `volume` and `volume-any` exclude each other.
 */
export const STANDING_HITS = ["duplicate", "volume", "volume-any"] as const;
export type StandingHit = (typeof STANDING_HITS)[number];

/** The hit a rejection's reserved reason and journal row name (scope 0072): `volume-any` rejects as `volume`. */
export type JournalHit = "duplicate" | "volume";

/** The hit a journal row counts under for its policy: `volume` of a policy attested for `volume-any` is that hit. */
export function policyHit(hit: JournalHit, volumeAnywhere: boolean): StandingHit {
  return hit === "volume" && volumeAnywhere ? "volume-any" : hit;
}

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

/** The answer of `GET /ops/approval/:scope/standing-discard`: every standing policy of the scope, oldest first. */
export const StandingDiscardList = z.object({ scope: z.string(), policies: z.array(StandingDiscardState) }).strict();
export type StandingDiscardList = z.infer<typeof StandingDiscardList>;

/**
 * The body of `POST /ops/approval/:scope/standing-discard/attest`: the person's grant, the scope typed again and the hits.
 * An empty `hits` passes here so the writer answers it as `400 no-hits`.
 */
export const StandingAttestRequest = z.object({ as: z.email(), scope: z.string().max(64), hits: z.array(z.enum(STANDING_HITS)).max(STANDING_HITS.length) }).strict();

/** The body of `POST /ops/approval/:scope/standing-discard/:id/revoke`. */
export const StandingRevokeRequest = z.object({ as: z.email() }).strict();

/**
 * What the approval page shows before an attestation (Q2 of docs/proposals/standing-discard-step2.md): per hit what the
 * dry run of the approval rerun would discard now, read over at most `DISCARD_COUNT_MAX` open proposals as the
 * set-bound policy's count (#432 R3); `capped` where more remain unread, so each count is a lower bound.
 */
export interface StandingCount {
  hits: Partial<Record<StandingHit, number>>;
  examined: number;
  capped: boolean;
}

/**
 * The count of {@link StandingCount}, handed to the approval page by `src/main.ts`, which alone reaches the approval rerun
 * (AT2c); asynchronous, so the event loop turns before each step of the rerun (P-13386, D499). It runs as a job of the
 * page (D498): `path` is the live scope file it copies at the start, `open` hands its handle anew before each step
 * (undefined once it is gone), `signal` stops it before the next step and `onPage` hears how many open proposals were read
 * so far `of` how many it will read at most.
 */
export type StandingDryRun = (open: () => Db | undefined, path: string, scope: string, run: { signal: AbortSignal; onPage: (examined: number, of: number) => void }) => Promise<StandingCount>;

/**
 * A dry run that ended before its last page for a reason of the scope, not of the code (D498): `scope-closed` once the
 * scope file is gone, `already-active` once a standing policy became active, which the dry run would only count past.
 */
export class StandingRunEnded extends Error {
  constructor(readonly code: "scope-closed" | "already-active") {
    super(code);
    this.name = code;
  }
}

/**
 * Candidates a count reads at most: a broader policy is refused, so a person never attests a count nobody computed.
 * Here and not in `src/decision/policy/discard-match.ts`, because the CLI stops the sample's pages at it and must not
 * reach the decision path (AT6).
 */
export const DISCARD_COUNT_MAX = 5000;

/** Proposals one sample names at most. */
export const SAMPLE_MAX = 100;

/** Proposals one sample names without `limit`. */
export const SAMPLE_DEFAULT = 30;

/**
 * The body of `POST /ops/approval/:scope/standing-discard/sample` (E-083, A-9955): the hit, how many, the seed of the
 * draw and the page to read after (`next_after` of the page before, 0 for the first); without a seed the service draws
 * one for the first page and names it. A later page without the seed is refused: a seed drawn anew per page would
 * mix the smallest keys of different draws.
 */
export const StandingSampleRequest = z
  .object({
    hit: z.enum(STANDING_HITS),
    limit: z.number().int().min(1).max(SAMPLE_MAX).default(SAMPLE_DEFAULT),
    seed: z.number().int().min(0).max(0xffffffff).optional(),
    after: z.number().int().nonnegative().default(0),
  })
  .strict()
  .refine((request) => request.after === 0 || request.seed !== undefined, { error: "a page after the first needs the seed the first named", path: ["seed"] });
export type StandingSampleRequest = z.infer<typeof StandingSampleRequest>;

/** One proposal of a sample: what an agent reads to judge the hit, and where `volume` stands among its exceptions. */
export const StandingSampleItem = z
  .object({ rule_id: z.string(), source_id: z.string(), statement: z.string(), exceptions: z.array(z.string()), volume_at: z.number().int().nonnegative().nullable() })
  .strict();
export type StandingSampleItem = z.infer<typeof StandingSampleItem>;

/**
 * One page of the sample (A-9955): of the open proposals one page of the dry run read (`examined`), those an attestation
 * of `hit` would discard now (`matched`), of them the `limit` with the smallest {@link sampleKey}, smallest first, and
 * where the next page starts (`next_after`, null after the last). One page per call, so the memory and the time of a
 * call do not grow with the stock; the CLI asks page after page and keeps the smallest keys of all.
 */
export const StandingSamplePage = z
  .object({
    scope: z.string(),
    hit: z.enum(STANDING_HITS),
    seed: z.number().int().nonnegative(),
    examined: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    sample: z.array(StandingSampleItem),
    next_after: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type StandingSamplePage = z.infer<typeof StandingSamplePage>;

/** The key of the bottom-k draw: sha256 of seed and rule id, so the draw of a seed does not depend on the page bounds. */
export function sampleKey(seed: number, ruleId: string): string {
  return createHash("sha256").update(`${String(seed)}:${ruleId}`).digest("hex");
}

/** The `limit` items with the smallest {@link sampleKey}, smallest first: the draw of one page and of all pages alike. */
export function bottomK(items: readonly StandingSampleItem[], seed: number, limit: number): StandingSampleItem[] {
  return items
    .map((item) => ({ item, key: sampleKey(seed, item.rule_id) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, limit)
    .map((entry) => entry.item);
}

/**
 * The answer of the sample as the CLI puts it together from the pages: of the open proposals the dry run read
 * (`examined`, at most `DISCARD_COUNT_MAX`; `capped` where more remain unread), those an attestation of `hit` would
 * discard now (`matched`, the population drawn from), and `limit` of them drawn evenly with `seed`. Reads only, as the
 * dry run.
 */
export const StandingSampleAnswer = z
  .object({ scope: z.string(), hit: z.enum(STANDING_HITS), seed: z.number().int().nonnegative(), examined: z.number().int().nonnegative(), capped: z.boolean(), matched: z.number().int().nonnegative(), sample: z.array(StandingSampleItem) })
  .strict();
export type StandingSampleAnswer = z.infer<typeof StandingSampleAnswer>;

interface PolicyRow {
  id: number;
  hits: string;
  attested_by: string;
  attested_by_identity: string;
  attested_at: string;
  revoked_at: string | null;
  volume_anywhere: number;
}

function stateOf(db: Db, row: PolicyRow): StandingDiscardState {
  const counts = db.prepare("SELECT hit, count(*) AS n FROM standing_discard_rejection WHERE policy_id = ? GROUP BY hit").all(row.id) as { hit: JournalHit; n: number }[];
  const anywhere = row.volume_anywhere === 1;
  return {
    id: row.id,
    state: row.revoked_at === null ? "active" : "revoked",
    hits: (row.hits.split("+") as JournalHit[]).map((hit) => policyHit(hit, anywhere)),
    attested_by: row.attested_by,
    attested_by_identity: row.attested_by_identity,
    attested_at: row.attested_at,
    revoked_at: row.revoked_at,
    discarded: Object.fromEntries(counts.map((c) => [policyHit(c.hit, anywhere), c.n])),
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

/** Fallen originals on one page of `/approval/discard-policies`. */
export const FALLEN_PAGE = 50;

/**
 * Fallen originals counted at most for the page, shown as „at least“ at the cap (Q2 of
 * docs/proposals/standing-discard-step2.md): the page is a read of the right `read` at 60 a minute, so its cost stays bound
 * however many originals fell (P-10771). The ops count `behind_fallen` is not capped.
 */
export const FALLEN_COUNT_CAP = 1000;

/** The last page the cap leaves. */
export const FALLEN_LAST_PAGE = FALLEN_COUNT_CAP / FALLEN_PAGE;

/** Rules named under one fallen original, oldest rejection first; `behind` counts all of them. */
export const REJECTED_SHOWN = 20;

/** An original nothing holds any more (a person rejected, revoked or erased it), and what was rejected behind it. */
export interface FallenOriginal {
  original: string;
  /** Every rejection behind it. */
  behind: number;
  /** The first {@link REJECTED_SHOWN} of them. */
  rejected: string[];
}

/** One page of fallen originals, and how many fell, counted up to {@link FALLEN_COUNT_CAP}. */
export interface FallenPage {
  fallen: FallenOriginal[];
  total: number;
  capped: boolean;
}

interface Candidate {
  original: string;
  behind: number;
}

/**
 * Every original with its rejections, in the order of the first one, and the test whether it fell. One pass over the
 * index `standing_discard_rejection_original`, then per original lookups by key only: the walk of
 * {@link behindStanding} reads `rule_id` by the index of scope 0076, so the cost grows with the originals, not with
 * originals times rejections (P-10771: 6.7 s at 10,000 originals and 30,000 rejections before).
 */
function fallenReader(db: Db): { candidates: Candidate[]; fell: (original: string) => boolean } {
  const candidates = db
    .prepare("SELECT original_rule_id AS original, count(*) AS behind FROM standing_discard_rejection WHERE original_rule_id IS NOT NULL GROUP BY original_rule_id ORDER BY min(decision_id)")
    .all() as Candidate[];
  return { candidates, fell: fallTest(db) };
}

/** Whether an original fell: nothing along `proposal_replaced` holds it, and it was not rejected behind one that stands. */
function fallTest(db: Db): (original: string) => boolean {
  const held = db.prepare(
    `WITH RECURSIVE holder(id) AS (VALUES (?) UNION SELECT x.by_rule_id FROM proposal_replaced x JOIN holder h ON x.rule_id = h.id WHERE x.by_rule_id IS NOT NULL)
     SELECT 1 FROM holder h JOIN current_version o ON o.rule_id = h.id
      WHERE NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || o.rule_id)
        AND (o.status = 'confirmed' OR EXISTS (SELECT 1 FROM open_proposal q WHERE q.rule_id = o.rule_id)) LIMIT 1`,
  );
  const next = db.prepare("SELECT original_rule_id FROM standing_discard_rejection WHERE rule_id = ? AND original_rule_id IS NOT NULL").pluck();
  return (original) => held.get(original) === undefined && !behindStanding(original, held, next);
}

/** A fallen original that was itself rejected behind another one that stands: the statement is held there. */
function behindStanding(original: string, held: ReturnType<Db["prepare"]>, next: ReturnType<Db["prepare"]>): boolean {
  const seen = new Set<string>();
  for (let at = next.get(original) as string | undefined; at !== undefined && !seen.has(at); at = next.get(at) as string | undefined) {
    if (held.get(at) !== undefined) return true;
    seen.add(at);
  }
  return false;
}

/**
 * For the approval page: page `page` (1 to {@link FALLEN_LAST_PAGE}) of the fallen originals, ids only, and their number
 * up to the cap. Nothing is brought back by itself.
 */
export function fallenOriginals(db: Db, page = 1): FallenPage {
  const { candidates, fell } = fallenReader(db);
  const from = (page - 1) * FALLEN_PAGE;
  const shown: Candidate[] = [];
  let total = 0;
  for (const candidate of candidates) {
    if (total === FALLEN_COUNT_CAP) break;
    if (!fell(candidate.original)) continue;
    if (total >= from && shown.length < FALLEN_PAGE) shown.push(candidate);
    total += 1;
  }
  return { fallen: rejectedBehind(db, shown), total, capped: total === FALLEN_COUNT_CAP };
}

/** The first {@link REJECTED_SHOWN} rules behind each of `shown`, in one read. */
function rejectedBehind(db: Db, shown: readonly Candidate[]): FallenOriginal[] {
  if (shown.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT original, rule_id FROM (SELECT original_rule_id AS original, rule_id, decision_id, row_number() OVER (PARTITION BY original_rule_id ORDER BY decision_id) AS n
         FROM standing_discard_rejection WHERE original_rule_id IN (SELECT value FROM json_each(?))) WHERE n <= ? ORDER BY decision_id`,
    )
    .all(JSON.stringify(shown.map((c) => c.original)), REJECTED_SHOWN) as { original: string; rule_id: string }[];
  const behind = new Map(shown.map((c) => [c.original, { original: c.original, behind: c.behind, rejected: [] as string[] }]));
  for (const row of rows) behind.get(row.original)?.rejected.push(row.rule_id);
  return [...behind.values()];
}

/** One page of the rules rejected behind one fallen original, and their number up to {@link FALLEN_COUNT_CAP}. */
export interface RejectedPage {
  rejected: string[];
  total: number;
  capped: boolean;
}

/**
 * Page `page` (1 to {@link FALLEN_LAST_PAGE}) of the rules rejected behind `original`, {@link FALLEN_PAGE} a page, oldest
 * rejection first: the rest of what {@link fallenOriginals} names only its first {@link REJECTED_SHOWN} of. Read by the
 * index on `original_rule_id`; `undefined` when nothing was rejected behind `original` or it did not fall.
 */
export function rejectedBehindPage(db: Db, original: string, page = 1): RejectedPage | undefined {
  const total = db.prepare("SELECT count(*) FROM (SELECT 1 FROM standing_discard_rejection WHERE original_rule_id = ? LIMIT ?)").pluck().get(original, FALLEN_COUNT_CAP) as number;
  if (total === 0 || !fallTest(db)(original)) return undefined;
  const rejected = db
    .prepare("SELECT rule_id FROM standing_discard_rejection WHERE original_rule_id = ? ORDER BY decision_id LIMIT ? OFFSET ?")
    .pluck()
    .all(original, FALLEN_PAGE, (page - 1) * FALLEN_PAGE) as string[];
  return { rejected, total, capped: total === FALLEN_COUNT_CAP };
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
  // Each day's bounds once, compared as ISO strings per row: no zone arithmetic per rejection (P-10771).
  const bounds = days.map((day) => {
    const { start, end } = dayBoundsInZone(day, zone);
    return { start: start.toISOString(), end: end.toISOString() };
  });
  const rows = db
    .prepare("SELECT policy_id, hit, count(*) AS n, discarded_at FROM standing_discard_rejection WHERE discarded_at >= ? AND discarded_at < ? GROUP BY policy_id, hit, discarded_at")
    .all(bounds[0]?.start ?? "", bounds.at(-1)?.end ?? "") as { policy_id: number; hit: JournalHit; n: number; discarded_at: string }[];
  const byPolicy = new Map<number, StandingDay[]>();
  const anywhere = new Map<number, boolean>();
  for (const policy of db.prepare("SELECT id, volume_anywhere FROM standing_discard_policy ORDER BY id").all() as { id: number; volume_anywhere: number }[]) {
    byPolicy.set(policy.id, days.map((day) => ({ day, discarded: {} })));
    anywhere.set(policy.id, policy.volume_anywhere === 1);
  }
  for (const row of rows) {
    const index = bounds.findIndex((b) => row.discarded_at >= b.start && row.discarded_at < b.end);
    const day = byPolicy.get(row.policy_id)?.[index];
    const hit = policyHit(row.hit, anywhere.get(row.policy_id) === true);
    if (day !== undefined) day.discarded[hit] = (day.discarded[hit] ?? 0) + row.n;
  }
  return byPolicy;
}

/** The calendar day before `day`; days are `YYYY-MM-DD`, so the step is in UTC and needs no zone. */
function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Rejections behind the originals that fell ({@link fallenOriginals}), all of them and as a number only: what `doctor` warns about. */
export function rejectedBehindFallen(db: Db): number {
  const { candidates, fell } = fallenReader(db);
  return candidates.reduce((sum, c) => (fell(c.original) ? sum + c.behind : sum), 0);
}
