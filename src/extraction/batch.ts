import { randomBytes } from "node:crypto";
import { BATCH_PRICE_FACTOR, extractionBatchOn, reservationsUsd } from "../config/memory/index.js";
import type { ClaimedJob, Usage } from "../contracts/extraction.js";
import type { Db } from "../db/connection.js";
import { hasTombstone } from "../domain/source-read.js";
import type { Logger } from "../log.js";
import { BatchCallError, type BatchRequest, type BatchResult, type CollectedBatch, type ExtractionBatchClient } from "./anthropic-batch.js";
import { messageParams } from "./anthropic.js";
import {
  batchFailure,
  errorClass,
  jobById,
  jobsOfBatch,
  markBatched,
  reclaimBatched,
  recordJobUsage,
  releaseBatched,
  releaseClaim,
  replaceBatched,
  type JobRow,
} from "./jobs.js";
import { currentProfileHash, type ExtractionSettings } from "./profile.js";
import type { ExtractionService } from "./service.js";
import { addUsage } from "./usage.js";

/**
 * The batch runner (D415): backfill and re-extraction of the scopes with batch on go over the Message Batches API at
 * half the price. Per scope and tick it first moves its open batches on, read from the database so a new process takes
 * over where the last one stopped, then submits a new one when none is open. It claims through the service with every
 * check of the single claim and delivers through the unchanged `deliver`, so a batch result passes the same checks as
 * any other. Model text lives only in memory between collect and delivery; the batch is deleted at the provider right
 * after its results are read, since batches are not eligible for zero data retention and are kept 29 days otherwise.
 * Logs carry ids, counts and codes only.
 */

/** Jobs per submission and scope; with up to a few windows each this keeps a batch far below `BATCH_REQUESTS_MAX`. */
export const BATCH_JOBS_MAX = 100;
/**
 * Requests per submission. Their results, about 16 000 output tokens at the most and some 70 KB as JSON each, are below
 * 40 MB together, which the 10 minutes of a transfer move at 70 KB/s: the timeout of `collect` ends a stalled read only.
 */
export const BATCH_REQUESTS_MAX = 500;
/** Below this many output tokens per window a job does not fit a batch and takes the single claim (`too-large`). */
export const BATCH_MIN_WINDOW_TOKENS = 1000;
/** A batch without a provider id this long after its row was written is given up: the submit never answered. */
export const SUBMIT_GRACE_MS = 10 * 60_000;
/** Failed reads of an ended batch before it is deleted unread and its jobs count a failure. */
export const COLLECT_FAILURES_MAX = 3;

export interface BatchRow {
  id: string;
  provider_id: string | null;
  state: "submitting" | "in_progress" | "canceling" | "ended" | "collected" | "deleted" | "lost";
  requests: number;
  reserved_usd: number;
  submitted_at: string;
}

export interface BatchRunnerDeps {
  service: Pick<ExtractionService, "claimBatch" | "deliver">;
  client: ExtractionBatchClient;
  scopes: { open(scope: string): Db; exists(scope: string): boolean };
  settings: ExtractionSettings;
  log: Logger;
  now: () => Date;
}

/** A request id holds the job's number and the window, no scope and no text: `j0001_w1`. */
function customId(job: string, window: number): string {
  return `${job.slice(job.lastIndexOf("-j") + 1)}_w${String(window)}`;
}

/** Bytes of a request bound its input tokens from above, the output schema included. */
function requestBytes(model: string, prompt: ClaimedJob["windows"][number]["prompt"]): number {
  return Buffer.byteLength(JSON.stringify(messageParams(model, prompt, 1)));
}

const OPEN = "('submitting','in_progress','canceling','ended','collected')";

function openBatches(db: Db): BatchRow[] {
  return db.prepare(`SELECT id, provider_id, state, requests, reserved_usd, submitted_at FROM extraction_batch WHERE state IN ${OPEN} ORDER BY submitted_at, id`).all() as BatchRow[];
}

function setState(db: Db, id: string, state: BatchRow["state"], endedAt: string | null = null): void {
  db.prepare("UPDATE extraction_batch SET state = ?, ended_at = coalesce(ended_at, ?) WHERE id = ?").run(state, endedAt, id);
}

/** The windows of a job as its claim wrote them. */
function windowsOf(db: Db, job: string): number[] {
  return db.prepare("SELECT window_index FROM extraction_claim WHERE job_id = ? ORDER BY window_index").pluck().all(job) as number[];
}

function usageOf(result: BatchResult | undefined): Usage | undefined {
  return result !== undefined && "usage" in result ? result.usage : undefined;
}

function sum(usages: readonly (Usage | undefined)[]): Usage | null {
  return usages.reduce<Usage | null>((acc, u) => (u === undefined ? acc : acc === null ? u : addUsage(acc, u)), null);
}

