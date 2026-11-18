import type { Context } from "hono";
import { registerIdentityPages } from "../../approval/identity.js";
import { structureErrorPage } from "../../approval/routes.js";
import { csrfPasses } from "../../auth/csrf.js";
import { checkAccess, logAccess, type Caller, type Operation } from "../../auth/scope-check.js";
import { isSealedScope } from "../../config/sealed.js";
import { RULE_ID } from "../../domain/ids.js";
import { capIssues } from "../../domain/schemas.js";
import type { Db } from "../../db/connection.js";
import { entityRef, scopeOfEntityId } from "../../graph/ids.js";
import { bulkConfirm, parseBulk } from "../../structure/bulk.js";
import { decideMoveRequest, parseMoveDecision, scopeOfRequest } from "../../structure/move-requests.js";
import { parseArchive, parseReview, structureError, targetOf, type StructureError } from "../../structure/request.js";
import { archiveEntity, reviewStructure, type StructureContext, type StructureResult } from "../../structure/review.js";
import { callerOf } from "../route-context.js";
import type { App, AppEnv, RouteDeps } from "../app.js";
import { ApiError, readForm, readJson } from "../errors.js";

/*
 * The structure review path (docs/graph.md §10, §12): `POST /v1/reviews` and
 * `POST /v1/entities/:id/archive`. Both belong to the approval channel (persons only, `decide`),
 * need the CSRF token and the same origin, and accept JSON or an approval form.
 */

const CSRF_FIELD = "csrf";
/** Form-only: the rule page a `concerns` review was sent from; nothing else is accepted (no open redirect). */
const NEXT_FIELD = "next";
const RULE_PAGE = /^\/approval\/rules\/([^/?#]+)$/;

interface Body {
  body: unknown;
  csrf: string | undefined;
  form: boolean;
  next: string | undefined;
}

/** Form fields → JSON shape: `version` as a number, `cascade` as a boolean, empty values left out. */
export function formToBody(fields: Readonly<Record<string, string | File | (string | File)[]>>): {
  body: Record<string, unknown>;
  csrf: string | undefined;
  next: string | undefined;
} {
  const body: Record<string, unknown> = {};
  let csrf: string | undefined;
  let next: string | undefined;
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== "string") throw new ApiError(400, "validation-failed", { message: `${name} must be one text value` });
    if (name === CSRF_FIELD) {
      csrf = value;
      continue;
    }
    if (name === NEXT_FIELD) {
      const rule = RULE_PAGE.exec(value)?.[1];
      if (rule === undefined || !RULE_ID.test(rule)) throw new ApiError(400, "validation-failed", { message: "next must be a rule page" });
      next = value;
      continue;
    }
    if (value.length === 0) continue;
    if (name === "version" || name === "subtree_size") body[name] = /^\d+$/.test(value) ? Number(value) : value;
    else if (name === "cascade") body[name] = value === "true" ? true : value === "false" ? false : value;
    else body[name] = value;
  }
  return { body, csrf, next };
}

async function readBody(c: Context<AppEnv>): Promise<Body> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/json") return { body: await readJson(c), csrf: c.req.header(CSRF_FIELD), form: false, next: undefined };
  if (type === "application/x-www-form-urlencoded" || type === "multipart/form-data") {
    const { body, csrf, next } = formToBody(await readForm(c, { all: true }));
    return { body, csrf: csrf ?? c.req.header(CSRF_FIELD), form: true, next };
  }
  throw new ApiError(400, "validation-failed", { message: "body must be JSON or a form" });
}

function requireCsrf(c: Context<AppEnv>, caller: Caller, csrf: string | undefined, deps: RouteDeps): void {
  const ok = csrfPasses({
    origin: c.req.header("origin"),
    secFetchSite: c.req.header("sec-fetch-site"),
    token: csrf,
    publicUrl: deps.config.public_url,
    secret: deps.auth.sessionSecret,
    identity: caller.credential.identity,
  });
  if (ok) return;
  deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
  throw new ApiError(403, "csrf-failed");
}

function errorBody(error: StructureError): Record<string, unknown> {
  return {
    error: error.code,
    remedy: error.remedy,
    ...(error.current === undefined ? {} : { current: error.current }),
    ...(error.message === undefined ? {} : { message: error.message }),
    ...capIssues(error.issues === undefined ? {} : { issues: error.issues }),
  };
}

function refuse(c: Context<AppEnv>, error: StructureError, form: boolean, deps: RouteDeps): Response | Promise<Response> {
  if (form) return structureErrorPage(c, error, deps);
  return c.json(errorBody(error), error.status);
}

function context(caller: Caller, scope: string, deps: RouteDeps): StructureContext {
  return {
    scope,
    grantId: caller.grant.id,
    identity: caller.credential.identity,
    now: deps.now(),
    zone: deps.config.zone,
    maxDepth: deps.config.graph.max_depth,
    approval: deps.config.approval,
    sealedScope: isSealedScope(deps.config.sealed, scope),
    log: deps.log,
  };
}

