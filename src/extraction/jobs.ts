import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  DELIVER_FAILED,
  RESULT_DEADLINE_HOURS,
  RETRY_DELAYS_S,
  profileHash,
  rulesetProfileHash,
  RulesetVersion,
  TOKEN_LIMIT,
  TOKEN_ESTIMATE_EXHAUSTED,
  type ExtractionOutcome,
  type JobState,
  type RejectCode,
  type Usage,
} from "../contracts/extraction.js";
import { BATCH_PRICE_FACTOR, EXTRACTION_SOURCE_KINDS, extractionBatchOn, type ExtractionSourceKind } from "../config/memory/index.js";
import type { Db } from "../db/connection.js";
import { monthIn } from "../search/rerank/budget.js";
import { estimateMark, inputFactorOf, claimNeed, MAX_WINDOWS, neededWithRetry, type JobNeed } from "./estimate.js";
import { segmentsOf } from "./segments.js";
import { chargedTokens, chargeOf } from "./usage.js";
import { readSourceVersion } from "../domain/source-read.js";
import { ExtractionListener } from "./listener.js";
import { LEASE_EXPIRED } from "./ops-schemas.js";
import { currentProfileHash, profileOf, supersededHashes, type ExtractionSettings } from "./profile.js";

/** The rows of `extraction_job` and what changes them; every write names the state it expects. */

export interface JobRow {
  id: string;
  source_id: string;
  source_version: number;
  profile_hash: string;
  state: JobState;
  attempts: number;
  invalid_attempts: number;
  next_attempt_at: string | null;
  lease_sha256: string | null;
  lease_until: string | null;
  remedy: string | null;
  over_volume: number;
  created_at: string;
  /** `source.kind`, written once at intake; it picks the token limit and the reservation of the job. */
  source_kind: ExtractionSourceKind;
  /** Scope 0045: what the job needs with one retry, NULL before it is measured (D436). */
  need_tokens: number | null;
  /** Scope 0037: the lane the job waits on; it picks the runner that calls it and so its input factor (D450). */
  lane: Lane;
  /** Scope 0058: what the last claim granted (D451); NULL before a claim and for one made before 0058. */
  granted_tokens: number | null;
}

const COLUMNS = `id, source_id, source_version, profile_hash, state, attempts, invalid_attempts, next_attempt_at, lease_sha256, lease_until, remedy, over_volume, created_at, need_tokens, lane, granted_tokens,
  (SELECT kind FROM source WHERE id = extraction_job.source_id) AS source_kind`;

/** The kind of a stored source; a job of a missing source or of `manual` breaks an invariant of intake. */
export function extractionKindOf(kind: string | null, job: string): ExtractionSourceKind {
  const known = EXTRACTION_SOURCE_KINDS.find((k) => k === kind);
  if (known === undefined) throw new TypeError(`job ${job} has a source of no extraction kind`);
  return known;
}

function parsedRow(row: Omit<JobRow, "source_kind"> & { source_kind: string | null }): JobRow {
  return { ...row, source_kind: extractionKindOf(row.source_kind, row.id) };
}

export function jobById(db: Db, id: string): JobRow | undefined {
  const row = db.prepare(`SELECT ${COLUMNS} FROM extraction_job WHERE id = ?`).get(id) as (Omit<JobRow, "source_kind"> & { source_kind: string | null }) | undefined;
  return row === undefined ? undefined : parsedRow(row);
}

export function newLease(): { token: string; sha256: string } {
  const token = randomBytes(24).toString("base64url");
  return { token, sha256: leaseHash(token) };
}

export function leaseHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function leaseMatches(row: JobRow, token: string): boolean {
  if (row.lease_sha256 === null) return false;
  return timingSafeEqual(Buffer.from(row.lease_sha256, "hex"), Buffer.from(leaseHash(token), "hex"));
}

/** The class of an error as a code: its name, never its message, which may quote the source. */
export function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.name.replace(/[^A-Za-z0-9_]/g, "").slice(0, 60) : "";
  return name === "" ? "unknown" : name;
}

const iso = (d: Date): string => d.toISOString();
const plusSeconds = (d: Date, s: number): Date => new Date(d.getTime() + s * 1000);

/** Why a job ended `rejected_output` and under which ruleset (D411). */
export interface Rejection {
  code: RejectCode;
  ruleset: string;
}

/**
 * The one result of the version; the lease and the claim go with it. With `mark` only the delivery
 * holding that mark can end the job, so a sweep or a second delivery in between changes nothing.
 * A `rejected_output` carries its `rejection`, any other result none.
 */
export function finish(
  db: Db,
  id: string,
  outcome: ExtractionOutcome,
  now: Date,
  overVolume = false,
  mark: string | null = null,
  rejection: Rejection | null = null,
): boolean {
  if ((outcome.state === "rejected_output") !== (rejection !== null)) throw new TypeError("a rejection goes with rejected_output and only with it");
  return db.transaction(() => {
    const changed = db
      .prepare(
        `UPDATE extraction_job SET state = ?, outcome = ?, lease_sha256 = NULL, lease_until = NULL, next_attempt_at = NULL, remedy = NULL,
           over_volume = max(over_volume, ?), rejected_code = ?, rejected_ruleset = ?, updated_at = ?
         WHERE id = ? AND (? IS NULL OR (state = 'claimed' AND lease_sha256 = ?))`,
      )
      .run(outcome.state, JSON.stringify(outcome), overVolume ? 1 : 0, rejection?.code ?? null, rejection?.ruleset ?? null, iso(now), id, mark, mark).changes;
    if (changed === 1) db.prepare("DELETE FROM extraction_claim WHERE job_id = ?").run(id);
    return changed === 1;
  })();
}

/**
 * Takes a claimed job for one delivery: the runner's lease is swapped for a mark of this delivery and
 * the lease runs on, so a second delivery with the same lease and the sweep stay out until it ends.
 * Null when the lease did not match or ran out at that moment.
 */
export function beginDelivery(db: Db, id: string, token: string, leaseSeconds: number, now: Date): string | null {
  const mark = newLease().sha256;
  const changed = db
    .prepare("UPDATE extraction_job SET lease_sha256 = ?, lease_until = ?, updated_at = ? WHERE id = ? AND state = 'claimed' AND lease_sha256 = ? AND lease_until > ?")
    .run(mark, iso(plusSeconds(now, leaseSeconds)), iso(now), id, leaseHash(token), iso(now)).changes;
  return changed === 1 ? mark : null;
}

/**
 * A transient failure: wait per `RETRY_DELAYS_S`, after the last wait the job is `failed`. The count of
 * invalid outputs and the remedy stay, so the next claim carries the remedy and a lost lease grants no
 * further attempt. With `mark` only the delivery holding that mark counts it, as in `finish`.
 */
export function transientFailure(db: Db, row: Pick<JobRow, "id" | "attempts">, error: string, now: Date, mark: string | null = null): void {
  const attempts = row.attempts + 1;
  const delay = RETRY_DELAYS_S[attempts - 1];
  db.transaction(() => {
    const held = db
      .prepare("SELECT 1 FROM extraction_job WHERE id = ? AND (? IS NULL OR (state = 'claimed' AND lease_sha256 = ?))")
      .get(row.id, mark, mark);
    if (held === undefined) return;
    if (delay === undefined) {
      db.prepare("UPDATE extraction_job SET attempts = ? WHERE id = ?").run(attempts, row.id);
      finish(db, row.id, { state: "failed", error: error.slice(0, 200) }, now, false, mark);
      return;
    }
    db.prepare(
      `UPDATE extraction_job SET state = 'retry_wait', attempts = ?, next_attempt_at = ?, lease_sha256 = NULL, lease_until = NULL,
         updated_at = ? WHERE id = ?`,
    ).run(attempts, iso(plusSeconds(now, delay)), iso(now), row.id);
    db.prepare("DELETE FROM extraction_claim WHERE job_id = ?").run(row.id);
  })();
}

