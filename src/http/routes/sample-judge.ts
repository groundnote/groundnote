import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { sampleJudgeOf } from "../../config/approval.js";
import { agentEmailsOf, ScopeName } from "../../config/file.js";
import { SampleJudgementRequest, SamplePendingRequest, type SampleJudgementError } from "../../contracts/sample-judge.js";
import { deliverJudgement, pendingItems, type SampleJudgeDeps } from "../../decision/policy/sample-judge.js";
import { callerOf } from "../route-context.js";
import type { App, RouteDeps } from "../app.js";
import { ApiError, readJson, validationFailed } from "../errors.js";

/**
 * The external sample judge's two routes (D490), right `judge` on the api channel. A fetch holds statements and source
 * windows of the scope inside server-rendered prompts; a delivery is checked and stored by the core alone. The log lines
 * name scope, grant, run, counts, class and reason, never a statement, a window or an answer.
 */

const STATUS: Readonly<Record<SampleJudgementError, 404 | 409>> = {
  "sample-judge-off": 409,
  "sample-item-unknown": 404,
  "sample-item-closed": 409,
  "sample-item-skipped": 409,
  "sample-window-changed": 409,
  "sample-judge-daily-limit": 409,
};

const MESSAGE: Readonly<Record<SampleJudgementError, string>> = {
  "sample-judge-off": "the sample judge is off for this scope",
  "sample-item-unknown": "no such item in the samples of this scope",
  "sample-item-closed": "the item has its judgement or used up its attempts",
  "sample-item-skipped": "the item can no longer be sent",
  "sample-window-changed": "the window changed since the fetch; fetch again",
  "sample-judge-daily-limit": "the scope reached its judgements of the UTC day",
};

function scopeOf(param: string): string {
  const scope = ScopeName.safeParse(param);
  if (!scope.success) throw new ApiError(400, "validation-failed", { message: "invalid scope" });
  return scope.data;
}

function judgeDeps(deps: RouteDeps): SampleJudgeDeps {
  const judge = deps.config.approval?.auto_sample.judge;
  return {
    // Without `approval.auto_sample.judge` no scope may switch on (start refusal `sample-judge-needs-config`).
    enabled: (scope) => judge !== undefined && sampleJudgeOf(deps.config, scope),
    model: judge?.model ?? "none",
    agentEmails: agentEmailsOf(deps.config),
    now: deps.now,
  };
}

export function registerSampleJudge(app: App, deps: RouteDeps): void {
  app.post("/v1/approval/:scope/sample/pending", async (c) => {
    const caller = callerOf(c);
    const scope = scopeOf(c.req.param("scope"));
    // The right on the scope before a byte of the body is read.
    const access = checkAccess(caller, { operation: "fetch_sample", scopes: [scope], crossScope: false }, deps);
    const parsed = SamplePendingRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const answer = pendingItems(db, scope, judgeDeps(deps), parsed.data);
    logAccess([db], { caller, operation: "fetch_sample", outcome: 200, crossScope: false, refs: answer.items.map((item) => `rule/${item.rule_id}`), at: deps.now() });
    deps.log.info("approval-sample-pending", { scope, grant: caller.grant.id, run: parsed.data.run, items: answer.items.length, left: answer.left, halted: answer.halted, skipped: answer.skipped });
    deps.scopes.recordWrite(scope);
    return c.json(answer, 200);
  });

  app.post("/v1/approval/:scope/sample/judgements", async (c) => {
    const caller = callerOf(c);
    const scope = scopeOf(c.req.param("scope"));
    // The right on the scope before a byte of the body is read.
    const access = checkAccess(caller, { operation: "deliver_sample", scopes: [scope], crossScope: false }, deps);
    const parsed = SampleJudgementRequest.safeParse(await readJson(c));
    if (!parsed.success) throw validationFailed(parsed.error);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const result = deliverJudgement(db, scope, judgeDeps(deps), parsed.data);
    const outcome = result.ok ? 200 : STATUS[result.error];
    logAccess([db], { caller, operation: "deliver_sample", outcome, crossScope: false, refs: [`rule/${parsed.data.rule_id}`], at: deps.now() });
    const base = { scope, grant: caller.grant.id, run: parsed.data.run, outcome };
    deps.log.info("approval-sample-judged", result.ok ? { ...base, ...result.answer } : { ...base, code: result.error, skip: result.skip ?? null });
    if (!result.ok) throw new ApiError(STATUS[result.error], result.error, { message: MESSAGE[result.error] });
    if (result.answer.stored) deps.scopes.recordWrite(scope);
    return c.json(result.answer, 200);
  });
}
