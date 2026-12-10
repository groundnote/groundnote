import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { agentEmailsOf } from "../../config/file.js";
import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { scopeOfRuleId } from "../../domain/ids.js";
import { checkDetails, ProposalFields, type ProposalInput } from "../../domain/proposal-schemas.js";
import type { ProposalCreated } from "../../domain/proposals.js";
import { intakeForSurface } from "../../domain/kinds/proposal-port.js";
import { searchSettings } from "../../domain/rules.js";
import { REMEDY } from "../../graph/errors.js";
import { Relation } from "../../domain/schemas.js";
import type { ToolContext } from "../context.js";
import { runTool, ToolError } from "../result.js";

/**
 * As `POST /v1/proposals`, with channel `mcp`: the policy intake classifies the proposal and adopts
 * it only when the scope's mode and the guardrails allow (docs/approval-modes.md §6).
 */
function proposeRule(ctx: ToolContext, request: ProposalInput): ProposalCreated {
  const { caller } = ctx;
  // Asked here, not only per POST: the calls of a batch spend this bucket one after the other.
  const waited = ctx.quoteRefusals.peek(caller.grant.id);
  if (waited > 0) {
    ctx.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "rate-limited" });
    throw new ToolError("rate-limited", { message: `Too many quotes were not found. Try again in ${String(waited)} s.`, remedy: "Copy quotes word for word from the source before you propose again." });
  }
  const referenced = request.supersedes === null ? [] : [scopeOfRuleId(request.supersedes) ?? request.scope];
  const access = checkAccess(caller, { operation: "propose", scopes: [request.scope, ...referenced], crossScope: false }, ctx);
  const db = access.dbs.get(request.scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const at = ctx.now();
  const result = db.transaction(() => {
    const outcome = intakeForSurface(
      db,
      request,
      ctx.memory.gated({
        channel: "mcp",
        grantId: caller.grant.id,
        rights: caller.grant.rights,
        now: at,
        publicUrl: ctx.config.public_url,
        search: searchSettings(ctx.config),
        approval: ctx.config.approval,
        feeders: ctx.config.feeders,
        agentEmails: agentEmailsOf(ctx.config),
        log: ctx.log,
        onQuoteNotFound: () => ctx.quoteRefusals.take(caller.grant.id),
        hold: ctx.memory.supportOn(request.scope),
      }),
      caller.grant.rights.includes("read"),
    );
    logAccess([db], {
      caller,
      operation: "propose",
      outcome: outcome.ok ? 201 : outcome.refusal === "validation-failed" ? 400 : 422,
      crossScope: false,
      refs: outcome.ok ? outcome.refs : [],
      at,
    });
    return outcome;
  })();
  if (!result.ok) {
    ctx.log.info("proposal-refused", { grant: caller.grant.id, scope: request.scope, code: result.refusal });
    if (result.refusal === "secret-detected") throw new ToolError(result.refusal);
    if (result.refusal === "redacted") throw new ToolError(result.refusal, { remedy: REMEDY.redacted });
    const { remedy, message, diagnosis } = result;
    throw new ToolError(result.refusal, {
      ...(remedy === undefined ? {} : { remedy }),
      ...(message === undefined ? {} : { message }),
      ...(diagnosis === undefined ? {} : { diagnosis }),
    });
  }
  ctx.scopes.recordWrite(request.scope);
  // After the commit: a held proposal is judged now, never before the answer (D133).
  void ctx.memory.kick(request.scope);
  return result.created;
}

/** The configured relation kinds as an enum, so the input schema lists the allowed values (D140). */
function kinds(ctx: ToolContext): z.ZodEnum<Record<string, string>> {
  const [first, ...rest] = ctx.config.graph.relation_kinds;
  if (first === undefined) throw new Error("graph.relation_kinds is empty");
  return z.enum([first, ...rest]);
}

export function registerProposeRule(server: McpServer, ctx: ToolContext): void {
  // One server per POST. Chained, because immediates set together run in one check phase with no I/O between them.
  let previous: Promise<unknown> = Promise.resolve();
  server.registerTool(
    "propose_rule",
    {
      title: "Propose rule",
      description:
        "Propose an entry with the quote that proves it: a rule or note, or a fact, resolution, commitment, question, trait or event with its details. The scope's approval mode decides what happens: " +
        "adoption auto means the policy adopted it without a person (it is valid and marked auto-adopted; say so " +
        "when you cite it), adoption review means it waits for a person on the approval page and reasons say why, " +
        "adoption discarded means a person's standing policy rejected it as a repeat (status rejected): do not file it again. " +
        "This tool cannot confirm. Asked to confirm, give the person the approval_url. possible_duplicates lists " +
        "rules that say nearly the same, with the reason; same_batch means you filed it yourself a moment ago, so do " +
        "not file it again. On quote-not-found follow remedy and diagnosis.",
      inputSchema: ProposalFields.extend({
        relations: z.array(Relation.extend({ kind: kinds(ctx) })).max(20),
      }).superRefine(checkDetails),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (request) => {
      // A probe can take 100 ms, and a batch must not hold the loop for all of its calls.
      const turn = previous.then(() => new Promise<void>((resolve) => {
        setImmediate(resolve);
      })).then(() => runTool(ctx.log, "propose_rule", () => proposeRule(ctx, request)));
      previous = turn;
      return turn;
    },
  );
}
