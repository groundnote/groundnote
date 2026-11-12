import { createHash } from "node:crypto";
import { expect } from "vitest";

/**
 * A fixed piece of work beside a timed one, so that a time limit holds on a busy machine as it does on a quiet one.
 * Several sessions test on one machine at once: at a load of 90, a search behind 600 quote probes took 562 ms of
 * thread CPU against its limit of 500, though it took far less on a quiet machine. The work here does not touch the
 * code under test (it serializes, parses and hashes the same invented entries every time), so a slower machine or a
 * busier one slows it as it slows the timed work, and a slower code under test does not.
 *
 * `GROUNDNOTE_TEST_TIMED_ABSOLUTE=1` (`pnpm test:timed`) compares with the limit itself instead, for a quiet machine.
 */

const ENTRIES = Array.from({ length: 4000 }, (_, i) => ({ id: i, name: `entry-${String(i)}`, tags: ["a", "b", String(i % 7)] }));
const REPEAT = 4;
/** Reference runs before and after the timed work: their median is the machine's speed while it ran. */
const RUNS = 5;

/**
 * Milliseconds of one reference run on a quiet machine: the median the timed cases themselves logged in three runs
 * of the timed project at loads of 7 to 10 (12.11.2026) lay between 3.44 and 3.95 ms, most of them at 3.5. A limit of
 * 500 ms becomes 500 / 3.5 = 143 reference runs: where a reference run takes 3.5 ms the relative check says what the
 * limit says; where the machine is busier and a reference run takes 5 ms, it allows 714 ms. A separate probe of the
 * reference alone, at loads of 12 to 26, had given medians of 4.1 to 5.9 ms; the value of the cases counts, as it is
 * measured beside the work it scales.
 */
export const QUIET_MS = 3.5;

export const ABSOLUTE = process.env.GROUNDNOTE_TEST_TIMED_ABSOLUTE === "1";

export const wall = (): number => performance.now();

/** The lower median: of an even count the smaller of the two middle values, so one slow run cannot raise it. */
export const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? Number.NaN;

function work(): number {
  let length = 0;
  for (let i = 0; i < REPEAT; i++) {
    const json = JSON.stringify(ENTRIES);
    length += (JSON.parse(json) as unknown[]).length + createHash("sha256").update(json).digest("hex").length;
  }
  return length;
}

/** `RUNS` reference runs, each timed on `clock` (the clock of the timed work: wall or thread CPU). */
export function referenceRuns(clock: () => number): number[] {
  return Array.from({ length: RUNS }, () => {
    const started = clock();
    if (work() !== REPEAT * (ENTRIES.length + 64)) throw new Error("the reference work changed");
    return clock() - started;
  });
}

export interface Timing {
  ms: number;
  /** Median of the reference runs before the timed work and of a second set taken right after it. */
  referenceMs: number;
  /** `ms` in reference runs. */
  ratio: number;
}

/** `ms` of timed work, taken between `before` and a second set of reference runs taken now. */
export function timing(ms: number, clock: () => number, before: readonly number[]): Timing {
  const referenceMs = median([...before, ...referenceRuns(clock)]);
  return { ms, referenceMs, ratio: ms / referenceMs };
}

/** The reference of a timing for a log line. */
export const logged = (t: Timing): { reference_ms: number; ratio: number } => ({ reference_ms: Math.round(t.referenceMs * 100) / 100, ratio: Math.round(t.ratio * 10) / 10 });

/**
 * The timed work stays under `limitMs` of a quiet machine: its ratio to the reference run stays under
 * `limitMs / QUIET_MS`, or with `GROUNDNOTE_TEST_TIMED_ABSOLUTE=1` its milliseconds under `limitMs`.
 */
export function expectWithinLimit(t: Timing, limitMs: number): void {
  if (ABSOLUTE) {
    expect(t.ms).toBeLessThan(limitMs);
    return;
  }
  expect(t.ratio, `${t.ms.toFixed(1)} ms against a reference run of ${t.referenceMs.toFixed(2)} ms`).toBeLessThan(limitMs / QUIET_MS);
}
