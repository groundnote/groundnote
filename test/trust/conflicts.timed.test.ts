import { describe, expect, it } from "vitest";
import { listProposals } from "../../src/domain/proposals.js";
import { conflictsOf } from "../../src/trust/level.js";
import { largeScope, oneKeyScope } from "./conflicts-fixtures.js";

/* V2 S1 of architecture.md §17.10: the conflicts of a list and of a flooded key stay bounded. Test data is invented. */

function timed<T>(run: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = run();
  return { value, ms: performance.now() - started };
}

describe("the conflicts of many proposals take bounded time (§17.2 c2, V2 S1)", () => {
  it("lists 2000 open proposals beside 5000 facts in one read of the keyed statements", () => {
    const acme = largeScope();
    const { value, ms } = timed(() => listProposals(acme, "https://groundnote.example.org"));
    expect(value).toHaveLength(2000);
    // Measured on a laptop: 4.4 s with one scan of every version per proposal, 0.15 s with one read per list.
    expect(ms).toBeLessThan(1500);
  });

  it("lists 2000 open proposals on one key without a row per pair", () => {
    const acme = oneKeyScope(2000);
    const { value, ms } = timed(() => listProposals(acme, "https://groundnote.example.org"));
    expect(value).toHaveLength(2000);
    expect(value.every((p) => p.trust.conflicts.length === 5 && p.trust.more_conflicts === true)).toBe(true);
    // Measured on a laptop: 7.1 s with a self-join of every pair (4 million rows), 0.19 s with the bounded walk.
    expect(ms).toBeLessThan(1500);
  });

  it("reads the conflicts of the fact on a flooded key for a search or read_rule in bounded time", () => {
    const acme = oneKeyScope(2000);
    const { value, ms } = timed(() => conflictsOf(acme, "acme-0001", "default"));
    expect(value).toEqual({ refs: [], held: 20, more: true });
    // Measured on a laptop: 3 ms, twenty held checks instead of one per proposal on the key.
    expect(ms).toBeLessThan(300);
  });
});
