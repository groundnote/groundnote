import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import type { RerankerConfig } from "../../../src/config/file.js";
import type { GrantKind } from "../../../src/db/ops-store.js";
import { jsonLogger } from "../../../src/log.js";
import { RELATION_GRANT, SUPPORT_GRANT } from "../../../src/memory/runtime.js";
import { recordUsage } from "../../../src/search/rerank/budget.js";
import { compactResponse } from "../../../src/search/compact.js";
import { coverageAsk, estimatedInputTokens, jevAskBody, jevClient, jevRequestBody, MAX_REQUEST_CHARS } from "../../../src/search/rerank/jev-client.js";
import type { StageCProbe } from "../../../src/search/rerank/probe.js";
import { RERANK_CALLS_PER_GRANT, RERANK_CALLS_PER_INSTANCE, RERANK_CANDIDATES, RerankStage, type RerankScope } from "../../../src/search/rerank/stage-c.js";
import type { SearchOutput, SearchRunSettings, SearchStages } from "../../../src/search/search.js";
import { NOW, type Stores } from "../../support/db.js";
import { addRule, run, searchScopes, SETTINGS } from "../support.js";
import { API_KEY, answerWith, FakeJev, type Reply } from "./fake-jev.js";
import { ruleHead } from "../../support/heads.js";
import { tombstone } from "../../support/redaction.js";

const ON: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.5, threshold_proactive: 0.5 };
const SCOPES: RerankScope[] = [
  { name: "acme", reranker: true, providers_allowed: ["typesafe"] },
  { name: "beta", reranker: true, providers_allowed: ["local"] },
];

/** Scores by statement: the stock rule is relevant, the spring rule borderline, the delivery rule not. */
const SCORES: Record<string, number> = {
  "Black hooks are out of stock until May.": 0.9123,
  "Hooks for the hall are ordered in spring.": 0.6,
  "Ask for the delivery time before ordering black hooks.": 0.2,
};
const SCORED = answerWith((rule) => SCORES[rule] ?? 0);

interface World {
  stores: Stores;
  ids: string[];
  lines: string[];
}

function world(): World {
  const { stores, acme } = searchScopes();
  const ids = [
    addRule(acme, { status: "confirmed" }),
    addRule(acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] }),
    addRule(acme, { status: "confirmed", statement: "Hooks for the hall are ordered in spring.", keywords: ["haken"] }),
  ];
  return { stores, ids, lines: [] };
}

