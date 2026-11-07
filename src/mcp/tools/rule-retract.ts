import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { parseRetract, retract, type Retracted } from "../../decision/policy/retract.js";
import { ruleRef } from "../../domain/ids.js";
import { searchSettings } from "../../domain/rules.js";
import { RuleRefInput } from "../../domain/schemas.js";
import type { ToolContext } from "../context.js";
import { runTool, ToolError } from "../result.js";
import { parseRef } from "./ref.js";

/** docs/approval-modes.md §8, verbatim. */
export const RULE_RETRACT_DESCRIPTION =
  "Retract a rule that the policy adopted automatically (its marking says auto-adopted). Give the version you " +
  "read and the person's reason. A rule that a person confirmed or reviewed answers not-auto-adopted; only a " +
  "person can revoke it on the approval page.";

/** The ref must name the version that was read (D85). */
const RetractInput = z
  .object({ ref: RuleRefInput.refine((ref) => ref.includes("@"), { message: "ref needs @<version>" }), reason: z.string().min(1).max(1000) })
  .strict();

function ruleRetract(ctx: ToolContext, input: z.infer<typeof RetractInput>): Retracted {
  const { id, scope, version } = parseRef(input.ref);
  const parsed = parseRetract({ version, reason: input.reason });
  if (!parsed.ok) throw new ToolError(parsed.error.code);
  const access = checkAccess(ctx.caller, { operation: "retract", scopes: [scope], crossScope: false }, ctx);
  const db = access.dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const at = ctx.now();
  const settings = searchSettings(ctx.config);
  const result = db.transaction(() => {
    const outcome = retract(db, id, parsed.request, {
      grantId: ctx.caller.grant.id,
      identity: ctx.caller.grant.kind === "person" ? ctx.caller.credential.identity : null,
      now: at,
      zone: settings.zone,
      lexical: settings.lexical,
    });
    logAccess([db], {
      caller: ctx.caller,
      operation: "retract",
      outcome: outcome.ok ? 200 : outcome.error.status,
      crossScope: false,
      refs: outcome.ok ? [outcome.retracted.ref] : [outcome.error.current ?? ruleRef(id)],
      at,
    });
    return outcome;
  })();
  if (!result.ok) {
    const { code, current, remedy } = result.error;
    throw new ToolError(code, { ...(current === undefined ? {} : { current }), ...(remedy === undefined ? {} : { remedy }) });
  }
  ctx.scopes.recordWrite(scope);
  return result.retracted;
}

/** `rule_retract`: as `POST /v1/rules/:id/retract`, channel `mcp` (person grants only). */
export function registerRuleRetract(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "rule_retract",
    {
      title: "Retract auto-adopted rule",
      description: RULE_RETRACT_DESCRIPTION,
      inputSchema: RetractInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (input) => runTool(ctx.log, "rule_retract", () => ruleRetract(ctx, input)),
  );
}
