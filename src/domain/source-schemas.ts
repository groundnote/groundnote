import { z } from "zod";
import { Address } from "../config/approval.js";
import { INVISIBLE_FORMAT, INVISIBLE_FORMATS } from "../text/skeleton.js";
import { boundCombining } from "../security/combining.js";
import { ChatId, Instant, JamieId, Link, MailId, ScopeName } from "./schemas.js";

/**
 * Request and answer schemas of `/v1/sources` (architecture 6.2, 6.2a). Schema-only: the CLI
 * validates with them (architecture §2, AT6), the writer lives in `sources.ts`.
 */

/** Every Unicode control character (Cc: C0, DEL, C1) except tab, LF and CR. */
const FORBIDDEN_CONTROL = /(?![\t\n\r])\p{Cc}/u;
const FORBIDDEN_CONTROLS = new RegExp(FORBIDDEN_CONTROL.source, "gu");
const CONTROL_MESSAGE = "must not contain control characters other than tab, CR and LF";
const INVISIBLE_MESSAGE = "must not contain bidirectional controls or zero-width characters";
export const SOURCE_CONTROL_CHAR = "source-control-char";
export const SOURCE_TOO_LARGE = "source-too-large";
/** A mail with neither readable text nor an attachment with readable text (docs/feeders.md §6.1a): nothing in it can be quoted. */
export const MAIL_NO_TEXT = "mail-no-text";

/**
 * Text of a source (docs/feeders.md §6.1a). SQLite's `length()` stops at a NUL, so a CHECK on stored
 * text would refuse what this let through; other controls would reach a page or a model's context.
 */
const SourceText = (): z.ZodString =>
  z.string().refine((text) => !FORBIDDEN_CONTROL.test(text), { error: CONTROL_MESSAGE, params: { source_code: SOURCE_CONTROL_CHAR } });

/**
 * A text that names something rather than saying it: title, sender, speaker, participant, filename.
 * A bidi control or a zero-width character would change how it reads, so it is refused like a control
 * character. Prose stays `SourceText`: ZWJ and ZWNJ are part of words there.
 */
const SourceLabel = (): z.ZodString =>
  SourceText().refine((text) => !INVISIBLE_FORMAT.test(text), { error: INVISIBLE_MESSAGE, params: { source_code: SOURCE_CONTROL_CHAR } });

export const AttachmentIn = z
  .object({
    filename: SourceLabel().min(1).max(500),
    media_type: SourceText().min(3).max(200),
    size: z.number().int().nonnegative().nullable(),
    external: SourceText().max(500).nullable(),
    text: SourceText().max(2_000_000).nullable(),
    text_origin: z.enum(["ocr", "description", "text-layer"]).nullable(),
  })
  .strict()
  .refine((a) => (a.text === null) === (a.text_origin === null), {
    error: "text and text_origin must both be set or both be null",
    path: ["text_origin"],
  });

export const Segment = z
  .object({
    start_s: z.number().int().nonnegative(),
    speaker: SourceLabel().min(1).max(200).nullable(),
    text: SourceText().min(1).max(10_000),
    /** The headings above the segment, outermost first (D402); Notion only, absent where none stands above it. */
    heading_path: z.array(SourceLabel().min(1).max(500)).min(1).max(10).optional(),
  })
  .strict();

/**
 * Optional authentication facts of a mail (docs/approval-modes.md §4): the From addr-spec,
 * lowercased by the feeder, and the raw `Authentication-Results` values, top of the message first.
 */
export const MailAuth = z
  .object({
    from: Address,
    authentication_results: z.array(SourceText().min(1).max(4000)).min(1).max(20),
  })
  .strict();
export type MailAuth = z.infer<typeof MailAuth>;

export const MailSource = z
  .object({
    kind: z.literal("mail"),
    id: MailId,
    /** A mail may come without a subject (docs/feeders.md §6.1); no stand-in is invented for it. */
    title: SourceLabel().min(1).max(500).nullable(),
    occurred_at: Instant,
    sender: SourceLabel().max(500).nullable(),
    thread: MailId.nullable(),
    link: Link.nullable(),
    auth: MailAuth.optional(),
  })
  .strict();

const JamieSource = z
  .object({
    kind: z.literal("jamie"),
    id: JamieId,
    title: SourceLabel().min(1).max(500),
    occurred_at: Instant,
    sender: SourceLabel().max(500).nullable(),
    link: Link.nullable(),
  })
  .strict();

export const ChatSource = z
  .object({
    kind: z.literal("chat"),
    id: ChatId,
    title: SourceLabel().min(1).max(500),
    occurred_at: Instant,
    sender: SourceLabel().max(500).nullable(),
    link: Link.nullable(),
  })
  .strict();