/** The code a job counts for a request that did not succeed. */
function failureOf(result: BatchResult | undefined): string {
  if (result === undefined) return "batch-missing";
  if (result.type === "errored") return result.error === "unreadable" ? "batch-unreadable" : "batch-errored";
  return `batch-${result.type}`;
}

export class BatchRunner {
  /** Failed reads per batch; a restart begins the count anew, which only delays the give-up. */
  private readonly collectFailures = new Map<string, number>();

  constructor(private readonly deps: BatchRunnerDeps) {}

  async tick(): Promise<void> {
    for (const scope of this.deps.settings.scopes.map((s) => s.name)) {
      if (!this.deps.scopes.exists(scope)) continue;
      const db = this.deps.scopes.open(scope);
      try {
        await this.advance(scope, db);
        if (extractionBatchOn(this.deps.settings.memory, scope) && openBatches(db).length === 0) await this.submit(scope, db);
      } catch (error) {
        this.deps.log.error("extraction-batch-failed", { scope, error: errorClass(error) });
      }
    }
  }

  private async advance(scope: string, db: Db): Promise<void> {
    for (const row of openBatches(db)) {
      if (row.provider_id === null) {
        this.giveUpUnsubmitted(scope, db, row);
        continue;
      }
      if (row.state === "collected") {
        await this.remove(scope, db, row, row.provider_id);
        continue;
      }
      await this.poll(scope, db, row, row.provider_id);
    }
  }

  /** A row the submit never answered for (a crash or a lost answer): its jobs count a failure; a batch made after all is orphaned, see D415. */
  private giveUpUnsubmitted(scope: string, db: Db, row: BatchRow): void {
    if (this.deps.now().getTime() - Date.parse(row.submitted_at) < SUBMIT_GRACE_MS) return;
    this.failJobs(scope, db, row.id, jobsOfBatch(db, row.id), "batch-submit-unknown");
    setState(db, row.id, "lost");
    this.deps.log.warn("extraction-batch-lost", { scope, batch: row.id, reason: "submit-unknown" });
  }

  /** Cancels a batch whose scope switched batch off or one of whose sources was forgotten; collects an ended one. */
  private async poll(scope: string, db: Db, row: BatchRow, providerId: string): Promise<void> {
    try {
      const jobs = jobsOfBatch(db, row.id);
      const hash = currentProfileHash(this.deps.settings);
      // No job left means its profile was replaced before: the batch only waits for its DELETE.
      if (jobs.length === 0 || jobs.some((j) => j.profile_hash !== hash)) {
        await this.dropReplaced(scope, db, row, providerId, jobs);
        return;
      }
      if (row.state === "in_progress") {
        const reason = !extractionBatchOn(this.deps.settings.memory, scope) ? "switched-off" : jobsOfBatch(db, row.id).some((j) => hasTombstone(db, `source/${j.source_id}`)) ? "forgotten" : null;
        if (reason !== null) {
          await this.deps.client.cancel(providerId);
          setState(db, row.id, "canceling");
          this.deps.log.info("extraction-batch-cancel", { scope, batch: row.id, reason });
        }
      }
      const status = await this.deps.client.status(providerId);
      if (status.processing_status !== "ended") return;
      setState(db, row.id, "ended", status.ended_at ?? this.deps.now().toISOString());
      await this.collect(scope, db, row, providerId);
    } catch (error) {
      if (error instanceof BatchCallError && error.reason === "not-found") {
        this.lost(scope, db, row);
        return;
      }
      this.deps.log.warn("extraction-batch-call-failed", { scope, batch: row.id, error: error instanceof BatchCallError ? error.message : errorClass(error) });
    }
  }

  /**
   * A profile change while a batch runs (§2): its results would extract under the old profile, so the batch is canceled
   * and deleted unread, and its jobs end `failed(profile-replaced)` like the open jobs the sweep ends. The provider
   * deletes a batch only once it has ended, so the DELETE is repeated each tick until the cancel took effect.
   */
  private async dropReplaced(scope: string, db: Db, row: BatchRow, providerId: string, jobs: readonly JobRow[]): Promise<void> {
    const now = this.deps.now();
    if (row.state === "in_progress") {
      await this.deps.client.cancel(providerId);
      setState(db, row.id, "canceling");
      this.deps.log.info("extraction-batch-cancel", { scope, batch: row.id, reason: "profile-replaced" });
    }
    for (const job of jobs) replaceBatched(db, job.id, row.id, now);
    try {
      await this.deps.client.remove(providerId);
      setState(db, row.id, "deleted", now.toISOString());
    } catch (error) {
      this.deps.log.info("extraction-batch-delete-waits", { scope, batch: row.id, error: error instanceof BatchCallError ? error.message : errorClass(error) });
    }
  }

