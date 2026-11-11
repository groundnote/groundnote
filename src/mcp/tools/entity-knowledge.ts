import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { KnowledgeQuery, MCP_ANSWER_MAX_CHARS } from "../../contracts/output.js";
import type { KnowledgeCache, KnowledgeReadPort } from "../../contracts/ports.js";
import type { GrantKind } from "../../db/ops-store.js";
import { cutKnowledgePage, fitAnswer, limitSections, readPage } from "../../knowledge/read.js";
import type { ToolContext } from "../context.js";
import { runToolAsync, tooLarge, ToolError, toolResult } from "../result.js";

export const ENTITY_KNOWLEDGE_DESCRIPTION =
  "Everything on record about one entity: path, identifiers, and per section its facts, resolutions, open commitments by and to it, open questions, traits, rules, notes and events, newest first, entries of its descendants included. " +
  "Cite each line with its ref, date and origin; say auto-adopted or proposed where origin says so. " +
  "At coverage none say that nothing is on record and add nothing from your own knowledge. " +
  "For an entity in live, the current state of the foreign system is fetched there with your own access, never answered here.";

/** Characters the client receives: the larger of the model text and the structured JSON. */
export function resultChars(value: Readonly<Record<string, unknown>>): number {
  const result = toolResult(value);
  const [content] = result.content;
  const text = content?.type === "text" ? content.text.length : 0;
  return Math.max(text, JSON.stringify(result.structuredContent).length);
}

/**
 * Only a person writes the shared page cache and its summary; an agent, and any kind added later, reads it (§5.4).
 */
export function knowledgeCacheOf(kind: GrantKind): KnowledgeCache {
  return kind === "person" ? "write" : "read";
}

/** `entity_knowledge` (docs/memory.md §5, §9); the integration registers it with the real port. */
export function entityKnowledgeTool(knowledge: KnowledgeReadPort): (server: McpServer, ctx: ToolContext) => void {
  return (server, ctx) => {
    server.registerTool(
      "entity_knowledge",
      { title: "Knowledge about an entity", description: ENTITY_KNOWLEDGE_DESCRIPTION, inputSchema: KnowledgeQuery, annotations: { readOnlyHint: true, openWorldHint: false } },
      ({ id, limit }) =>
        runToolAsync(ctx.log, "entity_knowledge", async () => {
          const { value } = await readPage({ ...ctx, knowledge }, ctx.caller, id, knowledgeCacheOf(ctx.caller.grant.kind));
          if (value === null) throw new ToolError("not-found");
          const page = limit === undefined ? value : limitSections(value, limit);
          return fitAnswer(page, cutKnowledgePage, resultChars, MCP_ANSWER_MAX_CHARS) ?? tooLarge();
        }),
    );
  };
}
