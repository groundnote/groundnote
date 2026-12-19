import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../../src/config/file.js";
import { jsonLogger } from "../../../src/log.js";
import { compactResponse } from "../../../src/search/compact.js";
import { jevClient } from "../../../src/search/rerank/jev-client.js";
import { RerankStage, type RerankScope } from "../../../src/search/rerank/stage-c.js";
import type { SearchCaller, SearchOutput, SearchStages } from "../../../src/search/search.js";
import type { SearchResponse } from "../../../src/search/schemas.js";
import { NOW, type Stores } from "../../support/db.js";
import { ruleHead } from "../../support/heads.js";
import { addRule, run, searchScopes, SETTINGS } from "../support.js";
import { API_KEY, answerWith, FakeJev, type Reply } from "./fake-jev.js";

// Adversarial grid for operator decision option A (stages-b-c.md §17.10): coverage and the JEV verdict read only
// what the answer delivers, for every limit, order, scope count and use. Invented fixture of §17.7: a+b order P1
// (proposal), C1, C2, C3; stage c scores C1 0.2, C2 0.6, C3 0.9. The thresholds of use sit above C2, so only a
// delivered C3 may make an answer `covered`.
const STATEMENTS = {
  P1: "Hooks hooks hooks for the hall.",
  C1: "Hooks are counted in the hall in March.",
  C2: "Hooks for the hall are ordered in spring.",
  C3: "Black hooks are out of stock until May, the supplier said on the phone last week.",
} as const;
type Name = keyof typeof STATEMENTS;
const SCORE: Record<string, number> = { [STATEMENTS.C1]: 0.2, [STATEMENTS.C2]: 0.6, [STATEMENTS.C3]: 0.9 };
const LIMITS: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.3, threshold_proactive: 0.5 };
const OUTPUT: SearchOutput = { thresholds: { relevance_conversation: 0.7, relevance_proactive: 0.8 }, notConnected: () => [], live: () => Promise.resolve([]) };
const CONVERSATION: SearchCaller = { grantId: "service:1", kind: "service", channel: "api" };
const PROACTIVE: SearchCaller = { grantId: "service:1", kind: "service", channel: "proactive" };
// a verdict this high never lowers: an answer that still claims `covered` without a delivered C3 took it from elsewhere
const VERDICT = 0.9;

type Order = "reranker" | "pool";
type Layout = "one" | "two-same" | "two-mixed";

interface World {
  stores: Stores;
  named: Map<string, Name>;
}

function fixture(): World {
  const { stores, acme, beta } = searchScopes();
  const named = new Map<string, Name>();
  for (const [scope, db] of [["acme", acme], ["beta", beta]] as const) {
    for (const name of ["P1", "C1", "C2", "C3"] as const) {
      const id = addRule(db, { scope, status: name === "P1" ? "proposed" : "confirmed", statement: STATEMENTS[name], keywords: ["haken"], saidAt: `2026-03-${String(20 - Number(name.slice(1)))}T09:00:00Z` });
      named.set(`${scope}:rule/${id}`, name);
    }
  }
  return { stores, named };
}

function scopesFor(layout: Layout, order: Order): RerankScope[] {
  const other: Order = order === "pool" ? "reranker" : "pool";
  const entry = (name: string, o: Order): RerankScope => ({ name, reranker: true, providers_allowed: ["typesafe"], search_order: o });
  return [entry("acme", order), entry("beta", layout === "two-mixed" ? other : order)];
}

const isVerdict = (body: string): boolean => (JSON.parse(body) as { state: { rules?: string } }).state.rules !== undefined;

/** Stage c whose client also answers the verdict, recording every call. */
function judging(w: World, scopes: RerankScope[]): { stages: SearchStages; jev: FakeJev } {
  const score = answerWith((rule) => SCORE[rule] ?? 0);
  const reply = (body: string): Reply => (isVerdict(body) ? { kind: "json", body: { answers: { "0": { noul: VERDICT } }, usage: { input_tokens: 10, output_tokens: 1 } } } : score(body));
  const jev = new FakeJev(Array.from({ length: 8 }, () => reply));
  const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
  return { jev, stages: { b: null, c: new RerankStage({ reranker: LIMITS, scopes, client, asker: client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) }) } };
}

