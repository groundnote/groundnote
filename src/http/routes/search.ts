import { checkAccess } from "../../auth/scope-check.js";
import { searchSettings } from "../../domain/rules.js";
import { SearchRequest } from "../../search/schemas.js";
import { search } from "../../search/search.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { readJson, validationFailed } from "../errors.js";

/** `POST /v1/search`; `search()` writes the `search_log` row of every scope itself. */
export function registerSearch(app: App, deps: RouteDeps): void {
  app.post("/v1/search", async (c) => {
    const caller = callerOf(c);
    const parsed = SearchRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const request = parsed.data;
    checkAccess(caller, { operation: "search", scopes: request.scopes, crossScope: request.cross_scope }, deps);
    const response = await search(
      { scopes: deps.scopes, settings: searchSettings(deps.config), stages: deps.stages, now: deps.now, log: deps.log, output: deps.memory.searchOutput },
      { grantId: caller.grant.id, kind: caller.grant.kind, channel: caller.channel },
      request,
    );
    return c.json(response, 200);
  });
}
