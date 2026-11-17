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
import { useQuotePort, useSearchPort } from "./probe.js";

/**
 * Stage 2 of the use watch (eval/nutzen/SCHNITT.md §4): the core on a snapshot of the live scope file, with the stages
 * the instance has configured (stage b only where it is on, never stage c). The answer holds numbers only.
 */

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
}

export type UseServerError = "use-set-invalid" | "run-failed";

export interface UseScopeReport {
  scope: string;
  error: UseServerError | null;
  cases: UseCounts;
  metrics: UseNumbers["metrics"];
  by_art: UseNumbers["by_art"];
  reported: {
    recall_at_5: Fraction;
    default_top5: Fraction;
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
    reported: { recall_at_5: zero(), default_top5: zero(), wrong_top1_message: zero(), fidelity_source_unknown: 0, stage_b_ran: 0, vectors_missing: 0, duration_ms: durationMs },
  };
}

async function measureOnCopy(deps: UseServerDeps, scope: string, cases: Parameters<typeof measureUse>[1]): Promise<UseNumbers> {
  const dir = mkdtempSync(join(deps.dataDir, COPY_PREFIX));
  try {
    const path = join(dir, `${scope}.sqlite`);
    await deps.snapshot(deps.scopeFile(scope), path);
    const db = openConnection(path, { mustExist: true });
    try {
      const semantic = deps.config.search.semantic;
      const vectorsMissing = (): number => (semantic.enabled ? missingVectors(db, modelSpec(semantic.model)).length : 0);
      const ports = { search: useSearchPort(db, { config: deps.config, b: deps.b, log: deps.log }), quotes: useQuotePort(db), vectorsMissing };
      const result = await measureUse(scope, cases, ports, deps.now(), false);
      // without requireB the measure never ends early
      if (!result.ok) throw new Error(result.error);
      return result.numbers;
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function measureScope(deps: UseServerDeps, scope: string): Promise<UseScopeReport> {
  const started = performance.now();
  const duration = (): number => Math.round(performance.now() - started);
  let cases: Parameters<typeof measureUse>[1];
  try {
    cases = loadUseCases(deps.evalDir, scope).file.cases;
  } catch (error) {
    if (error instanceof UseSetError) return failed(scope, "use-set-invalid", duration());
    throw error;
  }
  try {
    const n = await measureOnCopy(deps, scope, cases);
    return { scope, error: null, cases: n.cases, metrics: n.metrics, by_art: n.by_art, reported: { ...n.reported, duration_ms: duration() } };
  } catch (error) {
    deps.log.warn("use-watch-failed", { scope, name: error instanceof Error ? error.name : typeof error });
    return failed(scope, "run-failed", duration());
  }
}

/** Every configured scope with a case file, or the one named; a named scope without a case file is `use-set-invalid`. */
export async function evalUse(deps: UseServerDeps, only?: string): Promise<UseScopeReport[]> {
  const withCases = new Set(useScopes(deps.evalDir));
  const scopes = only === undefined ? deps.scopes.filter((scope) => withCases.has(scope)) : [only];
  const reports: UseScopeReport[] = [];
  for (const scope of scopes) reports.push(await measureScope(deps, scope));
  return reports;
}
