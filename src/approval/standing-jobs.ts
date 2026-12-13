import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";
import { StandingRunEnded, type StandingCount, type StandingDryRun } from "../trust/standing-discard.js";

/**
 * How long a finished dry run stays on the approval page (D498): the count is a snapshot that drifts while proposals come
 * and go, and nothing is bound to it (the attestation sends the typed scope and the hits only), so after this it is gone
 * and the page offers a new run instead of an old number.
 */
export const STANDING_RESULT_TTL_MS = 15 * 60_000;

/** A scope's dry run as the page reads it; written by {@link StandingJobs} alone. `code` is the error's name, never its message. */
export type StandingJobState =
  | { state: "none" }
  | { state: "running"; started_at: string; examined: number }
  | { state: "done"; started_at: string; finished_at: string; count: StandingCount }
  | { state: "failed"; started_at: string; finished_at: string; code: string };

interface Job {
  state: StandingJobState;
  readonly abort: AbortController;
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
  #stopped = false;

  constructor(
    private readonly dryRun: StandingDryRun,
    private readonly deps: { now: () => Date; log: Logger; ttlMs?: number },
  ) {}

  /** Starts the scope's run, or attaches to the one running or finished; `grant` only for the log. */
  start(scope: string, open: () => Db | undefined, grant: string): "started" | "attached" {
    const current = this.read(scope).state;
    if (current === "running" || current === "done") {
      this.deps.log.info("standing-dry-run-attached", { scope, grant });
      return "attached";
    }
    const abort = new AbortController();
    // A request in the last moments before the service closes runs nothing: the run stops before its first page.
    if (this.#stopped) abort.abort();
    const job: Job = { state: { state: "running", started_at: this.deps.now().toISOString(), examined: 0 }, abort };
    this.#jobs.set(scope, job);
    this.deps.log.info("standing-dry-run-started", { scope, grant });
    const run = this.#run(scope, open, job);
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

  /** After a standing attestation or revocation in the scope: its count no longer describes the scope. A running run stops. */
  forget(scope: string): void {
    this.#jobs.get(scope)?.abort.abort();
    this.#jobs.delete(scope);
  }

  /** When the service closes, before the scope files: every run stops before its next page, and this waits for them. */
  async stop(): Promise<void> {
    this.#stopped = true;
    for (const job of this.#jobs.values()) job.abort.abort();
    await Promise.all([...this.#runs]);
  }

  /** Never rejects: a detached run's error ends as the scope's state, not as an unhandled rejection. */
  async #run(scope: string, open: () => Db | undefined, job: Job): Promise<void> {
    const started = this.deps.now().getTime();
    const onPage = (examined: number): void => {
      if (job.state.state === "running") job.state = { ...job.state, examined };
    };
    try {
      const count = await this.dryRun(open, scope, { signal: job.abort.signal, onPage });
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
      const code = error instanceof Error ? error.name : "unknown";
      job.state = { state: "failed", started_at: job.state.started_at, finished_at: this.deps.now().toISOString(), code };
      this.deps.log.warn("standing-dry-run-failed", { scope, name: code });
    }
  }
}
