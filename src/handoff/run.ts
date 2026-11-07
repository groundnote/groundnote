import type { KnowledgeReadPort } from "../contracts/ports.js";
import type { HandoffService } from "./service.js";

/** One commitment that did not go, by ref and error class; never a message, which may quote a foreign answer. */
export interface HandoffFailure {
  ref: string;
  error: string;
}

/**
 * Hands off what `GET /v1/open?handoff=pending` lists: confirmed, open, not yet handed off. A failure of
 * one commitment does not stop the others and is returned, so the caller logs and retries it; its ledger
 * row stays `pending`, and the next run asks `findByKey` first.
 */
export async function handOffPending(service: HandoffService, knowledge: KnowledgeReadPort, scope: string): Promise<{ handed: number; failed: HandoffFailure[] }> {
  const open = await knowledge.open({ scope, handoff: "pending", limit: 200 });
  let handed = 0;
  const failed: HandoffFailure[] = [];
  for (const { line } of open.commitments.items) {
    try {
      const result = await service.handoff(scope, line.ref);
      if (result.outcome !== "refused") handed += 1;
    } catch (error) {
      failed.push({ ref: line.ref, error: error instanceof Error ? error.name : typeof error });
    }
  }
  return { handed, failed };
}

/**
 * The daily reconciliation (docs/memory.md §8): reads every handed-off task fresh, because a webhook can
 * be lost, and reports its status. `read` answers null for a task that left the list.
 */
export async function reconcileHandoffs(service: HandoffService, scope: string, system: string, read: (ref: string) => Promise<{ status: string; due: string | null } | null>, now: () => Date): Promise<{ read: number; failed: HandoffFailure[] }> {
  let count = 0;
  const failed: HandoffFailure[] = [];
  for (const { external_ref } of service.handedOff(scope)) {
    try {
      const state = await read(external_ref);
      count += 1;
      if (state === null) continue;
      const at = now().toISOString();
      await service.statusChanged(scope, { system, external_ref, change: { field: "status", value: state.status }, at });
    } catch (error) {
      failed.push({ ref: external_ref, error: error instanceof Error ? error.name : typeof error });
    }
  }
  return { read: count, failed };
}
