import type { Db } from "../db/connection.js";
import type { Logger } from "../log.js";

/**
 * The only code naming the feeder tables of ops.sqlite (docs/feeders.md §5.7, AT10). Ids and codes
 * only, never content. Also the counters of rejected events, which stay in memory: a table would
 * let a forged request cause a write.
 */

export type JobKind = "jamie-meeting" | "graph-mail" | "graph-chats" | "graph-chat-day" | "graph-lifecycle";
export type JobState = "queued" | "waiting" | "stored" | "empty" | "unrouted" | "ambiguous" | "parse-failed" | "conflict" | "foreign-copy" | "failed";

export interface JobRow {
  seq: number;
  feeder: string;
  kind: JobKind;
  dedupe: string;
  locator: string;
  scope: string | null;
  source_id: string | null;
  state: JobState;
  code: string | null;
  attempts: number;
  next_try: string | null;
  created_at: string;
  updated_at: string;
}

export interface WatchRow {
  feeder: string;
  scope: string;
  source_id: string;
  external_id: string;
  stored_at: string;
  next_check: string | null;
  step: number;
  last_sha: string;
  deleted_at: string | null;
  /** Looks in a row that failed; the wait before the next one grows with it (§12). */
  failures: number;
}

export type WatchKey = Pick<WatchRow, "feeder" | "scope" | "source_id">;

const FINAL_STATES = "('stored','empty','ambiguous','parse-failed','conflict','foreign-copy','failed')";

/** A failed job these codes ended was stopped by an outage, not by what it read (§10.1, §12). */
const TRANSIENT_CODES = "('upstream-unavailable','internal','attachments-pending')";

/** Findings of {@link recordFinding}: not the outcome of a job but an open state, which its own success removes. */
export const CATCH_UP_AUTH = "catch-up-auth";
export const CATCH_UP_FAILED = "catch-up-failed";
export const refusedFinding = (externalId: string): string => `refused:${externalId}`;
export const routeChangedFinding = (externalId: string): string => `route-changed:${externalId}`;
export const watchConflictFinding = (externalId: string): string => `watch:${externalId}`;
export const watchFailedFinding = (externalId: string): string => `watch-failed:${externalId}`;
const IS_FINDING = `(dedupe IN ('${CATCH_UP_AUTH}','${CATCH_UP_FAILED}') OR dedupe GLOB '${refusedFinding("*")}' OR dedupe GLOB '${routeChangedFinding("*")}' OR dedupe GLOB '${watchConflictFinding("*")}' OR dedupe GLOB '${watchFailedFinding("*")}')`;

/** A new job; a job with the same `dedupe` stays as it is, so a replay is a no-op. */
export function enqueueJob(db: Db, job: { feeder: string; kind: JobKind; dedupe: string; locator: object; nextTry?: Date }, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO feeder_job (feeder, kind, dedupe, locator, state, next_try, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'queued', ?, ?, ?) ON CONFLICT (feeder, dedupe) DO NOTHING`,
  ).run(job.feeder, job.kind, job.dedupe, JSON.stringify(job.locator), job.nextTry?.toISOString() ?? null, at, at);
}

/**
 * A job that says "look again": while one is open it covers this request too, and a finished one
 * runs once more with a fresh deadline. Chat notifications and lifecycle events repeat for ever,
 * so their fixed `dedupe` must not turn the next one into a no-op.
 */
export function enqueueOrRevive(db: Db, job: { feeder: string; kind: JobKind; dedupe: string; locator: object }, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO feeder_job (feeder, kind, dedupe, locator, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'queued', ?, ?)
     ON CONFLICT (feeder, dedupe) DO UPDATE SET state = 'queued', code = NULL, attempts = 0, next_try = NULL, locator = excluded.locator,
       created_at = excluded.created_at, updated_at = excluded.updated_at
     WHERE feeder_job.state IN ${FINAL_STATES}`,
  ).run(job.feeder, job.kind, job.dedupe, JSON.stringify(job.locator), at, at);
}

/**
 * A job a provider's list names again: new, or started over if an outage ended it. Any other final job
 * stays as it is, so a list overlapping the last one is a no-op (§10.1).
 */
