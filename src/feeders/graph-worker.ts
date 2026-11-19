import { z } from "zod";
import type { FeederSecrets, GraphFeederConfig } from "../config/feeders.js";
import type { Db } from "../db/connection.js";
import { MailId } from "../domain/schemas.js";
import { PDF_LIMITS } from "../attachments/pdf.js";
import { isPdf, readAttachments, type FetchedAttachment } from "../attachments/read.js";
import { checkSourceContent, checkSourceShape, type SourceLimits, type SourceRequest } from "../domain/source-schemas.js";
import { dayBoundsInZone, dayInZone } from "../domain/time.js";
import { appTokens, graphClient, type GraphAnswer, type GraphAttachment, type GraphClient, type GraphFailure, type SubscriptionAnswer } from "./graph-client.js";
import { buildChatRequest, buildMailRequest, feederName, FINISHED_STEP, noteDropped, noteReplaced, openScope, recordCopySighting, recordStored, storeRequest, type IngestDeps } from "./ingest.js";
import type { Sighting, SightingTextForm } from "../trust/sightings.js";
import { retryAt, type JobControl } from "./job-control.js";
import {
  CATCH_UP_LIMIT_CODE,
  catchUpJob,
  CHATS_FORBIDDEN,
  chatsJob,
  clearChatsForbidden,
  clearFinding,
  cursorAt,
  dropSubscription,
  dueJobs,
  dueWatches,
  enqueueOrRevive,
  enqueueOrReviveTransient,
  graphStream,
  isCreated,
  jobByDedupe,
  lifecycleJob,
  mailJob,
  markChatsForbidden,
  notCreatedId,
  parkCatchUp,
  requeueUnrouted,
  saveSubscription,
  setCursor,
  setWatchSchedule,
  subscriptionById,
  subscriptionsOf,
  watchFailedFinding,
  watchOfExternal,
  watchOfSource,
  type JobRow,
  type MailFolder,
  type SubscriptionFolder,
  type SubscriptionRow,
  type WatchRow,
} from "./ops-tables.js";
import type { FetchLike, ProviderFailure } from "./provider-http.js";
import { routeMailbox } from "./routing.js";
import { logStands, markDeleted, markFound, noteIfRefused, retryWatch, scheduleAfterCheck, storeIfChanged, WATCH_RETRY_MS, type Checked } from "./watch.js";

/**
 * Microsoft Graph behind `tick()` and `refresh()` (docs/feeders.md §7, §10, §12): subscriptions, mail
 * and chat jobs, and the re-check of what they stored. Mailbox and folder always come from a stored
 * subscription or job, and a job for a mailbox no longer configured reads nothing.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const WAIT_MS = 10 * MINUTE_MS;
const MAIL_SUBSCRIPTION_MINUTES = 10_080;
const CHAT_SUBSCRIPTION_MINUTES = 4_320;
const CATCH_UP_OVERLAP_MS = HOUR_MS;
/** §10.1: a lost notification without `missed` is noticed by this look at each folder. */
const CATCH_UP_EVERY_MS = 6 * HOUR_MS;
/** §10.2: `hasAttachments` with an empty list. */
const ATTACHMENTS_DEADLINE_MS = HOUR_MS;
/** §7: a chat day is stored this long after it closed. */
const DAY_CLOSE_DELAY_MS = HOUR_MS;

/** `folder` is absent in a job queued before V6 (architecture.md §17.3): such a store records no sighting. */
const MailLocator = z.object({ mailbox: z.string(), message_id: z.string(), folder: z.enum(["inbox", "sentitems"]).optional() });
const ChatsLocator = z.object({ mailbox: z.string() });
const DayLocator = z.object({ mailbox: z.string(), chat: z.string(), day: z.string() });
/** `next_link`, `started_at` and `step_at` only while a run that stopped at its limit waits for the next look. */
const CatchUpLocator = z.object({ mailbox: z.string(), folder: z.enum(["inbox", "sentitems"]), next_link: z.string().optional(), started_at: z.string().optional(), step_at: z.string().optional() });
type CatchUpLocator = z.infer<typeof CatchUpLocator>;
const LifecycleLocator = z.object({ subscription: z.string(), event: z.enum(["reauthorizationRequired", "subscriptionRemoved", "missed"]) });

export interface GraphDeps extends IngestDeps {
  secrets: FeederSecrets;
  fetch: FetchLike;
  isStopped: () => boolean;
}

export interface GraphRunner {
  run(feeder: GraphFeederConfig): Promise<void>;
  /** The re-check of a watched source, or null when §16.1 says `not-refreshable`. */
  refresh(feeder: GraphFeederConfig, scope: string, sourceId: string): Promise<Checked> | null;
}

interface Wired {
  client: GraphClient;
  clientState: string;
}

type MailFetch =
  | { kind: "request"; request: SourceRequest; textForm: SightingTextForm }
  | { kind: "final"; state: "empty" | "failed"; code: string }
  | { kind: "attachments-pending" }
  | { kind: "attachments-unread"; failure: GraphFailure }
  | { kind: "gone" }
  | { kind: "failure"; failure: GraphFailure };

type ChatFetch = { kind: "request"; request: SourceRequest } | { kind: "final"; state: "empty" | "failed"; code: string } | { kind: "gone" } | { kind: "failure"; failure: GraphFailure };

type Target = { kind: "mail"; mailbox: string; messageId: string } | { kind: "chat"; mailbox: string; chat: string; day: string };

