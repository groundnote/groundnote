import type { Context } from "hono";
import { csrfPasses } from "../../auth/csrf.js";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import type { MandatoryException } from "../../config/approval.js";
import { BULK_DECISION_PATH, BULK_REVOKE_PATH, bulkDecide, bulkRevoke, parseBulk, parseBulkRevoke, rejectableException, type BulkDecisionError } from "../../decision/bulk.js";
import { decide, parseDecision, referencedRuleIds } from "../../decision/decide.js";
import { groupQueue, nextOfGroup } from "../../decision/group-queue.js";
import { RULE_ID, ruleRef, scopeOfRuleId } from "../../domain/ids.js";
import { unknownRelationKind } from "../../domain/relation-kinds.js";
import { NO_SUPERSEDES } from "../../domain/schemas.js";
import { searchSettings } from "../../domain/rules.js";
import { callerOf } from "../route-context.js";
import type { App, AppEnv, RouteDeps } from "../app.js";
import { ApiError, readForm, readJson, type ErrorExtra } from "../errors.js";

const CSRF_FIELD = "csrf";
/** "Confirm, next" and "Reject, next" (D394): the exception group to go on in, a form field only. */
const NEXT_FIELD = "next";
const CHANGE_PREFIX = "change.";
const LIST_FIELDS: ReadonlySet<string> = new Set(["keywords"]);

interface DecisionBody {
  body: unknown;
  csrf: string | undefined;
  form: boolean;
}

interface RuleDecisionBody extends DecisionBody {
  next: MandatoryException | null;
}

type FormValue = string | File | (string | File)[];

function formText(name: string, value: FormValue): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values.map((v) => {
    if (typeof v !== "string") throw new ApiError(400, "validation-failed", { message: `${name} must not be a file` });
    return v;
  });
}

/**
 * Form fields → the JSON shape of `DecisionRequest`: `version` as a number, `change.<field>` nested,
 * `change.keywords` comma-separated (section 10) in one or more values, empty values left out
 * (HTML forms send them). `csrf` and `next` (D394) are taken out like this; `next` is never part of the request.
 */
export function formToDecision(fields: Readonly<Record<string, FormValue>>): { body: Record<string, unknown>; csrf: string | undefined; next?: string } {
  const body: Record<string, unknown> = {};
  const change: Record<string, unknown> = {};
  let csrf: string | undefined;
  let next: string | undefined;
  for (const [name, value] of Object.entries(fields)) {
    const texts = formText(name, value);
    if (name === CSRF_FIELD) {
      csrf = texts.length === 1 ? texts[0] : undefined;
      continue;
    }
    if (name === NEXT_FIELD) {
      next = texts.length === 1 ? texts[0] : undefined;
      continue;
    }
    const field = name.startsWith(CHANGE_PREFIX) ? name.slice(CHANGE_PREFIX.length) : name;
    const target = name.startsWith(CHANGE_PREFIX) ? change : body;
    const filled = texts.filter((t) => t.length > 0);
    if (target === change && LIST_FIELDS.has(field)) {
      target[field] = texts.flatMap((t) => t.split(",")).map((t) => t.trim()).filter((t) => t.length > 0);
      continue;
    }
    if (filled.length === 0) continue;
    if (target === change && field === "supersedes" && filled[0] === NO_SUPERSEDES) {
      change.supersedes = null;
      continue;
    }
    const single = filled.length === 1 ? filled[0] : filled;
    target[field] = field === "version" && typeof single === "string" && /^\d+$/.test(single) ? Number(single) : single;
  }
  if (Object.keys(change).length > 0) body.change = change;
  return next === undefined ? { body, csrf } : { body, csrf, next };
}

/** A `next` that is not a group of the exceptions page is ignored: the form then lands on the decided rule as before. */
async function readDecisionBody(c: Context<AppEnv>): Promise<RuleDecisionBody> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/json") return { body: await readJson(c), csrf: c.req.header(CSRF_FIELD), form: false, next: null };
  if (type === "application/x-www-form-urlencoded" || type === "multipart/form-data") {
    const { body, csrf, next } = formToDecision(await readForm(c, { all: true }));
    return { body, csrf: csrf ?? c.req.header(CSRF_FIELD), form: true, next: next === undefined ? null : rejectableException(next) };
  }
  throw new ApiError(400, "validation-failed", { message: "body must be JSON or a form" });
}

