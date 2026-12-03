import type { Db } from "../db/connection.js";
import type { EntryBase } from "../search/schemas.js";
import type { ScopeOpener } from "../search/search.js";
import { attachmentRef, ruleRef, scopeOfRuleId, sourceRef } from "./ids.js";
import { chatContext } from "./quote-check.js";
import { redactedRead } from "./redacted.js";
import { findVisibleVersion } from "./rules.js";
import type { Redacted } from "./schemas.js";
import { isMediated } from "./source-origin.js";
import { latestSourceVersion, readSourceVersion, sourceOwner, type VersionSegment } from "./source-read.js";
import { formatOffset } from "./time.js";

/** Seconds around the quote's `timestamp_s` that form the jamie context window (section 6.3). */
export const WINDOW_S = 120;

export interface ProvenanceSource {
  id: string;
  kind: "jamie" | "mail" | "chat" | "manual" | "notion";
  /** The source version this rule version rests on (docs/feeders.md §15). */
  version: number;
  current_version: number;
  quote_state: "found" | "lost";
  title: string | null;
  occurred_at: string | null;
  sender: string | null;
  thread: string | null;
  link: string | null;
  fulltext_sha256: string | null;
  fetched_at: string;
  /** A caller sent the text itself (D494): `title`, `occurred_at` and `sender` are its claims. Absent otherwise. */
  mediated?: true;
}

export interface SegmentOut {
  n: number;
  start_s: number;
  speaker: string | null;
  text: string;
}

export interface AttachmentOut {
  ref: string;
  filename: string;
  media_type: string;
  size: number | null;
  external: string | null;
  text_origin: "ocr" | "description" | "none" | "text-layer";
  text: string | null;
}

/** Section 6.5 `Provenance`: where a rule version comes from, with its context. */
export interface Provenance {
  ref: string;
  /** `Redacted` for a rule that only lost its source: the statement stays, the source is gone (docs/redaction.md 5.6). */
  source: ProvenanceSource | Redacted;
  quote: string;
  timestamp_s: number | null;
  /** Mail: the text as received; jamie, chat: the shown segments as `[m:ss] speaker: text` lines; manual: null. */
  excerpt: string | null;
  /** Jamie: the window segments; chat: the quoted span with its context; else null. */
  segments: SegmentOut[] | null;
  /** Other mails of the same thread, oldest first; `mediated` as on `source` (D494). */
  thread: ((EntryBase & { mediated?: true }) | Redacted)[];
  attachments: AttachmentOut[];
  /** Why and by what the proposal was replaced (D393, D410); `null` while nothing replaced it. */
  replaced: ReplacedView | null;
}

export type ReplacedView =
  | {
      cause: "expired" | "source-version";
      /** The successor that took its key over; `null` when a newer source version no longer said it. */
      by: string | null;
      source_version: number | null;
      at: string;
    }
  /** The ground `two-sources` confirmed `by` and kept this proposal as its evidence (architecture.md §17.4, V9). */
  | { cause: "corroborated"; by: string; source_version: null; at: string };

/** The replacement of a proposal (D393, D410), as the rule page and provenance show it. */
export function replacedOf(db: Db, ruleId: string): ReplacedView | null {
  const row = db.prepare("SELECT cause, by_rule_id AS by, source_version, replaced_at AS at FROM proposal_replaced WHERE rule_id = ?").get(ruleId) as ReplacedView | undefined;
  return row ?? null;
}

export type ProvenanceResult = { kind: "found"; provenance: Provenance } | { kind: "redacted"; redacted: Redacted } | { kind: "not-found" };

interface ThreadRow {
  id: string;
  title: string | null;
  occurred_at: string | null;
  link: string | null;
  excerpt: string | null;
  fetched_at: string;
  kind: "mail";
  feeder: string;
}

function threadEntries(db: Db, source: { id: string; kind: string; thread: string | null }): Provenance["thread"] {
  if (source.kind !== "mail" || source.thread === null) return [];
  const rows = db
    .prepare(
      `SELECT id, kind, feeder, title, occurred_at, link, excerpt, fetched_at FROM current_source WHERE kind = 'mail' AND thread = ? AND id <> ?
       ORDER BY occurred_at, id`,
    )
    .all(source.thread, source.id) as ThreadRow[];
  return rows.map(
    (mail) =>
      redactedRead(db, sourceRef(mail.id)) ?? {
        ref: sourceRef(mail.id),
        kind: "mail",
        date: mail.occurred_at ?? mail.fetched_at,
        title: mail.title ?? mail.id,
        excerpt: mail.excerpt,
        link: mail.link,
        ...(isMediated(mail) ? { mediated: true as const } : {}),
      },
  );
}