  /** The provider no longer knows the batch: its jobs go back to the queue without an attempt counted. */
  private lost(scope: string, db: Db, row: BatchRow): void {
    const now = this.deps.now();
    for (const job of jobsOfBatch(db, row.id)) releaseBatched(db, job.id, row.id, now);
    setState(db, row.id, "lost");
    this.deps.log.warn("extraction-batch-lost", { scope, batch: row.id, reason: "not-found" });
  }

  private async collect(scope: string, db: Db, row: BatchRow, providerId: string): Promise<void> {
    let collected: CollectedBatch;
    try {
      collected = await this.deps.client.collect(providerId);
    } catch (error) {
      if (error instanceof BatchCallError && error.reason === "not-found") throw error;
      const failures = (this.collectFailures.get(row.id) ?? 0) + 1;
      this.collectFailures.set(row.id, failures);
      this.deps.log.warn("extraction-batch-collect-failed", { scope, batch: row.id, failures, error: error instanceof BatchCallError ? error.message : errorClass(error) });
      if (failures < COLLECT_FAILURES_MAX) return;
      // The results stay unread: deleting them ends the 29 days at the provider, the jobs count a failure and run again.
      this.collectFailures.delete(row.id);
      this.failJobs(scope, db, row.id, jobsOfBatch(db, row.id), "batch-unreadable");
      setState(db, row.id, "collected");
      await this.remove(scope, db, row, providerId);
      return;
    }
    this.collectFailures.delete(row.id);
    const jobs = jobsOfBatch(db, row.id);
    const expected = new Set<string>();
    for (const job of jobs) await this.settle(scope, db, row.id, job, collected.results, expected);
    // Paid lines no job of this batch can take, a foreign id or none, still count against the cap of the scope.
    const foreign = [...collected.results].filter(([id]) => !expected.has(id));
    const stray = sum([collected.unattributed_usage ?? undefined, ...foreign.map(([, r]) => usageOf(r))]);
    const first = jobs[0];
    if (stray !== null && first !== undefined) recordJobUsage(db, first.id, stray, this.deps.settings.zone, this.deps.now());
    if (foreign.length + collected.unattributed > 0) {
      this.deps.log.warn("extraction-batch-unattributed", { scope, batch: row.id, lines: foreign.length + collected.unattributed });
    }
    setState(db, row.id, collected.deleted ? "deleted" : "collected");
    if (!collected.deleted) this.deps.log.warn("extraction-batch-delete-failed", { scope, batch: row.id });
  }

  /** One job of a collected batch: delivered when every window succeeded, else its paid usage booked and a failure counted. */
  private async settle(scope: string, db: Db, batchId: string, job: JobRow, results: ReadonlyMap<string, BatchResult>, expected: Set<string>): Promise<void> {
    const now = this.deps.now();
    const windows = windowsOf(db, job.id).map((index) => {
      const id = customId(job.id, index);
      expected.add(id);
      return { index, result: results.get(id) };
    });
    const usage = sum(windows.map((w) => usageOf(w.result)));
    const outputs = windows.flatMap((w) => (w.result?.type === "succeeded" ? [{ index: w.index, output: w.result.text }] : []));
    if (windows.length > 0 && outputs.length === windows.length && usage !== null) {
      const token = reclaimBatched(db, job.id, batchId, this.deps.settings.memory.extraction.claim_seconds, now);
      if (token === null) return;
      try {
        const answer = await this.deps.service.deliver(job.id, { lease: token, windows: outputs, usage });
        if (!answer.ok) this.deps.log.warn("extraction-batch-deliver-refused", { scope, job: job.id, error: answer.error });
        // The correction run waits for the next batch round with the remedy the job keeps.
        else if (answer.response.retry !== null) releaseClaim(db, job.id, token, this.deps.now());
      } catch (error) {
        // `deliver` has counted the attempt.
        this.deps.log.warn("extraction-batch-deliver-failed", { scope, job: job.id, error: errorClass(error) });
      }
      return;
    }
    if (usage !== null) recordJobUsage(db, job.id, usage, this.deps.settings.zone, now);
    const failed = windows.filter((w) => w.result?.type !== "succeeded");
    if (failed.length > 0 && failed.every((w) => w.result?.type === "canceled")) {
      releaseBatched(db, job.id, batchId, now);
      return;
    }
    this.failJobs(scope, db, batchId, [job], failureOf(failed.find((w) => w.result?.type !== "canceled")?.result));
  }

  private failJobs(scope: string, db: Db, batchId: string, jobs: readonly JobRow[], reason: string): void {
    for (const job of jobs) {
      if (batchFailure(db, job, batchId, reason, this.deps.now())) this.deps.log.info("extraction-batch-fallback", { scope, job: job.id, reason });
    }
  }

