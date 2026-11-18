import { z } from "zod";
import { checkAccess, logAccess } from "../auth/scope-check.js";
import { dayInZone, todayIn } from "../domain/time.js";
import { ScopeName } from "../domain/schemas.js";
import { callerOf } from "../http/route-context.js";
import type { App, RouteDeps } from "../http/app.js";
import { ApiError, validationFailed } from "../http/errors.js";
import { previewFor } from "../http/routes/redactions.js";
import { redactionView } from "../redaction/redact.js";
import { FollowUpBackup, RedactionTarget } from "../redaction/schemas.js";
import { redactionEntryPage, redactionPreviewPage, redactionResultPage } from "./redaction-views.js";
import { send, viewer } from "./routes.js";

/** An empty field of the entry form is the entry page again, not a wrong ref. */
const EntryQuery = z
  .object({ scope: ScopeName, target: z.preprocess((value) => (value === "" ? undefined : value), RedactionTarget.optional()) })
  .strict();
const ResultQuery = z.object({ backup: FollowUpBackup.optional() }).strict();
const TOMBSTONE_ID = /^([a-z][a-z0-9-]{1,39})-t\d{4,}$/;

/** The entry, preview and result pages of docs/redaction.md 5.2. */
export function registerRedactionPages(app: App, deps: RouteDeps): void {
  app.get("/approval/redact", (c) => {
    const caller = callerOf(c);
    const query = EntryQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope, target } = query.data;
    const access = checkAccess(caller, { operation: "preview_redaction", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const shown = viewer(caller, deps);
    if (target === undefined) {
      logAccess([db], { caller, operation: "preview_redaction", outcome: 200, crossScope: false, refs: [], at: deps.now() });
      return send(c, redactionEntryPage(shown, scope));
    }
    const page = previewFor(deps, caller, db, { scope, target });
    return send(c, redactionPreviewPage(shown, page.preview, page.content));
  });

  app.get("/approval/redactions/:id", (c) => {
    const caller = callerOf(c);
    const id = c.req.param("id");
    const scope = TOMBSTONE_ID.exec(id)?.[1];
    if (scope === undefined) throw new ApiError(400, "validation-failed", { message: "invalid tombstone id" });
    const query = ResultQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const access = checkAccess(caller, { operation: "preview_redaction", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const view = redactionView(
      { ops: deps.ops, retentionDays: deps.config.backup.retention_days, zoneDay: (instant) => dayInZone(new Date(instant), deps.config.zone), today: todayIn(deps.config.zone, at) },
      db,
      scope,
      id,
    );
    logAccess([db], { caller, operation: "preview_redaction", outcome: view === undefined ? 404 : 200, crossScope: false, refs: view === undefined ? [] : [id], at });
    if (view === undefined) throw new ApiError(404, "not-found");
    return send(c, redactionResultPage(viewer(caller, deps), scope, view, query.data.backup ?? null, deps.config.backup.kind === "litestream"));
  });
}
