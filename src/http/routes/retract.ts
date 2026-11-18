import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { parseRetract, retract, type RetractError } from "../../decision/policy/retract.js";
import { RULE_ID, ruleRef, scopeOfRuleId } from "../../domain/ids.js";
import { searchSettings } from "../../domain/rules.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, readJson, type ErrorExtra } from "../errors.js";

function apiError(error: RetractError): ApiError {
  const extra: ErrorExtra = {
    ...(error.current === undefined ? {} : { current: error.current }),
    ...(error.remedy === undefined ? {} : { remedy: error.remedy }),
    ...(error.issues === undefined ? {} : { issues: error.issues }),
    ...(error.message === undefined ? {} : { message: error.message }),
  };
  return new ApiError(error.status, error.code, extra);
}

/** `POST /v1/rules/:id/retract` (api, right `propose`; docs/approval-modes.md §8). */
export function registerRetract(app: App, deps: RouteDeps): void {
  app.post("/v1/rules/:id/retract", async (c) => {
    const caller = callerOf(c);
    const id = c.req.param("id");
    const scope = RULE_ID.test(id) ? scopeOfRuleId(id) : null;
    if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid rule id" });

    const parsed = parseRetract(await readJson(c));
    if (!parsed.ok) throw apiError(parsed.error);
    const access = checkAccess(caller, { operation: "retract", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");

    const at = deps.now();
    const settings = searchSettings(deps.config);
    const result = db.transaction(() => {
      const outcome = retract(db, id, parsed.request, {
        grantId: caller.grant.id,
        identity: caller.grant.kind === "person" ? caller.credential.identity : null,
        now: at,
        zone: settings.zone,
        lexical: settings.lexical,
      });
      logAccess([db], {
        caller,
        operation: "retract",
        outcome: outcome.ok ? 200 : outcome.error.status,
        crossScope: false,
        refs: outcome.ok ? [outcome.retracted.ref] : [outcome.error.current ?? ruleRef(id)],
        at,
      });
      return outcome;
    })();
    if (!result.ok) throw apiError(result.error);
    deps.scopes.recordWrite(scope);
    return c.json(result.retracted, 200);
  });
}
