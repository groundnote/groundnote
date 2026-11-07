import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SearchRequest } from "../../src/search/schemas.js";
import { closeStores, type Stores } from "../support/db.js";
import { cpuClock } from "../support/work-counters.js";
import { addRule, run, searchScopes } from "../search/support.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { authHeaders, expectContract, fuzzApp, REQUEST_BUDGET_MS, send, type FuzzApp } from "./support.js";

/**
 * F5/F6 for search. `POST /v1/search` is not registered in `createApp` yet (only health,
 * well-known and sources are), so the FTS properties run against `search()` through the same
 * parse-then-search path the route will use (`run` in test/search/support.ts).
 */

const FTS_SYNTAX = ['"', "*", "NEAR(", ")", "(", ":", "^", "-", "+", "{", "}", "AND", "OR", "NOT", "keywords:", "statement:", "{keywords statement}:", "rule_fts:", "NEAR(a b, 2)", "''", "\\", "\u0000"];
const PUNCTUATION = ['"', "*", "(", ")", ":", "^", "-", "+", "{", "}", "'", ",", "\\"];

const heads = async (stores: Stores, body: Record<string, unknown>): Promise<string[]> =>
  (await run(stores, { scopes: ["acme"], include_proposals: true, limit: 50, ...body })).bundles.map((b) => b.head.ref).sort();

describe("fuzz: FTS syntax in search text is inert (F5)", () => {
  let stores: Stores;
  let inKeywords: string;
  let inStatement: string;
  beforeAll(() => {
    const scopes = searchScopes();
    stores = scopes.stores;
    inKeywords = addRule(scopes.acme, { status: "confirmed", keywords: ["zebra", "streifen"], statement: "Only the keyword column names the animal here." });
    inStatement = addRule(scopes.acme, { status: "confirmed", keywords: ["pferd", "stall"], statement: "The zebra must be fed before noon every day." });
    addRule(scopes.acme, { status: "confirmed" });
    addRule(scopes.beta, { status: "confirmed", scope: "beta", keywords: ["zebra"], statement: "Beta scope also mentions the zebra rule." });
  });
  afterAll(() => {
    closeStores(stores);
  });

  const words = fc.constantFrom("zebra", "haken", "lieferzeit", "stall", "noon", "keywords", "statement", "and", "or", "not", "near");
  const mixed = fc.array(fc.oneof(words, fc.constantFrom(...FTS_SYNTAX), fc.string({ unit: "binary", maxLength: 8 })), { minLength: 1, maxLength: 12 }).map((p) => p.join(" ")).filter((t) => t.length >= 1);

  it("arbitrary text with FTS operators never throws and yields letter/digit terms only", async () => {
    await fc.assert(
      fc.asyncProperty(mixed, async (text) => {
        const elapsed = cpuClock();
        const response = await run(stores, { scopes: ["acme"], text, include_proposals: true });
        expect(elapsed()).toBeLessThan(REQUEST_BUDGET_MS);
        for (const term of response.query.terms) expect(term).toMatch(/^[\p{L}\p{N}]+$/u);
        for (const b of response.bundles) expect(b.head.scope).toBe("acme");
      }),
      { numRuns: 400 },
    );
  });

  it("given terms with FTS operators never throw", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.oneof(fc.constantFrom(...FTS_SYNTAX), mixed).filter((t) => t.length >= 1 && t.length <= 100), { minLength: 1, maxLength: 20 }), async (terms) => {
        const response = await run(stores, { scopes: ["acme"], terms });
        for (const b of response.bundles) expect(b.head.scope).toBe("acme");
      }),
      { numRuns: 300 },
    );
  });

  it("punctuation between words changes neither terms nor hits", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(words, { minLength: 1, maxLength: 5 }), fc.array(fc.constantFrom(...PUNCTUATION), { minLength: 1, maxLength: 5 }), async (ws, marks) => {
        const plain = ws.join(" ");
        const decorated = ws.map((w, i) => `${marks[i % marks.length] ?? ""}${w}${marks[(i + 1) % marks.length] ?? ""}`).join(" ");
        const a = await run(stores, { scopes: ["acme"], text: plain, include_proposals: true, limit: 50 });
        const b = await run(stores, { scopes: ["acme"], text: decorated, include_proposals: true, limit: 50 });
        expect(b.query.terms).toEqual(a.query.terms);
        expect(b.bundles.map((x) => x.head.ref)).toEqual(a.bundles.map((x) => x.head.ref));
      }),
      { numRuns: 200 },
    );
  });

  it("a column filter selects no column: both the keyword-only and the statement-only rule are found", async () => {
    for (const text of ["keywords:zebra", "statement:zebra", "{keywords}: zebra", "{keywords statement}:zebra", "- keywords : zebra", "keywords : zebra*", "^zebra", "rule_fts:zebra"]) {
      const found = await heads(stores, { text });
      expect(found.some((r) => r.startsWith(`rule/${inKeywords}@`)), text).toBe(true);
      expect(found.some((r) => r.startsWith(`rule/${inStatement}@`)), text).toBe(true);
    }
    expect(await heads(stores, { text: "NOT zebra" })).toEqual(await heads(stores, { text: "zebra" }));
    expect(await heads(stores, { text: "zebra NOT stall" })).toEqual(await heads(stores, { text: "zebra stall" }));
  });
});