/**
 * Form fields of the bulk forms (`decision` and `reason` on a reject form, `scope`, `hold`, `rule` once
 * per rule, `csrf`) → the JSON shape of `BulkDecisionRequest`; with `revoke` the form of `/approval/auto`
 * (`scope`, `reason`, `rule` once per rule, `csrf`) → `BulkRevokeRequest` (D478). A field sent more than once
 * stays a list, so the schema refuses it.
 */
async function readBulkBody(c: Context<AppEnv>, revoke = false): Promise<DecisionBody> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/json") return { body: await readJson(c), csrf: c.req.header(CSRF_FIELD), form: false };
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") throw new ApiError(400, "validation-failed", { message: "body must be JSON or a form" });
  const fields = await readForm(c, { all: true });
  const one = (name: string): string | undefined => {
    const texts = name in fields ? formText(name, fields[name] as FormValue) : [];
    return texts.length === 1 ? texts[0] : undefined;
  };
  const optional = (name: string): Record<string, string | string[]> => {
    if (!(name in fields)) return {};
    const texts = formText(name, fields[name] as FormValue);
    return { [name]: texts.length === 1 ? (texts[0] ?? "") : texts };
  };
  const rules = "rule" in fields ? formText("rule", fields.rule) : [];
  const body = revoke
    ? { scope: one("scope"), ...optional("reason"), rules }
    : { ...optional("decision"), scope: one("scope"), hold: one("hold"), ...optional("reason"), rules };
  return { body, csrf: one(CSRF_FIELD) ?? c.req.header(CSRF_FIELD), form: true };
}

/** CSRF and origin as for every decision of the approval channel (D359). */
function requireCsrf(c: Context<AppEnv>, deps: RouteDeps, csrf: string | undefined): void {
  const caller = callerOf(c);
  const ok = csrfPasses({
    origin: c.req.header("origin"),
    secFetchSite: c.req.header("sec-fetch-site"),
    token: csrf,
    publicUrl: deps.config.public_url,
    secret: deps.auth.sessionSecret,
    identity: caller.credential.identity,
  });
  if (ok) {
    c.set("csrfPassed", true);
    return;
  }
  deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
  throw new ApiError(403, "csrf-failed");
}

function apiError(error: BulkDecisionError): ApiError {
  const extra: ErrorExtra = {
    ...(error.message === undefined ? {} : { message: error.message }),
    ...(error.current === undefined ? {} : { current: error.current }),
    ...(error.issues === undefined ? {} : { issues: error.issues }),
  };
  return new ApiError(error.status, error.code, extra);
}

