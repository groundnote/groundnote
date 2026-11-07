import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Caller } from "../auth/scope-check.js";
import type { McpDeps, ToolContext } from "./context.js";
import { INSTRUCTIONS } from "./instructions.js";
import { registerPrompts } from "./prompts.js";
import { registerEntityRead } from "./tools/entity-read.js";
import { registerEntityWrite } from "./tools/entity-write.js";
import { registerLinkTools } from "./tools/link-tools.js";
import { registerOpenProposals } from "./tools/open-proposals.js";
import { registerProposeRule } from "./tools/propose-rule.js";
import { registerProvenance } from "./tools/provenance.js";
import { registerReadRule } from "./tools/read-rule.js";
import { registerRuleRetract } from "./tools/rule-retract.js";
import { registerScopes } from "./tools/scopes.js";
import { registerSearchRules } from "./tools/search-rules.js";
import { entityKnowledgeTool } from "./tools/entity-knowledge.js";
import { openItemsTool } from "./tools/open-items.js";
import { timelineTool } from "./tools/timeline.js";

export const SERVER_NAME = "groundnote";

/** A server for one request; every tool is bound to the caller authenticated before it. */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: ctx.version }, { instructions: INSTRUCTIONS });
  registerScopes(server, ctx);
  registerSearchRules(server, ctx);
  registerReadRule(server, ctx);
  registerProvenance(server, ctx);
  registerProposeRule(server, ctx);
  registerOpenProposals(server, ctx);
  registerRuleRetract(server, ctx);
  registerEntityRead(server, ctx);
  registerEntityWrite(server, ctx);
  registerLinkTools(server, ctx);
  entityKnowledgeTool(ctx.memory.knowledge)(server, ctx);
  timelineTool(ctx.memory.knowledge)(server, ctx);
  openItemsTool(ctx.memory.knowledge)(server, ctx);
  registerPrompts(server);
  return server;
}

/** One stateless Streamable HTTP exchange (section 9): fresh server and transport, JSON responses. */
export async function handleMcpRequest(deps: McpDeps, caller: Caller, request: Request): Promise<Response> {
  const server = createMcpServer({ ...deps, caller });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