describe("fuzz: oversized inputs (F6)", () => {
  let f: FuzzApp;
  let stores: Stores;
  beforeAll(() => {
    f = fuzzApp();
    stores = searchScopes().stores;
  });
  afterAll(() => {
    f.close();
    closeStores(stores);
  });

  const timed = <T>(fn: () => T): T => {
    const elapsed = cpuClock();
    const value = fn();
    expect(elapsed()).toBeLessThan(REQUEST_BUDGET_MS);
    return value;
  };

  it("schema rejects 1 MiB text, 10 000 terms and nested values fast", () => {
    expect(timed(() => SearchRequest.safeParse({ scopes: ["acme"], text: "wort ".repeat(209_716) }).success)).toBe(false);
    expect(timed(() => SearchRequest.safeParse({ scopes: ["acme"], terms: Array.from({ length: 10_000 }, (_, i) => `t${String(i)}`) }).success)).toBe(false);
    let nested: unknown = "x";
    for (let i = 0; i < 10_000; i++) nested = { text: nested };
    expect(timed(() => SearchRequest.safeParse({ scopes: ["acme"], ...(nested as object) }).success)).toBe(false);
  });

  it("the largest valid text (20 000 chars of distinct words) searches within budget", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.stringMatching(/^[a-zäöüß]{2,9}$/), { minLength: 2000, maxLength: 2000 }), async (ws) => {
        const text = ws.join(" ").slice(0, 20_000);
        const elapsed = cpuClock();
        const response = await run(stores, { scopes: ["acme", "beta"], cross_scope: true, text, limit: 50 });
        expect(elapsed()).toBeLessThan(REQUEST_BUDGET_MS);
        expect(response.query.terms.length).toBeLessThanOrEqual(20);
      }),
      { numRuns: 5 },
    );
  });

  it("over HTTP: 1 MiB search text is 413, 10 000 terms and deep JSON are answered within budget", async () => {
    const big = await send(f.app, "/v1/search", { method: "POST", headers: authHeaders(f.token), body: JSON.stringify({ scopes: ["acme"], text: "a".repeat(1024 * 1024) }) });
    expectContract(big, f);
    expect(big.response.status).toBe(413);

    const terms = await send(f.app, "/v1/search", { method: "POST", headers: authHeaders(f.token), body: JSON.stringify({ scopes: ["acme"], terms: Array.from({ length: 10_000 }, (_, i) => `t${String(i)}`) }) });
    expectContract(terms, f);

    for (const depth of [1_000, 100_000, 1_000_000]) {
      for (const [open, close] of [["[", "]"], ['{"a":', "}"]] as const) {
        const deep = `${open.repeat(depth)}1${close.repeat(depth)}`;
        const sent = await send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token), body: deep });
        expectContract(sent, f);
        expect(sent.response.status, `depth ${String(depth)} ${open}`).toBe(Buffer.byteLength(deep) > 10 * 1024 * 1024 ? 413 : 400);
        const wrapped = JSON.stringify(mailRequest({ source: JSON.parse(`${open.repeat(1000)}1${close.repeat(1000)}`) as unknown }));
        const inner = await send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token), body: wrapped });
        expectContract(inner, f);
        expect(inner.response.status).toBe(400);
      }
    }
  });
});
