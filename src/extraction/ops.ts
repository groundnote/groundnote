import { extractionBudgetUsd } from "../config/memory/index.js";
import type { Db } from "../db/connection.js";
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
  };
}

/**
 * After a profile change: one job per stored version that has none under the current profile, and the
 * jobs a fault of the service ended. `expired` also queues the jobs whose lease ran out after the last retry.
 */
export function extractionBackfill(db: Db, scope: string, settings: ExtractionSettings, now: Date, expired = false): BackfillAnswer {
  if (currentProfileHash(settings) === null) return { scope, created: 0 };
  // D411: the stored hashes move first, or every version stored under the old formula would get a job.
  rehashProfiles(db, settings);
  return { scope, created: backfill(db, scope, settings, now, { faults: true, expired }) };
}