export function enqueueOrReviveTransient(db: Db, job: { feeder: string; kind: JobKind; dedupe: string; locator: object; nextTry?: Date }, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO feeder_job (feeder, kind, dedupe, locator, state, next_try, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)
     ON CONFLICT (feeder, dedupe) DO UPDATE SET state = 'queued', code = NULL, attempts = 0, next_try = excluded.next_try, locator = excluded.locator,
       created_at = excluded.created_at, updated_at = excluded.updated_at
     WHERE feeder_job.state = 'failed' AND feeder_job.code IN ${TRANSIENT_CODES}`,
  ).run(job.feeder, job.kind, job.dedupe, JSON.stringify(job.locator), job.nextTry?.toISOString() ?? null, at, at);
}

export function jobByDedupe(db: Db, feeder: string, dedupe: string): JobRow | undefined {
  return db.prepare("SELECT * FROM feeder_job WHERE feeder = ? AND dedupe = ?").get(feeder, dedupe) as JobRow | undefined;
}

export const CATCH_UP_LIMIT_CODE = "catch-up-limit";

/** A delta run stopped at its limit waits here, with the link of its next page, until the next look (§10.1). */
export function parkCatchUp(db: Db, job: { feeder: string; kind: JobKind; dedupe: string; locator: object }, nextTry: Date, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO feeder_job (feeder, kind, dedupe, locator, state, code, next_try, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'waiting', '${CATCH_UP_LIMIT_CODE}', ?, ?, ?)
     ON CONFLICT (feeder, dedupe) DO UPDATE SET state = 'waiting', code = '${CATCH_UP_LIMIT_CODE}', attempts = 0, next_try = excluded.next_try, locator = excluded.locator, updated_at = excluded.updated_at`,
  ).run(job.feeder, job.kind, job.dedupe, JSON.stringify(job.locator), nextTry.toISOString(), at, at);
}

export function dueJobs(db: Db, feeder: string, now: Date): JobRow[] {
  return db
    .prepare(
      `SELECT * FROM feeder_job WHERE feeder = ? AND state IN ('queued','waiting') AND (next_try IS NULL OR next_try <= ?) ORDER BY seq`,
    )
    .all(feeder, now.toISOString()) as JobRow[];
}

export interface JobChange {
  state: JobState;
  code: string | null;
  nextTry?: Date | null;
  attempts?: number;
  scope?: string;
  sourceId?: string;
  locator?: object;
}

export function updateJob(db: Db, seq: number, change: JobChange, now: Date): void {
  db.prepare(
    `UPDATE feeder_job SET state = ?, code = ?, next_try = ?, attempts = coalesce(?, attempts), scope = coalesce(?, scope),
       source_id = coalesce(?, source_id), locator = coalesce(?, locator), updated_at = ? WHERE seq = ?`,
  ).run(
    change.state,
    change.code,
    change.nextTry?.toISOString() ?? null,
    change.attempts ?? null,
    change.scope ?? null,
    change.sourceId ?? null,
    change.locator === undefined ? null : JSON.stringify(change.locator),
    now.toISOString(),
    seq,
  );
}

/** A new tag or config takes effect without an operator step (§11). */
export function requeueUnrouted(db: Db, feeder: string, now: Date): void {
  db.prepare("UPDATE feeder_job SET state = 'queued', next_try = NULL, updated_at = ? WHERE feeder = ? AND state = 'unrouted'").run(now.toISOString(), feeder);
}

/** Jobs in a final state go after 30 days, so the table stays bounded. A finding stays until its success removes it (§5.7). */
export function purgeFinalJobs(db: Db, before: Date): void {
  db.prepare(`DELETE FROM feeder_job WHERE state IN ${FINAL_STATES} AND updated_at < ? AND NOT ${IS_FINDING}`).run(before.toISOString());
}

