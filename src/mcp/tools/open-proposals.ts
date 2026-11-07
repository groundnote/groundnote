import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { listProposals } from "../../domain/proposals.js";
import { ScopeName } from "../../domain/schemas.js";
import type { ToolContext } from "../context.js";
import { runTool } from "../result.js";

const OpenProposalsInput = z.object({ scope: ScopeName }).strict();

/** `open_proposals`: as `GET /v1/proposals`, each with its `approval_url`. */
export function registerOpenProposals(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "open_proposals",
    {
      title: "Open proposals",
      description:
        "List the proposals of a scope that wait for a decision. Only a person decides, on the page behind " +
        "each approval_url; name that link when asked to confirm.",
      inputSchema: OpenProposalsInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ scope }) =>
      runTool(ctx.log, "open_proposals", () => {
        const access = checkAccess(ctx.caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, ctx);
        const db = access.dbs.get(scope);
        if (db === undefined) throw new Error("checked scope has no handle");
        const proposals = listProposals(db, ctx.config.public_url);
        logAccess([db], {
          caller: ctx.caller,
          operation: "list_proposals",
          outcome: 200,
          crossScope: false,
          refs: proposals.map((p) => p.ref),
          at: ctx.now(),
        });
        return { scope, proposals };
      }),
  );
}
