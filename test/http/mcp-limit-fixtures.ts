import { McpLimiter } from "../../src/http/mcp-limit.js";
import { RateLimiter } from "../../src/http/rate-limit.js";
import { NOW } from "../support/db.js";
import { accessApp, AUD, type AppFixture } from "./fixture.js";

export function limiter(grant = 100, probes = 100): { limit: { take(id: string, body: string): number }; full: McpLimiter; advance(ms: number): void } {
  let at = NOW.getTime();
  const now = (): Date => new Date(at);
  const full = new McpLimiter({ grant_requests_per_minute: grant }, new RateLimiter(probes, now), new RateLimiter(1000, now), now);
  return {
    limit: { take: (id, body) => full.take(id, body)?.retryAfter ?? 0 },
    full,
    advance: (ms) => (at += ms),
  };
}

const grants: AppFixture[] = [];

export function closeGrants(): void {
  for (const f of grants.splice(0)) f.close();
}

/** An app with one person on `acme`, under `limits`, and the headers of that person on the MCP channel. */
export async function grant(limits: Record<string, number>): Promise<{ f: AppFixture; headers: Record<string, string> }> {
  const f = await accessApp(["acme"], { config: { limits } });
  grants.push(f);
  f.person("anna@example.org", ["acme"], ["read", "propose"]);
  return { f, headers: { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) } };
}

export const posting = (f: AppFixture, headers: Record<string, string>) => (payload: string) =>
  f.app.request("/mcp", { method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: payload });