/**
 * The open jobs of a superseded prompt version (D436) take the current hash: they have not run, so their hash names
 * no extraction yet, as with the rehash of D411. A version that already has a job of the current hash keeps both
 * rows apart; the sweep then ends the old one. `sweep` runs it between the leases that ran out and the end of replaced
 * jobs, so a job claimed at the switch is carried over too instead of ending as `profile-replaced`.
 */
export function carryOver(db: Db, hash: string, superseded: readonly string[], now: Date): number {
  if (superseded.length === 0) return 0;
  return db
    .prepare(
      `UPDATE extraction_job SET profile_hash = ?, updated_at = ?
       WHERE profile_hash IN (SELECT value FROM json_each(?)) AND state IN ('queued','retry_wait','budget')
         AND NOT EXISTS (SELECT 1 FROM extraction_job o WHERE o.source_id = extraction_job.source_id AND o.source_version = extraction_job.source_version
           AND o.profile_hash = ?)`,
    )
    .run(hash, iso(now), JSON.stringify(superseded), hash).changes;
}

/**
 * Leases that ran out are transient failures; open jobs of a `superseded` prompt version then take the current hash
 * (`carryOver`), the remaining open jobs of a replaced profile end as `failed`. A `batched` job has no lease and is not
 * open here: it stays with its batch until the batch runner collects or cancels it (D415).
 */
export function sweep(db: Db, currentHash: string, now: Date, superseded: readonly string[] = []): void {
  const expired = db
    .prepare("SELECT id, attempts FROM extraction_job WHERE state = 'claimed' AND lease_until <= ?")
    .all(iso(now)) as Pick<JobRow, "id" | "attempts">[];
  for (const row of expired) transientFailure(db, row, LEASE_EXPIRED, now);
  carryOver(db, currentHash, superseded, now);
  const replaced = db
    .prepare("SELECT id FROM extraction_job WHERE state IN ('queued','retry_wait','budget') AND profile_hash <> ?")
    .all(currentHash) as { id: string }[];
  for (const row of replaced) finish(db, row.id, { state: "failed", error: "profile-replaced" }, now);
}

export function spentUsd(db: Db, zone: string, now: Date): number {
  const row = db.prepare("SELECT coalesce(sum(cost_usd), 0) AS usd FROM extraction_usage WHERE month = ?").get(monthIn(zone, now)) as { usd: number };
  return row.usd;
}

/**
 * The monthly cap of a scope and what each claimed job holds of it until it ends: the tokens its claim grants
 * (`grantedTokens`) at the dearest rate, so jobs leased at the same time cannot pass the cap together (D436).
 */
export interface ClaimCap {
  usd: number;
  /** Per kind, the reservation of its `max_tokens_per_job` (`maxCostUsd`): the most one job reserves. */
  reserveUsd: Readonly<Record<ExtractionSourceKind, number>>;
  /** `max_tokens_per_job` per kind: a measured job reserves its need's share of `reserveUsd` (D436). */
  limits: Readonly<Record<ExtractionSourceKind, number>>;
  zone: string;
}

export const KIND_OF_JOB = "(SELECT kind FROM source WHERE id = extraction_job.source_id)";

/**
 * At the cap open jobs wait in `budget` and are never dropped; below it they are released (§2). Each job is held on
 * its own (D436) once the booked cost and the open batches leave no room for its own reservation, so a large mail that
 * no longer fits this month holds neither a small mail nor a meeting. While batch is on for the scope (`batchOn`) a
 * job of the `batch` lane is measured at the batch price it will be booked at (D415). Answers whether every due job
 * is held. A cap of 0 holds every job, which is how an operator pauses a scope without losing a version.
 */
export function applyBudget(db: Db, cap: ClaimCap, now: Date, batchOn = false): boolean {
  const spent = spentUsd(db, cap.zone, now);
  const fixed = spent + batchReservedUsd(db);
  const open = db
    .prepare(
      `SELECT id, state, need_tokens AS need, lane, ${KIND_OF_JOB} AS kind FROM extraction_job
       WHERE state = 'queued' OR (state = 'retry_wait' AND next_attempt_at <= ?) OR (state = 'budget' AND json_extract(outcome, '$.reason') IS NOT 'job-limit')`,
    )
    .all(iso(now)) as { id: string; state: JobState; need: number | null; lane: Lane; kind: string | null }[];
  const hold = db.prepare(
    `UPDATE extraction_job SET state = 'budget', outcome = '{"state":"budget"}', next_attempt_at = NULL, updated_at = ? WHERE id = ? AND state IN ('queued','retry_wait')`,
  );
  const release = db.prepare("UPDATE extraction_job SET state = 'queued', outcome = NULL, updated_at = ? WHERE id = ? AND state = 'budget'");
  let free = 0;
  db.transaction(() => {
    for (const job of open) {
      const factor = batchOn && job.lane === "batch" ? BATCH_PRICE_FACTOR : 1;
      const held = spent >= cap.usd || fixed + reservationOf(cap, extractionKindOf(job.kind, job.id), job.need) * factor > cap.usd;
      if (!held) free += 1;
      if (held && job.state !== "budget") hold.run(iso(now), job.id);
      if (!held && job.state === "budget") release.run(iso(now), job.id);
    }
  })();
  return free === 0;
}

/**
 * A measured open job its kind's `max_tokens_per_job` cannot carry, or one over `MAX_WINDOWS`, waits in `budget` as
 * `job-limit` before any claim (D436): it would otherwise reserve the whole limit and stand in the order of every
 * claim; `releaseJobLimit` queues it again once the limit allows its need.
 */
export function holdOverJobLimit(db: Db, limits: Readonly<Record<ExtractionSourceKind, number>>, now: Date): number {
  return db
    .prepare(
      `UPDATE extraction_job SET state = 'budget', outcome = json_object('state', 'budget', 'reason', 'job-limit', 'need', need_tokens),
         next_attempt_at = NULL, updated_at = ?
       WHERE state IN ('queued','retry_wait','budget') AND json_extract(outcome, '$.reason') IS NOT 'job-limit' AND need_tokens IS NOT NULL
         AND (coalesce(windows, 0) > ? OR need_tokens > (SELECT value FROM json_each(?) WHERE key = ${KIND_OF_JOB}))`,
    )
    .run(iso(now), MAX_WINDOWS, JSON.stringify(limits)).changes;
}

/**
 * The need of a job (D436, scope 0045): estimated from the text by `measureOpen`, measured on the prompts by
 * `ExtractionService.prepare`, which names its lease so a claim that lost the job leaves the new claim's need alone.
 */
export function recordNeed(db: Db, id: string, need: JobNeed, mark: string | null = null): void {
  db.prepare("UPDATE extraction_job SET need_tokens = ?, windows = ? WHERE id = ? AND (? IS NULL OR (state = 'claimed' AND lease_sha256 = ?))").run(
    neededWithRetry(need),
    need.windows,
    id,
    mark,
    mark,
  );
}

/**
 * The input factor of the runner that will call a job of `lane` (D450): the batch runner takes the `batch` lane while
 * batch is on for the scope (D415), and the single claim takes every other job for the configured runner.
 */