/** `notion:<page-id>`, the page id lowercase with its hyphens: one page has one source id however Notion spells it. */
export const NotionId = z.string().regex(/^notion:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** A Notion page or data source row, as the ingest connector reads it (docs/memory.md §7); segments are its blocks. */
const NotionSource = z
  .object({
    kind: z.literal("notion"),
    id: NotionId,
    title: SourceLabel().min(1).max(500),
    occurred_at: Instant,
    sender: SourceLabel().max(500).nullable(),
    link: Link.nullable(),
  })
  .strict();

/** Who the provider lists for a meeting or chat, as delivered (docs/feeders.md §6.1). */
/** ASCII only: `toLowerCase()` would fold other letters onto a listed address, such as U+212A onto `k`. */
export function asciiLowerCase(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export const Participant = z.object({ name: SourceLabel().min(1).max(200), address: Address.nullable() }).strict();
export type Participant = z.infer<typeof Participant>;

export const SourceRequest = z
  .object({
    scope: ScopeName,
    source: z.discriminatedUnion("kind", [MailSource, JamieSource, ChatSource, NotionSource]),
    text: SourceText().min(1).max(5_000_000).optional(),
    segments: z.array(Segment).min(1).max(20_000).optional(),
    attachments: z.array(AttachmentIn).max(200),
    participants: z.array(Participant).max(500).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.source.kind === "mail") {
      if (request.segments !== undefined) {
        ctx.addIssue({ code: "custom", path: ["segments"], message: "mail has no segments" });
      }
      if (request.participants !== undefined) {
        ctx.addIssue({ code: "custom", path: ["participants"], message: "mail has no participants" });
      }
      return;
    }
    if (request.segments === undefined) {
      ctx.addIssue({ code: "custom", path: ["segments"], message: `${request.source.kind} needs segments` });
    }
    if (request.text !== undefined) ctx.addIssue({ code: "custom", path: ["text"], message: `${request.source.kind} has no text` });
    request.segments?.forEach((segment, i) => {
      if (segment.heading_path !== undefined && request.source.kind !== "notion") {
        ctx.addIssue({ code: "custom", path: ["segments", i, "heading_path"], message: `${request.source.kind} has no headings` });
      }
      const previous = request.segments?.[i - 1];
      if (previous !== undefined && segment.start_s < previous.start_s) {
        ctx.addIssue({ code: "custom", path: ["segments", i, "start_s"], message: "start_s must not decrease" });
      }
    });
  });

export type SourceRequest = z.infer<typeof SourceRequest>;
export type AttachmentIn = z.infer<typeof AttachmentIn>;
export type Segment = z.infer<typeof Segment>;

/** `limits` of `groundnote.json` that bound one source (docs/feeders.md §6.1a). */
export interface SourceLimits {
  source_max_bytes: number;
  segment_max_bytes: number;
}

/** The CLI does not know the service's limits: only the service can answer `source-too-large` for it. */
export const NO_SOURCE_LIMITS: SourceLimits = { source_max_bytes: Number.POSITIVE_INFINITY, segment_max_bytes: Number.POSITIVE_INFINITY };

export type SourceRefusal = typeof SOURCE_CONTROL_CHAR | typeof SOURCE_TOO_LARGE;

/** Blank once its forbidden control characters are spaces: what a producer checks before it builds a request. */
export function isBlankText(text: string): boolean {
  return text.replace(FORBIDDEN_CONTROLS, " ").trim() === "";
}

/** Blank once its invisible format characters are gone too. Only for labels: a text of zero-width characters is prose that gets stored. */
export function isBlankLabel(text: string): boolean {
  return isBlankText(text.replace(INVISIBLE_FORMATS, ""));
}

export type SourceShapeCheck =
  | { ok: true; request: SourceRequest }
  | { ok: false; code: typeof SOURCE_CONTROL_CHAR; paths: PropertyKey[][] }
  | { ok: false; code: typeof SOURCE_TOO_LARGE }
  | { ok: false; code: "source-invalid"; error: z.ZodError };

export type SourceCheck = SourceShapeCheck | { ok: false; code: typeof MAIL_NO_TEXT };

/** The keys of `SourceRequest` that hold a `SourceLabel`. `name` exists in `participants[]` only; the strict schema refuses it anywhere else. */
const LABEL_KEYS: ReadonlySet<string> = new Set(["title", "sender", "speaker", "name", "filename", "heading_path"]);

function scrubControls(value: unknown, count: (replaced: number) => void, key?: string): unknown {
  if (typeof value === "string") {
    const spaced = value.replace(FORBIDDEN_CONTROLS, () => {
      count(1);
      return " ";
    });
    if (key === undefined || !LABEL_KEYS.has(key)) return spaced;
    return spaced.replace(INVISIBLE_FORMATS, () => {
      count(1);
      return "";
    });
  }
  // A key names the strings of its array too (`heading_path`); an array of objects passes it on to nobody.
  if (Array.isArray(value)) return value.map((item) => scrubControls(item, count, typeof item === "string" ? key : undefined));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, scrubControls(item, count, field)]));
}

