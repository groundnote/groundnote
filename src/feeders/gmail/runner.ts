import type { GmailFeederConfig, GmailSecrets } from "../../config/feeders.js";
import type { FetchedAttachment } from "../../attachments/read.js";
import { readAttachments } from "../../attachments/read.js";
import { RunnerCounters, type MemoryRunner, type RunnerDeps } from "../../connectors/runtime/runner.js";
import { addPending, clearPending, countItems, cursorOf, itemOf, pendingOf, saveItem, setCursorOf, type Owner } from "../../connectors/runtime/state.js";
import type { Db } from "../../db/connection.js";
import { recordSourceEvent } from "../../domain/sources.js";
import { buildRawMailRequest, noteReplaced, openScope, storeRequest, trustedAuthOf, type IngestDeps } from "../ingest.js";
import type { Sighting, SightingFolder, SightingTextForm } from "../../trust/sightings.js";
import { parseRawMail, type RawAttachment } from "../mail-parse.js";
import { FeederCounters } from "../ops-tables.js";
import type { ProviderFailure } from "../provider-http.js";
import { gmailClient, type HistoryChange } from "./client.js";

/**
 * The Gmail feeder (docs/memory.md §8): `users.watch` on Pub/Sub tells that something changed, then
 * `history.list` from the stored `historyId` says what. The poll every `poll_minutes` is the truth, the
 * push only makes it come sooner. A cursor moves only after what it covers was stored, so a failure
 * repeats and never skips; nothing of a mail reaches a log or a counter name.
 */

/** The authserv-id Gmail's receiving servers write: only their topmost `Authentication-Results` counts. */
export const GMAIL_RECEIVING_SERVER = "mx.google.com";

/** A sent mail or a draft never passed Gmail's checks on receipt: whatever Authentication-Results it holds came with it. */
const NOT_RECEIVED = new Set(["SENT", "DRAFT"]);
const receivedByGmail = (labels: readonly string[]): boolean => !labels.some((label) => NOT_RECEIVED.has(label));
/** The folder of the sighting (architecture.md §17.3): a draft was never sent, so it is sighted nowhere. */
export function gmailFolderOf(labels: readonly string[]): SightingFolder | null {
  if (labels.includes("DRAFT")) return null;
  return labels.includes("SENT") ? "sent" : "received";
}
/** The ref a Pub/Sub push leaves in `memory_pending` (route `events-gmail.ts`). */
export const GMAIL_PENDING_REF = "history";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Google recommends renewing the watch daily; it lapses after 7 days. */
const WATCH_RENEW_MS = DAY_MS;
/** A first run reads this far back and no further. */
const FIRST_SYNC_MS = 7 * DAY_MS;

const STREAM = { history: "history", watch: "watch", success: "success", polled: "polled" } as const;

type Step = { ok: true } | { ok: false; code: string; retryAtMs: number | null };
const OK: Step = { ok: true };

export function gmailOwner(feederId: string): Owner {
  return `feeder:${feederId}`;
}

