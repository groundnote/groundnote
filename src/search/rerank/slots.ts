/**
 * Places for stage-c calls at once, per grant and per instance (docs/search/stages-b-c.md §6.2, D267).
 * Without them every parallel search passed the budget check before any of them was booked, so 100
 * searches at once ran 100 calls past a cap. A waiter takes the first place that fits it, in the order
 * they came; a waiter whose grant is full does not hold up one of another grant.
 */
interface Waiter {
  grantId: string;
  admit: (release: () => void) => void;
}

export class CallSlots {
  #running = 0;
  readonly #byGrant = new Map<string, number>();
  readonly #waiting: Waiter[] = [];

  constructor(
    private readonly perGrant: number,
    private readonly perInstance: number,
  ) {}

  #fits(grantId: string): boolean {
    return this.#running < this.perInstance && (this.#byGrant.get(grantId) ?? 0) < this.perGrant;
  }

  #take(grantId: string): () => void {
    this.#running += 1;
    this.#byGrant.set(grantId, (this.#byGrant.get(grantId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#running -= 1;
      const left = (this.#byGrant.get(grantId) ?? 1) - 1;
      if (left === 0) this.#byGrant.delete(grantId);
      else this.#byGrant.set(grantId, left);
      this.#admitWaiting();
    };
  }

  #admitWaiting(): void {
    for (let i = 0; i < this.#waiting.length && this.#running < this.perInstance; ) {
      const waiter = this.#waiting[i];
      if (waiter !== undefined && this.#fits(waiter.grantId)) {
        this.#waiting.splice(i, 1);
        waiter.admit(this.#take(waiter.grantId));
      } else {
        i += 1;
      }
    }
  }

  /** A place for `grantId`, or null when `signal` aborts or `waitMs` passes first. The release is idempotent. */
  acquire(grantId: string, signal: AbortSignal, waitMs: number): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    if (this.#fits(grantId)) return Promise.resolve(this.#take(grantId));
    if (waitMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const giveUp = (): void => {
        const at = this.#waiting.indexOf(waiter);
        if (at === -1) return;
        this.#waiting.splice(at, 1);
        clearTimeout(timer);
        signal.removeEventListener("abort", giveUp);
        resolve(null);
      };
      const waiter: Waiter = {
        grantId,
        admit: (release) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", giveUp);
          resolve(release);
        },
      };
      const timer = setTimeout(giveUp, waitMs);
      signal.addEventListener("abort", giveUp);
      this.#waiting.push(waiter);
    });
  }
}