  private async remove(scope: string, db: Db, row: BatchRow, providerId: string): Promise<void> {
    try {
      await this.deps.client.remove(providerId);
      setState(db, row.id, "deleted");
    } catch (error) {
      this.deps.log.warn("extraction-batch-delete-failed", { scope, batch: row.id, error: error instanceof BatchCallError ? error.message : errorClass(error) });
    }
  }

  private async submit(scope: string, db: Db): Promise<void> {
    const reserves = reservationsUsd(this.deps.settings.memory.extraction);
    if (reserves === undefined) return;
    const now = this.deps.now();
    const claimed = await this.deps.service.claimBatch(scope, "batch", BATCH_JOBS_MAX);
    const requests: BatchRequest[] = [];
    const taken: { id: string; token: string }[] = [];
    let reserved = 0;
    for (const job of claimed) {
      const bytes = job.windows.reduce((n, w) => n + requestBytes(job.model, w.prompt), 0);
      // Windows run side by side in a batch, so each gets an even share of what the job has left (the single runner passes the rest on).
      const perWindow = Math.floor((job.max_tokens - bytes) / job.windows.length);
      if (perWindow < BATCH_MIN_WINDOW_TOKENS) {
        releaseClaim(db, job.job, job.lease, now, "live");
        this.deps.log.info("extraction-batch-fallback", { scope, job: job.job, reason: "too-large" });
        continue;
      }
      if (requests.length + job.windows.length > BATCH_REQUESTS_MAX) {
        releaseClaim(db, job.job, job.lease, now);
        continue;
      }
      for (const w of job.windows) requests.push({ custom_id: customId(job.job, w.pack.window.index), prompt: w.prompt, maxTokens: perWindow });
      taken.push({ id: job.job, token: job.lease });
      const row = jobById(db, job.job);
      // The claim held the cap at this reservation (`claimDue` with the batch lane); the batch holds it on until collected.
      reserved += (row === undefined ? Math.max(...Object.values(reserves)) : reserves[row.source_kind]) * BATCH_PRICE_FACTOR;
    }
    if (taken.length === 0) return;
    const id = `b${randomBytes(8).toString("hex")}`;
    // Written before the call: a crash after the provider made the batch leaves a row to resume or give up, never jobs without one.
    markBatched(db, { id, requests: requests.length, reserved_usd: reserved }, taken, now);
    let created: { id: string; expires_at: string };
    try {
      created = await this.deps.client.submit(requests);
    } catch (error) {
      this.submitFailed(scope, db, id, error);
      return;
    }
    db.prepare("UPDATE extraction_batch SET provider_id = ?, state = 'in_progress', expires_at = ? WHERE id = ? AND state = 'submitting'").run(created.id, created.expires_at, id);
    this.deps.log.info("extraction-batch-submitted", { scope, batch: id, jobs: taken.length, requests: requests.length });
  }

  /**
   * An answer of the provider that refuses the batch, or a refusal before the call, made none: the jobs count a failure
   * and the row goes. Any other failure (no answer, a timeout, an unreadable answer) may have made one; the row then
   * waits `SUBMIT_GRACE_MS` for nothing and is given up.
   */
  private submitFailed(scope: string, db: Db, id: string, error: unknown): void {
    const refused = error instanceof BatchCallError && (error.reason === "http" || error.reason === "not-found" || (error.reason === "too-large" && error.status === null));
    this.deps.log.warn("extraction-batch-submit-failed", { scope, batch: id, error: error instanceof BatchCallError ? error.message : errorClass(error), refused });
    if (!refused) return;
    db.transaction(() => {
      this.failJobs(scope, db, id, jobsOfBatch(db, id), "batch-submit-failed");
      db.prepare("DELETE FROM extraction_batch WHERE id = ?").run(id);
    })();
  }
}

/** The batches of a scope for `extraction status` and `doctor`. */
export interface BatchHealth {
  open: number;
  oldest_submitted_at: string | null;
  /** Read, but the DELETE at the provider failed so far. */
  undeleted: number;
  lost: number;
}

export function batchHealth(db: Db): BatchHealth {
  const row = db
    .prepare(
      `SELECT coalesce(sum(state IN ('submitting','in_progress','canceling','ended')), 0) AS open,
         min(CASE WHEN state IN ('submitting','in_progress','canceling','ended') THEN submitted_at END) AS oldest,
         coalesce(sum(state = 'collected'), 0) AS undeleted, coalesce(sum(state = 'lost'), 0) AS lost FROM extraction_batch`,
    )
    .get() as { open: number; oldest: string | null; undeleted: number; lost: number };
  return { open: row.open, oldest_submitted_at: row.oldest, undeleted: row.undeleted, lost: row.lost };
}
