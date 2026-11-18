import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { feedbackScopes, storeFeedback } from "../../search/feedback.js";
import { FeedbackRequest } from "../../search/schemas.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, readJson, validationFailed } from "../errors.js";

/**
 * `POST /v1/search/:search_id/feedback`. Refs from several scopes need no flag here: each scope
 * must have logged this search, which with one shared id only a cross-scope search did.
 */
export function registerFeedback(app: App, deps: RouteDeps): void {
  app.post("/v1/search/:search_id/feedback", async (c) => {
    const caller = callerOf(c);
    const parsed = FeedbackRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const request = parsed.data;
    const scopes = feedbackScopes(request);
    const access = checkAccess(caller, { operation: "feedback", scopes, crossScope: true }, deps);
    const result = storeFeedback(deps, caller.grant.id, c.req.param("search_id"), request);
    logAccess(access.dbs.values(), {
      caller,
      operation: "feedback",
      outcome: result.kind === "stored" ? 201 : 404,
      crossScope: access.scopes.length > 1,
      refs: [...request.bundles.map((b) => b.ref), ...request.missing],
      at: deps.now(),
    });
    if (result.kind === "not-found") throw new ApiError(404, "not-found");
    return c.json({ stored: result.stored }, 201);
  });
}
