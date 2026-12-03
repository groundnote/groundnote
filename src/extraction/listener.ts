import type { ExtractionOutcome } from "../contracts/extraction.js";
import type { SourceVersionListener, SourceVersionStored, WriteConnection } from "../contracts/ports.js";
import { currentProfileHash, providerAllowed, type ExtractionSettings } from "./profile.js";

/**
 * The job of a stored source version, in the writer's transaction (docs/memory.md §2): a version and its
 * job exist together or not at all. Only `run` is available on the connection, so the next id is taken
 * in the same statement, and a repeat changes nothing through the unique key. A stored version is always on the `live`
 * lane, so a fresh mail never waits for a batch; only `backfill` passes the `batch` lane (D415).
 */
const INSERT_JOB = `
INSERT INTO extraction_job (seq, id, source_id, source_version, profile_hash, state, outcome, lane, created_at, updated_at)
SELECT coalesce(max(seq), 0) + 1, ? || '-j' || printf('%04d', coalesce(max(seq), 0) + 1), ?, ?, ?, ?, ?, ?, ?, ? FROM extraction_job WHERE true
ON CONFLICT (source_id, source_version, profile_hash) DO NOTHING`;

/** A job that ends at once still is the one result of its version; everything else waits for a runner. */
function initialOutcome(settings: ExtractionSettings, event: SourceVersionStored): ExtractionOutcome | null {
  if (!event.extract) return { state: "skipped", reason: "connector-extract-off" };
  if (!providerAllowed(settings, event.scope)) return { state: "skipped", reason: "provider-not-allowed" };
  return null;
}

export class ExtractionListener implements SourceVersionListener {
  constructor(
    private readonly settings: ExtractionSettings,
    private readonly now: () => Date,
  ) {}

  stored(tx: WriteConnection, event: SourceVersionStored, lane: "live" | "batch" = "live"): boolean {
    const hash = currentProfileHash(this.settings);
    if (hash === null) return false;
    const outcome = initialOutcome(this.settings, event);
    const at = this.now().toISOString();
    const written = tx.prepare(INSERT_JOB).run(
      event.scope,
      event.source_id,
      event.version,
      hash,
      outcome === null ? "queued" : outcome.state,
      outcome === null ? null : JSON.stringify(outcome),
      lane,
      at,
      at,
    );
    return outcome === null && written.changes > 0;
  }
}