export type ProducerCheck = { ok: true; request: SourceRequest; replaced: number } | Exclude<SourceCheck, { ok: true }>;
export type ProducerShapeCheck = { ok: true; request: SourceRequest; replaced: number } | Exclude<SourceShapeCheck, { ok: true }>;

function scrubbed(raw: unknown): { body: unknown; replaced: number } {
  let replaced = 0;
  const body = scrubControls(raw, (n) => {
    replaced += n;
  });
  return { body, replaced };
}

/**
 * For what a provider or a file delivered (docs/feeders.md §6.1a): the sender cannot be asked to correct
 * it, so each forbidden control character becomes a space, an invisible format character leaves a label
 * without one, each counted, and then the same check as the route runs. Deterministic, so a repeat of
 * the same bytes has the same hash and writes no version.
 * A caller of `POST /v1/sources` can correct its request and stays refused.
 */
export function checkProducedRequest(raw: unknown, limits: SourceLimits): ProducerCheck {
  const { body, replaced } = scrubbed(raw);
  const check = checkSourceRequest(body, limits);
  return check.ok ? { ...check, replaced } : check;
}

/**
 * `checkProducedRequest` without the rule on readable text, for a mail whose attachment text is read
 * after it was built (Graph's PDFs): `checkSourceContent` runs once that text is in.
 */
export function checkProducedShape(raw: unknown, limits: SourceLimits): ProducerShapeCheck {
  const { body, replaced } = scrubbed(raw);
  const check = checkSourceShape(body, limits);
  return check.ok ? { ...check, replaced } : check;
}

/** Whether a provider's name can be stored as a participant, once `checkProducedRequest` has cleaned it (§6.1a). */
export function isParticipantName(name: string | null | undefined): name is string {
  return name !== null && name !== undefined && Participant.shape.name.safeParse(name.replace(FORBIDDEN_CONTROLS, " ").replace(INVISIBLE_FORMATS, "")).success;
}

export function isSourceRefusal(code: string): code is SourceRefusal {
  return code === SOURCE_CONTROL_CHAR || code === SOURCE_TOO_LARGE;
}

function utf8Bytes(value: unknown): number {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;
}

function headingBytes(value: unknown): number {
  return Array.isArray(value) ? value.reduce<number>((total, heading) => total + utf8Bytes(heading), 0) : 0;
}

function entries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null) : [];
}

/** Reads the raw body: a text over the schema's own maximum is too large, not merely invalid. */
function exceedsLimits(body: unknown, limits: SourceLimits): boolean {
  if (typeof body !== "object" || body === null) return false;
  const { text, segments, attachments } = body as Record<string, unknown>;
  let total = utf8Bytes(text);
  for (const segment of entries(segments)) {
    const bytes = utf8Bytes(segment.text);
    if (bytes > limits.segment_max_bytes) return true;
    total += bytes + headingBytes(segment.heading_path);
  }
  for (const attachment of entries(attachments)) total += utf8Bytes(attachment.text);
  return total > limits.source_max_bytes;
}

/** NFKC lengthens a text up to eighteenfold, and the quote budget and the scan pay for the normalized text, not for the bytes received. */
function exceedsNormalizedLimit(body: unknown, limits: SourceLimits): boolean {
  if (typeof body !== "object" || body === null || !Number.isFinite(limits.source_max_bytes)) return false;
  const { text, segments, attachments } = body as Record<string, unknown>;
  const headings = entries(segments).flatMap((segment) => (Array.isArray(segment.heading_path) ? (segment.heading_path as unknown[]) : []));
  const stored = [text, ...entries(segments).map((segment) => segment.text), ...headings, ...entries(attachments).map((attachment) => attachment.text)];
  return stored.reduce<number>((total, value) => total + (typeof value === "string" ? boundCombining(value).normalize("NFKC").length : 0), 0) > limits.source_max_bytes;
}

/**
 * The form of a request (docs/feeders.md §6.1a): runs before anything reads a source, so a foreign and
 * an unknown id answer alike (R3). No answer carries a field value. Order: control character, size, the
 * rest. Not yet storable: `checkSourceContent` decides whether a mail has anything to quote.
 */
