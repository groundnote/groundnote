import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ruleRef } from "../../domain/ids.js";
import { provenance } from "../../domain/provenance.js";
import type { ToolContext } from "../context.js";
import { TRUST_LIMIT } from "../../trust/schemas.js";
import { runTool, ToolError } from "../result.js";
import { parseRef, RefInput } from "./ref.js";

/** `provenance`: as `GET /v1/provenance/:id`. */
export function registerProvenance(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "provenance",
    {
      title: "Provenance",
      description: `Read where a rule comes from: the source, the quote with its context, thread and attachments. ${TRUST_LIMIT}`,
      inputSchema: RefInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ ref }) =>
      runTool(ctx.log, "provenance", () => {
        const input = parseRef(ref);
        const access = checkAccess(ctx.caller, { operation: "provenance", scopes: [input.scope], crossScope: false }, ctx);
        const result = provenance(ctx, input);
        logAccess(access.dbs.values(), {
          caller: ctx.caller,
          operation: "provenance",
          outcome: result.kind === "not-found" ? 404 : 200,
          crossScope: false,
          refs: [result.kind === "found" ? result.provenance.ref : ruleRef(input.id, input.version ?? undefined)],
          at: ctx.now(),
        });
        if (result.kind === "not-found") throw new ToolError("not-found");
        return result.kind === "redacted" ? { ...result.redacted } : { ...result.provenance };
      }),
  );
}
