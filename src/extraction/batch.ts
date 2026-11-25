import { randomBytes } from "node:crypto";
import { BATCH_PRICE_FACTOR, extractionBatchOn, reservationsUsd } from "../config/memory/index.js";
import type { ClaimedJob, Usage } from "../contracts/extraction.js";
import type { Db } from "../db/connection.js";
import { hasTombstone } from "../domain/source-read.js";
import type { Logger } from "../log.js";
import { BatchCallError, type BatchRequest, type BatchResult, type BatchStatus, type CollectedBatch, type ExtractionBatchClient } from "./anthropic-batch.js";
import { inputTokens } from "./estimate.js";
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
  transientFailure,
  type JobRow,
  reservationOf,
} from "./jobs.js";
import { currentProfileHash, supersededHashes, type ExtractionSettings } from "./profile.js";
import type { ExtractionService } from "./service.js";
import { addUsage } from "./usage.js";

/** The usage of a job taken out before the upload: none of it was sent (D473). */
const NOTHING_SENT: Usage = { input_tokens: 0, output_tokens: 0, cost_usd: null };

/**
 * The batch runner (D415): backfill and re-extraction of the scopes with batch on go over the Message Batches API at
 * half the price. Per scope and tick it first moves its open batches on, read from the database so a new process takes
 * over where the last one stopped, whether or not the scope still has batch on and whether or not extraction is still
 * enabled; only a new submission needs the switch. It claims through the service with every check of the single claim
 * and delivers through the unchanged `deliver`, so a batch result passes the same checks as any other. Model text lives
 * only in memory between collect and delivery; the batch is deleted at the provider right after its results are read,
 * since batches are not eligible for zero data retention and are kept 29 days otherwise. A batch that ends without its
 * results read books its whole reservation as spent, so the cap is never underestimated. Logs carry ids, counts and
 * codes only.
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
/** A batch without a provider id this long after its row was written is searched for at the provider. */
export const SUBMIT_GRACE_MS = 10 * 60_000;
/** The provider's clock may differ from ours; the search for a batch of a lost answer allows this much either side. */
export const CLOCK_SKEW_MS = 5 * 60_000;
/** How long a row without a provider id waits for a candidate batch to end, after which it is lost: 24 hours and some. */
export const ORPHAN_WAIT_MS = 25 * 3_600_000;
/** Failed reads of an ended batch before it is deleted unread and its jobs count a failure. */
export const COLLECT_FAILURES_MAX = 3;
/** The provider keeps a batch this long; a lost one older than that can no longer hold anything (`doctor`). */
export const PROVIDER_RETENTION_DAYS = 29;
/**
 * Failed steps of one batch in a row, about an hour of the minute tick, after which the next step that fails as well
 * gives the batch up: the runner cancels and deletes it at the provider, books its reservation as spent and queues its
 * jobs again on the live lane. A step that holds before that resets the count.
 */
export const BATCH_STEP_FAILURES_GIVE_UP = 60;

export interface BatchRow {
  id: string;
  provider_id: string | null;
  state: "submitting" | "in_progress" | "canceling" | "ended" | "collected" | "deleted" | "lost";
  requests: number;
  reserved_usd: number;
  submitted_at: string;
  /** Failed steps in a row (scope migration 0039); a step that holds sets it back to 0. */
  failures: number;
  last_error: string | null;
}

export interface BatchRunnerDeps {
  service: Pick<ExtractionService, "claimBatch" | "deliver" | "withdrawnBeforeSend">;
  client: ExtractionBatchClient;
  scopes: { open(scope: string): Db; exists(scope: string): boolean };
  settings: ExtractionSettings;
  log: Logger;
  now: () => Date;
}

/**
 * A request id holds the local batch id, the job's number and the window, no scope and no text: `b1f…_j0001_w1`. The
 * batch id is random, so a result names the batch it belongs to, which finds an orphaned batch without a guess.
 */
export function customId(batch: string, job: string, window: number): string {
  return `${batch}_${job.slice(job.lastIndexOf("-j") + 1)}_w${String(window)}`;
}

