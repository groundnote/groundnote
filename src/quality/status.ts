import type { QualityGatePort, QualityMetric } from "../contracts/ports.js";

/** What `/v1/status` shows of the gate for the scopes a grant holds; metric names only. */
export interface ScopeQuality {
  scope: string;
  red: readonly QualityMetric[];
  adoption_paused: boolean;
  proactive_paused: boolean;
}

export function qualityOf(gate: QualityGatePort, scopes: readonly string[]): ScopeQuality[] {
  return scopes.map((scope) => ({ scope, red: gate.red(scope), adoption_paused: gate.adoptionPaused(scope), proactive_paused: gate.proactivePaused(scope) }));
}

export interface QualityFinding {
  status: "ok" | "warn" | "fail" | "skip";
  message: string;
  remedy?: string;
}

/**
 * The `quality` line of `doctor` (§10 step 1); the integration adds the id to its table. Red fails, a
 * run older than `maxHours` or one that measured too little warns, no run at all is skipped.
 */
export function qualityFinding(
  input: { now: Date; maxHours: number; scopes: readonly { scope: string; red: readonly QualityMetric[]; last: { outcome: string; finishedAt: string } | null }[] },
): QualityFinding {
  const red = input.scopes.filter((s) => s.red.length > 0);
  if (red.length > 0) {
    return {
      status: "fail",
      message: red.map((s) => `${s.scope}: ${s.red.join(", ")}`).join("; "),
      remedy: "auto-adoption is held for these; a green nightly run lifts it (groundnote eval run)",
    };
  }
  const ran = input.scopes.filter((s) => s.last !== null);
  if (ran.length === 0) return { status: "skip", message: "no quality run yet" };
  const stale = ran.filter((s) => s.last !== null && input.now.getTime() - Date.parse(s.last.finishedAt) > input.maxHours * 3_600_000);
  const partial = ran.filter((s) => s.last?.outcome === "incomplete");
  if (stale.length > 0 || partial.length > 0) {
    const names = [...new Set([...stale, ...partial].map((s) => s.scope))].join(", ");
    return { status: "warn", message: `quality run stale or incomplete: ${names}`, remedy: "check the nightly quality timer and the eval set" };
  }
  return { status: "ok", message: `${String(ran.length)} scope(s) green` };
}
