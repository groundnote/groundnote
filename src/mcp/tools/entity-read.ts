import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { entityRef } from "../../graph/ids.js";
import { readEntityPath } from "../../graph/read.js";
import { resolveEntity } from "../../graph/resolve.js";
import { PathInput, ResolveInput, TreeInput } from "../../graph/schemas.js";
import { entityTree } from "../../graph/tree.js";
import type { ToolContext } from "../context.js";
import { entityTypeEnum, runGraphTool, scopeOfId } from "./graph-call.js";

const READ = { readOnlyHint: true, openWorldHint: false } as const;

export const ENTITY_RESOLVE_DESCRIPTION =
  "Find existing entities by name, alias or misspelling in one scope. Call it before every entity_create and " +
  "whenever a name from a mail, document or conversation should be matched to an entity. Returns at most five " +
  "candidates with score, how they matched and their full path. An exact or alias match means: use it. Several " +
  "close candidates: show their paths and ask the person. A person's first name also finds the full name and the " +
  "other way round (match subset): if they are one person, propose a same_as link to the entity that stays.";

export const ENTITY_TREE_DESCRIPTION =
  "Show the entities below one entity (or the top level of a scope): direct children by default, at most depth 3, " +
  "50 per page. Every node says how many children it has and how many are hidden; expand a node by calling again " +
  "with its id. Give exactly one of id and scope. Use it step by step to get an overview or to find a parent; never page through a whole tree unasked.";

export const ENTITY_PATH_DESCRIPTION =
  "Return the full path of one entity from the top level down, its status and its versions including moves. Use " +
  "it when only the place of an entity is asked, and to check a candidate before filing something under it.";

/** `entity_resolve`, `entity_tree`, `entity_path` (docs/graph.md §9.2): right read. */
export function registerEntityRead(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "entity_resolve",
    {
      title: "Resolve entity",
      description: ENTITY_RESOLVE_DESCRIPTION,
      inputSchema: ResolveInput.extend({ type: entityTypeEnum(ctx).optional() }),
      annotations: READ,
    },
    (input) =>
      runGraphTool(ctx, "entity_resolve", {
        operation: "resolve_entity",
        scope: input.scope,
        run: (deps) => resolveEntity(deps, input),
        refs: (r) => r.candidates.map((c) => entityRef(c.id)),
        status: () => 200,
      }),
  );

  server.registerTool(
    "entity_tree",
    { title: "Entity tree", description: ENTITY_TREE_DESCRIPTION, inputSchema: TreeInput, annotations: READ },
    (input) =>
      runGraphTool(ctx, "entity_tree", {
        operation: "read_entity",
        scope: input.scope ?? scopeOfId(input.id ?? ""),
        run: (deps) => entityTree(deps, input),
        refs: (r) => (r.root === null ? [] : [r.root.ref]),
        status: () => 200,
      }),
  );

  server.registerTool(
    "entity_path",
    { title: "Entity path", description: ENTITY_PATH_DESCRIPTION, inputSchema: PathInput, annotations: READ },
    (input) =>
      runGraphTool(ctx, "entity_path", {
        operation: "read_entity",
        scope: scopeOfId(input.id),
        run: (deps) => readEntityPath(deps, input),
        refs: (r) => ["redacted" in r ? r.ref : r.entity.ref],
        status: () => 200,
      }),
  );
}
