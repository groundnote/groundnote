import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BODY_LIMIT, SOURCES_BODY_LIMIT } from "../../src/http/app.js";
import { Keywords, Relation, RuleId, RuleRef, ScopeName } from "../../src/domain/schemas.js";
import { FeedbackRequest, SearchRequest } from "../../src/search/schemas.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";
import { authHeaders, expectContract, fuzzApp, send, type FuzzApp } from "./support.js";

/** F2: every Zod bound exactly at and just beyond its limit, and the body limits (413). */

const KIB = 1024;
const MIB = 1024 * KIB;

/** A string of exactly `n` UTF-16 units built from one generated BMP letter. */
const filler = fc.constantFrom("a", "Z", "ä", "ß", "€", "x");
const str = (ch: string, n: number): string => ch.repeat(n);

let counter = 0;
const uniqueMailId = (): string => `mail:<limit-${String(++counter)}@example.org>`;

type Build = (value: string) => Record<string, unknown>;

/** Field bounds of `SourceRequest` (section 6.2): [name, min, max, build]. */
const SOURCE_FIELDS: readonly [string, number, number, Build][] = [
  ["source.title", 1, 500, (v) => mailRequest({ source: { ...(mailRequest().source as object), id: uniqueMailId(), title: v } })],
  ["source.sender", 0, 500, (v) => mailRequest({ source: { ...(mailRequest().source as object), id: uniqueMailId(), sender: v } })],
  ["attachment.filename", 1, 500, (v) => mailRequest({ source: { ...(mailRequest().source as object), id: uniqueMailId() }, attachments: [{ filename: v, media_type: "text/plain", size: null, external: null, text: null, text_origin: null }] })],
  ["attachment.media_type", 3, 200, (v) => mailRequest({ source: { ...(mailRequest().source as object), id: uniqueMailId() }, attachments: [{ filename: "a", media_type: v, size: null, external: null, text: null, text_origin: null }] })],
  ["attachment.external", 0, 500, (v) => mailRequest({ source: { ...(mailRequest().source as object), id: uniqueMailId() }, attachments: [{ filename: "a", media_type: "text/plain", size: null, external: v, text: null, text_origin: null }] })],
  ["segment.speaker", 1, 200, (v) => jamieRequest({ source: { ...(jamieRequest().source as object), id: `jamie:limit-${String(++counter)}` }, segments: [{ start_s: 0, speaker: v, text: "x" }] })],
  ["segment.text", 1, 10_000, (v) => jamieRequest({ source: { ...(jamieRequest().source as object), id: `jamie:limit-${String(++counter)}` }, segments: [{ start_s: 0, speaker: null, text: v }] })],
];

describe("fuzz: SourceRequest bounds over HTTP (F2)", () => {
  let f: FuzzApp;
  beforeAll(() => {
    f = fuzzApp();
  });
  afterAll(() => {
    f.close();
  });

  const post = (payload: unknown, extra: Record<string, string> = {}) =>
    send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token, extra), body: typeof payload === "string" ? payload : JSON.stringify(payload) });

  it.each(SOURCE_FIELDS)("%s: accepts min..max, rejects max+1 and min-1", async (_name, min, max, build) => {
    await fc.assert(
      fc.asyncProperty(filler, async (ch) => {
        for (const n of [min, max]) {
          const sent = await post(build(str(ch, n)));
          expectContract(sent, f, [201]);
          expect(sent.response.status, `length ${String(n)}`).toBe(201);
        }
        const over = await post(build(str(ch, max + 1)));
        expectContract(over, f);
        expect(over.response.status).toBe(400);
        if (min > 0) {
          const under = await post(build(str(ch, min - 1)));
          expect(under.response.status).toBe(400);
        }
      }),
      { numRuns: 3 },
    );
  });

  it("jamie id: 200 characters pass, 201 fail", async () => {
    const at = jamieRequest({ source: { ...(jamieRequest().source as object), id: `jamie:${"j".repeat(200)}` } });
    const over = jamieRequest({ source: { ...(jamieRequest().source as object), id: `jamie:${"k".repeat(201)}` } });
    expect((await post(at)).response.status).toBe(201);
    expect((await post(over)).response.status).toBe(400);
  });

  it("attachments: 200 pass, 201 fail", async () => {
    const one = { filename: "a", media_type: "text/plain", size: null, external: null, text: null, text_origin: null };
    const make = (n: number) => mailRequest({ source: { ...(mailRequest().source as object), id: uniqueMailId() }, attachments: Array.from({ length: n }, () => one) });
    expect((await post(make(200))).response.status).toBe(201);
    expect((await post(make(201))).response.status).toBe(400);
  });

  it("body limit /v1/sources: exactly 10 MiB is read, one byte more is 413", async () => {
    const pad = (size: number): string => {
      const head = JSON.stringify(mailRequest({ source: { ...(mailRequest().source as object), id: uniqueMailId() }, text: "" }));
      // replace the empty text with filler so the body is valid JSON of exactly `size` bytes
      return head.replace('"text":""', `"text":"${"t".repeat(size - head.length)}"`);
    };
    for (const withLength of [false, true]) {
      const atLimit = pad(SOURCES_BODY_LIMIT);
      expect(Buffer.byteLength(atLimit)).toBe(SOURCES_BODY_LIMIT);
      const ok = await post(atLimit, withLength ? { "content-length": String(SOURCES_BODY_LIMIT) } : {});
      expectContract(ok, f);
      expect(ok.response.status).toBe(422); // read and parsed: over source_max_bytes (docs/feeders.md §6.1a)
      const over = pad(SOURCES_BODY_LIMIT + 1);
      const tooLarge = await post(over, withLength ? { "content-length": String(SOURCES_BODY_LIMIT + 1) } : {});
      expectContract(tooLarge, f);
      expect(tooLarge.response.status).toBe(413);
    }
  });

  it("body limit elsewhere: 256 KiB reaches routing, one byte more is 413, without credentials 401", async () => {
    for (const path of ["/v1/search", "/v1/proposals", "/v1/search/x/feedback", "/v1/rules/acme-0001/decision", "/mcp", "/health"]) {
      const at = await send(f.app, path, { method: "POST", headers: authHeaders(f.token), body: "x".repeat(BODY_LIMIT) });
      expectContract(at, f);
      expect(at.response.status, path).not.toBe(413);
      const over = await send(f.app, path, { method: "POST", headers: authHeaders(f.token), body: "x".repeat(BODY_LIMIT + 1) });
      expectContract(over, f);
      if (path.startsWith("/v1/rules") || path === "/mcp") {
        // approval and mcp channels do not accept a service bearer: credentials fail before the body
        expect(over.response.status, path).toBe(401);
      } else {
        expect(over.response.status, path).toBe(413);
      }
    }
    const anonymous = await send(f.app, "/v1/search", { method: "POST", body: "x".repeat(2 * MIB) });
    expectContract(anonymous, f);
    expect(anonymous.response.status).toBe(401);
  });
});

