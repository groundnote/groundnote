import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError } from "../db/scope-store.js";
import type { Logger } from "../log.js";
import { StandingRunEnded, type StandingCount, type StandingDryRun } from "../trust/standing-discard.js";

/**
 * How long a finished dry run stays on the approval page (D498): the count is a snapshot that drifts while proposals come
 * and go, and nothing is bound to it (the attestation sends the typed scope and the hits only), so after this it is gone
 * and the page offers a new run instead of an old number.
 */
export const STANDING_RESULT_TTL_MS = 15 * 60_000;

/** Why a dry run failed, as the page names it; the error itself goes to the log only (review of #577, S1). */
export type StandingFailure = "scope-closed" | "scope-locked" | "internal";

/** A scope's dry run as the page reads it; written by {@link StandingJobs} alone. `of`: null until the run counted its bound. */
export type StandingJobState =
  | { state: "none" }
  | { state: "running"; started_at: string; examined: number; of: number | null }
  | { state: "done"; started_at: string; finished_at: string; count: StandingCount }
  | { state: "failed"; started_at: string; finished_at: string; code: StandingFailure };

function failureOf(error: unknown): StandingFailure {
  if (error instanceof StandingRunEnded && error.code === "scope-closed") return "scope-closed";
  if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return "scope-locked";
  return "internal";
}

interface Job {
  state: StandingJobState;
  readonly abort: AbortController;
  /** Settles once the run ended and removed its copy; never rejects. */
  ended?: Promise<void>;
}

/**
 * The standing policy's dry runs of the approval page, at most one per scope and process (D498, as `BackupLock`). Up to
 * 0.5.1 the POST waited for the whole run, 69 s at about 2230 open proposals in production, and the tunnel gave up at
 * 100 s while the run went on without anyone waiting for it; a second click started a second run. Here the run is
 * detached and its result kept in memory only: a restart loses it, and the page offers a new run.
 */
export class StandingJobs {
  readonly #jobs = new Map<string, Job>();
  readonly #runs = new Set<Promise<void>>();
  /** A forgotten run until it ended: a new run of the scope waits for it, so a scope never has two copies (review S2). */
  readonly #ending = new Map<string, Promise<void>>();
  #stopped = false;

  constructor(
    private readonly dryRun: StandingDryRun,
    private readonly deps: { now: () => Date; log: Logger; ttlMs?: number },
  ) {}

  /** Starts the scope's run on its file at `path`, or attaches to the one running or finished; `grant` only for the log. */
  start(scope: string, open: () => Db | undefined, path: string, grant: string): "started" | "attached" {
    const current = this.read(scope).state;
    if (current === "running" || current === "done") {
      this.deps.log.info("standing-dry-run-attached", { scope, grant });
      return "attached";
    }
    const abort = new AbortController();
    // A request in the last moments before the service closes runs nothing: the run stops before its first page.
    if (this.#stopped) abort.abort();
    const job: Job = { state: { state: "running", started_at: this.deps.now().toISOString(), examined: 0, of: null }, abort };
    this.#jobs.set(scope, job);
    this.deps.log.info("standing-dry-run-started", { scope, grant });
    const run = this.#run(scope, open, path, job, this.#ending.get(scope));
    job.ended = run;
    this.#runs.add(run);
    void run.then(() => this.#runs.delete(run));
    return "started";
  }

  /** The scope's run; a finished one older than the result's lifetime counts as none and is dropped. */
  read(scope: string): StandingJobState {
    const job = this.#jobs.get(scope);
    if (job === undefined) return { state: "none" };
    const state = job.state;
    if (state.state === "done" || state.state === "failed") {
      if (this.deps.now().getTime() - Date.parse(state.finished_at) >= (this.deps.ttlMs ?? STANDING_RESULT_TTL_MS)) {
        this.#jobs.delete(scope);
        return { state: "none" };
      }
    }
    return state;
  }

  /**
   * After a standing attestation or revocation in the scope, or a redaction: its count no longer describes the scope. A
   * running run stops before its next step and removes its copy of the scope file (D499), so no plaintext outlives an erasure.
   */
  forget(scope: string): void {
    const job = this.#jobs.get(scope);
    job?.abort.abort();
    this.#jobs.delete(scope);
    const ended = job?.ended;
    if (ended === undefined) return;
    this.#ending.set(scope, ended);
    void ended.then(() => {
      if (this.#ending.get(scope) === ended) this.#ending.delete(scope);
    });
  }

  /**
   * After a redaction in any scope: every run stops before its next step, and this settles once each removed its copy
   * (D499). All scopes, since a redaction scrubs what it erased from other scopes too (security review of D499, 2).
   */
  async forgetAll(): Promise<void> {
    for (const scope of [...this.#jobs.keys()]) this.forget(scope);
    // Every run not ended yet, one forgotten before included (security review of 41062a89).
    await Promise.all([...this.#runs]);
  }

  /** When the service closes, before the scope files: every run stops before its next step and removes its copy, and this waits for them. */
  async stop(): Promise<void> {
    this.#stopped = true;
    for (const job of this.#jobs.values()) job.abort.abort();
    await Promise.all([...this.#runs]);
  }

  /** Never rejects: a detached run's error ends as the scope's state, not as an unhandled rejection. */
  async #run(scope: string, open: () => Db | undefined, path: string, job: Job, previous?: Promise<void>): Promise<void> {
    if (previous !== undefined) await previous;
    const started = this.deps.now().getTime();
    const onPage = (examined: number, of: number): void => {
      if (job.state.state === "running") job.state = { ...job.state, examined, of };
    };
    try {
      const count = await this.dryRun(open, path, scope, { signal: job.abort.signal, onPage });
      if (this.#jobs.get(scope) !== job || job.state.state !== "running") return;
      const finished = this.deps.now();
      job.state = { state: "done", started_at: job.state.started_at, finished_at: finished.toISOString(), count };
      this.deps.log.info("standing-dry-run-done", { scope, examined: count.examined, capped: count.capped, ms: finished.getTime() - started });
    } catch (error) {
      if (this.#jobs.get(scope) !== job || job.state.state !== "running") return;
      if (job.abort.signal.aborted || (error instanceof StandingRunEnded && error.code === "already-active")) {
        this.#jobs.delete(scope);
        this.deps.log.info("standing-dry-run-ended", { scope, reason: job.abort.signal.aborted ? "stopped" : "already-active" });
        return;
      }
      const code = failureOf(error);
      job.state = { state: "failed", started_at: job.state.started_at, finished_at: this.deps.now().toISOString(), code };
      this.deps.log.warn("standing-dry-run-failed", { scope, code, name: error instanceof Error ? error.name : typeof error });
    }
  }
}