function stagesWith(w: World, jev: FakeJev | null, reranker: RerankerConfig = ON, scopes: RerankScope[] = SCOPES): SearchStages {
  const client = jev === null ? null : jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
  const log = jsonLogger((line) => w.lines.push(line));
  return { b: null, c: new RerankStage({ reranker, scopes, client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
}

const BODY = { scopes: ["acme"], text: "hooks", include_proposals: true, limit: 50 };
const stable = (r: Awaited<ReturnType<typeof run>>) => ({ query: r.query, bundles: r.bundles, abstained: r.abstained, a: r.stages.a.state, b: r.stages.b });

function usageRows(stores: Stores): Record<string, unknown>[] {
  return stores.ops.db.prepare("SELECT scope, calls, unmetered_calls, input_tokens, cost_nusd FROM ai_usage").all() as Record<string, unknown>[];
}

describe("stage c in search() (stages-b-c.md §7–§9)", () => {
  it("keeps heads at or above the threshold, ordered by score, with rank.reranker", async () => {
    const w = world();
    const jev = new FakeJev([SCORED]);
    const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev));
    expect(r.stages.c).toMatchObject({ state: "ran", reason: null });
    expect(r.bundles.map((b) => b.head.rank.reranker)).toEqual([0.912, 0.6]);
    expect(r.bundles.map((b) => b.head.ref.split("@")[0])).toEqual([`rule/${String(w.ids[1])}`, `rule/${String(w.ids[2])}`]);
    expect(usageRows(w.stores)).toEqual([{ scope: "acme", calls: 1, unmetered_calls: 0, input_tokens: 1200, cost_nusd: 1200 * 42 }]);
  });

  it("holds a search for a message to threshold_proactive, a lookup to threshold", async () => {
    const w = world();
    const both: RerankerConfig = { ...ON, threshold: 0.3, threshold_proactive: 0.5 };
    const jev = new FakeJev([answerWith(() => 0.4), answerWith(() => 0.4)]);
    const stages = stagesWith(w, jev, both);
    const lookup = await run(w.stores, BODY, NOW, SETTINGS, stages);
    const message = await run(w.stores, { ...BODY, purpose: "message" }, NOW, SETTINGS, stages);
    expect(lookup.bundles).not.toEqual([]);
    // the threshold holds: only the best a+b head stays, marked weak and without a c score (practice test Q10)
    expect(message.bundles.map((b) => [ruleHead(b).weak, b.head.rank.reranker])).toEqual([[true, null]]);
    expect(message.abstained).toBeNull();
  });

  it("sends positions and statements only: no rule ids and no scope names", async () => {
    const w = world();
    const jev = new FakeJev([SCORED]);
    await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev));
    const body = jev.calls[0]?.body ?? "";
    expect(Object.keys((JSON.parse(body) as { questions: object }).questions).sort()).toEqual(["0", "1", "2"]);
    for (const id of w.ids) expect(body).not.toContain(id);
    expect(body).not.toContain("acme");
    expect(JSON.parse(body)).toMatchObject({ model: "jev-1.14.0", state: { request: "hooks" } });
  });

  it("uses the terms as the request when there is no text", async () => {
    const w = world();
    const jev = new FakeJev([SCORED]);
    await run(w.stores, { scopes: ["acme"], terms: ["hooks", "stock"], include_proposals: true }, NOW, SETTINGS, stagesWith(w, jev));
    expect(JSON.parse(jev.calls[0]?.body ?? "")).toMatchObject({ state: { request: "hooks stock" } });
  });

  it("an empty result after c abstains with below-reranker-threshold", async () => {
    const w = world();
    const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, new FakeJev([answerWith(() => 0.1)])));
    expect(r.bundles).toEqual([]);
    expect(r.stages.c.state).toBe("ran");
    expect(r.abstained).toMatchObject({ reason: "below-reranker-threshold" });
  });

  it("where c ran, its threshold replaces min_coverage (§14.3)", async () => {
    const w = world();
    const strict: SearchRunSettings = { ...SETTINGS, minCoverage: 1 };
    const body = { ...BODY, text: "hooks parking" };
    const lexical = await run(w.stores, body, NOW, strict);
    expect(lexical.abstained).toMatchObject({ reason: "below-min-coverage" });
    const reranked = await run(w.stores, body, NOW, strict, stagesWith(w, new FakeJev([SCORED])));
    expect(reranked.bundles).toHaveLength(2);
  });

  it("sends at most the first 50 heads; heads past them drop", async () => {
    const { stores, acme } = searchScopes();
    for (let i = 0; i < RERANK_CANDIDATES + 5; i += 1) addRule(acme, { status: "confirmed", statement: `Hooks rule number ${String(i)}.`, keywords: ["haken"] });
    const w: World = { stores, ids: [], lines: [] };
    const jev = new FakeJev([answerWith(() => 0.7)]);
    const r = await run(stores, BODY, NOW, SETTINGS, stagesWith(w, jev));
    expect(Object.keys((JSON.parse(jev.calls[0]?.body ?? "") as { questions: object }).questions)).toHaveLength(RERANK_CANDIDATES);
    expect(r.bundles).toHaveLength(RERANK_CANDIDATES);
  });

  const failures: [string, Reply[], string, number][] = [
    ["timeout", [{ kind: "hang" }], "timeout after 100 ms", 1],
    ["500", [{ kind: "text", status: 500, body: "boom" }], "provider answered 500", 1],
    ["429 twice", [{ kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } }, { kind: "text", status: 429, body: "" }], "provider answered 429", 2],
    ["network", [{ kind: "throw", error: new TypeError(`connect failed, key ${API_KEY}`) }], "network error", 1],
    ["invalid JSON", [{ kind: "text", status: 200, body: "not json" }], "invalid answer", 1],
    ["missing answer", [{ kind: "json", body: { answers: {}, usage: { input_tokens: 10, output_tokens: 0 } } }], "invalid answer", 1],
  ];
  for (const [name, script, reason, calls] of failures) {
    it(`${name}: the result equals a+b exactly, c failed with its reason, the key appears nowhere`, async () => {
      const w = world();
      const plain = await run(w.stores, BODY);
      const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, new FakeJev(script), script[0]?.kind === "hang" ? { ...ON, timeout_ms: 100 } : ON));
      expect(stable(r)).toEqual(stable(plain));
      expect(r.stages.c).toMatchObject({ state: "failed", reason });
      expect(r.bundles.every((b) => b.head.rank.reranker === null)).toBe(true);
      expect(usageRows(w.stores)).toMatchObject([{ scope: "acme", calls }]);
      const logged = w.stores.scopes.open("acme").prepare("SELECT stages FROM search_log").all();
      expect(JSON.stringify([r, w.lines, w.stores.logs, logged])).not.toContain(API_KEY);
    });
  }

  it("books an unmetered call at the estimate of its request body", async () => {
    const w = world();
    const jev = new FakeJev([{ kind: "text", status: 500, body: "" }]);
    await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev));
    const estimate = estimatedInputTokens(jev.calls[0]?.body ?? "");
    expect(estimate).toBeGreaterThan(0);
    expect(usageRows(w.stores)).toEqual([{ scope: "acme", calls: 1, unmetered_calls: 1, input_tokens: estimate, cost_nusd: estimate * 42 }]);
  });

  it("the cap is hard: timeouts alone reach it, then no further call", async () => {
    const w = world();
    const jev = new FakeJev([{ kind: "hang" }]);
    const cap = { ...ON, timeout_ms: 50, monthly_cap_usd: 0.000001 };
    const first = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev, cap));
    expect(first.stages.c).toMatchObject({ state: "failed", reason: "timeout after 50 ms" });
    const second = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev, cap));
    expect(second.stages.c.state).toBe("budget");
    expect(jev.calls).toHaveLength(1);
  });

  it("a failed usage write after a successful call keeps the reranked result and logs no text", async () => {
    const w = world();
    w.stores.ops.db.exec("CREATE TRIGGER usage_busy BEFORE INSERT ON ai_usage BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, new FakeJev([SCORED])));
    expect(r.stages.c).toMatchObject({ state: "ran", reason: null });
    expect(r.bundles.map((b) => b.head.rank.reranker)).toEqual([0.912, 0.6]);
    const errors = w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "reranker-usage-error");
    expect(errors).toEqual([expect.objectContaining({ level: "error", scope: "acme", name: "SqliteError" })]);
    expect(w.lines.join("")).not.toContain("hooks");
  });

  it("usage whose write failed counts against the cap: the next search stops at budget without a call", async () => {
    const w = world();
    w.stores.ops.db.exec("CREATE TRIGGER usage_busy BEFORE INSERT ON ai_usage BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const jev = new FakeJev([SCORED, SCORED]);
    const stages = stagesWith(w, jev, { ...ON, monthly_cap_usd: 0.000001 });
    const first = await run(w.stores, BODY, NOW, SETTINGS, stages);
    expect(first.stages.c.state).toBe("ran");
    expect(usageRows(w.stores)).toEqual([]);
    const second = await run(w.stores, BODY, NOW, SETTINGS, stages);
    expect(second.stages.c.state).toBe("budget");
    expect(jev.calls).toHaveLength(1);
    expect(w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "reranker-usage-error")).toHaveLength(2);
  });

  it("usage whose write failed is booked with the next write, once", async () => {
    const w = world();
    w.stores.ops.db.exec("CREATE TRIGGER usage_busy BEFORE INSERT ON ai_usage BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const jev = new FakeJev([SCORED, SCORED, SCORED]);
    const stages = stagesWith(w, jev);
    await run(w.stores, BODY, NOW, SETTINGS, stages);
    await run(w.stores, BODY, NOW, SETTINGS, stages);
    expect(usageRows(w.stores)).toEqual([]);
    w.stores.ops.db.exec("DROP TRIGGER usage_busy");
    await run(w.stores, BODY, NOW, SETTINGS, stages);
    const [row] = usageRows(w.stores);
    expect(usageRows(w.stores)).toHaveLength(1);
    expect(row).toMatchObject({ scope: "acme", calls: 3, unmetered_calls: 0 });
    const once = new FakeJev([SCORED]);
    const fresh = world();
    await run(fresh.stores, BODY, NOW, SETTINGS, stagesWith(fresh, once));
    const [single] = usageRows(fresh.stores);
    expect(row?.input_tokens).toBe(3 * Number(single?.input_tokens));
    expect(row?.cost_nusd).toBe(3 * Number(single?.cost_nusd));
  });

  it("proposals never go to the reranker: they follow the reranked heads in a+b order, rank.reranker null", async () => {
    const w = world();
    const proposal = addRule(w.stores.scopes.open("acme"), { status: "proposed", statement: "Hooks get a red coat of paint.", keywords: ["haken"] });
    const jev = new FakeJev([SCORED]);
    const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev));
    expect(jev.calls[0]?.body).not.toContain("red coat");
    expect(Object.keys((JSON.parse(jev.calls[0]?.body ?? "") as { questions: object }).questions)).toHaveLength(3);
    expect(r.bundles.map((b) => [b.head.ref.split("@")[0], b.head.rank.reranker])).toEqual([
      [`rule/${String(w.ids[1])}`, 0.912],
      [`rule/${String(w.ids[2])}`, 0.6],
      [`rule/${proposal}`, null],
    ]);
    const hidden = await run(w.stores, { ...BODY, include_proposals: false }, NOW, SETTINGS, stagesWith(w, new FakeJev([SCORED])));
    expect(hidden.bundles.map((b) => b.head.ref.split("@")[0])).not.toContain(`rule/${proposal}`);
  });

  it("cap reached: state budget, no call, result equals a+b", async () => {
    const w = world();
    recordUsage(w.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:1", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    const jev = new FakeJev([SCORED]);
    const plain = await run(w.stores, BODY);
    const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev, { ...ON, monthly_cap_usd: 0.04 }));
    expect(jev.calls).toHaveLength(0);
    expect(r.stages.c).toMatchObject({ state: "budget", reason: "monthly cap of 0.04 USD reached (2026-11, Europe/Berlin)" });
    expect(stable(r)).toEqual(stable(plain));
  });

  it("the grant cap stops only that grant, with a+b; another grant still reranks", async () => {
    const w = world();
    const stages = stagesWith(w, new FakeJev([SCORED]), { ...ON, monthly_cap_usd_per_grant: 0.04 });
    recordUsage(w.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:1", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    const plain = await run(w.stores, BODY);
    const capped = await run(w.stores, BODY, NOW, SETTINGS, stages);
    expect(capped.stages.c).toMatchObject({ state: "budget", reason: "monthly cap of 0.04 USD per grant reached (2026-11, Europe/Berlin)" });
    expect(stable(capped)).toEqual(stable(plain));
    const other = await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "service:2", kind: "service", channel: "api" } });
    expect(other.stages.c.state).toBe("ran");
  });

  it("books under the grant that searched, one row per grant", async () => {
    const w = world();
    const stages = stagesWith(w, new FakeJev([SCORED, SCORED]));
    await run(w.stores, BODY, NOW, SETTINGS, stages);
    await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "service:2", kind: "service", channel: "api" } });
    expect(w.stores.ops.db.prepare("SELECT grant_id, calls FROM ai_usage ORDER BY grant_id").all()).toEqual([{ grant_id: "service:1", calls: 1 }, { grant_id: "service:2", calls: 1 }]);
  });

  it("the instance cap still counts every grant", async () => {
    const w = world();
    recordUsage(w.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:2", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, new FakeJev([SCORED]), { ...ON, monthly_cap_usd: 0.04 }));
    expect(r.stages.c.state).toBe("budget");
  });

  it("unbooked usage counts against the grant that caused it, and not against another", async () => {
    const w = world();
    w.stores.ops.db.exec("CREATE TRIGGER usage_busy BEFORE INSERT ON ai_usage BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const jev = new FakeJev([SCORED, SCORED]);
    const stages = stagesWith(w, jev, { ...ON, monthly_cap_usd_per_grant: 0.000001 });
    await run(w.stores, BODY, NOW, SETTINGS, stages);
    const same = await run(w.stores, BODY, NOW, SETTINGS, stages);
    expect(same.stages.c.state).toBe("budget");
    const other = await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "service:2", kind: "service", channel: "api" } });
    expect(other.stages.c.state).toBe("ran");
    expect(jev.calls).toHaveLength(2);
  });

  it("flush writes what is unbooked at shutdown, once", async () => {
    const w = world();
    w.stores.ops.db.exec("CREATE TRIGGER usage_busy BEFORE INSERT ON ai_usage BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const stage = new RerankStage({ reranker: ON, scopes: SCOPES, client: jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: new FakeJev([SCORED]).fetch, now: () => performance.now() }), ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger((line) => w.lines.push(line)) });
    await run(w.stores, BODY, NOW, SETTINGS, { b: null, c: stage });
    expect(usageRows(w.stores)).toEqual([]);
    w.stores.ops.db.exec("DROP TRIGGER usage_busy");
    stage.flush();
    stage.flush();
    expect(usageRows(w.stores)).toMatchObject([{ scope: "acme", calls: 1 }]);
  });

  it("flush with a write that still fails logs the rows it loses and throws nothing", async () => {
    const w = world();
    w.stores.ops.db.exec("CREATE TRIGGER usage_busy BEFORE INSERT ON ai_usage BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const stage = new RerankStage({ reranker: ON, scopes: SCOPES, client: jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: new FakeJev([SCORED]).fetch, now: () => performance.now() }), ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger((line) => w.lines.push(line)) });
    await run(w.stores, BODY, NOW, SETTINGS, { b: null, c: stage });
    expect(() => {
      stage.flush();
    }).not.toThrow();
    const lost = w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "reranker-usage-lost");
    expect(lost).toEqual([expect.objectContaining({ level: "error", unbooked_rows: 1 })]);
  });

  it("off globally, off for the scope, not allowed: no call and the reasons of §9", async () => {
    const w = world();
    const jev = new FakeJev([]);
    const global = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev, { enabled: false }));
    expect(global.stages.c).toEqual({ state: "off", duration_ms: null, reason: "disabled in config" });
    const scopeOff = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev, ON, [{ name: "acme", reranker: false, providers_allowed: ["typesafe"] }]));
    expect(scopeOff.stages.c).toEqual({ state: "off", duration_ms: null, reason: "disabled for this scope" });
    const beta = await run(w.stores, { ...BODY, scopes: ["beta"] }, NOW, SETTINGS, stagesWith(w, jev));
    expect(beta.stages.c).toEqual({ state: "not-allowed", duration_ms: null, reason: "provider typesafe not allowed for this scope" });
    expect(jev.calls).toHaveLength(0);
  });

  it("a scope that forbids the reranker stops c for the whole search: no call, the allowed scope is skipped", async () => {
    const w = world();
    const jev = new FakeJev([SCORED]);
    const plain = await run(w.stores, { ...BODY, scopes: ["acme", "beta"], cross_scope: true });
    const r = await run(w.stores, { ...BODY, scopes: ["acme", "beta"], cross_scope: true }, NOW, SETTINGS, stagesWith(w, jev));
    expect(jev.calls).toHaveLength(0);
    expect(r.stages.c).toMatchObject({ state: "skipped", duration_ms: null, reason: "acme: another scope of this search does not allow the reranker; beta: provider typesafe not allowed for this scope" });
    expect(stable(r)).toEqual(stable(plain));
    const own = (scope: string) => {
      const row = w.stores.scopes.open(scope).prepare("SELECT stages FROM search_log WHERE outcome = 200 ORDER BY rowid DESC LIMIT 1").get() as { stages: string };
      return (JSON.parse(row.stages) as { c: { state: string } }).c.state;
    };
    expect([own("acme"), own("beta")]).toEqual(["skipped", "not-allowed"]);
  });

  it("the blocking scope may come first, and reranker: false blocks like a missing provider", async () => {
    const w = world();
    const jev = new FakeJev([SCORED]);
    const scopes = [{ name: "beta", reranker: false, providers_allowed: ["typesafe"] }, { name: "acme", reranker: true, providers_allowed: ["typesafe"] }];
    const r = await run(w.stores, { ...BODY, scopes: ["beta", "acme"], cross_scope: true }, NOW, SETTINGS, stagesWith(w, jev, ON, scopes));
    expect(jev.calls).toHaveLength(0);
    expect(r.stages.c.state).toBe("skipped");
  });

  it("no scope may run c: the first scope's state, not skipped", async () => {
    const w = world();
    const scopes = [{ name: "acme", reranker: false, providers_allowed: ["typesafe"] }, { name: "beta", reranker: true, providers_allowed: ["local"] }];
    const r = await run(w.stores, { ...BODY, scopes: ["acme", "beta"], cross_scope: true }, NOW, SETTINGS, stagesWith(w, new FakeJev([]), ON, scopes));
    expect(r.stages.c.state).toBe("off");
  });

  it("every scope allows c: it runs in each, and each scope books its own call", async () => {
    const w = world();
    addRule(w.stores.scopes.open("beta"), { scope: "beta", status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
    const scopes = [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }, { name: "beta", reranker: true, providers_allowed: ["typesafe"] }];
    const jev = new FakeJev([SCORED, SCORED]);
    const r = await run(w.stores, { ...BODY, scopes: ["acme", "beta"], cross_scope: true }, NOW, SETTINGS, stagesWith(w, jev, ON, scopes));
    expect(r.stages.c.state).toBe("ran");
    expect(jev.calls).toHaveLength(2);
    expect(usageRows(w.stores).map((row) => row.scope).sort()).toEqual(["acme", "beta"]);
  });

  it("no head reaches c: ran with nothing to rerank, no call", async () => {
    const w = world();
    const jev = new FakeJev([]);
    const r = await run(w.stores, { ...BODY, text: "zebra" }, NOW, SETTINGS, stagesWith(w, jev));
    expect(r.stages.c).toMatchObject({ state: "ran", reason: "nothing to rerank" });
    expect(r.abstained).toMatchObject({ reason: "no-candidate" });
    expect(jev.calls).toHaveLength(0);
  });
});

