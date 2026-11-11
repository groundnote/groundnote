import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import { jsonLogger, type Logger } from "../../src/log.js";
import { recordUsage } from "../../src/search/rerank/budget.js";
import { jevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import type { RerankSearchStage, SearchStages } from "../../src/search/search.js";
import { SemanticStage } from "../../src/search/semantic/stage-b.js";
import { textSha256 } from "../../src/search/semantic/text.js";
import { missingVectors, writeVectors } from "../../src/search/semantic/vector-store.js";
import type { Candidate, SearchStage } from "../../src/search/stage.js";
import { NOW, type Stores } from "../support/db.js";
import { API_KEY, answerWith, FakeJev, type Reply } from "./rerank/fake-jev.js";
import { FAKE_SPEC, FakeEmbedder, fakeHandle } from "./semantic/fake-embedder.js";
import { addRule, run, searchScopes, SETTINGS } from "./support.js";

const ON: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.5, threshold_proactive: 0.5 };
const SCOPES = [{ name: "acme", reranker: true, providers_allowed: ["typesafe", "local"] }];
const BODY = { scopes: ["acme"], text: "vehicle hooks", include_proposals: true, limit: 50 };
const QUERY_TEXT = "vehicle";

interface World {
  stores: Stores;
  acme: Db;
  parking: string;
  b: SemanticStage;
  lines: string[];
  log: Logger;
}

