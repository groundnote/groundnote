import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { checkAccess } from "../../auth/scope-check.js";
import { searchSettings } from "../../domain/rules.js";
import { cappedAnswer } from "../../search/compact.js";
import { SearchToolRequest, type CompactSearchResponse, type FullSearchAnswer, type SearchResponse } from "../../search/schemas.js";
import { search } from "../../search/search.js";
import { TRUST_LIMIT } from "../../trust/schemas.js";
import type { ToolContext } from "../context.js";
import { runToolAsync, toolResult } from "../result.js";

/** Verbatim from section 9 (architecture.md). */
export const SEARCH_RULES_DESCRIPTION =
  "Cite every bundle with its date and source. " +
  'Ask the person "still valid?" only if a head carries `recheck`, and read `provenance` first. ' +
  "If a stage did not run and nothing was found, say which stages ran. " +
  "Prefer rules that state a restriction for the action you are planning. " +
  'A head with `kind: "passage"` is text of a Notion page, not a decided entry: quote it as page text with its `freshness.edited_at` and link, and say it is unchecked unless `freshness.state` is `checked`; when it is `stale`, say the page changed since and give the link; when it is `failed`, say the check failed. ' +
  "Groups list refs, each entry once in `related`; for one full bundle call `read_rule` with its ref (`detail: \"full\"` has the same size cap), and if `truncated` is set, search narrower for the omitted bundles. " +
  TRUST_LIMIT;

/** Characters the client receives: the larger of the model text and the structured JSON. */
export function answerChars(value: CompactSearchResponse | FullSearchAnswer): number {
  const result = toolResult(value);
  const [content] = result.content;
  const text = content?.type === "text" ? content.text.length : 0;
  return Math.max(text, JSON.stringify(result.structuredContent).length);
}

/**
 * `search_rules`; `search()` writes the `search_log` row of every scope itself. The compact form is
 * built here only: `POST /v1/search` keeps the full `SearchResponse` (section 9).
 */
export function registerSearchRules(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "search_rules",
    {
      title: "Search rules",
      description: SEARCH_RULES_DESCRIPTION,
      inputSchema: SearchToolRequest,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ detail, ...request }) =>
      runToolAsync(ctx.log, "search_rules", async () => {
        checkAccess(ctx.caller, { operation: "search", scopes: request.scopes, crossScope: request.cross_scope }, ctx);
        // coverage is assessed on the bundles this answer delivers (stages-b-c.md §17.10); search() asks once, with the
        // answer it returns but for the coverage word, so that rendering is kept and only the word replaced
        let rendered: CompactSearchResponse | FullSearchAnswer | undefined;
        const delivered = (answer: SearchResponse): number => {
          rendered = cappedAnswer(answer, detail, answerChars);
          return rendered.bundles.length;
        };
        const full = await search(
          { scopes: ctx.scopes, settings: searchSettings(ctx.config), stages: ctx.stages, now: ctx.now, log: ctx.log, output: ctx.memory.searchOutput, delivered },
          { grantId: ctx.caller.grant.id, kind: ctx.caller.grant.kind, channel: ctx.caller.channel },
          request,
        );
        return rendered === undefined ? cappedAnswer(full, detail, answerChars) : { ...rendered, coverage: full.coverage };
      }),
  );
}
