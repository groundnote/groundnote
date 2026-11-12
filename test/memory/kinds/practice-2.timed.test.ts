import { describe, it } from "vitest";
import { textPatterns } from "../../../src/decision/policy/classify.js";
import { expectWithinLimit, logged, referenceRuns, timing, wall } from "../../support/reference.js";

/**
 * Q2 of practice test 2 on hostile text, in wall time against a limit of a quiet machine, held as a count of reference
 * runs taken beside it (test/support/reference.ts). Runs in the `timed` project (vitest.config.ts).
 */

describe("Q2 stays linear on hostile text", () => {
  it.each([
    ["dates glued by separators", "1.1.11 - ".repeat(20_000)],
    ["prefixes without digits", "0 / ".repeat(40_000)],
    ["phone words before short runs", "Tel. 12 ".repeat(20_000)],
    ["one long dotted run", `0${".1".repeat(80_000)}`],
  ])("%s", (name, text) => {
    const before = referenceRuns(wall);
    const started = wall();
    textPatterns(text, 10_000);
    // 53 ms measured for 200k characters; the bound only catches a backtracking blow-up.
    const limit = timing(wall() - started, wall, before);
    console.info(`practice-2 ${JSON.stringify({ case: name, limit_ms: 3_000, ms: Math.round(limit.ms * 10) / 10, ...logged(limit) })}`);
    expectWithinLimit(limit, 3_000);
  });
});
