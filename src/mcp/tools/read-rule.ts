import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ruleRef } from "../../domain/ids.js";
import { readRule, searchSettings } from "../../domain/rules.js";
import type { ToolContext } from "../context.js";
import { runTool, ToolError } from "../result.js";
import { TRUST_LIMIT } from "../../trust/schemas.js";
import { parseRef, RefInput } from "./ref.js";

/** Verbatim in section 9 (architecture.md), with `TRUST_LIMIT` (§17.6). */
export const READ_RULE_DESCRIPTION = `Read one rule by ref: its bundle, every version and every decision. ${TRUST_LIMIT}`;

/** `read_rule`: as `GET /v1/rules/:id`. */
export function registerReadRule(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "read_rule",
    {
      title: "Read rule",
      description: READ_RULE_DESCRIPTION,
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
