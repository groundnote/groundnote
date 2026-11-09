import type { Db } from "../db/connection.js";
import { attachmentRef, sourceRef } from "./ids.js";
import { redactedRead } from "./redacted.js";
import type { Redacted } from "./schemas.js";
import {
  SourceRequest,
  type MailAuth,
  type Participant,
  type Segment,
  type SourceChange,
  type SourceOut,
  type SourceQuery,
} from "./source-schemas.js";

export type OwnSourceResult = { kind: "found"; source: SourceOut } | { kind: "redacted"; redacted: Redacted } | { kind: "not-found" };

export interface VersionSegment extends Segment {
  n: number;
}

export interface VersionAttachment {
  n: number;
  filename: string;
  media_type: string;
  size: number | null;
  external: string | null;
  text: string | null;
  text_origin: "ocr" | "description" | "none" | "text-layer";
}

/** One complete version of a source, whichever table it lives in. */
export interface SourceVersion {
  id: string;
  kind: SourceOut["kind"];
  version: number;
  title: string | null;
  occurred_at: string | null;
  sender: string | null;
  thread: string | null;
  link: string | null;
  excerpt: string | null;
  fulltext_sha256: string | null;
  fetched_at: string;
  changes: SourceChange[] | null;
  segments: VersionSegment[];
  attachments: VersionAttachment[];
  participants: Participant[];
}

/** What decides whether a repeat is the same source (docs/feeders.md §6.1); `thread` and `auth` never change. */
export interface SourceIdentity {
  title: string | null;
  occurred_at: string | null;
  sender: string | null;
  link: string | null;
  fulltext_sha256: string | null;
  segments: readonly Segment[];
  attachments: readonly Omit<VersionAttachment, "n">[];
  participants: readonly Participant[];
}

const byNameThenAddress = (a: Participant, b: Participant): number => {
  const [left, right] = [`${a.name}\n${a.address ?? ""}`, `${b.name}\n${b.address ?? ""}`];
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

/** The stored order of participants (docs/feeders.md §5.3): by name, then address, by code unit. */
export function sortedParticipants(participants: readonly Participant[]): Participant[] {
  return [...participants].sort(byNameThenAddress);
}

function sameAttachments(a: SourceIdentity["attachments"], b: SourceIdentity["attachments"]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i];
      return (
        y?.filename === x.filename &&
        x.media_type === y.media_type &&
        x.size === y.size &&
        x.external === y.external &&
        x.text === y.text &&
        x.text_origin === y.text_origin
      );
    })
  );
}

function sameParticipants(a: readonly Participant[], b: readonly Participant[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i];
      return y?.name === x.name && y.address === x.address;
    })
  );
}

/** Same number of segments, each with the same `start_s` and `text`: only labels can differ. */
function sameWords(a: readonly Segment[], b: readonly Segment[]): boolean {
  return (
    a.length > 0 &&
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i];
      return y?.start_s === x.start_s && y.text === x.text;
    })
  );
}

const samePath = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/** The `changes` of docs/feeders.md §6.1, in their fixed order; empty when the two are identical. */
export function changesBetween(before: SourceIdentity, after: SourceIdentity): SourceChange[] {
  const changes: SourceChange[] = [];
  const textDiffers = before.fulltext_sha256 !== after.fulltext_sha256;
  const onlyLabels = textDiffers && sameWords(before.segments, after.segments);
  if (onlyLabels) {
    // Same words: what differs is a speaker or a heading path (D402), and each is named only when it differs.
    const speakers = before.segments.some((x, i) => after.segments[i]?.speaker !== x.speaker);
    const headings = before.segments.some((x, i) => !samePath(x.heading_path, after.segments[i]?.heading_path));
    if (speakers || !headings) changes.push("speakers");
    if (headings) changes.push("headings");
  }
  if (!sameParticipants(before.participants, after.participants)) changes.push("participants");
  if (textDiffers && !onlyLabels) changes.push("text");
  if (before.title !== after.title || before.occurred_at !== after.occurred_at || before.sender !== after.sender || before.link !== after.link) {
    changes.push("metadata");
  }
  if (!sameAttachments(before.attachments, after.attachments)) changes.push("attachments");
  return changes;
}

/** Kind and owner of a stored source: what `POST /ops/sources/:scope/:id/refresh` decides on (docs/feeders.md §16.1). */
export function sourceOwner(db: Db, id: string): { kind: string; feeder: string } | undefined {
  return db.prepare("SELECT kind, feeder FROM source WHERE id = ?").get(id) as { kind: string; feeder: string } | undefined;
}

/** Whether the id has a tombstone. Redaction arrives with migration 0006; a file without it has none. */
export function hasTombstone(db: Db, ref: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM redaction WHERE target = ?").get(ref) !== undefined;
}

export function latestSourceVersion(db: Db, id: string): number | undefined {
  const row = db.prepare("SELECT version FROM current_source WHERE id = ?").get(id) as { version: number } | undefined;
  return row?.version;
}