function windowSegments(segments: readonly VersionSegment[], timestampS: number): SegmentOut[] {
  return segments.filter((s) => s.start_s >= timestampS - WINDOW_S && s.start_s <= timestampS + WINDOW_S);
}

/** The newest check at or below this rule version; a rule without one rests on version 1. */
function restingOn(db: Db, ruleId: string, ruleVersion: number): { version: number; quoteState: "found" | "lost" } {
  const check = db
    .prepare("SELECT source_version, outcome FROM rule_source_check WHERE rule_id = ? AND rule_version <= ? ORDER BY id DESC LIMIT 1")
    .get(ruleId, ruleVersion) as { source_version: number; outcome: string } | undefined;
  if (check === undefined) return { version: 1, quoteState: "found" };
  return { version: check.source_version, quoteState: check.outcome === "quote-lost" ? "lost" : "found" };
}

function windowText(segments: readonly SegmentOut[]): string {
  return segments
    .map((s) => `[${formatOffset(s.start_s)}] ${s.speaker === null ? "" : `${s.speaker}: `}${s.text}`)
    .join("\n");
}

/** `GET /v1/provenance/:id`: source, quote with context, thread and attachments of a rule version. */
export function provenance(
  deps: { scopes: ScopeOpener },
  input: { id: string; version: number | null },
): ProvenanceResult {
  const scope = scopeOfRuleId(input.id);
  if (scope === null) throw new RangeError(`not a rule id: ${input.id}`);
  const db = deps.scopes.open(scope);
  const row = findVisibleVersion(db, input.id, input.version);
  if (row === undefined) return { kind: "not-found" };
  const redacted = redactedRead(db, ruleRef(row.rule_id));
  if (redacted !== undefined) return { kind: "redacted", redacted };

  const frame = db.prepare("SELECT id, kind, thread FROM source WHERE id = ?").get(row.source_id) as { id: string; kind: string; thread: string | null } | undefined;
  if (frame === undefined) throw new Error(`source of ${row.rule_id} is missing`);
  const lost = redactedRead(db, sourceRef(frame.id));
  if (lost !== undefined) {
    return {
      kind: "found",
      provenance: {
        ref: ruleRef(row.rule_id, row.version),
        source: lost,
        quote: row.quote,
        timestamp_s: row.timestamp_s,
        excerpt: null,
        segments: null,
        thread: threadEntries(db, frame),
        attachments: [],
        replaced: replacedOf(db, row.rule_id),
      },
    };
  }
  const resting = restingOn(db, row.rule_id, row.version);
  const source = readSourceVersion(db, row.source_id, resting.version);
  const currentVersion = latestSourceVersion(db, row.source_id);
  const owner = sourceOwner(db, row.source_id);
  if (source === undefined || currentVersion === undefined || owner === undefined) throw new Error(`source of ${row.rule_id} is missing`);
  const mediated = isMediated(owner);

  let excerpt: string | null = null;
  let segments: SegmentOut[] | null = null;
  if (source.kind === "mail") excerpt = source.excerpt;
  if (source.kind === "jamie") {
    if (row.timestamp_s === null) throw new Error(`jamie quote of ${row.rule_id} has no timestamp`);
    segments = windowSegments(source.segments, row.timestamp_s);
    excerpt = windowText(segments);
  }
  if (source.kind === "chat") {
    segments = chatContext(source.segments, row.quote);
    excerpt = windowText(segments);
  }

  return {
    kind: "found",
    provenance: {
      ref: ruleRef(row.rule_id, row.version),
      source: {
        id: source.id,
        kind: source.kind,
        version: resting.version,
        current_version: currentVersion,
        quote_state: resting.quoteState,
        title: source.title,
        occurred_at: source.occurred_at,
        sender: source.sender,
        thread: source.thread,
        link: source.link,
        fulltext_sha256: source.fulltext_sha256,
        fetched_at: source.fetched_at,
        ...(mediated ? { mediated: true as const } : {}),
      },
      quote: row.quote,
      timestamp_s: row.timestamp_s,
      excerpt,
      segments,
      thread: threadEntries(db, source),
      attachments: source.attachments.map(({ n, filename, media_type, size, external, text_origin, text }) => ({
        ref: attachmentRef(source.id, n),
        filename,
        media_type,
        size,
        external,
        text_origin,
        text,
      })),
      replaced: replacedOf(db, row.rule_id),
    },
  };
}