export function checkSourceShape(body: unknown, limits: SourceLimits): SourceShapeCheck {
  const parsed = SourceRequest.safeParse(body);
  if (!parsed.success) {
    const control = parsed.error.issues.filter((issue) => issue.code === "custom" && issue.params?.source_code === SOURCE_CONTROL_CHAR);
    if (control.length > 0) return { ok: false, code: SOURCE_CONTROL_CHAR, paths: control.map((issue) => [...issue.path]) };
  }
  if (exceedsLimits(body, limits) || exceedsNormalizedLimit(body, limits)) return { ok: false, code: SOURCE_TOO_LARGE };
  return parsed.success ? { ok: true, request: parsed.data } : { ok: false, code: "source-invalid", error: parsed.error };
}

/** Readable: something other than spaces once forbidden controls are spaces; an attachment of spaces only is not. */
function isReadable(text: string | null | undefined): boolean {
  return text !== null && text !== undefined && !isBlankText(text);
}

/**
 * The rule on content (docs/feeders.md §6.1a): a mail needs readable text or at least one attachment with
 * readable text, its subject is optional. Runs after attachment text was added (Paperless, Graph's PDFs).
 */
export function checkSourceContent(request: SourceRequest): SourceCheck {
  if (request.source.kind !== "mail" || isReadable(request.text) || request.attachments.some((attachment) => isReadable(attachment.text))) return { ok: true, request };
  return { ok: false, code: MAIL_NO_TEXT };
}

/**
 * The one way into `SourceRequest` for a request that may be stored: route, feeders and `sources
 * import` (docs/feeders.md §6.1a). The form first (`checkSourceShape`), then the rule on content.
 */
export function checkSourceRequest(body: unknown, limits: SourceLimits): SourceCheck {
  const shaped = checkSourceShape(body, limits);
  return shaped.ok ? checkSourceContent(shaped.request) : shaped;
}

/** Answer of `POST /v1/sources` (docs/feeders.md §6.1). */
export const SourceStored = z.object({ created: z.boolean(), id: z.string(), version: z.number().int().min(1) });
export type SourceStored = z.infer<typeof SourceStored>;

/** What a later version changed, in this fixed order (docs/feeders.md §6.1). */
export const SOURCE_CHANGES = ["speakers", "headings", "participants", "text", "metadata", "attachments"] as const;
export type SourceChange = (typeof SOURCE_CHANGES)[number];

/**
 * Query of `GET /v1/sources/:id` (6.2a, docs/feeders.md §6.3): `include` is a comma list of `text`
 * and `attachments`, each at most once; `version` names one version, without it the current one.
 */
export const SourceQuery = z
  .object({ scope: ScopeName, include: z.string().optional(), version: z.string().regex(/^[1-9]\d{0,8}$/).optional() })
  .strict()
  .transform((query, ctx) => {
    const parts = query.include === undefined ? [] : query.include.split(",");
    const include = { text: false, attachments: false };
    for (const part of parts) {
      if ((part !== "text" && part !== "attachments") || include[part]) {
        ctx.addIssue({ code: "custom", path: ["include"], message: "include is a comma list of text, attachments, each at most once" });
        return z.NEVER;
      }
      include[part] = true;
    }
    return { scope: query.scope, include, version: query.version === undefined ? null : Number(query.version) };
  });
export type SourceQuery = z.output<typeof SourceQuery>;

const SourceAttachmentOut = z
  .object({
    ref: z.string(),
    n: z.number().int(),
    filename: z.string(),
    media_type: z.string(),
    size: z.number().int().nullable(),
    external: z.string().nullable(),
    text_origin: z.enum(["ocr", "description", "none", "text-layer"]),
    text: z.string().nullable().optional(),
  })
  .strict();

/** Answer of `GET /v1/sources/:id` (6.2a): never the `feeder`; content only on request. */
export const SourceOut = z
  .object({
    id: z.string(),
    scope: ScopeName,
    kind: z.enum(["mail", "jamie", "chat", "manual", "notion"]),
    version: z.number().int().min(1),
    latest_version: z.number().int().min(1),
    changes: z.array(z.string()).nullable(),
    title: z.string().nullable(),
    occurred_at: Instant.nullable(),
    sender: z.string().nullable(),
    thread: z.string().nullable(),
    link: z.string().nullable(),
    fulltext_sha256: z.string().nullable(),
    fetched_at: Instant,
    text_chars: z.number().int().nullable(),
    segment_count: z.number().int().nullable(),
    attachments: z.array(SourceAttachmentOut),
    text: z.string().optional(),
    segments: z.array(Segment).optional(),
    participants: z.array(Participant).optional(),
  })
  .strict();
export type SourceOut = z.infer<typeof SourceOut>;
