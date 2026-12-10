import type { ReleaseLinks } from "../domain/release-links.js";
import { createHash } from "node:crypto";
import { agentEmailsOf, type Config } from "../config/file.js";
import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { storeAndRefresh, type RefreshContext, type SourceRefresh, type StoreAndRefreshResult } from "../decision/policy/source-refresh.js";
import { searchSettings } from "../domain/rules.js";
import { identityOfRequest } from "../domain/source-read.js";
import { asciiLowerCase, checkProducedRequest, checkProducedShape, isBlankLabel, isBlankText, isParticipantName, type MAIL_NO_TEXT, Participant, type AttachmentIn, type Segment, type SourceLimits, type SourceRefusal, type SourceRequest, type SourceStored } from "../domain/source-schemas.js";
import type { SourceConflict } from "../domain/sources.js";
import type { SourceVersionListener } from "../contracts/ports.js";
import type { Logger } from "../log.js";
import { recordSighting, type Sighting } from "../trust/sightings.js";
import type { GraphAttachment, GraphChatMember, GraphChatMessage, GraphMail } from "./graph-client.js";
import { splitLongBlock } from "./jamie-transcript.js";
import { decodeHeaderWords, firstHeader, firstMailId, htmlToText, mailAuthOf, mailDateOf, NO_NAME, NO_SUBJECT, threadOf, type MailHeader, type RawMail } from "./mail-parse.js";
import { insertWatch, setWatchSha, watchOfExternal, type FeederCounters } from "./ops-tables.js";

/** A provider's content on its way into a scope (docs/feeders.md F2): `feeder:<id>` is set only here. */

export interface IngestDeps {
  ops: Db;
  scopes: ScopeStore;
  config: Config;
  now: () => Date;
  log: Logger;
  counters: FeederCounters;
  /**
   * Package `extraction` creates the job of each stored version in the same transaction (docs/memory.md
   * §2). Absent until the integration passes it: then no job is created, which `doctor` reports.
   */
  listener?: SourceVersionListener | undefined;
  /** What an adoption of a source refresh releases (D309), brought by the memory runtime. */
  release: ReleaseLinks | undefined;
  /** The standing discard policy's writer and the gate for a source refresh (D480, S4), brought by the memory runtime. */
  standing?: RefreshStanding;
}

const HOUR_MS = 3_600_000;
/** Check at stored_at + 2 h, + 24 h, + 72 h (§12); after the last, only `sources refresh`. */
const WATCH_OFFSETS_MS = [2 * HOUR_MS, 24 * HOUR_MS, 72 * HOUR_MS];
export const FINISHED_STEP = WATCH_OFFSETS_MS.length;

/** When a watch at `step` is next due, or null once finished. */
export function nextCheckAt(storedAt: string, step: number): Date | null {
  const offset = WATCH_OFFSETS_MS[step];
  return offset === undefined ? null : new Date(Date.parse(storedAt) + offset);
}

export function feederName(id: string): string {
  return `feeder:${id}`;
}

