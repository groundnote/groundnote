import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  DELIVER_FAILED,
  RESULT_DEADLINE_HOURS,
  RETRY_DELAYS_S,
  profileHash,
  rulesetProfileHash,
  RulesetVersion,
  TOKEN_LIMIT,
  type ExtractionOutcome,
  type JobState,
  type RejectCode,
  type Usage,
} from "../contracts/extraction.js";
import { EXTRACTION_SOURCE_KINDS, type ExtractionSourceKind } from "../config/memory/index.js";
import type { Db } from "../db/connection.js";
import { monthIn } from "../search/rerank/budget.js";
import { ExtractionListener } from "./listener.js";
import { LEASE_EXPIRED } from "./ops-schemas.js";
import { currentProfileHash, profileOf, type ExtractionSettings } from "./profile.js";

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
}

const COLUMNS = `id, source_id, source_version, profile_hash, state, attempts, invalid_attempts, next_attempt_at, lease_sha256, lease_until, remedy, over_volume, created_at,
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
 * Leases that ran out are transient failures; open jobs of a replaced profile end as `failed`. A `batched` job has no
 * lease and is not open here: it stays with its batch until the batch runner collects or cancels it (D415).
 */
export function sweep(db: Db, currentHash: string, now: Date): void {
  const expired = db
    .prepare("SELECT id, attempts FROM extraction_job WHERE state = 'claimed' AND lease_until <= ?")
    .all(iso(now)) as Pick<JobRow, "id" | "attempts">[];
  for (const row of expired) transientFailure(db, row, LEASE_EXPIRED, now);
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
 * The monthly cap of a scope and what each claimed job holds of it until it ends: the most a job of its kind can
 * be booked at (`maxCostUsd`), so jobs leased at the same time cannot pass the cap together.
 */
export interface ClaimCap {
  usd: number;
  reserveUsd: Readonly<Record<ExtractionSourceKind, number>>;
  zone: string;
}

const KIND_OF_JOB = "(SELECT kind FROM source WHERE id = extraction_job.source_id)";

/**
 * At the cap open jobs wait in `budget` and are never dropped; below it they are released (§2). The cap counts as
 * reached for a kind once the booked cost leaves no room for one reservation of it, so a meeting that no longer fits
 * this month holds no mail. Answers whether every kind is held. A cap of 0 holds every job, which is how an operator
 * pauses a scope without losing a version.
 */
export function applyBudget(db: Db, cap: ClaimCap, now: Date): boolean {
  const spent = spentUsd(db, cap.zone, now);
  const held = JSON.stringify(EXTRACTION_SOURCE_KINDS.filter((k) => spent >= cap.usd || spent + cap.reserveUsd[k] > cap.usd));
  db.prepare(
    `UPDATE extraction_job SET state = 'budget', outcome = '{"state":"budget"}', next_attempt_at = NULL, updated_at = ?
     WHERE (state = 'queued' OR (state = 'retry_wait' AND next_attempt_at <= ?)) AND ${KIND_OF_JOB} IN (SELECT value FROM json_each(?))`,
  ).run(iso(now), iso(now), held);
  db.prepare(`UPDATE extraction_job SET state = 'queued', outcome = NULL, updated_at = ? WHERE state = 'budget' AND ${KIND_OF_JOB} NOT IN (SELECT value FROM json_each(?))`).run(
    iso(now),
    held,
  );
  return (JSON.parse(held) as string[]).length === EXTRACTION_SOURCE_KINDS.length;
}

/**
 * The due jobs in their order up to the first that does not fit: booked cost, the reservation of every job claimed
 * now and the reservation of each job taken stay within the cap. Stopping there keeps the order; a claimed job's
 * reservation goes with its lease, whether it ends, waits for a retry or runs out. A `batched` job is not claimed and
 * holds no reservation here.
 */
function withinCap(db: Db, cap: ClaimCap, due: readonly JobRow[], now: Date): JobRow[] {
  const claimed = db
    .prepare(`SELECT ${KIND_OF_JOB} AS kind, count(*) AS n FROM extraction_job WHERE state = 'claimed' GROUP BY 1`)
    .all() as { kind: string | null; n: number }[];
  let held = spentUsd(db, cap.zone, now) + claimed.reduce((sum, c) => sum + c.n * cap.reserveUsd[extractionKindOf(c.kind, "claimed")], 0);
  const taken: JobRow[] = [];
  for (const row of due) {
    const reserve = cap.reserveUsd[row.source_kind];
    // Stop rather than skip: smaller jobs behind would overtake a large one for as long as they keep coming. Only the
    // reservations of running jobs block it, and they go with their leases; booked cost holds a kind in `budget` instead.
    if (held + reserve > cap.usd) break;
    held += reserve;
    taken.push(row);
  }
  return taken;
}

/**
 * Marks up to `limit` due jobs of the current profile as claimed, as many as `cap` has room for; nothing else can take
 * them now. A `batched` job is never due. With `skipBatchLane`, while batch is on for the scope, the jobs of the
 * `batch` lane wait for the batch runner; with batch off the single claim takes both lanes, so switching it off
 * strands no job (D415).
 */
export function claimDue(
  db: Db,
  hash: string,
  runner: string,
  limit: number,
  cap: ClaimCap,
  leaseSeconds: number,
  now: Date,
  { skipBatchLane = false }: { skipBatchLane?: boolean } = {},
): { row: JobRow; token: string }[] {
  return db.transaction(() => {
    const due = db
      .prepare(
        `SELECT ${COLUMNS} FROM extraction_job WHERE profile_hash = ? AND (state = 'queued' OR (state = 'retry_wait' AND next_attempt_at <= ?))
           AND (? = 0 OR lane = 'live')
         ORDER BY seq LIMIT ?`,
      )
      .all(hash, iso(now), skipBatchLane ? 1 : 0, limit) as (Omit<JobRow, "source_kind"> & { source_kind: string | null })[];
    const rows = withinCap(db, cap, due.map(parsedRow), now);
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

export function tokensUsed(db: Db, id: string): number {
  const row = db.prepare("SELECT coalesce(sum(input_tokens + output_tokens), 0) AS t FROM extraction_usage WHERE job_id = ?").get(id) as { t: number };
  return row.t;
}

/** A cache field the runner left out stays NULL: unknown, not zero (scope migration 0036). */
export function recordJobUsage(db: Db, id: string, usage: Usage, zone: string, now: Date): void {
  db.prepare(
    `INSERT INTO extraction_usage (job_id, month, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    monthIn(zone, now),
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_read_input_tokens ?? null,
    usage.cache_creation_input_tokens ?? null,
    usage.cost_usd,
    iso(now),
  );
}