export function registerDecision(app: App, deps: RouteDeps): void {
  // Before `/v1/rules/:id/decision` would ever see it: a path of its own, not a rule id.
  app.post(BULK_DECISION_PATH, async (c) => {
    const caller = callerOf(c);
    const { body, csrf, form } = await readBulkBody(c);
    requireCsrf(c, deps, csrf);
    const parsed = parseBulk(body);
    if (!parsed.ok) throw apiError(parsed.error);
    const request = parsed.request;
    const access = checkAccess(caller, { operation: "decide", scopes: [request.scope], crossScope: false }, deps);
    const db = access.dbs.get(request.scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const result = db.transaction(() => {
      const outcome = bulkDecide(db, request, {
        grantId: caller.grant.id,
        identity: caller.credential.identity,
        now: at,
        lexical: searchSettings(deps.config).lexical,
        structure: { approval: deps.config.approval, scope: request.scope, zone: deps.config.zone, log: deps.log },
      });
      const named = request.rules.map((rule) => ruleRef(rule.id, rule.version));
      logAccess([db], { caller, operation: "decide", outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs: outcome.ok ? outcome.refs : named, at });
      return outcome;
    })();
    if (!result.ok) throw apiError(result.error);
    deps.scopes.recordWrite(request.scope);
    const anchor = request.decision === "reject" ? `#exception-${request.hold.slice("exception:".length)}` : "";
    if (form) return c.redirect(`/approval/exceptions?scope=${encodeURIComponent(request.scope)}${anchor}`, 303);
    return c.json({ refs: result.refs, status: result.status }, 200);
  });

  // D478: revoke adoptions without a person from `/approval/auto`, each exactly as its own revoke form does.
  app.post(BULK_REVOKE_PATH, async (c) => {
    const caller = callerOf(c);
    const { body, csrf, form } = await readBulkBody(c, true);
    requireCsrf(c, deps, csrf);
    const parsed = parseBulkRevoke(body);
    if (!parsed.ok) throw apiError(parsed.error);
    const request = parsed.request;
    const access = checkAccess(caller, { operation: "decide", scopes: [request.scope], crossScope: false }, deps);
    const db = access.dbs.get(request.scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const result = db.transaction(() => {
      const outcome = bulkRevoke(db, request, {
        grantId: caller.grant.id,
        identity: caller.credential.identity,
        now: at,
        lexical: searchSettings(deps.config).lexical,
        structure: { approval: deps.config.approval, scope: request.scope, zone: deps.config.zone, log: deps.log },
      });
      // A rule of another scope (`409 other-scope`) leaves no ref in the log of this one.
      const named = request.rules.filter((rule) => scopeOfRuleId(rule.id) === request.scope).map((rule) => ruleRef(rule.id, rule.version));
      logAccess([db], { caller, operation: "decide", outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs: outcome.ok ? outcome.refs : named, at });
      return outcome;
    })();
    if (!result.ok) throw apiError(result.error);
    deps.scopes.recordWrite(request.scope);
    // One written version names the call; the page counts its decisions from what is stored.
    if (form) return c.redirect(`/approval/auto?scope=${encodeURIComponent(request.scope)}&revoked=${encodeURIComponent((result.refs.at(-1) ?? "").slice("rule/".length))}`, 303);
    return c.json({ refs: result.refs, status: "superseded" }, 200);
  });

  app.post("/v1/rules/:id/decision", async (c) => {
    const caller = callerOf(c);
    const id = c.req.param("id");
    const scope = RULE_ID.test(id) ? scopeOfRuleId(id) : null;
    if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid rule id" });

    const { body, csrf, form, next } = await readDecisionBody(c);
    requireCsrf(c, deps, csrf);

    const parsed = parseDecision(body);
    if (!parsed.ok) throw apiError(parsed.error);
    const request = parsed.request;
    const relations = request.decision === "confirm" ? request.change?.relations : undefined;
    const unknownKind = relations === undefined ? undefined : unknownRelationKind(relations, deps.config.graph.relation_kinds);
    if (unknownKind !== undefined) throw new ApiError(400, "validation-failed", { message: unknownKind });
    const referenced = referencedRuleIds(request).map((ref) => scopeOfRuleId(ref) ?? scope);
    const access = checkAccess(caller, { operation: "decide", scopes: [scope, ...referenced], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");

    const group = next !== null && (request.decision === "confirm" || request.decision === "reject") ? next : null;
    const at = deps.now();
    const result = db.transaction(() => {
      const before = group === null ? [] : groupQueue(db, group);
      const outcome = decide(db, id, request, {
        grantId: caller.grant.id,
        identity: caller.credential.identity,
        now: at,
        lexical: searchSettings(deps.config).lexical,
        structure: { approval: deps.config.approval, scope, zone: deps.config.zone, log: deps.log },
      });
      logAccess([db], {
        caller,
        operation: "decide",
        outcome: outcome.ok ? 200 : outcome.error.status,
        crossScope: false,
        refs: outcome.ok ? outcome.decided.refs : [outcome.error.current ?? ruleRef(id)],
        at,
      });
      return { outcome, following: outcome.ok && group !== null ? nextOfGroup(db, group, before, id) : null };
    })();
    if (!result.outcome.ok) throw apiError(result.outcome.error);
    const decided = result.outcome.decided;
    if (decided.wroteVersions) deps.scopes.recordWrite(scope);
    if (form && group !== null) {
      // The server computes the target from stored state; the form never names a URL (no open redirect).
      if (result.following === null) return c.redirect(`/approval/exceptions?scope=${encodeURIComponent(scope)}#exception-${group}`, 303);
      return c.redirect(`/approval/rules/${result.following}?group=${encodeURIComponent(`exception:${group}`)}&decided=${id}`, 303);
    }
    if (form) return c.redirect(`/approval/rules/${id}?done=${request.decision}`, 303);
    return c.json({ ref: decided.ref, status: decided.status }, 200);
  });
}
