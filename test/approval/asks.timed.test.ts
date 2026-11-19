import { describe, expect, it } from "vitest";
import { openAsks } from "../../src/approval/ask-queries.js";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { searchSettings } from "../../src/domain/rules.js";
import { jsonLogger } from "../../src/log.js";
import { validConfig } from "../support/config.js";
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
        // Every ask supported by the judge, so each reaches the pair; no other source shares a key, which one read answers (V9b).
        acme.prepare("INSERT INTO quote_supported (rule_id, rule_version, source_version, judged_at) SELECT c.rule_id, c.version, s.version, ? FROM current_version c JOIN current_source s ON s.id = c.source_id WHERE c.rule_id = ?").run(NOW.toISOString(), ruleId);
      });
      for (let i = 0; i < 20_000; i++) {
        const ruleId = proposals[i % proposals.length] ?? "";
        insert(acme, "search_log", { id: `log-${String(i)}`, at: new Date(NOW.getTime() - (i % 150) * HOUR).toISOString(), grant_id: `agent:${String(i % 7)}`, channel: "mcp", operation: "read_rule", outcome: 200, cross_scope: 0, refs: JSON.stringify([`rule/${ruleId}@1`]), terms: null, variants: null, stages: null, input_sha256: null });
      }
    })();
    const before = referenceRuns(wall);
    // With `operator-self` on, so the ground is asked for every ask at reading (V8b review R2).
    // With `two-sources` on too, so the pair search runs for every ask as well (V9b).
    const approval = ApprovalConfig.parse({ mode: "manual", operator_mailboxes: [{ address: "anna@example.org", senders: "person-only" }], scopes: { acme: { mode: "manual", trust: ["operator-self", "two-sources"] } } });
    const trust = { approval, feeders: [], search: searchSettings(parseConfig(validConfig())), log: jsonLogger(() => undefined, () => NOW) };
    const { value, ms } = timed(() => openAsks(acme, "acme", NOW, "Europe/Berlin", trust));
    const limit = timing(ms, wall, before);
    expect(value).toHaveLength(ASK_SCOPE_OPEN);
    // The ground was asked for every ask; the fixture holds no mail, so it stops at condition 2 (review R7).
    expect(value.every((ask) => ask.bases[0] === "self-not-mail")).toBe(true);
    // And the pair was asked for every ask: none has a second source of its statement.
    expect(value.every((ask) => ask.bases[1] === "two-no-second-source")).toBe(true);
    expect(value.every((ask, i) => i === 0 || (value[i - 1]?.uses7d ?? 0) >= ask.uses7d)).toBe(true);
    expectWithinLimit(limit, LIMIT_MS);
  });
});