export function inputFactorIn(settings: ExtractionSettings, scope: string, lane: Lane): number {
  return inputFactorOf(settings.memory.extraction.runner, extractionBatchOn(settings.memory, scope) && lane === "batch" ? "batch" : "live");
}

/**
 * Measures the open jobs not measured yet from their text (`claimNeed`), so a claim reserves by need and not by the
 * limit (D436). Counts characters only, once per job; a version that can no longer be read stays unmeasured and
 * reserves the limit until `prepare` ends it.
 */
export function measureOpen(db: Db, scope: string, settings: ExtractionSettings): number {
  const rows = db
    .prepare("SELECT id, source_id, source_version, lane FROM extraction_job WHERE need_tokens IS NULL AND state IN ('queued','retry_wait','budget')")
    .all() as { id: string; source_id: string; source_version: number; lane: Lane }[];
  let measured = 0;
  for (const row of rows) {
    const version = readSourceVersion(db, row.source_id, row.source_version);
    if (version === undefined) continue;
    recordNeed(db, row.id, claimNeed(segmentsOf(version), inputFactorIn(settings, scope, row.lane)));
    measured += 1;
  }
  return measured;
}

/**
 * The tokens a claim grants its job (D436): its need with one retry, at most `limit`; `limit` while it is not measured.
 * The one value the reservation of the claim and the `max_tokens` the runner may spend both come from, so no job can
 * spend more of the cap than it holds (security finding jobs.ts).
 */
export function grantedTokens(need: number | null, limit: number): number {
  return need === null ? limit : Math.min(need, limit);
}

/** What one job reserves of the cap (D436): the tokens its claim grants, at the price of its kind's reservation. */
export function reservationOf(cap: Pick<ClaimCap, "reserveUsd" | "limits">, kind: ExtractionSourceKind, need: number | null): number {
  return cap.reserveUsd[kind] * (grantedTokens(need, cap.limits[kind]) / cap.limits[kind]);
}

/** Per kind, the largest reservation an open job holds or will hold; the limit's while one is unmeasured or none is open. */
export function openReservationsUsd(db: Db, cap: Pick<ClaimCap, "reserveUsd" | "limits">): Record<ExtractionSourceKind, number> {
  const rows = db
    .prepare(
      `SELECT ${KIND_OF_JOB} AS kind, max(need_tokens) AS need, sum(need_tokens IS NULL) AS unmeasured FROM extraction_job
       WHERE state IN ('queued','claimed','retry_wait','budget') GROUP BY 1`,
    )
    .all() as { kind: string | null; need: number | null; unmeasured: number }[];
  const out = { ...cap.reserveUsd };
  for (const r of rows) {
    const kind = extractionKindOf(r.kind, "open");
    if (r.unmeasured === 0) out[kind] = reservationOf(cap, kind, r.need);
  }
  return out;
}

export function needTokens(db: Db, id: string): number | null {
  return (db.prepare("SELECT need_tokens FROM extraction_job WHERE id = ?").pluck().get(id) as number | null | undefined) ?? null;
}

/**
 * A claimed job its kind's `max_tokens_per_job` cannot carry, or one over `MAX_WINDOWS`, waits in `budget` without a
 * call (D436); its lease and claim frames go, and `releaseJobLimit` lets it run once the limit allows `need`.
 */
export function holdForJobLimit(db: Db, id: string, lease: string, need: number, now: Date): void {
  holdClaimed(db, id, lease, { state: "budget", reason: "job-limit", need }, now);
}

/**
 * A claimed job whose exact need no longer fits the cap waits in `budget` without a call (D436); `applyBudget` queues
 * it again once the cap has room for that need.
 */
export function holdForCap(db: Db, id: string, lease: string, now: Date): void {
  holdClaimed(db, id, lease, { state: "budget" }, now);
}

/**
 * Only the claim holding `lease` (its sha256) moves the job: `prepare` writes after awaiting its packs, and in between
 * the lease may have run out and another runner may hold the job.
 */
function holdClaimed(db: Db, id: string, lease: string, outcome: Record<string, unknown>, now: Date): void {
  db.transaction(() => {
    const changed = db
      .prepare(
        `UPDATE extraction_job SET state = 'budget', outcome = ?, lease_sha256 = NULL, lease_until = NULL, next_attempt_at = NULL, updated_at = ?
         WHERE id = ? AND state = 'claimed' AND lease_sha256 = ?`,
      )
      .run(JSON.stringify(outcome), iso(now), id, lease).changes;
    if (changed === 1) db.prepare("DELETE FROM extraction_claim WHERE job_id = ?").run(id);
  })();
}

/** Queues again the jobs waiting as `job-limit` whose need the limit of their kind now allows and that fit one claim. */
export function releaseJobLimit(db: Db, limits: Readonly<Record<ExtractionSourceKind, number>>, now: Date): number {
  return db
    .prepare(
      `UPDATE extraction_job SET state = 'queued', outcome = NULL, updated_at = ?
       WHERE state = 'budget' AND json_extract(outcome, '$.reason') = 'job-limit' AND coalesce(windows, 0) <= ?
         AND json_extract(outcome, '$.need') <= (SELECT value FROM json_each(?) WHERE key = ${KIND_OF_JOB})`,
    )
    .run(iso(now), MAX_WINDOWS, JSON.stringify(limits)).changes;
}

/**
 * The due jobs in their order up to the first that does not fit: booked cost, the reservation of every job claimed
 * now and the reservation of each job taken stay within the cap. Stopping there keeps the order; a claimed job's
 * reservation goes with its lease, whether it ends, waits for a retry or runs out. A `batched` job holds no reservation
 * of its own: its open batch holds one for all its jobs until it is collected (`batchReservedUsd`). A job taken for a
 * batch reserves at `factor` (D415).
 */
function withinCap(db: Db, cap: ClaimCap, due: readonly JobRow[], now: Date, factor: number): JobRow[] {
  let held = heldUsd(db, cap, now, null);
  const taken: JobRow[] = [];
  for (const row of due) {
    const reserve = reservationOf(cap, row.source_kind, row.need_tokens) * factor;
    // Stop rather than skip: smaller jobs behind would overtake a large one for as long as they keep coming. Only the
    // reservations of running jobs block it, and they go with their leases; booked cost holds the job in `budget` instead.
    if (held + reserve > cap.usd) break;
    held += reserve;
    taken.push(row);
  }
  return taken;
}

/** What the cap holds now: booked cost, open batches and the reservation of every claimed job but `except`. */
function heldUsd(db: Db, cap: ClaimCap, now: Date, except: string | null): number {
  const claimed = db
    .prepare(`SELECT ${KIND_OF_JOB} AS kind, need_tokens AS need FROM extraction_job WHERE state = 'claimed' AND id IS NOT ?`)
    .all(except) as { kind: string | null; need: number | null }[];
  return spentUsd(db, cap.zone, now) + batchReservedUsd(db) + claimed.reduce((sum, c) => sum + reservationOf(cap, extractionKindOf(c.kind, "claimed"), c.need), 0);
}

/**
 * Whether a claimed job still fits the cap at the exact need `prepare` measured (D436). Its claim reserved the
 * estimate from the text; a larger need must fit next to all else the cap holds, at the price of its lane (`factor`).
 */
export function fitsCap(db: Db, cap: ClaimCap, job: Pick<JobRow, "id" | "source_kind">, need: number, factor: number, now: Date): boolean {
  return heldUsd(db, cap, now, job.id) + reservationOf(cap, job.source_kind, need) * factor <= cap.usd;
}

