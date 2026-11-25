import { BATCH_PRICE_FACTOR, EXTRACTION_SOURCE_KINDS, extractionBatchOn, extractionBudgetUsd, maxCostUsd, priceOf, reservationsUsd } from "../config/memory/index.js";
import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";
import { batchHealth } from "./batch.js";
import { estimateMark, grantEstimateUsd, MAX_WINDOWS } from "./estimate.js";
import { backfill, extractionKindOf, grantedTokens, health, inputFactorIn, KIND_OF_JOB, kindHealth, measureOpen, openReservationsUsd, rehashProfiles, requeueCut } from "./jobs.js";
import type { BackfillAnswer, BackfillRequest, ExtractionStatus } from "./ops-schemas.js";
import { currentProfileHash, supersededHashes, type ExtractionSettings } from "./profile.js";

/** What the ops routes `GET /ops/extraction/:scope` and `POST /ops/extraction/:scope/backfill` answer. */
export function extractionStatus(db: Db, scope: string, settings: ExtractionSettings, now: Date): ExtractionStatus {
  const hash = currentProfileHash(settings);
  const h = health(db, hash, settings.zone, now, supersededHashes(settings));
  const limits = settings.memory.extraction.max_tokens_per_job;
  const limit = reservationsUsd(settings.memory.extraction);
  const reserves = limit === undefined ? undefined : openReservationsUsd(db, { reserveUsd: limit, limits });
  const kinds = kindHealth(db, hash);
  return {
    scope,
    enabled: hash !== null,
    profile_hash: hash,
    states: h.states,
    overdue: h.overdue,
    reextraction: h.reextraction,
    batches: batchHealth(db, now),
    over_volume: h.over_volume,
    failed: h.failed,
    spent_usd_month: h.spent_usd_month,
    cap_usd_month: extractionBudgetUsd(settings.memory, scope),
    max_tokens_per_job: Math.max(...EXTRACTION_SOURCE_KINDS.map((k) => limits[k])),
    estimate_mark: estimateMark(inputFactorIn(settings, scope, extractionBatchOn(settings.memory, scope) ? "batch" : "live")),
    reserve_usd_job: reserves === undefined ? null : Math.max(...EXTRACTION_SOURCE_KINDS.map((k) => reserves[k])),
    source_kinds: Object.fromEntries(
      EXTRACTION_SOURCE_KINDS.map((k) => [k, { max_tokens_per_job: limits[k], reserve_usd_job: reserves?.[k] ?? null, ...kinds[k] }]),
    ) as ExtractionStatus["source_kinds"],
  };
}

/**
 * After a profile change: one job per stored version that has none under the current profile, and the
 * jobs a fault of the service ended. `expired` also queues the jobs whose lease ran out after the last retry. `cut`
 * queues only the versions a job read in part (D438), counted per reason, and nothing of the plain backfill: that one
 * may follow a decision of its own (a model, a budget). `dry_run` answers the same counts and keeps nothing.
 */
export function extractionBackfill(db: Db, scope: string, settings: ExtractionSettings, now: Date, requeue: BackfillRequest = {}): BackfillAnswer {
  if (requeue.dry_run === true) return dryRun(db, scope, settings, now, requeue);
  return db.transaction(() => queue(db, scope, settings, now, requeue))();
}

function queue(db: Db, scope: string, settings: ExtractionSettings, now: Date, requeue: BackfillRequest): BackfillAnswer {
  if (requeue.cut === true) {
    const cut = requeueCut(db, scope, settings, now);
    return { scope, created: cut.token_limit + cut.attachments_not_read + cut.estimate_exhausted, cut };
  }
  const { created, secret } = backfill(db, scope, settings, now, { faults: true, expired: requeue.expired === true });
  return { scope, created, secret_requeued: secret };
}

const OPEN = new Set(["queued", "retry_wait", "budget"]);

/**
 * Runs the very statements of the real call inside a transaction it always rolls back, so the count can never differ
 * from what the call would queue. The jobs it queued are measured from their text (`claimNeed`) before the rollback.
 */
function dryRun(db: Db, scope: string, settings: ExtractionSettings, now: Date, requeue: BackfillRequest): BackfillAnswer {
  const states = (): Map<string, string> =>
    new Map((db.prepare("SELECT id, state FROM extraction_job").all() as { id: string; state: string }[]).map((r) => [r.id, r.state]));
  db.exec("BEGIN");
  try {
    const before = states();
    const answer = queue(db, scope, settings, now, requeue);
    const queued = [...states()].filter(([id, state]) => OPEN.has(state) && before.get(id) !== state);
    measureOpen(db, scope, settings);
    return { ...answer, dry_run: previewOf(db, scope, settings, queued, before) };
  } finally {
    // SQLite may have rolled back on its own after an I/O or full-disk error; a second ROLLBACK would hide that error.
    if (db.inTransaction) db.exec("ROLLBACK");
  }
}

/**
 * Prices a job twice, at the batch price on the batch lane (D415): `max_usd` as its claim reserves it, its granted tokens
 * at the dearest rate, the bound; `estimate_usd` by the split of the estimate (`grantEstimateUsd`, D446), what it is
 * expected to cost. A job not measured has no split and is estimated at the bound.
 */
function previewOf(
  db: Db,
  scope: string,
  settings: ExtractionSettings,
  queued: readonly [string, string][],
  before: ReadonlyMap<string, string>,
): NonNullable<BackfillAnswer["dry_run"]> {
  const extraction = settings.memory.extraction;
  const price = priceOf(extraction);
  const batchOn = extractionBatchOn(settings.memory, scope);
  const need = db.prepare(`SELECT need_tokens AS need, windows, lane, ${KIND_OF_JOB} AS kind FROM extraction_job WHERE id = ?`);
  const out = { versions_without_job: 0, queued_again: 0, over_limit: 0, need_tokens: 0, max_usd: price === undefined ? null : 0, estimate_usd: price === undefined ? null : 0 };
  for (const [id] of queued) {
    if (before.has(id)) out.queued_again += 1;
    else out.versions_without_job += 1;
    const row = need.get(id) as { need: number | null; windows: number | null; lane: string; kind: string | null };
    const kind = extractionKindOf(row.kind, id);
    const limit = extraction.max_tokens_per_job[kind];
    if ((row.windows ?? 0) > MAX_WINDOWS || (row.need ?? 0) > limit) {
      out.over_limit += 1;
      continue;
    }
    const granted = grantedTokens(row.need, limit);
    out.need_tokens += granted;
    const factor = batchOn && row.lane === "batch" ? BATCH_PRICE_FACTOR : 1;
    if (price === undefined || out.max_usd === null || out.estimate_usd === null) continue;
    out.max_usd += maxCostUsd(granted, price) * factor;
    out.estimate_usd += (row.windows === null ? maxCostUsd(granted, price) : grantEstimateUsd(granted, row.windows, price)) * factor;
  }
  return out;
}

/**
 * The `afterMigrate` of the scope store (D411): every open of a scope file rewrites the stored profile hashes while
 * the marker of migration 0034 stands, before any reader or writer of the scope sees them, so `extraction status`,
 * `doctor`, the claim and the backfill all find the new formula. No loop of its own at start, which would open every
 * file ahead of its first request.
 */
export function rehashOnOpen(settings: ExtractionSettings, log: Logger): (scope: string, db: Db) => void {
  return (scope, db) => {
    const moved = rehashProfiles(db, settings);
    if (moved !== null) log.info("extraction-profile-rehash", { scope, jobs: moved.jobs, rulesets: moved.rulesets.join(",") });
  };
}
