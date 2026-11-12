import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { HolderId } from "../sealed/statements.js";
import { EventCode, holderEvent, SPOOL_FILE, type EventInput } from "./event-schema.js";
import type { HttpsTransport } from "./https.js";
import type { PinAlarm } from "./pins.js";
import { readSpool, SerialWriter, type OpenedState } from "./state.js";

/**
 * Notifier events of the holder (proposal §5.7, docs/architecture.md §16.14 4d-2): every stop, every recipient set it
 * pins, a fresh state, its alarms and a daily digest; the release events join with 4i, the re-seal events with 4j. The
 * form is `event-schema.ts`. Every event is spooled in `state_dir/spool/` first and sent in order; one queue keeps two
 * sends of the same line apart.
 */

/** Once a day: how many events of each code since the last digest, so a silent notifier path shows. */
export const HolderDigest = z
  .object({ v: z.literal(1), code: z.literal("sealed-holder-digest"), instance: ScopeName, holder: HolderId, counts: z.record(EventCode, z.number().int().min(0)), since: Instant, at: Instant })
  .strict();
export type HolderDigest = z.infer<typeof HolderDigest>;

export const DIGEST_INTERVAL_MS = 24 * 60 * 60_000;
/** Distinct alarm codes sent per poll; the rest go out as one event with their count (S1 of the 4d-2 review). */
export const MAX_ALARM_EVENTS = 8;
/** Alarm keys remembered per process; a host cannot grow the memory beyond this (S1). */
export const MAX_ALARM_KEYS = 1024;

/** Whether a key is seen for the first time in this process, remembering at most `limit` keys (the oldest go first). */
export class BoundedOnce {
  private readonly keys = new Set<string>();

  constructor(private readonly limit: number = MAX_ALARM_KEYS) {}

  first(key: string): boolean {
    if (this.keys.has(key)) return false;
    if (this.keys.size >= this.limit) {
      const oldest = this.keys.values().next();
      if (oldest.done !== true) this.keys.delete(oldest.value);
    }
    this.keys.add(key);
    return true;
  }

  get size(): number {
    return this.keys.size;
  }
}

/**
 * The events for the alarms of one poll: an alarm already reported in this process (code, scope and tier; not the
 * epoch, which a host chooses freely) is not repeated; several of one code become one event with their count, and
 * beyond `MAX_ALARM_EVENTS` codes the rest is one `sealed-holder-alarms` event with the count of what it stands for.
 */
export function alarmEvents(alarms: readonly PinAlarm[], once: BoundedOnce): EventInput[] {
  const byCode = new Map<string, PinAlarm[]>();
  for (const alarm of alarms) {
    if (!once.first(`${alarm.code} ${alarm.scope} ${alarm.tier ?? ""}`)) continue;
    byCode.set(alarm.code, [...(byCode.get(alarm.code) ?? []), alarm]);
  }
  const groups = [...byCode.values()];
  const events = groups.slice(0, MAX_ALARM_EVENTS).map((group): EventInput => {
    const [only] = group;
    return group.length === 1 && only !== undefined ? { code: only.code, scope: only.scope } : { code: group[0]?.code ?? "sealed-holder-alarms", count: group.length };
  });
  const rest = groups.slice(MAX_ALARM_EVENTS).reduce((sum, group) => sum + group.length, 0);
  if (rest > 0) events.push(rest === 1 ? { code: "sealed-holder-alarms" } : { code: "sealed-holder-alarms", count: rest });
  return events;
}

export class Notifier {
  private counts: Record<string, number> = {};
  private since: Date;
  private readonly queue = new SerialWriter();

  constructor(
    private readonly deps: { url: string; instance: string; holder: string; transport: HttpsTransport; state: OpenedState; now: () => Date; signal?: AbortSignal },
  ) {
    this.since = deps.now();
  }

  /** Spools one event after the ones before it and sends the spool. */
  emit(input: EventInput): Promise<void> {
    return this.queue.run(async () => {
      const event = holderEvent(input, { instance: this.deps.instance, holder: this.deps.holder, at: this.deps.now() });
      this.counts[event.code] = (this.counts[event.code] ?? 0) + 1;
      await this.deps.state.appendSpool(SPOOL_FILE, JSON.stringify(event));
      await this.send();
    });
  }

  /** Sends the spool in order and keeps what is left from the first failure on. */
  flush(): Promise<void> {
    return this.queue.run(() => this.send());
  }

  /** Waits for every task queued so far; with `signal` aborted, a send in flight ends at once (S9/R7). */
  drain(): Promise<void> {
    return this.queue.run(() => undefined);
  }

  private async send(): Promise<void> {
    const lines = readSpool(this.deps.state.dir, SPOOL_FILE);
    let sent = 0;
    for (const line of lines) {
      const result = await this.deps.transport({ method: "POST", url: this.deps.url, body: line, ...(this.deps.signal === undefined ? {} : { signal: this.deps.signal }) });
      if (!result.ok) break;
      sent += 1;
    }
    if (sent > 0) await this.deps.state.rewriteSpool(SPOOL_FILE, lines.slice(sent));
  }

  /** The daily digest once `DIGEST_INTERVAL_MS` passed since the last one (or the start); spooled like an event. */
  digestIfDue(): Promise<void> {
    return this.queue.run(async () => {
      const now = this.deps.now();
      if (now.getTime() - this.since.getTime() < DIGEST_INTERVAL_MS) return;
      const digest = HolderDigest.parse({ v: 1, code: "sealed-holder-digest", instance: this.deps.instance, holder: this.deps.holder, counts: this.counts, since: this.since.toISOString(), at: now.toISOString() });
      this.counts = {};
      this.since = now;
      await this.deps.state.appendSpool(SPOOL_FILE, JSON.stringify(digest));
      await this.send();
    });
  }
}
