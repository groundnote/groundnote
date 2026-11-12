import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Snapshot } from "../backup/snapshot.js";
import { AutonomyMeasure } from "../contracts/output.js";
import { todayIn } from "../domain/time.js";
import { caseCount, checkEvalDir, EvalSetError, evalScopes, loadEvalSet } from "./eval-set.js";
import type { QualityGate, RunOutcome } from "./gate.js";
import { measure, type QualitySuites, type ReportedNumbers } from "./suites.js";
import type { MetricVerdict } from "./tally.js";

/** Suites opened on one copy; `close` releases every handle before the copy is deleted. */
export type OpenedSuites = QualitySuites & { close(): void };

export interface NightDeps {
  gate: QualityGate;
  now: () => Date;
  /** The instance's zone: the day an open case is checked against is a local day. */
  zone: string;
  /** The server's own setting, never a value from a request: it names where cases are read. */
  evalDir: string;
  /** Where copies are made; each run takes a fresh directory of mode 700 below it and deletes it. */
  workDir: string;
  snapshot: Snapshot;
  scopeFile: (scope: string) => string;
  /** Scopes the instance has created; an eval directory of any other is ignored. */
  scopes: readonly string[];
  /** Built by the integration over the real packages, on the copy only. */
  open: (scope: string, copy: string) => Promise<OpenedSuites>;
  /** The profile of extractor, prompt, model, ruleset and search this run measures; null when unknown. */
  fingerprint: (scope: string) => string | null;
}

export interface ScopeReport {
  scope: string;
  outcome: RunOutcome;
  /** A code, never a message from a case. */
  error: "eval-set-invalid" | "run-failed" | null;
  /** For `run-failed` the class of the error (`TypeError`, a port's own class), never its message. */
  cause: string | null;
  cases: number;
  metrics: readonly Omit<MetricVerdict, "byKind" | "partial">[];
  reported: ReportedNumbers | null;
  autonomy: AutonomyMeasure | null;
}

function autonomyOf(reported: ReportedNumbers, at: string): AutonomyMeasure {
  const { proposals, adopted } = reported.autonomy;
  const { retained } = reported.autonomy;
  return AutonomyMeasure.parse({
    package: "quality",
    proposals,
    adopted_without_person: retained,
    rate: proposals === 0 ? null : retained / proposals,
    precision: adopted === 0 ? null : retained / adopted,
    measured_at: at,
  });
}

function reportedRows(reported: ReportedNumbers): { metric: string; numerator: number; denominator: number }[] {
  const { autonomy } = reported;
  return [
    { metric: "autonomy_rate", numerator: autonomy.retained, denominator: autonomy.proposals },
    { metric: "forbidden_in_top_5", ...reported.forbidden_in_top_5 },
    { metric: "page_recall", ...reported.page_recall },
    { metric: "open_recall", ...reported.open_recall },
    { metric: "duplicates_against_store_same_source", ...reported.duplicates_against_store.same_source },
    { metric: "duplicates_against_store_other_source", ...reported.duplicates_against_store.other_source },
  ];
}

/**
 * A copy of the nightly run lies in the data dir as `.eval-*`, beside `.backup-*`, `.verify-*` and `.probe-*`, so the
 * start and every redaction remove one a killed run left (docs/redaction.md 4.4; security review S2).
 */
export const COPY_PREFIX = ".eval-";
/** Older than any run: a copy of a run going on beside this one is never touched. */
const STALE_MS = 12 * 3_600_000;

/** A copy a killed run left behind is plaintext outside the backup chain and redaction: it goes first. */
function removeStaleCopies(workDir: string, now: Date): void {
  for (const entry of readdirSync(workDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(COPY_PREFIX)) continue;
    const path = join(workDir, entry.name);
    if (now.getTime() - lstatSync(path).mtimeMs > STALE_MS) rmSync(path, { recursive: true, force: true });
  }
}

async function measureOnCopy(deps: NightDeps, scope: string, set: ReturnType<typeof loadEvalSet>, today: string) {
  const dir = mkdtempSync(join(deps.workDir, COPY_PREFIX));
  try {
    const copy = join(dir, `${scope}.sqlite`);
    await deps.snapshot(deps.scopeFile(scope), copy);
    const suites = await deps.open(scope, copy);
    try {
      return await measure(scope, set, suites, today);
    } finally {
      suites.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One scope: a failure records an `incomplete` run and moves no gate. */
async function runScope(deps: NightDeps, scope: string): Promise<ScopeReport> {
  const startedAt = deps.now().toISOString();
  const fingerprint = deps.fingerprint(scope);
  const failed = (error: ScopeReport["error"], cases: number, cause: string | null = null): ScopeReport => {
    const outcome = deps.gate.commit({ scope, fingerprint, cases, startedAt, finishedAt: deps.now().toISOString(), verdicts: [], reported: [] });
    return { scope, outcome, error, cause, cases, metrics: [], reported: null, autonomy: null };
  };
  let set: ReturnType<typeof loadEvalSet>;
  try {
    set = loadEvalSet(deps.evalDir, scope);
  } catch (error) {
    if (error instanceof EvalSetError) return failed("eval-set-invalid", 0);
    throw error;
  }
  const cases = caseCount(set);
  let result: Awaited<ReturnType<typeof measureOnCopy>>;
  try {
    result = await measureOnCopy(deps, scope, set, todayIn(deps.zone, deps.now()));
  } catch (error) {
    // Fail closed for this scope and go on with the next; the class says where to look.
    return failed("run-failed", cases, error instanceof Error ? error.constructor.name.slice(0, 64) : typeof error);
  }
  const verdicts = result.tally.verdicts();
  const finishedAt = deps.now().toISOString();
  const outcome = deps.gate.commit({ scope, fingerprint, cases, startedAt, finishedAt, verdicts, reported: reportedRows(result.reported) });
  return {
    scope,
    outcome,
    error: null,
    cause: null,
    cases,
    metrics: verdicts.map((v) => ({ metric: v.metric, status: v.status, numerator: v.numerator, denominator: v.denominator, kinds: v.kinds })),
    reported: result.reported,
    autonomy: autonomyOf(result.reported, finishedAt),
  };
}

/** Every scope with cases, one after the other; `only` narrows to one. The eval directory is checked first. */
export async function runNight(deps: NightDeps, only?: string): Promise<ScopeReport[]> {
  checkEvalDir(deps.evalDir);
  removeStaleCopies(deps.workDir, deps.now());
  const scopes = evalScopes(deps.evalDir).filter((scope) => deps.scopes.includes(scope) && (only === undefined || scope === only));
  const reports: ScopeReport[] = [];
  for (const scope of scopes) reports.push(await runScope(deps, scope));
  return reports;
}
