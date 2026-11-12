import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeStores, type Stores } from "../support/db.js";
import { run } from "../search/support.js";
import { FTS_SYNTAX, ftsWorld, mixed, words } from "./search-fixtures.js";

/**
 * F5 for search; the cases with a CPU budget (F5, F6) are in search.timed.test.ts. `POST /v1/search` is not registered in `createApp` yet (only health,
 * well-known and sources are), so the FTS properties run against `search()` through the same
 * parse-then-search path the route will use (`run` in test/search/support.ts).
 */

const PUNCTUATION = ['"', "*", "(", ")", ":", "^", "-", "+", "{", "}", "'", ",", "\\"];

const heads = async (stores: Stores, body: Record<string, unknown>): Promise<string[]> =>
  (await run(stores, { scopes: ["acme"], include_proposals: true, limit: 50, ...body })).bundles.map((b) => b.head.ref).sort();

describe("fuzz: FTS syntax in search text is inert (F5)", () => {
  let stores: Stores;
  let inKeywords: string;
  let inStatement: string;
  beforeAll(() => {
    ({ stores, inKeywords, inStatement } = ftsWorld());
  });
  afterAll(() => {
    closeStores(stores);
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