describe("the agents' cap (D435)", () => {
  const agent = (n: number) => ({ caller: { grantId: `agent:${String(n)}`, kind: "agent" as const, channel: "mcp" as const } });
  const spend = (w: World, grantId: string, inputTokens: number): void => {
    recordUsage(w.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId, calls: 1, unmeteredCalls: 0, inputTokens, outputTokens: 0 });
  };

  it("two agents reach it together: a third agent answers budget with a+b, a person and a service still rerank", async () => {
    const w = world();
    spend(w, "agent:1", 600_000);
    spend(w, "agent:2", 600_000);
    const jev = new FakeJev([SCORED, SCORED]);
    const stages = stagesWith(w, jev, { ...ON, monthly_cap_usd_agents: 0.05 });
    const plain = await run(w.stores, BODY, NOW, SETTINGS, undefined, agent(3));
    const third = await run(w.stores, BODY, NOW, SETTINGS, stages, agent(3));
    expect(third.stages.c).toMatchObject({ state: "budget", reason: "monthly cap of 0.05 USD for agent grants reached (2026-11, Europe/Berlin)" });
    expect(stable(third)).toEqual(stable(plain));
    expect((await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "person:4", kind: "person", channel: "api" } })).stages.c.state).toBe("ran");
    expect((await run(w.stores, BODY, NOW, SETTINGS, stages)).stages.c.state).toBe("ran");
    expect(jev.calls).toHaveLength(2);
    expect(stages.c?.readiness(["acme"], "agent:3")).toBe("budget");
    expect(stages.c?.readiness(["acme"], "person:4")).toBe("on");
  });

  it("agents' spending still counts for the instance cap and for each grant's own", async () => {
    const w = world();
    spend(w, "agent:1", 1_000_000);
    const loose = { ...ON, monthly_cap_usd_agents: 1000 };
    const person = { caller: { grantId: "person:4", kind: "person" as const, channel: "api" as const } };
    const instance = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, new FakeJev([SCORED]), { ...loose, monthly_cap_usd: 0.04 }), person);
    expect(instance.stages.c).toMatchObject({ state: "budget", reason: "monthly cap of 0.04 USD reached (2026-11, Europe/Berlin)" });
    const own = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, new FakeJev([SCORED]), { ...loose, monthly_cap_usd_per_grant: 0.04 }), agent(1));
    expect(own.stages.c).toMatchObject({ state: "budget", reason: "monthly cap of 0.04 USD per grant reached (2026-11, Europe/Berlin)" });
  });

  it("an agent's call in flight and its unbooked usage count for the other agents", async () => {
    const w = world();
    const held: ((error: Error) => void)[] = [];
    const fetch = (): Promise<Response> => new Promise((_resolve, reject) => held.push(reject));
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch, now: () => performance.now() });
    const tight = { ...ON, monthly_cap_usd_agents: 0.000001 };
    const c = new RerankStage({ reranker: tight, scopes: SCOPES, client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger((line) => w.lines.push(line)) });
    const holder = run(w.stores, BODY, NOW, SETTINGS, { b: null, c }, agent(1));
    await vi.waitFor(() => {
      expect(held).toHaveLength(1);
    });
    // nothing is booked yet: only the reservation of the call in flight reaches the cap
    expect(usageRows(w.stores)).toEqual([]);
    expect((await run(w.stores, BODY, NOW, SETTINGS, { b: null, c }, agent(2))).stages.c).toMatchObject({ state: "budget", reason: expect.stringContaining("for agent grants") as unknown });
    for (const fail of held) fail(new Error("released by the test"));
    expect((await holder).stages.c.state).toBe("failed");

    const busy = world();
    busy.stores.ops.db.exec("CREATE TRIGGER usage_busy BEFORE INSERT ON ai_usage BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const jev = new FakeJev([SCORED, SCORED]);
    const stages = stagesWith(busy, jev, tight);
    expect((await run(busy.stores, BODY, NOW, SETTINGS, stages, agent(1))).stages.c.state).toBe("ran");
    expect(usageRows(busy.stores)).toEqual([]);
    expect((await run(busy.stores, BODY, NOW, SETTINGS, stages, agent(2))).stages.c).toMatchObject({ state: "budget", reason: expect.stringContaining("for agent grants") as unknown });
    expect((await run(busy.stores, BODY, NOW, SETTINGS, stages)).stages.c.state).toBe("ran");
  });

  it("answers budget with the cap reached exactly, and reranks just under it", async () => {
    const reached = world();
    spend(reached, "agent:1", 1_000_000);
    const atCap = await run(reached.stores, BODY, NOW, SETTINGS, stagesWith(reached, new FakeJev([SCORED]), { ...ON, monthly_cap_usd_agents: 0.042 }), agent(2));
    expect(atCap.stages.c).toMatchObject({ state: "budget", reason: "monthly cap of 0.042 USD for agent grants reached (2026-11, Europe/Berlin)" });

    const under = world();
    spend(under, "agent:1", 999_999);
    const jev = new FakeJev([SCORED]);
    expect((await run(under.stores, BODY, NOW, SETTINGS, stagesWith(under, jev, { ...ON, monthly_cap_usd_agents: 0.042 }), agent(2))).stages.c.state).toBe("ran");
    expect(jev.calls).toHaveLength(1);
  });

  it("with a cap of 0 an agent never reranks, a person and a service do", async () => {
    const w = world();
    const jev = new FakeJev([SCORED, SCORED]);
    const stages = stagesWith(w, jev, { ...ON, monthly_cap_usd_agents: 0 });
    expect((await run(w.stores, BODY, NOW, SETTINGS, stages, agent(1))).stages.c).toMatchObject({ state: "budget", reason: "monthly cap of 0 USD for agent grants reached (2026-11, Europe/Berlin)" });
    expect((await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "person:4", kind: "person", channel: "mcp" } })).stages.c.state).toBe("ran");
    expect((await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "service:5", kind: "service", channel: "api" } })).stages.c.state).toBe("ran");
    expect(jev.calls).toHaveLength(2);
    expect(stages.c?.readiness(["acme"], "agent:1")).toBe("budget");
    expect(stages.c?.readiness(["acme"], "person:4")).toBe("on");
    expect(stages.c?.readiness(["acme"], "service:5")).toBe("on");
  });

  it("counts the month in the instance zone, not in UTC", () => {
    const w = world();
    const usage = (at: string, grantId: string): void => {
      recordUsage(w.stores.ops, { now: new Date(at), zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId, calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    };
    // 2026-11-01T00:30 CET: in Berlin a new month has begun, in UTC it is still October
    const stage = (): RerankStage =>
      new RerankStage({ reranker: { ...ON, monthly_cap_usd_agents: 0.04 }, scopes: SCOPES, client: jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: new FakeJev([]).fetch, now: () => performance.now() }), ops: w.stores.ops, zone: "Europe/Berlin", now: () => new Date("2026-10-31T23:30:00.000Z"), log: jsonLogger(() => undefined) });
    // 23:30 CET on 31 October: last month's spending
    usage("2026-10-31T22:30:00.000Z", "agent:1");
    expect(stage().readiness(["acme"], "agent:2")).toBe("on");
    // 00:10 CET on 1 November, still 31 October in UTC: this month's
    usage("2026-10-31T23:10:00.000Z", "agent:1");
    expect(stage().readiness(["acme"], "agent:2")).toBe("budget");
  });

  it("the service's own uses do not count for the agents' cap", async () => {
    const w = world();
    for (const grantId of ["service:quality", SUPPORT_GRANT, RELATION_GRANT]) spend(w, grantId, 1_000_000);
    const jev = new FakeJev([SCORED]);
    const stages = stagesWith(w, jev, { ...ON, monthly_cap_usd_agents: 0.04 });
    expect(stages.c?.readiness(["acme"], "agent:1")).toBe("on");
    expect((await run(w.stores, BODY, NOW, SETTINGS, stages, agent(1))).stages.c.state).toBe("ran");
  });

  it("a grant of an unknown kind is held to the agents' cap, and its usage counts for it", async () => {
    const w = world();
    const robot = "robot" as GrantKind;
    const stages = stagesWith(w, new FakeJev([]), { ...ON, monthly_cap_usd_agents: 0 });
    expect((await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "robot:9", kind: robot, channel: "mcp" } })).stages.c).toMatchObject({ state: "budget", reason: expect.stringContaining("for agent grants") as unknown });

    const spent = world();
    spend(spent, "robot:9", 1_000_000);
    expect(stagesWith(spent, new FakeJev([]), { ...ON, monthly_cap_usd_agents: 0.042 }).c?.readiness(["acme"], "agent:2")).toBe("budget");
  });

  it("reads the kind from the grant id alone: an agent's id is capped whatever kind its caller names, as are an id without a colon and an empty one", async () => {
    const w = world();
    const jev = new FakeJev([SCORED]);
    const stages = stagesWith(w, jev, { ...ON, monthly_cap_usd_agents: 0 });
    // readiness took a kind of its own before, and readiness(["acme"], "agent:1", "person") answered on
    for (const grantId of ["agent:1", "agent", ""]) expect(stages.c?.readiness(["acme"], grantId)).toBe("budget");
    expect(stages.c?.readiness(["acme"], "person:1")).toBe("on");
    const misnamed = await run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: "agent:1", kind: "service", channel: "api" } });
    expect(misnamed.stages.c).toMatchObject({ state: "budget", reason: expect.stringContaining("for agent grants") as unknown });
    const asked: string[] = [];
    const asker = { ask: () => (asked.push("ask"), Promise.reject(new Error("must not be asked"))) };
    const c = new RerankStage({ reranker: { ...ON, monthly_cap_usd_agents: 0 }, scopes: SCOPES, client: jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() }), asker, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) });
    const question = { question: "q", criteria: { true: "yes", false: "no" }, state: {}, items: [{ statement: "s" }], deadline: performance.now() + 60_000, signal: new AbortController().signal, stillSendable: () => true };
    expect(await c.ask("acme", "agent:1", question)).toMatchObject({ state: "stopped", outcome: { state: "budget", reason: expect.stringContaining("for agent grants") as unknown } });
    expect(asked).toEqual([]);
    expect(jev.calls).toHaveLength(0);
  });
});

