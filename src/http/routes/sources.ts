import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import type { SourceVersionListener } from "../../contracts/ports.js";
import { storeAndRefresh } from "../../decision/policy/source-refresh.js";
import { notifyStored } from "../../feeders/ingest.js";
import { searchSettings } from "../../domain/rules.js";
import { readOwnSource } from "../../domain/source-read.js";
import { checkSourceContent, checkSourceShape, MAIL_NO_TEXT, SOURCE_CONTROL_CHAR, SourceQuery, type SourceCheck, type SourceRequest } from "../../domain/source-schemas.js";
import { callerOf, type App, type RouteDeps } from "../app.js";
import { ApiError, readJson, validationFailed } from "../errors.js";

/** One answer for every conflict (docs/feeders.md §6.1, cases 2, 6, 9): the reason goes to the process log only. */
export const SOURCE_CONFLICT_MESSAGE = "this source id cannot be stored again with this request";

/** docs/feeders.md §6.1a: fixed texts and field paths, never a value. */
function refused(check: Exclude<SourceCheck, { ok: true }>): ApiError {
  if (check.code === "source-invalid") return validationFailed(check.error);
  if (check.code === SOURCE_CONTROL_CHAR) {
    return new ApiError(422, check.code, { message: "a text field holds a control character other than tab, CR or LF", issues: check.paths.map((path) => ({ path })) });
  }
  if (check.code === MAIL_NO_TEXT) return new ApiError(422, check.code, { message: "a mail needs text or an attachment with text" });
  return new ApiError(422, check.code, { message: "the source is over source_max_bytes or a segment is over segment_max_bytes" });
}

/** `new_version=refuse`: what `sources import` sends, so a file can only add a source or repeat one (docs/feeders.md §16.3). */
const SourceStoreQuery = z.object({ new_version: z.literal("refuse").optional() }).strict();

/** What package `sources` adds to this route; the integration passes it, and without it the route stays as in phase 1. */
export interface SourcesMemory {
  /** Package `extraction`'s: every new version stored here gets its job in the same transaction (docs/memory.md §2). */
  listener?: SourceVersionListener | undefined;
  /** Text of attachments named by a document store (`withPaperlessText`), filled before the store. */
  attachmentText?: ((request: SourceRequest, caller: { grant: string }) => Promise<SourceRequest>) | undefined;
}

/** The request with the store's text where it still fits the limits; otherwise as sent, never refused for it. The rule on content comes after. */
async function withAttachmentText(request: SourceRequest, grant: string, memory: SourcesMemory, limits: RouteDeps["config"]["limits"]): Promise<SourceRequest> {
  if (memory.attachmentText === undefined) return request;
  const enriched = checkSourceShape(await memory.attachmentText(request, { grant }), limits);
  return enriched.ok ? enriched.request : request;
}

export function registerSources(app: App, deps: RouteDeps, memory: SourcesMemory = {}): void {
  app.post("/v1/sources", async (c) => {
    const caller = callerOf(c);
    const query = SourceStoreQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const shaped = checkSourceShape(await readJson(c), deps.config.limits);
    if (!shaped.ok) throw refused(shaped);
    const access = checkAccess(caller, { operation: "store_source", scopes: [shaped.request.scope], crossScope: false }, deps);
    // After the access check: a caller without the right never makes Groundnote ask the document store.
    // Readable text is judged after it: an attachment's text may come from the store only.
    const checked = checkSourceContent(await withAttachmentText(shaped.request, caller.grant.id, memory, deps.config.limits));
    if (!checked.ok) throw refused(checked);
    const request = checked.request;
    const db = access.dbs.get(request.scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const result = db.transaction(() => {
      const outcome = storeAndRefresh(db, request, {
        feeder: caller.grant.id,
        now: at,
        search: searchSettings(deps.config),
        approval: deps.config.approval,
        log: deps.log,
        refuseNewVersion: query.data.new_version === "refuse",
        release: deps.memory.release,
      });
      notifyStored(memory.listener, db, { scope: request.scope, result: outcome, extract: true });
      logAccess([db], {
        caller,
        operation: "store_source",
        outcome: outcome.ok ? (outcome.stored.created ? 201 : 200) : 409,
        crossScope: false,
        refs: [`source/${request.source.id}`],
        at,
      });
      return outcome;
    })();
    if (!result.ok) {
      deps.log.warn("source-conflict", { grant: caller.grant.id, scope: request.scope, reason: result.conflict });
      throw new ApiError(409, "source-conflict", { message: SOURCE_CONFLICT_MESSAGE });
    }
    if (result.foreignCopy) deps.log.info("source-foreign-copy", { grant: caller.grant.id, scope: request.scope });
    if (result.refresh?.wroteVersions === true || result.passages) deps.scopes.recordWrite(request.scope);
    return c.json(result.stored, result.stored.created ? 201 : 200);
  });

  app.get("/v1/sources/:id", (c) => {
    const caller = callerOf(c);
    const parsed = SourceQuery.safeParse(c.req.query());
    if (!parsed.success) throw validationFailed(parsed.error);
    const { scope, include, version } = parsed.data;
    const access = checkAccess(caller, { operation: "read_source", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const result = readOwnSource(db, { id: c.req.param("id"), scope, feeder: caller.grant.id, include, version });
    const outcome = result.kind === "not-found" ? 404 : 200;
    const refs = result.kind === "not-found" ? [] : [`source/${c.req.param("id")}`];
    logAccess([db], { caller, operation: "read_source", outcome, crossScope: false, refs, at: deps.now() });
    if (result.kind === "not-found") throw new ApiError(404, "not-found");
    return c.json(result.kind === "redacted" ? result.redacted : result.source, 200);
  });
}
