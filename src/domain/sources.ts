import { createHash } from "node:crypto";
import type { Db } from "../db/connection.js";
import { linkSameExternal } from "../graph/links.js";
import { storeReadings, type StoredText } from "./quote-check.js";
import {
  changesBetween,
  hasTombstone,
  identityOfRequest,
  laneFixed,
  latestSourceVersion,
  newestLaneRow,
  readSourceVersion,
  sortedParticipants,
  type SourceIdentity,
} from "./source-read.js";
import { SourceRequest, type AttachmentIn, type MailAuth, type Segment, type SourceChange, type SourceStored } from "./source-schemas.js";

export type { SourceStored } from "./source-schemas.js";

/** Why a request was refused (docs/feeders.md §6.1, cases 2, 6, 9); only the process log hears the reason. */
export type SourceConflict = "thread-differs" | "auth-differs" | "tombstone" | "new-version-refused";

export type StoreSourceResult =
  | {
      ok: true;
      stored: SourceStored;
      /** Case 4: what the new version of an own source changed; null for every other case. */
      newVersion: SourceChange[] | null;
      /** Cases 5 and 8: the request landed on the grant's lane and was recorded as a foreign copy. */
      foreignCopy: boolean;
    }
  | { ok: false; ref: string; conflict: SourceConflict };

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Canonical JSON of the segments: fixed key order, array order as received. A heading path is a key only
 * where it is set (D402), so the hash of every source without headings stays what it was.
 */
export function canonicalSegments(segments: readonly Segment[]): string {
  return JSON.stringify(
    segments.map((s) => (s.heading_path === undefined ? { start_s: s.start_s, speaker: s.speaker, text: s.text } : { start_s: s.start_s, speaker: s.speaker, text: s.text, heading_path: s.heading_path })),
  );
}

function headingColumn(segment: Segment): string | null {
  return segment.heading_path === undefined ? null : JSON.stringify(segment.heading_path);
}

function fulltextSha256(request: SourceRequest): string {
  if (request.source.kind === "mail") return sha256(request.text ?? "");
  return sha256(canonicalSegments(request.segments ?? []));
}

/** A mail without text (G4) has the empty text, as its hash says: `excerpt` stays set for every mail. */
function storedTextOf(request: SourceRequest): StoredText {
  const kind = request.source.kind;
  if (kind === "mail") return { kind, excerpt: request.text ?? "" };
  return { kind, segments: (request.segments ?? []).map((s, i) => ({ n: i + 1, start_s: s.start_s, text: s.text })) };
}

function insertAttachments(db: Db, sourceId: string, attachments: readonly AttachmentIn[], first: number): void {
  const insert = db.prepare(
    `INSERT INTO source_attachment (source_id, n, filename, media_type, size, external, text, text_origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  attachments.forEach((a, i) => {
    insert.run(sourceId, first + i, a.filename, a.media_type, a.size, a.external, a.text, a.text_origin ?? "none");
  });
}

function insertSource(db: Db, request: SourceRequest, feeder: string, now: Date): void {
  const source = request.source;
  db.prepare(
    `INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    source.id,
    source.kind,
    source.title,
    source.occurred_at,
    source.sender,
    source.kind === "mail" ? source.thread : null,
    source.link,
    source.kind === "mail" ? (request.text ?? "") : null,
    fulltextSha256(request),
    now.toISOString(),
    feeder,
  );
  const insertSegment = db.prepare(
    "INSERT INTO source_segment (source_id, n, start_s, speaker, text, heading_path) VALUES (?, ?, ?, ?, ?, ?)",
  );
  (request.segments ?? []).forEach((s, i) => {
    insertSegment.run(source.id, i + 1, s.start_s, s.speaker, s.text, headingColumn(s));
  });
  storeReadings(db, source.id, 1, storedTextOf(request));
}

function insertParticipants(db: Db, sourceId: string, version: number, request: SourceRequest): void {
  const insert = db.prepare("INSERT INTO source_participant (source_id, version, n, name, address) VALUES (?, ?, ?, ?, ?)");
  sortedParticipants(request.participants ?? []).forEach((p, i) => {
    insert.run(sourceId, version, i + 1, p.name, p.address);
  });
}