describe("fuzz: schema bounds of 6.1/6.5 (F2)", () => {
  const word = fc.stringMatching(/^[a-z]{2,8}$/);

  it("SearchRequest: limit 1..50, scopes 1..20, text 1..20000, terms 0..20 of 1..100", () => {
    const base = { scopes: ["acme"], text: "haken" };
    const ok = (r: object) => SearchRequest.safeParse({ ...base, ...r }).success;
    for (const limit of [1, 50]) expect(ok({ limit })).toBe(true);
    for (const limit of [0, 51, 1.5, -1]) expect(ok({ limit })).toBe(false);
    expect(ok({ scopes: Array.from({ length: 20 }, () => "acme") })).toBe(true);
    expect(ok({ scopes: Array.from({ length: 21 }, () => "acme") })).toBe(false);
    expect(ok({ scopes: [] })).toBe(false);
    expect(ok({ text: "a".repeat(20_000) })).toBe(true);
    expect(ok({ text: "a".repeat(20_001) })).toBe(false);
    expect(ok({ text: "" })).toBe(false);
    fc.assert(
      fc.property(word, (w) => {
        expect(ok({ terms: Array.from({ length: 20 }, () => w) })).toBe(true);
        expect(ok({ terms: Array.from({ length: 21 }, () => w) })).toBe(false);
        expect(ok({ terms: ["t".repeat(100)] })).toBe(true);
        expect(ok({ terms: ["t".repeat(101)] })).toBe(false);
      }),
      { numRuns: 20 },
    );
  });

  it("Keywords: at most 30, each 2..100", () => {
    fc.assert(
      fc.property(word, (w) => {
        expect(Keywords.safeParse(Array.from({ length: 30 }, () => w)).success).toBe(true);
        expect(Keywords.safeParse(Array.from({ length: 31 }, () => w)).success).toBe(false);
      }),
      { numRuns: 20 },
    );
    expect(Keywords.safeParse(["ab", "k".repeat(100)]).success).toBe(true);
    expect(Keywords.safeParse(["a"]).success).toBe(false);
    expect(Keywords.safeParse(["k".repeat(101)]).success).toBe(false);
  });

  it("FeedbackRequest: 50 bundles and 50 missing pass, 51 fail, empty fails", () => {
    const item = { ref: "rule/acme-0001@1", verdict: "relevant" };
    const ok = (bundles: number, missing: number) =>
      FeedbackRequest.safeParse({ bundles: Array.from({ length: bundles }, () => item), missing: Array.from({ length: missing }, () => "rule/acme-0001") }).success;
    expect(ok(50, 50)).toBe(true);
    expect(ok(51, 0)).toBe(false);
    expect(ok(0, 51)).toBe(false);
    expect(ok(0, 0)).toBe(false);
  });

  it("Relation name/ref 1..200, scope names 2..40, rule numbers ≥ 4 digits", () => {
    const rel = (name: string, ref: string | null) => Relation.safeParse({ kind: "product", name, ref }).success;
    expect(rel("n".repeat(200), "r".repeat(200))).toBe(true);
    expect(rel("n".repeat(201), null)).toBe(false);
    expect(rel("n", "r".repeat(201))).toBe(false);
    expect(rel("", null)).toBe(false);
    expect(ScopeName.safeParse(`a${"b".repeat(39)}`).success).toBe(true);
    expect(ScopeName.safeParse(`a${"b".repeat(40)}`).success).toBe(false);
    expect(ScopeName.safeParse("a").success).toBe(false);
    expect(RuleId.safeParse(`a${"b".repeat(39)}-0001`).success).toBe(true);
    expect(RuleId.safeParse(`a${"b".repeat(40)}-0001`).success).toBe(false);
    expect(RuleId.safeParse("acme-001").success).toBe(false);
    expect(RuleRef.safeParse("rule/acme-0001@0").success).toBe(false);
    expect(RuleRef.safeParse("rule/acme-0001@1").success).toBe(true);
  });
});
