import { describe, expect, it } from "vitest";
import { openAsks } from "../../src/approval/ask-queries.js";
import { ASK_SCOPE_OPEN } from "../../src/trust/asks.js";
import { largeScope } from "../trust/conflicts-fixtures.js";
import { insert, NOW } from "../support/db.js";
import { expectWithinLimit, referenceRuns, timing, wall } from "../support/reference.js";

/* V3a-2 (architecture.md §17.6, review R1): the asks page reads its conflicts and uses once per page. Invented data. */

const HOUR = 3_600_000;
/** On a quiet machine, measured against the reference runs of test/support/reference.ts. */
const LIMIT_MS = 1500;

function timed<T>(run: () => T): { value: T; ms: number } {
  const started = wall();
  const value = run();
  return { value, ms: wall() - started };
}

describe("the asks page takes bounded time (§17.6, §17.7)", () => {
  it("lists the scope's 200 open asks beside 5000 facts and 20 000 uses in one read of each", () => {
    const acme = largeScope();
    const proposals = acme.prepare("SELECT rule_id FROM open_proposal ORDER BY rule_id LIMIT ?").pluck().all(ASK_SCOPE_OPEN) as string[];
    acme.transaction(() => {
      proposals.forEach((ruleId, i) => {
        insert(acme, "trust_ask", { rule_id: ruleId, version: 1, asked_by: "agent:1", reason: "Ich brauche das für das Angebot an Kunde Nord", asked_at: new Date(NOW.getTime() - (i + 1) * HOUR).toISOString() });
      });
      for (let i = 0; i < 20_000; i++) {
        const ruleId = proposals[i % proposals.length] ?? "";
        insert(acme, "search_log", { id: `log-${String(i)}`, at: new Date(NOW.getTime() - (i % 150) * HOUR).toISOString(), grant_id: `agent:${String(i % 7)}`, channel: "mcp", operation: "read_rule", outcome: 200, cross_scope: 0, refs: JSON.stringify([`rule/${ruleId}@1`]), terms: null, variants: null, stages: null, input_sha256: null });
      }
    })();
    const before = referenceRuns(wall);
    const { value, ms } = timed(() => openAsks(acme, "acme", NOW, "Europe/Berlin", { approval: undefined, feeders: [] }));
    const limit = timing(ms, wall, before);
    expect(value).toHaveLength(ASK_SCOPE_OPEN);
    expect(value.every((ask, i) => i === 0 || (value[i - 1]?.uses7d ?? 0) >= ask.uses7d)).toBe(true);
    expectWithinLimit(limit, LIMIT_MS);
  });
});
