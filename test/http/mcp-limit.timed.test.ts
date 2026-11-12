import { afterEach, describe, expect, it } from "vitest";
import { body } from "./fixture.js";
import { expectWithinLimit, logged, referenceRuns, timing, wall } from "../support/reference.js";
import { closeGrants, grant, limiter, posting } from "./mcp-limit-fixtures.js";

/**
 * The largest batch body the route lets through, in wall time against a limit of a quiet machine, held as a count of
 * reference runs taken beside it (test/support/reference.ts). Runs in the `timed` project (vitest.config.ts).
 */

const BODY = `[${Array.from({ length: 131_000 }, () => "0").join(",")}]`;

describe("McpLimiter over a batch", () => {
  it("stays cheap on the largest body of entries the route lets through", () => {
    const { full } = limiter(600);
    const before = referenceRuns(wall);
    const started = wall();
    expect(full.take("g", BODY)).toMatchObject({ bucket: "batch-size" });
    const limit = timing(wall() - started, wall, before);
    console.info(`mcp-limit ${JSON.stringify({ case: "limiter", limit_ms: 250, ms: Math.round(limit.ms * 10) / 10, ...logged(limit) })}`);
    expectWithinLimit(limit, 250);
  });
});

describe("POST /mcp under load", () => {
  afterEach(closeGrants);

  it("refuses the largest body of entries the route lets through cheaply, and tells why", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 600 });
    const before = referenceRuns(wall);
    const started = wall();
    const answer = await posting(f, headers)(BODY);
    const limit = timing(wall() - started, wall, before);
    console.info(`mcp-limit ${JSON.stringify({ case: "POST /mcp", limit_ms: 500, ms: Math.round(limit.ms * 10) / 10, ...logged(limit) })}`);
    expectWithinLimit(limit, 500);
    expect(answer.status).toBe(429);
    expect(String((await body(answer)).remedy)).toContain("100 messages");
  });
});
