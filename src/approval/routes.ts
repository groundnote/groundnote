import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import { z } from "zod";
import { csrfPasses, csrfToken } from "../auth/csrf.js";
import { secretsEqual } from "../auth/digest.js";
import { authorizeScopes, checkAccess, logAccess, type Caller } from "../auth/scope-check.js";
import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError } from "../db/scope-store.js";
import { SESSION_LIFETIME_S, signSession } from "../auth/session.js";
import { ruleRef, scopeOfRuleId, sourceRef } from "../domain/ids.js";
import { tombstoneOf } from "../domain/redacted.js";
import { searchSettings } from "../domain/rules.js";
import { BULK_DECISION_PATH, BULK_MAX_RULES, BULK_REVOKE_PATH, rejectableException, VersionedRule } from "../decision/bulk.js";
import { todayIn } from "../domain/time.js";
import { capIssues, Day, RuleId, ScopeName } from "../domain/schemas.js";
import { isSealedScope } from "../config/sealed.js";
import { scopeOfEntityId } from "../graph/ids.js";
import { groupBySource, openMoveRequests, pendingConcerns, pendingStructure, structureSummary } from "../structure/pending.js";
import type { StructureError } from "../structure/request.js";
import type { AuthSettings } from "../auth/credentials.js";
import { callerOf } from "../http/route-context.js";
import type { App, AppEnv, RouteDeps } from "../http/app.js";
import { ApiError, readForm, toErrorResponse, validationFailed, rateLimited } from "../http/errors.js";
import { clientAddress, RateLimiter } from "../http/rate-limit.js";
import { asksOfRule, openAskCount } from "./ask-queries.js";
import { askedSection, asksNotice } from "./ask-views.js";
import { autoData, autoStructure, bulkRevocation, defaultSince, exceptionsData, scopeCounts } from "./policy-queries.js";
import { autoPage, bulkRevokePage, classificationSection, exceptionsPage, scopePolicy, selectionAgain, standsAuto, type BulkSelection } from "./policy-views.js";
import { decidedKind, openProposals, pageRefs, rejectedProposals, rulePage } from "./queries.js";
import { REDACTION_ERROR_TEXT, redactEntryLink, redactedRulePage, redactLink } from "./redaction-views.js";
import { STYLESHEET } from "./style.js";
import { concernsSection, structureHref, structurePage, structureSection } from "./structure-views.js";
import { NOTHING_SEALED, readSealedListing } from "./sealed-listing.js";
import { errorPage, loginPage, proposalsPage, rejectedPage, rulePageView, type Done, type Html, type RuleGroup, type Viewer } from "./views.js";

/** Section 5.3: no script, no foreign origin, no framing. */
export const PAGE_CSP =
  "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const DECISION_PATH = /^\/v1\/rules\/([^/]+)\/decision$/;
/** The structure review path (docs/graph.md §10): approval channel although under `/v1/`. */
export const STRUCTURE_PATH = /^\/v1\/(?:reviews(?:\/bulk)?|move-requests\/[^/]+\/decision|entities\/([^/]+)\/archive)$/;
export { BULK_DECISION_PATH, BULK_REVOKE_PATH };
/** Endgültig löschen (docs/redaction.md 5.2): approval channel although under `/v1/`. */
export const REDACTIONS_PATH = /^\/v1\/redactions(?:\/preview)?$/;

function secure(c: Context<AppEnv>): void {
  c.header("Content-Security-Policy", PAGE_CSP);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("Cache-Control", "no-store");
}

export function send(c: Context<AppEnv>, page: Html, status: 200 | 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503 = 200): Response | Promise<Response> {
  secure(c);
  return c.html(page, status);
}

function isFormRequest(c: Context<AppEnv>): boolean {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  return type === "application/x-www-form-urlencoded" || type === "multipart/form-data";
}

/**
 * Whether an error on this request is shown as an HTML page: every approval page, and a decision
 * sent by an approval form. A JSON decision request keeps its `ErrorBody`.
 */
