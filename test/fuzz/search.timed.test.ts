import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SearchRequest } from "../../src/search/schemas.js";
import { closeStores, type Stores } from "../support/db.js";
import { cpuClock } from "../support/work-counters.js";
import { run, searchScopes } from "../search/support.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { ftsWorld, mixed } from "./search-fixtures.js";
import { authHeaders, expectContract, expectWithinBudget, fuzzApp, REQUEST_BUDGET_MS, send, type FuzzApp } from "./support.js";

/** F5/F6 for search with the CPU time of a search against the request budget: runs in `timed` (vitest.config.ts). */

describe("fuzz: FTS syntax in search text is inert (F5)", () => {
  let stores: Stores;
  beforeAll(() => {
    ({ stores } = ftsWorld());
  });
  afterAll(() => {
    closeStores(stores);
  });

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
});

describe("fuzz: oversized inputs (F6)", () => {
  let stores: Stores;
  let f: FuzzApp;
  beforeAll(() => {
    stores = searchScopes().stores;
    f = fuzzApp();
  });
  afterAll(() => {
    closeStores(stores);
    f.close();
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
    expectWithinBudget(big);
    expect(big.response.status).toBe(413);

    const terms = await send(f.app, "/v1/search", { method: "POST", headers: authHeaders(f.token), body: JSON.stringify({ scopes: ["acme"], terms: Array.from({ length: 10_000 }, (_, i) => `t${String(i)}`) }) });
    expectContract(terms, f);
    expectWithinBudget(terms);

    for (const depth of [1_000, 100_000, 1_000_000]) {
      for (const [open, close] of [["[", "]"], ['{"a":', "}"]] as const) {
        const deep = `${open.repeat(depth)}1${close.repeat(depth)}`;
        const sent = await send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token), body: deep });
        expectContract(sent, f);
        expectWithinBudget(sent);
        expect(sent.response.status, `depth ${String(depth)} ${open}`).toBe(Buffer.byteLength(deep) > 10 * 1024 * 1024 ? 413 : 400);
        const wrapped = JSON.stringify(mailRequest({ source: JSON.parse(`${open.repeat(1000)}1${close.repeat(1000)}`) as unknown }));
        const inner = await send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token), body: wrapped });
        expectContract(inner, f);
        expectWithinBudget(inner);
        expect(inner.response.status).toBe(400);
      }
    }
  });
});
