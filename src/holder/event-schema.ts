import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { HolderId, IntegrityField, OpId, SealedRef } from "../sealed/statements.js";

/**
 * The form of a notifier event (proposal §5.7, docs/architecture.md §16.14 4d-2): code, instance, scope, holder, op,
 * ref, reason, a count where one event stands for several alarms or blobs, and time in UTC; never a value, label or subject,
 * since the strict schema has no field for one. Apart from `events.ts`, so `state.ts` can spool the event of a fresh
 * state in the same step that makes it.
 */

export const EventCode = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);

export const HolderEvent = z
  .object({
    v: z.literal(1),
    code: EventCode,
    instance: ScopeName,
    holder: HolderId,
    scope: ScopeName.nullable(),
    op: OpId.nullable(),
    ref: SealedRef.nullable(),
    reason: EventCode.nullable(),
    // Two or more where one event stands for several alarms (4d-2); for the re-seal (16.19 4j-4) the blobs a run
    // re-sealed, or skipped with one code, zero included.
    count: z.number().int().min(0).nullable(),
    // 16.16 4f-1e-2b-2 point 2 (decided by the coordinator, 2026-11-17): additive and null where they do not apply, `v`
    // stays 1. `fields` names the deviating fields of `sealed-manifest-mismatch` `values`, never a value (R8);
    // `manifest` names the manifest `sealed-manifest-accepted` binds.
    fields: z.array(IntegrityField).nullable(),
    manifest: z.object({ seq: z.number().int().min(1), at: Instant }).strict().nullable(),
    at: Instant,
  })
  .strict();
export type HolderEvent = z.infer<typeof HolderEvent>;

export interface EventInput {
  code: string;
  scope?: string;
  op?: string;
  ref?: string;
  reason?: string;
  count?: number;
  fields?: readonly IntegrityField[];
  manifest?: { seq: number; at: string };
}

/** The spool of events not yet sent, `state_dir/spool/events.jsonl`. */
export const SPOOL_FILE = "events.jsonl";

export function holderEvent(input: EventInput, from: { instance: string; holder: string; at: Date }): HolderEvent {
  return HolderEvent.parse({
    v: 1,
    code: input.code,
    instance: from.instance,
    holder: from.holder,
    scope: input.scope ?? null,
    op: input.op ?? null,
    ref: input.ref ?? null,
    reason: input.reason ?? null,
    count: input.count ?? null,
    fields: input.fields ?? null,
    manifest: input.manifest ?? null,
    at: from.at.toISOString(),
  });
}
