import type { Context } from "hono";
import { csrfPasses } from "../../auth/csrf.js";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { BULK_DECISION_PATH, BulkDecisionRequest, bulkConfirm, type BulkDecisionError } from "../../decision/bulk.js";
import { decide, parseDecision, referencedRuleIds } from "../../decision/decide.js";
import { RULE_ID, ruleRef, scopeOfRuleId } from "../../domain/ids.js";
import { unknownRelationKind } from "../../domain/relation-kinds.js";
import { NO_SUPERSEDES } from "../../domain/schemas.js";
import { searchSettings } from "../../domain/rules.js";
import { callerOf, type App, type AppEnv, type RouteDeps } from "../app.js";
import { ApiError, readForm, readJson, type ErrorExtra } from "../errors.js";

const CSRF_FIELD = "csrf";
const CHANGE_PREFIX = "change.";
const LIST_FIELDS: ReadonlySet<string> = new Set(["keywords"]);

interface DecisionBody {
  body: unknown;
  csrf: string | undefined;
  form: boolean;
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
 * (HTML forms send them).
 */
export function formToDecision(fields: Readonly<Record<string, FormValue>>): { body: Record<string, unknown>; csrf: string | undefined } {
  const body: Record<string, unknown> = {};
  const change: Record<string, unknown> = {};
  let csrf: string | undefined;
  for (const [name, value] of Object.entries(fields)) {
    const texts = formText(name, value);
    if (name === CSRF_FIELD) {
      csrf = texts.length === 1 ? texts[0] : undefined;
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
  return { body, csrf };
}

async function readDecisionBody(c: Context<AppEnv>): Promise<DecisionBody> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/json") return { body: await readJson(c), csrf: c.req.header(CSRF_FIELD), form: false };
  if (type === "application/x-www-form-urlencoded" || type === "multipart/form-data") {
    const { body, csrf } = formToDecision(await readForm(c, { all: true }));
    return { body, csrf: csrf ?? c.req.header(CSRF_FIELD), form: true };
  }
  throw new ApiError(400, "validation-failed", { message: "body must be JSON or a form" });
}

/** Form fields of the bulk form (`scope`, `hold`, `rule` once per rule, `csrf`) → the JSON shape of `BulkDecisionRequest`. */
async function readBulkBody(c: Context<AppEnv>): Promise<DecisionBody> {
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/json") return { body: await readJson(c), csrf: c.req.header(CSRF_FIELD), form: false };
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") throw new ApiError(400, "validation-failed", { message: "body must be JSON or a form" });
  const fields = await readForm(c, { all: true });
  const one = (name: string): string | undefined => {
    const texts = name in fields ? formText(name, fields[name] as FormValue) : [];
    return texts.length === 1 ? texts[0] : undefined;
  };
  const rules = "rule" in fields ? formText("rule", fields.rule) : [];
  return { body: { scope: one("scope"), hold: one("hold"), rules }, csrf: one(CSRF_FIELD) ?? c.req.header(CSRF_FIELD), form: true };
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
    const csrfOk = csrfPasses({
      origin: c.req.header("origin"),
      secFetchSite: c.req.header("sec-fetch-site"),
      token: csrf,
      publicUrl: deps.config.public_url,
      secret: deps.auth.sessionSecret,
      identity: caller.credential.identity,
    });
    if (!csrfOk) {
      deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
      throw new ApiError(403, "csrf-failed");
    }
    const parsed = BulkDecisionRequest.safeParse(body);
    if (!parsed.success) throw new ApiError(400, "validation-failed", { issues: parsed.error.issues });
    const request = parsed.data;
    const access = checkAccess(caller, { operation: "decide", scopes: [request.scope], crossScope: false }, deps);
    const db = access.dbs.get(request.scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const at = deps.now();
    const result = db.transaction(() => {
      const outcome = bulkConfirm(db, request, {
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
    if (form) return c.redirect(`/approval/exceptions?scope=${encodeURIComponent(request.scope)}`, 303);
    return c.json({ refs: result.refs, status: "confirmed" }, 200);
  });

  app.post("/v1/rules/:id/decision", async (c) => {
    const caller = callerOf(c);
    const id = c.req.param("id");
    const scope = RULE_ID.test(id) ? scopeOfRuleId(id) : null;
    if (scope === null) throw new ApiError(400, "validation-failed", { message: "invalid rule id" });

    const { body, csrf, form } = await readDecisionBody(c);
    const csrfOk = csrfPasses({
      origin: c.req.header("origin"),
      secFetchSite: c.req.header("sec-fetch-site"),
      token: csrf,
      publicUrl: deps.config.public_url,
      secret: deps.auth.sessionSecret,
      identity: caller.credential.identity,
    });
    if (!csrfOk) {
      deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "csrf-failed" });
      throw new ApiError(403, "csrf-failed");
    }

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

    const at = deps.now();
    const result = db.transaction(() => {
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
      return outcome;
    })();
    if (!result.ok) throw apiError(result.error);
    if (result.decided.wroteVersions) deps.scopes.recordWrite(scope);
    if (form) return c.redirect(`/approval/rules/${id}?done=${request.decision}`, 303);
    return c.json({ ref: result.decided.ref, status: result.decided.status }, 200);
  });
}
