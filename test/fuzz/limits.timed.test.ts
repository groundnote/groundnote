import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BODY_LIMIT, SOURCES_BODY_LIMIT } from "../../src/http/route-context.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { postSource, uniqueMailId } from "./limits-fixtures.js";
import { authHeaders, expectContract, expectWithinBudget, fuzzApp, send, type FuzzApp } from "./support.js";

/** F2/F6: the body limits (413) with the CPU budget of each request: runs in `timed` (vitest.config.ts). */

const KIB = 1024;
const MIB = 1024 * KIB;

describe("fuzz: SourceRequest bounds over HTTP (F2)", () => {
  let f: FuzzApp;
  beforeAll(() => {
    f = fuzzApp();
  });
  afterAll(() => {
    f.close();
  });

  const post = (payload: unknown, extra: Record<string, string> = {}) => postSource(f, payload, extra);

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
      expectWithinBudget(ok);
      expect(ok.response.status).toBe(422); // read and parsed: over source_max_bytes (docs/feeders.md §6.1a)
      const over = pad(SOURCES_BODY_LIMIT + 1);
      const tooLarge = await post(over, withLength ? { "content-length": String(SOURCES_BODY_LIMIT + 1) } : {});
      expectContract(tooLarge, f);
      expectWithinBudget(tooLarge);
      expect(tooLarge.response.status).toBe(413);
    }
  });

  it("body limit elsewhere: 256 KiB reaches routing, one byte more is 413, without credentials 401", async () => {
    for (const path of ["/v1/search", "/v1/proposals", "/v1/search/x/feedback", "/v1/rules/acme-0001/decision", "/mcp", "/health"]) {
      const at = await send(f.app, path, { method: "POST", headers: authHeaders(f.token), body: "x".repeat(BODY_LIMIT) });
      expectContract(at, f);
      expectWithinBudget(at);
      expect(at.response.status, path).not.toBe(413);
      const over = await send(f.app, path, { method: "POST", headers: authHeaders(f.token), body: "x".repeat(BODY_LIMIT + 1) });
      expectContract(over, f);
      expectWithinBudget(over);
      if (path.startsWith("/v1/rules") || path === "/mcp") {
        // approval and mcp channels do not accept a service bearer: credentials fail before the body
        expect(over.response.status, path).toBe(401);
      } else {
        expect(over.response.status, path).toBe(413);
      }
    }
    const anonymous = await send(f.app, "/v1/search", { method: "POST", body: "x".repeat(2 * MIB) });
    expectContract(anonymous, f);
    expectWithinBudget(anonymous);
    expect(anonymous.response.status).toBe(401);
  });
});