/** A refused first output gives the runner its lease back for the one more attempt, carrying the remedy. */
export function holdForRetry(db: Db, id: string, mark: string, token: string, remedy: string, leaseSeconds: number, now: Date): string {
  const until = iso(plusSeconds(now, leaseSeconds));
  db.prepare(
    "UPDATE extraction_job SET invalid_attempts = invalid_attempts + 1, remedy = ?, lease_sha256 = ?, lease_until = ?, updated_at = ? WHERE id = ? AND state = 'claimed' AND lease_sha256 = ?",
  ).run(remedy, leaseHash(token), until, iso(now), id, mark);
  return until;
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
 * Jobs for every stored version that has none under the current profile, after a profile change (§2), and the
 * jobs of the current profile a secret scan of another ruleset rejected (D411). `requeue` also queues again
 * failed jobs whose cause lies outside the version; only the operator's `extraction backfill` sets it, so a
 * restart never reruns a cause nobody fixed.
 */
export function backfill(db: Db, scope: string, settings: ExtractionSettings, now: Date, requeue: Requeue = {}): number {
  const hash = currentProfileHash(settings);
  if (hash === null) return 0;
  const versions = db
    .prepare("SELECT id AS source_id, 1 AS version FROM source WHERE kind <> 'manual' UNION ALL SELECT source_id, version FROM source_version ORDER BY 1, 2")
    .all() as { source_id: string; version: number }[];
  const before = (db.prepare("SELECT count(*) AS n FROM extraction_job").get() as { n: number }).n;
  const listener = new ExtractionListener(settings, () => now);
  return db.transaction(() => {
    // A profile that comes back (A, B, A) finds its own jobs ended by the sweep: they run again.
    const revived = db
      .prepare(
        `UPDATE extraction_job SET state = 'queued', outcome = NULL, attempts = 0, invalid_attempts = 0, remedy = NULL, lane = 'live', batch_id = NULL,
           updated_at = ?
         WHERE profile_hash = ? AND state = 'failed'
           AND (json_extract(outcome, '$.error') = 'profile-replaced'
             OR (? AND json_extract(outcome, '$.error') LIKE '${DELIVER_FAILED}:%')
             OR (? AND json_extract(outcome, '$.error') = '${LEASE_EXPIRED}'))`,
      )
      .run(iso(now), hash, requeue.faults === true ? 1 : 0, requeue.expired === true ? 1 : 0).changes;
    const secret = requeueSecretRejected(db, hash, settings.ruleset, now);
    for (const v of versions) listener.stored(db, { scope, source_id: v.source_id, version: v.version, extract: mayExtract(db, scope, v.source_id, settings) });
    return revived + secret + (db.prepare("SELECT count(*) AS n FROM extraction_job").get() as { n: number }).n - before;
  })();
}

/**
 * Queues again the jobs of `hash` that the secret scan of another or an unknown ruleset rejected (D411): the cause,
 * the ruleset, has changed by definition, unlike a fault of the service. A rerun stamps the active ruleset, so the
 * next call finds nothing. The entries of the first run go, since a shorter rerun would leave rows beside its own;
 * the usage stays, it was spent.
 */
export function requeueSecretRejected(db: Db, hash: string, ruleset: string, now: Date): number {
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
         rejected_ruleset = NULL, lane = 'live', batch_id = NULL, updated_at = ? WHERE id = ?`,
    );
    for (const id of ids) {
      entries.run(id);
      queue.run(iso(now), id);
    }
    return ids.length;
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

/** Per kind of source: jobs waiting for or holding a claim (a `batched` job belongs to its batch), and failed jobs of `hash` by the token limit they ran into. */
export function kindHealth(db: Db, hash: string | null): Record<ExtractionSourceKind, { open: number; token_limit: Record<string, number> }> {
  const out = Object.fromEntries(EXTRACTION_SOURCE_KINDS.map((k) => [k, { open: 0, token_limit: {} }])) as Record<
    ExtractionSourceKind,
    { open: number; token_limit: Record<string, number> }
  >;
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
  return out;
}

export interface ExtractionHealth {
  states: Partial<Record<JobState, number>>;
  /** Versions stored more than `RESULT_DEADLINE_HOURS` ago without a result of the current profile: `doctor` red. */
  overdue: number;
  over_volume: number;
  /** Failed jobs of the current profile by error code; a `deliver-failed:` code is a fault of the service. */
  failed: Record<string, number>;
  spent_usd_month: number;
}

export function health(db: Db, hash: string | null, zone: string, now: Date): ExtractionHealth {
  const states = Object.fromEntries(
    (db.prepare("SELECT state, count(*) AS n FROM extraction_job GROUP BY state").all() as { state: JobState; n: number }[]).map((r) => [r.state, r.n]),
  ) as Partial<Record<JobState, number>>;
  const cutoff = iso(new Date(now.getTime() - RESULT_DEADLINE_HOURS * 3_600_000));
  const overdue =
    hash === null
      ? 0
      : (
          db
            .prepare(
              `SELECT count(*) AS n FROM (
                 SELECT id AS source_id, 1 AS version, fetched_at FROM source WHERE kind <> 'manual'
                 UNION ALL SELECT source_id, version, fetched_at FROM source_version) v
               WHERE v.fetched_at <= ? AND NOT EXISTS (
                 SELECT 1 FROM extraction_job j WHERE j.source_id = v.source_id AND j.source_version = v.version AND j.profile_hash = ?
                   AND j.state IN ('done','empty','skipped','failed','budget','rejected_output'))`,
            )
            .get(cutoff, hash) as { n: number }
        ).n;
  const overVolume = (db.prepare("SELECT count(*) AS n FROM extraction_job WHERE over_volume = 1").get() as { n: number }).n;
  const failed =
    hash === null
      ? []
      : (db
          .prepare(
            `SELECT coalesce(json_extract(outcome, '$.error'), 'unknown') AS error, count(*) AS n FROM extraction_job
             WHERE state = 'failed' AND profile_hash = ? GROUP BY 1 ORDER BY 1`,
          )
          .all(hash) as { error: string; n: number }[]);
  return { states, overdue, over_volume: overVolume, failed: Object.fromEntries(failed.map((r) => [r.error, r.n])), spent_usd_month: spentUsd(db, zone, now) };
}
