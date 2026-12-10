import type { ReleaseLinks } from "../domain/release-links.js";
import type { SourceVersionListener } from "../contracts/ports.js";
import { z } from "zod";
import type { Config } from "../config/file.js";
import { isProviderFeeder, type FeederSecrets, type GraphFeederConfig, type JamieFeederConfig } from "../config/feeders.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { Db } from "../db/connection.js";
import { hasTombstone, latestSourceVersion, sourceOwner } from "../domain/source-read.js";
import { isSourceRefusal } from "../domain/source-schemas.js";
import type { Logger } from "../log.js";
import type { FeedersStatus, RefreshAnswer } from "../ops/schemas.js";
import { noteDropped, noteReplaced, openScope, recordStored, storeRequest, type IngestDeps, type RefreshStanding } from "./ingest.js";
import { graphRunner } from "./graph-worker.js";
import { jamieClient, type JamieClient } from "./jamie-client.js";
import { jobControl, retryAt, type JobControl } from "./job-control.js";
import { buildJamieRequest, isFinished, isTranscriptBlank, type JamieMeeting } from "./jamie-transcript.js";
import {
  CATCH_UP_AUTH,
  CATCH_UP_FAILED,
  clearFinding,
  cursorAt,
  dueJobs,
  dueWatches,
  EVENTS_STREAM,
  jobCodes,
  jobCounts,
  purgeFinalJobs,
  recordFinding,
  routeChangedSources,
  subscriptionRows,
  unroutedJobs,
  watchCounts,
  watchOfExternal,
  type FeederCounters,
  type JobRow,
} from "./ops-tables.js";
import type { FetchLike, ProviderFailure } from "./provider-http.js";
import { routeMeeting } from "./routing.js";
import { catchUp, checkMeeting, retryWatch, scheduleAfterCheck, WATCH_RETRY_MS, type Checked } from "./watch.js";

/**
 * `tick()` and `refresh()` (docs/feeders.md §9, §12): one job, watch or catch-up at a time, each awaited.
 * Nothing here has a clock or a timer of its own; `main.ts` calls `tick()` every 30 s.
 */

const HOUR_MS = 3_600_000;
const FINAL_JOBS_KEPT_MS = 30 * 24 * HOUR_MS;
const SILENT_AFTER_MS = 48 * HOUR_MS;
const WAIT_MS = 600_000;
const JobLocator = z.object({
  start_time: z.string().optional(),
  user_id: z.string().optional(),
  meeting_id: z.string().optional(),
  mailbox: z.string().optional(),
  message_id: z.string().optional(),
  candidates: z.array(z.string()).optional(),
});

export type RefreshOutcome = { kind: "not-found" } | { kind: "not-refreshable" } | { kind: "answer"; answer: RefreshAnswer };

export interface FeederWorker {
  tick(): Promise<void>;
  refresh(scope: string, sourceId: string): Promise<RefreshOutcome>;
  status(): Omit<FeedersStatus, "runners">;
  /** No new tick starts; resolves when the running one has finished. */
  stop(): Promise<void>;
}

export interface WorkerDeps {
  ops: Db;
  scopes: ScopeStore;
  config: Config;
  secrets: FeederSecrets;
  counters: FeederCounters;
  fetch: FetchLike;
  now: () => Date;
  log: Logger;
  /** Package `extraction`: the job of each stored version, in the same transaction (docs/memory.md §2). */
  listener?: SourceVersionListener | undefined;
  /** What an adoption of a source refresh releases (D309), brought by the memory runtime. */
  release: ReleaseLinks | undefined;
  /** The standing discard policy's writer and the gate for a source refresh (D480, S4), brought by the memory runtime. */
  standing?: RefreshStanding;
}

function clientsOf(deps: WorkerDeps): Map<string, JamieClient> {
  const clients = new Map<string, JamieClient>();
  for (const feeder of deps.config.feeders) {
    const secrets = deps.secrets.get(feeder.id);
    if (feeder.kind !== "jamie" || secrets?.kind !== "jamie") continue;
    clients.set(feeder.id, jamieClient({ apiKey: secrets.apiKey, keyScope: feeder.key_scope, fetch: deps.fetch }));
  }
  return clients;
}