export type { MailFetch };

/** §10.2, in the order of its table. The attachment list is always read: inline parts do not set `hasAttachments`. Shared with the delegated feeder (docs/m365.md). */
export async function fetchMail(client: GraphClient, mailbox: string, messageId: string, target: { scope: string; limits: SourceLimits; onReplaced: (replaced: number) => void; onNoText: (reason: string) => void }): Promise<MailFetch> {
  const mail = await client.getMail(mailbox, messageId);
  if (!mail.ok) return mail.kind === "not-found" ? { kind: "gone" } : { kind: "failure", failure: mail };
  if (mail.value.isDraft) return { kind: "final", state: "empty", code: "mail-draft" };
  if (!MailId.safeParse(`mail:${mail.value.internetMessageId ?? ""}`).success) return { kind: "final", state: "failed", code: "mail-id-invalid" };
  const attachments = await client.listAttachments(mailbox, messageId);
  if (!attachments.ok) return attachments.kind === "not-found" ? { kind: "gone" } : { kind: "attachments-unread", failure: attachments };
  if (mail.value.hasAttachments && attachments.value.length === 0) return { kind: "attachments-pending" };
  const built = buildMailRequest(mail.value, attachments.value, target);
  if (!built.ok) return { kind: "final", state: "failed", code: built.code };
  // A mail of a PDF alone is readable once the PDF's text is in (§6.1a); without readable text it is empty, as ever.
  const checked = checkSourceContent(await withPdfText(client, { mailbox, messageId, listed: attachments.value }, built.request, target));
  if (!checked.ok) return { kind: "final", state: "empty", code: checked.code };
  target.onReplaced(built.replaced);
  // `Prefer: outlook.body-content-type="text"` asks for text; only Graph's own answer says it kept the lines (V7b, S7).
  const textForm = mail.value.body?.contentType?.toLowerCase() === "text" ? "graph-text" : "html";
  return { kind: "request", request: checked.request, textForm };
}

/**
 * The text layer of each PDF attachment (package `sources`, docs/memory/sources.md), read after the mail
 * was built: a PDF that cannot be fetched or read stays a name, and the mail is stored all the same. Text
 * that would break the limits is dropped rather than the mail refused. Each reason is told to `onNoText`.
 */
async function withPdfText(client: GraphClient, mail: { mailbox: string; messageId: string; listed: readonly GraphAttachment[] }, request: SourceRequest, target: { limits: SourceLimits; onNoText: (reason: string) => void }): Promise<SourceRequest> {
  if (!mail.listed.some((a) => isPdf({ filename: a.name ?? "", media_type: a.contentType ?? "" }))) return request;
  const fetched: FetchedAttachment[] = [];
  for (const [i, attachment] of request.attachments.entries()) {
    const source = mail.listed[i];
    const wanted = source !== undefined && isPdf(attachment) && (source.size ?? 0) <= PDF_LIMITS.maxBytes;
    const content = wanted ? await client.attachmentContent(mail.mailbox, mail.messageId, source.id, PDF_LIMITS.maxBytes) : null;
    if (content?.ok === false) target.onNoText(`fetch-${content.kind}`);
    fetched.push({ ...attachment, bytes: content?.ok === true ? content.value : null });
  }
  const read = await readAttachments(fetched, target.onNoText);
  const checked = checkSourceShape({ ...request, attachments: read }, target.limits);
  if (checked.ok) return checked.request;
  target.onNoText("text-over-limits");
  return request;
}

