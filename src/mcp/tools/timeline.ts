import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MCP_ANSWER_MAX_CHARS, TimelineQuery } from "../../contracts/output.js";
import type { KnowledgeReadPort } from "../../contracts/ports.js";
import { cutTimeline, fitAnswer, readTimeline } from "../../knowledge/read.js";
import type { ToolContext } from "../context.js";
import { runToolAsync, tooLarge } from "../result.js";
import { TRUST_LIMIT } from "../../trust/schemas.js";
import { resultChars, TRUST_LINE_HINT } from "./entity-knowledge.js";

export const TIMELINE_DESCRIPTION =
  "What happened when around one entity: its sources (meetings, mails, chats, Notion versions) and entries, oldest first, events at their own precision (day or month). " +
  "Days from and to are inclusive. Cite each entry with its ref and date. If truncated, ask for a narrower window. " +
  `${TRUST_LINE_HINT} ${TRUST_LIMIT}`;

/** `timeline` (docs/memory.md §9). */
export function timelineTool(knowledge: KnowledgeReadPort): (server: McpServer, ctx: ToolContext) => void {
  return (server, ctx) => {
    server.registerTool(
      "timeline",
      { title: "Timeline of an entity", description: TIMELINE_DESCRIPTION, inputSchema: TimelineQuery, annotations: { readOnlyHint: true, openWorldHint: false } },
      (query) =>
        runToolAsync(ctx.log, "timeline", async () => {
          const { value } = await readTimeline({ ...ctx, knowledge }, ctx.caller, query);
          return fitAnswer(value, cutTimeline, resultChars, MCP_ANSWER_MAX_CHARS) ?? tooLarge();
        }),
    );
  };
}
