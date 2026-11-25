import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { Snapshot } from "../../backup/snapshot.js";
import type { Config } from "../../config/file.js";
import { openConnection } from "../../db/connection.js";
import type { Logger } from "../../log.js";
import type { SearchStage } from "../../search/stage.js";
import { modelSpec } from "../../search/semantic/models.js";
import { missingVectors } from "../../search/semantic/vector-store.js";
import { COPY_PREFIX } from "../night.js";
import type { Fraction } from "../suites.js";
import { loadUseCases, UseSetError, useScopes } from "./cases.js";
import { measureUse, type UseCounts, type UseNumbers } from "./measure.js";
import { useQuotePort, useRecordPort, useSearchPort } from "./probe.js";

/**
 * Stage 2 of the use watch (eval/nutzen/SCHNITT.md §4): the core on a snapshot of the live scope file, with the stages
 * the instance has configured (stage b only where it is on, never stage c). The answer holds numbers only.
 */

/**
 * The route holds the lock that backups and redactions share, so a run ends after this budget even when the client
 * gave up: hq's wrapper stops waiting after 100 s in the container, and 60 s of searching leaves room for the
 * snapshot before and the answer after. Checked between cases; a scope cut off ends `time-budget`, later ones too.
 */
export const USE_TIME_BUDGET_MS = 60_000;
/** Cases per scope on the server: about 60 searches are the plan (§4), 100 cases at most two searches each. */
export const MAX_SERVER_CASES = 100;

export interface UseServerDeps {
  config: Config;
  evalDir: string;
  /** The copy goes to `<dataDir>/.eval-XXXXXX`, which start-up and redaction remove when a run died. */
  dataDir: string;
  snapshot: Snapshot;
  scopeFile: (scope: string) => string;
  /** Configured scopes whose file exists. */
  scopes: readonly string[];
  b: SearchStage | null;
  now: () => Date;
  log: Logger;
  /** {@link USE_TIME_BUDGET_MS} by default. */
  budgetMs?: number;
  /** Clock of the budget, in ms; `performance.now` by default. */
  monotonic?: () => number;
}

export type UseServerError = "use-set-invalid" | "too-many-cases" | "time-budget" | "run-failed";

export interface UseScopeReport {
  scope: string;
  error: UseServerError | null;
  cases: UseCounts;
  metrics: Record<"top1" | "top5" | "quote_fidelity" | "false_hits", Fraction>;
  by_art: UseNumbers["by_art"];
  reported: {
    reachable: Fraction;
    recall_at_5: Fraction;
    default_top5: Fraction;
    default_top1: Fraction;
    default_confirmed_share: Fraction;
    unconfirmed_off_target: Fraction;
    wrong_top1_message: Fraction;
    fidelity_source_unknown: number;
    stage_b_ran: number;
    vectors_missing: number;
    duration_ms: number;
  };
}

const zero = (): Fraction => ({ numerator: 0, denominator: 0 });

function failed(scope: string, error: UseServerError, durationMs: number): UseScopeReport {
  return {
    scope,
    error,
    cases: { question: 0, mail: 0, negative: 0 },
    metrics: { top1: zero(), top5: zero(), quote_fidelity: zero(), false_hits: zero() },
    by_art: { question: { top1: zero(), top5: zero() }, mail: { top1: zero(), top5: zero() } },
    reported: { reachable: zero(), recall_at_5: zero(), default_top5: zero(), default_top1: zero(), default_confirmed_share: zero(), unconfirmed_off_target: zero(), wrong_top1_message: zero(), fidelity_source_unknown: 0, stage_b_ran: 0, vectors_missing: 0, duration_ms: durationMs },
  };
}

async function measureOnCopy(deps: UseServerDeps, scope: string, cases: Parameters<typeof measureUse>[1], stop: () => boolean): Promise<UseNumbers | "time-budget"> {
  const dir = mkdtempSync(join(deps.dataDir, COPY_PREFIX));
  try {
    const path = join(dir, `${scope}.sqlite`);
    await deps.snapshot(deps.scopeFile(scope), path);
    const db = openConnection(path, { mustExist: true });
    try {
      const semantic = deps.config.search.semantic;
      const vectorsMissing = (): number => (semantic.enabled ? missingVectors(db, modelSpec(semantic.model)).length : 0);
      const ports = { search: useSearchPort(db, { config: deps.config, b: deps.b, log: deps.log }), quotes: useQuotePort(db), record: useRecordPort(db), vectorsMissing };
      const result = await measureUse(scope, cases, ports, deps.now(), false, stop);
      if (result.ok) return result.numbers;
      // without requireB only the budget ends a measure early
      if (result.error === "time-budget") return result.error;
      throw new Error(result.error);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/*
 * The answer is the shape hq's reader checks key by key (`groundnote-lesen nutzen`, SCHNITT §4): the four case metrics,
 * and among the reported numbers those of the default request (architecture.md §17.8, V5). The verdicts stay with
 * stage 1: they need the previous run's refs, which never leave the server.
 */
function caseMetrics(n: UseNumbers): UseScopeReport["metrics"] {
  const { top1, top5, quote_fidelity, false_hits } = n.metrics;
  return { top1, top5, quote_fidelity, false_hits };
}

function answerReported(n: UseNumbers, durationMs: number): UseScopeReport["reported"] {
  const { recall_at_5, default_confirmed_share, unconfirmed_off_target, wrong_top1_message, fidelity_source_unknown, stage_b_ran, vectors_missing } = n.reported;
  const { default_top5, default_top1 } = n.metrics;
  return {
    reachable: n.reachable,
    recall_at_5,
    default_top5,
    default_top1,
    default_confirmed_share,
    unconfirmed_off_target,
    wrong_top1_message,
    fidelity_source_unknown,
    stage_b_ran,
    vectors_missing,
    duration_ms: durationMs,
  };
}

async function measureScope(deps: UseServerDeps, scope: string, stop: () => boolean): Promise<UseScopeReport> {
  const started = performance.now();
  const duration = (): number => Math.round(performance.now() - started);
  let cases: Parameters<typeof measureUse>[1];
  try {
    cases = loadUseCases(deps.evalDir, scope).file.cases;
  } catch (error) {
    if (error instanceof UseSetError) return failed(scope, "use-set-invalid", duration());
    throw error;
  }
  if (cases.length > MAX_SERVER_CASES) return failed(scope, "too-many-cases", duration());
  if (stop()) return failed(scope, "time-budget", duration());
  try {
    const n = await measureOnCopy(deps, scope, cases, stop);
    if (n === "time-budget") return failed(scope, n, duration());
    return { scope, error: null, cases: n.cases, metrics: caseMetrics(n), by_art: n.by_art, reported: answerReported(n, duration()) };
  } catch (error) {
    deps.log.warn("use-watch-failed", { scope, name: error instanceof Error ? error.name : typeof error });
    return failed(scope, "run-failed", duration());
  }
}

/** Every configured scope with a case file, or the one named; a named scope without a case file is `use-set-invalid`. */
export async function evalUse(deps: UseServerDeps, only?: string): Promise<UseScopeReport[]> {
  const withCases = new Set(useScopes(deps.evalDir));
  const scopes = only === undefined ? deps.scopes.filter((scope) => withCases.has(scope)) : [only];
  const monotonic = deps.monotonic ?? (() => performance.now());
  const deadline = monotonic() + (deps.budgetMs ?? USE_TIME_BUDGET_MS);
  const stop = (): boolean => monotonic() >= deadline;
  const reports: UseScopeReport[] = [];
  for (const scope of scopes) reports.push(await measureScope(deps, scope, stop));
  return reports;
}
