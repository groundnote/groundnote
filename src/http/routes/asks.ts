import { z } from "zod";
import { frontEndReading, recentAsks, type RecentAsk } from "../../approval/ask-queries.js";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { answerAsk, type AnswerError } from "../../decision/answer-ask.js";
import { parseRuleRef, ruleRef } from "../../domain/ids.js";
import { approvalUrl } from "../../domain/proposals.js";
import { searchSettings } from "../../domain/rules.js";
import { Instant, RuleRef, ScopeName } from "../../domain/schemas.js";
import { Confirms } from "../../trust/confirms.js";
import { AskId } from "../../trust/schemas.js";
import type { App, RouteDeps } from "../app.js";
import { ASKS_PATH, delegateOf } from "../delegate-auth.js";
import { ApiError, readJson, validationFailed } from "../errors.js";

/*
 * Reading open asks and answering one from a front end of the operator's (architecture.md §17.6a). Both paths take a signed
 * proof and nothing else (`delegateAuth`), so there is no session here a foreign page could use and no CSRF token to check.
 */

const AsksQuery = z.object({ scope: ScopeName, limit: z.string().regex(/^(?:[1-9]|1[0-9]|20)$/, "must be 1 to 20").transform(Number).default(5) }).strict();

export const AskItem = z
  .object({
    id: z.number().int().min(1),
    scope: ScopeName,
    /** The current version: exactly what an answer decides. */
    ref: RuleRef,
    asked_at: Instant,
    /** Foreign text, as the asker wrote it; empty while the default view holds the statement, which it may repeat. */
    reason: z.string(),
    /** Empty, like `quote`, and `source` without title, sender and link, while the default view holds it. */
    statement: z.string(),
    quote: z.string(),
    said_at: Instant,
    source: z.object({ kind: z.string(), title: z.string().nullable(), sender: z.string().nullable(), link: z.string().nullable() }).strict(),
    /** What a yes confirms besides the statement, all of it to be shown; `null`, with `decidable` false: held, or not to be shown in full. */
    confirms: Confirms.nullable(),
    /** The judge did not find the statement borne out by the quote: the person compares the two. */
    quote_doubted: z.boolean(),
    /** `false`: only the page at `approval_url` decides it. */
    decidable: z.boolean(),
    approval_url: z.string(),
  })
  .strict();
export type AskItem = z.infer<typeof AskItem>;
export const AsksOut = z.object({ items: z.array(AskItem).max(20), more: z.boolean() }).strict();
export type AsksOut = z.infer<typeof AsksOut>;

const AnswerRequest = z
  .object({ scope: ScopeName, ref: RuleRef, answer: z.enum(["yes", "no"]) })
  .strict()
  .transform((request, ctx) => {
    const parsed = parseRuleRef(request.ref);
    if (typeof parsed?.version !== "number") {
      ctx.addIssue({ code: "custom", path: ["ref"], message: "ref must name a version" });
      return z.NEVER;
    }
    if (parsed.scope !== request.scope) {
      ctx.addIssue({ code: "custom", path: ["ref"], message: "ref must belong to scope" });
      return z.NEVER;
    }
    return { ...request, ruleId: parsed.id, version: parsed.version };
  });
export const AnswerOut = z.object({ ref: RuleRef, outcome: z.enum(["confirmed", "rejected"]), decided_at: Instant }).strict();
export type AnswerOut = z.infer<typeof AnswerOut>;

function itemOf(scope: string, ask: RecentAsk, publicUrl: string): AskItem {
  const shown = ask.held
    ? { reason: "", statement: "", quote: "", source: { kind: ask.source.kind, title: null, sender: null, link: null } }
    : { reason: ask.reason, statement: ask.statement, quote: ask.quote, source: ask.source };
  return {
    id: ask.id,
    scope,
    ref: ruleRef(ask.ruleId, ask.version),
    asked_at: ask.askedAt,
    ...shown,
    said_at: ask.saidAt,
    confirms: ask.confirms,
    quote_doubted: ask.quoteDoubted,
    decidable: ask.answerable,
    approval_url: approvalUrl(publicUrl, ask.ruleId),
  };
}

function apiError({ status, code, ...extra }: AnswerError): ApiError {
  return new ApiError(status, code, extra);
}

export function registerAsks(app: App, deps: RouteDeps): void {
  app.get(ASKS_PATH, (c) => {
    const caller = delegateOf(c);
    const query = AsksQuery.safeParse(c.req.query());
    if (!query.success) throw validationFailed(query.error);
    const { scope, limit } = query.data;
    const access = checkAccess(caller, { operation: "list_asks", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const { asks, more } = recentAsks(db, limit, deps.config);
    const items = asks.map((ask) => itemOf(scope, ask, deps.config.public_url));
    logAccess([db], { caller, operation: "list_asks", outcome: 200, crossScope: false, refs: items.map((item) => item.ref), at: deps.now() });
    return c.json({ items, more } satisfies AsksOut, 200);
  });

  app.post(`${ASKS_PATH}/:id/answer`, async (c) => {
    const caller = delegateOf(c);
    const id = AskId.safeParse(c.req.param("id"));
    if (!id.success) throw validationFailed(id.error);
    const parsed = AnswerRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const { scope, ref, ruleId, version, answer } = parsed.data;
    const access = checkAccess(caller, { operation: "answer_ask", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");

    const at = deps.now();
    const result = db
      .transaction(() => {
        const outcome = answerAsk(db, { askId: id.data, ruleId, version, answer }, {
          grantId: caller.grant.id,
          identity: caller.credential.identity,
          now: at,
          lexical: searchSettings(deps.config).lexical,
          structure: { approval: deps.config.approval, scope, zone: deps.config.zone, log: deps.log },
          publicUrl: deps.config.public_url,
          reading: frontEndReading(db, deps.config),
        });
        logAccess([db], { caller, operation: "answer_ask", outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs: outcome.ok ? outcome.answered.refs : [outcome.error.current ?? ref], at });
        return outcome;
      })
      .immediate();
    if (!result.ok) throw apiError(result.error);
    if (result.answered.wroteVersions) deps.scopes.recordWrite(scope);
    return c.json({ ref, outcome: result.answered.outcome, decided_at: at.toISOString() } satisfies AnswerOut, 200);
  });
}
