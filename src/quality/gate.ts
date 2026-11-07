import type { Db } from "../db/connection.js";
import type { EntryKind } from "../contracts/kinds.js";
import { HARD_QUALITY_METRICS, QUALITY_METRICS, type QualityGatePort, type QualityMetric } from "../contracts/ports.js";
import { isHard, TARGETS } from "./targets.js";
import type { MetricVerdict } from "./tally.js";

export type RunOutcome = "green" | "red" | "incomplete";

export interface RunRecord {
  scope: string;
  fingerprint: string | null;
  cases: number;
  startedAt: string;
  finishedAt: string;
  verdicts: readonly MetricVerdict[];
  /** Numbers without a target, stored as `reported`. */
  reported: readonly { metric: string; numerator: number; denominator: number }[];
}

export interface LastRun {
  id: number;
  outcome: RunOutcome;
  finishedAt: string;
  fingerprint: string | null;
}

type Effect = "kind" | "proactive" | "report";

const ORDER = new Map<string, number>(QUALITY_METRICS.map((metric, i) => [metric, i]));

/**
 * The quality gate over `ops.sqlite` (docs/memory.md §10). Synchronous, because `intake()` asks inside
 * its transaction. A run lifts only what it measured green: a metric it could not measure keeps its
 * state, so a broken suite never opens a gate. Nothing here has a switch.
 */
export class QualityGate implements QualityGatePort {
  constructor(private readonly db: Db) {}

  private metrics(scope: string): QualityMetric[] {
    const rows = this.db.prepare<[string], { metric: string }>("SELECT DISTINCT metric FROM quality_gate WHERE scope = ?").all(scope);
    return rows
      .map((row) => row.metric)
      .filter((metric): metric is QualityMetric => ORDER.has(metric))
      .sort((a, b) => (ORDER.get(a) ?? 0) - (ORDER.get(b) ?? 0));
  }

  isBlocked(scope: string, kind: EntryKind): boolean {
    if (this.adoptionPaused(scope)) return true;
    return this.db.prepare("SELECT 1 FROM quality_gate WHERE scope = ? AND effect = 'kind' AND kind = ?").get(scope, kind) !== undefined;
  }

  /** A hard metric stops adoption of every kind; a person decides instead, and nothing is aborted. */
  adoptionPaused(scope: string): boolean {
    return this.metrics(scope).some(isHard);
  }

  proactivePaused(scope: string): boolean {
    return this.db.prepare("SELECT 1 FROM quality_gate WHERE scope = ? AND effect = 'proactive'").get(scope) !== undefined;
  }

  red(scope: string): readonly QualityMetric[] {
    return this.metrics(scope);
  }

  private put(scope: string, metric: QualityMetric, effect: Effect, kind: string, since: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO quality_gate (scope, metric, kind, effect, since) VALUES (?, ?, ?, ?, ?)")
      .run(scope, metric, kind, effect, since);
  }

  block(scope: string, kind: EntryKind, metric: QualityMetric, since = new Date().toISOString()): void {
    this.put(scope, metric, "kind", kind, since);
  }

  pauseProactive(scope: string, metric: QualityMetric, since = new Date().toISOString()): void {
    this.put(scope, metric, "proactive", "", since);
  }

  /** Red without a kind to block: `/v1/status`, `doctor` and the overview name it. */
  report(scope: string, metric: QualityMetric, since = new Date().toISOString()): void {
    this.put(scope, metric, "report", "", since);
  }

  /** Everything of the scope lifts, as after a run that measured every metric green. */
  green(scope: string): void {
    this.db.prepare("DELETE FROM quality_gate WHERE scope = ?").run(scope);
  }

