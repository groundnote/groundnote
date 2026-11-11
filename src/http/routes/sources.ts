import type { Context } from "hono";
import { z } from "zod";
import { authorizeScopes, checkAccess, logAccess } from "../../auth/scope-check.js";
import type { SourceVersionListener } from "../../contracts/ports.js";
import { storeAndRefresh } from "../../decision/policy/source-refresh.js";
import { notifyStored } from "../../feeders/ingest.js";
import { searchSettings } from "../../domain/rules.js";
import { readOwnSource } from "../../domain/source-read.js";
import { checkSourceContent, checkSourceShape, MAIL_NO_TEXT, SOURCE_CONTROL_CHAR, SourceQuery, type SourceCheck, type SourceRequest } from "../../domain/source-schemas.js";
import { callerOf, SOURCES_BODY_LIMIT, type App, type AppEnv, type RouteDeps } from "../app.js";
import { BodyReads } from "../body-reads.js";
import { ApiError, parseJson, validationFailed } from "../errors.js";
import { declaredLength, readWithin } from "../event-reads.js";
import { OPEN_ANSWERS_RETRY_S } from "../open-answers.js";

/** One answer for every conflict (docs/feeders.md §6.1, cases 2, 6, 9): the reason goes to the process log only. */
export const SOURCE_CONFLICT_MESSAGE = "this source id cannot be stored again with this request";

export const SOURCES_PATH = "/v1/sources";
/** The time a body has to arrive; 10 MiB in it needs about 0.9 Mbit/s (architecture.md 6.2, D429). */
export const SOURCES_READ_TIMEOUT_MS = 90_000;
/**
 * Bodies at the full limit the instance reads and stores at once; a grant holds at most one of them, a third of the
 * budget, so only three grants together can fill it (architecture.md 6.2, D429). A parsed body holds up to 24 bytes of
 * heap per body byte, so the instance's budget stays under about 720 MiB of held heap.
 */
export const SOURCES_PER_INSTANCE = 3;

/** docs/feeders.md §6.1a: fixed texts and field paths, never a value. */
function refused(check: Exclude<SourceCheck, { ok: true }>): ApiError {
  if (check.code === "source-invalid") return validationFailed(check.error);
  if (check.code === SOURCE_CONTROL_CHAR) {
    return new ApiError(422, check.code, { message: "a text field holds a control character other than tab, CR or LF", issues: check.paths.map((path) => ({ path })) });
  }
  if (check.code === MAIL_NO_TEXT) return new ApiError(422, check.code, { message: "a mail needs text or an attachment with text" });
  return new ApiError(422, check.code, { message: "the source is over source_max_bytes or a segment is over segment_max_bytes" });
}

/** `reading`: refused while the body streams, so the rest of it must not be read as a next request. */
function sourceBusy(reading = false): ApiError {
  const seconds = Math.ceil(SOURCES_READ_TIMEOUT_MS / 1000);
  return new ApiError(
    503,
    "source-busy",
    { message: `Other sources are being stored. Try again in ${String(seconds)} s.`, retry_after_s: seconds },
    { "retry-after": String(seconds), ...(reading ? { connection: "close" } : {}) },
  );
}

/** The grant has `OPEN_ANSWERS_PER_GRANT` large answers it has not read yet (D432); no other grant's reads count. */
function answersOpen(): ApiError {
  return new ApiError(
    429,
    "answers-open",
    { message: `This grant has too many large answers it has not read yet. Try again in ${String(OPEN_ANSWERS_RETRY_S)} s.`, retry_after_s: OPEN_ANSWERS_RETRY_S },
    { "retry-after": String(OPEN_ANSWERS_RETRY_S) },
  );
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

/** Stores a body the route has read: its shape, the scope check, its content, then one transaction. */
async function storeSource(c: Context<AppEnv>, deps: RouteDeps, memory: SourcesMemory, refuseNewVersion: boolean, body: unknown): Promise<Response> {
  const caller = callerOf(c);
  const shaped = checkSourceShape(body, deps.config.limits);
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
      refuseNewVersion,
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
}

export function registerSources(app: App, deps: RouteDeps, memory: SourcesMemory = {}): void {
  const reads = new BodyReads(SOURCES_BODY_LIMIT, SOURCES_PER_INSTANCE * SOURCES_BODY_LIMIT);
  // Before a byte is read (architecture.md 6.2, D429): the right for the grant (403), a declared length over the limit
  // (413) and a place in the budget for it (503). A body without a declared length reserves each chunk before it is held
  // (503 while it is read). The route reads at most what it reserved within the time, and gives the place back once the
  // request is done.
  app.post(SOURCES_PATH, async (c) => {
    const caller = callerOf(c);
    // Scope-independent: the 403 depends on the grant's rights and the channel alone, never on a scope the body names.
    authorizeScopes(caller, { operation: "store_source", scopes: "grant", crossScope: true }, deps.log);
    const query = SourceStoreQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const declared = declaredLength(c.req.raw, SOURCES_BODY_LIMIT);
    const reservation = reads.admit(caller.grant.id, declared ?? 0);
    if (reservation === undefined) throw sourceBusy();
    const grow = (bytes: number): void => {
      if (!reservation.grow(bytes)) throw sourceBusy(true);
    };
    try {
      const raw = await readWithin(c.req.raw, declared ?? SOURCES_BODY_LIMIT, SOURCES_READ_TIMEOUT_MS, declared === undefined ? grow : undefined);
      return await storeSource(c, deps, memory, query.data.new_version === "refuse", parseJson(raw.toString("utf8")));
    } finally {
      reservation.release();
    }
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
    if (result.kind === "not-found") {
      logAccess([db], { caller, operation: "read_source", outcome: 404, crossScope: false, refs: [], at: deps.now() });
      throw new ApiError(404, "not-found");
    }
    const text = JSON.stringify(result.kind === "redacted" ? result.redacted : result.source);
    // A source of up to 10 MiB with its text: the grant's large answers that are not yet read are bounded (D432).
    if (!deps.openAnswers.hold(caller.grant.id, Buffer.byteLength(text), c.env)) throw answersOpen();
    logAccess([db], { caller, operation: "read_source", outcome: 200, crossScope: false, refs: [`source/${c.req.param("id")}`], at: deps.now() });
    return c.body(text, 200, { "content-type": "application/json" });
  });
}