/** The reservation every open batch of the scope holds of the cap until it is collected or given up (D415). */
export function batchReservedUsd(db: Db): number {
  return (
    db.prepare("SELECT coalesce(sum(reserved_usd), 0) AS usd FROM extraction_batch WHERE state IN ('submitting','in_progress','canceling','ended')").get() as {
      usd: number;
    }
  ).usd;
}

/** The lane a job takes, `null` for both. */
export type LaneFilter = "live" | "batch" | null;

/**
 * Marks up to `limit` due jobs of the current profile as claimed, as many as `cap` has room for; nothing else can take
 * them now. A `batched` job is never due. With `lane: "live"`, while batch is on for the scope, the jobs of the
 * `batch` lane wait for the batch runner, which claims with `lane: "batch"`; with batch off the single claim takes
 * both lanes (`null`), so switching it off strands no job (D415). A batch claim reserves at the batch price.
 */
export function claimDue(
  db: Db,
  hash: string,
  runner: string,
  limit: number,
  cap: ClaimCap,
  leaseSeconds: number,
  now: Date,
  lane: LaneFilter = null,
): { row: JobRow; token: string }[] {
  return db.transaction(() => {
    const due = db
      .prepare(
        `SELECT ${COLUMNS} FROM extraction_job WHERE profile_hash = ? AND (state = 'queued' OR (state = 'retry_wait' AND next_attempt_at <= ?))
           AND (? IS NULL OR lane = ?)
         ORDER BY seq LIMIT ?`,
      )
      .all(hash, iso(now), lane, lane, limit) as (Omit<JobRow, "source_kind"> & { source_kind: string | null })[];
    // A batch is booked at `BATCH_PRICE_FACTOR` of every rate, so half of the most a job can cost is still the most it can be booked at.
    const rows = withinCap(db, cap, due.map(parsedRow), now, lane === "batch" ? BATCH_PRICE_FACTOR : 1);
    return rows.map((row) => {
      const lease = newLease();
      const until = iso(plusSeconds(now, leaseSeconds));
      db.prepare(
        `UPDATE extraction_job SET state = 'claimed', runner = ?, lease_sha256 = ?, lease_until = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
      ).run(runner, lease.sha256, until, iso(now), row.id);
      return { row: { ...row, state: "claimed" as const, lease_sha256: lease.sha256, lease_until: until }, token: lease.token };
    });
  })();
}

/** Tokens the current pass of a job booked, as charged (D449): its usage above the mark an in-place requeue set (D438). */
export function tokensUsed(db: Db, id: string): number {
  const row = db
    .prepare(`SELECT coalesce((SELECT sum(charged_tokens) FROM extraction_usage WHERE job_id = j.id), 0) - j.tokens_before_pass AS t FROM extraction_job j WHERE j.id = ?`)
    .get(id) as { t: number } | undefined;
  return row?.t ?? 0;
}

/** Starts a new pass of a job queued again in place: what it booked so far no longer counts against its grant (D438). */
const NEW_PASS = "tokens_before_pass = (SELECT coalesce(sum(charged_tokens), 0) FROM extraction_usage WHERE job_id = extraction_job.id)";

/**
 * A cache field the runner left out stays NULL: unknown, not zero (scope migration 0036). The charge of the price in
 * force is booked with the row (D449), as its cost is, so a later change of the price leaves what a job spent alone.
 */
export function recordJobUsage(db: Db, id: string, usage: Usage, settings: ExtractionSettings, now: Date): void {
  db.prepare(
    `INSERT INTO extraction_usage (job_id, month, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd, at, charged_tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    monthIn(settings.zone, now),
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_read_input_tokens ?? null,
    usage.cache_creation_input_tokens ?? null,
    usage.cost_usd,
    iso(now),
    chargedTokens(usage, chargeOf(settings.memory.extraction)),
  );
}

/**
 * Windows one lease of `claim_seconds` covers: windows run one after another, so a long job holds a longer lease (D436).
 * Three windows of `WINDOW_MAX_CHARS` hold about the text ten windows of 20 000 characters held before (D447).
 */
export const WINDOWS_PER_LEASE = 3;

/** The lease of a claim or retry of `windows` windows. */
export function leaseSecondsFor(claimSeconds: number, windows: number): number {
  return claimSeconds * Math.max(1, Math.ceil(windows / WINDOWS_PER_LEASE));
}

/**
 * Lengthens the lease of a claimed job once its windows are known; answers the new end, or null when `lease` (its
 * sha256) no longer holds the job or ran out, as after a long `buildPacks`.
 */
export function extendLease(db: Db, id: string, lease: string, seconds: number, now: Date): string | null {
  const until = iso(plusSeconds(now, seconds));
  const changed = db
    .prepare("UPDATE extraction_job SET lease_until = ?, updated_at = ? WHERE id = ? AND state = 'claimed' AND lease_sha256 = ? AND lease_until > ?")
    .run(until, iso(now), id, lease, iso(now)).changes;
  return changed === 1 ? until : null;
}

/** A refused first output gives the runner its lease back for the one more attempt, carrying the remedy. */
export function holdForRetry(db: Db, id: string, mark: string, token: string, remedy: string, leaseSeconds: number, now: Date): string {
  const until = iso(plusSeconds(now, leaseSeconds));
  db.prepare(
    "UPDATE extraction_job SET invalid_attempts = invalid_attempts + 1, remedy = ?, lease_sha256 = ?, lease_until = ?, updated_at = ? WHERE id = ? AND state = 'claimed' AND lease_sha256 = ?",
  ).run(remedy, leaseHash(token), until, iso(now), id, mark);
  return until;
}

/** The lane of a job (D415): `live` for the single claim, `batch` for the batch runner while batch is on for the scope. */
export type Lane = "live" | "batch";

/** After this many transient failures in a batch a job leaves the `batch` lane for the single claim (D415). */
export const BATCH_FAILURES_TO_LIVE = 2;

/**
 * Claimed jobs of the batch lane go into a new batch of the scope in one transaction: the batch row in `submitting`,
 * which from then on holds their reservation, and each job `batched` under it without a lease. The provider id follows
 * once the provider answers (`batchSubmitted`); a row that never gets one is given up by the batch runner.
 */
export function markBatched(db: Db, batch: { id: string; requests: number; reserved_usd: number }, jobs: readonly { id: string; token: string }[], now: Date): boolean {
  return db.transaction(() => {
    db.prepare("INSERT INTO extraction_batch (id, provider_id, state, requests, reserved_usd, submitted_at) VALUES (?, NULL, 'submitting', ?, ?, ?)").run(
      batch.id,
      batch.requests,
      batch.reserved_usd,
      iso(now),
    );
    const mark = db.prepare(
      "UPDATE extraction_job SET state = 'batched', batch_id = ?, lease_sha256 = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND state = 'claimed' AND lane = 'batch' AND lease_sha256 = ?",
    );
    for (const job of jobs) {
      if (mark.run(batch.id, iso(now), job.id, leaseHash(job.token)).changes !== 1) throw new TypeError(`job ${job.id} lost its lease before its batch`);
    }
    return true;
  })();
}

/** The ids of the jobs one batch holds, in their order. */
export function jobsOfBatch(db: Db, batchId: string): JobRow[] {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM extraction_job WHERE state = 'batched' AND batch_id = ? ORDER BY seq`).all(batchId) as (Omit<JobRow, "source_kind"> & {
    source_kind: string | null;
  })[];
  return rows.map(parsedRow);
}

/** A batched job of `batchId` gets a fresh lease for the delivery of its results; null when it is no longer in that batch. */
export function reclaimBatched(db: Db, id: string, batchId: string, leaseSeconds: number, now: Date): string | null {
  const lease = newLease();
  const changed = db
    .prepare(
      "UPDATE extraction_job SET state = 'claimed', batch_id = NULL, lease_sha256 = ?, lease_until = ?, updated_at = ? WHERE id = ? AND state = 'batched' AND batch_id = ?",
    )
    .run(lease.sha256, iso(plusSeconds(now, leaseSeconds)), iso(now), id, batchId).changes;
  return changed === 1 ? lease.token : null;
}

/**
 * A claimed job back to `queued` without counting an attempt, keeping its remedy and its count of invalid outputs: the
 * correction run of a batch job waits for the next batch round instead of being called at once (D415). With `lane`
 * the job also changes its lane, as a job too large for a batch does.
 */
export function releaseClaim(db: Db, id: string, token: string, now: Date, lane: Lane | null = null): boolean {
  return releaseHeld(db, id, leaseHash(token), now, lane);
}

/** `releaseClaim` for a delivery in progress: it holds the job under its `mark` (`beginDelivery`), not the runner's lease. */
export function releaseDelivery(db: Db, id: string, mark: string, now: Date): boolean {
  return releaseHeld(db, id, mark, now, null);
}

function releaseHeld(db: Db, id: string, held: string, now: Date, lane: Lane | null): boolean {
  const changed = db
    .prepare(
      "UPDATE extraction_job SET state = 'queued', lane = coalesce(?, lane), lease_sha256 = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND state = 'claimed' AND lease_sha256 = ?",
    )
    .run(lane, iso(now), id, held).changes;
  if (changed === 1) db.prepare("DELETE FROM extraction_claim WHERE job_id = ?").run(id);
  return changed === 1;
}

/** A batched job of a replaced profile ends as the sweep ends an open one, `failed(profile-replaced)`, revivable by A, B, A. */
export function replaceBatched(db: Db, id: string, batchId: string, now: Date): boolean {
  return db.transaction(() => {
    const held = db.prepare("SELECT 1 FROM extraction_job WHERE id = ? AND state = 'batched' AND batch_id = ?").get(id, batchId);
    if (held === undefined) return false;
    finish(db, id, { state: "failed", error: "profile-replaced" }, now);
    db.prepare("UPDATE extraction_job SET batch_id = NULL WHERE id = ?").run(id);
    return true;
  })();
}

/**
 * A batched job whose batch was canceled, lost at the provider or given up: back to `queued`, no attempt counted, the job
 * did nothing wrong. With `lane` the job also changes its lane, as the jobs of a batch given up take the single claim.
 */
export function releaseBatched(db: Db, id: string, batchId: string, now: Date, lane: Lane | null = null): boolean {
  return (
    db
      .prepare("UPDATE extraction_job SET state = 'queued', batch_id = NULL, lane = coalesce(?, lane), updated_at = ? WHERE id = ? AND state = 'batched' AND batch_id = ?")
      .run(lane, iso(now), id, batchId).changes === 1
  );
}

/**
 * A batched job whose request errored, expired or could not be read: a transient failure like a lost lease. After
 * `BATCH_FAILURES_TO_LIVE` of them the job goes to the `live` lane, so the single claim takes it. Answers whether it did.
 */
export function batchFailure(db: Db, row: Pick<JobRow, "id" | "attempts">, batchId: string, error: string, now: Date): boolean {
  return db.transaction(() => {
    const held = db.prepare("SELECT 1 FROM extraction_job WHERE id = ? AND state = 'batched' AND batch_id = ?").get(row.id, batchId);
    if (held === undefined) return false;
    const toLive = row.attempts + 1 >= BATCH_FAILURES_TO_LIVE;
    // Out of `batched` first, which alone requires a batch id.
    db.prepare("UPDATE extraction_job SET state = 'queued' WHERE id = ?").run(row.id);
    db.prepare("UPDATE extraction_job SET batch_id = NULL, lane = CASE WHEN ? THEN 'live' ELSE lane END WHERE id = ?").run(toLive ? 1 : 0, row.id);
    transientFailure(db, row, error, now);
    return toLive;
  })();
}

/**
 * Whether a version may go to a model under the connector switch as it stands now (D407): every source
 * but a Notion page; a Notion page only when the ingest connector of this scope that fed it has
 * `extract: "all"`. A page whose connector is gone, or that came from elsewhere, follows the default `off`.
 */
export function mayExtract(db: Db, scope: string, sourceId: string, settings: ExtractionSettings): boolean {
  const source = db.prepare("SELECT kind, feeder FROM source WHERE id = ?").get(sourceId) as { kind: string; feeder: string } | undefined;
  if (source === undefined ? !sourceId.startsWith("notion:") : source.kind !== "notion") return true;
  const fedBy = source?.feeder.startsWith("connector:") === true ? source.feeder.slice("connector:".length) : null;
  const connector = settings.connectors.find((c) => c.kind === "ingest" && c.scope === scope && c.id === fedBy);
  return connector?.kind === "ingest" && connector.extract === "all";
}

/** Failed jobs of the current profile an operator queues again beside its own `profile-replaced` ones. */
export interface Requeue {
  /** The jobs a fault of the service ended (`deliver-failed:*`). */
  faults?: boolean;
  /** The jobs whose lease ran out after the last retry delay (`lease-expired`), e.g. a runner at its limit. */
  expired?: boolean;
}

/**
 * The newest job of its version under a superseded hash: what that version came to before the switch. An older one was
 * answered by a later run, as a `p3` job read in part whose version `--cut` ran whole under `p4`. Takes the list of
 * superseded hashes as one JSON parameter.
 */
const NEWEST_SUPERSEDED = `seq = (SELECT max(o.seq) FROM extraction_job o WHERE o.source_id = extraction_job.source_id
  AND o.source_version = extraction_job.source_version AND o.profile_hash IN (SELECT value FROM json_each(?)))`;

/**
 * The versions a superseded prompt version settled, so `backfill` gives them no job (D436, D476). `done`, `empty` and
 * `skipped` are results: the model answered, or code decided there is nothing to send. So is a `rejected_output`, an
 * answer paid for and refused. An open, claimed or batched job still runs or is carried over. Not settled, and only for
 * the operator's `extraction backfill`, never a start: a failure (with `faults` any but the next ones, with `expired`
 * `lease-expired`), and with `faults` a secret rejection of another ruleset (D411), named apart in `secret` so the
 * answer can count it (D485). A job at its token limit or out of its estimate stays with `--cut` (D438), which checks
 * that limit first.
 */
function settledBySuperseded(db: Db, superseded: readonly string[], ruleset: string, requeue: Requeue): { kept: Set<string>; secret: Set<string> } {
  const list = JSON.stringify(superseded);
  const rows = db
    .prepare(
      `SELECT source_id, source_version,
         CASE WHEN state = 'failed' AND ((? AND error = ?) OR (? AND error <> ? AND error NOT GLOB ? AND error NOT GLOB ?)) THEN 'failed'
              WHEN ? AND state = 'rejected_output' AND rejected_code = 'secret-detected' AND rejected_ruleset IS NOT ? THEN 'secret'
              ELSE 'kept' END AS fate
       FROM (
         SELECT source_id, source_version, state, rejected_code, rejected_ruleset, coalesce(json_extract(outcome, '$.error'), '') AS error
         FROM extraction_job WHERE profile_hash IN (SELECT value FROM json_each(?)) AND ${NEWEST_SUPERSEDED})`,
    )
    .all(
      requeue.expired === true ? 1 : 0,
      LEASE_EXPIRED,
      requeue.faults === true ? 1 : 0,
      LEASE_EXPIRED,
      `${TOKEN_LIMIT}:*`,
      `${TOKEN_ESTIMATE_EXHAUSTED}:*`,
      requeue.faults === true ? 1 : 0,
      ruleset,
      list,
      list,
    ) as { source_id: string; source_version: number; fate: "failed" | "secret" | "kept" }[];
  const keys = (fate: string): Set<string> => new Set(rows.filter((r) => r.fate === fate).map((r) => JSON.stringify([r.source_id, r.source_version])));
  return { kept: keys("kept"), secret: keys("secret") };
}

/** What `backfill` did: every job it created, revived or requeued, and of them the open ones a secret scan of another ruleset had rejected (D411, D485). */
export interface Backfilled {
  created: number;
  secret: number;
}

/**
 * Jobs for every stored version that has none under the current profile, after a profile change (§2), and the
 * jobs of the current profile a secret scan of another ruleset rejected (D411). `requeue` also queues again
 * failed jobs whose cause lies outside the version; only the operator's `extraction backfill` sets it, so a
 * restart never reruns a cause nobody fixed. Every job it creates, revives or requeues goes on the `batch` lane while
 * batch is on for the scope, else on `live` (D415). `secret` counts the requeued secret rejections of the current
 * profile and the open jobs of versions whose newest superseded job was one (D485); a new job code skips at once is
 * not among them.
 */
export function backfill(db: Db, scope: string, settings: ExtractionSettings, now: Date, requeue: Requeue = {}): Backfilled {
  const hash = currentProfileHash(settings);
  if (hash === null) return { created: 0, secret: 0 };
  const versions = db
    .prepare("SELECT id AS source_id, 1 AS version FROM source WHERE kind <> 'manual' UNION ALL SELECT source_id, version FROM source_version ORDER BY 1, 2")
    .all() as { source_id: string; version: number }[];
  const before = (db.prepare("SELECT count(*) AS n FROM extraction_job").get() as { n: number }).n;
  const lastSeq = (db.prepare("SELECT coalesce(max(seq), 0) AS s FROM extraction_job").get() as { s: number }).s;
  const listener = new ExtractionListener(settings, () => now);
  const lane: Lane = extractionBatchOn(settings.memory, scope) ? "batch" : "live";
  const superseded = supersededHashes(settings);
  return db.transaction(() => {
    carryOver(db, hash, superseded, now);
    // A version with a result of a superseded prompt version keeps it (D436): no new job.
    const settled = settledBySuperseded(db, superseded, settings.ruleset, requeue);
    // A profile that comes back (A, B, A) finds its own jobs ended by the sweep: they run again.
    const revived = db
      .prepare(
        `UPDATE extraction_job SET state = 'queued', outcome = NULL, attempts = 0, invalid_attempts = 0, remedy = NULL, lane = ?, batch_id = NULL,
           ${NEW_PASS}, updated_at = ?
         WHERE profile_hash = ? AND state = 'failed'
           AND (json_extract(outcome, '$.error') = 'profile-replaced'
             OR (? AND json_extract(outcome, '$.error') LIKE '${DELIVER_FAILED}:%')
             OR (? AND json_extract(outcome, '$.error') = '${LEASE_EXPIRED}'))`,
      )
      .run(lane, iso(now), hash, requeue.faults === true ? 1 : 0, requeue.expired === true ? 1 : 0).changes;
    const secret = requeueSecretRejected(db, hash, settings.ruleset, now, lane);
    for (const v of versions.filter((x) => !settled.kept.has(JSON.stringify([x.source_id, x.version])))) listener.stored(db, { scope, source_id: v.source_id, version: v.version, extract: mayExtract(db, scope, v.source_id, settings) }, lane);
    const opened = db.prepare("SELECT source_id, source_version FROM extraction_job WHERE profile_hash = ? AND seq > ? AND state <> 'skipped'").all(hash, lastSeq) as {
      source_id: string;
      source_version: number;
    }[];
    const supersededSecret = opened.filter((j) => settled.secret.has(JSON.stringify([j.source_id, j.source_version]))).length;
    return { created: revived + secret + (db.prepare("SELECT count(*) AS n FROM extraction_job").get() as { n: number }).n - before, secret: secret + supersededSecret };
  })();
}

/**
 * Queues again the jobs of `hash` that the secret scan of another or an unknown ruleset rejected (D411): the cause,
 * the ruleset, has changed by definition, unlike a fault of the service. A rerun stamps the active ruleset, so the
 * next call finds nothing. The entries of the first run go, since a shorter rerun would leave rows beside its own;
 * the usage stays, it was spent, and the rerun starts a new pass (D438), so the grant counts only its own tokens.
 */
export function requeueSecretRejected(db: Db, hash: string, ruleset: string, now: Date, lane: Lane = "live"): number {
  return db.transaction(() => {
    const ids = db
      .prepare(
        `SELECT id FROM extraction_job WHERE profile_hash = ? AND state = 'rejected_output' AND rejected_code = 'secret-detected'
           AND rejected_ruleset IS NOT ?`,
      )
      .pluck()
      .all(hash, ruleset) as string[];
    const entries = db.prepare("DELETE FROM extraction_entry WHERE job_id = ?");
    const queue = db.prepare(
      `UPDATE extraction_job SET state = 'queued', outcome = NULL, remedy = NULL, attempts = 0, invalid_attempts = 0, rejected_code = NULL,
         rejected_ruleset = NULL, lane = ?, batch_id = NULL, ${NEW_PASS}, updated_at = ? WHERE id = ?`,
    );
    for (const id of ids) {
      entries.run(id);
      queue.run(lane, iso(now), id);
    }
    return ids.length;
  })();
}

/** Jobs `requeueCut` queued, by why their version was read only in part, and the token-limit jobs it held back (D438). */
export interface CutRequeue {
  token_limit: number;
  attachments_not_read: number;
  /** Token-limit jobs whose kind's `max_tokens_per_job` is still no higher than the limit they ran into. */
  token_limit_held: number;
  /** Jobs that ran out of their estimate (D451), queued because the estimate in force gives more than their mark. */
  estimate_exhausted: number;
  /** Jobs that ran out of their estimate while the estimate in force gives no more than their mark: they would again. */
  estimate_exhausted_held: number;
}

interface CutJob {
  id: string;
  source_id: string;
  source_version: number;
  profile_hash: string;
  kind: string | null;
  reason: "token_limit" | "attachments_not_read" | "estimate_exhausted";
  ran_into: number | null;
}

/**
 * Queues again, under the current profile, the versions a job read only in part (D438): jobs ended as
 * `failed(token-limit:<n>)`, and results of a superseded prompt version that name `attachments_not_read` (D414; since
 * D436 nothing writes it, so only a superseded hash has them). Only the operator's `extraction backfill --cut` calls it.
 * A token-limit job is held back while `max_tokens_per_job` of its kind is no higher than the `<n>` it ran into, as
 * `doctor` judges it (`extraction-token-limit`): it would end there again. A job of a superseded hash stays as the
 * result of its version under that hash, with its entries and usage, and the version, unless a later superseded job
 * answered it meanwhile (D476), gets a new job of the current
 * hash, as `backfill` creates for any version without one; so the provenance of the old run stays true. A `token-limit`
 * job of the current hash runs again in place; its entries go and its usage stays, as in `requeueSecretRejected`,
 * below the mark of the new pass, so its grant is the whole limit again. A version that already has a job of the
 * current hash gets nothing, so a second call queues nothing. Lane as in `backfill`.
 */
export function requeueCut(db: Db, scope: string, settings: ExtractionSettings, now: Date): CutRequeue {
  const out: CutRequeue = { token_limit: 0, attachments_not_read: 0, token_limit_held: 0, estimate_exhausted: 0, estimate_exhausted_held: 0 };
  const hash = currentProfileHash(settings);
  if (hash === null) return out;
  const lane: Lane = extractionBatchOn(settings.memory, scope) ? "batch" : "live";
  const listener = new ExtractionListener(settings, () => now);
  const limits = settings.memory.extraction.max_tokens_per_job;
  const mark = estimateMark(inputFactorIn(settings, scope, lane));
  const tokenLimit = `${TOKEN_LIMIT}:[0-9]*`;
  const exhausted = `${TOKEN_ESTIMATE_EXHAUSTED}:[0-9]*`;
  const superseded = JSON.stringify(supersededHashes(settings));
  return db.transaction(() => {
    const jobs = db
      .prepare(
        `SELECT id, source_id, source_version, profile_hash, ${KIND_OF_JOB} AS kind,
           CASE WHEN state <> 'failed' THEN 'attachments_not_read'
             WHEN json_extract(outcome, '$.error') GLOB ? THEN 'token_limit' ELSE 'estimate_exhausted' END AS reason,
           CASE WHEN state = 'failed'
             THEN CAST(substr(json_extract(outcome, '$.error'), instr(json_extract(outcome, '$.error'), ':') + 1) AS INTEGER) END AS ran_into
         FROM extraction_job
         WHERE (profile_hash = ? AND state = 'failed' AND (json_extract(outcome, '$.error') GLOB ? OR json_extract(outcome, '$.error') GLOB ?))
           OR (profile_hash IN (SELECT value FROM json_each(?)) AND ${NEWEST_SUPERSEDED}
             AND ((state = 'failed' AND (json_extract(outcome, '$.error') GLOB ? OR json_extract(outcome, '$.error') GLOB ?))
               OR (state IN ('done','empty') AND json_extract(outcome, '$.attachments_not_read') IS NOT NULL)))
         ORDER BY seq`,
      )
      .all(tokenLimit, hash, tokenLimit, exhausted, superseded, superseded, tokenLimit, exhausted) as CutJob[];
    const entries = db.prepare("DELETE FROM extraction_entry WHERE job_id = ?");
    const queue = db.prepare(
      `UPDATE extraction_job SET state = 'queued', outcome = NULL, remedy = NULL, attempts = 0, invalid_attempts = 0, lane = ?, batch_id = NULL, ${NEW_PASS}, updated_at = ? WHERE id = ?`,
    );
    const has = db.prepare("SELECT 1 FROM extraction_job WHERE source_id = ? AND source_version = ? AND profile_hash = ?");
    for (const job of jobs) {
      // Two superseded jobs of one version give it one new job; a version with a job of the current hash gets none.
      if (job.profile_hash !== hash && has.get(job.source_id, job.source_version, hash) !== undefined) continue;
      if (job.reason === "token_limit" && job.ran_into !== null && limits[extractionKindOf(job.kind, job.id)] <= job.ran_into) {
        out.token_limit_held += 1;
        continue;
      }
      // The very estimate a job ran out of would end it again (D451). Any other mark queues it: a larger one grants more,
      // and a smaller one mostly means another runner with another yardstick, external to internal or to the batch lane.
      if (job.reason === "estimate_exhausted" && job.ran_into !== null && mark === job.ran_into) {
        out.estimate_exhausted_held += 1;
        continue;
      }
      if (job.profile_hash === hash) {
        entries.run(job.id);
        queue.run(lane, iso(now), job.id);
      } else {
        listener.stored(db, { scope, source_id: job.source_id, version: job.source_version, extract: mayExtract(db, scope, job.source_id, settings) }, lane);
      }
      out[job.reason] += 1;
    }
    return out;
  })();
}

/** What the rehash rewrote: jobs and the rulesets they were stored under. */
export interface Rehash {
  jobs: number;
  rulesets: string[];
}

/**
 * Rewrites the stored `profile_hash` of the current prompt, model and kinds from the formula with the ruleset to
 * the one without (D411), once per scope file while the marker of migration 0034 stands; the scope store calls it
 * right after the migrations of an open (`rehashOnOpen`). Per version only the row
 * of the newest ruleset `r1` up to the active one is rewritten, and only when the version has no row of the new
 * hash: the unique key holds one row per hash. A rewritten rejection learns its ruleset. Other rows keep their
 * hash and stay inert like any replaced profile. Null while extraction has no profile: the marker stays.
 */
export function rehashProfiles(db: Db, settings: ExtractionSettings): Rehash | null {
  const marked = db.prepare("SELECT 1 FROM extraction_rehash").get() !== undefined;
  const profile = profileOf(settings);
  if (!marked || profile === null) return null;
  // A malformed ruleset must not remove the marker with nothing rewritten.
  const current = Number(RulesetVersion.parse(settings.ruleset).slice(1));
  const rulesets = new Map<string, string>();
  for (let r = 1; r <= current; r++) rulesets.set(rulesetProfileHash(profile, `r${String(r)}`), `r${String(r)}`);
  const hash = profileHash(profile);
  return db.transaction(() => {
    const rows = db
      .prepare(`SELECT id, source_id, source_version, profile_hash, state FROM extraction_job WHERE profile_hash IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...rulesets.keys()])) as Pick<JobRow, "id" | "source_id" | "source_version" | "profile_hash" | "state">[];
    const newest = new Map<string, { row: (typeof rows)[number]; r: number }>();
    for (const row of rows) {
      const r = Number((rulesets.get(row.profile_hash) ?? "r0").slice(1));
      const key = JSON.stringify([row.source_id, row.source_version]);
      const held = newest.get(key);
      if (held === undefined || held.r < r) newest.set(key, { row, r });
    }
    const taken = db.prepare("SELECT 1 FROM extraction_job WHERE source_id = ? AND source_version = ? AND profile_hash = ?");
    const rewrite = db.prepare(
      "UPDATE extraction_job SET profile_hash = ?, rejected_ruleset = CASE WHEN state = 'rejected_output' THEN ? ELSE rejected_ruleset END WHERE id = ?",
    );
    const used = new Set<string>();
    let jobs = 0;
    for (const { row, r } of newest.values()) {
      if (taken.get(row.source_id, row.source_version, hash) !== undefined) continue;
      rewrite.run(hash, `r${String(r)}`, row.id);
      used.add(`r${String(r)}`);
      jobs++;
    }
    db.prepare("DELETE FROM extraction_rehash").run();
    return { jobs, rulesets: [...used].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))) };
  })();
}