describe("order apart from scoring (search_order, stages-b-c.md §17)", () => {
  // §17.7: a+b order P1 (proposal), C1, C2, C3; c scores C1 0.2, C2 0.6, C3 0.9 at threshold 0.3 and
  // threshold_proactive 0.5. Stage c answers C3, C2, P1; the pool order of the same heads is P1, C2, C3.
  const STATEMENTS = {
    P1: "Hooks hooks hooks for the hall.",
    C1: "Hooks are counted in the hall in March.",
    C2: "Hooks for the hall are ordered in spring.",
    C3: "Black hooks are out of stock until May, the supplier said on the phone last week.",
  } as const;
  type Name = keyof typeof STATEMENTS;
  const SCORE: Record<string, number> = { [STATEMENTS.C1]: 0.2, [STATEMENTS.C2]: 0.6, [STATEMENTS.C3]: 0.9 };
  const BY_SCORE = answerWith((rule) => SCORE[rule] ?? 0);
  const LIMITS: RerankerConfig = { ...ON, threshold: 0.3, threshold_proactive: 0.5 };
  const PROACTIVE = { caller: { grantId: "service:1", kind: "service", channel: "proactive" } } as const;
  const VERDICT = { kind: "json", body: { answers: { "0": { noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 1 } } } as const;
  type Order = "reranker" | "pool";

  function scopesIn(acme?: Order, beta?: Order): RerankScope[] {
    const entry = (name: string, order: Order | undefined): RerankScope => ({ name, reranker: true, providers_allowed: ["typesafe"], ...(order === undefined ? {} : { search_order: order }) });
    return [entry("acme", acme), entry("beta", beta)];
  }

  /** The four heads in both scopes; `named` maps `<scope>:rule/<id>` to its name. */
  function fixture(): World & { named: Map<string, Name> } {
    const { stores, acme, beta } = searchScopes();
    const named = new Map<string, Name>();
    for (const [scope, db] of [["acme", acme], ["beta", beta]] as const) {
      for (const name of ["P1", "C1", "C2", "C3"] as const) {
        const id = addRule(db, { scope, status: name === "P1" ? "proposed" : "confirmed", statement: STATEMENTS[name], keywords: ["haken"], saidAt: `2026-03-${String(20 - Number(name.slice(1)))}T09:00:00Z` });
        named.set(`${scope}:rule/${id}`, name);
      }
    }
    return { stores, ids: [], lines: [], named };
  }

  function staged(w: World, jev: FakeJev, scopes: RerankScope[], verdict?: number | null): SearchStages {
    const stages = stagesWith(w, jev, LIMITS, scopes);
    if (verdict !== undefined && stages.c instanceof RerankStage) stages.c.cover = () => Promise.resolve(verdict);
    return stages;
  }

  const names = (w: { named: Map<string, Name> }, r: Awaited<ReturnType<typeof run>>): (Name | undefined)[] => r.bundles.map((b) => w.named.get(`${b.head.scope}:${b.head.ref.split("@")[0] ?? ""}`));
  const ranks = (w: { named: Map<string, Name> }, r: Awaited<ReturnType<typeof run>>): Record<string, number | null> =>
    Object.fromEntries(r.bundles.map((b, i): [string, number | null] => [String(names(w, r)[i]), b.head.rank.reranker]));

  it("T1: pool shows the heads stage c keeps in a+b order, with the same rank.reranker per head", async () => {
    const w = fixture();
    const plain = await run(w.stores, BODY, NOW, SETTINGS);
    const reranker = await run(w.stores, BODY, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("reranker")));
    const pool = await run(w.stores, BODY, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("pool")));
    expect(names(w, plain)).toEqual(["P1", "C1", "C2", "C3"]);
    expect(names(w, reranker)).toEqual(["C3", "C2", "P1"]);
    expect(names(w, pool)).toEqual(["P1", "C2", "C3"]);
    expect(ranks(w, pool)).toEqual(ranks(w, reranker));
    expect(ranks(w, pool)).toEqual({ P1: null, C2: 0.6, C3: 0.9 });
    expect(pool.stages.c).toMatchObject({ state: "ran", reason: null });
  });

  it("T2′: coverage comes from the delivered bundles in every order (§17.10)", async () => {
    const coverage = async (order: Order, limit: number, extra = {}) => {
      const w = fixture();
      const r = await run(w.stores, { ...BODY, limit }, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn(order), null), extra);
      return [names(w, r), r.coverage];
    };
    expect(await coverage("pool", 1)).toEqual([["P1"], "partial"]);
    expect(await coverage("pool", 3)).toEqual([["P1", "C2", "C3"], "covered"]);
    expect(await coverage("pool", 2, PROACTIVE)).toEqual([["P1", "C2"], "covered"]);
    expect(await coverage("reranker", 1)).toEqual([["C3"], "covered"]);
  });

  it("T3: a proactive search holds threshold_proactive in both orders", async () => {
    const w = fixture();
    const decided = { ...BODY, include_proposals: false };
    const low = answerWith(() => 0.4);
    for (const order of ["reranker", "pool"] as const) {
      const empty = await run(w.stores, decided, NOW, SETTINGS, staged(w, new FakeJev([low]), scopesIn(order)), PROACTIVE);
      expect(empty.bundles).toEqual([]);
      expect(empty.abstained).toMatchObject({ reason: "below-reranker-threshold" });
    }
    const reranker = await run(w.stores, decided, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("reranker")), PROACTIVE);
    const pool = await run(w.stores, decided, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("pool")), PROACTIVE);
    expect(names(w, reranker)).toEqual(["C3", "C2"]);
    expect(names(w, pool)).toEqual(["C2", "C3"]);
    expect(pool.coverage).toBe(reranker.coverage);
  });

  it("T4: Q10 keeps the same weak head in both orders, at its pool position under pool, and claims partial", async () => {
    const w = fixture();
    const message = { ...BODY, purpose: "message" };
    const low = answerWith(() => 0.1);
    const reranker = await run(w.stores, message, NOW, SETTINGS, staged(w, new FakeJev([low]), scopesIn("reranker")));
    const pool = await run(w.stores, message, NOW, SETTINGS, staged(w, new FakeJev([low]), scopesIn("pool")));
    const weak = (r: Awaited<ReturnType<typeof run>>) => r.bundles.map((b, i) => [names(w, r)[i], b.head.kind === "passage" ? undefined : ruleHead(b).weak]);
    expect(weak(reranker)).toEqual([
      ["C1", true],
      ["P1", undefined],
    ]);
    expect(weak(pool)).toEqual([
      ["P1", undefined],
      ["C1", true],
    ]);
    expect([reranker.coverage, pool.coverage]).toEqual(["partial", "partial"]);
  });

  it("T5: without the key and with reranker the answer, the stages and the search_log rows are the same", async () => {
    const w = fixture();
    const without = await run(w.stores, BODY, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn()));
    const named = await run(w.stores, BODY, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("reranker")));
    expect(stable(named)).toEqual(stable(without));
    expect([named.coverage, named.stages.c.state, named.stages.c.reason]).toEqual([without.coverage, without.stages.c.state, without.stages.c.reason]);
    const rows = (w.stores.scopes.open("acme").prepare("SELECT refs, stages FROM search_log ORDER BY rowid").all() as { refs: string; stages: string }[]).map((row) => {
      const stages = JSON.parse(row.stages) as Record<string, { state: string; reason: string | null }>;
      return [row.refs, Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, typeof v === "object" ? [v.state, v.reason] : v]))];
    });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(rows[0]);
  });

  it("T6: a search over a pool and a reranker scope runs c for both, each in its own order, interleaved by position", async () => {
    const w = fixture();
    const scopes = scopesIn("pool", "reranker");
    const acme = await run(w.stores, BODY, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopes));
    const beta = await run(w.stores, { ...BODY, scopes: ["beta"] }, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopes));
    const jev = new FakeJev([BY_SCORE, BY_SCORE]);
    const both = await run(w.stores, { ...BODY, scopes: ["acme", "beta"], cross_scope: true }, NOW, SETTINGS, staged(w, jev, scopes));
    expect(jev.calls).toHaveLength(2);
    expect(both.stages.c).toMatchObject({ state: "ran", reason: null });
    expect(names(w, acme)).toEqual(["P1", "C2", "C3"]);
    expect(names(w, beta)).toEqual(["C3", "C2", "P1"]);
    const scoped = (r: Awaited<ReturnType<typeof run>>) => r.bundles.map((b, i) => `${b.head.scope}:${String(names(w, r)[i])}`);
    expect(scoped(both)).toEqual(["acme:P1", "beta:C3", "acme:C2", "beta:C2", "acme:C3", "beta:P1"]);
  });

  it("T9: a pool scope sends the same JEV request and the same verdict call as a reranker scope", async () => {
    const bodies = async (order: Order): Promise<string[]> => {
      const w = fixture();
      const jev = new FakeJev([BY_SCORE, VERDICT]);
      const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
      const c = new RerankStage({ reranker: LIMITS, scopes: scopesIn(order), client, asker: client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) });
      const r = await run(w.stores, BODY, NOW, SETTINGS, { b: null, c });
      expect(r.coverage).toBe("covered");
      return jev.calls.map((call) => call.body);
    };
    const reranker = await bodies("reranker");
    const pool = await bodies("pool");
    expect([reranker.length, pool.length]).toEqual([2, 2]);
    expect(pool[0]).toEqual(reranker[0]);
  });

  /** `rule/<id>` of a fixture head in a scope. */
  function refOf(w: { named: Map<string, Name> }, scope: string, name: Name): string {
    const key = [...w.named.entries()].find(([k, v]) => v === name && k.startsWith(`${scope}:`))?.[0];
    if (key === undefined) throw new Error(`no ${name} in ${scope}`);
    return key.slice(scope.length + 1);
  }

  /** Stage c's answer, after the head was erased while the call was on its way (a redaction between the stages). */
  function erasing(w: World & { named: Map<string, Name> }, name: Name, score = BY_SCORE): (body: string) => Reply {
    return (body) => {
      tombstone(w.stores.scopes.open("acme"), refOf(w, "acme", name));
      return score(body);
    };
  }

  it("R2: a pool head erased while c answers leaves an empty answer, and an empty answer claims none", async () => {
    const answer = async (order: Order) => {
      const w = fixture();
      const r = await run(w.stores, { ...BODY, limit: 1 }, NOW, SETTINGS, staged(w, new FakeJev([erasing(w, "P1")]), scopesIn(order), null));
      return { names: names(w, r), coverage: r.coverage, abstained: r.abstained };
    };
    expect(await answer("reranker")).toMatchObject({ names: ["C3"], coverage: "covered", abstained: null });
    const pool = await answer("pool");
    expect(pool.names).toEqual([]);
    expect(pool.coverage).toBe("none");
    expect(pool.abstained).not.toBeNull();
  });

  it("R2: a scored head erased while c answers drops from both orders alike (limit 3)", async () => {
    const answer = async (order: Order) => {
      const w = fixture();
      const r = await run(w.stores, { ...BODY, limit: 3 }, NOW, SETTINGS, staged(w, new FakeJev([erasing(w, "C3")]), scopesIn(order), null));
      return { names: names(w, r), coverage: r.coverage, abstained: r.abstained };
    };
    const reranker = await answer("reranker");
    const pool = await answer("pool");
    expect(reranker.names).toEqual(["C2", "P1"]);
    expect(pool.names).toEqual(["P1", "C2"]);
    expect([pool.coverage, pool.abstained]).toEqual([reranker.coverage, reranker.abstained]);
  });

  it("T2x: over a pool and a reranker scope, coverage reads the bundles the interleave delivers", async () => {
    const answer = async (limit: number) => {
      const w = fixture();
      const r = await run(w.stores, { ...BODY, scopes: ["acme", "beta"], cross_scope: true, limit }, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE, BY_SCORE]), scopesIn("pool", "reranker"), null));
      return [r.bundles.map((b, i) => `${b.head.scope}:${String(names(w, r)[i])}`), r.coverage];
    };
    expect(await answer(1)).toEqual([["acme:P1"], "partial"]);
    expect(await answer(2)).toEqual([["acme:P1", "beta:C3"], "covered"]);
  });

  it("S3: a head erased before c answers is missing from the bundles and from the coverage scores in both orders", async () => {
    // only C3 reaches this relevance threshold, so a coverage that still read its score would say covered
    const output: SearchOutput = { thresholds: { relevance_conversation: 0.7, relevance_proactive: 0.9 }, notConnected: () => [], live: () => Promise.resolve([]) };
    const answer = async (order: Order) => {
      const w = fixture();
      const r = await run(w.stores, BODY, NOW, SETTINGS, staged(w, new FakeJev([erasing(w, "C3")]), scopesIn(order), null), { output });
      return { names: names(w, r), coverage: r.coverage };
    };
    const reranker = await answer("reranker");
    const pool = await answer("pool");
    expect(pool.names).not.toContain("C3");
    expect(pool.coverage).toBe("partial");
    expect(pool.coverage).toBe(reranker.coverage);
  });

  /** Stage c with a recording client that also gives the verdict: `verdicts` in call order, the rerank by `score`. */
  function judging(w: World, scopes: RerankScope[], verdicts: number[], score = BY_SCORE): { stages: SearchStages; jev: FakeJev } {
    let given = 0;
    const reply = (body: string): Reply => {
      if ((JSON.parse(body) as { state: { rules?: string } }).state.rules === undefined) return score(body);
      const noul = verdicts[given] ?? 0;
      given += 1;
      return { kind: "json", body: { answers: { "0": { noul } }, usage: { input_tokens: 10, output_tokens: 1 } } };
    };
    const jev = new FakeJev(Array.from({ length: 8 }, () => reply));
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    return { jev, stages: { b: null, c: new RerankStage({ reranker: LIMITS, scopes, client, asker: client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) }) } };
  }

  /** The statements of a verdict request in their order, by fixture name. */
  function judged(body: string | undefined): Name[] {
    const rules = (JSON.parse(body ?? "{}") as { state?: { rules?: string } }).state?.rules ?? "";
    return rules.split("\n").map((line) => (Object.entries(STATEMENTS).find(([, s]) => line.endsWith(s))?.[0] ?? "?") as Name);
  }

  const verdictCalls = (jev: FakeJev) => jev.calls.filter((call) => (JSON.parse(call.body) as { state: { rules?: string } }).state.rules !== undefined);

  it("TV1: the verdict judges the delivered scored heads in delivered order, never a proposal", async () => {
    const w = fixture();
    const all = answerWith(() => 0.7);
    const reranker = judging(w, scopesIn("reranker"), [0.9], all);
    await run(w.stores, { ...BODY, limit: 2 }, NOW, SETTINGS, reranker.stages);
    expect(judged(verdictCalls(reranker.jev)[0]?.body)).toHaveLength(2);
    const pool = judging(w, scopesIn("pool"), [0.9]);
    await run(w.stores, { ...BODY, limit: 3 }, NOW, SETTINGS, pool.stages);
    expect(judged(verdictCalls(pool.jev)[0]?.body)).toEqual(["C2", "C3"]);
  });

  it("TV2: without a delivered scored head there is no verdict call and no usage for one", async () => {
    const w = fixture();
    const { jev, stages } = judging(w, scopesIn("pool"), [0.9]);
    const r = await run(w.stores, { ...BODY, limit: 1 }, NOW, SETTINGS, stages);
    expect(names(w, r)).toEqual(["P1"]);
    expect(jev.calls).toHaveLength(1);
    expect(usageRows(w.stores).map((row) => row.calls)).toEqual([1]);
  });

  // A void verdict judged heads the agent does not get: a low one still holds for the delivered part (fewer heads never
  // answer more), a high one cannot vouch for it, so it caps at partial (S4, R7).
  it.each([
    [0.1, "none"],
    [0.3, "partial"],
    [0.9, "partial"],
  ] as const)("TV3: a judged head erased while the verdict waits voids verdict %s: at most %s, with a log line without content", async (given, expected) => {
    const w = fixture();
    const lines: string[] = [];
    const { stages } = judging(w, scopesIn("reranker"), [given]);
    const verdictErasing = stages.c as RerankStage;
    const cover = verdictErasing.cover.bind(verdictErasing);
    verdictErasing.cover = async (input) => {
      const verdict = await cover(input);
      tombstone(w.stores.scopes.open("acme"), refOf(w, "acme", "C3"));
      return verdict;
    };
    const r = await run(w.stores, { ...BODY, limit: 3 }, NOW, SETTINGS, stages, { log: jsonLogger((line) => lines.push(line)) });
    expect(names(w, r)).toEqual(["C2", "P1"]);
    // the delivered C2 at 0.6 alone would claim covered
    expect(r.coverage).toBe(expected);
    const dropped = lines.filter((line) => line.includes("coverage-verdict-capped"));
    expect(dropped).toHaveLength(1);
    for (const s of Object.values(STATEMENTS)) expect(dropped[0]).not.toContain(s);
  });

  it("TV4: two scopes, one verdict each over its own delivered heads, the best counts", async () => {
    const w = fixture();
    const { jev, stages } = judging(w, scopesIn("reranker", "pool"), [0.1, 0.9]);
    const r = await run(w.stores, { ...BODY, scopes: ["acme", "beta"], cross_scope: true }, NOW, SETTINGS, stages);
    expect(verdictCalls(jev).map((call) => judged(call.body)).sort()).toEqual([
      ["C2", "C3"],
      ["C3", "C2"],
    ]);
    expect(r.coverage).toBe("covered");
  });

  it("TM1: a delivery cut is what coverage and the verdict see", async () => {
    const strict: SearchOutput = { thresholds: { relevance_conversation: 0.7, relevance_proactive: 0.9 }, notConnected: () => [], live: () => Promise.resolve([]) };
    // the cut drops the only head at the threshold
    const w = fixture();
    const cut = await run(w.stores, { ...BODY, limit: 3 }, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("pool"), null), { output: strict, delivered: () => 2 });
    expect(cut.coverage).toBe("partial");
    // a judged head the cut drops voids the verdict: a low one still holds, a high one caps at partial (S4, R7)
    for (const [given, expected] of [
      [0.1, "none"],
      [0.3, "partial"],
      [0.9, "partial"],
    ] as const) {
      const judgedCut = await run(w.stores, { ...BODY, limit: 3 }, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("reranker"), given), { delivered: () => 1 });
      expect([given, judgedCut.coverage]).toEqual([given, expected]);
    }
    // the first bundle alone over the cap: nothing delivered but the note that something is on record (§17.11)
    const none = await run(w.stores, { ...BODY, limit: 3 }, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("reranker"), null), { delivered: () => 0 });
    expect(none.coverage).toBe("partial");
  });

  it("TS1: a proposal at rank 1 of a pool answer keeps its status, full and compact", async () => {
    const w = fixture();
    const r = await run(w.stores, { ...BODY, limit: 1 }, NOW, SETTINGS, staged(w, new FakeJev([BY_SCORE]), scopesIn("pool"), null));
    expect(ruleHead(r.bundles[0]).status).toBe("proposed");
    const compact = compactResponse(r, (v) => JSON.stringify(v).length);
    const [first] = compact.bundles;
    expect(first?.head).toMatchObject({ status: "proposed" });
    expect(first?.line.startsWith("Unconfirmed")).toBe(true);
  });

  it("T5′: c's order over one scope at limit 10 judges c's first kept heads by score, as on main", async () => {
    const w = fixture();
    const { jev, stages } = judging(w, scopesIn(), [0.9]);
    const r = await run(w.stores, { ...BODY, limit: 10 }, NOW, SETTINGS, stages);
    expect(names(w, r)).toEqual(["C3", "C2", "P1"]);
    expect(judged(verdictCalls(jev)[0]?.body)).toEqual(["C3", "C2"]);
    expect(r.coverage).toBe("covered");
  });

  it("orderOf reads the scope's key; absent is reranker", () => {
    const w = fixture();
    const c = stagesWith(w, null, LIMITS, scopesIn(undefined, "pool")).c as RerankStage;
    expect([c.orderOf("acme"), c.orderOf("beta"), c.orderOf("gamma")]).toEqual(["reranker", "pool", "reranker"]);
  });
});

