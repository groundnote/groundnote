import { z } from "zod";
import { agentEmailsOf } from "../../config/file.js";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { scopeOfRuleId } from "../../domain/ids.js";
import { SECRET_DETECTED_MESSAGE, type IntakeResult } from "../../decision/policy/intake.js";
import { ProposalRequest } from "../../domain/proposal-schemas.js";
import { unknownRelationKind } from "../../domain/relation-kinds.js";
import { listProposals } from "../../domain/proposals.js";
import { intakeForSurface } from "../../domain/kinds/proposal-port.js";
import { searchSettings } from "../../domain/rules.js";
import { ScopeName } from "../../domain/schemas.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, rateLimited, readJson, validationFailed } from "../errors.js";

const ProposalsQuery = z.object({ scope: ScopeName }).strict();

function refusalError(result: Extract<IntakeResult, { ok: false }>): ApiError {
  if (result.refusal === "secret-detected") return new ApiError(422, result.refusal, { message: SECRET_DETECTED_MESSAGE });
  if (result.refusal === "redacted") return new ApiError(409, "redacted");
  const { remedy, message, diagnosis } = result;
  const extra = { ...(remedy === undefined ? {} : { remedy }), ...(message === undefined ? {} : { message }), ...(diagnosis === undefined ? {} : { diagnosis }) };
  return new ApiError(result.refusal === "validation-failed" ? 400 : 422, result.refusal, extra);
}

export function registerProposals(app: App, deps: RouteDeps): void {
  app.post("/v1/proposals", async (c) => {
    const caller = callerOf(c);
    const parsed = ProposalRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const request = parsed.data;
    const unknownKind = unknownRelationKind(request.relations, deps.config.graph.relation_kinds);
    if (unknownKind !== undefined) throw new ApiError(400, "validation-failed", { message: unknownKind });
    const referenced = request.supersedes === null ? [] : [scopeOfRuleId(request.supersedes) ?? request.scope];
    const access = checkAccess(
      caller,
      { operation: "propose", scopes: [request.scope, ...referenced], crossScope: false },
      deps,
    );
    const db = access.dbs.get(request.scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const retryAfter = deps.quoteRefusals.peek(caller.grant.id) || deps.proposalProbes.take(caller.grant.id);
    if (retryAfter > 0) {
      deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "rate-limited" });
      throw rateLimited(retryAfter);
    }
    const at = deps.now();
    const result = db.transaction(() => {
      const outcome = intakeForSurface(
        db,
        request,
        deps.memory.gated({
          channel: "api",
          grantId: caller.grant.id,
          rights: caller.grant.rights,
          now: at,
          publicUrl: deps.config.public_url,
          search: searchSettings(deps.config),
          approval: deps.config.approval,
          feeders: deps.config.feeders,
          agentEmails: agentEmailsOf(deps.config),
          log: deps.log,
          onQuoteNotFound: () => deps.quoteRefusals.take(caller.grant.id),
          hold: deps.memory.supportOn(request.scope),
        }),
        caller.grant.rights.includes("read"),
      );
      logAccess([db], {
        caller,
        operation: "propose",
        outcome: outcome.ok ? 201 : outcome.refusal === "redacted" ? 409 : outcome.refusal === "validation-failed" ? 400 : 422,
        crossScope: false,
        refs: outcome.ok ? outcome.refs : [],
        at,
      });
      return outcome;
    })();
    if (!result.ok) {
      deps.log.info("proposal-refused", { grant: caller.grant.id, scope: request.scope, code: result.refusal });
      throw refusalError(result);
    }
    deps.scopes.recordWrite(request.scope);
    // After the commit: a held proposal is judged now, never before the answer (D133).
    void deps.memory.kick(request.scope);
    return c.json(result.created, 201);
  });

  app.get("/v1/proposals", (c) => {
    const caller = callerOf(c);
    const parsed = ProposalsQuery.safeParse(c.req.query());
    if (!parsed.success) throw validationFailed(parsed.error);
    const { scope } = parsed.data;
    const access = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const proposals = listProposals(db, deps.config.public_url);
    logAccess([db], {
      caller,
      operation: "list_proposals",
      outcome: 200,
      crossScope: false,
      refs: proposals.map((p) => p.ref),
      at: deps.now(),
    });
    return c.json({ scope, proposals });
  });
}