/** What `kindHealth` reports of one kind of source. */
export interface KindHealth {
  open: number;
  token_limit: Record<string, number>;
  /** Failed jobs of the current profile that ran out of their estimate (D451), by the mark of that estimate. */
  estimate_exhausted: Record<string, number>;
  /** Jobs of the current profile waiting as `job-limit` (D436), by the need they wait with. */
  job_limit: Record<string, number>;
}

/**
 * Per kind of source: jobs waiting for or holding a claim (a `batched` job belongs to its batch), failed jobs of `hash`
 * by the token limit they ran into, and jobs of `hash` waiting as `job-limit` by their need.
 */
export function kindHealth(db: Db, hash: string | null): Record<ExtractionSourceKind, KindHealth> {
  const out = Object.fromEntries(EXTRACTION_SOURCE_KINDS.map((k) => [k, { open: 0, token_limit: {}, estimate_exhausted: {}, job_limit: {} }])) as Record<ExtractionSourceKind, KindHealth>;
  const open = db
    .prepare(`SELECT ${KIND_OF_JOB} AS kind, count(*) AS n FROM extraction_job WHERE state IN ('queued','claimed','retry_wait','budget') GROUP BY 1`)
    .all() as { kind: string | null; n: number }[];
  for (const o of open) out[extractionKindOf(o.kind, "open")].open = o.n;
  if (hash === null) return out;
  const ended = db
    .prepare(
      `SELECT ${KIND_OF_JOB} AS kind, substr(json_extract(outcome, '$.error'), ?) AS tokens, count(*) AS n FROM extraction_job
       WHERE state = 'failed' AND profile_hash = ? AND json_extract(outcome, '$.error') GLOB ? GROUP BY 1, 2`,
    )
    .all(TOKEN_LIMIT.length + 2, hash, `${TOKEN_LIMIT}:[0-9]*`) as { kind: string | null; tokens: string; n: number }[];
  for (const e of ended) out[extractionKindOf(e.kind, "failed")].token_limit[e.tokens] = e.n;
  const short = db
    .prepare(
      `SELECT ${KIND_OF_JOB} AS kind, substr(json_extract(outcome, '$.error'), ?) AS mark, count(*) AS n FROM extraction_job
       WHERE state = 'failed' AND profile_hash = ? AND json_extract(outcome, '$.error') GLOB ? GROUP BY 1, 2`,
    )
    .all(TOKEN_ESTIMATE_EXHAUSTED.length + 2, hash, `${TOKEN_ESTIMATE_EXHAUSTED}:[0-9]*`) as { kind: string | null; mark: string; n: number }[];
  for (const e of short) out[extractionKindOf(e.kind, "failed")].estimate_exhausted[e.mark] = e.n;
  const waiting = db
    .prepare(
      `SELECT ${KIND_OF_JOB} AS kind, json_extract(outcome, '$.need') AS need, count(*) AS n FROM extraction_job
       WHERE state = 'budget' AND profile_hash = ? AND json_extract(outcome, '$.reason') = 'job-limit' GROUP BY 1, 2`,
    )
    .all(hash) as { kind: string | null; need: number; n: number }[];
  for (const j of waiting) out[extractionKindOf(j.kind, "budget")].job_limit[String(j.need)] = j.n;
  return out;
}

