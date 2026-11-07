import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ruleRef } from "../../domain/ids.js";
import { readRule, searchSettings } from "../../domain/rules.js";
import type { ToolContext } from "../context.js";
import { runTool, ToolError } from "../result.js";
import { parseRef, RefInput } from "./ref.js";

/** `read_rule`: as `GET /v1/rules/:id`. */
export function registerReadRule(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "read_rule",
    {
      title: "Read rule",
      description: "Read one rule by ref: its bundle, every version and every decision.",
      inputSchema: RefInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ ref }) =>
      runTool(ctx.log, "read_rule", () => {
        const input = parseRef(ref);
        const access = checkAccess(ctx.caller, { operation: "read_rule", scopes: [input.scope], crossScope: false }, ctx);
        const result = readRule({ scopes: ctx.scopes, settings: searchSettings(ctx.config), now: ctx.now }, input);
        logAccess(access.dbs.values(), {
          caller: ctx.caller,
          operation: "read_rule",
          outcome: result.kind === "not-found" ? 404 : 200,
          crossScope: false,
          refs: [result.kind === "found" ? result.ref : ruleRef(input.id, input.version ?? undefined)],
          at: ctx.now(),
        });
        if (result.kind === "not-found") throw new ToolError("not-found");
        if (result.kind === "redacted") return { ...result.redacted };
        return { bundle: result.bundle, versions: result.versions, decisions: result.decisions, classification: result.classification };
      }),
  );
}