export function wantsApprovalHtml(c: Context<AppEnv>): boolean {
  const path = c.req.path;
  if (path === "/approval" || path.startsWith("/approval/")) return true;
  return (DECISION_PATH.test(path) || path === BULK_DECISION_PATH || path === BULK_REVOKE_PATH || STRUCTURE_PATH.test(path) || path === "/v1/redactions") && isFormRequest(c);
}

const ErrorJson = z.object({
  error: z.string(),
  message: z.string().optional(),
  current: z.string().optional(),
  issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])).optional(), message: z.string() })).optional(),
});

const PAGE_STATUSES = [400, 401, 403, 404, 409, 413, 422, 429, 500, 503] as const;
type PageStatus = (typeof PAGE_STATUSES)[number];

function pageStatus(status: number): PageStatus {
  return PAGE_STATUSES.find((s) => s === status) ?? 500;
}

/**
 * The HTML form of an error. The status, code and details come from `toErrorResponse`, so the
 * page and the JSON API never disagree about what went wrong.
 */
export async function approvalErrorPage(c: Context<AppEnv>, error: unknown, deps: RouteDeps): Promise<Response> {
  const json = toErrorResponse(error, deps.errors);
  const parsed = ErrorJson.parse(await json.json());
  // Keep what the error response carries besides its body, such as the Bearer challenge on a 401.
  json.headers.forEach((value, name) => {
    if (name !== "content-type" && name !== "content-length") c.header(name, value);
  });
  const auto = await autoWays(c, json.status, deps);
  return renderError(c, { status: json.status, code: parsed.error, message: parsed.message, current: parsed.current, issues: parsed.issues ?? [] }, deps, auto);
}

/** A refused structure review sent by an approval form, as a page (same codes as the JSON body). */
export function structureErrorPage(c: Context<AppEnv>, error: StructureError, deps: RouteDeps): Response | Promise<Response> {
  const issues = ErrorJson.shape.issues.parse(capIssues({ issues: error.issues }).issues) ?? [];
  return renderError(c, { status: error.status, code: error.code, message: error.message, current: error.current, issues }, deps);
}

function backLink(path: string, current: string | undefined, autoScope: string | null): { href: string; text: string } {
  if (autoScope !== null) return { href: `/approval/auto?scope=${encodeURIComponent(autoScope)}`, text: "Back to the auto-adopted rules" };
  const bulkScope = path === BULK_DECISION_PATH ? scopeOfRuleId(/^rule\/([^@]+)/.exec(current ?? "")?.[1] ?? "") : null;
  if (bulkScope !== null) return { href: `/approval/exceptions?scope=${encodeURIComponent(bulkScope)}`, text: "Back to the exceptions" };
  const decided = DECISION_PATH.exec(path)?.[1];
  if (decided !== undefined) return { href: `/approval/rules/${encodeURIComponent(decided)}`, text: "Back to the rule" };
  if (STRUCTURE_PATH.test(path)) {
    const id = STRUCTURE_PATH.exec(path)?.[1] ?? /^entity\/([^@]+)/.exec(current ?? "")?.[1];
    const scope = id === undefined ? null : scopeOfEntityId(id);
    if (scope !== null) return { href: structureHref(scope), text: "Back to structure changes" };
  }
  return { href: "/approval", text: "Back to open proposals" };
}

interface ErrorFields {
  status: number;
  code: string;
  message: string | undefined;
  current: string | undefined;
  issues: z.infer<typeof ErrorJson>["issues"] & object;
}

