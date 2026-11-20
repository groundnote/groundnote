import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import type { ReleaseTask } from "../sealed/channel.js";
import { HolderId } from "../sealed/statements.js";
import { EventCode, holderEvent, SPOOL_FILE, type EventInput } from "./event-schema.js";
import type { HttpsTransport } from "./https.js";
import type { HeldOutcome, RefusedOutcome } from "./outcomes.js";
import type { PinAlarm } from "./pins.js";
import type { Denied } from "./release.js";
import type { DroppedReport } from "./reports.js";
import type { ResealReport } from "./reseal.js";
import type { CallerRelease, EndpointRelease } from "./sinks.js";
import { readSpool, SerialWriter, type OpenedState } from "./state.js";

/**
 * Notifier events of the holder (proposal §5.7, docs/architecture.md §16.14 4d-2): every stop, every recipient set it
 * pins, a fresh state, its alarms and a daily digest; the release events of 4i and the re-seal events of 4j. The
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

/**
 * The alarms a host can raise without a signature (16.18 4i-6b, w9): a blob, a structure or dates it serves differently
 * under an operation and a confirmation it holds already; `sealed-dates-mismatch` needs no signature at all, since a
 * pinned version's other or missing statement or days deny. `sealed-release-hash-pin` since 4j (j2 of 16.19): once the
 * pin followed a map, the host still holds generation 1 and the confirmation naming it, so it can serve that blob under
 * every operation it holds. Each goes out once per operation and code in the process; every other alarm of a denial
 * goes out each time.
 */
export const UNSIGNED_ALARMS: ReadonlySet<string> = new Set(["sealed-dates-pin-behind", "sealed-blob-mismatch", "sealed-blob-structure", "sealed-dates-mismatch", "sealed-release-hash-pin"]);

/**
 * The host's codes of a 409 for an outcome that an event names as they are (S1 of the 4i-6a security review);
 * `sealed-outcome-journal-behind` has its own event and never comes here.
 */
export const REFUSED_CODES: ReadonlySet<string> = new Set(["sealed-outcome-exists"]);

/** The reason of an event for a host's code outside a fixed list or the form of a code. */
export const OTHER_CODE = "other";

/** What one release answered, by its sink. */
export type ReleaseAnswer = { sink: "endpoint"; result: EndpointRelease } | { sink: "caller"; result: CallerRelease };

type Place = Pick<EventInput, "scope" | "op" | "ref">;

const placeOf = (task: Pick<ReleaseTask, "scope" | "op" | "ref">): Place => ({ scope: task.scope, op: task.op, ref: task.ref });

/**
 * A denial: `sealed-release-denied` with its code as reason (w24 tells by it), and its alarm (w9). A denial from the
 * memory names, and is throttled by, the request that was checked, not the one that asked again under its release id.
 */
function deniedEvents(asked: Place, denied: Denied, once: Pick<BoundedOnce, "first">): EventInput[] {
  const place = denied.checked === undefined ? asked : placeOf(denied.checked);
  const events: EventInput[] = [{ code: "sealed-release-denied", ...place, reason: denied.code }];
  const { alarm } = denied;
  if (alarm !== null && (!UNSIGNED_ALARMS.has(alarm) || once.first(`release-alarm ${place.op ?? ""} ${alarm}`))) events.push({ code: alarm, ...place });
  return events;
}

/**
 * What a sink came to after the release: an endpoint that failed (c1 of 4i-4), a delivery whose report was lost before
 * the report spool (w16), a `caller` value the host did not take. A report the spool drops later is `unreportedEvents`'.
 */
function sinkEvents(place: Place, answer: ReleaseAnswer): EventInput[] {
  if (answer.sink === "caller") {
    const { result } = answer;
    if (result.verdict === "denied" || result.delivery.delivered) return [];
    return [{ code: "sealed-caller-undelivered", ...place, reason: result.delivery.code }];
  }
  const { result } = answer;
  if (result.verdict === "denied") return [];
  if (!result.delivery.delivered) return [{ code: "sealed-endpoint-failed", ...place, reason: result.delivery.code }];
  return result.report === "lost" ? [{ code: "sealed-release-unreported", ...place }] : [];
}

/**
 * The events of one release (proposal §5.7, a6; 16.18 4i-6b, w11, w9, w15, w16, w24), from the task's scope, `op` and
 * `ref` and the codes of what it answered, never a value, label or subject: `sealed-release` once per entry and
 * requester in the process, a denial with its code and its alarm, and what the sink came to.
 */
export function releaseEvents(task: Pick<ReleaseTask, "scope" | "op" | "ref" | "requester">, answer: ReleaseAnswer, once: Pick<BoundedOnce, "first">): EventInput[] {
  const place = placeOf(task);
  if (answer.result.verdict === "denied") return deniedEvents(place, answer.result, once);
  const entry = task.ref.replace(/@\d+$/, "");
  const first: EventInput[] = once.first(`release ${entry} ${task.requester.grant}`) ? [{ code: "sealed-release", ...place }] : [];
  return [...first, ...sinkEvents(place, answer)];
}

