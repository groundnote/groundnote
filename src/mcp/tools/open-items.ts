import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MCP_ANSWER_MAX_CHARS, OpenQuery } from "../../contracts/output.js";
import type { KnowledgeReadPort } from "../../contracts/ports.js";
import { cutOpenItems, fitAnswer, readOpen } from "../../knowledge/read.js";
import type { ToolContext } from "../context.js";
import { runToolAsync, tooLarge } from "../result.js";
import { TRUST_LIMIT } from "../../trust/schemas.js";
import { resultChars, TRUST_LINE_HINT } from "./entity-knowledge.js";

export const OPEN_ITEMS_DESCRIPTION =
  "What is open in a scope, or for one entity or person: open and overdue commitments (overdue is computed today, due none means no due date was said), open questions, rules due for a recheck, and proposals waiting for approval. " +
  "Cite each with its ref; a handed-off commitment names its task, whose current state you fetch in that system. " +
  `${TRUST_LINE_HINT} ${TRUST_LIMIT}`;

/** `open_items` (docs/memory.md §9); `handoff=pending` is the query of a task writer over HTTP, not offered here. */
export function openItemsTool(knowledge: KnowledgeReadPort): (server: McpServer, ctx: ToolContext) => void {
  return (server, ctx) => {
    server.registerTool(
      "open_items",
      { title: "Open items", description: OPEN_ITEMS_DESCRIPTION, inputSchema: OpenQuery.omit({ handoff: true }), annotations: { readOnlyHint: true, openWorldHint: false } },
      (query) =>
        runToolAsync(ctx.log, "open_items", async () => {
          const { value } = await readOpen({ ...ctx, knowledge }, ctx.caller, query);
          return fitAnswer(value, cutOpenItems, resultChars, MCP_ANSWER_MAX_CHARS) ?? tooLarge();
        }),
    );
  };
}
