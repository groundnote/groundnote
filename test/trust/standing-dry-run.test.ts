import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { DISCARD_COUNT_MAX } from "../../src/decision/policy/discard-match.js";
import type { rerunApproval } from "../../src/decision/policy/approval-rerun.js";
import { TRUST_RERUN_LIMIT } from "../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { searchSettings } from "../../src/domain/rules.js";
import { jsonLogger } from "../../src/log.js";
import { standingDryRun, standingSample } from "../../src/main.js";
import type { Head } from "../../src/decision/policy/duplicate-original.js";
import { classifyRow } from "../../src/decision/policy/trust-refresh.js";
import { seed } from "../support/standing-discard.js";
import type { ApprovalRerunAnswer } from "../../src/trust/rerun-schemas.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";

// The count the approval page shows before a standing attestation (Q2 of the cut, D480 S6) stops at the production cap,
// DISCARD_COUNT_MAX, read in pages of the approval rerun (A-9319). A stub page stands in for the rerun, so the cap is
// proved without filing 5000 proposals.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const follow = () => ({ now: NOW, search: searchSettings(parseConfig(validConfig())), approval: undefined, feeders: [], release: undefined, log: jsonLogger(() => undefined, () => NOW), absorb: absorbCorroborating, agentEmails: new Set<string>() });

/**
 * A rerun page of TRUST_RERUN_LIMIT proposals, one of them a volume match, that always says more remain; with `row` it
 * hands that match to the sample's `onUnattested`, as the real rerun does.
 */
function endless(calls: { after: number }[], row?: Head): typeof rerunApproval {
  return (db, scope, context, request) => {
    calls.push({ after: request.after });
    if (row !== undefined) context.onUnattested?.(row, { ...classifyRow(db, scope, row, context, []), exceptions: ["payment", "volume"] }, ["volume-any"]);
    // A cap that never stops would loop for ever: fail long before that.
    if (calls.length > DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT + 1) throw new Error("the dry run read past its cap");
    const page: ApprovalRerunAnswer = {
      scope, mode: "manual", run: null, dry_run: true, examined: TRUST_RERUN_LIMIT, adopted: [], adopted_by: {}, held: {}, held_exceptions: {}, held_without_exception: 0, held_patterns: {}, held_doubt_sites: {}, held_exception_sets: {},
      held_digit_runs: { by_trigger: {}, by_field: {} }, digit_run_shadow: { would_free: 0, would_leave_no_exception: 0 },
      held_duplicates: { same: { confirmed: 0, open: 0 }, similar: { confirmed: 0, open: 0 }, excluded: {}, truncated: 0, volume: { first: 0, any: 0, excluded: {} }, union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 } },
      discarded: {}, would_discard: {}, would_discard_unattested: { volume: 1 }, discard_held: {}, next_after: request.after + TRUST_RERUN_LIMIT,
    };
    return page;
  };
}

describe("the standing count before an attestation (D480 S6, A-9319)", () => {
  it("stops at DISCARD_COUNT_MAX by default and names the count a lower bound", () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const calls: { after: number }[] = [];
    const count = standingDryRun(follow, undefined, endless(calls))(stores.scopes.open("acme"), "acme");
    expect(DISCARD_COUNT_MAX).toBe(5000);
    expect(count).toEqual({ hits: { volume: DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT }, examined: DISCARD_COUNT_MAX, capped: true });
    expect(calls).toHaveLength(DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT);
    expect(calls.at(-1)?.after).toBe(DISCARD_COUNT_MAX - TRUST_RERUN_LIMIT);
  });

  it("the sample stops at DISCARD_COUNT_MAX too and names its population and the cap (A-9323)", () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const [id] = seed(db);
    const row = db.prepare("SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?").get(id) as Head;
    const calls: { after: number }[] = [];
    const answer = standingSample(db, "acme", follow, { hit: "volume-any", limit: 5, seed: 3 }, undefined, endless(calls, row));
    const pages = DISCARD_COUNT_MAX / TRUST_RERUN_LIMIT;
    expect(answer).toMatchObject({ hit: "volume-any", seed: 3, examined: DISCARD_COUNT_MAX, capped: true, matched: pages });
    expect(answer.sample).toHaveLength(5);
    expect(answer.sample[0]).toMatchObject({ rule_id: id, exceptions: ["payment", "volume"], volume_at: 1 });
    expect(calls).toHaveLength(pages);
  });
});
