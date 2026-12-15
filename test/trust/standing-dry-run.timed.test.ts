import { afterEach, describe, expect, it } from "vitest";
import { rerunApproval } from "../../src/decision/policy/approval-rerun.js";
import { standingDryRun } from "../../src/main.js";
import { closeStores, type Stores } from "../support/db.js";
import { expectWithinLimit, logged, referenceRuns, timing, wall } from "../support/reference.js";
import { openStock, stockFollow } from "./standing-dry-run-fixtures.js";

// The standing dry run runs as a job in the HTTP process (D498) and turns the event loop only between two pages: each page
// of the approval rerun is one synchronous transaction. At 200 proposals a page it held the loop for about 6 s a page in
// production, and up to 4.7 s on a laptop at load 11 with 2700 open proposals; /health and every other request waited
// that long. The limit is on the longest stretch the loop could not turn while the run read 300 open proposals.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

/**
 * The longest the loop may be held on a quiet machine. Measured on this stock at load 7 to 9 (15.12.2026): a page of 200
 * held it 531 ms (146 reference runs), pages of `STANDING_DRY_RUN_PAGE` at most 99 to 102 ms (28), most of them far less.
 * The limit lies between the two with a factor of two to each side.
 */
const LIMIT_MS = 200;

describe("the standing dry run's hold on the event loop (D499)", () => {
  it("never holds the loop longer than one short page", async () => {
    const { stores, db } = openStock(30, 10);
    opened.push(stores);
    const pages: number[] = [];
    const timed: typeof rerunApproval = (d, scope, context, request) => {
      const started = wall();
      const page = rerunApproval(d, scope, context, request);
      pages.push(wall() - started);
      return page;
    };
    const before = referenceRuns(wall);
    // The gap between two ticks of a 5 ms timer is how long a request that came in between waited for its first turn.
    let last = wall();
    let longest = 0;
    const probe = setInterval(() => {
      const now = wall();
      longest = Math.max(longest, now - last);
      last = now;
    }, 5);
    const count = await standingDryRun(stockFollow, undefined, timed)(() => db, "acme", { signal: new AbortController().signal, onPage: () => undefined });
    // One more tick, so the stretch of the last page is measured too.
    await new Promise((resolve) => setTimeout(resolve, 20));
    clearInterval(probe);
    const held = timing(longest, wall, before);
    process.stdout.write(`${JSON.stringify({ case: "standing-dry-run-loop", held_ms: Math.round(held.ms), pages: pages.length, first_page_ms: Math.round(pages[0] ?? 0), longest_page_ms: Math.round(Math.max(...pages)), ...logged(held) })}\n`);
    expect(count.examined).toBe(300);
    expectWithinLimit(held, LIMIT_MS);
  }, 120_000);
});