describe("stage c readiness for GET /v1/status", () => {
  it("is off when disabled, without a client or without a scope that may run it; budget once the cap is reached", () => {
    const w = world();
    const c = (jev: FakeJev | null, reranker: RerankerConfig = ON) => stagesWith(w, jev, reranker).c;
    expect(c(new FakeJev([SCORED]))?.readiness(["acme"], "service:1")).toBe("on");
    expect(c(new FakeJev([SCORED]))?.readiness(["beta"], "service:1")).toBe("off");
    expect(c(null)?.readiness(["acme"], "service:1")).toBe("off");
    expect(c(new FakeJev([SCORED]), { enabled: false })?.readiness(["acme"], "service:1")).toBe("off");
    recordUsage(w.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:1", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    expect(c(new FakeJev([SCORED]), { ...ON, monthly_cap_usd: 0.04 })?.readiness(["acme"], "service:1")).toBe("budget");
    expect(c(new FakeJev([SCORED]))?.readiness(["acme"], "service:1")).toBe("on");
  });

  it("stays on for a grant with an allowed and a forbidden scope: a search of the allowed one alone runs", () => {
    const w = world();
    expect(stagesWith(w, new FakeJev([SCORED])).c?.readiness(["acme", "beta"], "service:1")).toBe("on");
  });

  it("budget for the grant over its own cap, on for another", () => {
    const w = world();
    recordUsage(w.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:1", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    const c = stagesWith(w, new FakeJev([SCORED]), { ...ON, monthly_cap_usd_per_grant: 0.04 }).c;
    expect(c?.readiness(["acme"], "service:1")).toBe("budget");
    expect(c?.readiness(["acme"], "service:2")).toBe("on");
  });
});

describe("stage c under parallel searches (D267)", () => {
  /** Answers after `delayMs` and reports what the body would be estimated at, counting calls in flight per grant tag. */
  function slowJev(delayMs: number) {
    const seen = { running: 0, most: 0, calls: 0 };
    const fetch = async (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
      seen.calls += 1;
      seen.running += 1;
      seen.most = Math.max(seen.most, seen.running);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      seen.running -= 1;
      const body = typeof init?.body === "string" ? init.body : "";
      const reply = answerWith((rule) => SCORES[rule] ?? 0, { input_tokens: estimatedInputTokens(body), output_tokens: 1 })(body);
      return new Response(JSON.stringify((reply as { body: unknown }).body), { status: 200 });
    };
    return { seen, fetch };
  }

  function stageWith(w: World, fetch: typeof globalThis.fetch, reranker: RerankerConfig): SearchStages {
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch, now: () => performance.now() });
    return { b: null, c: new RerankStage({ reranker, scopes: SCOPES, client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger((line) => w.lines.push(line)) }) };
  }

  const spentNusd = (w: World): number => (w.stores.ops.db.prepare("SELECT coalesce(sum(cost_nusd), 0) AS n FROM ai_usage").get() as { n: number }).n;

  it("100 searches at once of one grant stay under the cap plus one call, two calls at a time", async () => {
    const w = world();
    const probe = slowJev(0);
    await run(w.stores, BODY, NOW, SETTINGS, stageWith(w, probe.fetch, ON));
    const oneCall = spentNusd(w);
    expect(oneCall).toBeGreaterThan(0);
    const fresh = world();
    const jev = slowJev(5);
    const capUsd = (2.5 * oneCall) / 1e9;
    const stages = stageWith(fresh, jev.fetch, { ...ON, monthly_cap_usd: capUsd, monthly_cap_usd_per_grant: capUsd });
    const results = await Promise.all(Array.from({ length: 100 }, () => run(fresh.stores, BODY, NOW, SETTINGS, stages)));
    expect(spentNusd(fresh)).toBeLessThanOrEqual(capUsd * 1e9 + oneCall);
    // two calls in flight reserve two requests each, more than the cap, so the rest stop at budget
    expect(jev.seen.calls).toBe(2);
    expect(jev.seen.most).toBeLessThanOrEqual(RERANK_CALLS_PER_GRANT);
    expect(results.filter((r) => r.stages.c.state === "ran")).toHaveLength(2);
    expect(results.filter((r) => r.stages.c.state === "budget")).toHaveLength(98);
  });

  it("100 searches at once over 25 grants run at most eight calls at a time and stay under the instance cap plus one call", async () => {
    const w = world();
    const jev = slowJev(5);
    const capUsd = 0.001;
    const stages = stageWith(w, jev.fetch, { ...ON, monthly_cap_usd: capUsd, monthly_cap_usd_per_grant: capUsd });
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => run(w.stores, BODY, NOW, SETTINGS, stages, { caller: { grantId: `service:${String(i % 25)}`, kind: "service", channel: "api" } })));
    const oneCall = Math.max(...(w.stores.ops.db.prepare("SELECT cost_nusd / calls AS n FROM ai_usage").all() as { n: number }[]).map((row) => row.n));
    expect(jev.seen.most).toBeLessThanOrEqual(RERANK_CALLS_PER_INSTANCE);
    expect(jev.seen.most).toBeGreaterThan(RERANK_CALLS_PER_GRANT);
    expect(spentNusd(w)).toBeLessThanOrEqual(capUsd * 1e9 + oneCall);
    expect(results.every((r) => ["ran", "budget"].includes(r.stages.c.state))).toBe(true);
  });

  it("an ask whose text was erased while it waited for a place sends nothing once it gets one (D471)", async () => {
    const w = world();
    const held: ((response: Response) => void)[] = [];
    const sent: string[] = [];
    const fetch = (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
      sent.push(typeof init?.body === "string" ? init.body : "");
      return new Promise((resolve) => held.push(resolve));
    };
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch, now: () => performance.now() });
    const c = new RerankStage({ reranker: ON, scopes: SCOPES, client, asker: client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) });
    const ask = (source: string, stillSendable: () => boolean) =>
      c.ask("acme", SUPPORT_GRANT, { question: "q", criteria: { true: "yes", false: "no" }, state: { source }, items: [{ statement: "s" }], deadline: performance.now() + 5_000, signal: new AbortController().signal, stillSendable });
    const holders = [ask("Erster Text.", () => true), ask("Zweiter Text.", () => true)];
    let sendable = true;
    const waiter = ask("Geschwärzter Text.", () => sendable);
    await vi.waitFor(() => {
      expect(held).toHaveLength(RERANK_CALLS_PER_GRANT);
    });
    // the erasure commits while the third ask waits for one of the grant's two places
    sendable = false;
    const answer = { answers: { "0": { noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 1 } };
    for (const release of held) release(new Response(JSON.stringify(answer), { status: 200 }));
    expect((await Promise.all(holders)).map((m) => m.state)).toEqual(["called", "called"]);
    expect(await waiter).toEqual({ state: "called", result: { ok: false, reason: "withdrawn", status: null, usage: { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0 } } });
    expect(sent).toHaveLength(2);
    expect(sent.join("")).not.toContain("Geschwärzter Text.");
  });

  it("a search whose head was erased while it waited for a place sends nothing once it gets one; c fails, a+b stays (D472)", async () => {
    const w = world();
    const held: { body: string; release: (response: Response) => void }[] = [];
    const fetch = (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
      const body = typeof init?.body === "string" ? init.body : "";
      return new Promise((release) => held.push({ body, release }));
    };
    // a deadline of seconds, so a send that should not happen fails in seconds, not at the test's timeout
    const stages = stageWith(w, fetch, { ...ON, timeout_ms: 5_000 });
    const holders = [run(w.stores, BODY, NOW, SETTINGS, stages), run(w.stores, BODY, NOW, SETTINGS, stages)];
    const waiter = run(w.stores, BODY, NOW, SETTINGS, stages);
    await vi.waitFor(() => {
      expect(held).toHaveLength(RERANK_CALLS_PER_GRANT);
    });
    // the erasure commits while the third search waits for one of the grant's two places
    tombstone(w.stores.scopes.open("acme"), `rule/${String(w.ids[1])}`);
    for (const call of held) call.release(new Response(JSON.stringify((SCORED(call.body) as { body: unknown }).body), { status: 200 }));
    expect((await Promise.all(holders)).map((r) => r.stages.c.state)).toEqual(["ran", "ran"]);
    expect((await waiter).stages.c).toMatchObject({ state: "failed", reason: "withdrawn before sending" });
    expect(held).toHaveLength(2);
  });

  it("a search whose head was erased between the 429 and the retry sends no retry (D472)", async () => {
    const w = world();
    const erasedThenBusy = (): Reply => {
      tombstone(w.stores.scopes.open("acme"), `rule/${String(w.ids[1])}`);
      return { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } };
    };
    const jev = new FakeJev([erasedThenBusy, SCORED]);
    const r = await run(w.stores, BODY, NOW, SETTINGS, stagesWith(w, jev));
    expect(r.stages.c).toMatchObject({ state: "failed", reason: "withdrawn before sending" });
    expect(jev.calls).toHaveLength(1);
  });

  it("the coverage verdict over a head erased between the 429 and the retry sends no retry and gives none (D472)", async () => {
    const w = world();
    const acme = w.stores.scopes.open("acme");
    const jev = new FakeJev([
      () => {
        tombstone(acme, `rule/${String(w.ids[1])}`);
        return { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } };
      },
      { kind: "json", body: { answers: { "0": { noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 1 } } },
    ]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const c = new RerankStage({ reranker: ON, scopes: SCOPES, client, asker: client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) });
    const query = { text: "hooks", terms: ["hooks"], variants: {}, includeProposals: true, proactive: false };
    const candidates = [{ scope: "acme", ruleId: String(w.ids[1]), seq: 2, version: 1, score: 1 }];
    expect(await c.cover({ query, grantId: "service:1", scope: "acme", db: acme, candidates, deadline: performance.now() + 5_000, signal: new AbortController().signal })).toBeNull();
    expect(jev.calls).toHaveLength(1);
  });

  it("a search that finds no free place before its deadline fails with a+b and no call", async () => {
    const w = world();
    // the two calls hold their places, past their deadline, until the test lets them fail
    const held: ((error: Error) => void)[] = [];
    const fetch = (): Promise<Response> => new Promise((_resolve, reject) => held.push(reject));
    const stages = stageWith(w, fetch, { ...ON, timeout_ms: 50 });
    const holders = [run(w.stores, BODY, NOW, SETTINGS, stages), run(w.stores, BODY, NOW, SETTINGS, stages)];
    const waiter = await run(w.stores, BODY, NOW, SETTINGS, stages);
    expect(waiter.stages.c).toMatchObject({ state: "failed", reason: "no free reranker place within 50 ms" });
    expect(held).toHaveLength(2);
    for (const fail of held) fail(new Error("released by the test"));
    // released at their deadline: whether the deadline or the release ends them first is timing, either fails
    expect((await Promise.all(holders)).map((r) => r.stages.c.state)).toEqual(["failed", "failed"]);
    expect(w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "reranker-busy")).toEqual([expect.objectContaining({ level: "warn", scope: "acme" })]);
  });
});

