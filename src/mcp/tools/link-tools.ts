import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { linkRef } from "../../graph/ids.js";
import { listLinks } from "../../graph/links.js";
import { ListLinksInput, ProposeLinkInput } from "../../graph/schemas.js";
import { intakeLink } from "../../structure/policy/intake.js";
import type { ToolContext } from "../context.js";
import { runGraphTool } from "./graph-call.js";

export const LINK_PROPOSE_DESCRIPTION =
  "Propose a link inside one scope between a rule, source, attachment or entity, for example a mail concerns a " +
  "project or a document belongs to an object. Use refines when one rule narrows another, related when they only " +
  "touch, and same_as when two entities are one (to_ref stays, and a person decides). Give an honest confidence from 0 to 1 and a reason that names the " +
  "evidence. The scope's approval mode decides the rest: adoption auto means the policy adopted it and it counts, marked " +
  "auto-adopted; adoption review means it waits for a person and counts only once confirmed or when its confidence " +
  "reaches the configured minimum, marked as proposed. Thread, attachment, source and supersedes links exist " +
  "already; do not propose them.";

export const LINK_LIST_DESCRIPTION =
  "List the links of one item: stored and derived ones, proposed ones with their confidence. With grouped: true on " +
  "an entity it returns everything about the entity and its descendants, grouped by kind with dates. 50 per page.";

/** `link_propose` (propose), docs/graph.md §9.2. */
export function registerLinkPropose(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "link_propose",
    {
      title: "Propose link",
      description: LINK_PROPOSE_DESCRIPTION,
      inputSchema: ProposeLinkInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      runGraphTool(ctx, "link_propose", {
        operation: "propose_link",
        scope: input.scope,
        run: (deps) => intakeLink(deps, input, { approval: ctx.config.approval, log: ctx.log }),
        refs: (r) => (r.link.id === null ? [] : [linkRef(r.link.id)]),
        status: (r) => (r.created ? 201 : 200),
        wrote: (r) => r.created,
      }),
  );
}

/** `link_list` (read), docs/graph.md §9.2; registered apart from `link_propose`, since an agent has only this one. */
export function registerLinkList(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "link_list",
    {
      title: "List links",
      description: LINK_LIST_DESCRIPTION,
      inputSchema: ListLinksInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) =>
      runGraphTool(ctx, "link_list", {
        operation: "list_links",
        scope: input.scope,
        run: (deps) => listLinks(deps, input),
        refs: () => [input.ref],
        status: () => 200,
      }),
  );
}
