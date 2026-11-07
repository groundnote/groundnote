import { handoffKey, type HandoffConnector, type HandoffItem, type HandoffStatusEvent, type OutboundEntry } from "../connector.js";
import type { EntryRef } from "../kinds.js";
import type { HandoffPort, HandoffResult } from "../ports.js";

const AT = "2026-01-01T00:00:00.000Z";

/** A commitment as the fake knows it; only a confirmed, open one can go. */
export interface FakeCommitment {
  item: HandoffItem;
  confirmed: boolean;
  open: boolean;
}

/** The outbound order of the contract: log first, ask by key, create only then. */
export class FakeHandoffPort implements HandoffPort {
  readonly reports: { scope: string; commitment: EntryRef; external: { system: string; ref: string } }[] = [];
  readonly events: { scope: string; event: HandoffStatusEvent }[] = [];
  private readonly commitments = new Map<string, FakeCommitment>();
  private readonly log = new Map<string, OutboundEntry>();

  constructor(private readonly target: HandoffConnector | null) {}

  add(commitment: EntryRef, value: FakeCommitment): void {
    this.commitments.set(commitment, value);
  }

  async handoff(scope: string, commitment: EntryRef): Promise<HandoffResult> {
    const known = this.commitments.get(commitment);
    if (this.target === null) return { outcome: "refused", code: "no-target" };
    if (known?.confirmed !== true) return { outcome: "refused", code: "not-confirmed" };
    if (!known.open) return { outcome: "refused", code: "not-open" };
    const key = handoffKey(scope, commitment);
    const reported = this.reports.find((report) => handoffKey(report.scope, report.commitment) === key);
    if (reported !== undefined) return { outcome: "already-there", external_ref: reported.external.ref };
    const entry: OutboundEntry = this.log.get(key) ?? { key, connector: "fake", entry: commitment, state: "pending", external_ref: null, attempts: 0, updated_at: AT };
    this.log.set(key, { ...entry, attempts: entry.attempts + 1 });
    const found = await this.target.findByKey(key);
    if (found !== null) {
      this.log.set(key, { ...entry, state: "created", external_ref: found, attempts: entry.attempts + 1 });
      return { outcome: "already-there", external_ref: found };
    }
    const created = await this.target.create(known.item, key);
    this.log.set(key, { ...entry, state: "created", external_ref: created, attempts: entry.attempts + 1 });
    return { outcome: "created", external_ref: created };
  }

  report(scope: string, commitment: EntryRef, external: { system: string; ref: string }): Promise<void> {
    this.reports.push({ scope, commitment, external });
    return Promise.resolve();
  }

  statusChanged(scope: string, event: HandoffStatusEvent): Promise<void> {
    this.events.push({ scope, event });
    return Promise.resolve();
  }

  outbound(scope: string, commitment: EntryRef): Promise<OutboundEntry | null> {
    return Promise.resolve(this.log.get(handoffKey(scope, commitment)) ?? null);
  }
}
