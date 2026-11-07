import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CreateInput, MoveInput, UpdateInput } from "../../graph/schemas.js";
import { intakeCreate, intakeMove, intakeUpdate } from "../../structure/policy/intake.js";
import type { ToolContext } from "../context.js";
import { entityTypeEnum, runGraphTool, scopeOfId } from "./graph-call.js";

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export const ENTITY_CREATE_DESCRIPTION =
  "Create one entity under a parent found with entity_resolve (parent_id null only for a new top level). Use it " +
  "only when entity_resolve found nothing that fits. It is usable at once. The scope's approval mode decides the rest: adoption auto means the policy adopted it " +
  "without a person (say auto-adopted), adoption review means it waits on the approval page and reasons say why. It checks for duplicates itself: if a similar entity exists it creates nothing " +
  "and answers duplicate-candidate with the candidates; use force: true with a reason only when the person says the " +
  "new one is different.";

export const ENTITY_MOVE_DESCRIPTION =
  "Move an entity with its whole subtree under another parent (parent_id null: top level), for example a " +
  "department into another division. Takes effect at once as a new version; the old version stays in the history, " +
  "and adoption says whether the policy adopted it or it waits on the approval page. A large subtree does not move: " +
  "the answer has approval_required: true and a request a person decides; tell the person and give the approval_url. " +
  "Show the person the old and the new path first. Refused with cycle if the new parent lies inside the moved subtree.";

export const ENTITY_UPDATE_DESCRIPTION =
  "Rename an entity or add and remove its aliases, for example a short name or a spelling used in mails. Takes " +
  "effect at once as a new version; the old version stays in the history, and adoption says whether the policy " +
  "adopted it or it waits on the approval page. The new name and added aliases are checked for duplicates " +
  "like entity_create: on duplicate-candidate use force: true with a reason only when the person says the entity " +
  "is different.";

/** `entity_create`, `entity_move`, `entity_update` (docs/graph.md §9.2): right propose. */
export function registerEntityWrite(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "entity_create",
    {
      title: "Create entity",
      description: ENTITY_CREATE_DESCRIPTION,
      inputSchema: CreateInput.extend({ type: entityTypeEnum(ctx) }),
      annotations: WRITE,
    },
    (input) =>
      runGraphTool(ctx, "entity_create", {
        operation: "create_entity",
        scope: input.scope,
        run: (deps) => intakeCreate(deps, input, { approval: ctx.config.approval, log: ctx.log }),
        refs: (r) => [r.entity.ref],
        status: () => 201,
        wrote: () => true,
      }),
  );

  server.registerTool(
    "entity_move",
    { title: "Move entity", description: ENTITY_MOVE_DESCRIPTION, inputSchema: MoveInput, annotations: WRITE },
    (input) =>
      runGraphTool(ctx, "entity_move", {
        operation: "move_entity",
        scope: scopeOfId(input.id),
        run: (deps) => intakeMove(deps, input, { approval: ctx.config.approval, log: ctx.log }),
        refs: (r) => [r.entity.ref],
        status: (r) => (r.approval_required === true ? 202 : 200),
        wrote: (r) => r.moved || r.request !== undefined,
      }),
  );

  server.registerTool(
    "entity_update",
    { title: "Update entity", description: ENTITY_UPDATE_DESCRIPTION, inputSchema: UpdateInput, annotations: WRITE },
    (input) =>
      runGraphTool(ctx, "entity_update", {
        operation: "update_entity",
        scope: scopeOfId(input.id),
        run: (deps) => intakeUpdate(deps, input, { approval: ctx.config.approval, log: ctx.log }),
        refs: (r) => [r.entity.ref],
        status: () => 200,
        wrote: (r) => r.updated,
      }),
  );
}
