import type { JamieFeederConfig } from "../config/feeders.js";
import type { Db } from "../db/connection.js";
import { recordSourceEvent } from "../domain/sources.js";
import { feederName, FINISHED_STEP, nextCheckAt, noteDropped, noteReplaced, openScope, requestSha, storeRequest, type IngestDeps, type StoredRefresh } from "./ingest.js";
import type { JamieClient } from "./jamie-client.js";
import { buildJamieRequest, isFinished, isTranscriptBlank, type JamieMeeting } from "./jamie-transcript.js";
import { isSourceRefusal, type SourceRequest } from "../domain/source-schemas.js";
import { clearFinding, cursorAt, enqueueOrReviveTransient, insertWatch, JAMIE_LIST_STREAM, recordFinding, refusedFinding, requeueUnrouted, routeChangedFinding, setCursor, setWatchDeleted, setWatchSchedule, setWatchSha, watchConflictFinding, watchFailedFinding, type JobKind, type WatchRow } from "./ops-tables.js";
import type { ProviderFailure } from "./provider-http.js";
import { routeMeeting } from "./routing.js";

/**
 * The re-check of a stored source (docs/feeders.md §12): Jamie has no change event, so this is the main
 * way to notice a correction. One path for the schedule, for `sources refresh` and for a job whose
 * meeting already has a watch. Nothing is ever removed here; removal is `redact` only.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** A catch-up that met no answer tries again after this, and a watch after its first failure (§12). */
export const WATCH_RETRY_MS = 10 * MINUTE_MS;
const CATCH_UP_EVERY_MS = 6 * HOUR_MS;
const CATCH_UP_OVERLAP_MS = 24 * HOUR_MS;
/** For a source that has no watch and no answer yet: differs from any real hash, so the next answer goes to the store, which sees an identical repeat. */
const NO_SHA = "0".repeat(64);

export interface CheckTarget {
  feeder: JamieFeederConfig;
  client: JamieClient;
  scope: string;
  sourceId: string;
  meetingId: string;
  watch: WatchRow | undefined;
}

export type Checked =
  | { upstream: "ok"; refresh: StoredRefresh | null }
  | { upstream: "deleted"; refresh: null }
  | { upstream: "unreachable"; refresh: null; failure: ProviderFailure | null };

/** The answer gives no new version, and the stored one stands (§12). */
export function logStands(deps: IngestDeps, feeder: string, kind: JobKind, code: string): void {
  deps.log.info("feeder-job", { feeder, kind, state: "stored", code });
}

/** Without a watch row (§16.1) the row is written at the last step: only `sources refresh` reaches it again. */
function watchFor(deps: IngestDeps, target: CheckTarget): WatchRow {
  if (target.watch !== undefined) return target.watch;
  const row: WatchRow = {
    feeder: target.feeder.id,
    scope: target.scope,
    source_id: target.sourceId,
    external_id: target.meetingId,
    stored_at: deps.now().toISOString(),
    next_check: null,
    step: FINISHED_STEP,
    last_sha: NO_SHA,
    deleted_at: null,
    failures: 0,
  };
  insertWatch(deps.ops, row);
  return row;
}

function noteRoute(deps: IngestDeps, target: CheckTarget, meeting: JamieMeeting): void {
  const feeder = target.feeder.id;
  const dedupe = routeChangedFinding(target.meetingId);
  const route = routeMeeting(target.feeder, meeting.tags.map((tag) => tag.name));
  if (route.kind === "scope" && route.scope === target.scope) {
    clearFinding(deps.ops, feeder, dedupe);
    return;
  }
  recordFinding(deps.ops, { feeder, kind: "jamie-meeting", dedupe, locator: { meeting_id: target.meetingId }, scope: target.scope, sourceId: target.sourceId, state: "stored", code: "route-changed" }, deps.now());
  logStands(deps, feeder, "jamie-meeting", "route-changed");
}

export interface WatchedSource {
  feeder: string;
  kind: JobKind;
  externalId: string;
  locator: object;
  scope: string;
  sourceId: string;
}

