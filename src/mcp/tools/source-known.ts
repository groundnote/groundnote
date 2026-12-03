import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ChatId, MailId, ScopeName } from "../../domain/schemas.js";
import { readOwnSource } from "../../domain/source-read.js";
import type { ToolContext } from "../context.js";
import { runTool } from "../result.js";

export const SourceKnownInput = z.strictObject({
  scope: ScopeName,
  ids: z.array(z.union([MailId, ChatId])).min(1).max(100),
});

const NO_CONTENT = { text: false, attachments: false };

type KnownSource = Readonly<{ id: string; version: number }>;

/**
 * The ids this grant stored, on the source or on its own lane, with their current version; an id only another grant
 * stored is absent like an unknown one, by the rule of `GET /v1/sources/:id`. It reads, so `accept_mcp_sources` does
 * not gate it.
 */
function sourceKnown(ctx: ToolContext, input: z.infer<typeof SourceKnownInput>): { known: KnownSource[] } {
  const { caller } = ctx;
  const access = checkAccess(caller, { operation: "read_source", scopes: [input.scope], crossScope: false }, ctx);
  const db = access.dbs.get(input.scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const known: KnownSource[] = [];
  for (const id of new Set(input.ids)) {
    const read = readOwnSource(db, { id, scope: input.scope, feeder: caller.grant.id, include: NO_CONTENT, version: null });
    if (read.kind === "found") known.push({ id, version: read.source.version });
  }
  logAccess([db], { caller, operation: "read_source", outcome: 200, crossScope: false, refs: known.map(({ id }) => `source/${id}`), at: ctx.now() });
  return { known };
}

export function registerSourceKnown(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "source_known",
    {
      title: "Known sources",
      description:
        "Before source_store: which of up to 100 mail or chat ids this access already stored in the scope, each with " +
        "its current version. An id missing from known was not stored by you; store it if the person wants it.",
      inputSchema: SourceKnownInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) => runTool(ctx.log, "source_known", () => sourceKnown(ctx, input)),
  );
}