/**
 * A newer own version of the source than `version` that changed more than its headings (D410): a heading-only version
 * starts no extraction (D402) and a lane copy is no version of the source, so neither makes an older one outdated.
 */
export function hasNewerOwnVersion(db: Db, id: string, version: number): boolean {
  return (
    db
      .prepare("SELECT 1 FROM source_version v WHERE v.source_id = ? AND v.version > ? AND EXISTS (SELECT 1 FROM json_each(v.changes) j WHERE j.value <> 'headings')")
      .get(id, version) !== undefined
  );
}

const HEAD_COLUMNS = "title, occurred_at, sender, link, excerpt, fulltext_sha256, fetched_at";
const ATTACHMENT_COLUMNS = "n, filename, media_type, size, external, text, text_origin";
const SEGMENT_COLUMNS = "n, start_s, speaker, text, heading_path";

/** A stored segment as read: `heading_path` is a JSON array or NULL, and NULL leaves the key out. */
function segmentOf(row: { n: number; start_s: number; speaker: string | null; text: string; heading_path: string | null }): VersionSegment {
  const { heading_path, ...rest } = row;
  return heading_path === null ? rest : { ...rest, heading_path: JSON.parse(heading_path) as string[] };
}

type HeadRow = Pick<SourceVersion, "title" | "occurred_at" | "sender" | "link" | "excerpt" | "fulltext_sha256" | "fetched_at">;

/** Version `n` of a source of this file with all its parts, or undefined when it has no such version. */
export function readSourceVersion(db: Db, id: string, n: number): SourceVersion | undefined {
  const frame = db.prepare("SELECT kind, thread FROM source WHERE id = ?").get(id) as Pick<SourceVersion, "kind" | "thread"> | undefined;
  if (frame === undefined) return undefined;
  const later = n >= 2;
  const head = (
    later
      ? db.prepare(`SELECT ${HEAD_COLUMNS}, changes FROM source_version WHERE source_id = ? AND version = ?`).get(id, n)
      : n === 1
        ? db.prepare(`SELECT ${HEAD_COLUMNS}, NULL AS changes FROM source WHERE id = ?`).get(id)
        : undefined
  ) as (HeadRow & { changes: string | null }) | undefined;
  if (head === undefined) return undefined;
  const segments = (
    (later
      ? db.prepare(`SELECT ${SEGMENT_COLUMNS} FROM source_version_segment WHERE source_id = ? AND version = ? ORDER BY n`).all(id, n)
      : db.prepare(`SELECT ${SEGMENT_COLUMNS} FROM source_segment WHERE source_id = ? ORDER BY n`).all(id)) as Parameters<typeof segmentOf>[0][]
  ).map(segmentOf);
  const attachments = (
    later
      ? db.prepare(`SELECT ${ATTACHMENT_COLUMNS} FROM source_version_attachment WHERE source_id = ? AND version = ? ORDER BY n`).all(id, n)
      : db.prepare(`SELECT ${ATTACHMENT_COLUMNS} FROM source_attachment WHERE source_id = ? ORDER BY n`).all(id)
  ) as VersionAttachment[];
  const participants = db
    .prepare("SELECT name, address FROM source_participant WHERE source_id = ? AND version = ? ORDER BY n")
    .all(id, n) as Participant[];
  const { changes, ...rest } = head;
  return {
    id,
    ...frame,
    version: n,
    ...rest,
    changes: changes === null ? null : (JSON.parse(changes) as SourceChange[]),
    segments,
    attachments,
    participants,
  };
}

/** The identity of a request, with the hash the writer computed for it. */
export function identityOfRequest(request: SourceRequest, fulltextSha256: string): SourceIdentity {
  return {
    title: request.source.title,
    occurred_at: request.source.occurred_at,
    sender: request.source.sender,
    link: request.source.link,
    fulltext_sha256: fulltextSha256,
    segments: request.segments ?? [],
    attachments: request.attachments.map((a) => ({
      filename: a.filename,
      media_type: a.media_type,
      size: a.size,
      external: a.external,
      text: a.text,
      text_origin: a.text_origin ?? "none",
    })),
    participants: sortedParticipants(request.participants ?? []),
  };
}

export interface LaneRow {
  version: number;
  request: SourceRequest;
  fulltextSha256: string;
  storedAt: string;
}

function laneRow(db: Db, feeder: string, id: string, version: number): LaneRow | undefined {
  const row = db
    .prepare("SELECT version, request_json, fulltext_sha256, stored_at FROM source_lane WHERE feeder = ? AND source_id = ? AND version = ?")
    .get(feeder, id, version) as { version: number; request_json: string; fulltext_sha256: string; stored_at: string } | undefined;
  if (row === undefined) return undefined;
  return {
    version: row.version,
    request: SourceRequest.parse(JSON.parse(row.request_json)),
    fulltextSha256: row.fulltext_sha256,
    storedAt: row.stored_at,
  };
}

function newestLaneVersion(db: Db, feeder: string, id: string): number | null {
  const row = db.prepare("SELECT max(version) AS n FROM source_lane WHERE feeder = ? AND source_id = ?").get(feeder, id) as { n: number | null };
  return row.n;
}

