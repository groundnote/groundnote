import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../src/config/file.js";
import { coverageOf, listCoverage } from "../../src/knowledge/coverage.js";
import { jsonLogger } from "../../src/log.js";
import { buildLine, buildWhy, WHY_TERMS } from "../../src/search/line.js";
import { coverageAsk, jevAskBody, jevClient, jevRequestBody, RELEVANCE_QUESTION } from "../../src/search/rerank/jev-client.js";
import { RerankStage, type RerankScope } from "../../src/search/rerank/stage-c.js";
import { Head, SearchRequest } from "../../src/search/schemas.js";
import type { SearchOutput, SearchStages } from "../../src/search/search.js";
import { insert, jamieSource, NOW } from "../support/db.js";
import { API_KEY, answerWith, FakeJev, type Reply } from "./rerank/fake-jev.js";
import { addRule, run, searchScopes, SETTINGS } from "./support.js";
import { ruleHead } from "../support/heads.js";

const THRESHOLDS = { relevance_conversation: 0.3, relevance_proactive: 0.5 };
const ON: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.1, threshold_proactive: 0.1 };
const SCOPES: RerankScope[] = [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }, { name: "beta", reranker: true, providers_allowed: ["local"] }];

const verdict = (noul: number) => (): Reply => ({ kind: "json", body: { answers: { "0": { noul } }, usage: { input_tokens: 300, output_tokens: 1 } } });

function stages(jev: FakeJev, ops: ReturnType<typeof searchScopes>["stores"]["ops"], asker = true): SearchStages {
  const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
  return { b: null, c: new RerankStage({ reranker: ON, scopes: SCOPES, client, ...(asker ? { asker: client } : {}), ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) }) };
}

const OUTPUT: SearchOutput = { thresholds: THRESHOLDS, notConnected: () => ["gmail"], live: () => Promise.resolve([]) };

describe("coverage (docs/memory.md §9)", () => {
  it("is none without a head, partial without stage c, covered only at the threshold of the use", () => {
    expect(coverageOf({ scores: [], reranked: true, proactive: false, verdict: null }, THRESHOLDS)).toBe("none");
    expect(coverageOf({ scores: [null], reranked: false, proactive: false, verdict: null }, THRESHOLDS)).toBe("partial");
    expect(coverageOf({ scores: [0.4], reranked: true, proactive: false, verdict: null }, THRESHOLDS)).toBe("covered");
    expect(coverageOf({ scores: [0.4], reranked: true, proactive: true, verdict: null }, THRESHOLDS)).toBe("partial");
  });

  it("lets the verdict only lower the claim, never raise it", () => {
    expect(coverageOf({ scores: [0.9], reranked: true, proactive: false, verdict: 0.1 }, THRESHOLDS)).toBe("none");
    expect(coverageOf({ scores: [0.9], reranked: true, proactive: false, verdict: 0.3 }, THRESHOLDS)).toBe("partial");
    expect(coverageOf({ scores: [null], reranked: false, proactive: false, verdict: 0.99 }, THRESHOLDS)).toBe("partial");
    expect(coverageOf({ scores: [], reranked: true, proactive: false, verdict: 0.99 }, THRESHOLDS)).toBe("none");
  });

  it("of a list: none when empty, partial when cut", () => {
    expect([listCoverage(0, false), listCoverage(3, true), listCoverage(3, false)]).toEqual(["none", "partial", "covered"]);
  });
});