/**
 * A re-extraction after a profile change stands still once no job of the current profile has ended for this long while
 * its first job is older: a batch takes up to 24 hours and its correction run another round.
 */
export const STALL_HOURS = 2 * RESULT_DEADLINE_HOURS;

const RESULT_STATES = "('done','empty','skipped','failed','budget','rejected_output')";

/**
 * Per stored version: first extractions overdue since `cutoff`, and the versions an older profile extracted, without
 * and with a result of the current profile. A profile change makes every stored version due again at once; that is
 * progress to report, not a deadline missed.
 */
function versionHealth(db: Db, hash: string, superseded: readonly string[], cutoff: string): { first: number; open: number; done: number } {
  const current = JSON.stringify([hash, ...superseded]);
  return db
    .prepare(
      `SELECT coalesce(sum(NOT reextraction AND NOT ended AND fetched_at <= ?), 0) AS first, coalesce(sum(reextraction AND NOT ended), 0) AS open,
         coalesce(sum(reextraction AND ended), 0) AS done
       FROM (
         SELECT v.fetched_at,
           EXISTS (SELECT 1 FROM extraction_job j WHERE j.source_id = v.source_id AND j.source_version = v.version
             AND j.profile_hash NOT IN (SELECT value FROM json_each(?))) AS reextraction,
           EXISTS (SELECT 1 FROM extraction_job j WHERE j.source_id = v.source_id AND j.source_version = v.version
             AND j.profile_hash IN (SELECT value FROM json_each(?)) AND j.state IN ${RESULT_STATES}) AS ended
         FROM (SELECT id AS source_id, 1 AS version, fetched_at FROM source WHERE kind <> 'manual'
               UNION ALL SELECT source_id, version, fetched_at FROM source_version) v)`,
    )
    .get(cutoff, current, current) as { first: number; open: number; done: number };
}