  /** A partial run only adds what it found red: its passes prove nothing, so it lifts nothing. */
  private apply(scope: string, verdict: MetricVerdict, since: string): void {
    if (verdict.status === "unmeasured") return;
    if (verdict.partial) {
      this.report(scope, verdict.metric, since);
      for (const kind of verdict.kinds) this.block(scope, kind, verdict.metric, since);
      if (TARGETS[verdict.metric].proactive) this.pauseProactive(scope, verdict.metric, since);
      return;
    }
    const known = this.db
      .prepare<[string, string], { since: string }>("SELECT min(since) AS since FROM quality_gate WHERE scope = ? AND metric = ?")
      .get(scope, verdict.metric)?.since;
    this.db.prepare("DELETE FROM quality_gate WHERE scope = ? AND metric = ?").run(scope, verdict.metric);
    if (verdict.status === "green") return;
    const from = known ?? since;
    this.report(scope, verdict.metric, from);
    for (const kind of verdict.kinds) this.block(scope, kind, verdict.metric, from);
    if (TARGETS[verdict.metric].proactive) this.pauseProactive(scope, verdict.metric, from);
  }

  /** Writes the run and moves the gate in one transaction; the outcome counts what stays red after it. */
  commit(run: RunRecord): RunOutcome {
    return this.db.transaction((): RunOutcome => {
      for (const verdict of run.verdicts) this.apply(run.scope, verdict, run.finishedAt);
      const outcome = outcomeOf(run.verdicts, this.metrics(run.scope).length > 0);
      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO quality_run (scope, fingerprint, outcome, cases, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(run.scope, run.fingerprint, outcome, run.cases, run.startedAt, run.finishedAt);
      const line = this.db.prepare("INSERT INTO quality_metric (run_id, metric, kind, status, numerator, denominator) VALUES (?, ?, ?, ?, ?, ?)");
      for (const v of run.verdicts) {
        line.run(lastInsertRowid, v.metric, "", v.status, v.numerator, v.denominator);
        for (const row of v.byKind) line.run(lastInsertRowid, v.metric, row.kind, kindStatus(v, row.kind), row.numerator, row.denominator);
      }
      for (const r of run.reported) line.run(lastInsertRowid, r.metric, "", "reported", r.numerator, r.denominator);
      return outcome;
    })();
  }

  lastRun(scope: string): LastRun | null {
    const row = this.db
      .prepare<[string], { id: number; outcome: RunOutcome; finished_at: string; fingerprint: string | null }>(
        "SELECT id, outcome, finished_at, fingerprint FROM quality_run WHERE scope = ? ORDER BY id DESC LIMIT 1",
      )
      .get(scope);
    return row === undefined ? null : { id: row.id, outcome: row.outcome, finishedAt: row.finished_at, fingerprint: row.fingerprint };
  }

  /** §10 step 4: a change of extractor, prompt, model, ruleset or search goes live only with a green run of it. */
  greenFor(scope: string, fingerprint: string): boolean {
    const row = this.db
      .prepare<[string, string], { outcome: RunOutcome }>("SELECT outcome FROM quality_run WHERE scope = ? AND fingerprint = ? ORDER BY id DESC LIMIT 1")
      .get(scope, fingerprint);
    return row?.outcome === "green";
  }
}

function kindStatus(verdict: MetricVerdict, kind: EntryKind): MetricVerdict["status"] {
  if (verdict.status === "unmeasured") return "unmeasured";
  return verdict.kinds.includes(kind) ? "red" : verdict.partial ? "unmeasured" : "green";
}

/**
 * Green only when nothing is red, no metric rests on cases that could not run, and both hard metrics
 * were measured: a run without capture cases must not let a new extractor go live (§10 step 4).
 */
function outcomeOf(verdicts: readonly MetricVerdict[], stillRed: boolean): RunOutcome {
  if (verdicts.some((v) => v.status === "red")) return "red";
  const hardMeasured = HARD_QUALITY_METRICS.every((metric) => verdicts.some((v) => v.metric === metric && v.status === "green"));
  const partial = verdicts.some((v) => v.partial);
  return !hardMeasured || partial || stillRed ? "incomplete" : "green";
}