async function world(clock: () => number = () => performance.now()): Promise<World> {
  const { stores, acme } = searchScopes();
  addRule(acme, { status: "confirmed" });
  addRule(acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
  const parking = addRule(acme, { status: "confirmed", statement: "Car parking.", keywords: ["car"] });
  const embedder = new FakeEmbedder(FAKE_SPEC, { aliases: { vehicle: "car" } });
  writeVectors(
    acme,
    missingVectors(acme, FAKE_SPEC).map((m) => ({ seq: m.seq, version: m.version, model: FAKE_SPEC.id, dims: FAKE_SPEC.dims, textSha256: textSha256(m.text), vector: embedder.vector(m.text) })),
    NOW,
  );
  const handle = fakeHandle(embedder);
  await handle.ready;
  const lines: string[] = [];
  const log = jsonLogger((line) => lines.push(line));
  return { stores, acme, parking, b: new SemanticStage({ handle, allowed: () => true, monotonic: clock, log }), lines, log };
}

/** Stage c over the fake JEV; `seen` gets the candidates of every run. */
function stageC(w: World, jev: FakeJev, seen: Candidate[][] = [], reranker: RerankerConfig = ON): RerankSearchStage {
  const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
  const real = new RerankStage({ reranker, scopes: SCOPES, client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: w.log });
  return {
    name: "c",
    timeoutMs: real.timeoutMs,
    availability: (scope) => real.availability(scope),
    readiness: (scopes, grantId, kind) => real.readiness(scopes, grantId, kind),
    start: (input) => {
      const request = real.start(input);
      return {
        run: (args) => {
          seen.push([...args.candidates]);
          return request.run(args);
        },
      };
    },
  };
}

/** A stage whose run throws like a busy database; the message quotes the query, the log must not. */
function throwing(name: "b" | "c", how: "sync" | "async"): SearchStage & { timeoutMs: number } {
  const error = (): Error => Object.assign(new Error(`SQLITE_BUSY: database is locked while searching ${QUERY_TEXT}`), { code: "SQLITE_BUSY" });
  return {
    name,
    timeoutMs: 600_000,
    availability: () => null,
    readiness: () => "on",
    start: () => ({
      run: () => {
        if (how === "sync") throw error();
        return Promise.reject(error());
      },
    }),
  };
}

// b's duration is wall-clock time: equal results may differ in it by a millisecond
const stable = (r: Awaited<ReturnType<typeof run>>) => ({ query: r.query, bundles: r.bundles, abstained: r.abstained, b: { state: r.stages.b.state, reason: r.stages.b.reason } });
const head = (r: Awaited<ReturnType<typeof run>>, id: string) => r.bundles.find((b) => b.head.ref.startsWith(`rule/${id}@`))?.head;

describe("stages b and c together (stages-b-c.md §7)", () => {
  const fallbacks: [string, Reply[], boolean][] = [
    ["c failed", [{ kind: "text", status: 500, body: "boom" }], false],
    ["c timed out", [{ kind: "hang" }], false],
    ["c over budget", [], true],
  ];
  for (const [name, script, overBudget] of fallbacks) {
    it(`${name}: the result is exactly a+b, b-only heads included`, async () => {
      const w = await world();
      const ab = await run(w.stores, BODY, NOW, SETTINGS, { b: w.b, c: null });
      expect(head(ab, w.parking)?.found_via).toContain("semantic");
      if (overBudget) {
        recordUsage(w.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:1", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
      }
      const jev = new FakeJev(script);
      const reranker = overBudget ? { ...ON, monthly_cap_usd: 0.04 } : script[0]?.kind === "hang" ? { ...ON, timeout_ms: 200 } : ON;
      const abc = await run(w.stores, BODY, NOW, SETTINGS, { b: w.b, c: stageC(w, jev, [], reranker) });
      expect(abc.stages.c.state).toBe(overBudget ? "budget" : "failed");
      expect(stable(abc)).toEqual(stable(ab));
      expect(jev.calls).toHaveLength(overBudget ? 0 : 1);
    });
  }

  it("b-only candidates reach c with their RRF score and are reranked with the rest", async () => {
    const w = await world();
    const ab = await run(w.stores, BODY, NOW, SETTINGS, { b: w.b, c: null });
    const seen: Candidate[][] = [];
    const jev = new FakeJev([answerWith((rule) => (rule === "Car parking." ? 0.95 : 0.7))]);
    const abc = await run(w.stores, BODY, NOW, SETTINGS, { b: w.b, c: stageC(w, jev, seen) });
    const sent = seen[0]?.find((c) => c.ruleId === w.parking);
    const rrf = head(ab, w.parking)?.rank.rrf ?? null;
    expect(rrf).not.toBeNull();
    expect(sent?.score).toBeCloseTo(rrf ?? 0, 6);
    for (const c of seen[0] ?? []) expect(c.score).toBeCloseTo(ab.bundles.find((b) => b.head.ref.startsWith(`rule/${c.ruleId}@`))?.head.rank.rrf ?? -1, 6);
    expect(jev.calls[0]?.body).toContain("Car parking.");
    expect(abc.bundles[0]?.head.ref.startsWith(`rule/${w.parking}@`)).toBe(true);
    expect(abc.bundles[0]?.head.rank).toMatchObject({ a: null, reranker: 0.95 });
  });

  it("a stage b that throws is failed: internal error, the result is stage a, the log has no query text", async () => {
    const w = await world();
    const a = await run(w.stores, BODY);
    const r = await run(w.stores, BODY, NOW, SETTINGS, { b: throwing("b", "sync"), c: null }, { log: w.log });
    expect(r.stages.b).toMatchObject({ state: "failed", reason: "internal error" });
    expect({ query: r.query, bundles: r.bundles, abstained: r.abstained }).toEqual({ query: a.query, bundles: a.bundles, abstained: a.abstained });
    const errors = w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "search-stage-error");
    expect(errors).toEqual([expect.objectContaining({ level: "error", stage: "b", scope: "acme", name: "Error", code: "SQLITE_BUSY" })]);
    expect(w.lines.join("")).not.toContain(QUERY_TEXT);
  });

  it("a stage c that throws is failed: internal error and the result is exactly a+b", async () => {
    const w = await world();
    const ab = await run(w.stores, BODY, NOW, SETTINGS, { b: w.b, c: null });
    const stages: SearchStages = { b: w.b, c: throwing("c", "async") };
    const r = await run(w.stores, BODY, NOW, SETTINGS, stages, { log: w.log });
    expect(r.stages.c).toMatchObject({ state: "failed", reason: "internal error" });
    expect(stable(r)).toEqual(stable(ab));
    expect(w.lines.join("")).toContain('"stage":"c"');
    expect(w.lines.join("")).not.toContain(QUERY_TEXT);
  });

  it("b uses a vector that was ready when a slow stage a ended, and its duration leaves stage a out", async () => {
    let calls = 0;
    // the first reading starts b and its deadline; every later one is after a slow stage a
    const clock = (): number => (calls++ === 0 ? 0 : 5000);
    const w = await world(clock);
    const r = await run(w.stores, BODY, NOW, SETTINGS, { b: w.b, c: null }, { monotonic: clock });
    expect(r.stages.b).toEqual({ state: "ran", duration_ms: 0, reason: null });
    expect(head(r, w.parking)?.found_via).toContain("semantic");
  });
});