describe("search answer envelope", () => {
  it("carries coverage, not_connected and live, and the kinds filter keeps only those kinds", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    addRule(acme, { status: "confirmed", kind: "note", statement: "Black hooks are kept in hall two.", keywords: ["haken"] });
    const all = await run(stores, { scopes: ["acme"], text: "haken" }, NOW, SETTINGS, undefined, { output: OUTPUT });
    expect(all).toMatchObject({ coverage: "partial", not_connected: ["gmail"], live: [] });
    expect(new Set(all.bundles.map((b) => b.head.kind))).toEqual(new Set(["rule", "note"]));
    const notes = await run(stores, { scopes: ["acme"], text: "haken", kinds: ["note"] }, NOW, SETTINGS, undefined, { output: OUTPUT });
    expect(notes.bundles.map((b) => b.head.kind)).toEqual(["note"]);
    expect((await run(stores, { scopes: ["acme"], text: "zzzunknown" }, NOW, SETTINGS, undefined, { output: OUTPUT })).coverage).toBe("none");
  });

  it("writes the purpose into stages of search_log only when the request names it", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    await run(stores, { scopes: ["acme"], text: "haken", purpose: "message" });
    await run(stores, { scopes: ["acme"], text: "haken", purpose: "lookup" });
    await run(stores, { scopes: ["acme"], text: "haken" });
    const logged = acme.prepare("SELECT json_extract(stages, '$.purpose') AS purpose, json_type(stages, '$.purpose') AS present FROM search_log ORDER BY at, rowid").all();
    expect(logged).toEqual([{ purpose: "message", present: "text" }, { purpose: "lookup", present: "text" }, { purpose: null, present: null }]);
  });

  it("refuses an unknown kind and an empty kinds list", () => {
    expect(SearchRequest.safeParse({ scopes: ["acme"], text: "x", kinds: ["meeting"] }).success).toBe(false);
    expect(SearchRequest.safeParse({ scopes: ["acme"], text: "x", kinds: [] }).success).toBe(false);
  });
});