describe("the stage c probe of the measurement (stages-b-c.md §18)", () => {
  // a+b order P1 (proposal), C1, C2, C3 as in §17.7; the probe's scores give the proposal 0.7 as well
  const TEXT = {
    P1: "Hooks hooks hooks for the hall.",
    C1: "Hooks are counted in the hall in March.",
    C2: "Hooks for the hall are ordered in spring.",
    C3: "Black hooks are out of stock until May, the supplier said on the phone last week.",
  } as const;
  type Name = keyof typeof TEXT;
  const SCORE: Record<string, number> = { [TEXT.P1]: 0.7, [TEXT.C1]: 0.2, [TEXT.C2]: 0.6, [TEXT.C3]: 0.9 };
  const BY_SCORE = answerWith((rule) => SCORE[rule] ?? 0);
  const LIMITS: RerankerConfig = { ...ON, threshold: 0.3, threshold_proactive: 0.5 };
  const VERDICT = { kind: "json", body: { answers: { "0": { noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 1 } } } as const;
  const VISIBLE: StageCProbe = { admit: "visible", features: ["statement"] };
  type Order = "reranker" | "pool";

  function fixture(): World & { named: Map<string, Name> } {
    const { stores, acme } = searchScopes();
    const named = new Map<string, Name>();
    for (const name of ["P1", "C1", "C2", "C3"] as const) {
      const id = addRule(acme, { status: name === "P1" ? "proposed" : "confirmed", statement: TEXT[name], keywords: ["haken"], saidAt: `2026-03-${String(20 - Number(name.slice(1)))}T09:00:00Z` });
      named.set(`rule/${id}`, name);
    }
    return { stores, ids: [], lines: [], named };
  }

  function probed(w: World, jev: FakeJev, probe: StageCProbe | undefined, order: Order = "reranker", withAsker = false): SearchStages {
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const scopes: RerankScope[] = [{ name: "acme", reranker: true, providers_allowed: ["typesafe"], search_order: order }];
    const log = jsonLogger((line) => w.lines.push(line));
    return { b: null, c: new RerankStage({ reranker: LIMITS, scopes, client, ...(withAsker ? { asker: client } : {}), ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log, ...(probe === undefined ? {} : { probe }) }) };
  }

  const names = (w: { named: Map<string, Name> }, r: Awaited<ReturnType<typeof run>>): (Name | undefined)[] => r.bundles.map((b) => w.named.get(b.head.ref.split("@")[0] ?? ""));
  const logRows = (w: World) => w.stores.scopes.open("acme").prepare("SELECT refs, stages FROM search_log ORDER BY rowid").all() as { refs: string; stages: string }[];

  it("F0: without a probe the score and verdict bodies, the answer and the search_log row are today's", async () => {
    const w = fixture();
    const jev = new FakeJev([BY_SCORE, VERDICT]);
    const r = await run(w.stores, BODY, NOW, SETTINGS, probed(w, jev, undefined, "reranker", true));
    expect(jev.calls.map((c) => c.body)).toEqual([
      jevRequestBody("jev-1.14.0", "hooks", [TEXT.C1, TEXT.C2, TEXT.C3]),
      jevAskBody("jev-1.14.0", coverageAsk("hooks", [TEXT.C3, TEXT.C2])),
    ]);
    expect(names(w, r)).toEqual(["C3", "C2", "P1"]);
    expect([r.abstained, r.coverage, r.stages.c.state, r.stages.c.reason]).toEqual([null, "covered", "ran", null]);
    const [row] = logRows(w);
    expect(JSON.parse(row?.refs ?? "[]")).toEqual(r.bundles.map((b) => b.head.ref));
  });

  it("F0: a probe that admits decided heads with the statement alone sends and answers byte for byte as without one", async () => {
    const plain = fixture();
    const without = new FakeJev([BY_SCORE, VERDICT]);
    const a = await run(plain.stores, BODY, NOW, SETTINGS, probed(plain, without, undefined, "reranker", true));
    const same = fixture();
    const with_ = new FakeJev([BY_SCORE, VERDICT]);
    const b = await run(same.stores, BODY, NOW, SETTINGS, probed(same, with_, { admit: "decided", features: ["statement"] }, "reranker", true));
    expect(with_.calls.map((c) => c.body)).toEqual(without.calls.map((c) => c.body));
    expect([names(same, b), b.abstained, b.coverage, b.stages.c.state]).toEqual([names(plain, a), a.abstained, a.coverage, a.stages.c.state]);
    // durations differ run to run; state and reason per stage do not
    const states = (w: World) => logRows(w).map((row) => Object.entries(JSON.parse(row.stages) as Record<string, { state?: string; reason?: string | null }>).map(([k, v]) => [k, v.state, v.reason]));
    expect(states(same)).toEqual(states(plain));
  });

  it("F2: visible sends proposals too, orders by score only and appends no head unscored", async () => {
    const w = fixture();
    const jev = new FakeJev([BY_SCORE]);
    const r = await run(w.stores, BODY, NOW, SETTINGS, probed(w, jev, VISIBLE));
    expect(jev.calls[0]?.body).toBe(jevRequestBody("jev-1.14.0", "hooks", [TEXT.P1, TEXT.C1, TEXT.C2, TEXT.C3]));
    expect(names(w, r)).toEqual(["C3", "P1", "C2"]);
    expect(r.bundles.map((b) => b.head.rank.reranker)).toEqual([0.9, 0.7, 0.6]);
  });

  it("F2: visible sends at most the first 50 heads whatever their status; the rest drop", async () => {
    const { stores, acme } = searchScopes();
    for (let i = 0; i < RERANK_CANDIDATES + 5; i += 1) addRule(acme, { status: i % 2 === 0 ? "proposed" : "confirmed", statement: `Hooks rule number ${String(i)}.`, keywords: ["haken"] });
    const w: World = { stores, ids: [], lines: [] };
    const jev = new FakeJev([answerWith(() => 0.7)]);
    const r = await run(stores, BODY, NOW, SETTINGS, probed(w, jev, VISIBLE));
    expect(Object.keys((JSON.parse(jev.calls[0]?.body ?? "") as { questions: object }).questions)).toHaveLength(RERANK_CANDIDATES);
    expect(r.bundles).toHaveLength(RERANK_CANDIDATES);
    expect(r.bundles.every((b) => b.head.rank.reranker !== null)).toBe(true);
  });

  it("F2: Q10's weak head comes from every head under visible, from decided ones without a probe", async () => {
    const message = { ...BODY, purpose: "message" };
    const low = answerWith(() => 0.1);
    const decided = fixture();
    const today = await run(decided.stores, message, NOW, SETTINGS, probed(decided, new FakeJev([low]), undefined));
    expect(today.bundles.map((b, i) => [names(decided, today)[i], ruleHead(b).weak])).toEqual([
      ["C1", true],
      ["P1", undefined],
    ]);
    const visible = fixture();
    const probe = await run(visible.stores, message, NOW, SETTINGS, probed(visible, new FakeJev([low]), VISIBLE));
    expect(probe.bundles.map((b, i) => [names(visible, probe)[i], ruleHead(b).weak])).toEqual([["P1", true]]);
  });

  it("F3: pool with visible lets c filter every head and keeps the a+b order", async () => {
    const w = fixture();
    const r = await run(w.stores, BODY, NOW, SETTINGS, probed(w, new FakeJev([BY_SCORE]), VISIBLE, "pool"));
    expect(names(w, r)).toEqual(["P1", "C2", "C3"]);
    expect(r.bundles.map((b) => b.head.rank.reranker)).toEqual([0.7, 0.6, 0.9]);
  });
});

describe("the probe's request (stages-b-c.md §18.4, F5)", () => {
  const LIMITS: RerankerConfig = { ...ON, threshold: 0.3, threshold_proactive: 0.5 };
  const VERDICT = { kind: "json", body: { answers: { "0": { noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 1 } } } as const;

  function stage(w: World, jev: FakeJev, request: (text: string, purpose: "lookup" | "message") => string): SearchStages {
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const c = new RerankStage({ reranker: LIMITS, scopes: SCOPES, client, asker: client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "decided", features: ["statement"], request } });
    return { b: null, c };
  }

  it("reaches the score and the verdict request only; stages a and b find the same heads", async () => {
    const w = world();
    const plain = await run(w.stores, BODY, NOW, SETTINGS);
    const jev = new FakeJev([SCORED, VERDICT]);
    const seen: [string, string][] = [];
    const r = await run(w.stores, { ...BODY, purpose: "message" }, NOW, SETTINGS, stage(w, jev, (text, purpose) => {
      seen.push([text, purpose]);
      return `Find what answers: ${text}`;
    }));
    expect(seen.every(([text, purpose]) => text === "hooks" && purpose === "message")).toBe(true);
    for (const call of jev.calls) expect((JSON.parse(call.body) as { state: { request: string } }).state.request).toBe("Find what answers: hooks");
    expect(jev.calls).toHaveLength(2);
    expect(r.query).toEqual(plain.query);
    expect(r.stages.a.state).toBe(plain.stages.a.state);
  });

  it("is cut after it to MAX_REQUEST_CHARS", async () => {
    const w = world();
    const jev = new FakeJev([SCORED, VERDICT]);
    await run(w.stores, BODY, NOW, SETTINGS, stage(w, jev, (text) => `${text} ${"x".repeat(MAX_REQUEST_CHARS * 2)}`));
    const request = (JSON.parse(jev.calls[0]?.body ?? "") as { state: { request: string } }).state.request;
    expect(Array.from(request)).toHaveLength(MAX_REQUEST_CHARS);
    expect(request.startsWith("hooks ")).toBe(true);
  });
});
