import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";
import { updateJob, type JobChange, type JobRow, type JobState } from "./ops-tables.js";
import type { ProviderFailure, RetryHint } from "./provider-http.js";
import { WATCH_RETRY_MS, type Checked } from "./watch.js";

/**
 * How a job moves on, for every feeder kind (docs/feeders.md §12): waiting, backing off, a 429 that
 * blocks the feeder until the time the provider named, and the one chain per source. No clock of
 * its own.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WAIT_MS = 10 * MINUTE_MS;
const MAX_BACKOFF_MS = 6 * HOUR_MS;
const JOB_DEADLINE_MS = DAY_MS;
/** A 429 that names no usable time: the providers' window is a minute (§2.1). */
const RATE_LIMIT_FALLBACK_MS = MINUTE_MS;

export function retryAt(hint: RetryHint, now: Date): Date {
  if (hint === null) return new Date(now.getTime() + RATE_LIMIT_FALLBACK_MS);
  const at = "atS" in hint ? hint.atS * 1000 : now.getTime() + hint.afterS * 1000;
  return new Date(Math.max(at, now.getTime() + 1000));
}

function backoffMs(attempts: number, base: number = MINUTE_MS): number {
  return Math.min(2 ** Math.min(attempts, 30) * base, MAX_BACKOFF_MS);
}

export interface JobControl {
  isBlocked: (feeder: string) => boolean;
  block: (feeder: string, until: Date) => void;
  /** One chain per source, shared by tick and refresh, so an older answer never overrides a newer one. */
  inChain: <T>(key: string, work: () => Promise<T>) => Promise<T>;
  setJob: (job: JobRow, change: JobChange) => void;
  later: (ms: number) => Date;
  /** Waits every 10 min up to 24 h, then ends in `final`. */
  waitOrEnd: (job: JobRow, code: string, final: JobState, locator?: object) => void;
  /** Backs off up to 24 h after `since`, the job's creation unless it was meant to start later. */
  retryWithBackoff: (job: JobRow, code: string, since?: number) => void;
  /** §12: transport and 5xx back off up to 24 h, a 429 costs no attempt, 401 and 403 wait for the operator. */
  onFailure: (job: JobRow, failure: ProviderFailure, since?: number) => void;
  /** When a watch that met no answer tries again, later with each failure in a row; a 429 also blocks the feeder. */
  watchRetryAt: (checked: Checked, feeder: string, failures: number) => Date;
  /** When a watch whose look threw tries again. */
  watchBackoffAt: (failures: number) => Date;
  /** A bug or a storage failure in one job must not stop the others: it stays visible and backs off. */
  guarded: (job: JobRow, work: () => Promise<void>) => Promise<void>;
}

export function jobControl(deps: { ops: Db; now: () => Date; log: Logger }): JobControl {
  const blockedUntil = new Map<string, number>();
  const chains = new Map<string, Promise<unknown>>();

  const later = (ms: number): Date => new Date(deps.now().getTime() + ms);
  const pastDeadline = (since: number): boolean => deps.now().getTime() - since >= JOB_DEADLINE_MS;

  function setJob(job: JobRow, change: JobChange): void {
    updateJob(deps.ops, job.seq, change, deps.now());
    const fields = { feeder: job.feeder, kind: job.kind, state: change.state, code: change.code, job: job.seq };
    if (change.state === "failed" || change.state === "conflict" || change.state === "parse-failed") deps.log.warn("feeder-job", fields);
    else deps.log.info("feeder-job", fields);
  }

  function retryWithBackoff(job: JobRow, code: string, since: number = Date.parse(job.created_at)): void {
    if (pastDeadline(since)) {
      setJob(job, { state: "failed", code });
      return;
    }
    setJob(job, { state: "waiting", code, attempts: job.attempts + 1, nextTry: later(backoffMs(job.attempts)) });
  }

  return {
    isBlocked: (feeder) => (blockedUntil.get(feeder) ?? 0) > deps.now().getTime(),
    block: (feeder, until) => {
      blockedUntil.set(feeder, until.getTime());
    },
    inChain: (key, work) => {
      const previous = chains.get(key) ?? Promise.resolve();
      const next = previous.then(work, work);
      const clear = (): void => {
        if (chains.get(key) === tail) chains.delete(key);
      };
      // The tail never rejects: a failure belongs to the caller of `next`, and a second, unwatched rejection would end the process.
      const tail = next.then(clear, clear);
      chains.set(key, tail);
      return next;
    },
    setJob,
    later,
    waitOrEnd: (job, code, final, locator) => {
      if (pastDeadline(Date.parse(job.created_at))) setJob(job, { state: final, code, ...(locator === undefined ? {} : { locator }) });
      else setJob(job, { state: "waiting", code, nextTry: later(WAIT_MS), ...(locator === undefined ? {} : { locator }) });
    },
    retryWithBackoff,
    onFailure: (job, failure, since) => {
      if (failure.kind === "rate-limited") {
        const at = retryAt(failure.retry, deps.now());
        blockedUntil.set(job.feeder, at.getTime());
        setJob(job, { state: "waiting", code: "rate-limited", nextTry: at });
        return;
      }
      if (failure.kind === "auth-failed") {
        deps.log.warn("feeder-auth-failed", { feeder: job.feeder });
        setJob(job, { state: "waiting", code: "auth-failed", nextTry: later(WAIT_MS) });
        return;
      }
      retryWithBackoff(job, "upstream-unavailable", since);
    },
    watchRetryAt: (checked, feeder, failures) => {
      if (checked.upstream === "unreachable" && checked.failure?.kind === "rate-limited") {
        const at = retryAt(checked.failure.retry, deps.now());
        blockedUntil.set(feeder, at.getTime());
        return at;
      }
      if (checked.upstream === "unreachable" && checked.failure?.kind === "auth-failed") deps.log.warn("feeder-auth-failed", { feeder });
      return later(backoffMs(failures, WATCH_RETRY_MS));
    },
    watchBackoffAt: (failures) => later(backoffMs(failures, WATCH_RETRY_MS)),
    guarded: async (job, work) => {
      try {
        await work();
      } catch (error) {
        deps.log.error("feeder-job", { feeder: job.feeder, kind: job.kind, state: "waiting", code: "internal", job: job.seq, name: error instanceof Error ? error.name : typeof error });
        retryWithBackoff(job, "internal");
      }
    },
  };
}