/**
 * No re-extraction job of the current profile ended within `STALL_HOURS`, and the oldest of them was created before
 * that. Only jobs of versions an older profile extracted count: a fresh mail ending on the live lane is no progress of
 * the re-extraction.
 */
function reextractionStalled(db: Db, hash: string, now: Date): boolean {
  const since = iso(new Date(now.getTime() - STALL_HOURS * 3_600_000));
  const row = db
    .prepare(
      `SELECT min(created_at) AS first, max(CASE WHEN state IN ${RESULT_STATES} THEN updated_at END) AS last FROM extraction_job j
       WHERE profile_hash = ? AND EXISTS (SELECT 1 FROM extraction_job o WHERE o.source_id = j.source_id AND o.source_version = j.source_version AND o.profile_hash <> ?)`,
    )
    .get(hash, hash) as { first: string | null; last: string | null };
  return row.first !== null && row.first <= since && (row.last === null || row.last < since);
}

export interface ExtractionHealth {
  states: Partial<Record<JobState, number>>;
  /**
   * Versions stored more than `RESULT_DEADLINE_HOURS` ago without a result of the current profile: `doctor` red. A
   * version an older profile extracted counts only while its re-extraction stands still (`STALL_HOURS`).
   */
  overdue: number;
  /** Versions an older profile extracted: still without a result of the current profile, and with one. */
  reextraction: { open: number; done: number };
  over_volume: number;
  /**
   * Failed jobs of the current profile by error code, and of a superseded prompt version where they are the newest job
   * of a version without one of the current profile (D476); a `deliver-failed:` code is a fault of the service.
   */
  failed: Record<string, number>;
  spent_usd_month: number;
}