/**
 * The output tokens each window of a job gets in a batch: windows run side by side, so each gets an even share of what
 * the job has left after its input (the single runner passes the rest on). The input is counted on the yardstick of the
 * grant (`inputTokens`, the estimate `prepare` measures by), so the share is not taken on a second scale (D436, R2).
 */
export function batchWindowTokens(job: Pick<ClaimedJob, "max_tokens" | "windows" | "output_schema" | "charge">): number {
  const input = job.windows.reduce((n, w) => n + inputTokens(w.prompt, job.output_schema, job.charge.input_factor), 0);
  return Math.floor((job.max_tokens - input) / job.windows.length);
}

const OPEN = "('submitting','in_progress','canceling','ended','collected')";

/** Every batch row of the scope that still needs a step; the batch runner and the start (`hasOpenBatches`) read it. */
export function openBatches(db: Db): BatchRow[] {
  return db
    .prepare(`SELECT id, provider_id, state, requests, reserved_usd, submitted_at, failures, last_error FROM extraction_batch WHERE state IN ${OPEN} ORDER BY submitted_at, id`)
    .all() as BatchRow[];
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

const callError = (error: unknown): string => (error instanceof BatchCallError ? error.message : errorClass(error));

/** The code of a database error (`SQLITE_CONSTRAINT_CHECK`), which names the cause without the message and its values. */
function sqliteCode(error: unknown): string | null {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return null;
  return /^SQLITE_[A-Z_]{1,60}$/.test(error.code) ? error.code : null;
}

/** The fields of a failure for the log: its class, and a database error's code beside it. */
function failureFields(error: unknown): { error: string; code?: string } {
  const code = sqliteCode(error);
  return code === null ? { error: callError(error) } : { error: callError(error), code };
}

/** What `last_error` keeps of a failure: its class and code, at most 100 characters. */
function lastErrorOf(error: unknown): string {
  const code = sqliteCode(error);
  return (code === null ? callError(error) : `${callError(error)}:${code}`).slice(0, 100);
}

/** Why a running batch must end before its results are delivered, or null. */
type EndReason = "no-jobs" | "profile-replaced" | "switched-off" | "forgotten";

export class BatchRunner {
  /** Failed reads per batch; a restart begins the count anew, which only delays the give-up. */
  private readonly collectFailures = new Map<string, number>();
  /** Provider batches read once and found to be no orphan of this service. */
  private readonly notOurs = new Set<string>();

  constructor(private readonly deps: BatchRunnerDeps) {}

  async tick(): Promise<void> {
    for (const scope of this.deps.settings.scopes.map((s) => s.name)) {
      if (!this.deps.scopes.exists(scope)) continue;
      const db = this.deps.scopes.open(scope);
      try {
        await this.advance(scope, db);
        if (extractionBatchOn(this.deps.settings.memory, scope) && openBatches(db).length === 0) await this.submit(scope, db);
      } catch (error) {
        this.deps.log.error("extraction-batch-failed", { scope, ...failureFields(error) });
      }
    }
  }

  /**
   * One step per open row, every tick, also for a row with many failures: a transport outage of an hour must not delete
   * a healthy batch unread. A step that fails counts in the row (`failures`, `last_error`, in a statement of its own,
   * so a failed write of the step leaves the count intact), a step that holds sets the count back. A row with a provider
   * id is given up only right after its step failed in the same tick with the count past `BATCH_STEP_FAILURES_GIVE_UP`;
   * a give-up that did not finish is not repeated blindly, the next tick tries the step again. A row without a provider
   * id is never given up on a count: the batch the provider may have made is known only by the search, so the row keeps
   * searching every tick and only `findSubmitted` ends it, after a search that completed (`doctor` still turns red on
   * its count); a 404 of that search is a failed step too. A failure of the bookkeeping itself counts in the row, so it
   * never stops the other rows or the tick's submission.
   */
  private async advance(scope: string, db: Db): Promise<void> {
    for (const row of openBatches(db)) {
      try {
        await this.advanceRow(scope, db, row);
      } catch (error) {
        this.stepFailed(scope, db, row, error);
      }
    }
  }

  private async advanceRow(scope: string, db: Db, row: BatchRow): Promise<void> {
    try {
      if (row.provider_id === null) await this.findSubmitted(scope, db, row);
      else if (row.state === "collected") await this.remove(db, row, row.provider_id);
      else await this.poll(scope, db, row, row.provider_id);
    } catch (error) {
      if (row.provider_id !== null && error instanceof BatchCallError && error.reason === "not-found") {
        this.lost(scope, db, row, "not-found");
        return;
      }
      const failures = this.stepFailed(scope, db, row, error);
      if (row.provider_id !== null && failures > BATCH_STEP_FAILURES_GIVE_UP) {
        await this.giveUp(scope, db, { ...row, failures, last_error: lastErrorOf(error) }, row.provider_id);
      }
      return;
    }
    if (row.failures > 0) db.prepare("UPDATE extraction_batch SET failures = 0, last_error = NULL WHERE id = ?").run(row.id);
  }

  /** Counts a failed step in the row and answers the new count. */
  private stepFailed(scope: string, db: Db, row: BatchRow, error: unknown): number {
    const failures = row.failures + 1;
    try {
      db.prepare("UPDATE extraction_batch SET failures = ?, last_error = ? WHERE id = ?").run(failures, lastErrorOf(error), row.id);
    } catch (counting) {
      this.deps.log.error("extraction-batch-count-failed", { scope, batch: row.id, ...failureFields(counting) });
    }
    this.deps.log.warn("extraction-batch-call-failed", { scope, batch: row.id, failures, ...failureFields(error) });
    return failures;
  }

  /**
   * A row with a provider id whose step failed once more after `BATCH_STEP_FAILURES_GIVE_UP` failures in a row. The
   * provider first, so no local write that may fail itself stands before the DELETE: a cancel (refused for a batch that
   * has ended, logged and passed over), then the DELETE (a batch the provider no longer knows counts as deleted). A
   * refused DELETE ends the give-up; the next tick tries the step again. Then locally as for a batch that ends without
   * its results read: its whole reservation is booked as spent, and since its results are gone its jobs go back to
   * `queued` on the live lane without an attempt counted (a replaced profile's end `failed(profile-replaced)`), so no
   * source drops out of the extraction. Every failure is logged here and never thrown, so it is not counted twice; a
   * local failure after the DELETE leaves the row to the next tick, whose step meets the 404 and ends it `lost`.
   */
  private async giveUp(scope: string, db: Db, row: BatchRow, providerId: string): Promise<void> {
    try {
      await this.deps.client.cancel(providerId);
    } catch (error) {
      this.deps.log.warn("extraction-batch-cancel-refused", { scope, batch: row.id, reason: "given-up", ...failureFields(error) });
    }
    try {
      await this.deps.client.remove(providerId);
    } catch (error) {
      this.deps.log.warn("extraction-batch-delete-failed", { scope, batch: row.id, ...failureFields(error) });
      return;
    }
    let jobs: JobRow[];
    try {
      const now = this.deps.now();
      jobs = jobsOfBatch(db, row.id);
      db.transaction(() => {
        this.bookReserved(db, row, jobs);
        for (const job of jobs) {
          if (this.replaced(job)) replaceBatched(db, job.id, row.id, now);
          else releaseBatched(db, job.id, row.id, now, "live");
        }
        setState(db, row.id, "deleted", now.toISOString());
      })();
    } catch (error) {
      this.deps.log.error("extraction-batch-give-up-failed", { scope, batch: row.id, ...failureFields(error) });
      return;
    }
    this.deps.log.warn("extraction-batch-given-up", { scope, batch: row.id, failures: row.failures, jobs: jobs.length, error: row.last_error });
  }

  /**
   * A row the submit never answered for (a crash, a timeout, a 5xx): after `SUBMIT_GRACE_MS` the provider's batches
   * created in the row's window are read for a `custom_id` of this row, which only a batch of this submission can carry.
   * A match is taken over; while a candidate has not ended the row waits, up to `ORPHAN_WAIT_MS`; then it is lost.
   */
  private async findSubmitted(scope: string, db: Db, row: BatchRow): Promise<void> {
    const age = this.deps.now().getTime() - Date.parse(row.submitted_at);
    if (age < SUBMIT_GRACE_MS) return;
    const found = await this.searchOrphan(row);
    if (typeof found === "object") {
      db
        .prepare("UPDATE extraction_batch SET provider_id = ?, state = 'in_progress', failures = 0, last_error = NULL WHERE id = ? AND state = 'submitting'")
        .run(found.id, row.id);
      this.deps.log.info("extraction-batch-adopted", { scope, batch: row.id });
      return;
    }
    if (found === "pending" && age < ORPHAN_WAIT_MS) return;
    this.lost(scope, db, row, "submit-unknown");
  }

  /**
   * The window: `submitted_at` is written right before the POST, which the client aborts after 10 minutes
   * (`SUBMIT_GRACE_MS`, the transfer timeout), so the provider made the batch within it; `CLOCK_SKEW_MS` on either side
   * allows for the provider's clock. A candidate whose request count differs is not ours and is never downloaded; one
   * that matches is told by the row's id inside its `custom_id`s; one whose results are gone meanwhile is not ours either.
   */
  private async searchOrphan(row: BatchRow): Promise<{ id: string } | "pending" | "none"> {
    const from = Date.parse(row.submitted_at) - CLOCK_SKEW_MS;
    const until = Date.parse(row.submitted_at) + SUBMIT_GRACE_MS + CLOCK_SKEW_MS;
    let pending = false;
    let after: string | undefined;
    for (;;) {
      const page = await this.deps.client.list({ limit: 100, ...(after === undefined ? {} : { after_id: after }) });
      for (const b of page.batches) {
        const created = Date.parse(b.created_at);
        if (created < from || created > until || this.notOurs.has(b.id)) continue;
        const c = b.request_counts;
        if (c.processing + c.succeeded + c.errored + c.canceled + c.expired !== row.requests) {
          this.notOurs.add(b.id);
          continue;
        }
        if (b.processing_status !== "ended") {
          pending = true;
          continue;
        }
        if (await this.carries(b.id, row.id)) return { id: b.id };
        this.notOurs.add(b.id);
      }
      // Newest first: a page that reaches before the window ends the search.
      const oldest = page.batches.at(-1);
      if (!page.has_more || page.last_id === null || oldest === undefined || Date.parse(oldest.created_at) < from) return pending ? "pending" : "none";
      after = page.last_id;
    }
  }

  /** Whether a candidate's results carry a `custom_id` of the row; results gone meanwhile (404) belong to no row of ours. */
  private async carries(providerId: string, rowId: string): Promise<boolean> {
    try {
      const { results } = await this.deps.client.results(providerId);
      return [...results.keys()].some((id) => id.startsWith(`${rowId}_`));
    } catch (error) {
      if (error instanceof BatchCallError && error.reason === "not-found") return false;
      throw error;
    }
  }

  /**
   * The state first: a batch that ended meanwhile is collected, not canceled. A batch that must end early (no job left,
   * a replaced profile, batch switched off, a forgotten source) is canceled; a refusal of the cancel, as for a batch that
   * just ended, is logged and the next tick reads the state again.
   */
  private async poll(scope: string, db: Db, row: BatchRow, providerId: string): Promise<void> {
    let status = await this.deps.client.status(providerId);
    const jobs = jobsOfBatch(db, row.id);
    const reason = this.endReason(scope, db, jobs);
    if (reason !== null && status.processing_status === "in_progress") {
      const canceled = await this.cancel(scope, row, providerId, reason);
      if (canceled === null) return;
      status = canceled;
      setState(db, row.id, "canceling");
    }
    if (status.processing_status !== "ended") return;
    setState(db, row.id, "ended", status.ended_at ?? this.deps.now().toISOString());
    // A batch without jobs is one whose jobs ended elsewhere and whose reservation is booked: only the DELETE is left.
    if (jobs.length === 0) await this.remove(db, row, providerId);
    else await this.collect(scope, db, row, providerId, jobs, reason === "profile-replaced");
  }

  /**
   * Whether a job's profile was replaced. One of a superseded prompt version was not (D476): its batch is paid, so it runs
   * to its end and is the result of its version under that hash; what it sends back is carried over by the next sweep.
   */
  private replaced(job: JobRow): boolean {
    const { settings } = this.deps;
    return job.profile_hash !== currentProfileHash(settings) && !supersededHashes(settings).includes(job.profile_hash);
  }

  private endReason(scope: string, db: Db, jobs: readonly JobRow[]): EndReason | null {
    if (jobs.length === 0) return "no-jobs";
    if (jobs.some((j) => this.replaced(j))) return "profile-replaced";
    if (!extractionBatchOn(this.deps.settings.memory, scope)) return "switched-off";
    if (jobs.some((j) => hasTombstone(db, `source/${j.source_id}`))) return "forgotten";
    return null;
  }

  private async cancel(scope: string, row: BatchRow, providerId: string, reason: EndReason): Promise<BatchStatus | null> {
    try {
      const status = await this.deps.client.cancel(providerId);
      this.deps.log.info("extraction-batch-cancel", { scope, batch: row.id, reason });
      return status;
    } catch (error) {
      if (error instanceof BatchCallError && error.reason === "not-found") throw error;
      this.deps.log.warn("extraction-batch-cancel-refused", { scope, batch: row.id, reason, error: callError(error) });
      return null;
    }
  }

  /**
   * The batch ends without its results read: its whole reservation is booked as spent, since what ran is unknown, and
   * its jobs go back (a replaced profile's end `failed(profile-replaced)`).
   */
  private lost(scope: string, db: Db, row: BatchRow, reason: "not-found" | "submit-unknown"): void {
    const now = this.deps.now();
    const jobs = jobsOfBatch(db, row.id);
    db.transaction(() => {
      this.bookReserved(db, row, jobs);
      for (const job of jobs) {
        if (this.replaced(job)) replaceBatched(db, job.id, row.id, now);
        else if (reason === "submit-unknown") this.failJobs(scope, db, row.id, [job], "batch-submit-unknown");
        else releaseBatched(db, job.id, row.id, now);
      }
      setState(db, row.id, "lost");
    })();
    this.deps.log.warn("extraction-batch-lost", { scope, batch: row.id, reason });
  }

  private bookReserved(db: Db, row: BatchRow, jobs: readonly JobRow[]): void {
    const first = jobs[0];
    if (first === undefined || row.reserved_usd <= 0) return;
    recordJobUsage(db, first.id, { input_tokens: 0, output_tokens: 0, cost_usd: row.reserved_usd }, this.deps.settings, this.deps.now());
  }

  private async collect(scope: string, db: Db, row: BatchRow, providerId: string, jobs: readonly JobRow[], replaced: boolean): Promise<void> {
    let collected: CollectedBatch;
    try {
      collected = await this.deps.client.collect(providerId);
    } catch (error) {
      if (error instanceof BatchCallError && error.reason === "not-found") throw error;
      const failures = (this.collectFailures.get(row.id) ?? 0) + 1;
      this.collectFailures.set(row.id, failures);
      this.deps.log.warn("extraction-batch-collect-failed", { scope, batch: row.id, failures, error: callError(error) });
      if (failures < COLLECT_FAILURES_MAX) return;
      // The results stay unread: deleting them ends the 29 days at the provider, the reservation counts as spent.
      this.collectFailures.delete(row.id);
      const now = this.deps.now();
      db.transaction(() => {
        this.bookReserved(db, row, jobs);
        if (replaced) for (const job of jobs) replaceBatched(db, job.id, row.id, now);
        else this.failJobs(scope, db, row.id, jobs, "batch-unreadable");
        setState(db, row.id, "collected");
      })();
      await this.remove(db, row, providerId);
      return;
    }
    this.collectFailures.delete(row.id);
    const expected = new Set<string>();
    for (const job of jobs) {
      if (replaced) this.bookReplaced(db, row.id, job, collected.results, expected);
      else await this.settle(scope, db, row.id, job, collected.results, expected);
    }
    // Paid lines no job of this batch can take, a foreign id or none, still count against the cap of the scope.
    const foreign = [...collected.results].filter(([id]) => !expected.has(id));
    const stray = sum([collected.unattributed_usage ?? undefined, ...foreign.map(([, r]) => usageOf(r))]);
    const first = jobs[0];
    if (stray !== null && first !== undefined) recordJobUsage(db, first.id, stray, this.deps.settings, this.deps.now());
    if (foreign.length + collected.unattributed > 0) {
      this.deps.log.warn("extraction-batch-unattributed", { scope, batch: row.id, lines: foreign.length + collected.unattributed });
    }
    setState(db, row.id, collected.deleted ? "deleted" : "collected");
    if (!collected.deleted) this.deps.log.warn("extraction-batch-delete-failed", { scope, batch: row.id });
  }

  private windows(db: Db, batchId: string, job: JobRow, results: ReadonlyMap<string, BatchResult>, expected: Set<string>): { index: number; result: BatchResult | undefined }[] {
    return windowsOf(db, job.id).map((index) => {
      const id = customId(batchId, job.id, index);
      expected.add(id);
      return { index, result: results.get(id) };
    });
  }

  /** A job of a replaced profile: what ran of it is paid and booked, nothing is delivered, the job ends `failed(profile-replaced)`. */
  private bookReplaced(db: Db, batchId: string, job: JobRow, results: ReadonlyMap<string, BatchResult>, expected: Set<string>): void {
    const usage = sum(this.windows(db, batchId, job, results, expected).map((w) => usageOf(w.result)));
    const now = this.deps.now();
    db.transaction(() => {
      if (usage !== null) recordJobUsage(db, job.id, usage, this.deps.settings, now);
      replaceBatched(db, job.id, batchId, now);
    })();
  }

  /** One job of a collected batch: delivered when every window succeeded, else its paid usage booked and a failure counted. */
  private async settle(scope: string, db: Db, batchId: string, job: JobRow, results: ReadonlyMap<string, BatchResult>, expected: Set<string>): Promise<void> {
    const now = this.deps.now();
    const windows = this.windows(db, batchId, job, results, expected);
    const usage = sum(windows.map((w) => usageOf(w.result)));
    const outputs = windows.flatMap((w) => (w.result?.type === "succeeded" ? [{ index: w.index, output: w.result.text }] : []));
    if (windows.length > 0 && outputs.length === windows.length && usage !== null) {
      await this.deliver(scope, db, batchId, job, outputs, usage);
      return;
    }
    if (usage !== null) recordJobUsage(db, job.id, usage, this.deps.settings, now);
    const failed = windows.filter((w) => w.result?.type !== "succeeded");
    if (failed.length > 0 && failed.every((w) => w.result?.type === "canceled")) {
      releaseBatched(db, job.id, batchId, now);
      return;
    }
    this.failJobs(scope, db, batchId, [job], failureOf(failed.find((w) => w.result?.type !== "canceled")?.result));
  }

  /**
   * Through the unchanged `deliver`. Its usage is paid whatever the answer: a job no longer in this batch, or an answer
   * that refuses before booking, still books it here, and a refused job counts a failure instead of holding its lease.
   */
  private async deliver(scope: string, db: Db, batchId: string, job: JobRow, outputs: { index: number; output: string }[], usage: Usage): Promise<void> {
    const now = this.deps.now();
    const token = reclaimBatched(db, job.id, batchId, this.deps.settings.memory.extraction.claim_seconds, now);
    if (token === null) {
      if (jobById(db, job.id) !== undefined) recordJobUsage(db, job.id, usage, this.deps.settings, now);
      return;
    }
    const booked = this.usageRows(db, job.id);
    try {
      const answer = await this.deps.service.deliver(job.id, { lease: token, windows: outputs, usage });
      // The service released the claim for an erased rule and logged it (D473): no refusal, the job waits queued.
      if (!answer.ok && answer.withdrawn !== undefined) return;
      if (!answer.ok) {
        this.deps.log.warn("extraction-batch-deliver-refused", { scope, job: job.id, error: answer.error });
        if (this.usageRows(db, job.id) === booked) recordJobUsage(db, job.id, usage, this.deps.settings, this.deps.now());
        const row = jobById(db, job.id);
        if (row?.state === "claimed" && row.lease_until !== null) transientFailure(db, row, `batch-deliver-${answer.error}`, this.deps.now());
      } else if (answer.response.retry !== null) {
        // The correction run waits for the next batch round with the remedy the job keeps.
        releaseClaim(db, job.id, token, this.deps.now());
      }
    } catch (error) {
      // `deliver` has booked the usage and counted the attempt.
      this.deps.log.warn("extraction-batch-deliver-failed", { scope, job: job.id, error: errorClass(error) });
    }
  }

  private usageRows(db: Db, job: string): number {
    return db.prepare("SELECT count(*) FROM extraction_usage WHERE job_id = ?").pluck().get(job) as number;
  }

  private failJobs(scope: string, db: Db, batchId: string, jobs: readonly JobRow[], reason: string): void {
    for (const job of jobs) {
      if (batchFailure(db, job, batchId, reason, this.deps.now())) this.deps.log.info("extraction-batch-fallback", { scope, job: job.id, reason });
    }
  }

  /**
   * The DELETE, repeated by every tick while the row stands `collected`; until it holds no new batch of the scope is
   * submitted. A failure throws after the row is `collected`, so it counts as a failed step of the row.
   */
  private async remove(db: Db, row: BatchRow, providerId: string): Promise<void> {
    try {
      await this.deps.client.remove(providerId);
    } catch (error) {
      if (row.state !== "collected") setState(db, row.id, "collected", this.deps.now().toISOString());
      throw error;
    }
    setState(db, row.id, "deleted", this.deps.now().toISOString());
  }

  private async submit(scope: string, db: Db): Promise<void> {
    const reserves = reservationsUsd(this.deps.settings.memory.extraction);
    if (reserves === undefined) return;
    const now = this.deps.now();
    const claimed = await this.deps.service.claimBatch(scope, "batch", BATCH_JOBS_MAX);
    const id = `b${randomBytes(8).toString("hex")}`;
    const requests: BatchRequest[] = [];
    const taken: { id: string; token: string }[] = [];
    let reserved = 0;
    for (const job of claimed) {
      // The claim built this job's prompts and then awaited the packs of the jobs after it: an erasure committed meanwhile
      // takes it out before the upload (D473): ended for an erased source, released for an erased rule in its packs.
      // Nothing of it is sent, so it books nothing.
      const withdrawal = this.deps.service.withdrawnBeforeSend(job, NOTHING_SENT);
      if (withdrawal !== null) {
        if (withdrawal !== "lease-lost") this.deps.log.info("extraction-batch-withdrawn", { scope, job: job.job, reason: withdrawal });
        continue;
      }
      const perWindow = batchWindowTokens(job);
      if (perWindow < BATCH_MIN_WINDOW_TOKENS) {
        releaseClaim(db, job.job, job.lease, now, "live");
        this.deps.log.info("extraction-batch-fallback", { scope, job: job.job, reason: "too-large" });
        continue;
      }
      if (requests.length + job.windows.length > BATCH_REQUESTS_MAX) {
        releaseClaim(db, job.job, job.lease, now);
        continue;
      }
      for (const w of job.windows) requests.push({ custom_id: customId(id, job.job, w.pack.window.index), prompt: w.prompt, maxTokens: perWindow });
      taken.push({ id: job.job, token: job.lease });
      const row = jobById(db, job.job);
      // The claim held the cap at this reservation (`claimDue` with the batch lane); the batch holds it on until collected.
      const cap = { reserveUsd: reserves, limits: this.deps.settings.memory.extraction.max_tokens_per_job };
      reserved += (row === undefined ? Math.max(...Object.values(reserves)) : reservationOf(cap, row.source_kind, row.need_tokens)) * BATCH_PRICE_FACTOR;
    }
    if (taken.length === 0) return;
    // Written before the call: a crash after the provider made the batch leaves a row to find it again or give it up, never
    // jobs without one. Its time is taken now, after the claim built the prompts, as the start of the search window.
    markBatched(db, { id, requests: requests.length, reserved_usd: reserved }, taken, this.deps.now());
    let created: { id: string; expires_at: string };
    try {
      created = await this.deps.client.submit(requests);
    } catch (error) {
      this.submitFailed(scope, db, id, error);
      return;
    }
    const changed = db
      .prepare("UPDATE extraction_batch SET provider_id = ?, state = 'in_progress', expires_at = ? WHERE id = ? AND state = 'submitting'")
      .run(created.id, created.expires_at, id).changes;
    if (changed === 0) {
      // The row is no longer `submitting`: a search of `findSubmitted` ended it `lost` while the POST ran (its reservation
      // booked, its jobs back). The batch is taken over without jobs,
      // which cancels and deletes it unread.
      db.prepare("UPDATE extraction_batch SET provider_id = ?, state = 'canceling', expires_at = ? WHERE id = ?").run(created.id, created.expires_at, id);
      this.deps.log.warn("extraction-batch-late", { scope, batch: id });
      return;
    }
    this.deps.log.info("extraction-batch-submitted", { scope, batch: id, jobs: taken.length, requests: requests.length });
  }

  /**
   * Only a refusal of the provider (4xx) or one before the call made no batch: the jobs count a failure and the row goes.
   * Anything else (no answer, a timeout, a 5xx, an unreadable answer) may have made one; the row then waits for
   * `findSubmitted`.
   */
  private submitFailed(scope: string, db: Db, id: string, error: unknown): void {
    const status = error instanceof BatchCallError ? error.status : null;
    const refused =
      error instanceof BatchCallError &&
      (((error.reason === "http" || error.reason === "not-found") && status !== null && status >= 400 && status < 500) || (error.reason === "too-large" && status === null));
    this.deps.log.warn("extraction-batch-submit-failed", { scope, batch: id, error: callError(error), refused });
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
  /** Read, but the DELETE at the provider failed so far; such a row holds back every new batch of the scope. */
  undeleted: number;
  /** Lost within the provider's 29 days, while it may still hold them. */
  lost: number;
  /** Open batches whose last steps failed: the count in a row and the last failure's class or code (`doctor` fails from 10). */
  failing: { id: string; failures: number; last_error: string | null }[];
}

export function batchHealth(db: Db, now: Date): BatchHealth {
  const since = new Date(now.getTime() - PROVIDER_RETENTION_DAYS * 86_400_000).toISOString();
  const row = db
    .prepare(
      `SELECT coalesce(sum(state IN ('submitting','in_progress','canceling','ended')), 0) AS open,
         min(CASE WHEN state IN ('submitting','in_progress','canceling','ended') THEN submitted_at END) AS oldest,
         coalesce(sum(state = 'collected'), 0) AS undeleted, coalesce(sum(state = 'lost' AND submitted_at >= ?), 0) AS lost FROM extraction_batch`,
    )
    .get(since) as { open: number; oldest: string | null; undeleted: number; lost: number };
  const failing = db
    .prepare(`SELECT id, failures, last_error FROM extraction_batch WHERE state IN ${OPEN} AND failures > 0 ORDER BY failures DESC, id`)
    .all() as BatchHealth["failing"];
  return { open: row.open, oldest_submitted_at: row.oldest, undeleted: row.undeleted, lost: row.lost, failing };
}

/**
 * Whether a scope file holds a batch that still needs the provider; the start then requires the batch key (D415). A file
 * the start reads before its migration 0037 has no such table and so no batch; it reads only the columns of 0037, since
 * the file may not have its later migrations yet.
 */
export function hasOpenBatches(db: Db): boolean {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'extraction_batch'").get() === undefined) return false;
  return db.prepare(`SELECT 1 FROM extraction_batch WHERE state IN ${OPEN} LIMIT 1`).get() !== undefined;
}
