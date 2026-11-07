import type { EntryKind } from "../kinds.js";
import { HARD_QUALITY_METRICS, type QualityGatePort, type QualityMetric } from "../ports.js";

/** Green until a test says otherwise. */
export class FakeQualityGate implements QualityGatePort {
  private readonly blocked = new Set<string>();
  private readonly paused = new Set<string>();
  private readonly metrics = new Map<string, QualityMetric[]>();

  block(scope: string, kind: EntryKind, metric: QualityMetric): void {
    this.blocked.add(`${scope} ${kind}`);
    this.metrics.set(scope, [...(this.metrics.get(scope) ?? []), metric]);
  }

  pauseProactive(scope: string, metric: QualityMetric): void {
    this.paused.add(scope);
    this.metrics.set(scope, [...(this.metrics.get(scope) ?? []), metric]);
  }

  /** A green run: every block of the scope lifts without any other step. */
  green(scope: string): void {
    for (const key of [...this.blocked]) if (key.startsWith(`${scope} `)) this.blocked.delete(key);
    this.paused.delete(scope);
    this.metrics.delete(scope);
  }

  isBlocked(scope: string, kind: EntryKind): boolean {
    return this.blocked.has(`${scope} ${kind}`);
  }

  adoptionPaused(scope: string): boolean {
    return this.red(scope).some((metric) => (HARD_QUALITY_METRICS as readonly QualityMetric[]).includes(metric));
  }

  proactivePaused(scope: string): boolean {
    return this.paused.has(scope);
  }

  red(scope: string): readonly QualityMetric[] {
    return this.metrics.get(scope) ?? [];
  }
}
