import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { HolderId, OpId, SealedRef } from "../sealed/statements.js";
import type { HttpsTransport } from "./https.js";
import { readSpool, type OpenedState } from "./state.js";

/**
 * Notifier events of the holder (proposal §5.7, docs/architecture.md §16.14 4d-2): every stop, every recipient set it
 * pins, its alarms and a daily digest; the release events join with 4i, the re-seal events with 4j. An event carries
 * code, instance, scope, holder, op, ref, reason and time in UTC, never a value, label or subject: the strict schema
 * has no field for one. A failed send is spooled in `state_dir/spool/` and retried in order.
 */

const Code = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);

export const HolderEvent = z
  .object({
    v: z.literal(1),
    code: Code,
    instance: z.string().min(1).max(128),
    holder: HolderId,
    scope: ScopeName.nullable(),
    op: OpId.nullable(),
    ref: SealedRef.nullable(),
    reason: Code.nullable(),
    at: Instant,
  })
  .strict();
export type HolderEvent = z.infer<typeof HolderEvent>;

/** Once a day: how many events of each code since the last digest, so a silent notifier path shows. */
export const HolderDigest = z
  .object({ v: z.literal(1), code: z.literal("sealed-holder-digest"), instance: z.string().min(1).max(128), holder: HolderId, counts: z.record(Code, z.number().int().min(0)), since: Instant, at: Instant })
  .strict();
export type HolderDigest = z.infer<typeof HolderDigest>;

export const SPOOL_FILE = "events.jsonl";
export const DIGEST_INTERVAL_MS = 24 * 60 * 60_000;

export interface EventInput {
  code: string;
  scope?: string;
  op?: string;
  ref?: string;
  reason?: string;
}

export class Notifier {
  private counts: Record<string, number> = {};
  private since: Date;

  constructor(
    private readonly deps: { url: string; instance: string; holder: string; transport: HttpsTransport; state: OpenedState; now: () => Date },
  ) {
    this.since = deps.now();
  }

  /** Sends one event after the spooled ones, or spools it when the notifier does not take it. */
  async emit(input: EventInput): Promise<void> {
    const event = HolderEvent.parse({
      v: 1,
      code: input.code,
      instance: this.deps.instance,
      holder: this.deps.holder,
      scope: input.scope ?? null,
      op: input.op ?? null,
      ref: input.ref ?? null,
      reason: input.reason ?? null,
      at: this.deps.now().toISOString(),
    });
    this.counts[event.code] = (this.counts[event.code] ?? 0) + 1;
    await this.deps.state.appendSpool(SPOOL_FILE, JSON.stringify(event));
    await this.flush();
  }

  /** Sends the spool in order and keeps what is left from the first failure on. */
  async flush(): Promise<void> {
    const lines = readSpool(this.deps.state.dir, SPOOL_FILE);
    let sent = 0;
    for (const line of lines) {
      const result = await this.deps.transport({ method: "POST", url: this.deps.url, body: line });
      if (!result.ok) break;
      sent += 1;
    }
    if (sent > 0) await this.deps.state.rewriteSpool(SPOOL_FILE, lines.slice(sent));
  }

  /** The daily digest once `DIGEST_INTERVAL_MS` passed since the last one (or the start); spooled like an event. */
  async digestIfDue(): Promise<void> {
    const now = this.deps.now();
    if (now.getTime() - this.since.getTime() < DIGEST_INTERVAL_MS) return;
    const digest = HolderDigest.parse({ v: 1, code: "sealed-holder-digest", instance: this.deps.instance, holder: this.deps.holder, counts: this.counts, since: this.since.toISOString(), at: now.toISOString() });
    this.counts = {};
    this.since = now;
    await this.deps.state.appendSpool(SPOOL_FILE, JSON.stringify(digest));
    await this.flush();
  }
}
