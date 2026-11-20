import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { agentEmailsOf } from "../../config/file.js";
import { z } from "zod";
import { AccessError, checkAccess, logAccess } from "../../auth/scope-check.js";
import { ScopeName } from "../../config/scope-name.js";
import { searchSettings } from "../../domain/rules.js";
import { TRUST_LIMIT } from "../../trust/schemas.js";
import { weeklyList } from "../../trust/weekly.js";
import type { ToolContext } from "../context.js";
import { runTool } from "../result.js";

/** architecture.md §17.7, followed by `TRUST_LIMIT`. */
export const TRUST_WEEKLY_DESCRIPTION =
  "List the at most ten unconfirmed or disputed statements that were used most in the last seven days, with their " +
  "quote, source, how often and by how many accesses they were used, and whether an agent asked about them. The list " +
  "confirms nothing: show it to the person, who decides on the approval page or with rule_attest. " +
  TRUST_LIMIT;

/** `{scopes, cross_scope}` of §17.7, as `search_rules` takes them (5.2 steps 2 and 3). */
const WeeklyInput = z
  .object({ scopes: z.array(ScopeName).min(1).max(20), cross_scope: z.boolean().default(false) })
  .strict();

/** `trust_weekly` (§17.7, V4): right `read`, never served to an agent grant (not in `AGENT_OPERATIONS`). */
export function registerTrustWeekly(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "trust_weekly",
    {
      title: "Most used unconfirmed statements",
      description: TRUST_WEEKLY_DESCRIPTION,
      inputSchema: WeeklyInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) =>
      runTool(ctx.log, "trust_weekly", () => {
        // The list is the operator's: an agent application's person grant (D431) is refused like on `rule_attest` (S2).
        if (ctx.agentApplicationEmails.has(ctx.caller.credential.identity)) {
          ctx.log.warn("access-denied", { grant: ctx.caller.grant.id, channel: ctx.caller.channel, code: "channel-not-allowed" });
          throw new AccessError(403, "channel-not-allowed");
        }
        const access = checkAccess(ctx.caller, { operation: "trust_weekly", scopes: input.scopes, crossScope: input.cross_scope }, ctx);
        const at = ctx.now();
        const files = access.scopes.map((scope) => {
          const db = access.dbs.get(scope);
          if (db === undefined) throw new Error("checked scope has no handle");
          return { scope, db };
        });
        const list = weeklyList(files, at, searchSettings(ctx.config).zone, ctx.config.public_url, agentEmailsOf(ctx.config));
        // `trust_weekly` is no use operation (§17.7), so listing a statement never counts it.
        for (const { scope, db } of files) {
          logAccess([db], {
            caller: ctx.caller,
            operation: "trust_weekly",
            outcome: 200,
            crossScope: input.cross_scope,
            refs: list.items.filter((item) => item.scope === scope).map((item) => item.ref),
            at,
          });
        }
        return list;
      }),
  );
}