function renderError(c: Context<AppEnv>, error: ErrorFields, deps: RouteDeps, auto: { scope: string | null; again: Html | undefined } = { scope: null, again: undefined }): Response | Promise<Response> {
  const signIn = error.status !== 401 ? null : deps.auth.mode === "dev-token" ? "dev-login" : "access";
  const redaction = /^\/approval\/redact(?:ions\/[^/]+)?$|^\/v1\/redactions$/.test(c.req.path) ? REDACTION_ERROR_TEXT[error.code] : undefined;
  return send(
    c,
    errorPage({
      text: redaction,
      status: error.status,
      code: error.code,
      message: error.message,
      current: error.current,
      issues: error.issues.map((i) => ({ path: (i.path ?? []).join("."), message: i.message })),
      back: backLink(c.req.path, error.current, auto.scope),
      again: auto.again,
      signIn,
    }),
    pageStatus(error.status),
  );
}

export function viewer(caller: Caller, deps: RouteDeps): Viewer {
  return {
    identity: caller.credential.identity,
    csrf: csrfToken(deps.auth.sessionSecret, caller.credential.identity),
    canSignOut: deps.auth.mode === "dev-token",
    canRedact: (scope) => caller.grant.rights.includes("redact") && caller.grant.scopes.includes(scope),
    zone: deps.config.zone,
    today: todayIn(deps.config.zone, deps.now()),
    grantLabel: (id) => grantLabel(deps, id),
  };
}

/** A bearer grant's identity is a token hash and is never shown; its label is. */
function grantLabel(deps: RouteDeps, id: string): string {
  // docs/feeders.md F2: a feeder is no grant, and a source correction can leave a proposed link in its name.
  if (id.startsWith("feeder:")) return `the feeder “${id.slice("feeder:".length)}”`;
  const grant = deps.ops.getGrant(id);
  if (grant === undefined) throw new Error(`grant ${id} is unknown`);
  if (grant.kind === "person") return grant.identity;
  const name = grant.label ?? (grant.auth === "access-service" || grant.auth === "access-agent" ? grant.identity : null);
  if (grant.kind === "agent") return name === null ? "an agent token" : `the agent “${name}”`;
  return name === null ? "a service token" : `the service “${name}”`;
}

const RejectedQuery = z.object({ scope: ScopeName }).strict();
/** `revoked` (D478): a version the bulk revoke wrote, `<id>@<n>`; the notice itself is rendered from the stored decisions. */
const AutoQuery = z.object({ scope: ScopeName, since: Day.optional(), revoked: VersionedRule.optional() }).strict();
/**
 * The steps of the bulk revoke (D478): a form, since 200 rules do not fit the request line and headers of a GET.
 * `step=select` goes back to the list with the selection. More than one call takes is answered on the list.
 */
const AutoPicks = z
  .object({ scope: ScopeName, since: Day, rule: z.array(VersionedRule), reason: z.string().max(1000).default(""), step: z.literal("select").optional() })
  .strict();

function selectionOf(picks: z.infer<typeof AutoPicks>): BulkSelection {
  return { scope: picks.scope, since: picks.since, picked: [...new Set(picks.rule.map((r) => `${r.id}@${String(r.version)}`))], reason: picks.reason };
}