/** `superseded`: hashes whose ended jobs count as results of the current profile (D436). */
export function health(db: Db, hash: string | null, zone: string, now: Date, superseded: readonly string[] = []): ExtractionHealth {
  const states = Object.fromEntries(
    (db.prepare("SELECT state, count(*) AS n FROM extraction_job GROUP BY state").all() as { state: JobState; n: number }[]).map((r) => [r.state, r.n]),
  ) as Partial<Record<JobState, number>>;
  const cutoff = iso(new Date(now.getTime() - RESULT_DEADLINE_HOURS * 3_600_000));
  const versions = hash === null ? { first: 0, open: 0, done: 0 } : versionHealth(db, hash, superseded, cutoff);
  const overdue = versions.first + (hash !== null && versions.open > 0 && reextractionStalled(db, hash, now) ? versions.open : 0);
  const overVolume = (db.prepare("SELECT count(*) AS n FROM extraction_job WHERE over_volume = 1").get() as { n: number }).n;
  const failed =
    hash === null
      ? []
      : (db
          .prepare(
            `SELECT coalesce(json_extract(outcome, '$.error'), 'unknown') AS error, count(*) AS n FROM extraction_job
             WHERE state = 'failed' AND (profile_hash = ? OR (profile_hash IN (SELECT value FROM json_each(?)) AND ${NEWEST_SUPERSEDED}
               AND NOT EXISTS (SELECT 1 FROM extraction_job c WHERE c.source_id = extraction_job.source_id
                 AND c.source_version = extraction_job.source_version AND c.profile_hash = ?)))
             GROUP BY 1 ORDER BY 1`,
          )
          .all(hash, JSON.stringify(superseded), JSON.stringify(superseded), hash) as { error: string; n: number }[]);
  return { states, overdue, reextraction: { open: versions.open, done: versions.done }, over_volume: overVolume, failed: Object.fromEntries(failed.map((r) => [r.error, r.n])), spent_usd_month: spentUsd(db, zone, now) };
}