/** Scope check, then the write and its `search_log` row in one transaction. */
function run<T extends { refs?: string[]; archived?: string[] }>(
  caller: Caller,
  operation: Operation,
  scope: string,
  deps: RouteDeps,
  write: (db: Db, ctx: StructureContext) => StructureResult<T>,
  failedRef: string,
): StructureResult<T> {
  const access = checkAccess(caller, { operation, scopes: [scope], crossScope: false }, deps);
  const db = access.dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const ctx = context(caller, scope, deps);
  const result = db.transaction(() => {
    const outcome = write(db, ctx);
    logAccess([db], {
      caller,
      operation,
      outcome: outcome.ok ? 200 : outcome.error.status,
      crossScope: false,
      refs: outcome.ok ? (outcome.value.refs ?? outcome.value.archived ?? []) : [outcome.error.current ?? failedRef],
      at: ctx.now,
    });
    return outcome;
  })();
  if (result.ok) deps.scopes.recordWrite(scope);
  return result;
}

const doneUrl = (scope: string, done: string): string => `/approval/structure?scope=${encodeURIComponent(scope)}&done=${done}`;

const BULK_FIELD = "target";

/** Bulk body: a form repeats `target`; JSON names `targets` (docs/structure-adoption.md §9). */
async function readBulk(c: Context<AppEnv>): Promise<{ targets: readonly string[]; csrf: string | undefined; form: boolean } | null> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/json") {
    const body = await readJson(c);
    if (typeof body !== "object" || body === null) return null;
    const list = (body as { targets?: unknown }).targets;
    const strict = Object.keys(body).length === 1 && Array.isArray(list) && list.every((t) => typeof t === "string");
    return strict ? { targets: list, csrf: c.req.header(CSRF_FIELD), form: false } : null;
  }
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") return null;
  const fields = await readForm(c, { all: true });
  const raw = fields[BULK_FIELD];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  const csrf = fields[CSRF_FIELD];
  if (list.some((t) => typeof t !== "string") || Object.keys(fields).some((k) => k !== BULK_FIELD && k !== CSRF_FIELD)) return null;
  return { targets: list as string[], csrf: typeof csrf === "string" ? csrf : c.req.header(CSRF_FIELD), form: true };
}

export function registerStructure(app: App, deps: RouteDeps): void {
  registerIdentityPages(app, deps);
  app.post("/v1/reviews", async (c) => {
    const caller = callerOf(c);
    const { body, csrf, form, next } = await readBody(c);
    requireCsrf(c, caller, csrf, deps);
    const parsed = parseReview(body);
    if (!parsed.ok) return refuse(c, parsed.error, form, deps);
    const target = targetOf(parsed.request.target);
    if (target === null) return refuse(c, structureError("validation-failed", { message: "invalid target" }), form, deps);
    const result = run(caller, "review_structure", target.scope, deps, (db, ctx) => reviewStructure(db, target, parsed.request, ctx, "single"), parsed.request.target);
    if (!result.ok) return refuse(c, result.error, form, deps);
    if (form && next !== undefined && target.kind === "link") return c.redirect(`${next}?linked=${parsed.request.verdict}#concerns`, 303);
    if (form) return c.redirect(doneUrl(target.scope, parsed.request.verdict), 303);
    const { review, target: reviewed, status } = result.value;
    return c.json({ review, target: reviewed, status }, 200);
  });

  app.post("/v1/reviews/bulk", async (c) => {
    const caller = callerOf(c);
    const body = await readBulk(c);
    if (body === null) throw new ApiError(400, "validation-failed", { message: "body must name targets as JSON or a form" });
    const { targets, csrf, form } = body;
    requireCsrf(c, caller, csrf, deps);
    const parsed = parseBulk({ targets });
    if (!parsed.ok) return refuse(c, parsed.error, form, deps);
    const result = run(caller, "review_structure", parsed.scope, deps, (db, ctx) => bulkConfirm(db, parsed.targets, ctx), "bulk");
    if (!result.ok) return refuse(c, result.error, form, deps);
    if (form) return c.redirect(`${doneUrl(parsed.scope, "bulk")}&n=${String(result.value.confirmed)}`, 303);
    return c.json({ confirmed: result.value.confirmed }, 200);
  });

  app.post("/v1/move-requests/:id/decision", async (c) => {
    const caller = callerOf(c);
    const id = c.req.param("id");
    const scope = scopeOfRequest(id);
    if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid request id" });
    const { body, csrf, form } = await readBody(c);
    requireCsrf(c, caller, csrf, deps);
    const parsed = parseMoveDecision(body);
    if (!parsed.ok) return refuse(c, parsed.error, form, deps);
    const result = run(caller, "review_structure", scope, deps, (db, ctx) => decideMoveRequest(db, id, parsed.request, ctx), id);
    if (!result.ok) return refuse(c, result.error, form, deps);
    if (form) return c.redirect(doneUrl(scope, result.value.status === "applied" ? "apply" : "decline"), 303);
    return c.json({ request: result.value.request, status: result.value.status }, 200);
  });

  app.post("/v1/entities/:id/archive", async (c) => {
    const caller = callerOf(c);
    const id = c.req.param("id");
    const scope = scopeOfEntityId(id);
    if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid entity id" });
    const { body, csrf, form } = await readBody(c);
    requireCsrf(c, caller, csrf, deps);
    const parsed = parseArchive(body);
    if (!parsed.ok) return refuse(c, parsed.error, form, deps);
    const result = run(caller, "archive_entity", scope, deps, (db, ctx) => archiveEntity(db, id, parsed.request, ctx), entityRef(id));
    if (!result.ok) return refuse(c, result.error, form, deps);
    if (form) return c.redirect(doneUrl(scope, "archive"), 303);
    return c.json(result.value, 200);
  });
}