/** The form of a refused step of the bulk revoke, read again for its error page; null where it cannot be read. */
async function refusedForm(c: Context<AppEnv>): Promise<Record<string, unknown> | null> {
  try {
    return await readForm(c, { all: true });
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

/**
 * Where an error of `/approval/auto` and its bulk revoke leads: to the list of the scope it named, and for a refused
 * bulk revoke also to its second step. Only where the route's CSRF check passed, so that a form of another site is
 * never answered with one that carries the person's token.
 */
async function autoWays(c: Context<AppEnv>, status: number, deps: RouteDeps): Promise<{ scope: string | null; again: Html | undefined }> {
  const none = { scope: null, again: undefined };
  if ((status !== 400 && status !== 409) || (c.req.path !== "/approval/auto" && c.req.path !== BULK_REVOKE_PATH)) return none;
  const form = c.req.method === "POST" ? await refusedForm(c) : { scope: c.req.query("scope") };
  if (form === null) return none;
  const scope = ScopeName.safeParse(form.scope);
  if (!scope.success) return none;
  const refused = c.req.path === BULK_REVOKE_PATH && c.get("csrfPassed") === true;
  const picks = refused ? AutoPicks.safeParse({ scope: form.scope, since: form.since, rule: [form.rule ?? []].flat(), reason: form.reason }) : null;
  return { scope: scope.data, again: picks?.success === true ? selectionAgain(viewer(callerOf(c), deps), selectionOf(picks.data)) : undefined };
}
const StructureQuery = z
  .object({
    scope: ScopeName,
    done: z.enum(["confirm", "revert", "reject", "archive", "bulk", "apply", "decline"]).optional(),
    n: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();
/** `?done=<decision>` after a form decision; the notice itself is rendered from stored state. */
const RuleQuery = z
  .object({
    done: z.enum(["confirm", "reject", "revoke", "review"]).optional(),
    linked: z.enum(["confirm", "reject"]).optional(),
    /** "Confirm, next" and "Reject, next" (D394): a group of the exceptions page, and the rule decided just before. */
    group: z
      .string()
      .transform((g, ctx) => rejectableException(g) ?? (ctx.addIssue({ code: "custom", message: "not an exception group" }), z.NEVER))
      .optional(),
    decided: RuleId.optional(),
  })
  .strict();

/** The group the rule page goes on in (D394); the rule named in `decided` gets its notice only if stored state confirms it. */
function ruleGroup(db: Db, query: z.infer<typeof RuleQuery>): RuleGroup | null {
  if (query.group === undefined) return null;
  const kind = query.decided === undefined ? null : decidedKind(db, query.decided);
  return { exception: query.group, decided: query.decided === undefined || kind === null ? null : { id: query.decided, kind } };
}

function registerSession(app: App, deps: RouteDeps): void {
  /** Section 5.3: the login and logout routes exist only in dev-token mode. */
  const devAuth = (): Extract<AuthSettings, { mode: "dev-token" }> => {
    if (deps.auth.mode !== "dev-token") throw new ApiError(404, "not-found");
    return deps.auth;
  };
  const https = new URL(deps.config.public_url).protocol === "https:";
  const loginAttempts = new RateLimiter(deps.config.limits.login_attempts_per_minute, deps.now);

  app.get("/approval/login", (c) => {
    devAuth();
    return send(c, loginPage(false));
  });

  app.post("/approval/login", async (c) => {
    const dev = devAuth();
    const address = clientAddress({ env: c.env, header: (name) => c.req.header(name) }, deps.config.limits.trusted_proxy);
    const retryAfter = loginAttempts.take(address);
    if (retryAfter > 0) {
      deps.log.warn("access-denied", { grant: null, channel: "approval", code: "rate-limited" });
      throw rateLimited(retryAfter);
    }
    const fields = await readForm(c);
    const token = fields.token;
    if (typeof token !== "string" || !secretsEqual(token, dev.approvalToken)) {
      deps.log.warn("access-denied", { grant: null, channel: "approval", code: "unauthorized" });
      return send(c, loginPage(true), 401);
    }
    setCookie(c, dev.sessionCookie, signSession(dev.identity, dev.sessionSecret, deps.now()), {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      secure: https,
      maxAge: SESSION_LIFETIME_S,
    });
    secure(c);
    return c.redirect("/approval", 303);
  });

  app.post("/approval/logout", async (c) => {
    const dev = devAuth();
    const fields = await readForm(c);
    requireFormCsrf(c, deps, fields.csrf);
    deleteCookie(c, dev.sessionCookie, { path: "/", secure: https });
    secure(c);
    return c.redirect("/approval/login", 303);
  });
}

/** `/approval/auto`: the list, or for a selection of the bulk revoke (D478) its second step, unless it goes back. */
function sendAuto(c: Context<AppEnv>, deps: RouteDeps, query: z.infer<typeof AutoQuery>, selection: BulkSelection | null = null, change = false): Response | Promise<Response> {
  const caller = callerOf(c);
  const { scope } = query;
  const access = checkAccess(caller, { operation: "list_auto", scopes: [scope], crossScope: false }, deps);
  const db = access.dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const at = deps.now();
  const data = autoData(db, query.since ?? defaultSince(deps.config.zone, at), deps.config.zone);
  const structure = autoStructure(db, data.since, deps.config.zone);
  const revoked = query.revoked === undefined ? null : bulkRevocation(db, query.revoked, caller.grant.id);
  const count = selection?.picked.length ?? 0;
  const refused = selection !== null && !change && (count === 0 || count > BULK_MAX_RULES);
  const status = refused ? 400 : 200;
  logAccess([db], { caller, operation: "list_auto", outcome: status, crossScope: false, refs: [], at });
  if (selection !== null && !change && !refused) return send(c, bulkRevokePage(viewer(caller, deps), data, selection));
  return send(c, autoPage(viewer(caller, deps), scope, data, structure, { selection, refused, revoked }), status);
}

/** CSRF of a form this module reads itself: the token field, same origin, the caller's own identity. */
function requireFormCsrf(c: Context<AppEnv>, deps: RouteDeps, token: unknown): void {
  const caller = callerOf(c);
  const ok = csrfPasses({
    origin: c.req.header("origin"),
    secFetchSite: c.req.header("sec-fetch-site"),
    token: typeof token === "string" ? token : undefined,
    publicUrl: deps.config.public_url,
    secret: deps.auth.sessionSecret,
    identity: caller.credential.identity,
  });
  if (ok) return;
  deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
  throw new ApiError(403, "csrf-failed");
}

function registerPages(app: App, deps: RouteDeps): void {
  app.get("/approval", (c) => {
    const caller = callerOf(c);
    // Like `GET /v1/status`: a locked scope is reported on the page, the others are listed.
    const granted = authorizeScopes(caller, { operation: "list_proposals", scopes: "grant", crossScope: false }, deps.log);
    const opened: Db[] = [];
    const asks: { scope: string; open: number }[] = [];
    const scopes = granted.map((scope) => {
      let db: Db;
      try {
        db = deps.scopes.open(scope);
      } catch (error) {
        if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) {
          return { scope, proposals: [], locked: true, structure: html``, policy: html`` };
        }
        throw error;
      }
      opened.push(db);
      asks.push({ scope, open: openAskCount(db) });
      return {
        scope,
        proposals: openProposals(db),
        locked: false,
        structure: structureSection(scope, structureSummary(db), isSealedScope(deps.config.sealed, scope) ? readSealedListing(db, scope, [], deps.log) : NOTHING_SEALED),
        policy: html`${scopePolicy(scope, scopeCounts(db, scope, deps.config, deps.config.zone, deps.now()))}${redactEntryLink(viewer(caller, deps), scope)}`,
      };
    });
    logAccess(opened, {
      caller,
      operation: "list_proposals",
      outcome: 200,
      crossScope: granted.length > 1,
      refs: [],
      at: deps.now(),
    });
    return send(c, proposalsPage(viewer(caller, deps), scopes, asksNotice(asks)));
  });

  app.get("/approval/rejected", (c) => {
    const caller = callerOf(c);
    const query = RejectedQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope } = query.data;
    const access = checkAccess(caller, { operation: "list_rejected", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const rejected = rejectedProposals(db);
    logAccess([db], { caller, operation: "list_rejected", outcome: 200, crossScope: false, refs: [], at: deps.now() });
    return send(c, rejectedPage(viewer(caller, deps), scope, rejected));
  });

  app.get("/approval/exceptions", (c) => {
    const caller = callerOf(c);
    const query = RejectedQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope } = query.data;
    const access = checkAccess(caller, { operation: "list_exceptions", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const data = exceptionsData(db, scope, deps.config, searchSettings(deps.config), at);
    const today = autoData(db, todayIn(deps.config.zone, at), deps.config.zone).adoptions.filter(standsAuto);
    logAccess([db], { caller, operation: "list_exceptions", outcome: 200, crossScope: false, refs: [], at });
    return send(c, exceptionsPage(viewer(caller, deps), scope, data, today));
  });

  app.get("/approval/auto", (c) => {
    const query = AutoQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    return sendAuto(c, deps, query.data);
  });

  // Changes nothing; the CSRF check keeps another site from opening a prepared revoke form in a person's session.
  app.post("/approval/auto", async (c) => {
    const { csrf, rule, ...rest } = await readForm(c, { all: true });
    requireFormCsrf(c, deps, csrf);
    const picks = AutoPicks.safeParse({ ...rest, rule: [rule ?? []].flat() });
    if (!picks.success) throw validationFailed(picks.error);
    return sendAuto(c, deps, { scope: picks.data.scope, since: picks.data.since }, selectionOf(picks.data), picks.data.step === "select");
  });

  app.get("/approval/structure", (c) => {
    const caller = callerOf(c);
    const query = StructureQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope, done, n } = query.data;
    const access = checkAccess(caller, { operation: "list_structure", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const items = pendingStructure(db);
    const pendingEntities = items.flatMap((item) => (item.kind === "entity" ? [item.id] : []));
    const sealed = isSealedScope(deps.config.sealed, scope) ? readSealedListing(db, scope, pendingEntities, deps.log) : NOTHING_SEALED;
    const page = { items, groups: groupBySource(db, items), requests: openMoveRequests(db), sealed };
    logAccess([db], { caller, operation: "list_structure", outcome: 200, crossScope: false, refs: [], at: deps.now() });
    return send(c, structurePage(viewer(caller, deps), scope, page, done ?? null, n ?? null));
  });

  app.get("/approval/rules/:id", (c) => {
    const caller = callerOf(c);
    const id = RuleId.safeParse(c.req.param("id"));
    if (!id.success) throw validationFailed(id.error);
    const scope = scopeOfRuleId(id.data);
    if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid rule id" });
    const query = RuleQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const access = checkAccess(caller, { operation: "read_rule", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const tombstone = tombstoneOf(db, ruleRef(id.data));
    if (tombstone !== undefined) {
      logAccess([db], { caller, operation: "read_rule", outcome: 200, crossScope: false, refs: [ruleRef(id.data)], at });
      return send(c, redactedRulePage(viewer(caller, deps), id.data, tombstone));
    }
    const page = rulePage(db, scope, id.data, searchSettings(deps.config), at);
    const group = page === undefined ? null : ruleGroup(db, query.data);
    const decidedId = group?.decided?.id;
    logAccess([db], {
      caller,
      operation: "read_rule",
      outcome: page === undefined ? 404 : 200,
      crossScope: false,
      refs: page === undefined ? [] : [...pageRefs(page), ...(decidedId === undefined ? [] : [ruleRef(decidedId)])],
      at,
    });
    if (page === undefined) throw new ApiError(404, "not-found");
    const wanted: Done | undefined = query.data.done;
    // Only a decision that is really the latest one on this rule gets its notice.
    const done = wanted !== undefined && page.decisions.at(-1)?.kind === wanted ? wanted : null;
    const shown = viewer(caller, deps);
    const concerns = html`${askedSection(shown, scope, asksOfRule(db, id.data))}${concernsSection(shown, id.data, pendingConcerns(db, id.data), query.data.linked ?? null)}`;
    const links = html`${redactLink(shown, scope, ruleRef(id.data))}${page.source.kind === "manual" ? "" : redactLink(shown, scope, sourceRef(page.current.sourceId))}`;
    return send(c, rulePageView(shown, page, done, concerns, classificationSection(page.classification, shown.zone), links, group));
  });
}

/** Section 10: the server-rendered approval pages, the stylesheet and the dev login. */
export function registerApproval(app: App, deps: RouteDeps): void {
  app.get("/approval/style.css", (c) => {
    secure(c);
    c.header("Content-Type", "text/css; charset=utf-8");
    return c.body(STYLESHEET, 200);
  });
  registerSession(app, deps);
  registerPages(app, deps);
}
