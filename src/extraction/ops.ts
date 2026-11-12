import { EXTRACTION_SOURCE_KINDS, extractionBudgetUsd, reservationsUsd } from "../config/memory/index.js";
import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";
import { batchHealth } from "./batch.js";
import { backfill, health, kindHealth, openReservationsUsd, rehashProfiles, requeueCut } from "./jobs.js";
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
    reserve_usd_job: reserves === undefined ? null : Math.max(...EXTRACTION_SOURCE_KINDS.map((k) => reserves[k])),
    source_kinds: Object.fromEntries(
      EXTRACTION_SOURCE_KINDS.map((k) => [k, { max_tokens_per_job: limits[k], reserve_usd_job: reserves?.[k] ?? null, ...kinds[k] }]),
    ) as ExtractionStatus["source_kinds"],
  };
}

/**
 * After a profile change: one job per stored version that has none under the current profile, and the
 * jobs a fault of the service ended. `expired` also queues the jobs whose lease ran out after the last retry; `cut` also
 * the versions a job read only in part (D438), counted per reason and within `created`.
 */
export function extractionBackfill(db: Db, scope: string, settings: ExtractionSettings, now: Date, requeue: BackfillRequest = {}): BackfillAnswer {
  return db.transaction(() => {
    const cut = requeue.cut === true ? requeueCut(db, scope, settings, now) : null;
    const created = backfill(db, scope, settings, now, { faults: true, expired: requeue.expired === true });
    return cut === null ? { scope, created } : { scope, created: created + cut.token_limit + cut.attachments_not_read, cut };
  })();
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
