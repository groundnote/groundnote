import { afterEach, describe, expect, it } from "vitest";
import { rerunApprovalOnCopy } from "../../src/decision/policy/approval-rerun.js";
import { standingDryRun, STANDING_STEP_MS } from "../../src/main.js";
import type { StandingCount } from "../../src/trust/standing-discard.js";
import { closeStores, type Stores } from "../support/db.js";
import { expectWithinLimit, logged, referenceRuns, timing, wall } from "../support/reference.js";
import { openSources, openStock, stockFollow, stockStatement } from "./standing-dry-run-fixtures.js";

// The standing dry run runs as a job in the HTTP process (D498). Up to 0.5.2 the loop turned only between two pages of the
// approval rerun, each one synchronous transaction of 200 proposals: about 6 s a page in production, up to 4.7 s on a
// laptop at load 11 with 2700 open proposals; /health and every other request waited that long. Now the job reads the real
// rerun on a copy in steps of `STANDING_STEP_MS` and one more proposal (D499). The limit is on the longest stretch the
// loop could not turn while the run read.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

/**
 * The longest the loop may be held on a quiet machine: a step and one proposal. Measured on a laptop (15.12.2026, D499):
 * 61 ms on the stock of 300 (20 steps, the longest 54 ms), 56 ms on the stock with the proposal behind 50 unfit heads
 * (the longest step 51 ms); a page of 200 held it 531 ms up to 0.5.2. The limit lies between with room to each side.
 */
const LIMIT_MS = 200;

/** The longest stretch between two ticks of a 5 ms timer while the job runs, and its count. */
async function held(stores: Stores): Promise<{ count: StandingCount; longest: number; steps: number[] }> {
  const steps: number[] = [];
  const timed: typeof rerunApprovalOnCopy = (copy, scope, context, after) => {
    const run = rerunApprovalOnCopy(copy, scope, context, after);
    return {
      step: (untilMs, clock) => {
        const started = wall();
        const done = run.step(untilMs, clock);
        steps.push(wall() - started);
        return done;
      },
      answer: () => run.answer(),
    };
  };
  // The gap between two ticks is how long a request that came in between waited for its first turn.
  let last = wall();
  let longest = 0;
  const probe = setInterval(() => {
    const now = wall();
    longest = Math.max(longest, now - last);
    last = now;
  }, 5);
  const count = await standingDryRun(stockFollow, stores.scopes.dataDir, { page: timed })(() => stores.scopes.open("acme"), stores.scopes.path("acme"), "acme", { signal: new AbortController().signal, onPage: () => undefined });
  // One more tick, so the stretch of the last step is measured too.
  await new Promise((resolve) => setTimeout(resolve, 20));
  clearInterval(probe);
  return { count, longest, steps };
}

describe("the standing dry run's hold on the event loop (D499)", () => {
  it("never holds the loop longer than a step and one proposal", async () => {
    const { stores } = openStock(30, 10);
    opened.push(stores);
    const before = referenceRuns(wall);
    const run = await held(stores);
    const t = timing(run.longest, wall, before);
    process.stdout.write(`${JSON.stringify({ case: "standing-dry-run-loop", held_ms: Math.round(t.ms), steps: run.steps.length, longest_step_ms: Math.round(Math.max(...run.steps)), step_ms: STANDING_STEP_MS, ...logged(t) })}\n`);
    expect(run.count.examined).toBe(300);
    expect(run.steps.length).toBeGreaterThan(1);
    expectWithinLimit(t, LIMIT_MS);
  }, 120_000);

  // The costliest single proposal the rerun reads: first of its page, behind `SAME_HEADS` (50) open heads that say the same
  // and are each held by `volume`, so it classifies all 50 within its own step.
  it("holds it no longer for the proposal behind 50 unfit heads", async () => {
    const { stores, db, templates, add } = openSources(1);
    opened.push(stores);
    const [a] = templates as [string];
    const same = "Die Muttern der Reihe Q kommen aus dem Lager Mitte.";
    db.transaction(() => {
      for (let i = 1; i <= 149; i += 1) add(a, stockStatement(3000 + i, 0, i));
      for (let i = 0; i < 50; i += 1) add(a, same);
      add(a, same);
    })();
    const before = referenceRuns(wall);
    const run = await held(stores);
    const t = timing(run.longest, wall, before);
    process.stdout.write(`${JSON.stringify({ case: "standing-dry-run-worst", held_ms: Math.round(t.ms), steps: run.steps.length, longest_step_ms: Math.round(Math.max(...run.steps)), ...logged(t) })}\n`);
    expect(run.count.examined).toBe(201);
    expectWithinLimit(t, LIMIT_MS);
  }, 120_000);
});
