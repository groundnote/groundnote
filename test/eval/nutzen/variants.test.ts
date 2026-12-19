import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { DryRunJev, JevGuard } from "../../../eval/nutzen/jev.js";
import { REQUESTS } from "../../../eval/nutzen/requests.js";
import { parseFeatures, parseVariants, probeOf, releaseCheck, RELEASED_FEATURES, RELEASED_REQUESTS, searchOrderOf, VISIBLE_SCOPES } from "../../../eval/nutzen/variants.js";
import { bodyCeilingTokens } from "../../../eval/semantic/jev-model.js";
import { PseudonymTable } from "../../../src/search/rerank/pseudonyms.js";
import { CANDIDATE_FEATURES } from "../../../src/search/rerank/probe.js";
import { jevRequestBody, type JevInput } from "../../../src/search/rerank/jev-client.js";
import { answer, KEY, provider } from "../jev-answers.js";

/** F6 (eval/nutzen/SCHNITT.md §7.12): variants, the release switch, the replay cache per pass and the dry run's client. */

const input = (query = "Was gilt für erfundene Haken?"): JevInput => ({ query, statements: ["Erfundene Haken kommen aus dem Lager."], deadline: performance.now() + 10_000, signal: new AbortController().signal, stillSendable: () => true });

describe("variants and the release switch", () => {
  it("parses the named variants, refuses an unknown or repeated one", () => {
    expect(parseVariants("production,pool,jev-only")).toEqual(["production", "pool", "jev-only"]);
    expect(() => parseVariants("production,prod")).toThrow(/unknown variant/);
    expect(() => parseVariants("pool,pool")).toThrow(/twice/);
  });

  it("features: statement by default, first and once; an unknown one is refused", () => {
    expect(parseFeatures(undefined)).toEqual(["statement"]);
    expect(parseFeatures("statement,status")).toEqual(["statement", "status"]);
    // R5: the free text features are gone from the enum
    for (const feature of ["quote", "details", "context", "subject_title"]) expect(() => parseFeatures(`statement,${feature}`)).toThrow(/unknown feature/);
    expect(() => parseFeatures("status,statement")).toThrow(/statement first/);
    expect(() => parseFeatures("statement,colour")).toThrow(/unknown feature/);
  });

  it("variant A and R5 (lead, 19.12.2026): the structured features are the enum and all released; no request", () => {
    expect([...RELEASED_FEATURES].sort()).toEqual(["date_validity", "source_type", "speaker_sender", "statement", "status", "superseded"]);
    expect([...RELEASED_FEATURES].sort()).toEqual([...CANDIDATE_FEATURES].sort());
    expect(RELEASED_REQUESTS).toEqual([]);
    expect(VISIBLE_SCOPES).toEqual(["privat", "sylvester-ug"]);
  });

  it("refuses an unreleased feature or request and visible outside F1's scopes with release-missing, except in a dry run", () => {
    const ok = { variants: ["production", "pool", "jev-only"] as const, features: ["statement"] as const, request: undefined, scopes: ["privat", "sylvester-ug"], dryRun: false };
    expect(() => { releaseCheck(ok); }).not.toThrow();
    const refused = [
      { ...ok, request: Object.keys(REQUESTS)[0] },
      { ...ok, scopes: ["privat", "acme"] },
    ];
    for (const plan of refused) {
      expect(() => { releaseCheck(plan); }).toThrow(expect.objectContaining({ code: "release-missing" }) as Error);
      expect(() => { releaseCheck({ ...plan, dryRun: true }); }).not.toThrow();
    }
    // R14: a feature of the enum that the release list does not name ends release-missing, except in a dry run
    const withStatus = { ...ok, variants: ["jev-only"] as const, features: ["statement", "status"] as const };
    expect(() => { releaseCheck(withStatus, ["statement"]); }).toThrow(expect.objectContaining({ code: "release-missing", message: expect.stringMatching(/features status are not released/) as string }) as Error);
    expect(() => { releaseCheck({ ...withStatus, dryRun: true }, ["statement"]); }).not.toThrow();
    expect(() => { releaseCheck(withStatus); }).not.toThrow();
    // production and pool set no probe: no scope limit for them
    expect(() => { releaseCheck({ ...ok, variants: ["production", "pool"], scopes: ["acme"] }); }).not.toThrow();
  });

  it("maps a variant to its order and probe: production and pool none, jev-only visible", () => {
    expect([searchOrderOf("production"), searchOrderOf("pool"), searchOrderOf("jev-only")]).toEqual(["reranker", "pool", "reranker"]);
    expect(probeOf("production", ["statement"], undefined)).toBeUndefined();
    expect(probeOf("pool", ["statement"], undefined)).toBeUndefined();
    expect(probeOf("jev-only", ["statement"], undefined)).toEqual({ admit: "visible", features: ["statement"] });
  });

  it("any feature beyond the statement turns on one pseudonym table per case; the statement alone stays F1's text", () => {
    const tables = { current: () => new PseudonymTable() };
    expect(probeOf("jev-only", ["statement"], undefined, tables.current)?.pseudonyms).toBeUndefined();
    expect(probeOf("jev-only", ["statement", "speaker_sender"], undefined, tables.current)?.pseudonyms).toBe(tables.current);
    expect(() => probeOf("jev-only", ["statement", "status"], undefined)).toThrow(/pseudonym/);
  });

  it("requests are deterministic and model-free", () => {
    for (const request of Object.values(REQUESTS)) expect(request("Haken?", "lookup")).toBe(request("Haken?", "lookup"));
  });
});

describe("the replay cache of a pass", () => {
  it("a hit sends nothing, books 0 and is counted; a new pass has its own cache", async () => {
    const jev = provider(() => answer(0.8, "jev-1.16.0", 7));
    const guard = new JevGuard("jev-1.16.0", KEY, jev.fetch, 0.5);
    const first = await guard.score(input());
    const second = await guard.score(input());
    expect(second).toMatchObject({ ok: true, scores: [0.8], usage: { calls: 0, inputTokens: 0 } });
    expect(first).toMatchObject({ ok: true, scores: [0.8] });
    expect([jev.sent.length, guard.cacheHits, guard.totals.calls]).toEqual([1, 1, 1]);
    guard.newPass();
    await guard.score(input());
    expect([jev.sent.length, guard.cacheHits, guard.totals.calls]).toEqual([2, 1, 2]);
  });

  it("another body is no hit, and a failed answer (both requests 500) is never replayed", async () => {
    const jev = provider((_body, n) => (n < 2 ? new Response("", { status: 500 }) : answer(0.8, "jev-1.16.0", 7)));
    const guard = new JevGuard("jev-1.16.0", KEY, jev.fetch, 0.5);
    expect((await guard.score(input())).ok).toBe(false);
    expect((await guard.score(input())).ok).toBe(true);
    await guard.score(input("Eine andere Frage?"));
    expect(guard.cacheHits).toBe(0);
  });
});

describe("the dry run's client", () => {
  it("reads no key, sends nothing, scores every head 1 and counts calls and ceilings", async () => {
    const dry = new DryRunJev("jev-1.16.0");
    const result = await dry.score(input());
    expect(result).toMatchObject({ ok: true, scores: [1], usage: { calls: 0, inputTokens: 0 } });
    expect(dry.calls).toBe(1);
    expect(dry.ceilingTokens).toBe(bodyCeilingTokens(jevRequestBody("jev-1.16.0", input().query, input().statements)));
    expect(dry.usd).toBeGreaterThan(0);
  });
});
