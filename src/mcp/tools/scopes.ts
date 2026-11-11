import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { authorizeScopes, logAccess } from "../../auth/scope-check.js";
import { scopeStatuses } from "../../domain/rules.js";
import type { ToolContext } from "../context.js";
import { runTool } from "../result.js";

/** `scopes`: the grant's scopes only; a locked scope is reported with `locked` and no counts. */
export function registerScopes(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "scopes",
    {
      title: "Scopes",
      description: "List the scopes you may search, with their counts of confirmed rules and open proposals, and which search stages are ready in each.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      runTool(ctx.log, "scopes", () => {
        const scopes = authorizeScopes(ctx.caller, { operation: "list_scopes", scopes: "grant", crossScope: false }, ctx.log);
        const result = scopeStatuses(ctx, scopes);
        logAccess(result.opened, {
          caller: ctx.caller,
          operation: "list_scopes",
          outcome: 200,
          crossScope: scopes.length > 1,
          refs: [],
          at: ctx.now(),
        });
        return {
          scopes: result.scopes.map((s) => ({
            scope: s.scope,
            locked: s.locked,
            confirmed: s.counts?.confirmed ?? null,
            proposed: s.counts?.proposed ?? null,
            stages: { a: "on", b: ctx.stages.b?.readiness([s.scope], ctx.caller.grant.id, ctx.caller.grant.kind) ?? "off", c: ctx.stages.c?.readiness([s.scope], ctx.caller.grant.id, ctx.caller.grant.kind) ?? "off" },
          })),
        };
      }),
  );
}