export function graphRunner(deps: GraphDeps, control: JobControl): GraphRunner {
  const { block, inChain, isBlocked, later, onFailure, retryWithBackoff, setJob } = control;
  const wired = new Map<string, Wired>();
  for (const feeder of deps.config.feeders) {
    const secrets = deps.secrets.get(feeder.id);
    if (feeder.kind !== "graph" || secrets?.kind !== "graph") continue;
    const tokens = appTokens({ tenantId: feeder.tenant_id, clientId: feeder.client_id, credential: secrets.credential, fetch: deps.fetch, now: deps.now });
    const client = graphClient({ tokens, fetch: deps.fetch, now: deps.now });
    wired.set(feeder.id, { client, clientState: secrets.clientState });
  }

  const mailboxOf = (feeder: GraphFeederConfig, address: string): GraphFeederConfig["mailboxes"][number] | undefined => feeder.mailboxes.find((m) => m.address === address);

  function noteChatsForbidden(feeder: string, mailbox: string): void {
    deps.log.warn("feeder-auth-failed", { feeder, code: CHATS_FORBIDDEN });
    markChatsForbidden(deps.ops, feeder, mailbox);
  }

  /** §12 and Q7: a job's answer from Graph; a `403` on a mailbox's chats is its own named state, never just "auth". */
  function failJob(job: JobRow, failure: GraphFailure, chatMailbox: string | null, since?: number): void {
    switch (failure.kind) {
      case "forbidden":
        if (chatMailbox !== null) {
          noteChatsForbidden(job.feeder, chatMailbox);
          setJob(job, { state: "waiting", code: CHATS_FORBIDDEN, nextTry: later(WAIT_MS) });
        } else {
          onFailure(job, { ok: false, kind: "auth-failed" }, since);
        }
        return;
      case "bad-link":
        setJob(job, { state: "failed", code: "graph-bad-link" });
        return;
      case "invalid":
        setJob(job, { state: "failed", code: "source-invalid" });
        return;
      default:
        onFailure(job, failure, since);
    }
  }

  function subscriptionCode(failure: GraphFailure, folder: SubscriptionFolder): string {
    switch (failure.kind) {
      case "forbidden":
        return folder === "chats" ? CHATS_FORBIDDEN : "auth-failed";
      case "auth-failed":
        return "auth-failed";
      case "rate-limited":
        return "rate-limited";
      case "bad-link":
        return "graph-bad-link";
      default:
        return "upstream-unavailable";
    }
  }

  /** §10.1: `failing` with the code, retried; a subscription Graph never created stays visible all the same. */
  function markFailing(feeder: GraphFeederConfig, slot: { mailbox: string; folder: SubscriptionFolder }, existing: SubscriptionRow | undefined, failure: GraphFailure): void {
    const now = deps.now();
    const retry = failure.kind === "rate-limited" ? retryAt(failure.retry, now) : later(WATCH_RETRY_MS);
    if (failure.kind === "rate-limited") block(feeder.id, retry);
    const code = subscriptionCode(failure, slot.folder);
    if (code === "auth-failed" || code === CHATS_FORBIDDEN) deps.log.warn("feeder-auth-failed", { feeder: feeder.id, code });
    else deps.log.warn("feeder-subscription", { feeder: feeder.id, folder: slot.folder, code });
    saveSubscription(deps.ops, {
      feeder: feeder.id,
      mailbox: slot.mailbox,
      folder: slot.folder,
      subscription_id: existing?.subscription_id ?? notCreatedId(feeder.id, slot.mailbox, slot.folder),
      expires_at: existing?.expires_at ?? now.toISOString(),
      renew_at: retry.toISOString(),
      state: "failing",
      code,
    });
  }

  /** §10.1: the next renewal at half of the time left. */
  function saveAnswer(feeder: GraphFeederConfig, slot: { mailbox: string; folder: SubscriptionFolder }, answer: SubscriptionAnswer): void {
    const now = deps.now().getTime();
    const expires = Date.parse(answer.expirationDateTime);
    saveSubscription(deps.ops, {
      feeder: feeder.id,
      mailbox: slot.mailbox,
      folder: slot.folder,
      subscription_id: answer.id,
      expires_at: new Date(expires).toISOString(),
      renew_at: new Date(now + Math.max(expires - now, 0) / 2).toISOString(),
      state: "active",
      code: null,
    });
  }

  function expiryFor(folder: SubscriptionFolder): string {
    const minutes = folder === "chats" ? CHAT_SUBSCRIPTION_MINUTES : MAIL_SUBSCRIPTION_MINUTES;
    return later(minutes * MINUTE_MS).toISOString();
  }

  /** The gap since the last stand is read by a job, so a failed catch-up stays visible and is tried again. */
  function queueCatchUp(feeder: GraphFeederConfig, subscription: string): void {
    enqueueOrRevive(deps.ops, { feeder: feeder.id, ...lifecycleJob(subscription, "missed") }, deps.now());
  }

  async function createSubscription(feeder: GraphFeederConfig, wire: Wired, slot: { mailbox: string; folder: SubscriptionFolder }, existing: SubscriptionRow | undefined): Promise<GraphAnswer<SubscriptionAnswer>> {
    const base = new URL(`v1/events/graph/${encodeURIComponent(feeder.id)}`, deps.config.public_url.endsWith("/") ? deps.config.public_url : `${deps.config.public_url}/`).href;
    const stream = graphStream(slot.mailbox, slot.folder);
    // A new mailbox starts now, also when Graph refuses it for a while (§4); a known one has a gap to read.
    const known = cursorAt(deps.ops, feeder.id, stream) !== undefined;
    if (!known) setCursor(deps.ops, feeder.id, stream, deps.now());
    const answer = await wire.client.createSubscription({
      resource: slot.folder === "chats" ? `users/${slot.mailbox}/chats/getAllMessages` : `users/${slot.mailbox}/mailFolders('${slot.folder}')/messages`,
      changeType: slot.folder === "chats" ? "created,updated" : "created",
      notificationUrl: base,
      lifecycleNotificationUrl: `${base}/lifecycle`,
      clientState: wire.clientState,
      expirationDateTime: expiryFor(slot.folder),
    });
    if (!answer.ok) {
      markFailing(feeder, slot, existing, answer);
      return answer;
    }
    saveAnswer(feeder, slot, answer.value);
    if (known) queueCatchUp(feeder, answer.value.id);
    return answer;
  }

  type DeltaRun = { kind: "done" } | { kind: "stopped"; next: string; startedAt: string } | { kind: "failure"; failure: GraphFailure };

  /**
   * One run over one folder, into jobs (§10.1). The stand moves only when everything was read, and then
   * to the moment the run began: what arrived while it waited for its next look is read by the next run.
   */
  async function readDelta(feeder: GraphFeederConfig, wire: Wired, mailbox: string, folder: MailFolder, run: Pick<CatchUpLocator, "next_link" | "started_at">): Promise<DeltaRun> {
    const stream = graphStream(mailbox, folder);
    const startedAt = run.started_at ?? deps.now().toISOString();
    const stand = Date.parse(cursorAt(deps.ops, feeder.id, stream) ?? startedAt);
    const answer = await wire.client.mailFolderDelta(mailbox, folder, run.next_link ?? new Date(stand - CATCH_UP_OVERLAP_MS));
    if (!answer.ok) return { kind: "failure", failure: answer.kind === "not-found" ? { ok: false, kind: "unreachable", code: "http-404" } : answer };
    deps.ops.transaction(() => {
      for (const id of answer.value.ids) {
        const job = mailJob(mailbox, id, folder);
        if (watchOfExternal(deps.ops, feeder.id, job.dedupe) === undefined) enqueueOrReviveTransient(deps.ops, { feeder: feeder.id, ...job }, deps.now());
      }
      requeueUnrouted(deps.ops, feeder.id, deps.now());
      if (answer.value.next === null) setCursor(deps.ops, feeder.id, stream, new Date(startedAt));
    })();
    if (answer.value.next === null) return { kind: "done" };
    deps.log.warn("feeder-catch-up-limit", { feeder: feeder.id, folder });
    return { kind: "stopped", next: answer.value.next, startedAt };
  }

  function park(feeder: GraphFeederConfig, mailbox: string, folder: MailFolder, stopped: { next: string; startedAt: string }): void {
    const locator: CatchUpLocator = { mailbox, folder, next_link: stopped.next, started_at: stopped.startedAt, step_at: deps.now().toISOString() };
    parkCatchUp(deps.ops, { feeder: feeder.id, kind: "graph-lifecycle", dedupe: catchUpJob(mailbox, folder).dedupe, locator }, later(CATCH_UP_EVERY_MS), deps.now());
  }

  /** A `missed` or a new subscription: the gap of one folder. A run that waits for its next look already covers it. */
  async function catchUp(feeder: GraphFeederConfig, wire: Wired, mailbox: string, folder: SubscriptionFolder): Promise<GraphFailure | null> {
    if (folder === "chats") {
      enqueueOrRevive(deps.ops, { feeder: feeder.id, ...chatsJob(mailbox) }, deps.now());
      return null;
    }
    if (jobByDedupe(deps.ops, feeder.id, catchUpJob(mailbox, folder).dedupe)?.code === CATCH_UP_LIMIT_CODE) return null;
    const run = await readDelta(feeder, wire, mailbox, folder, {});
    if (run.kind === "failure") return run.failure;
    if (run.kind === "stopped") park(feeder, mailbox, folder, run);
    return null;
  }

  /** §10.1: every 6 h per folder and for chats, whatever the subscription's state. A new mailbox has its stand from its first subscription (§4). */
  function queueDueCatchUps(feeder: GraphFeederConfig): void {
    const now = deps.now();
    for (const box of feeder.mailboxes) {
      const looks = [
        ...box.folders.map((folder) => ({ folder, job: catchUpJob(box.address, folder) })),
        ...(box.chats ? [{ folder: "chats" as const, job: chatsJob(box.address) }] : []),
      ];
      for (const { folder, job } of looks) {
        const stand = cursorAt(deps.ops, feeder.id, graphStream(box.address, folder));
        if (stand === undefined || now.getTime() - Date.parse(stand) < CATCH_UP_EVERY_MS) continue;
        const last = jobByDedupe(deps.ops, feeder.id, job.dedupe);
        // A failed run stays visible until the next look; it is not repeated on every tick.
        if (last?.state === "failed" && now.getTime() - Date.parse(last.updated_at) < CATCH_UP_EVERY_MS) continue;
        enqueueOrRevive(deps.ops, { feeder: feeder.id, ...job }, now);
      }
    }
  }

  /** Graph gave up the state behind a stored link (`410`, or `404` and `400` for a token it no longer reads): start over from the stand. */
  function linkExpired(failure: GraphFailure): boolean {
    return failure.kind === "unreachable" && ["http-400", "http-404", "http-410"].includes(failure.code);
  }

  async function runCatchUpJob(job: JobRow, feeder: GraphFeederConfig, wire: Wired, locator: CatchUpLocator): Promise<void> {
    const { mailbox, folder } = locator;
    if (mailboxOf(feeder, mailbox)?.folders.includes(folder) !== true) {
      setJob(job, { state: "empty", code: "no-route" });
      return;
    }
    const run = await readDelta(feeder, wire, mailbox, folder, locator);
    if (run.kind === "done") {
      setJob(job, { state: "stored", code: null, locator: { mailbox, folder } });
    } else if (run.kind === "stopped") {
      park(feeder, mailbox, folder, run);
    } else if (locator.next_link !== undefined && linkExpired(run.failure)) {
      setJob(job, { state: "waiting", code: "catch-up-restart", nextTry: later(WAIT_MS), locator: { mailbox, folder } });
    } else {
      failJob(job, run.failure, null, Date.parse(locator.step_at ?? job.created_at));
    }
  }

  /** §10.1, one mailbox and folder. */
  async function keepSubscription(feeder: GraphFeederConfig, wire: Wired, slot: { mailbox: string; folder: SubscriptionFolder }, row: SubscriptionRow | undefined): Promise<void> {
    const now = deps.now().getTime();
    if (row !== undefined && now < Date.parse(row.renew_at)) return;
    if (row === undefined || !isCreated(row) || now >= Date.parse(row.expires_at)) {
      await createSubscription(feeder, wire, slot, row);
      return;
    }
    const renewed = await wire.client.renewSubscription(row.subscription_id, expiryFor(slot.folder));
    if (renewed.ok) saveAnswer(feeder, slot, renewed.value);
    else if (renewed.kind === "not-found") await createSubscription(feeder, wire, slot, row);
    else markFailing(feeder, slot, row, renewed);
  }

  /** §10.1: a mailbox no longer configured. A failed `DELETE` keeps the row, so the subscription is not forgotten at Graph. */
  async function removeSubscription(feeder: GraphFeederConfig, wire: Wired, row: SubscriptionRow): Promise<void> {
    if (!isCreated(row)) {
      dropSubscription(deps.ops, row);
      return;
    }
    // That mark says reading was refused, not that the last DELETE failed: its `renew_at` is no time to wait for.
    if (row.state === "failing" && row.code !== CHATS_FORBIDDEN && deps.now().getTime() < Date.parse(row.renew_at)) return;
    const answer = await wire.client.deleteSubscription(row.subscription_id);
    if (answer.ok || answer.kind === "not-found") dropSubscription(deps.ops, row);
    else markFailing(feeder, row, row, answer);
  }

  async function keepSubscriptions(feeder: GraphFeederConfig, wire: Wired): Promise<void> {
    const rows = subscriptionsOf(deps.ops, feeder.id);
    const slots = feeder.mailboxes.flatMap((m) => [...m.folders, ...(m.chats ? (["chats"] as const) : [])].map((folder): { mailbox: string; folder: SubscriptionFolder } => ({ mailbox: m.address, folder })));
    const steps = [
      ...slots.map((slot) => () => keepSubscription(feeder, wire, slot, rows.find((r) => r.mailbox === slot.mailbox && r.folder === slot.folder))),
      ...rows.filter((r) => !slots.some((slot) => slot.mailbox === r.mailbox && slot.folder === r.folder)).map((row) => () => removeSubscription(feeder, wire, row)),
    ];
    for (const step of steps) {
      if (isBlocked(feeder.id) || deps.isStopped()) return;
      try {
        await step();
      } catch (error) {
        deps.log.error("feeder-subscription", { feeder: feeder.id, code: "internal", name: error instanceof Error ? error.name : typeof error });
      }
    }
  }

  /**
   * §10.4: the first copy holds the watch; a later one calls no store, or versions would flip at every check. A later
   * copy is still a sighting of its folder (the operator's mail in Sent, first read from a colleague's Inbox).
   */
  function storeFirst(job: JobRow, feeder: string, db: Db, target: { scope: string; externalId: string; sighting?: Sighting }, request: SourceRequest): void {
    const { scope, externalId, sighting } = target;
    const sourceId = request.source.id;
    const holder = watchOfSource(deps.ops, feeder, scope, sourceId);
    if (holder !== undefined && holder.external_id !== externalId) {
      if (sighting !== undefined) recordCopySighting(deps, feeder, db, request, sighting);
      setJob(job, { state: "stored", code: "duplicate-copy", scope, sourceId });
      return;
    }
    const outcome = storeRequest(deps, feeder, db, request, sighting === undefined ? {} : { sighting });
    if (outcome.kind === "conflict") {
      setJob(job, { state: "conflict", code: "source-conflict", scope, sourceId });
      return;
    }
    if (outcome.kind === "foreign-copy") {
      setJob(job, { state: "foreign-copy", code: "duplicate-copy", scope, sourceId });
      return;
    }
    recordStored(deps, feeder, { scope, sourceId, externalId, sha: outcome.sha });
    setJob(job, { state: "stored", code: null, scope, sourceId });
  }

  async function readChatDay(client: GraphClient, input: { feeder: string; mailbox: string; chat: string; day: string; scope: string; sourceId: string | null }): Promise<ChatFetch> {
    const { start, end } = dayBoundsInZone(input.day, deps.config.zone);
    // Whatever was created that day was last modified that day or later, and the filter is strict.
    const listed = await client.chatMessagesSince(input.mailbox, new Date(start.getTime() - 1000));
    if (!listed.ok) return { kind: "failure", failure: listed.kind === "not-found" ? { ok: false, kind: "unreachable", code: "http-404" } : listed };
    const messages = listed.value.filter((m) => {
      const at = Date.parse(m.createdDateTime);
      return m.chatId === input.chat && m.messageType === "message" && at >= start.getTime() && at < end.getTime();
    });
    const members = await client.chatMembers(input.chat);
    if (!members.ok) return members.kind === "not-found" ? { kind: "gone" } : { kind: "failure", failure: members };
    clearChatsForbidden(deps.ops, input.feeder, input.mailbox);
    const built = buildChatRequest({ scope: input.scope, day: input.day, chat: input.chat, sourceId: input.sourceId, messages, members: members.value, limits: deps.config.limits });
    if (built.ok) {
      noteReplaced(deps, input.feeder, "graph-chat-day", built.replaced);
      noteDropped(deps, input.feeder, built.dropped);
      return { kind: "request", request: built.request };
    }
    return built.code === "empty" ? { kind: "final", state: "empty", code: "chat-day-empty" } : { kind: "final", state: "failed", code: built.code };
  }

  /** What a job or a watch of this external id may read; null once the mailbox or its chats are off. */
  function targetOf(feeder: GraphFeederConfig, watch: WatchRow): Target | null {
    const mailbox = feeder.mailboxes.find((m) => watch.external_id.startsWith(`${m.address}/`));
    if (mailbox === undefined) return null;
    const rest = watch.external_id.slice(mailbox.address.length + 1);
    if (!watch.source_id.startsWith("chat:")) return { kind: "mail", mailbox: mailbox.address, messageId: rest };
    if (!mailbox.chats) return null;
    const cut = rest.lastIndexOf("/");
    return { kind: "chat", mailbox: mailbox.address, chat: rest.slice(0, cut), day: rest.slice(cut + 1) };
  }

  function providerFailure(failure: GraphFailure, feeder: string, target: Target): ProviderFailure {
    if (failure.kind === "forbidden") {
      if (target.kind === "chat") noteChatsForbidden(feeder, target.mailbox);
      return { ok: false, kind: "auth-failed" };
    }
    return failure.kind === "bad-link" ? { ok: false, kind: "unreachable", code: "graph-bad-link" } : failure;
  }

  /** One look at the provider for a stored source (§12); only a `404` reads as deleted. */
  async function check(feeder: GraphFeederConfig, wire: Wired, watch: WatchRow, target: Target): Promise<Checked> {
    const db = openScope(deps, watch.scope);
    if (db === null) return { upstream: "unreachable", refresh: null, failure: null };
    const kind = target.kind === "mail" ? "graph-mail" : "graph-chat-day";
    const actor = feederName(feeder.id);
    const locator = target.kind === "mail" ? { mailbox: target.mailbox, message_id: target.messageId } : { mailbox: target.mailbox, chat: target.chat, day: target.day };
    const watched = { feeder: feeder.id, kind, externalId: watch.external_id, locator, scope: watch.scope, sourceId: watch.source_id } as const;
    const fetched: MailFetch | ChatFetch =
      target.kind === "mail" ? await fetchMail(wire.client, target.mailbox, target.messageId, { scope: watch.scope, limits: deps.config.limits, onReplaced: (n) => { noteReplaced(deps, feeder.id, "graph-mail", n); }, onNoText: (reason) => { deps.log.info("graph-attachment-no-text", { feeder: feeder.id, reason }); } }) : await readChatDay(wire.client, { feeder: feeder.id, mailbox: target.mailbox, chat: target.chat, day: target.day, scope: watch.scope, sourceId: watch.source_id });
    switch (fetched.kind) {
      case "gone":
        markDeleted(deps, db, watch, actor);
        return { upstream: "deleted", refresh: null };
      case "failure":
      case "attachments-unread":
        return { upstream: "unreachable", refresh: null, failure: providerFailure(fetched.failure, feeder.id, target) };
      case "attachments-pending":
        markFound(deps, db, watch, actor);
        logStands(deps, feeder.id, kind, "attachments-pending");
        return { upstream: "ok", refresh: null };
      case "final":
        markFound(deps, db, watch, actor);
        logStands(deps, feeder.id, kind, fetched.code);
        noteIfRefused(deps, watched, fetched.code);
        return { upstream: "ok", refresh: null };
      case "request":
        markFound(deps, db, watch, actor);
        return storeIfChanged(deps, watched, db, watch, fetched.request);
    }
  }

  /** Stored before, and its job came again after the 30 days of `purgeFinalJobs`: a re-check. */
  async function recheck(job: JobRow, feeder: GraphFeederConfig, wire: Wired, watch: WatchRow): Promise<void> {
    const target = targetOf(feeder, watch);
    if (target === null) {
      setJob(job, { state: "empty", code: "no-route" });
      return;
    }
    const checked = await inChain(watch.source_id, () => check(feeder, wire, watch, target));
    if (checked.upstream === "unreachable" && checked.failure !== null) onFailure(job, checked.failure);
    else if (checked.upstream === "unreachable") setJob(job, { state: "waiting", code: "scope-unavailable", nextTry: later(WAIT_MS), scope: watch.scope });
    else setJob(job, { state: "stored", code: null, scope: watch.scope, sourceId: watch.source_id });
  }

  function failMailFetch(job: JobRow, fetched: Exclude<MailFetch, { kind: "request" }>): void {
    switch (fetched.kind) {
      case "gone":
        // A notified message that answers 404 has no meaning yet: retried, never a guess.
        retryWithBackoff(job, "upstream-unavailable");
        return;
      case "failure":
        failJob(job, fetched.failure, null);
        return;
      case "attachments-unread":
        // Not fully read means not done (§10.2): nothing is stored, and the mail is read again.
        if (fetched.failure.kind === "unreachable" || fetched.failure.kind === "invalid") retryWithBackoff(job, "attachments-pending");
        else failJob(job, fetched.failure, null);
        return;
      case "attachments-pending":
        if (deps.now().getTime() - Date.parse(job.created_at) >= ATTACHMENTS_DEADLINE_MS) setJob(job, { state: "failed", code: "attachments-missing" });
        else setJob(job, { state: "waiting", code: "attachments-pending", nextTry: later(WAIT_MS) });
        return;
      case "final":
        setJob(job, { state: fetched.state, code: fetched.code });
    }
  }

  /**
   * The folder of a mail job is the subscription's or the delta's; a `sent` sighting is proven by asking the folder
   * itself (architecture.md §17.9 S2), and without that answer the mail is stored but not sighted as sent.
   */
  async function sightingOf(feeder: GraphFeederConfig, client: GraphClient, mail: { mailbox: string; messageId: string; folder: MailFolder | undefined; textForm: SightingTextForm }): Promise<Sighting | null> {
    if (mail.folder === undefined) return null;
    if (mail.folder === "inbox") return { mailbox: mail.mailbox, folder: "received" };
    const inFolder = await client.messageInFolder(mail.mailbox, "sentitems", mail.messageId);
    if (inFolder.ok && inFolder.value) return { mailbox: mail.mailbox, folder: "sent", proof: "graph-folder", textForm: mail.textForm };
    deps.log.info("graph-sighting-unproven", { feeder: feeder.id, code: inFolder.ok ? "not-in-folder" : inFolder.kind });
    return null;
  }

  async function runMailJob(job: JobRow, feeder: GraphFeederConfig, wire: Wired): Promise<void> {
    const { mailbox, message_id: messageId, folder } = MailLocator.parse(JSON.parse(job.locator));
    const route = routeMailbox(feeder, mailbox);
    if (route.kind === "unrouted") {
      deps.log.warn("feeder-unrouted", { feeder: feeder.id, job: job.seq, reason: route.reason, candidates: route.candidates.length });
      setJob(job, { state: "unrouted", code: route.reason });
      return;
    }
    const externalId = job.dedupe;
    const watch = watchOfExternal(deps.ops, feeder.id, externalId);
    if (watch !== undefined) {
      await recheck(job, feeder, wire, watch);
      return;
    }
    const db = openScope(deps, route.scope);
    if (db === null) {
      setJob(job, { state: "waiting", code: "scope-unavailable", nextTry: later(WAIT_MS), scope: route.scope });
      return;
    }
    await inChain(`graph:${externalId}`, async () => {
      const fetched = await fetchMail(wire.client, mailbox, messageId, { scope: route.scope, limits: deps.config.limits, onReplaced: (n) => { noteReplaced(deps, feeder.id, "graph-mail", n); }, onNoText: (reason) => { deps.log.info("graph-attachment-no-text", { feeder: feeder.id, reason }); } });
      if (fetched.kind !== "request") {
        failMailFetch(job, fetched);
        return;
      }
      const sighting = await sightingOf(feeder, wire.client, { mailbox, messageId, folder, textForm: fetched.textForm });
      storeFirst(job, feeder.id, db, { scope: route.scope, externalId, ...(sighting === null ? {} : { sighting }) }, fetched.request);
    });
  }

  /** §7: every message the notification may be about only names a chat and day; the day itself is read once it closed. */
  async function runChatsJob(job: JobRow, feeder: GraphFeederConfig, wire: Wired): Promise<void> {
    const { mailbox } = ChatsLocator.parse(JSON.parse(job.locator));
    if (mailboxOf(feeder, mailbox)?.chats !== true) {
      setJob(job, { state: "empty", code: "chats-off" });
      return;
    }
    const stream = graphStream(mailbox, "chats");
    const now = deps.now();
    const stand = Date.parse(cursorAt(deps.ops, feeder.id, stream) ?? now.toISOString());
    const listed = await wire.client.chatMessagesSince(mailbox, new Date(stand - CATCH_UP_OVERLAP_MS));
    if (!listed.ok) {
      failJob(job, listed.kind === "not-found" ? { ok: false, kind: "unreachable", code: "http-404" } : listed, mailbox);
      return;
    }
    clearChatsForbidden(deps.ops, feeder.id, mailbox);
    deps.ops.transaction(() => {
      for (const message of listed.value) {
        if (message.messageType !== "message") continue;
        const day = dayInZone(new Date(message.createdDateTime), deps.config.zone);
        const dedupe = `${mailbox}/${message.chatId}/${day}`;
        if (watchOfExternal(deps.ops, feeder.id, dedupe) !== undefined) continue;
        const nextTry = new Date(dayBoundsInZone(day, deps.config.zone).end.getTime() + DAY_CLOSE_DELAY_MS);
        enqueueOrReviveTransient(deps.ops, { feeder: feeder.id, kind: "graph-chat-day", dedupe, locator: { mailbox, chat: message.chatId, day }, nextTry }, now);
      }
      setCursor(deps.ops, feeder.id, stream, now);
    })();
    setJob(job, { state: "stored", code: null });
  }

  async function runChatDayJob(job: JobRow, feeder: GraphFeederConfig, wire: Wired): Promise<void> {
    const { mailbox, chat, day } = DayLocator.parse(JSON.parse(job.locator));
    const box = mailboxOf(feeder, mailbox);
    if (box?.chats !== true) {
      setJob(job, { state: "empty", code: "chats-off" });
      return;
    }
    const externalId = job.dedupe;
    const watch = watchOfExternal(deps.ops, feeder.id, externalId);
    if (watch !== undefined) {
      await recheck(job, feeder, wire, watch);
      return;
    }
    const db = openScope(deps, box.scope);
    if (db === null) {
      setJob(job, { state: "waiting", code: "scope-unavailable", nextTry: later(WAIT_MS), scope: box.scope });
      return;
    }
    // The job was created while the day ran; its 24 h start when the day is read.
    const since = dayBoundsInZone(day, deps.config.zone).end.getTime() + DAY_CLOSE_DELAY_MS;
    await inChain(`graph:${externalId}`, async () => {
      const fetched = await readChatDay(wire.client, { feeder: feeder.id, mailbox, chat, day, scope: box.scope, sourceId: null });
      switch (fetched.kind) {
        case "request":
          storeFirst(job, feeder.id, db, { scope: box.scope, externalId }, fetched.request);
          return;
        case "final":
          setJob(job, { state: fetched.state, code: fetched.code });
          return;
        case "gone":
          retryWithBackoff(job, "upstream-unavailable", since);
          return;
        case "failure":
          failJob(job, fetched.failure, mailbox, since);
      }
    });
  }

  const chatMailboxOf = (row: SubscriptionRow): string | null => (row.folder === "chats" ? row.mailbox : null);

  async function reauthorize(job: JobRow, feeder: GraphFeederConfig, wire: Wired, row: SubscriptionRow): Promise<void> {
    const slot = { mailbox: row.mailbox, folder: row.folder };
    const reauthorized = await wire.client.reauthorizeSubscription(row.subscription_id);
    if (reauthorized.ok) {
      setJob(job, { state: "stored", code: null });
      return;
    }
    const patched = await wire.client.renewSubscription(row.subscription_id, expiryFor(row.folder));
    if (patched.ok) {
      saveAnswer(feeder, slot, patched.value);
      setJob(job, { state: "stored", code: null });
    } else if (patched.kind === "not-found") {
      await recreateForJob(job, feeder, wire, row);
    } else {
      failJob(job, patched, chatMailboxOf(row));
    }
  }

  async function recreateForJob(job: JobRow, feeder: GraphFeederConfig, wire: Wired, row: SubscriptionRow): Promise<void> {
    const created = await createSubscription(feeder, wire, { mailbox: row.mailbox, folder: row.folder }, row);
    if (created.ok) setJob(job, { state: "stored", code: null });
    else failJob(job, created, chatMailboxOf(row));
  }

  async function runLifecycleJob(job: JobRow, feeder: GraphFeederConfig, wire: Wired): Promise<void> {
    const raw: unknown = JSON.parse(job.locator);
    const catchingUp = CatchUpLocator.safeParse(raw);
    if (catchingUp.success) {
      await runCatchUpJob(job, feeder, wire, catchingUp.data);
      return;
    }
    const { subscription, event } = LifecycleLocator.parse(raw);
    const row = subscriptionById(deps.ops, feeder.id, subscription);
    if (row === undefined) {
      setJob(job, { state: "empty", code: "subscription-gone" });
      return;
    }
    if (event === "reauthorizationRequired") {
      await reauthorize(job, feeder, wire, row);
      return;
    }
    if (event === "subscriptionRemoved") {
      await recreateForJob(job, feeder, wire, row);
      return;
    }
    const failure = await catchUp(feeder, wire, row.mailbox, row.folder);
    if (failure === null) setJob(job, { state: "stored", code: null });
    else failJob(job, failure, chatMailboxOf(row));
  }

  function runJob(job: JobRow, feeder: GraphFeederConfig, wire: Wired): Promise<void> {
    switch (job.kind) {
      case "graph-mail":
        return runMailJob(job, feeder, wire);
      case "graph-chats":
        return runChatsJob(job, feeder, wire);
      case "graph-chat-day":
        return runChatDayJob(job, feeder, wire);
      case "graph-lifecycle":
        return runLifecycleJob(job, feeder, wire);
      case "jamie-meeting":
        throw new Error("jamie job under a graph feeder");
    }
  }

  async function runWatches(feeder: GraphFeederConfig, wire: Wired): Promise<void> {
    for (const watch of dueWatches(deps.ops, feeder.id, deps.now())) {
      if (isBlocked(feeder.id) || deps.isStopped()) return;
      const target = targetOf(feeder, watch);
      if (target === null) {
        // The operator took this mailbox or its chats away: nothing is read from it any more.
        clearFinding(deps.ops, feeder.id, watchFailedFinding(watch.external_id));
        setWatchSchedule(deps.ops, watch, { step: FINISHED_STEP, nextCheck: null, failures: 0 });
        continue;
      }
      const kind = target.kind === "mail" ? "graph-mail" : "graph-chat-day";
      try {
        await inChain(watch.source_id, async () => {
          const checked = await check(feeder, wire, watch, target);
          scheduleAfterCheck(deps, watch, kind, checked, control.watchRetryAt(checked, feeder.id, watch.failures));
        });
      } catch (error) {
        deps.log.error("feeder-job", { feeder: feeder.id, kind, state: "stored", code: "internal", name: error instanceof Error ? error.name : typeof error });
        retryWatch(deps, watch, kind, "internal", control.watchBackoffAt(watch.failures));
      }
    }
  }

  return {
    async run(feeder) {
      const wire = wired.get(feeder.id);
      if (wire === undefined) return;
      await keepSubscriptions(feeder, wire);
      for (const job of dueJobs(deps.ops, feeder.id, deps.now())) {
        if (isBlocked(feeder.id) || deps.isStopped()) return;
        await control.guarded(job, () => runJob(job, feeder, wire));
      }
      // After the jobs: a `missed` of this tick has moved the stand, and the look is due no more.
      queueDueCatchUps(feeder);
      if (!isBlocked(feeder.id) && !deps.isStopped()) await runWatches(feeder, wire);
    },

    refresh(feeder, scope, sourceId) {
      const wire = wired.get(feeder.id);
      const watch = watchOfSource(deps.ops, feeder.id, scope, sourceId);
      const target = watch === undefined ? null : targetOf(feeder, watch);
      if (wire === undefined || watch === undefined || target === null) return null;
      return inChain(sourceId, () => check(feeder, wire, watch, target));
    },
  };
}
