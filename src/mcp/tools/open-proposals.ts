import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { MCP_ANSWER_MAX_CHARS } from "../../contracts/output.js";
import { listProposals, type ProposalSummary } from "../../domain/proposals.js";
import { ScopeName } from "../../domain/schemas.js";
import { largestFitting } from "../../search/compact.js";
import type { ToolContext } from "../context.js";
import { runTool, tooLarge } from "../result.js";
import { resultChars } from "./entity-knowledge.js";

const OpenProposalsInput = z.object({ scope: ScopeName }).strict();

export const OPEN_PROPOSALS_DESCRIPTION =
  "List the proposals of a scope that wait for a decision. Only a person decides, on the page behind " +
  "each approval_url; name that link when asked to confirm. A long queue lists its most recently created proposals; " +
  "`total` counts all, and `truncated.omitted` the older ones left out: find one of those with " +
  "`search_rules` and `include_proposals: true`.";

interface OpenProposalsAnswer extends Record<string, unknown> {
  scope: string;
  total: number;
  proposals: ProposalSummary[];
  truncated: { omitted: number } | null;
}

/**
 * The answer within `MCP_ANSWER_MAX_CHARS` (practice test P2): the most recently created proposals that fit, in
 * queue order, so an agent finds what it just filed; the older ones are counted, not sent.
 */
function fittedProposals(scope: string, all: readonly ProposalSummary[], size: (value: OpenProposalsAnswer) => number, maxChars: number = MCP_ANSWER_MAX_CHARS): OpenProposalsAnswer | null {
  const render = (keep: number): OpenProposalsAnswer => ({
    scope,
    total: all.length,
    proposals: all.slice(all.length - keep),
    truncated: keep === all.length ? null : { omitted: all.length - keep },
  });
  const fitted = largestFitting(0, all.length, render, (value) => size(value) <= maxChars);
  return fitted.fits ? fitted.value : null;
}

/** `open_proposals`: as `GET /v1/proposals`, each with its `approval_url`, within the MCP answer budget. */
export function registerOpenProposals(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "open_proposals",
    {
      title: "Open proposals",
      description: OPEN_PROPOSALS_DESCRIPTION,
      inputSchema: OpenProposalsInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ scope }) =>
      runTool(ctx.log, "open_proposals", () => {
        const access = checkAccess(ctx.caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, ctx);
        const db = access.dbs.get(scope);
        if (db === undefined) throw new Error("checked scope has no handle");
        const answer = fittedProposals(scope, listProposals(db, ctx.config.public_url), resultChars) ?? tooLarge();
        logAccess([db], {
          caller: ctx.caller,
          operation: "list_proposals",
          outcome: 200,
          crossScope: false,
          refs: answer.proposals.map((p) => p.ref),
          at: ctx.now(),
        });
        return answer;
      }),
  );
}