/** §6.1a: the provider's newer answer cannot be stored, the old version stands, and this stays visible until it can. */
export function noteIfRefused(deps: IngestDeps, target: WatchedSource, code: string): void {
  if (!isSourceRefusal(code)) return;
  recordFinding(deps.ops, { feeder: target.feeder, kind: target.kind, dedupe: refusedFinding(target.externalId), locator: target.locator, scope: target.scope, sourceId: target.sourceId, state: "failed", code }, deps.now());
}

/** §12: the same hash writes nothing, a different one is a new version, and a refused store stays visible. */
export function storeIfChanged(deps: IngestDeps, target: WatchedSource, db: Db, watch: WatchRow, request: SourceRequest): Checked {
  clearFinding(deps.ops, target.feeder, refusedFinding(target.externalId));
  const conflict = watchConflictFinding(target.externalId);
  if (requestSha(request) === watch.last_sha) {
    clearFinding(deps.ops, target.feeder, conflict);
    return { upstream: "ok", refresh: null };
  }
  const outcome = storeRequest(deps, target.feeder, db, request);
  if (outcome.kind !== "stored") {
    const code = outcome.kind === "conflict" && outcome.reason === "auth-differs" ? "auth-changed" : "source-conflict";
    recordFinding(deps.ops, { feeder: target.feeder, kind: target.kind, dedupe: conflict, locator: target.locator, scope: target.scope, sourceId: target.sourceId, state: "conflict", code }, deps.now());
    return { upstream: "ok", refresh: null };
  }
  clearFinding(deps.ops, target.feeder, conflict);
  setWatchSha(deps.ops, watch, outcome.sha);
  return { upstream: "ok", refresh: outcome.refresh };
}

/** The provider says it is gone: noted once, nothing is removed. */
export function markDeleted(deps: IngestDeps, db: Db, watch: WatchRow, actor: string): void {
  if (watch.deleted_at !== null) return;
  recordSourceEvent(db, { sourceId: watch.source_id, kind: "deleted-upstream", actor, ref: null, at: deps.now() });
  setWatchDeleted(deps.ops, watch, deps.now());
}

export function markFound(deps: IngestDeps, db: Db, watch: WatchRow, actor: string): void {
  if (watch.deleted_at === null) return;
  recordSourceEvent(db, { sourceId: watch.source_id, kind: "restored-upstream", actor, ref: null, at: deps.now() });
  setWatchDeleted(deps.ops, watch, null);
}

function compareAndStore(deps: IngestDeps, target: CheckTarget, db: Db, watch: WatchRow, meeting: JamieMeeting): Checked {
  const feeder = target.feeder.id;
  const unusable = meeting.locked === true ? "meeting-locked" : !isFinished(meeting) ? "meeting-not-ready" : isTranscriptBlank(meeting) ? "transcript-blank" : null;
  if (unusable !== null) {
    logStands(deps, feeder, "jamie-meeting", unusable);
    return { upstream: "ok", refresh: null };
  }
  const source: WatchedSource = { feeder, kind: "jamie-meeting", externalId: target.meetingId, locator: { meeting_id: target.meetingId }, scope: target.scope, sourceId: target.sourceId };
  const built = buildJamieRequest(meeting, { scope: target.scope, linkTemplate: target.feeder.link_template, limits: deps.config.limits });
  if (!built.ok) {
    logStands(deps, feeder, "jamie-meeting", built.code);
    noteIfRefused(deps, source, built.code);
    return { upstream: "ok", refresh: null };
  }
  noteReplaced(deps, feeder, "jamie-meeting", built.replaced);
  noteDropped(deps, feeder, built.dropped);
  return storeIfChanged(deps, source, db, watch, built.request);
}

