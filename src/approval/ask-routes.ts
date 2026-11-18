import { z } from "zod";
import { csrfPasses } from "../auth/csrf.js";
import { checkAccess, logAccess } from "../auth/scope-check.js";
import { ruleRef } from "../domain/ids.js";
import { ScopeName } from "../domain/schemas.js";
import { callerOf, type App, type RouteDeps } from "../http/app.js";
import { ApiError, readForm, validationFailed } from "../http/errors.js";
import { dismissAsk } from "../trust/asks.js";
import { askById, openAsks } from "./ask-queries.js";
import { asksHref, asksPage } from "./ask-views.js";
import { send, viewer } from "./routes.js";

const AsksQuery = z.object({ scope: ScopeName }).strict();
const AskId = z.string().regex(/^[1-9][0-9]{0,15}$/, "invalid ask id").transform(Number);
/** The scope names the scope file the ask id belongs to; ask ids count per scope file. */
const DismissForm = z.object({ scope: ScopeName }).strict();

type DismissOutcome = { status: 200; ref: string } | { status: 404 } | { status: 409 };

/** The asks page and the dismissal of one ask (architecture.md §17.6 "Approval channel", D445, E-008 V3a-2). */
export function registerAskPages(app: App, deps: RouteDeps): void {
  app.get("/approval/asks", (c) => {
    const caller = callerOf(c);
    const query = AsksQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope } = query.data;
    const access = checkAccess(caller, { operation: "list_proposals", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const asks = openAsks(db, at, deps.config.zone);
    logAccess([db], { caller, operation: "list_proposals", outcome: 200, crossScope: false, refs: [], at });
    return send(c, asksPage(viewer(caller, deps), scope, asks));
  });

  app.post("/approval/asks/:id/dismiss", async (c) => {
    const caller = callerOf(c);
    const id = AskId.safeParse(c.req.param("id"));
    if (!id.success) throw validationFailed(id.error);
    const { csrf, ...rest } = await readForm(c);
    const ok = csrfPasses({
      origin: c.req.header("origin"),
      secFetchSite: c.req.header("sec-fetch-site"),
      token: typeof csrf === "string" ? csrf : undefined,
      publicUrl: deps.config.public_url,
      secret: deps.auth.sessionSecret,
      identity: caller.credential.identity,
    });
    if (!ok) {
      deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
      throw new ApiError(403, "csrf-failed");
    }
    const form = DismissForm.safeParse(rest);
    if (!form.success) throw validationFailed(form.error);
    const { scope } = form.data;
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