/** The newest row of this grant's own copy of a foreign id (docs/feeders.md §6.2). */
export function newestLaneRow(db: Db, feeder: string, id: string): LaneRow | undefined {
  const newest = newestLaneVersion(db, feeder, id);
  return newest === null ? undefined : laneRow(db, feeder, id, newest);
}

/** The thread and `auth` a lane row fixed; for an own source the writer reads the columns. */
export function laneFixed(row: LaneRow): { thread: string | null; auth: MailAuth | undefined } {
  const { source } = row.request;
  return source.kind === "mail" ? { thread: source.thread, auth: source.auth } : { thread: null, auth: undefined };
}

function laneVersion(id: string, row: LaneRow, previous: LaneRow | undefined): SourceVersion {
  const identity = identityOfRequest(row.request, row.fulltextSha256);
  const { source } = row.request;
  return {
    id,
    kind: source.kind,
    version: row.version,
    title: source.title,
    occurred_at: source.occurred_at,
    sender: source.sender,
    thread: laneFixed(row).thread,
    link: source.link,
    excerpt: source.kind === "mail" ? (row.request.text ?? "") : null,
    fulltext_sha256: row.fulltextSha256,
    fetched_at: row.storedAt,
    changes: previous === undefined ? null : changesBetween(identityOfRequest(previous.request, previous.fulltextSha256), identity),
    segments: identity.segments.map((s, i) => ({ n: i + 1, ...s })),
    attachments: identity.attachments.map((a, i) => ({ n: i + 1, ...a })),
    participants: [...identity.participants],
  };
}

function hasSegments(kind: SourceOut["kind"]): boolean {
  return kind === "jamie" || kind === "chat" || kind === "notion";
}

function sourceOut(db: Db, v: SourceVersion, latest: number, input: { scope: string; include: SourceQuery["include"] }): SourceOut {
  // SQLite's own count, so a copy on a lane answers what a stored source would.
  const textChars = v.kind === "mail" ? (db.prepare("SELECT length(?) AS n").get(v.excerpt) as { n: number }).n : null;
  const source: SourceOut = {
    id: v.id,
    scope: input.scope,
    kind: v.kind,
    version: v.version,
    latest_version: latest,
    changes: v.changes,
    title: v.title,
    occurred_at: v.occurred_at,
    sender: v.sender,
    thread: v.thread,
    link: v.link,
    fulltext_sha256: v.fulltext_sha256,
    fetched_at: v.fetched_at,
    text_chars: textChars,
    segment_count: hasSegments(v.kind) ? v.segments.length : null,
    attachments: v.attachments.map(({ text, ...a }) => ({
      ref: attachmentRef(v.id, a.n),
      ...a,
      ...(input.include.attachments ? { text } : {}),
    })),
  };
  if (input.include.text && v.kind === "mail" && v.excerpt !== null) source.text = v.excerpt;
  if (input.include.text && hasSegments(v.kind)) {
    source.segments = v.segments.map(({ start_s, speaker, text, heading_path }) => (heading_path === undefined ? { start_s, speaker, text } : { start_s, speaker, text, heading_path }));
    source.participants = v.participants;
  }
  return source;
}

/**
 * `GET /v1/sources/:id` (architecture 6.2a, D92, docs/feeders.md §6.3). The grant that stored the
 * source reads its versions. Any other grant reads its own lane, in the same shape, which is what
 * an unknown id it stored itself would show; no lane, an unknown version, a redacted lane and an
 * unknown id are the same `not-found`. The `feeder` never leaves this function. Content (mail text,
 * segments, attachment texts) only as asked for in `include`.
 */
export function readOwnSource(
  db: Db,
  input: { id: string; scope: string; feeder: string; include: SourceQuery["include"]; version: number | null },
): OwnSourceResult {
  const owner = db.prepare("SELECT feeder FROM source WHERE id = ?").get(input.id) as { feeder: string } | undefined;
  if (owner === undefined) return { kind: "not-found" };
  if (owner.feeder === input.feeder) {
    const redacted = redactedRead(db, sourceRef(input.id));
    if (redacted !== undefined) return { kind: "redacted", redacted };
    const latest = latestSourceVersion(db, input.id);
    if (latest === undefined) return { kind: "not-found" };
    const version = readSourceVersion(db, input.id, input.version ?? latest);
    return version === undefined ? { kind: "not-found" } : { kind: "found", source: sourceOut(db, version, latest, input) };
  }
  if (hasTombstone(db, `source/${input.id}`)) return { kind: "not-found" };
  const latest = newestLaneVersion(db, input.feeder, input.id);
  if (latest === null) return { kind: "not-found" };
  const n = input.version ?? latest;
  const row = laneRow(db, input.feeder, input.id, n);
  if (row === undefined) return { kind: "not-found" };
  const version = laneVersion(input.id, row, n > 1 ? laneRow(db, input.feeder, input.id, n - 1) : undefined);
  return { kind: "found", source: sourceOut(db, version, latest, input) };
}
