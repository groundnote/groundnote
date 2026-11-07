import { createHash } from "node:crypto";
import type { Config } from "../config/file.js";
import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { storeAndRefresh, type SourceRefresh } from "../decision/policy/source-refresh.js";
import { searchSettings } from "../domain/rules.js";
import { identityOfRequest } from "../domain/source-read.js";
import { asciiLowerCase, checkProducedRequest, isBlankLabel, isBlankText, isParticipantName, Participant, type AttachmentIn, type Segment, type SourceLimits, type SourceRefusal, type SourceRequest, type SourceStored } from "../domain/source-schemas.js";
import type { SourceConflict } from "../domain/sources.js";
import type { Logger } from "../log.js";
import type { GraphAttachment, GraphChatMember, GraphChatMessage, GraphMail } from "./graph-client.js";
import { splitLongBlock } from "./jamie-transcript.js";
import { htmlToText, mailAuthOf, NO_NAME, NO_SUBJECT, threadOf } from "./mail-parse.js";
import { insertWatch, setWatchSha, watchOfExternal, type FeederCounters } from "./ops-tables.js";

/** A provider's content on its way into a scope (docs/feeders.md F2): `feeder:<id>` is set only here. */

export interface IngestDeps {
  ops: Db;
  scopes: ScopeStore;
  config: Config;
  now: () => Date;
  log: Logger;
  counters: FeederCounters;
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

/** The one way into a scope; rule versions it wrote raise the backup count, as in the route (§5.8). */
export function storeRequest(deps: IngestDeps, feeder: string, db: Db, request: SourceRequest): StoreOutcome {
  const result = storeAndRefresh(db, request, {
    feeder: feederName(feeder),
    now: deps.now(),
    search: searchSettings(deps.config),
    approval: deps.config.approval,
    log: deps.log,
  });
  if (!result.ok) {
    deps.log.warn("source-conflict", { feeder, scope: request.scope, reason: result.conflict });
    return { kind: "conflict", reason: result.conflict };
  }
  if (result.foreignCopy) {
    deps.log.info("source-foreign-copy", { feeder, scope: request.scope });
    return { kind: "foreign-copy" };
  }
  if (result.refresh?.wroteVersions === true) deps.scopes.recordWrite(request.scope);
  return { kind: "stored", stored: result.stored, refresh: result.refresh, sha: requestSha(request) };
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

/** §6.1a: forbidden control characters become spaces, then the check of `POST /v1/sources`; a refused job stores nothing and is never cut to fit. */
function checked(request: unknown, limits: SourceLimits): Built {
  const check = checkProducedRequest(request, limits);
  return check.ok ? check : { ok: false, code: check.code };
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

/** §10.3. The caller has passed the checks of §10.2 in their order. */
export function buildMailRequest(mail: GraphMail, attachments: readonly GraphAttachment[], target: { scope: string; limits: SourceLimits }): Built {
  const id = `mail:${mail.internetMessageId ?? ""}`;
  const headers = mail.internetMessageHeaders ?? [];
  const auth = mailAuthOf(headers);
  const occurred = mail.sentDateTime ?? mail.receivedDateTime;
  return checked({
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
    text: mail.body?.content,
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

export type BuiltChat = (Extract<Built, { ok: true }> & { dropped: number }) | Extract<Built, { ok: false }> | { ok: false; code: "empty" };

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
