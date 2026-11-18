import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ruleRef, scopeOfRuleId } from "../../domain/ids.js";
import { listRules, readRule, searchSettings } from "../../domain/rules.js";
import { RelationKind, RuleId, ScopeName } from "../../domain/schemas.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, validationFailed } from "../errors.js";

const PositiveInt = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number);

/** `<kind>:<name>`; the name may contain further colons. */
const RelationQuery = z.string().transform((value, ctx) => {
  const at = value.indexOf(":");
  const kind = RelationKind.safeParse(value.slice(0, at));
  const name = value.slice(at + 1);
  if (at < 0 || !kind.success || name.length === 0) {
    ctx.addIssue({ code: "custom", message: "relation must be <kind>:<name>" });
    return z.NEVER;
  }
  return { kind: kind.data, name };
});

const ListQuery = z
  .object({
    scope: ScopeName,
    status: z.enum(["proposed", "confirmed", "superseded"]).optional(),
    relation: RelationQuery.optional(),
    limit: PositiveInt.pipe(z.number().max(200)).optional(),
    after: RuleId.optional(),
  })
  .strict();

const ReadQuery = z.object({ version: PositiveInt.optional() }).strict();

export interface ReadInput {
  id: string;
  scope: string;
  version: number | null;
}

/** `:id` and `?version=` of the single-rule read routes; a malformed id is `400 validation-failed`. */
export function parseReadInput(id: string, query: Record<string, string>): ReadInput {
  const parsedId = RuleId.safeParse(id);
  if (!parsedId.success) throw validationFailed(parsedId.error);
  const parsedQuery = ReadQuery.safeParse(query);
  if (!parsedQuery.success) throw validationFailed(parsedQuery.error);
  const scope = scopeOfRuleId(parsedId.data);
  if (scope === null) throw new Error("rule id without scope passed validation");
  return { id: parsedId.data, scope, version: parsedQuery.data.version ?? null };
}

export function registerRules(app: App, deps: RouteDeps): void {
  app.get("/v1/rules", (c) => {
    const caller = callerOf(c);
    const parsed = ListQuery.safeParse(c.req.query());
    if (!parsed.success) throw validationFailed(parsed.error);
    const query = parsed.data;
    const after = query.after ?? null;
    const afterScope = after === null ? null : scopeOfRuleId(after);
    const scopes = afterScope === null ? [query.scope] : [query.scope, afterScope];
    const access = checkAccess(caller, { operation: "list_rules", scopes, crossScope: false }, deps);
    const result = listRules(deps, {
      scope: query.scope,
      status: query.status ?? null,
      relation: query.relation ?? null,
      limit: query.limit ?? 100,
      after,
    });
    logAccess(access.dbs.values(), {
      caller,
      operation: "list_rules",
      outcome: 200,
      crossScope: false,
      refs: result.rules.map((r) => r.ref),
      at: deps.now(),
    });
    return c.json(result, 200);
  });

  app.get("/v1/rules/:id", (c) => {
    const caller = callerOf(c);
    const input = parseReadInput(c.req.param("id"), c.req.query());
    const access = checkAccess(caller, { operation: "read_rule", scopes: [input.scope], crossScope: false }, deps);
    const result = readRule({ scopes: deps.scopes, settings: searchSettings(deps.config), now: deps.now }, input);
    logAccess(access.dbs.values(), {
      caller,
      operation: "read_rule",
      outcome: result.kind === "not-found" ? 404 : 200,
      crossScope: false,
      refs: [result.kind === "found" ? result.ref : ruleRef(input.id, input.version ?? undefined)],
      at: deps.now(),
    });
    if (result.kind === "not-found") throw new ApiError(404, "not-found");
    if (result.kind === "redacted") return c.json(result.redacted, 200);
    return c.json({ bundle: result.bundle, versions: result.versions, decisions: result.decisions, classification: result.classification }, 200);
  });
}
