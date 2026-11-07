import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, type AppFixture } from "../http/fixture.js";
import {
  authHeaders,
  expectContract,
  expectNoStrayFiles,
  fuzzApp,
  send,
  type FuzzApp,
} from "./support.js";

/** F1/F4: every public route of section 6 with generated paths, methods, headers and bodies. */

const ROUTES = [
  "/health",
  "/.well-known/oauth-protected-resource",
  "/mcp",
  "/v1/sources",
  "/v1/search",
  "/v1/search/00000000-0000-4000-8000-000000000000/feedback",
  "/v1/rules",
  "/v1/rules/acme-0001",
  "/v1/rules/acme-0001/decision",
  "/v1/provenance/acme-0001",
  "/v1/proposals",
  "/v1/status",
  "/approval",
  "/approval/login",
  "/approval/logout",
  "/approval/rules/acme-0001",
] as const;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

/** Path pieces aimed at traversal, encoding and parser edge cases (F4). */
const TRICKY_SEGMENTS = [
  "..",
  "%2e%2e",
  "%2E%2E%2F",
  "..%2f..%2f",
  "%2e%2e%5c",
  "..\\..",
  "%5c",
  "%00",
  "acme%00.sqlite",
  "%2fetc%2fpasswd",
  "etc/passwd",
  "C:%5cWindows",
  "%252e%252e",
  "%c0%ae%c0%ae",
  "acme-0001",
  "ACME-0001",
  "аcme-0001",
  "%EF%BD%81cme-0001",
  "acme%E2%80%8B-0001",
  "rule%2Facme-0001%401",
  "data/scopes/acme.sqlite",
  "~",
  ";",
  "%",
  "%zz",
] as const;

const segment = fc.oneof(
  fc.constantFrom(...TRICKY_SEGMENTS),
  fc.string({ unit: "binary", maxLength: 12 }).map((s) => encodeURIComponent(s)),
);

const path = fc.oneof(
  fc.constantFrom(...ROUTES),
  fc.tuple(fc.constantFrom(...ROUTES), fc.array(segment, { maxLength: 4 })).map(([base, rest]) => [base, ...rest].join("/")),
  fc.array(segment, { minLength: 1, maxLength: 5 }).map((parts) => `/${parts.join("/")}`),
  fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => `/v1/${parts.join("/")}`),
  fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => `/approval/${parts.join("/")}`),
);

const query = fc.option(
  fc.dictionary(
    fc.constantFrom("scope", "status", "relation", "limit", "after", "version", "id", ""),
    fc.oneof(fc.constantFrom("acme", "beta", "0", "201", "-1", "1e9", "../x", "%00"), fc.string({ maxLength: 20 })),
    { maxKeys: 4 },
  ).map((q) => `?${new URLSearchParams(q).toString()}`),
  { nil: "" },
);

const jsonBody = fc.oneof(
  fc.jsonValue({ maxDepth: 4 }).map((v) => JSON.stringify(v)),
  fc.string({ unit: "binary", maxLength: 200 }),
  fc.constantFrom("", "{", "null", "[]", '{"scope":"acme"}', '{"__proto__":{"admin":true}}', '{"constructor":{"prototype":{"x":1}}}'),
  fc.record({ scope: fc.string({ maxLength: 50 }), source: fc.jsonValue({ maxDepth: 2 }) }, { requiredKeys: [] }).map((v) => JSON.stringify(v)),
);

/** Printable ASCII only: header values outside it are rejected by `Headers`, not by the server. */
const headerValue = fc.string({ unit: fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)), maxLength: 80 });

function credentials(f: FuzzApp): fc.Arbitrary<Record<string, string>> {
  return fc.oneof(
    fc.constant({}),
    fc.constant({ authorization: `Bearer ${f.token}` }),
    headerValue.map((v) => ({ authorization: v })),
    headerValue.map((v) => ({ authorization: `Bearer gn_${v}` })),
    headerValue.map((v) => ({ "cf-access-jwt-assertion": v })),
    headerValue.map((v) => ({ cookie: `__Host-gn_session=${v}` })),
    fc.constant({ authorization: `Bearer ${f.token}`, "cf-access-jwt-assertion": "x.y.z" }),
  );
}