describe("evidence and why_found in the head (evaluation, measure 6)", () => {
  it("counts the own source, names who confirmed, and says which terms matched in which piece of the quote", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    const [bundle] = (await run(stores, { scopes: ["acme"], text: "Lieferzeit" })).bundles;
    expect(ruleHead(bundle).evidence).toEqual({ sources: 1, channels: ["jamie"], confirmed_by: "person", last_evidence_at: "2026-03-12T09:02:00Z" });
    expect(bundle?.head.why_found).toBe('matches delivery time, lieferzeit: "Lieferzeit"');
  });

  it("counts a confirmed corroborates link from another source, and not a proposed one", async () => {
    const { stores, acme } = searchScopes();
    const target = addRule(acme, { status: "confirmed" });
    insert(acme, "source", jamieSource({ id: "jamie:m2", occurred_at: "2026-04-01T09:00:00Z" }));
    insert(acme, "source", jamieSource({ id: "jamie:m3", occurred_at: "2026-05-01T09:00:00Z" }));
    const other = addRule(acme, { status: "confirmed", sourceId: "jamie:m2", saidAt: "2026-04-01T09:05:00Z", statement: "Before ordering black hooks we always ask for the lead time." });
    const third = addRule(acme, { status: "confirmed", sourceId: "jamie:m2", saidAt: "2026-04-02T09:05:00Z", statement: "Black hooks need the lead time first." });
    const link = (seq: number, from: string, origin: "human" | "proposed") =>
      insert(acme, "link", { follows_proposal: 0, seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: `rule/${from}`, to_ref: `rule/${target}`, type: "corroborates", origin, confidence: origin === "proposed" ? 0.9 : null, reason: "same statement", evidence: null, valid_from: "2026-04-01T10:00:00Z", valid_to: null, created_at: "2026-04-01T10:00:00Z", created_by: "person:1" });
    const rejected = addRule(acme, { status: "rejected", sourceId: "jamie:m3", saidAt: "2026-05-01T09:05:00Z", statement: "Hooks need lead time." });
    link(1, other, "human");
    link(2, third, "proposed");
    link(3, rejected, "human");
    const bundle = (await run(stores, { scopes: ["acme"], text: "Lieferzeit abfragen" })).bundles.find((b) => b.head.ref.startsWith(`rule/${target}@`));
    expect(ruleHead(bundle).evidence).toMatchObject({ sources: 2, channels: ["jamie"], last_evidence_at: "2026-04-01T09:05:00Z" });
  });

  it("V8: counts a code-written corroborates link from another source, once, and not a redacted link", async () => {
    const { stores, acme } = searchScopes();
    const target = addRule(acme, { status: "confirmed" });
    insert(acme, "source", jamieSource({ id: "jamie:m2", occurred_at: "2026-04-01T09:00:00Z" }));
    insert(acme, "source", jamieSource({ id: "jamie:m3", occurred_at: "2026-05-01T09:00:00Z" }));
    const link = (seq: number, from: string) =>
      insert(acme, "link", { follows_proposal: 0, seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: `source/${from}`, to_ref: `rule/${target}`, type: "corroborates", origin: "deterministic", confidence: null, reason: null, evidence: null, valid_from: "2026-04-01T10:00:00Z", valid_to: null, created_at: "2026-04-01T10:00:00Z", created_by: "code" });
    link(1, "jamie:m2");
    link(2, "jamie:m3");
    insert(acme, "redaction", { seq: 1, id: "acme-t0001", target: "link/acme-l0002", category: "other", decided_by: "person:1", decided_by_identity: "anna@example.org", redacted_at: "2026-05-02T10:00:00Z" });
    const bundle = (await run(stores, { scopes: ["acme"], text: "Lieferzeit abfragen" })).bundles.find((b) => b.head.ref.startsWith(`rule/${target}@`));
    expect(ruleHead(bundle).evidence).toMatchObject({ sources: 2, channels: ["jamie"], last_evidence_at: "2026-04-01T09:00:00Z" });
  });

  it("names at most WHY_TERMS terms, the stage when no term matched, nothing for a read", () => {
    expect(buildWhy(["a", "b", "c", "d", "e"], null)).toBe(`matches a, b, c and ${String(5 - WHY_TERMS)} more`);
    expect(buildWhy(["semantic"], "x")).toBe("found by meaning, not by a word of the query");
    expect(buildWhy([], "x")).toBeNull();
    expect(buildWhy(["haken", "lieferzeit"], "Haken: erst die Lieferzeit, dann bestellen. Haken")).toBe('matches haken, lieferzeit: "Haken: erst die Lieferzeit"');
  });

  it("knows the new kinds and the source kind notion", () => {
    const facts = { status: "confirmed", autoAdopted: false, saidAt: "2026-03-12T09:00:00Z", statement: "S.", ageDays: 1, recheck: false, thread: 0, attachments: 0, unread: 0, entities: 0, replaces: null, supersededBy: null, contradicting: 0, related: 0, proposed: 0 } as const;
    expect(buildLine({ ...facts, kind: "commitment", source: "notion" }, "Europe/Berlin")).toBe("Commitment from 2026-03-12: S. — with 1 Notion page; last reviewed 1 day ago");
    expect(Head.shape.source.shape.kind.options).toContain("notion");
  });
});

