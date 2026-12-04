import {
  SAMPLE_JUDGEMENT_ERRORS,
  SampleJudgementAnswer,
  SamplePendingAnswer,
  type SampleJudgementError,
  type SampleJudgementRequest,
} from "../contracts/sample-judge.js";
import type { SampleJudgeHalt, SampleJudgeVerdict } from "../trust/sample-judge-schemas.js";
import type { ClaudeCall } from "./claude-cli.js";
import { serviceHeaders, type ServiceCredential } from "./runner-credential.js";

/*
 * The external sample judge's runner (D490): per scope it fetches one open item with the prompt the server rendered, asks
 * the model without tools and delivers the raw answer, until nothing is left or the run's cap of model calls is reached.
 * The runner owns only its run id and the outcome; class, reason and evidence are the server's. Its report holds counts,
 * never a statement, a window or an answer.
 */

/** Exit codes of the program: the scheduler tells a model outage from a refused grant. */
export const JUDGE_EXIT = { ok: 0, failed: 1, usage: 2, model: 3, grant: 4 } as const;

/** Model calls in a row without an answer after which the run stops: the quota is spent or the CLI is broken. */
export const JUDGE_FAILURES_IN_A_ROW = 2;

/** The server refused the grant (401, 403): no point in asking again. */
export class GrantRefused extends Error {
  constructor(readonly status: number) {
    super(`the server refused the grant (${String(status)})`);
  }
}

export type Delivery = { ok: true; answer: SampleJudgementAnswer } | { ok: false; error: SampleJudgementError };

export interface JudgeSource {
  pending: (scope: string, run: string) => Promise<SamplePendingAnswer>;
  deliver: (scope: string, request: SampleJudgementRequest) => Promise<Delivery>;
}

/** The two routes of the external judge with a grant holding `judge`. */
export class HttpJudgeSource implements JudgeSource {
  constructor(
    private readonly base: string,
    private readonly credential: ServiceCredential,
    private readonly fetchFn: typeof fetch,
  ) {}

  private async post(path: string, body: unknown): Promise<{ status: number; json: unknown }> {
    const res = await this.fetchFn(new URL(path, this.base), {
      method: "POST",
      headers: serviceHeaders(this.credential),
      // A redirect would carry the token to another host.
      redirect: "error",
      body: JSON.stringify(body),
    });
    const json: unknown = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) throw new GrantRefused(res.status);
    return { status: res.status, json };
  }

  async pending(scope: string, run: string): Promise<SamplePendingAnswer> {
    const { status, json } = await this.post(`/v1/approval/${encodeURIComponent(scope)}/sample/pending`, { run });
    if (status !== 200) throw new Error(`pending answered ${String(status)}`);
    return SamplePendingAnswer.parse(json);
  }

  async deliver(scope: string, request: SampleJudgementRequest): Promise<Delivery> {
    const { status, json } = await this.post(`/v1/approval/${encodeURIComponent(scope)}/sample/judgements`, request);
    if (status === 200) return { ok: true, answer: SampleJudgementAnswer.parse(json) };
    const code = (json as { error?: unknown } | null)?.error;
    const error = SAMPLE_JUDGEMENT_ERRORS.find((e) => e === code);
    if (error === undefined) throw new Error(`judgements answered ${String(status)}`);
    return { ok: false, error };
  }
}

/** Asks the model for one item and returns its raw answer; throws when none came (timeout, quota, exit code). */
export type JudgeAsk = (call: ClaudeCall) => Promise<unknown>;

export interface JudgeRunDeps {
  source: JudgeSource;
  ask: JudgeAsk;
  scopes: readonly string[];
  run: string;
  /** Model calls this run makes at most, over all scopes. */
  limit: number;
  /** Fetches once per scope and counts; asks no model and delivers nothing. */
  dryRun: boolean;
}