/** The statements of a verdict request in their order, by fixture name; `?` for anything else. */
function judged(body: string): string[] {
  const rules = (JSON.parse(body) as { state: { rules?: string } }).state.rules ?? "";
  return rules.split("\n").map((line) => Object.entries(STATEMENTS).find(([, s]) => line.endsWith(s))?.[0] ?? "?");
}

const delivered = (w: World, r: SearchResponse): { scope: string; name: Name | undefined; score: number | null }[] =>
  r.bundles.map((b) => ({ scope: b.head.scope, name: w.named.get(`${b.head.scope}:${b.head.ref.split("@")[0] ?? ""}`), score: b.head.rank.reranker }));

const GRID = [1, 2, 3].flatMap((limit) =>
  (["reranker", "pool"] as const).flatMap((order) =>
    (["one", "two-same", "two-mixed"] as const).flatMap((layout) => (["conversation", "proactive"] as const).map((use) => ({ limit, order, layout, use }))),
  ),
);

describe("coverage and the verdict read only what is delivered (option A, stages-b-c.md §17.10)", () => {
  it.each(GRID)("limit $limit, $order, $layout, $use", async ({ limit, order, layout, use }) => {
    const w = fixture();
    const { jev, stages } = judging(w, scopesFor(layout, order));
    const scopes = layout === "one" ? ["acme"] : ["acme", "beta"];
    const body = { scopes, text: "hooks", include_proposals: true, limit, ...(scopes.length > 1 ? { cross_scope: true } : {}) };
    const r = await run(w.stores, body, NOW, SETTINGS, stages, { caller: use === "proactive" ? PROACTIVE : CONVERSATION, output: OUTPUT });
    const out = delivered(w, r);
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(limit);

    // never `covered` unless a delivered head reaches the threshold of the use
    const threshold = use === "proactive" ? OUTPUT.thresholds.relevance_proactive : OUTPUT.thresholds.relevance_conversation;
    const reached = out.some((d) => d.score !== null && d.score >= threshold);
    expect(r.coverage).toBe(reached ? "covered" : "partial");
    // the scores on the heads are stage c's own, so `reached` is the fixture's truth, not the code's
    for (const d of out) expect(d.score).toBe(d.name === undefined || d.name === "P1" ? null : (SCORE[STATEMENTS[d.name]] ?? null));

    // every verdict judges exactly one scope's delivered scored heads in delivered order; none for a scope without one
    const scored = new Map<string, string[]>();
    for (const d of out) if (d.score !== null && d.name !== undefined) scored.set(d.scope, [...(scored.get(d.scope) ?? []), d.name]);
    const verdicts = jev.calls.filter((call) => isVerdict(call.body)).map((call) => judged(call.body));
    expect(verdicts.map((v) => v.join(",")).sort()).toEqual([...scored.values()].map((v) => v.join(",")).sort());

    // an unconfirmed proposal on rank 1 says so in the full and the compact form
    const [first] = r.bundles;
    if (first !== undefined && ruleHead(first).status === "proposed") {
      expect(first.line.startsWith("Unconfirmed")).toBe(true);
      const [compact] = compactResponse(r, (v) => JSON.stringify(v).length).bundles;
      expect(compact?.head).toMatchObject({ status: "proposed" });
      expect(compact?.line.startsWith("Unconfirmed")).toBe(true);
    }
  });

  it("the grid reaches a proposal on rank 1 and an answer without C3 (the grid has teeth)", async () => {
    const w = fixture();
    const { stages } = judging(w, scopesFor("one", "pool"));
    const r = await run(w.stores, { scopes: ["acme"], text: "hooks", include_proposals: true, limit: 2 }, NOW, SETTINGS, stages, { caller: CONVERSATION, output: OUTPUT });
    expect(delivered(w, r).map((d) => d.name)).toEqual(["P1", "C2"]);
    expect(ruleHead(r.bundles[0]).status).toBe("proposed");
  });
});
