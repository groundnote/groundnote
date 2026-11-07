import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RuleId, RuleRef, ScopeName } from "../../src/domain/schemas.js";
import { SCOPE_NAME as SCOPE } from "../../src/domain/ids.js";
import { feedbackScopes } from "../../src/search/feedback.js";
import { FeedbackRequest } from "../../src/search/schemas.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { authHeaders, expectContract, expectNoStrayFiles, fuzzApp, send, sourceCount, type FuzzApp } from "./support.js";

/** F3/F4: Unicode tricks and path syntax in scope names, ids and refs never reach another scope. */

/** Look-alikes of `acme`/`beta` and their characters (F3). */
const LOOKALIKES: Readonly<Record<string, readonly string[]>> = {
  a: ["а", "ɑ", "ａ", "Ａ", "A", "á", "a\u0301", "ª"],
  c: ["с", "ϲ", "ｃ", "C", "ç"],
  m: ["м", "ｍ", "M", "ṃ", "rn"],
  e: ["е", "ｅ", "E", "é", "e\u0301", "ė"],
  b: ["Ь", "ｂ", "B", "ḃ"],
  t: ["т", "ｔ", "T", "ţ"],
};
const INVISIBLE = ["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u202e", "\u202d", "\u200f", "\u00ad", "\u0000", " ", "\t", "\n"];
const PATHY = ["../", "..\\", "/", "\\", "%2e%2e", "%2f", "..", ".", "~", "C:\\", "\u0000"];

/** A variant of `name` that is not byte-equal to it: one char swapped, an invisible or a path piece added. */
function trick(name: string): fc.Arbitrary<string> {
  const chars = Array.from(name);
  const swap = fc.integer({ min: 0, max: chars.length - 1 }).chain((i) => {
    const original = chars[i] ?? "a";
    const options = LOOKALIKES[original] ?? [original.toUpperCase()];
    return fc.constantFrom(...options).map((alt) => [...chars.slice(0, i), alt, ...chars.slice(i + 1)].join(""));
  });
  const insert = fc
    .tuple(fc.integer({ min: 0, max: chars.length }), fc.constantFrom(...INVISIBLE))
    .map(([i, z]) => [...chars.slice(0, i), z, ...chars.slice(i)].join(""));
  const path = fc
    .tuple(fc.constantFrom(...PATHY), fc.boolean())
    .map(([p, before]) => (before ? `${p}${name}` : `${name}${p}`));
  const forms = fc.constantFrom(name.normalize("NFD"), name.toUpperCase(), `${name}.sqlite`, `scopes/${name}`, `/${name}`);
  return fc.oneof(swap, insert, path, forms).filter((s) => s !== name);
}

