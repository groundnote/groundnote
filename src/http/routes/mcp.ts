import { agentApplicationEmails } from "../../auth/credentials.js";
import { McpSessions } from "../../mcp/sessions.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, errorResponse, rateLimited } from "../errors.js";
import { McpLimiter, type McpBucket } from "../mcp-limit.js";

const ADVICE: Readonly<Record<McpBucket, string>> = {
  calls: "Each message counts against the calls of this credential.",
  batch: "A batch pays for every message, so split a large one.",
  free: "The handshake and list messages have a budget of their own, and it is spent.",
  proposals: "propose_rule has a budget of its own, shared with POST /v1/proposals, and failed quotes spend a smaller one.",
  "batch-size": "A batch holds at most 100 messages, so split it; waiting alone does not help.",
  "batch-proposals": "One POST holds at most 10 propose_rule calls, so send the rest in later ones; waiting alone does not help.",
  "batch-sources": "One POST holds at most 10 source_store calls, so send the rest in later ones; waiting alone does not help.",
};

/**
 * `POST /mcp` and `DELETE /mcp` with a session id (section 9). Authentication ran in the app middleware, so a missing or
 * invalid credential never reaches the transport. A browser origin other than the public URL is refused (MCP transport
 * security: DNS rebinding); clients without an `Origin` header pass. The rate limit sits here because it needs the
 * JSON-RPC method (D131); the body limit ran before it. `GET /mcp` stays 405: no stream outside a call.
 */
export function registerMcp(app: App, deps: RouteDeps): void {
  const ownOrigin = new URL(deps.config.public_url).origin;
  const limiter = new McpLimiter(deps.config.limits, deps.proposalProbes, deps.quoteRefusals, deps.now);
  const sessions = new McpSessions({ ...deps, agentApplicationEmails: agentApplicationEmails(deps.auth) });
  deps.onClose?.(() => sessions.close());

  const foreignOrigin = (origin: string | undefined, grant: string, channel: string): void => {
    if (origin === undefined || origin === ownOrigin) return;
    deps.log.warn("access-denied", { grant, channel, code: "foreign-origin" });
    throw new ApiError(403, "csrf-failed");
  };

  app.post("/mcp", async (c) => {
    const caller = callerOf(c);
    foreignOrigin(c.req.header("origin"), caller.grant.id, caller.channel);
    const body = await c.req.raw.clone().text();
    const refused = limiter.take(caller.grant.id, body);
    if (refused !== null) {
      deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "rate-limited" });
      throw rateLimited(refused.retryAfter, ADVICE[refused.bucket]);
    }
    return sessions.post(caller, c.req.raw);
  });

  const notAllowed = (): Response => {
    const response = errorResponse(405, "method-not-allowed", {}, deps.errors);
    response.headers.set("allow", "POST");
    return response;
  };

  app.delete("/mcp", async (c) => {
    const caller = callerOf(c);
    foreignOrigin(c.req.header("origin"), caller.grant.id, caller.channel);
    return (await sessions.delete(caller, c.req.raw)) ?? notAllowed();
  });

  app.get("/mcp", notAllowed);
}