/** One look at the provider. Only the client's `not-found` reads as deleted; every unclear answer is `unreachable`. */
export async function checkMeeting(deps: IngestDeps, target: CheckTarget): Promise<Checked> {
  const db = openScope(deps, target.scope);
  if (db === null) return { upstream: "unreachable", refresh: null, failure: null };
  const answer = await target.client.getMeeting(target.meetingId);
  const actor = feederName(target.feeder.id);
  if (!answer.ok) {
    if (answer.kind !== "not-found") return { upstream: "unreachable", refresh: null, failure: answer };
    markDeleted(deps, db, watchFor(deps, target), actor);
    return { upstream: "deleted", refresh: null };
  }
  const watch = watchFor(deps, target);
  markFound(deps, db, watch, actor);
  noteRoute(deps, target, answer.value);
  return compareAndStore(deps, target, db, watch, answer.value);
}

/** What a look without an answer says about the watch; a 429 names its own time and is no failure of it. */
function failureCode(failure: ProviderFailure | null): string | null {
  if (failure === null) return "scope-unavailable";
  switch (failure.kind) {
    case "rate-limited":
      return null;
    case "auth-failed":
      return "auth-failed";
    case "invalid":
      return "source-invalid";
    case "unreachable":
      return "upstream-unavailable";
  }
}

/** The step stays and the look is tried again. A `code` stays visible as a finding until a look works (§12). */
export function retryWatch(deps: IngestDeps, watch: WatchRow, kind: JobKind, code: string | null, retryAt: Date): void {
  if (code !== null) {
    recordFinding(deps.ops, { feeder: watch.feeder, kind, dedupe: watchFailedFinding(watch.external_id), locator: { external_id: watch.external_id }, scope: watch.scope, sourceId: watch.source_id, state: "failed", code }, deps.now());
  }
  setWatchSchedule(deps.ops, watch, { step: watch.step, nextCheck: retryAt, failures: code === null ? watch.failures : watch.failures + 1 });
}

/** The schedule: an answer moves the step on and ends a finding, no answer leaves the step and tries again. */
export function scheduleAfterCheck(deps: IngestDeps, watch: WatchRow, kind: JobKind, checked: Checked, retryAt: Date): void {
  if (checked.upstream === "unreachable") {
    retryWatch(deps, watch, kind, failureCode(checked.failure), retryAt);
    return;
  }
  clearFinding(deps.ops, watch.feeder, watchFailedFinding(watch.external_id));
  const step = Math.min(watch.step + 1, FINISHED_STEP);
  setWatchSchedule(deps.ops, watch, { step, nextCheck: nextCheckAt(watch.stored_at, step), failures: 0 });
}

export type CatchUp = { ran: false } | { ran: true; failure: ProviderFailure | null };

/**
 * Every 6 h the list since the last stand minus a day; each meeting without a watch gets a job. A new
 * feeder's stand starts at its first tick, so its first look reaches a day before that; older history
 * comes through `sources import` (§4).
 */
export async function catchUp(deps: IngestDeps, feeder: JamieFeederConfig, client: JamieClient, hasWatch: (meetingId: string) => boolean): Promise<CatchUp> {
  const now = deps.now();
  const cursor = cursorAt(deps.ops, feeder.id, JAMIE_LIST_STREAM);
  if (cursor === undefined) {
    setCursor(deps.ops, feeder.id, JAMIE_LIST_STREAM, now);
    return { ran: false };
  }
  if (now.getTime() - Date.parse(cursor) < CATCH_UP_EVERY_MS) return { ran: false };
  const since = new Date(Date.parse(cursor) - CATCH_UP_OVERLAP_MS).toISOString();
  const answer = await client.listMeetings(since);
  if (!answer.ok) return { ran: true, failure: answer };
  for (const meeting of answer.value) {
    if (!hasWatch(meeting.id)) {
      enqueueOrReviveTransient(deps.ops, { feeder: feeder.id, kind: "jamie-meeting", dedupe: `meeting:${meeting.id}`, locator: { meeting_id: meeting.id } }, now);
    }
  }
  requeueUnrouted(deps.ops, feeder.id, now);
  setCursor(deps.ops, feeder.id, JAMIE_LIST_STREAM, now);
  return { ran: true, failure: null };
}