/** A visible finding outside any job's own run: `route-changed`, `auth-changed`, a refused or failed re-check, a failed catch-up. */
export function recordFinding(db: Db, finding: { feeder: string; kind: JobKind; dedupe: string; locator: object; scope?: string; sourceId?: string; state: "stored" | "conflict" | "failed"; code: string }, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO feeder_job (feeder, kind, dedupe, locator, scope, source_id, state, code, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (feeder, dedupe) DO UPDATE SET state = excluded.state, code = excluded.code, updated_at = excluded.updated_at`,
  ).run(finding.feeder, finding.kind, finding.dedupe, JSON.stringify(finding.locator), finding.scope ?? null, finding.sourceId ?? null, finding.state, finding.code, at, at);
}

export function clearFinding(db: Db, feeder: string, dedupe: string): void {
  db.prepare("DELETE FROM feeder_job WHERE feeder = ? AND dedupe = ?").run(feeder, dedupe);
}

export function watchOfExternal(db: Db, feeder: string, externalId: string): WatchRow | undefined {
  return db.prepare("SELECT * FROM feeder_watch WHERE feeder = ? AND external_id = ?").get(feeder, externalId) as WatchRow | undefined;
}

/** Who holds the watch of this source in this scope: the first copy of a mail (§10.4). */
export function watchOfSource(db: Db, feeder: string, scope: string, sourceId: string): WatchRow | undefined {
  return db.prepare("SELECT * FROM feeder_watch WHERE feeder = ? AND scope = ? AND source_id = ?").get(feeder, scope, sourceId) as WatchRow | undefined;
}

export function dueWatches(db: Db, feeder: string, now: Date): WatchRow[] {
  return db.prepare("SELECT * FROM feeder_watch WHERE feeder = ? AND next_check IS NOT NULL AND next_check <= ? ORDER BY next_check").all(feeder, now.toISOString()) as WatchRow[];
}

export function insertWatch(db: Db, watch: WatchRow): void {
  db.prepare(
    `INSERT INTO feeder_watch (feeder, scope, source_id, external_id, stored_at, next_check, step, last_sha, deleted_at, failures)
     VALUES (@feeder, @scope, @source_id, @external_id, @stored_at, @next_check, @step, @last_sha, @deleted_at, @failures)
     ON CONFLICT (feeder, scope, source_id) DO NOTHING`,
  ).run(watch);
}

export function setWatchSha(db: Db, key: WatchKey, sha: string): void {
  db.prepare("UPDATE feeder_watch SET last_sha = ? WHERE feeder = ? AND scope = ? AND source_id = ?").run(sha, key.feeder, key.scope, key.source_id);
}

export function setWatchDeleted(db: Db, key: WatchKey, at: Date | null): void {
  db.prepare("UPDATE feeder_watch SET deleted_at = ? WHERE feeder = ? AND scope = ? AND source_id = ?").run(at?.toISOString() ?? null, key.feeder, key.scope, key.source_id);
}

export function setWatchSchedule(db: Db, key: WatchKey, schedule: { step: number; nextCheck: Date | null; failures: number }): void {
  db.prepare("UPDATE feeder_watch SET step = ?, next_check = ?, failures = ? WHERE feeder = ? AND scope = ? AND source_id = ?").run(
    schedule.step,
    schedule.nextCheck?.toISOString() ?? null,
    schedule.failures,
    key.feeder,
    key.scope,
    key.source_id,
  );
}

export function cursorAt(db: Db, feeder: string, stream: string): string | undefined {
  const row = db.prepare("SELECT at FROM feeder_cursor WHERE feeder = ? AND stream = ?").get(feeder, stream) as { at: string } | undefined;
  return row?.at;
}

export function setCursor(db: Db, feeder: string, stream: string, at: Date): void {
  db.prepare("INSERT INTO feeder_cursor (feeder, stream, at) VALUES (?, ?, ?) ON CONFLICT (feeder, stream) DO UPDATE SET at = excluded.at").run(feeder, stream, at.toISOString());
}

/** A verified Jamie delivery: the job and the time of the last event, together. */
export function recordJamieDelivery(db: Db, feeder: string, delivery: string, locator: { start_time: string; user_id: string }, now: Date): void {
  db.transaction(() => {
    enqueueJob(db, { feeder, kind: "jamie-meeting", dedupe: delivery, locator }, now);
    setCursor(db, feeder, EVENTS_STREAM, now);
  })();
}

export const EVENTS_STREAM = "events";
export const JAMIE_LIST_STREAM = "jamie:list";

/** The stand of one mailbox folder or its chats (§5.7). */
export function graphStream(mailbox: string, folder: SubscriptionFolder): string {
  return `graph:${mailbox}:${folder}`;
}

export interface NotifiedJob {
  kind: JobKind;
  dedupe: string;
  locator: object;
  /** See {@link enqueueOrRevive}. */
  revive: boolean;
}

/** Verified Graph notifications: their jobs and the time of the last event, all or nothing (§8.2). */
export function recordGraphNotifications(db: Db, feeder: string, jobs: readonly NotifiedJob[], now: Date): void {
  db.transaction(() => {
    for (const job of jobs) {
      const row = { feeder, kind: job.kind, dedupe: job.dedupe, locator: job.locator };
      if (job.revive) enqueueOrRevive(db, row, now);
      else enqueueJob(db, row, now);
    }
    setCursor(db, feeder, EVENTS_STREAM, now);
  })();
}

export type LifecycleEvent = "reauthorizationRequired" | "subscriptionRemoved" | "missed";

/** The folder rides in the locator for the sighting (architecture.md §17.3); the dedupe stays mailbox and message. */
export function mailJob(mailbox: string, messageId: string, folder: MailFolder): NotifiedJob {
  return { kind: "graph-mail", dedupe: `${mailbox}/${messageId}`, locator: { mailbox, message_id: messageId, folder }, revive: false };
}

export function chatsJob(mailbox: string): NotifiedJob {
  return { kind: "graph-chats", dedupe: `chats:${mailbox}`, locator: { mailbox }, revive: true };
}

/** The look at one folder every 6 h (§10.1). `graph-lifecycle`, since it reads what a lost event would have named. */
export function catchUpJob(mailbox: string, folder: MailFolder): NotifiedJob {
  return { kind: "graph-lifecycle", dedupe: `catch-up:${mailbox}/${folder}`, locator: { mailbox, folder }, revive: true };
}

export function lifecycleJob(subscription: string, event: LifecycleEvent): NotifiedJob {
  return { kind: "graph-lifecycle", dedupe: `lifecycle:${subscription}/${event}`, locator: { subscription, event }, revive: true };
}

export type MailFolder = "inbox" | "sentitems";
export type SubscriptionFolder = MailFolder | "chats";

export interface SubscriptionRow {
  feeder: string;
  mailbox: string;
  folder: SubscriptionFolder;
  subscription_id: string;
  expires_at: string;
  renew_at: string;
  state: "active" | "failing";
  code: string | null;
}

/**
 * A subscription Graph refused has no id, yet §10.1 keeps it visible as `failing`. The column holds
 * this mark then; it can never be a stored subscription of an event.
 */
const NOT_CREATED = "not-created:";
export const CHATS_FORBIDDEN = "chats-forbidden";

export function notCreatedId(feeder: string, mailbox: string, folder: SubscriptionFolder): string {
  return `${NOT_CREATED}${feeder}/${mailbox}/${folder}`;
}

export function isCreated(row: SubscriptionRow): boolean {
  return !row.subscription_id.startsWith(NOT_CREATED);
}

export function subscriptionsOf(db: Db, feeder: string): SubscriptionRow[] {
  return db.prepare("SELECT * FROM feeder_subscription WHERE feeder = ? ORDER BY mailbox, folder").all(feeder) as SubscriptionRow[];
}

/** The stored subscription behind an event: where mailbox and folder come from (§8.2 step 5). */
export function subscriptionById(db: Db, feeder: string, id: string): SubscriptionRow | undefined {
  if (id.startsWith(NOT_CREATED)) return undefined;
  return db.prepare("SELECT * FROM feeder_subscription WHERE feeder = ? AND subscription_id = ?").get(feeder, id) as SubscriptionRow | undefined;
}

export function saveSubscription(db: Db, row: SubscriptionRow): void {
  db.prepare(
    `INSERT INTO feeder_subscription (feeder, mailbox, folder, subscription_id, expires_at, renew_at, state, code)
     VALUES (@feeder, @mailbox, @folder, @subscription_id, @expires_at, @renew_at, @state, @code)
     ON CONFLICT (feeder, mailbox, folder) DO UPDATE SET subscription_id = excluded.subscription_id, expires_at = excluded.expires_at,
       renew_at = excluded.renew_at, state = excluded.state, code = excluded.code`,
  ).run(row);
}

/** Q7: Graph refuses to read this mailbox's chats although the subscription stands. Shown on its row, until a read works. */
export function markChatsForbidden(db: Db, feeder: string, mailbox: string): void {
  db.prepare(`UPDATE feeder_subscription SET state = 'failing', code = '${CHATS_FORBIDDEN}' WHERE feeder = ? AND mailbox = ? AND folder = 'chats'`).run(feeder, mailbox);
}

export function clearChatsForbidden(db: Db, feeder: string, mailbox: string): void {
  db.prepare(`UPDATE feeder_subscription SET state = 'active', code = NULL WHERE feeder = ? AND mailbox = ? AND folder = 'chats' AND code = '${CHATS_FORBIDDEN}'`).run(feeder, mailbox);
}

export function dropSubscription(db: Db, row: Pick<SubscriptionRow, "feeder" | "mailbox" | "folder">): void {
  db.prepare("DELETE FROM feeder_subscription WHERE feeder = ? AND mailbox = ? AND folder = ?").run(row.feeder, row.mailbox, row.folder);
}

export function jobCounts(db: Db, feeder: string): Record<string, number> {
  const rows = db.prepare("SELECT state, count(*) AS n FROM feeder_job WHERE feeder = ? GROUP BY state").all(feeder) as { state: string; n: number }[];
  return Object.fromEntries(rows.map((row) => [row.state, row.n]));
}

/** Jobs per state and code: what `GET /ops/feeders` and `doctor` name (§16.1). */
export function jobCodes(db: Db, feeder: string): { state: string; code: string; count: number }[] {
  return db.prepare("SELECT state, code, count(*) AS count FROM feeder_job WHERE feeder = ? AND code IS NOT NULL GROUP BY state, code ORDER BY state, code").all(feeder) as { state: string; code: string; count: number }[];
}

export function unroutedJobs(db: Db, feeder: string): JobRow[] {
  return db.prepare("SELECT * FROM feeder_job WHERE feeder = ? AND state = 'unrouted' ORDER BY seq").all(feeder) as JobRow[];
}

export function routeChangedSources(db: Db, feeder: string): { source_id: string; scope: string }[] {
  return db
    .prepare("SELECT source_id, scope FROM feeder_job WHERE feeder = ? AND code = 'route-changed' AND source_id IS NOT NULL AND scope IS NOT NULL ORDER BY seq")
    .all(feeder) as { source_id: string; scope: string }[];
}

export function subscriptionRows(db: Db, feeder: string): { mailbox: string; folder: string; expires_at: string; renew_at: string; state: "active" | "failing"; code: string | null }[] {
  return db
    .prepare("SELECT mailbox, folder, expires_at, renew_at, state, code FROM feeder_subscription WHERE feeder = ? ORDER BY mailbox, folder")
    .all(feeder) as { mailbox: string; folder: string; expires_at: string; renew_at: string; state: "active" | "failing"; code: string | null }[];
}

export function watchCounts(db: Db, feeder: string, now: Date): { due: number; finished: number; deleted: number } {
  return db
    .prepare(
      `SELECT coalesce(sum(next_check IS NOT NULL AND next_check <= ?), 0) AS due,
              coalesce(sum(next_check IS NULL), 0) AS finished,
              coalesce(sum(deleted_at IS NOT NULL), 0) AS deleted
       FROM feeder_watch WHERE feeder = ?`,
    )
    .get(now.toISOString(), feeder) as { due: number; finished: number; deleted: number };
}

const MINUTE_MS = 60_000;

/** Counters per configured feeder since the start, and the log `event-rejected` at most once a minute per counter (§18). */
export class FeederCounters {
  readonly since: string;
  private readonly counts = new Map<string, Record<string, number>>();
  private readonly logged = new Map<string, number>();

  constructor(
    private readonly now: () => Date,
    private readonly log: Logger,
  ) {
    this.since = now().toISOString();
  }

  count(feeder: string, counter: string): void {
    const counts = this.counts.get(feeder) ?? {};
    counts[counter] = (counts[counter] ?? 0) + 1;
    this.counts.set(feeder, counts);
    const key = `${feeder}\n${counter}`;
    const at = this.now().getTime();
    const last = this.logged.get(key);
    if (last !== undefined && at - last < MINUTE_MS) return;
    this.logged.set(key, at);
    this.log.warn("event-rejected", { feeder, counter });
  }

  of(feeder: string): Record<string, number> {
    return { ...this.counts.get(feeder) };
  }
}