/** Version `n` ≥ 2 of an own source, append-only; version 1 stays in `source` (docs/feeders.md §5.3). */
function insertVersion(db: Db, request: SourceRequest, version: number, changes: readonly SourceChange[], feeder: string, now: Date): void {
  const source = request.source;
  db.prepare(
    `INSERT INTO source_version (source_id, version, title, occurred_at, sender, link, excerpt, fulltext_sha256, changes, fetched_at, feeder)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    source.id,
    version,
    source.title,
    source.occurred_at,
    source.sender,
    source.link,
    source.kind === "mail" ? (request.text ?? "") : null,
    fulltextSha256(request),
    JSON.stringify(changes),
    now.toISOString(),
    feeder,
  );
  const insertSegment = db.prepare(
    "INSERT INTO source_version_segment (source_id, version, n, start_s, speaker, text, heading_path) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  (request.segments ?? []).forEach((s, i) => {
    insertSegment.run(source.id, version, i + 1, s.start_s, s.speaker, s.text, headingColumn(s));
  });
  const insertAttachment = db.prepare(
    `INSERT INTO source_version_attachment (source_id, version, n, filename, media_type, size, external, text, text_origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  request.attachments.forEach((a, i) => {
    insertAttachment.run(source.id, version, i + 1, a.filename, a.media_type, a.size, a.external, a.text, a.text_origin ?? "none");
  });
  insertParticipants(db, source.id, version, request);
  storeReadings(db, source.id, version, storedTextOf(request));
  // Only the current version is read; a refresh compares against the segments of the version before, not its forms.
  db.prepare("DELETE FROM source_reading WHERE source_id = ? AND version < ?").run(source.id, version);
}

function insertLane(db: Db, request: SourceRequest, version: number, feeder: string, now: Date): void {
  db.prepare(
    "INSERT INTO source_lane (feeder, source_id, version, request_json, fulltext_sha256, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(feeder, request.source.id, version, JSON.stringify(request), fulltextSha256(request), now.toISOString());
}

/** The one writer of `source_event` (docs/feeders.md §5.9). No content, only who, what and when. */
export function recordSourceEvent(
  db: Db,
  event: { sourceId: string; kind: "deleted-upstream" | "restored-upstream" | "foreign-copy" | "link-unresolved"; actor: string; ref: string | null; at: Date },
): void {
  db.prepare("INSERT INTO source_event (source_id, kind, actor, ref, at) VALUES (?, ?, ?, ?, ?)").run(
    event.sourceId,
    event.kind,
    event.actor,
    event.ref,
    event.at.toISOString(),
  );
}

interface StoredAuth {
  from_address: string;
  authentication_results: string;
}

function insertAuth(db: Db, sourceId: string, auth: MailAuth): void {
  db.prepare("INSERT INTO source_auth (source_id, from_address, authentication_results) VALUES (?, ?, ?)").run(
    sourceId,
    auth.from,
    JSON.stringify(auth.authentication_results),
  );
}

/** Absent on both sides, or the same From and the same header values in the same order. */
function sameAuth(a: MailAuth | undefined, b: MailAuth | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.from === b.from && JSON.stringify(a.authentication_results) === JSON.stringify(b.authentication_results);
}

function storedAuth(db: Db, id: string): MailAuth | undefined {
  const row = db.prepare("SELECT from_address, authentication_results FROM source_auth WHERE source_id = ?").get(id) as StoredAuth | undefined;
  if (row === undefined) return undefined;
  return { from: row.from_address, authentication_results: JSON.parse(row.authentication_results) as string[] };
}

type Compared = { conflict: SourceConflict } | { changes: SourceChange[] };

/** `thread` and `auth` are identity, fixed by the first version; everything else makes a new version. */
function compare(
  previous: SourceIdentity,
  fixed: { thread: string | null; auth: MailAuth | undefined },
  request: SourceRequest,
): Compared {
  const source = request.source;
  if (fixed.thread !== (source.kind === "mail" ? source.thread : null)) return { conflict: "thread-differs" };
  if (!sameAuth(fixed.auth, source.kind === "mail" ? source.auth : undefined)) return { conflict: "auth-differs" };
  return { changes: changesBetween(previous, identityOfRequest(request, fulltextSha256(request))) };
}

function repeatOwn(db: Db, request: SourceRequest, feeder: string, now: Date, refuseNewVersion: boolean): StoreSourceResult {
  const id = request.source.id;
  const latest = latestSourceVersion(db, id);
  const current = latest === undefined ? undefined : readSourceVersion(db, id, latest);
  if (latest === undefined || current === undefined) throw new Error(`source ${id} has no current version`);
  const compared = compare(current, { thread: current.thread, auth: storedAuth(db, id) }, request);
  if ("conflict" in compared) return { ok: false, ref: `source/${id}`, conflict: compared.conflict };
  if (compared.changes.length === 0) {
    return { ok: true, stored: { created: false, id, version: latest }, newVersion: null, foreignCopy: false };
  }
  if (refuseNewVersion) return { ok: false, ref: `source/${id}`, conflict: "new-version-refused" };
  insertVersion(db, request, latest + 1, compared.changes, feeder, now);
  return { ok: true, stored: { created: true, id, version: latest + 1 }, newVersion: compared.changes, foreignCopy: false };
}

function onLane(db: Db, request: SourceRequest, feeder: string, now: Date, refuseNewVersion: boolean): StoreSourceResult {
  const id = request.source.id;
  const newest = newestLaneRow(db, feeder, id);
  if (newest !== undefined) {
    const compared = compare(identityOfRequest(newest.request, newest.fulltextSha256), laneFixed(newest), request);
    if ("conflict" in compared) return { ok: false, ref: `source/${id}`, conflict: compared.conflict };
    if (compared.changes.length === 0) {
      return { ok: true, stored: { created: false, id, version: newest.version }, newVersion: null, foreignCopy: false };
    }
    if (refuseNewVersion) return { ok: false, ref: `source/${id}`, conflict: "new-version-refused" };
  }
  const version = (newest?.version ?? 0) + 1;
  insertLane(db, request, version, feeder, now);
  recordSourceEvent(db, { sourceId: id, kind: "foreign-copy", actor: feeder, ref: null, at: now });
  return { ok: true, stored: { created: true, id, version }, newVersion: null, foreignCopy: true };
}

/**
 * The request as SQLite would hand it back: a lone surrogate becomes U+FFFD in a column, while JSON
 * would keep it. Without this an identical repeat differs from the stored row, and a lane from a column.
 */
function asStored(request: SourceRequest): SourceRequest {
  return SourceRequest.parse(
    JSON.parse(JSON.stringify(request, (_key, value: unknown) => (typeof value === "string" ? Buffer.from(value, "utf8").toString("utf8") : value))),
  );
}

/**
 * The source's current version when a request carries exactly what it holds, else null (architecture.md §17.3): what
 * a feeder sighted counts only for the content stored, never for a copy under the same id with other content. Null
 * for an unknown or redacted source.
 */
export function currentVersionMatching(db: Db, sent: SourceRequest): number | null {
  const request = asStored(sent);
  const id = request.source.id;
  const latest = latestSourceVersion(db, id);
  const current = latest === undefined ? undefined : readSourceVersion(db, id, latest);
  if (latest === undefined || current === undefined) return null;
  return changesBetween(current, identityOfRequest(request, fulltextSha256(request))).length === 0 ? latest : null;
}

/**
 * Stores a source (docs/feeders.md §6.1): the first request is version 1, a changed repeat of the
 * storing grant a new version, an identical one nothing. Any other grant works on its own lane, so
 * its answers are those of an unknown id and nothing reaches knowledge (R3). `thread` and `auth` are
 * fixed by version 1, so a sender cannot be upgraded later. An attachment with the Paperless id of an
 * earlier one gets its `same_as` link with version 1 (graph.md §4; link ends stay on version 1, §5.4).
 * `feeder` is the caller's grant id. With `refuseNewVersion` a changed repeat is a conflict instead: a
 * file names its message id itself, so an import may never turn into a version of what is stored (§16.3).
 */
export function storeSource(db: Db, sent: SourceRequest, context: { feeder: string; now: Date; refuseNewVersion?: boolean }): StoreSourceResult {
  const request = asStored(sent);
  const id = request.source.id;
  const ref = `source/${id}`;
  return db.transaction((): StoreSourceResult => {
    if (hasTombstone(db, ref)) return { ok: false, ref, conflict: "tombstone" };
    const owner = db.prepare("SELECT feeder FROM source WHERE id = ?").get(id) as { feeder: string } | undefined;
    if (owner === undefined) {
      insertSource(db, request, context.feeder, context.now);
      insertAttachments(db, id, request.attachments, 1);
      insertParticipants(db, id, 1, request);
      if (request.source.kind === "mail" && request.source.auth !== undefined) insertAuth(db, id, request.source.auth);
      request.attachments.forEach((a, i) => {
        if (a.external !== null) linkSameExternal({ db, scope: request.scope, now: context.now }, id, i + 1);
      });
      return { ok: true, stored: { created: true, id, version: 1 }, newVersion: null, foreignCopy: false };
    }
    const refuseNewVersion = context.refuseNewVersion === true;
    if (owner.feeder === context.feeder) return repeatOwn(db, request, context.feeder, context.now, refuseNewVersion);
    return onLane(db, request, context.feeder, context.now, refuseNewVersion);
  })();
}