export function gmailLink(messageId: string): string {
  return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(messageId)}`;
}

function fetchedOf(attachment: RawAttachment): FetchedAttachment {
  return { filename: attachment.filename ?? "", media_type: attachment.mediaType, size: attachment.size, external: null, bytes: attachment.bytes };
}

/** The last change per message decides: a mail added and deleted in one window is only deleted. */
function lastChanges(changes: readonly HistoryChange[]): HistoryChange[] {
  const last = new Map<string, HistoryChange>();
  for (const change of changes) {
    last.delete(change.id);
    last.set(change.id, change);
  }
  return [...last.values()];
}

export function gmailRunner(feeder: GmailFeederConfig, secrets: GmailSecrets, deps: RunnerDeps): MemoryRunner {
  const owner = gmailOwner(feeder.id);
  const counters = new RunnerCounters();
  const client = gmailClient({ clientId: feeder.client_id, clientSecret: secrets.clientSecret, refreshToken: secrets.refreshToken, fetch: deps.fetch, now: deps.now });
  // `storeRequest` takes the whole ingest context; its feeder counters belong to the Graph and Jamie worker and stay unused here.
  const ingest: IngestDeps = { ops: deps.ops, scopes: deps.scopes, config: deps.config, now: deps.now, log: deps.log, counters: new FeederCounters(deps.now, deps.log), listener: deps.listener, release: deps.release, ...(deps.standing === undefined ? {} : { standing: deps.standing }) };
  const allowedLabels: ReadonlySet<string> = new Set(feeder.labels);
  let runFailure: string | null = null;
  let watchFailure: string | null = null;
  let notBeforeMs = 0;

  function failed(answer: ProviderFailure): Step {
    const nowMs = deps.now().getTime();
    if (answer.kind === "unreachable") return { ok: false, code: answer.code, retryAtMs: null };
    if (answer.kind !== "rate-limited") return { ok: false, code: answer.kind, retryAtMs: null };
    const retry = answer.retry;
    const retryAtMs = retry === null ? null : "atS" in retry ? retry.atS * 1000 : nowMs + retry.afterS * 1000;
    return { ok: false, code: "rate-limited", retryAtMs };
  }

  function due(stream: string, everyMs: number): boolean {
    const at = cursorOf(deps.ops, owner, stream);
    return at === null || deps.now().getTime() - Date.parse(at) >= everyMs;
  }

  /** What the profile answered about the account, null until it answered; the token comes from the environment, so it holds for the run. */
  let accountProven: boolean | null = null;

  /**
   * A `sent` sighting only when the token reads the configured mailbox (architecture.md §17.9 S2): an assistant's token
   * with send-as would otherwise sight its own Sent mail as the operator's. Without the profile's answer, none.
   */
  async function sightingOf(labels: readonly string[], textForm: SightingTextForm): Promise<Sighting | null> {
    const folder = gmailFolderOf(labels);
    if (folder !== "sent") return folder === null ? null : { mailbox: feeder.mailbox, folder };
    if (accountProven === null) {
      const address = await client.profileAddress();
      if (address.ok) accountProven = address.value.toLowerCase() === feeder.mailbox;
      if (accountProven !== true) counters.count(address.ok ? "sighting_account_mismatch" : "sighting_unproven");
    }
    return accountProven === true ? { mailbox: feeder.mailbox, folder: "sent", proof: "gmail-account", textForm } : null;
  }

  /** A refused mail is counted and passed: a retry cannot change a provider's message. */
  function refused(code: string): Step {
    counters.count(`refused_${code}`);
    deps.log.info("gmail-mail-refused", { feeder: feeder.id, code });
    return OK;
  }

  async function takeMessage(db: Db, id: string): Promise<Step> {
    const externalId = `gmail:${id}`;
    const known = itemOf(deps.ops, owner, externalId);
    // A Gmail message never changes its bytes: once stored, there is nothing more to read.
    if (known?.state === "present") {
      counters.count("message_known");
      return OK;
    }
    const raw = await client.rawMessage(id);
    if (!raw.ok) {
      // A mail too large to read stays too large: refused and passed, or it would hold the history cursor for good.
      if (raw.kind === "unreachable" && raw.code === "answer-too-large") return refused("mail-too-large");
      if (raw.kind !== "not-found") return failed(raw);
      counters.count("message_vanished");
      return OK;
    }
    const mail = parseRawMail(raw.value.bytes);
    if (mail === null) return refused("mail-unparsable");
    const attachments = await readAttachments(mail.attachments.map(fetchedOf), (reason) => {
      counters.count(`attachment_${reason}`);
    });
    const built = buildRawMailRequest(mail, attachments, { scope: feeder.scope, limits: deps.config.limits, auth: receivedByGmail(raw.value.labels) ? trustedAuthOf(mail.headers, GMAIL_RECEIVING_SERVER) : undefined, link: gmailLink(id) });
    if (!built.ok) return refused(built.code);
    noteReplaced(deps, feeder.id, "gmail-mail", built.replaced);
    // A mail without text has nothing to quote; it counts as not plain, so it never carries a ground.
    const sighting = await sightingOf(raw.value.labels, mail.textForm ?? "html");
    const outcome = storeRequest(ingest, feeder.id, db, built.request, sighting === null ? {} : { sighting });
    if (outcome.kind === "conflict") return refused(`conflict-${outcome.reason}`);
    counters.count(outcome.kind === "foreign-copy" ? "foreign_copy" : outcome.stored.created ? "stored" : "unchanged");
    if (known?.state === "gone") {
      recordSourceEvent(db, { sourceId: known.source_id, kind: "restored-upstream", actor: owner, ref: null, at: deps.now() });
      counters.count("restored_upstream");
    }
    saveItem(deps.ops, owner, { external_id: externalId, scope: feeder.scope, source_id: built.request.source.id, state: "present" }, deps.now());
    return OK;
  }

  /** Gmail deleted it for good: a note on the source, nothing removed. */
  function takeDeleted(id: string): Step {
    const item = itemOf(deps.ops, owner, `gmail:${id}`);
    if (item?.state !== "present") return OK;
    const db = openScope(deps, item.scope);
    if (db === null) return { ok: false, code: "scope-unavailable", retryAtMs: null };
    recordSourceEvent(db, { sourceId: item.source_id, kind: "deleted-upstream", actor: owner, ref: null, at: deps.now() });
    saveItem(deps.ops, owner, { ...item, state: "gone" }, deps.now());
    counters.count("deleted_upstream");
    return OK;
  }

  /** Every message of the labels since `since`; the `historyId` is taken first, so nothing between is lost. */
  async function fullSync(db: Db, since: Date): Promise<Step> {
    const start = await client.profileHistoryId();
    if (!start.ok) return failed(start);
    const ids = new Set<string>();
    for (const label of feeder.labels) {
      const listed = await client.messagesSince(label, since);
      if (!listed.ok) return failed(listed);
      for (const id of listed.value) ids.add(id);
    }
    counters.count("full_sync");
    for (const id of ids) {
      const step = await takeMessage(db, id);
      if (!step.ok) return step;
    }
    setCursorOf(deps.ops, owner, STREAM.history, start.value, deps.now());
    return OK;
  }

  async function fetchChanges(): Promise<Step> {
    const db = openScope(deps, feeder.scope);
    if (db === null) return { ok: false, code: "scope-unavailable", retryAtMs: null };
    const cursor = cursorOf(deps.ops, owner, STREAM.history);
    if (cursor === null) return fullSync(db, new Date(deps.now().getTime() - FIRST_SYNC_MS));
    const history = await client.history(cursor);
    if (!history.ok) {
      if (history.kind !== "history-expired") return failed(history);
      counters.count("history_expired");
      const lastSuccess = cursorOf(deps.ops, owner, STREAM.success);
      return fullSync(db, lastSuccess === null ? new Date(deps.now().getTime() - FIRST_SYNC_MS) : new Date(lastSuccess));
    }
    for (const change of lastChanges(history.value.changes)) {
      if (change.type === "added" && !change.labels.some((label) => allowedLabels.has(label))) continue;
      const step = change.type === "added" ? await takeMessage(db, change.id) : takeDeleted(change.id);
      if (!step.ok) return step;
    }
    setCursorOf(deps.ops, owner, STREAM.history, history.value.historyId, deps.now());
    return OK;
  }

  async function renewWatch(topic: string): Promise<void> {
    const watched = await client.watch(topic, feeder.labels);
    if (watched.ok) {
      setCursorOf(deps.ops, owner, STREAM.watch, deps.now().toISOString(), deps.now());
      counters.count("watch_renewed");
      watchFailure = null;
      return;
    }
    const step = failed(watched);
    watchFailure = step.ok ? null : step.code;
    counters.count("watch_failed");
    deps.log.warn("gmail-watch-failed", { feeder: feeder.id, code: watchFailure });
  }

  let running: Promise<void> | null = null;

  async function pass(): Promise<void> {
    const started = deps.now();
    if (started.getTime() < notBeforeMs) return;
    if (feeder.topic !== undefined && due(STREAM.watch, WATCH_RENEW_MS)) await renewWatch(feeder.topic);
    const pushed = pendingOf(deps.ops, owner, 100).includes(GMAIL_PENDING_REF);
    if (!pushed && !due(STREAM.polled, feeder.poll_minutes * MINUTE_MS)) return;
    // Cleared before the run, so a push that arrives during it survives for the next tick.
    if (pushed) clearPending(deps.ops, owner, GMAIL_PENDING_REF);
    const step = await fetchChanges();
    setCursorOf(deps.ops, owner, STREAM.polled, started.toISOString(), deps.now());
    if (step.ok) {
      setCursorOf(deps.ops, owner, STREAM.success, started.toISOString(), deps.now());
      runFailure = null;
      return;
    }
    if (pushed) addPending(deps.ops, owner, [GMAIL_PENDING_REF], started);
    runFailure = step.code;
    if (step.retryAtMs !== null) notBeforeMs = step.retryAtMs;
    counters.count(`failed_${step.code}`);
    deps.log.warn("gmail-run-failed", { feeder: feeder.id, code: step.code });
  }

  return {
    owner,

    tick() {
      // One run at a time: a timer that fires during a long first sync joins it instead of starting a second.
      running ??= pass().finally(() => {
        running = null;
      });
      return running;
    },

    status() {
      return {
        owner,
        kind: "gmail",
        scopes: [feeder.scope],
        last_success_at: cursorOf(deps.ops, owner, STREAM.success),
        failing: runFailure ?? watchFailure,
        items: countItems(deps.ops, owner),
        pending: pendingOf(deps.ops, owner, 1000).length,
        counters: counters.snapshot(),
      };
    },
  };
}
