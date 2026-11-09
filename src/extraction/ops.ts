import { extractionBudgetUsd, reservationUsd } from "../config/memory/index.js";
import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";
import { backfill, health, rehashProfiles } from "./jobs.js";
import type { BackfillAnswer, ExtractionStatus } from "./ops-schemas.js";
import { currentProfileHash, type ExtractionSettings } from "./profile.js";

/** What the ops routes `GET /ops/extraction/:scope` and `POST /ops/extraction/:scope/backfill` answer. */
export function extractionStatus(db: Db, scope: string, settings: ExtractionSettings, now: Date): ExtractionStatus {
  const hash = currentProfileHash(settings);
  const h = health(db, hash, settings.zone, now);
  return {
    scope,
    enabled: hash !== null,
    profile_hash: hash,
    states: h.states,
    overdue: h.overdue,
    over_volume: h.over_volume,
    failed: h.failed,
    spent_usd_month: h.spent_usd_month,
    cap_usd_month: extractionBudgetUsd(settings.memory, scope),
    max_tokens_per_job: settings.memory.extraction.max_tokens_per_job,
    reserve_usd_job: reservationUsd(settings.memory.extraction) ?? null,
  };
}

/**
 * After a profile change: one job per stored version that has none under the current profile, and the
 * jobs a fault of the service ended. `expired` also queues the jobs whose lease ran out after the last retry.
 */
export function extractionBackfill(db: Db, scope: string, settings: ExtractionSettings, now: Date, expired = false): BackfillAnswer {
  return { scope, created: currentProfileHash(settings) === null ? 0 : backfill(db, scope, settings, now, { faults: true, expired }) };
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
