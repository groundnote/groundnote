import { z } from "zod";
import { agentEmailsOf } from "../config/file.js";
import { checkAccess, logAccess } from "../auth/scope-check.js";
import type { QualityGatePort } from "../contracts/ports.js";
import { ruleRef } from "../domain/ids.js";
import { searchSettings } from "../domain/rules.js";
import { ScopeName } from "../domain/schemas.js";
import { callerOf } from "../http/route-context.js";
import type { App, RouteDeps } from "../http/app.js";
import { ApiError, validationFailed } from "../http/errors.js";
import { dismissAsk } from "../trust/asks.js";
import { weeklyList } from "../trust/weekly.js";
import { askById, openAsks } from "./ask-queries.js";
import { asksHref, asksPage } from "./ask-views.js";
import { readBody, requireCsrf } from "./identity.js";
import { send, viewer } from "./routes.js";

/** The dismissal of an ask: a decision path for the limit `decisions_per_minute` (`src/http/app.ts`). */
export const ASK_DISMISS_PATH = /^\/approval\/asks\/[^/]+\/dismiss$/;

/** The asks page, which reads the use counts and the weekly list: a read under `requests_per_minute` (S1 of the V4 security review). */
export const ASKS_PAGE_PATH = "/approval/asks";

const AsksQuery = z.object({ scope: ScopeName }).strict();
const AskId = z.string().regex(/^[1-9][0-9]{0,15}$/, "invalid ask id").transform(Number);

type DismissOutcome = { status: 200; ref: string } | { status: 404 } | { status: 409 };

/** The scope the ask id belongs to (ask ids count per scope file), given once. */
function scopeOf(fields: Record<string, string[]>): string {
  const given = fields.scope ?? [];
  if (given.length !== 1) throw new ApiError(400, "validation-failed", { message: "scope must be given once" });
  const scope = ScopeName.safeParse(given[0]);
  if (!scope.success) throw validationFailed(scope.error);
  return scope.data;
}

/** The asks page and the dismissal of one ask (architecture.md §17.6 "Approval channel", D445, E-008 V3a-2). */
/** `quality`: the nightly gate the follow-up classifies with, so the page promises no adoption a red gate holds (V9b R2). */
export function registerAskPages(app: App, deps: RouteDeps, quality?: QualityGatePort): void {
  app.get(ASKS_PAGE_PATH, (c) => {
    const caller = callerOf(c);
    const query = AsksQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope } = query.data;
    const access = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const asks = openAsks(db, scope, at, deps.config.zone, { approval: deps.config.approval, feeders: deps.config.feeders, search: searchSettings(deps.config), log: deps.log, ...(quality === undefined ? {} : { gate: quality }) });
    const weekly = weeklyList([{ scope, db }], at, deps.config.zone, deps.config.public_url, agentEmailsOf(deps.config));
    logAccess([db], { caller, operation: "list_proposals", outcome: 200, crossScope: false, refs: [], at });
    return send(c, asksPage(viewer(caller, deps), scope, asks, weekly));
  });

  app.post("/approval/asks/:id/dismiss", async (c) => {
    const caller = callerOf(c);
    const id = AskId.safeParse(c.req.param("id"));
    if (!id.success) throw validationFailed(id.error);
    const { fields, csrf } = await readBody(c, ["scope"]);
    requireCsrf(c, caller, csrf, deps);
    const scope = scopeOf(fields);
    const access = checkAccess(caller, { operation: "decide", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const outcome = db.transaction((): DismissOutcome => {
      const ask = askById(db, id.data);
      // An id of another scope file is unknown in this one: the same answer as an id nobody gave out.
      const result: DismissOutcome =
        ask === undefined
          ? { status: 404 }
          : dismissAsk(db, ask.id, caller.grant.id, at.toISOString())
            ? { status: 200, ref: ruleRef(ask.ruleId, ask.version) }
            : { status: 409 };
      logAccess([db], { caller, operation: "decide", outcome: result.status, crossScope: false, refs: result.status === 200 ? [result.ref] : [], at });
      return result;
    })();
    if (outcome.status === 404) throw new ApiError(404, "not-found");
    if (outcome.status === 409) throw new ApiError(409, "already-decided", { message: "This request was already closed." });
    deps.scopes.recordWrite(scope);
    return c.redirect(asksHref(scope), 303);
  });
}
