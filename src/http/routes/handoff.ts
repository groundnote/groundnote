import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { HandoffReport } from "../../contracts/connector.js";
import { parseRuleRef } from "../../domain/ids.js";
import type { EntryReadPort, HandoffPort } from "../../contracts/ports.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, readJson, validationFailed } from "../errors.js";

/**
 * `POST /v1/handoff/report`, right `handoff` (decision 1 of 2026-11-06): a foreign task writer says which
 * task it created, and the commitment leaves `GET /v1/open?handoff=pending`. Only a confirmed commitment
 * of the named scope can be reported; anything else is `404` without saying which part failed.
 */
export function handoffRoutes(handoff: HandoffPort, entries: EntryReadPort): (app: App, deps: Pick<RouteDeps, "scopes" | "log" | "now">) => void {
  return (app, deps) => {
    app.post("/v1/handoff/report", async (c) => {
      const caller = callerOf(c);
      const parsed = HandoffReport.safeParse(await readJson(c));
      if (!parsed.success) throw validationFailed(parsed.error);
      const report = parsed.data;
      const entryScope = parseRuleRef(report.entry)?.scope;
      if (entryScope === undefined) throw new ApiError(404, "not-found");
      const { dbs } = checkAccess(caller, { operation: "report_handoff", scopes: [report.scope, entryScope], crossScope: false }, deps);
      const entry = await entries.get(report.scope, report.entry);
      const known = entry !== null && !("redacted" in entry) && entry.line.kind === "commitment" && entry.line.origin !== "proposed";
      logAccess(dbs.values(), { caller, operation: "report_handoff", outcome: known ? 200 : 404, crossScope: false, refs: [report.entry], at: deps.now() });
      if (!known) throw new ApiError(404, "not-found");
      await handoff.report(report.scope, report.entry, { system: report.system, ref: report.external_ref });
      return c.json({ entry: report.entry, system: report.system, external_ref: report.external_ref }, 200);
    });
  };
}