/** Read routes of section 6 that answer 200 to the fuzz grant (read on `acme`) and fail without it. */
const GRANTED_READS: ReadonlySet<string> = new Set(["/v1/status", "/v1/rules", "/v1/proposals"]);

function successesFor(path: string, method: string, granted = false): number[] {
  if (method === "GET" && (path === "/health" || path === "/.well-known/oauth-protected-resource")) return [200];
  if (method === "POST" && path === "/v1/sources") return [200, 201];
  if (granted && method === "GET" && GRANTED_READS.has(path)) return [200];
  return [];
}

describe("fuzz: public routes (F1, F4)", () => {
  let f: FuzzApp;
  beforeAll(() => {
    f = fuzzApp();
  });
  afterAll(() => {
    f.close();
  });

  it("answers every generated request with a documented code, never 500, without leaks or stray files", async () => {
    await fc.assert(
      fc.asyncProperty(
        path,
        query,
        fc.constantFrom(...METHODS),
        credentials(f),
        jsonBody,
        fc.constantFrom("application/json", "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"),
        async (p, q, method, auth, payload, contentType) => {
          const headers = { "content-type": contentType, ...auth };
          const init: RequestInit = method === "GET" ? { method, headers } : { method, headers, body: payload };
          const sent = await send(f.app, `${p}${q}`, init);
          const pathname = new URL(`http://x${p}`).pathname;
          expectContract(sent, f, successesFor(pathname, method, auth.authorization === `Bearer ${f.token}`));
        },
      ),
      {
        numRuns: 600,
        // Found by this property: a broken multipart login body (500) and the grant's own status read.
        examples: [
          ["/approval/login", "", "POST", {}, "", "multipart/form-data; boundary=x"],
          ["/v1/status", "", "GET", { authorization: `Bearer ${f.token}` }, "", "application/json"],
        ],
      },
    );
    expectNoStrayFiles(f);
  });

  it("stores nothing outside the granted scope for mutated source bodies", async () => {
    const base = mailRequest();
    const keys = ["scope", "source", "text", "segments", "attachments"] as const;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...keys), fc.jsonValue({ maxDepth: 3 }), async (key, value) => {
        const payload = { ...base, [key]: value };
        const sent = await send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token), body: JSON.stringify(payload) });
        expectContract(sent, f, [200, 201]);
      }),
      { numRuns: 300 },
    );
    const beta = f.stores.scopes.open("beta").prepare("SELECT count(*) AS n FROM source").get() as { n: number };
    expect(beta.n).toBe(0);
    expectNoStrayFiles(f);
  });
});

describe("fuzz: cloudflare-access credentials (F1)", () => {
  let f: AppFixture;
  beforeAll(async () => {
    f = await accessApp();
  });
  afterAll(() => {
    f.close();
  });

  it("rejects garbage JWTs and bearers with 401 on every channel", async () => {
    const secrets = Object.values(f.env).filter((v): v is string => typeof v === "string" && v.length >= 16);
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...ROUTES), headerValue, fc.boolean(), async (p, value, asJwt) => {
        const headers = asJwt ? { "cf-access-jwt-assertion": value } : { authorization: `Bearer ${value}` };
        const sent = await send(f.app, p, { method: p === "/v1/sources" ? "POST" : "GET", headers, ...(p === "/v1/sources" ? { body: "{}" } : {}) });
        expectContract(sent, { secrets, root: f.stores.dataDir }, successesFor(p, p === "/v1/sources" ? "POST" : "GET"));
        if (p.startsWith("/v1/") || p.startsWith("/mcp") || (p.startsWith("/approval") && p !== "/approval/login")) {
          expect(sent.response.status).toBe(401);
        }
      }),
      { numRuns: 200 },
    );
  });
});
