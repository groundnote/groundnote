import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { AGENT_OPERATIONS, type Caller, type Operation } from "../auth/scope-check.js";
import type { McpDeps, ToolContext } from "./context.js";
import { INSTRUCTIONS } from "./instructions.js";
import { registerPrompts } from "./prompts.js";
import { registerEntityRead } from "./tools/entity-read.js";
import { registerEntityWrite } from "./tools/entity-write.js";
import { registerLinkList, registerLinkPropose } from "./tools/link-tools.js";
import { registerOpenProposals } from "./tools/open-proposals.js";
import { registerProposeRule } from "./tools/propose-rule.js";
import { registerProvenance } from "./tools/provenance.js";
import { registerReadRule } from "./tools/read-rule.js";
import { registerRuleAskOperator } from "./tools/rule-ask-operator.js";
import { registerRuleAttest } from "./tools/rule-attest.js";
import { registerRuleRetract } from "./tools/rule-retract.js";
import { registerSealedRead } from "./tools/sealed-read.js";
import { registerSealedRelease } from "./tools/sealed-release.js";
import { registerSealedWrite } from "./tools/sealed-write.js";
import { registerScopes } from "./tools/scopes.js";
import { registerSearchRules } from "./tools/search-rules.js";
import { registerSourceKnown } from "./tools/source-known.js";
import { registerSourceStore } from "./tools/source-store.js";
import { entityKnowledgeTool } from "./tools/entity-knowledge.js";
import { openItemsTool } from "./tools/open-items.js";
import { timelineTool } from "./tools/timeline.js";
import { registerTrustWeekly } from "./tools/trust-weekly.js";

export const SERVER_NAME = "groundnote";

type Registrar = (server: McpServer, ctx: ToolContext) => void;

/** Every MCP tool with the operation its scope check runs, grouped by the registrar that registers it. */
const REGISTRARS: readonly { tools: Readonly<Record<string, Operation>>; register: Registrar }[] = [
  { tools: { scopes: "list_scopes" }, register: registerScopes },
  { tools: { search_rules: "search" }, register: registerSearchRules },
  { tools: { read_rule: "read_rule" }, register: registerReadRule },
  { tools: { provenance: "provenance" }, register: registerProvenance },
  { tools: { propose_rule: "propose" }, register: registerProposeRule },
  { tools: { open_proposals: "list_proposals" }, register: registerOpenProposals },
  { tools: { rule_retract: "retract" }, register: registerRuleRetract },
  { tools: { rule_ask_operator: "ask_operator" }, register: registerRuleAskOperator },
  { tools: { rule_attest: "attest" }, register: registerRuleAttest },
  { tools: { trust_weekly: "trust_weekly" }, register: registerTrustWeekly },
  { tools: { entity_resolve: "resolve_entity", entity_tree: "read_entity", entity_path: "read_entity" }, register: registerEntityRead },
  { tools: { entity_create: "create_entity", entity_move: "move_entity", entity_update: "update_entity" }, register: registerEntityWrite },
  { tools: { link_propose: "propose_link" }, register: registerLinkPropose },
  { tools: { link_list: "list_links" }, register: registerLinkList },
  { tools: { entity_knowledge: "read_knowledge" }, register: (server, ctx) => { entityKnowledgeTool(ctx.memory.knowledge)(server, ctx); } },
  { tools: { timeline: "read_timeline" }, register: (server, ctx) => { timelineTool(ctx.memory.knowledge)(server, ctx); } },
  { tools: { open_items: "read_open" }, register: (server, ctx) => { openItemsTool(ctx.memory.knowledge)(server, ctx); } },
  { tools: { sealed_create: "seal", sealed_operation_propose: "draft_operation" }, register: registerSealedWrite },
  { tools: { sealed_list: "list_sealed", sealed_resolve: "resolve_sealed" }, register: registerSealedRead },
  { tools: { sealed_release: "request_release", sealed_release_status: "read_release" }, register: registerSealedRelease },
  { tools: { source_store: "store_source" }, register: registerSourceStore },
  { tools: { source_known: "read_source" }, register: registerSourceKnown },
];

/** The operation of every MCP tool (§5.4). */
export const TOOL_OPERATION: Readonly<Record<string, Operation>> = Object.fromEntries(REGISTRARS.flatMap(({ tools }) => Object.entries(tools)));

/**
 * The registrars a caller is served: a person all of them, every other kind only those whose tools all run an operation
 * of `AGENT_OPERATIONS` (§5.4), so another tool is unknown to it and a kind added later starts narrow; step 4 of the
 * scope check stays the guard behind.
 */
function servedTo(caller: Caller): typeof REGISTRARS {
  if (caller.grant.kind === "person") return REGISTRARS;
  return REGISTRARS.filter(({ tools }) => Object.values(tools).every((operation) => AGENT_OPERATIONS.has(operation)));
}

/** A server for one request; every tool is bound to the caller authenticated before it. */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: ctx.version }, { instructions: INSTRUCTIONS });
  const served = servedTo(ctx.caller);
  for (const { register } of served) register(server, ctx);
  registerPrompts(server, new Set(served.flatMap(({ tools }) => Object.keys(tools))));
  return server;
}

/** One stateless Streamable HTTP exchange (section 9): fresh server and transport, JSON responses; sessions: `sessions.ts`. */
export async function handleMcpRequest(deps: McpDeps, caller: Caller, request: Request): Promise<Response> {
  const server = createMcpServer({ ...deps, caller, signal: request.signal });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