describe("fuzz: tricked scope names over HTTP (F3, F4)", () => {
  let f: FuzzApp;
  beforeAll(() => {
    f = fuzzApp();
  });
  afterAll(() => {
    f.close();
  });

  const store = (scope: string, id: string) =>
    send(f.app, "/v1/sources", {
      method: "POST",
      headers: authHeaders(f.token),
      body: JSON.stringify(mailRequest({ scope, source: { ...(mailRequest().source as object), id } })),
    });

  it("a look-alike of a granted or foreign scope is 400 (or 403 if well-formed) and writes nothing", async () => {
    let n = 0;
    await fc.assert(
      fc.asyncProperty(fc.oneof(trick("acme"), trick("beta")), async (scope) => {
        const before = [sourceCount(f, "acme"), sourceCount(f, "beta")];
        const sent = await store(scope, `mail:<trick-${String(++n)}@example.org>`);
        expectContract(sent, f);
        // an ASCII look-alike such as `acrne` is a different, well-formed scope: not granted → 403
        const expected = SCOPE.test(scope) ? { status: 403, error: "scope-not-allowed" } : { status: 400, error: "validation-failed" };
        expect(sent.response.status, JSON.stringify(scope)).toBe(expected.status);
        expect(JSON.parse(sent.text)).toMatchObject({ error: expected.error });
        expect([sourceCount(f, "acme"), sourceCount(f, "beta")]).toEqual(before);
      }),
      { numRuns: 400 },
    );
    expectNoStrayFiles(f);
  });

  it("a look-alike answers identically whether its skeleton exists (beta) or not (zeta)", async () => {
    const pairs = fc.oneof(
      fc.constantFrom(...INVISIBLE).map((z) => [`beta${z}`, `zeta${z}`] as const),
      fc.constantFrom(...PATHY).map((p) => [`${p}beta`, `${p}zeta`] as const),
      fc.constant(["BETA", "ZETA"] as const),
      fc.constant(["ｂｅｔａ", "ｚｅｔａ"] as const),
      fc.constant(["Ьeta", "Ьzeta"] as const),
    );
    await fc.assert(
      fc.asyncProperty(pairs, async ([existing, missing]) => {
        const a = await store(existing, "mail:<same@example.org>");
        const b = await store(missing, "mail:<same@example.org>");
        expect(a.response.status).toBe(b.response.status);
        expect(a.text).toBe(b.text);
      }),
      { numRuns: 100 },
    );
  });

  it("an ungranted scope is 403 scope-not-allowed, byte-identical for created, configured-only and unknown scopes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{1,39}$/).filter((s) => s !== "acme"), async (unknown) => {
        const results = await Promise.all(["beta", unknown].map((s) => store(s, "mail:<deny@example.org>")));
        for (const r of results) {
          expectContract(r, f);
          expect(r.response.status).toBe(403);
        }
        expect(results[0]?.text).toBe(results[1]?.text);
        expect(results[0]?.text).toBe('{"error":"scope-not-allowed"}');
      }),
      { numRuns: 200 },
    );
    expect(sourceCount(f, "beta")).toBe(0);
    expectNoStrayFiles(f);
  });

  it("mail ids with path syntax are stored as data in the granted scope only", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...PATHY.filter((p) => !/\s/.test(p) && !p.includes("\u0000")), "etc", "passwd", "acme.sqlite", "%00", "beta"), { minLength: 1, maxLength: 6 }),
        async (parts) => {
          const id = `mail:<${parts.join("")}@example.org>`;
          const sent = await store("acme", id);
          expectContract(sent, f, [200, 201]);
          expect([200, 201]).toContain(sent.response.status);
        },
      ),
      { numRuns: 100 },
    );
    expect(sourceCount(f, "beta")).toBe(0);
    expectNoStrayFiles(f);
  });
});

describe("fuzz: tricked ids and refs at the schema (F3)", () => {
  const strictChars = /^[a-z0-9-]+$/;

  it("ScopeName, RuleId and RuleRef accept no character outside [a-z0-9-] in the scope part", () => {
    fc.assert(
      fc.property(fc.oneof(trick("acme"), trick("beta")), (scope) => {
        if (SCOPE.test(scope)) {
          // well-formed ASCII look-alike (`acrne`): a different scope, never normalised onto the original
          expect(scope).toMatch(strictChars);
          expect(feedbackScopes(FeedbackRequest.parse({ bundles: [], missing: [`rule/${scope}-0001`] }))).toEqual([scope]);
          return;
        }
        expect(ScopeName.safeParse(scope).success).toBe(false);
        expect(RuleId.safeParse(`${scope}-0001`).success).toBe(false);
        expect(RuleRef.safeParse(`rule/${scope}-0001@1`).success).toBe(false);
        expect(FeedbackRequest.safeParse({ bundles: [], missing: [`rule/${scope}-0001`] }).success).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it("the scope derived from a valid ref is exactly its id prefix", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9-]{1,39}$/), fc.integer({ min: 1, max: 99_999 }), (scope, n) => {
        const ref = `rule/${scope}-${String(n).padStart(4, "0")}@1`;
        const request = FeedbackRequest.parse({ bundles: [{ ref, verdict: "relevant" }], missing: [] });
        expect(feedbackScopes(request)).toEqual([scope]);
      }),
      { numRuns: 300 },
    );
  });
});