describe("JEV coverage verdict and ask (evaluation J1, addendum to package output)", () => {
  it("asks once after the rerank over the kept heads, and a low verdict gives none while the heads stay", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    const jev = new FakeJev([answerWith(() => 0.9), verdict(0.05)]);
    const r = await run(stores, { scopes: ["acme"], text: "Lieferzeit" }, NOW, SETTINGS, stages(jev, stores.ops), { output: OUTPUT });
    expect(r.bundles).toHaveLength(1);
    expect(r.coverage).toBe("none");
    expect(jev.calls).toHaveLength(2);
    const body = JSON.parse(jev.calls[1]?.body ?? "") as { state: { request: string; rules: string }; questions: Record<string, unknown> };
    expect(body.state.rules).toBe("1. Ask for the delivery time before ordering black hooks.");
    expect(Object.keys(body.questions)).toEqual(["0"]);
    expect(jev.calls[1]?.body).not.toMatch(/acme/);
    const rows = stores.ops.db.prepare("SELECT calls FROM ai_usage").all();
    expect(rows).toEqual([{ calls: 2 }]);
  });

  it("keeps covered on a high verdict, and the score's claim when the verdict fails", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    const high = await run(stores, { scopes: ["acme"], text: "Lieferzeit" }, NOW, SETTINGS, stages(new FakeJev([answerWith(() => 0.9), verdict(0.95)]), stores.ops), { output: OUTPUT });
    expect(high.coverage).toBe("covered");
    const failed = await run(stores, { scopes: ["acme"], text: "Lieferzeit" }, NOW, SETTINGS, stages(new FakeJev([answerWith(() => 0.9), { kind: "text", status: 500, body: "" }]), stores.ops), { output: OUTPUT });
    expect(failed.coverage).toBe("covered");
    const without = new FakeJev([answerWith(() => 0.9)]);
    expect((await run(stores, { scopes: ["acme"], text: "Lieferzeit" }, NOW, SETTINGS, stages(without, stores.ops, false), { output: OUTPUT })).coverage).toBe("covered");
    expect(without.calls).toHaveLength(1);
  });

  it("keeps the best a+b head as weak for a message when stage c puts every head below its threshold, and only then (Q10)", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    addRule(acme, { status: "confirmed", statement: "Black hooks need a delivery date in the order.", keywords: ["lieferzeit"] });
    const message = await run(stores, { scopes: ["acme"], text: "Lieferzeit", purpose: "message" }, NOW, SETTINGS, stages(new FakeJev([answerWith(() => 0.05)]), stores.ops), { output: OUTPUT });
    expect(message.bundles.map((b) => ruleHead(b).weak)).toEqual([true]);
    expect(message).toMatchObject({ coverage: "partial", abstained: null });
    expect(message.bundles[0]?.head.rank.reranker).toBeNull();
    const lookup = await run(stores, { scopes: ["acme"], text: "Lieferzeit", purpose: "lookup" }, NOW, SETTINGS, stages(new FakeJev([answerWith(() => 0.05)]), stores.ops), { output: OUTPUT });
    expect(lookup.bundles).toEqual([]);
    expect(lookup.abstained?.reason).toBe("below-reranker-threshold");
    const kept = await run(stores, { scopes: ["acme"], text: "Lieferzeit", purpose: "message" }, NOW, SETTINGS, stages(new FakeJev([answerWith(() => 0.9), verdict(0.95)]), stores.ops), { output: OUTPUT });
    expect(kept.bundles.every((b) => ruleHead(b).weak === undefined)).toBe(true);
  });

  it("builds the relevance body exactly as before through the general form", () => {
    expect(jevRequestBody("jev-1.14.0", "q", ["r1"])).toBe(JSON.stringify({ model: "jev-1.14.0", state: { request: "q" }, questions: { "0": { type: "noul", instructions: { question: RELEVANCE_QUESTION.question, rule: "r1" }, criteria: RELEVANCE_QUESTION.criteria } } }));
    expect(JSON.parse(jevAskBody("jev-1.14.0", coverageAsk("q", ["a", "b"])))).toMatchObject({ state: { request: "q", rules: "1. a\n2. b" } });
  });

  it("asks under the caps of stage c and only where the scope allows the provider", async () => {
    const { stores } = searchScopes();
    const jev = new FakeJev([answerWith(() => 0.7)]);
    const stage = stages(jev, stores.ops).c as RerankStage;
    const ask = { question: "Does the quote carry the statement?", criteria: { true: "yes", false: "no" }, state: { window: "w" }, items: [{ statement: "s" }], deadline: performance.now() + 60_000, signal: new AbortController().signal, stillSendable: () => true };
    const answer = await stage.ask("acme", "service:1", ask);
    expect(answer).toMatchObject({ state: "called", result: { ok: true, scores: [0.7] } });
    expect(await stage.ask("beta", "service:1", ask)).toMatchObject({ state: "stopped", outcome: { state: "failed" } });
    expect(jev.calls).toHaveLength(1);
    expect(stores.ops.db.prepare("SELECT scope, calls FROM ai_usage").all()).toEqual([{ scope: "acme", calls: 1 }]);
  });
});