export function feederWorker(deps: WorkerDeps): FeederWorker {
  const ingest: IngestDeps = { ops: deps.ops, scopes: deps.scopes, config: deps.config, now: deps.now, log: deps.log, counters: deps.counters, listener: deps.listener, release: deps.release, ...(deps.standing === undefined ? {} : { standing: deps.standing }) };
  const clients = clientsOf(deps);
  const jamieFeeders = deps.config.feeders.filter((f): f is JamieFeederConfig => f.kind === "jamie");
  const graphFeeders = deps.config.feeders.filter((f): f is GraphFeederConfig => f.kind === "graph");
  const control: JobControl = jobControl(deps);
  const { isBlocked, block, inChain, setJob, later, waitOrEnd, retryWithBackoff, onFailure } = control;
  const catchUpNotBefore = new Map<string, number>();
  let running: Promise<void> | null = null;
  let stopped = false;
  const graph = graphRunner({ ...ingest, secrets: deps.secrets, fetch: deps.fetch, isStopped: () => stopped }, control);

  /** §9.1: `startTime` and `userId` of the delivery. Anything but exactly one hit never guesses. */
  async function findMeeting(job: JobRow, client: JamieClient, startTime: string, userId: string): Promise<string | null> {
    const list = await client.listMeetings(startTime);
    if (!list.ok) {
      onFailure(job, list);
      return null;
    }
    const at = Date.parse(startTime);
    const hits = list.value.filter((m) => m.userId === userId && Date.parse(m.startTime) === at);
    const [hit, ...others] = hits;
    if (hit === undefined) {
      waitOrEnd(job, "meeting-not-listed", "failed");
      return null;
    }
    if (others.length > 0) {
      setJob(job, { state: "ambiguous", code: null });
      return null;
    }
    return hit.id;
  }

  /** §9.2 to §9.4 for a meeting without a watch. */
  function storeMeeting(job: JobRow, feeder: JamieFeederConfig, meeting: JamieMeeting): void {
    const locator = { meeting_id: meeting.id };
    if (meeting.locked === true || !isFinished(meeting)) {
      waitOrEnd(job, meeting.locked === true ? "meeting-locked" : "meeting-not-ready", isTranscriptBlank(meeting) ? "empty" : "failed", locator);
      return;
    }
    if (isTranscriptBlank(meeting)) {
      setJob(job, { state: "empty", code: null, locator });
      return;
    }
    const route = routeMeeting(feeder, meeting.tags.map((tag) => tag.name));
    if (route.kind === "unrouted") {
      deps.log.warn("feeder-unrouted", { feeder: feeder.id, job: job.seq, reason: route.reason, candidates: route.candidates.length });
      setJob(job, { state: "unrouted", code: route.reason, locator: { ...locator, candidates: route.candidates } });
      return;
    }
    const db = openScope(ingest, route.scope);
    if (db === null) {
      setJob(job, { state: "waiting", code: "scope-unavailable", nextTry: later(WAIT_MS), scope: route.scope, locator });
      return;
    }
    const built = buildJamieRequest(meeting, { scope: route.scope, linkTemplate: feeder.link_template, limits: deps.config.limits });
    if (!built.ok) {
      setJob(job, { state: built.code === "source-invalid" || isSourceRefusal(built.code) ? "failed" : "parse-failed", code: built.code, locator });
      return;
    }
    noteReplaced(ingest, feeder.id, "jamie-meeting", built.replaced);
    noteDropped(ingest, feeder.id, built.dropped);
    const sourceId = built.request.source.id;
    const outcome = storeRequest(ingest, feeder.id, db, built.request);
    if (outcome.kind === "conflict") {
      setJob(job, { state: "conflict", code: "source-conflict", scope: route.scope, sourceId, locator });
      return;
    }
    if (outcome.kind === "foreign-copy") {
      setJob(job, { state: "foreign-copy", code: "duplicate-copy", scope: route.scope, sourceId, locator });
      return;
    }
    recordStored(ingest, feeder.id, { scope: route.scope, sourceId, externalId: meeting.id, sha: outcome.sha });
    setJob(job, { state: "stored", code: null, scope: route.scope, sourceId, locator });
  }

  async function runMeetingJob(job: JobRow, feeder: JamieFeederConfig, client: JamieClient, meetingId: string): Promise<void> {
    const locator = { meeting_id: meetingId };
    const watch = watchOfExternal(deps.ops, feeder.id, meetingId);
    if (watch !== undefined) {
      // Stored before, by another delivery or the catch-up: it stays in its scope (§11), so this is a re-check.
      const checked = await checkMeeting(ingest, { feeder, client, scope: watch.scope, sourceId: watch.source_id, meetingId, watch });
      if (checked.upstream === "unreachable" && checked.failure !== null) onFailure(job, checked.failure);
      else if (checked.upstream === "unreachable") setJob(job, { state: "waiting", code: "scope-unavailable", nextTry: later(WAIT_MS), scope: watch.scope, locator });
      else setJob(job, { state: "stored", code: null, scope: watch.scope, sourceId: watch.source_id, locator });
      return;
    }
    const answer = await client.getMeeting(meetingId);
    if (answer.ok) {
      storeMeeting(job, feeder, answer.value);
      return;
    }
    if (answer.kind === "invalid") setJob(job, { state: "failed", code: "source-invalid", locator });
    // A listed meeting that answers 404 has no documented meaning yet: retried, never a guess.
    else if (answer.kind === "not-found") retryWithBackoff(job, "upstream-unavailable");
    else onFailure(job, answer);
  }

  async function runJob(job: JobRow, feeder: JamieFeederConfig, client: JamieClient): Promise<void> {
    const locator = JobLocator.parse(JSON.parse(job.locator));
    let meetingId = locator.meeting_id ?? null;
    if (meetingId === null) {
      if (locator.start_time === undefined || locator.user_id === undefined) throw new Error("jamie job without a locator");
      meetingId = await findMeeting(job, client, locator.start_time, locator.user_id);
      if (meetingId === null) return;
    }
    const known = meetingId;
    await inChain(`jamie:${known}`, () => runMeetingJob(job, feeder, client, known));
  }

  async function runWatches(feeder: JamieFeederConfig, client: JamieClient): Promise<void> {
    for (const watch of dueWatches(deps.ops, feeder.id, deps.now())) {
      if (isBlocked(feeder.id) || stopped) return;
      try {
        const target = { feeder, client, scope: watch.scope, sourceId: watch.source_id, meetingId: watch.external_id, watch };
        await inChain(watch.source_id, async () => {
          const checked = await checkMeeting(ingest, target);
          scheduleAfterCheck(ingest, watch, "jamie-meeting", checked, control.watchRetryAt(checked, feeder.id, watch.failures));
        });
      } catch (error) {
        deps.log.error("feeder-job", { feeder: feeder.id, kind: "jamie-meeting", state: "stored", code: "internal", name: error instanceof Error ? error.name : typeof error });
        retryWatch(ingest, watch, "jamie-meeting", "internal", control.watchBackoffAt(watch.failures));
      }
    }
  }

  /** A look at Jamie's list that failed has no job that could say so (§12, §16.4); a 429 names its time and is no failure. */
  function noteCatchUpFailure(feeder: string, failure: ProviderFailure): void {
    if (failure.kind === "rate-limited") return;
    const refused = failure.kind === "auth-failed";
    clearFinding(deps.ops, feeder, refused ? CATCH_UP_FAILED : CATCH_UP_AUTH);
    const code = refused ? "auth-failed" : failure.kind === "invalid" ? "source-invalid" : "upstream-unavailable";
    recordFinding(deps.ops, { feeder, kind: "jamie-meeting", dedupe: refused ? CATCH_UP_AUTH : CATCH_UP_FAILED, locator: {}, state: "failed", code }, deps.now());
  }

  async function runCatchUp(feeder: JamieFeederConfig, client: JamieClient): Promise<void> {
    if ((catchUpNotBefore.get(feeder.id) ?? 0) > deps.now().getTime()) return;
    const result = await catchUp(ingest, feeder, client, (meetingId) => watchOfExternal(deps.ops, feeder.id, meetingId) !== undefined);
    if (!result.ran) return;
    if (result.failure === null) {
      clearFinding(deps.ops, feeder.id, CATCH_UP_AUTH);
      clearFinding(deps.ops, feeder.id, CATCH_UP_FAILED);
      return;
    }
    const { failure } = result;
    if (failure.kind === "auth-failed") deps.log.warn("feeder-auth-failed", { feeder: feeder.id });
    noteCatchUpFailure(feeder.id, failure);
    const at = failure.kind === "rate-limited" ? retryAt(failure.retry, deps.now()) : later(WATCH_RETRY_MS);
    if (failure.kind === "rate-limited") block(feeder.id, at);
    catchUpNotBefore.set(feeder.id, at.getTime());
  }

  async function runFeeder(feeder: JamieFeederConfig, client: JamieClient): Promise<void> {
    for (const job of dueJobs(deps.ops, feeder.id, deps.now())) {
      if (isBlocked(feeder.id) || stopped) return;
      await control.guarded(job, () => runJob(job, feeder, client));
    }
    await runWatches(feeder, client);
    if (!isBlocked(feeder.id) && !stopped) await runCatchUp(feeder, client);
  }

  async function runTick(): Promise<void> {
    purgeFinalJobs(deps.ops, new Date(deps.now().getTime() - FINAL_JOBS_KEPT_MS));
    for (const feeder of jamieFeeders) {
      const client = clients.get(feeder.id);
      if (client === undefined || isBlocked(feeder.id)) continue;
      await runFeeder(feeder, client);
    }
    for (const feeder of graphFeeders) {
      if (!isBlocked(feeder.id) && !stopped) await graph.run(feeder);
    }
  }

  function answerOf(db: Db, sourceId: string, checked: Checked): RefreshAnswer {
    const refresh = checked.refresh;
    if (refresh !== null) {
      const rules = refresh.rules.map((rule) => ({ ref: rule.ref, action: rule.action, ...(rule.links === undefined ? {} : { links: rule.links }) }));
      return { source: refresh.source, version_before: refresh.version_before, version_after: refresh.version_after, upstream: "ok", changes: refresh.changes, rules };
    }
    const version = latestSourceVersion(db, sourceId);
    if (version === undefined) throw new Error("checked source has no version");
    return { source: sourceId, version_before: version, version_after: version, upstream: checked.upstream, changes: [], rules: [] };
  }

  return {
    tick() {
      if (running !== null || stopped) return Promise.resolve();
      const started = runTick().finally(() => {
        running = null;
      });
      running = started;
      return started;
    },

    async refresh(scope, sourceId) {
      const db = deps.scopes.open(scope);
      const owner = sourceOwner(db, sourceId);
      if (owner === undefined) return { kind: "not-found" };
      const id = owner.feeder.startsWith("feeder:") ? owner.feeder.slice("feeder:".length) : null;
      if (hasTombstone(db, `source/${sourceId}`)) return { kind: "not-refreshable" };
      const graphFeeder = graphFeeders.find((f) => f.id === id);
      if (graphFeeder !== undefined) {
        const checking = graph.refresh(graphFeeder, scope, sourceId);
        if (checking === null) return { kind: "not-refreshable" };
        const checked = await checking;
        return { kind: "answer", answer: answerOf(db, sourceId, checked) };
      }
      const feeder = jamieFeeders.find((f) => f.id === id);
      const client = feeder === undefined ? undefined : clients.get(feeder.id);
      if (feeder === undefined || client === undefined || owner.kind !== "jamie") return { kind: "not-refreshable" };
      const meetingId = sourceId.slice("jamie:".length);
      return inChain(sourceId, async () => {
        const watch = watchOfExternal(deps.ops, feeder.id, meetingId);
        const checked = await checkMeeting(ingest, { feeder, client, scope, sourceId, meetingId, watch });
        return { kind: "answer", answer: answerOf(db, sourceId, checked) };
      });
    },

    status() {
      const now = deps.now();
      return {
        feeders: deps.config.feeders.filter(isProviderFeeder).map((feeder) => {
          const lastEvent = cursorAt(deps.ops, feeder.id, EVENTS_STREAM) ?? null;
          const quietSince = Date.parse(lastEvent ?? deps.counters.since);
          const scopes = feeder.kind === "jamie" ? [...feeder.routes.map((r) => r.scope), ...(feeder.default_scope === undefined ? [] : [feeder.default_scope])] : feeder.mailboxes.map((m) => m.scope);
          return {
            id: feeder.id,
            kind: feeder.kind,
            scopes: [...new Set(scopes)].sort(),
            last_event_at: lastEvent,
            silent: now.getTime() - quietSince >= SILENT_AFTER_MS,
            jobs: jobCounts(deps.ops, feeder.id),
            job_codes: jobCodes(deps.ops, feeder.id),
            counters: deps.counters.of(feeder.id),
            counters_since: deps.counters.since,
            subscriptions: subscriptionRows(deps.ops, feeder.id),
            watches: watchCounts(deps.ops, feeder.id, now),
            unrouted: unroutedJobs(deps.ops, feeder.id).map((job) => {
              const locator = JobLocator.parse(JSON.parse(job.locator));
              const mail = locator.mailbox === undefined || locator.message_id === undefined ? null : `${locator.mailbox}/${locator.message_id}`;
              return { external_id: locator.meeting_id ?? mail, reason: job.code === "ambiguous-tags" ? ("ambiguous-tags" as const) : ("no-route" as const), scopes: locator.candidates ?? [], since: job.created_at };
            }),
            route_changed: routeChangedSources(deps.ops, feeder.id),
          };
        }),
      };
    },

    async stop() {
      stopped = true;
      await running;
    },
  };
}
