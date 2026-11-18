import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ruleRef } from "../../domain/ids.js";
import { provenance } from "../../domain/provenance.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError } from "../errors.js";
import { parseReadInput } from "./rules.js";

export function registerProvenance(app: App, deps: RouteDeps): void {
  app.get("/v1/provenance/:id", (c) => {
    const caller = callerOf(c);
    const input = parseReadInput(c.req.param("id"), c.req.query());
    const access = checkAccess(caller, { operation: "provenance", scopes: [input.scope], crossScope: false }, deps);
    const result = provenance(deps, input);
    logAccess(access.dbs.values(), {
      caller,
      operation: "provenance",
      outcome: result.kind === "not-found" ? 404 : 200,
      crossScope: false,
      refs: [result.kind === "found" ? result.provenance.ref : ruleRef(input.id, input.version ?? undefined)],
      at: deps.now(),
    });
    if (result.kind === "not-found") throw new ApiError(404, "not-found");
    return c.json(result.kind === "redacted" ? result.redacted : result.provenance, 200);
  });
}