/** A spool found broken by a release, also after its value was delivered (w12, S4 of the 4i-6a security review): once per release id. */
export function spoolBrokenEvents(task: Pick<ReleaseTask, "scope" | "op" | "ref" | "release_id">, once: Pick<BoundedOnce, "first">): EventInput[] {
  return once.first(`spool-broken ${task.release_id}`) ? [{ code: "sealed-holder-outcome-spool-broken", ...placeOf(task) }] : [];
}

/**
 * An outcome the host answered 409 and the holder dropped (w13): `sealed-holder-journal-behind` (d4), or
 * `sealed-release-outcome-refused` for a `released` one (S3); the host's code only from `REFUSED_CODES` (S1).
 */
export function refusedEvents(refused: RefusedOutcome): EventInput[] {
  if (refused.code === "sealed-outcome-journal-behind") return [{ code: "sealed-holder-journal-behind" }];
  if (refused.outcome !== "released") return [];
  return [{ code: "sealed-release-outcome-refused", reason: refused.code !== null && REFUSED_CODES.has(refused.code) ? refused.code : OTHER_CODE }];
}

/**
 * The events of one re-seal run (16.19 4j-4, a6), from its report after the run, content-free: `sealed-reseal-started`,
 * per skip code one `sealed-reseal-skipped` with the code as `reason` and the number of blobs as `count`, and
 * `sealed-reseal-ended` with the re-sealed blobs as `count` or `sealed-reseal-halted` with its reason. A skip code of
 * `UNSIGNED_ALARMS` is also its alarm (16.14 4j), once per scope and code in the process, as a host can raise it at
 * every run. A run that did not start, or that the host refused, has none.
 */
export function resealEvents(scope: string, report: ResealReport, once: Pick<BoundedOnce, "first">): EventInput[] {
  if (report.verdict === "off" || report.verdict === "refused") return [];
  const byCode = new Map<string, number>();
  for (const skipped of report.skipped) byCode.set(skipped.code, (byCode.get(skipped.code) ?? 0) + 1);
  const skips = [...byCode].flatMap(([code, count]): EventInput[] => {
    const skipped: EventInput = { code: "sealed-reseal-skipped", scope, reason: code, count };
    return UNSIGNED_ALARMS.has(code) && once.first(`reseal-alarm ${scope} ${code}`) ? [skipped, { code, scope }] : [skipped];
  });
  const last: EventInput = report.verdict === "ended" ? { code: "sealed-reseal-ended", scope, count: report.resealed } : { code: "sealed-reseal-halted", scope, reason: report.reason };
  return [{ code: "sealed-reseal-started", scope }, ...skips, last];
}

/** A run that ended by an error `resealScope` threw (a write of the state, `sealed-hash-pin-conflict`): halted with its code. */
export function resealFailedEvents(scope: string, code: string): EventInput[] {
  return [{ code: "sealed-reseal-halted", scope, reason: EventCode.safeParse(code).success ? code : OTHER_CODE }];
}

/**
 * The delivery reports one pass of the report spool dropped for good (issue #411): `sealed-release-report-refused` for
 * a final refusal of the host, with the host's code as `reason` in the form of an event code, else `other`, and
 * `sealed-release-unreported` for a drop of the holder's own (bound, age, broken line), so a host cannot pass off its
 * refusal as the holder's (S1 of the #411 security review). One event per code and reason: with its scope and op for a
 * single report, else with the number of reports as `count` (V2 of the #411 review: an expiry drops up to
 * `REPORT_SPOOL_LINES` at once, and the event spool has no bound of its own).
 */
export function unreportedEvents(dropped: readonly DroppedReport[]): EventInput[] {
  const groups = new Map<string, { code: string; reason: string; items: DroppedReport[] }>();
  for (const item of dropped) {
    const code = item.by === "host" ? "sealed-release-report-refused" : "sealed-release-unreported";
    const reason = EventCode.safeParse(item.reason).success ? item.reason : OTHER_CODE;
    const key = `${code} ${reason}`;
    const group = groups.get(key) ?? { code, reason, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ code, reason, items }): EventInput => {
    const [only] = items;
    if (items.length > 1 || only === undefined) return { code, reason, count: items.length };
    return { code, ...(only.scope === null ? {} : { scope: only.scope }), ...(only.op === null ? {} : { op: only.op }), reason };
  });
}

/** An outcome answered 4xx but 409 that holds up the spool (w14): once per release id, the host's code bounded to the form of a code. */
export function heldEvents(held: HeldOutcome, once: Pick<BoundedOnce, "first">): EventInput[] {
  if (!once.first(`outcome-held ${held.release_id}`)) return [];
  return [{ code: "sealed-holder-outcome-held", reason: held.code !== null && EventCode.safeParse(held.code).success ? held.code : OTHER_CODE }];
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