export interface JudgeRunReport {
  run: string;
  dry_run: boolean;
  asked: number;
  /** Judgements the server stored in this run, per class. */
  stored: Record<SampleJudgeVerdict, number>;
  /** Deliveries the server had already stored (a repeat after a lost answer, or an item judged meanwhile). */
  repeated: number;
  refused: Record<SampleJudgementError, number>;
  no_answer: number;
  /** Per scope: why the server handed out nothing, and how many items were left at the last fetch. */
  halted: Record<string, SampleJudgeHalt | null>;
  left: Record<string, number>;
  exit: (typeof JUDGE_EXIT)[keyof typeof JUDGE_EXIT];
}

/** Refusals after which the scope gets nothing more today; the others concern one item, and the next fetch moves on. */
const SCOPE_STOPS: readonly SampleJudgementError[] = ["sample-judge-off", "sample-judge-daily-limit"];

/** A delivery repeated once after a lost answer: the server stores a run's item once, so the repeat answers `stored: false`. */
async function deliverOnce(source: JudgeSource, scope: string, request: SampleJudgementRequest): Promise<Delivery> {
  try {
    return await source.deliver(scope, request);
  } catch (error) {
    if (error instanceof GrantRefused) throw error;
    return source.deliver(scope, request);
  }
}

function count(report: JudgeRunReport, delivery: Delivery): void {
  if (!delivery.ok) {
    report.refused[delivery.error] += 1;
    return;
  }
  if (delivery.answer.stored) report.stored[delivery.answer.verdict] += 1;
  else report.repeated += 1;
}

/** Judges one scope until it has nothing left, the run's cap is reached, or the model failed too often in a row. */
async function judgeScope(deps: JudgeRunDeps, scope: string, report: JudgeRunReport, failures: { inARow: number }): Promise<void> {
  while (report.asked < deps.limit) {
    const answer = await deps.source.pending(scope, deps.run);
    report.halted[scope] = answer.halted;
    const item = answer.items[0];
    // A dry run delivers nothing, so the item it was handed is left too.
    report.left[scope] = answer.left + (deps.dryRun ? answer.items.length : 0);
    if (item === undefined || deps.dryRun) return;
    report.asked += 1;
    let outcome: SampleJudgementRequest["outcome"];
    try {
      outcome = { answer: await deps.ask({ prompt: item.prompt, schema: answer.answer_schema, model: answer.model }) };
      failures.inARow = 0;
    } catch {
      // The reason stays out of every line: a CLI's error may quote the answer it could not read.
      report.no_answer += 1;
      failures.inARow += 1;
      outcome = { failed: "judge-failed" };
    }
    const delivery = await deliverOnce(deps.source, scope, { run: deps.run, sample_id: item.sample_id, rule_id: item.rule_id, source_version: item.source_version, window_sha256: item.window_sha256, outcome });
    count(report, delivery);
    if (failures.inARow >= JUDGE_FAILURES_IN_A_ROW) return;
    if (!delivery.ok && SCOPE_STOPS.includes(delivery.error)) return;
  }
}

/** One run over the named scopes, one item at a time (D490: the server hands out one per fetch and it is judged at once). */
export async function runJudge(deps: JudgeRunDeps): Promise<JudgeRunReport> {
  const report: JudgeRunReport = {
    run: deps.run,
    dry_run: deps.dryRun,
    asked: 0,
    stored: { right: 0, wrong: 0, advert: 0, worthless: 0, failed: 0 },
    repeated: 0,
    refused: Object.fromEntries(SAMPLE_JUDGEMENT_ERRORS.map((error) => [error, 0])) as Record<SampleJudgementError, number>,
    no_answer: 0,
    halted: {},
    left: {},
    exit: JUDGE_EXIT.ok,
  };
  const failures = { inARow: 0 };
  try {
    for (const scope of deps.scopes) {
      await judgeScope(deps, scope, report, failures);
      if (failures.inARow >= JUDGE_FAILURES_IN_A_ROW) {
        report.exit = JUDGE_EXIT.model;
        break;
      }
    }
  } catch (error) {
    if (!(error instanceof GrantRefused)) throw error;
    report.exit = JUDGE_EXIT.grant;
  }
  return report;
}
