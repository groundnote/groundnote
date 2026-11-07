/** What can hold the lock: run, probe and verify (architecture 11), and a redaction (docs/redaction.md 5.5). */
/** `eval` is the nightly quality run: it copies scopes too, so a redaction never overlaps it (docs/memory/quality.md). */
export type BackupJob = "run" | "probe" | "verify" | "redact" | "eval";

/** One in-process lock across the public and the ops listener, so a redaction never overlaps a copy. */
export class BackupLock {
  #running: BackupJob | null = null;
  #idle: Promise<void> = Promise.resolve();
  #settle: () => void = () => undefined;

  running(): BackupJob | null {
    return this.#running;
  }

  /** The release function, or `null` while another job holds the lock. */
  tryAcquire(job: BackupJob): (() => void) | null {
    if (this.#running !== null) return null;
    this.#running = job;
    this.#idle = new Promise((resolve) => {
      this.#settle = resolve;
    });
    return () => {
      this.#running = null;
      this.#settle();
    };
  }

  /** For the holder: the next job goes on under the same hold, so nothing gets in between. Its release is still the holder's. */
  handOver(job: BackupJob): void {
    this.#running = job;
  }

  /** Settles when nothing holds the lock: a detached follow-up run must end before the stores close. */
  async idle(): Promise<void> {
    while (this.#running !== null) await this.#idle;
  }
}