/** What decides whether a provider's answer changed: the §6.1 identity plus `auth` (§12). */
export function requestSha(request: SourceRequest): string {
  const source = request.source;
  const canonical = JSON.stringify({
    identity: identityOfRequest(request, ""),
    text: request.text ?? null,
    auth: source.kind === "mail" ? (source.auth ?? null) : null,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** The scope's handle, or null while it has no file or is locked: the job waits (§11). */
export function openScope(deps: Pick<IngestDeps, "scopes">, scope: string): Db | null {
  try {
    return deps.scopes.open(scope);
  } catch (error) {
    if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return null;
    throw error;
  }
}

export type StoredRefresh = SourceRefresh;

export type StoreOutcome =
  | { kind: "stored"; stored: SourceStored; refresh: StoredRefresh | null; sha: string }
  | { kind: "foreign-copy" }
  | { kind: "conflict"; reason: SourceConflict };

/**
 * Tells the extractor about a new own version, inside the caller's transaction, so a version and its job
 * exist together or not at all. A copy on a foreign lane is no version of the source and reaches no one.
 * True only when the listener queued a job for it.
 */
export function notifyStored(listener: SourceVersionListener | undefined, db: Db, event: { scope: string; result: StoreAndRefreshResult; extract: boolean }): boolean {
  const { result } = event;
  if (listener === undefined || !result.ok || result.foreignCopy || !result.stored.created) return false;
  // A version that only gained heading paths says nothing new (D402): the text it would extract from is the one before.
  if (result.refresh?.changes.every((change) => change === "headings") === true) return false;
  return listener.stored(db, { scope: event.scope, source_id: result.stored.id, version: result.stored.version, extract: event.extract });
}

/** The standing discard policy's writer and the gate a source refresh takes from the memory runtime (D480, S4). */
export type RefreshStanding = Required<Pick<RefreshContext, "discard" | "gate">>;

/** Store, refresh and notify in one transaction: the one way a feeder or connector writes a source. */
export function storeNotified(db: Db, request: SourceRequest, context: RefreshContext, notify: { listener: SourceVersionListener | undefined; extract: boolean }): StoreAndRefreshResult {
  return db.transaction(() => {
    const result = storeAndRefresh(db, request, context);
    notifyStored(notify.listener, db, { scope: request.scope, result, extract: notify.extract });
    return result;
  })();
}

/**
 * The one way into a scope; rule versions it wrote raise the backup count, as in the route (§5.8). A mail feeder names
 * where it found the mail (`sighting`), recorded in the store's transaction on every store, a repeat included
 * (architecture.md §17.3); a foreign copy or a conflict records none.
 */
export function storeRequest(deps: IngestDeps, feeder: string, db: Db, request: SourceRequest, options: { extract?: boolean; sighting?: Sighting } = {}): StoreOutcome {
  const now = deps.now();
  const context: RefreshContext = { feeder: feederName(feeder), now, search: searchSettings(deps.config), approval: deps.config.approval, log: deps.log, release: deps.release, agentEmails: agentEmailsOf(deps.config), feeders: deps.config.feeders, ...deps.standing };
  const result = db.transaction(() => {
    const stored = storeNotified(db, request, context, { listener: deps.listener, extract: options.extract ?? true });
    if (stored.ok && !stored.foreignCopy && options.sighting !== undefined) recordSighting(db, { request, feeder: context.feeder, sighting: options.sighting, at: now });
    return stored;
  })();
  if (!result.ok) {
    deps.log.warn("source-conflict", { feeder, scope: request.scope, reason: result.conflict });
    return { kind: "conflict", reason: result.conflict };
  }
  if (result.foreignCopy) {
    deps.log.info("source-foreign-copy", { feeder, scope: request.scope });
    return { kind: "foreign-copy" };
  }
  if (result.refresh?.wroteVersions === true || result.passages) deps.scopes.recordWrite(request.scope);
  return { kind: "stored", stored: result.stored, refresh: result.refresh, sha: requestSha(request) };
}

/** A copy the Graph worker does not store again (§10.4) is still found in its folder, when it carries what is stored. */
export function recordCopySighting(deps: Pick<IngestDeps, "now">, feeder: string, db: Db, request: SourceRequest, sighting: Sighting): void {
  db.transaction(() => {
    recordSighting(db, { request, feeder: feederName(feeder), sighting, at: deps.now() });
  })();
}

/** Created at the first store, step 0; a later store of the same source only moves `last_sha`. */
export function recordStored(deps: IngestDeps, feeder: string, target: { scope: string; sourceId: string; externalId: string; sha: string }): void {
  const existing = watchOfExternal(deps.ops, feeder, target.externalId);
  if (existing !== undefined) {
    setWatchSha(deps.ops, existing, target.sha);
    return;
  }
  const storedAt = deps.now().toISOString();
  insertWatch(deps.ops, {
    feeder,
    scope: target.scope,
    source_id: target.sourceId,
    external_id: target.externalId,
    stored_at: storedAt,
    next_check: nextCheckAt(storedAt, 0)?.toISOString() ?? null,
    step: 0,
    last_sha: target.sha,
    deleted_at: null,
    failures: 0,
  });
}

/** The contract names no text for these fields; an empty one would refuse the whole mail or chat day. */
const UNKNOWN_MEDIA_TYPE = "application/octet-stream";

export type Built = { ok: true; request: SourceRequest; replaced: number } | { ok: false; code: "source-invalid" | SourceRefusal };
/** `mail-no-text` only ever for a mail; a chat day keeps the narrower `Built`. */
type BuiltChecked = Built | { ok: false; code: typeof MAIL_NO_TEXT };

/** §6.1a: forbidden control characters become spaces, then the check of `POST /v1/sources`; a refused job stores nothing and is never cut to fit. */
function checked(request: unknown, limits: SourceLimits): BuiltChecked {
  const check = checkProducedRequest(request, limits);
  return check.ok ? check : { ok: false, code: check.code };
}

/** `checked` without the rule on readable text: Graph reads a PDF's text after the mail was built (§10.2). */
function shaped(request: unknown, limits: SourceLimits): Built {
  const check = checkProducedShape(request, limits);
  return check.ok ? check : { ok: false, code: check.code };
}

/** A body of spaces only is no text: left out, so the rule on readable text judges the attachments alone (§6.1a). */
function textOf(text: string | null | undefined): { text: string } | Record<string, never> {
  return text === null || text === undefined || isBlankText(text) ? {} : { text };
}

/** §7, §9.4: a participant left out alone, a counter per participant; never who. */
export function noteDropped(deps: Pick<IngestDeps, "counters">, feeder: string, dropped: number): void {
  for (let i = 0; i < dropped; i += 1) deps.counters.count(feeder, "participant_dropped");
}

/** §6.1a, §18: how many, per source; never where or what. */
export function noteReplaced(deps: Pick<IngestDeps, "log">, feeder: string, kind: string, replaced: number): void {
  if (replaced > 0) deps.log.info("source-control-replaced", { feeder, kind, replaced });
}

function attachmentOf(attachment: Pick<GraphAttachment, "id" | "name" | "contentType" | "size">): AttachmentIn {
  return {
    filename: attachment.name !== null && attachment.name !== undefined && !isBlankLabel(attachment.name) ? attachment.name : NO_NAME,
    media_type: attachment.contentType ?? UNKNOWN_MEDIA_TYPE,
    size: attachment.size ?? null,
    external: `graph:${attachment.id}`,
    text: null,
    text_origin: null,
  };
}

function senderOf(mail: GraphMail): string | null {
  const from = mail.from?.emailAddress;
  const address = from?.address;
  if (address === undefined || address === null || isBlankLabel(address)) return null;
  return from?.name !== undefined && from.name !== null && !isBlankLabel(from.name) ? `${from.name} <${address}>` : address;
}

/** §10.3. The caller has passed the checks of §10.2 in their order and runs the rule on readable text once the PDFs are read. */
export function buildMailRequest(mail: GraphMail, attachments: readonly GraphAttachment[], target: { scope: string; limits: SourceLimits }): Built {
  const id = `mail:${mail.internetMessageId ?? ""}`;
  const headers = mail.internetMessageHeaders ?? [];
  const auth = mailAuthOf(headers);
  const occurred = mail.sentDateTime ?? mail.receivedDateTime;
  return shaped({
    scope: target.scope,
    source: {
      kind: "mail",
      id,
      title: mail.subject !== undefined && mail.subject !== null && !isBlankLabel(mail.subject) ? mail.subject : NO_SUBJECT,
      occurred_at: occurred === undefined || occurred === null ? null : new Date(occurred).toISOString(),
      sender: senderOf(mail),
      thread: threadOf(headers, id),
      link: null,
      ...(auth === undefined ? {} : { auth }),
    },
    ...textOf(mail.body?.content),
    attachments: attachments.map(attachmentOf),
  }, target.limits);
}

function segmentsOf(message: GraphChatMessage, startS: number): Segment[] {
  if (message.deletedDateTime !== undefined && message.deletedDateTime !== null) return [];
  const content = message.body.content ?? "";
  const text = message.body.contentType.toLowerCase() === "html" ? htmlToText(content) : content.trim();
  if (isBlankText(text)) return [];
  const name = message.from?.user?.displayName;
  const speaker = name !== undefined && name !== null && !isBlankLabel(name) ? name : null;
  return splitLongBlock(text).map((part) => ({ start_s: startS, speaker, text: part }));
}

/** A member without a usable name is left out alone, and counted (§7). */
function participantOf(member: GraphChatMember): Participant | null {
  if (!isParticipantName(member.displayName)) return null;
  const parsed = Participant.shape.address.safeParse(member.email === null || member.email === undefined ? null : asciiLowerCase(member.email));
  return { name: member.displayName, address: parsed.success ? parsed.data : null };
}

export type BuiltChat = (Extract<Built, { ok: true }> & { dropped: number }) | Extract<BuiltChecked, { ok: false }> | { ok: false; code: "empty" };

/**
 * §7, for the `messageType = 'message'` entries of one chat and zone day. `sourceId` is fixed at the
 * first store: later a deleted first message cannot change the id.
 */
export function buildChatRequest(input: { scope: string; day: string; chat: string; sourceId: string | null; messages: readonly GraphChatMessage[]; members: readonly GraphChatMember[]; limits: SourceLimits }): BuiltChat {
  const ordered = [...input.messages].sort((a, b) => Date.parse(a.createdDateTime) - Date.parse(b.createdDateTime) || (a.id < b.id ? -1 : 1));
  const first = ordered[0];
  if (first === undefined) return { ok: false, code: "empty" };
  const startMs = Date.parse(first.createdDateTime);
  const segments: Segment[] = [];
  for (const message of ordered) {
    segments.push(...segmentsOf(message, Math.floor((Date.parse(message.createdDateTime) - startMs) / 1000)));
  }
  if (segments.length === 0) return { ok: false, code: "empty" };
  const attachments = ordered.filter((message) => message.deletedDateTime === undefined || message.deletedDateTime === null).flatMap((message) => (message.attachments ?? []).map((attachment) => attachmentOf({ ...attachment, size: null })));
  const participants = input.members.map(participantOf).filter((member) => member !== null);
  const built = checked({
    scope: input.scope,
    source: {
      kind: "chat",
      id: input.sourceId ?? `chat:${input.chat}:${first.id}`,
      title: `Chat ${input.day}`,
      occurred_at: new Date(startMs).toISOString(),
      sender: null,
      link: null,
    },
    segments,
    attachments,
    participants,
  }, input.limits);
  return built.ok ? { ...built, dropped: input.members.length - participants.length } : built;
}

/** The authserv-id of an `Authentication-Results` value (RFC 8601 §2.2), ASCII lowercased; null when absent. */
function authservIdOf(value: string): string | null {
  const id = /^\s*([^\s;]+)/.exec(value)?.[1];
  return id === undefined ? null : asciiLowerCase(id);
}

/**
 * The checked sender of a mail this feeder's own receiving server stamped: only the topmost
 * `Authentication-Results`, and only when its authserv-id is that server. A lower header, or one with
 * another id, could have been written by the sender, so it never counts (docs/memory.md §4, §8).
 */
export function trustedAuthOf(headers: readonly MailHeader[], receivingServer: string): ReturnType<typeof mailAuthOf> {
  const top = headers.find((header) => header.name.toLowerCase() === "authentication-results");
  if (top === undefined || authservIdOf(top.value) !== asciiLowerCase(receivingServer)) return undefined;
  return mailAuthOf(headers.filter((header) => header.name.toLowerCase() !== "authentication-results" || header === top));
}

export type BuiltRawMail = BuiltChecked | { ok: false; code: "mail-no-id" | "mail-no-date" };

/**
 * A raw message of a mailbox (Gmail, IMAP) as a request, as `buildMailRequest` builds one from Graph:
 * the Message-ID is the source id, so the same mail from two mailboxes stays one source (docs/memory.md §8).
 * `auth` only from `trustedAuthOf`; attachments as `readAttachments` gave them.
 */
export function buildRawMailRequest(mail: RawMail, attachments: readonly AttachmentIn[], target: { scope: string; limits: SourceLimits; auth: ReturnType<typeof mailAuthOf>; link: string | null }): BuiltRawMail {
  const id = firstMailId(firstHeader(mail.headers, "message-id"));
  if (id === null) return { ok: false, code: "mail-no-id" };
  const at = mailDateOf(mail.headers);
  if (at === null) return { ok: false, code: "mail-no-date" };
  const subject = decodeHeaderWords(firstHeader(mail.headers, "subject") ?? "").trim();
  const from = decodeHeaderWords(firstHeader(mail.headers, "from") ?? "").trim();
  return checked({
    scope: target.scope,
    source: {
      kind: "mail",
      id,
      title: isBlankLabel(subject) ? NO_SUBJECT : subject,
      occurred_at: at,
      sender: isBlankLabel(from) ? null : from,
      thread: threadOf(mail.headers, id),
      link: target.link,
      ...(target.auth === undefined ? {} : { auth: target.auth }),
    },
    ...textOf(mail.text),
    attachments: attachments.map((a) => ({ ...a, filename: isBlankLabel(a.filename) ? NO_NAME : a.filename })),
  }, target.limits);
}
