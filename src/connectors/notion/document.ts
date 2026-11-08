import { createHash } from "node:crypto";
import { z } from "zod";
import { RichText, type NotionBlock, type NotionPage } from "./client.js";

/** How a Notion page becomes segments and attachments of a `ForeignDocument` (docs/memory.md §7). Pure, no network. */

export const MAX_SEGMENT_TEXT = 10_000;
const MAX_HEADING = 500;
const MAX_TITLE = 500;
const MAX_FILENAME = 500;
export const UNTITLED = "(ohne Titel)";

export interface SegmentDraft {
  anchor: string;
  heading_path: string[];
  text: string;
}

export interface AttachmentDraft {
  filename: string;
  media_type: string;
  size: null;
}

function plain(value: unknown): string {
  const parsed = RichText.safeParse(value);
  return parsed.success ? parsed.data.map((t) => t.plain_text).join("") : "";
}

/** The value object a block or property keeps under the key of its type. */
function payload(holder: Record<string, unknown>, type: string): Record<string, unknown> {
  const value = holder[type];
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** The text of `title`, or "(ohne Titel)" when it is empty. */
export function pageTitle(page: NotionPage): string {
  const property = Object.values(page.properties).find((p) => p.type === "title");
  const text = property === undefined ? "" : plain(property.title).trim();
  return text === "" ? UNTITLED : text.slice(0, MAX_TITLE);
}

/** Splits at the last whitespace before the limit, a word longer than the limit hard. */
export function splitText(text: string, max = MAX_SEGMENT_TEXT): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    let cut = window.search(/\s\S*$/);
    if (cut <= 0) cut = max;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== "") parts.push(rest);
  return parts;
}

const RICH_TEXT_BLOCKS = new Set([
  "paragraph",
  "heading_1",
  "heading_2",
  "heading_3",
  "bulleted_list_item",
  "numbered_list_item",
  "toggle",
  "quote",
  "callout",
  "code",
  "template",
]);

export const HEADING_LEVEL: Record<string, number> = { heading_1: 1, heading_2: 2, heading_3: 3 };

/** The text a block shows; "" for a block that holds none (dividers, embeds, child pages). */
export function blockText(block: NotionBlock): string {
  const data = payload(block, block.type);
  if (RICH_TEXT_BLOCKS.has(block.type)) return plain(data.rich_text);
  if (block.type === "to_do") {
    const text = plain(data.rich_text);
    return text.trim() === "" ? "" : `${data.checked === true ? "[x]" : "[ ]"} ${text}`;
  }
  if (block.type === "table_row") {
    const cells = Array.isArray(data.cells) ? data.cells.map(plain) : [];
    return cells.some((c) => c.trim() !== "") ? cells.join(" | ") : "";
  }
  if (block.type === "equation") return typeof data.expression === "string" ? data.expression : "";
  return "";
}

/** The headings around the next block; a heading drops every heading of its level or deeper. */
export class HeadingPath {
  private readonly stack: { level: number; text: string }[] = [];

  current(): string[] {
    return this.stack.map((h) => h.text);
  }

  /**
   * Takes a heading and returns the path that includes it, so a heading opens its own section (D402)
   * instead of closing the one before.
   */
  enter(level: number, text: string): string[] {
    while (this.stack.length > 0 && (this.stack.at(-1)?.level ?? 0) >= level) this.stack.pop();
    const trimmed = text.trim();
    if (trimmed !== "") this.stack.push({ level, text: trimmed.slice(0, MAX_HEADING) });
    return this.current();
  }
}

const MEDIA_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  heic: "image/heic",
  txt: "text/plain",
  csv: "text/csv",
  md: "text/markdown",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function mediaTypeOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const ext = dot < 0 ? "" : filename.slice(dot + 1).toLowerCase();
  return MEDIA_TYPES[ext] ?? "application/octet-stream";
}

const ATTACHMENT_BLOCKS = new Set(["file", "pdf", "image"]);

const FilePayload = z.object({
  name: z.string().optional(),
  file: z.object({ url: z.string() }).optional(),
  external: z.object({ url: z.string() }).optional(),
});

function lastPathSegment(url: string | undefined): string {
  if (url === undefined || !URL.canParse(url)) return "";
  const segment = new URL(url).pathname.split("/").pop() ?? "";
  try {
    return decodeURIComponent(segment);
  } catch (error) {
    if (error instanceof URIError) return segment;
    throw error;
  }
}

/** Metadata of a file, PDF or image block; the file itself is never fetched and its URL never kept. */
export function attachmentOf(block: NotionBlock): AttachmentDraft | null {
  if (!ATTACHMENT_BLOCKS.has(block.type)) return null;
  const data = FilePayload.safeParse(payload(block, block.type));
  if (!data.success) return null;
  const named = data.data.name?.trim() ?? "";
  const fromUrl = lastPathSegment(data.data.file?.url ?? data.data.external?.url).trim();
  const filename = (named !== "" ? named : fromUrl !== "" ? fromUrl : `${block.type}-${block.id}`).slice(0, MAX_FILENAME);
  return { filename, media_type: mediaTypeOf(filename), size: null };
}

const Named = z.object({ name: z.string() });
const NamedList = z.array(z.object({ name: z.string().nullish() }));
const DateValue = z.object({ start: z.string(), end: z.string().nullish() });
const UniqueId = z.object({ prefix: z.string().nullish(), number: z.number() });

function names(value: unknown): string {
  const parsed = NamedList.safeParse(value);
  if (!parsed.success) return "";
  return parsed.data
    .map((n) => n.name?.trim() ?? "")
    .filter((n) => n !== "")
    .join(", ");
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * The text of a property value. Left out: `title` (it is the title), relations (ids only), and the
 * derived or volatile types `formula`, `rollup`, `last_edited_time` and `last_edited_by`, which would
 * change the full text without anyone changing the row.
 */
const PROPERTY_TEXT: Record<string, (value: unknown) => string> = {
  rich_text: plain,
  number: (v) => (typeof v === "number" ? String(v) : ""),
  select: (v) => Named.safeParse(v).data?.name ?? "",
  status: (v) => Named.safeParse(v).data?.name ?? "",
  multi_select: names,
  people: names,
  files: names,
  date: (v) => {
    const date = DateValue.safeParse(v).data;
    if (date === undefined) return "";
    return date.end === undefined || date.end === null ? date.start : `${date.start} – ${date.end}`;
  },
  checkbox: (v) => (typeof v === "boolean" ? (v ? "ja" : "nein") : ""),
  url: stringValue,
  email: stringValue,
  phone_number: stringValue,
  created_time: stringValue,
  unique_id: (v) => {
    const id = UniqueId.safeParse(v).data;
    if (id === undefined) return "";
    return id.prefix === undefined || id.prefix === null || id.prefix === "" ? String(id.number) : `${id.prefix}-${String(id.number)}`;
  },
};

/** One segment per non-empty property of a row, sorted by name so the full text does not depend on Notion's key order. */
export function propertySegments(page: NotionPage): SegmentDraft[] {
  const out: SegmentDraft[] = [];
  const entries = Object.entries(page.properties).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, property] of entries) {
    const render = PROPERTY_TEXT[property.type];
    if (render === undefined) continue;
    const value = render(property[property.type]).trim();
    if (value === "") continue;
    const anchor = `property:${name}`.slice(0, 200);
    for (const text of splitText(`${name}: ${value}`)) out.push({ anchor, heading_path: [], text });
  }
  return out;
}

/**
 * Over the texts and, where one is set, the heading path (D402), as a JSON array: unambiguous, and an
 * unchanged page gives the same value. A page without headings keeps the value it had before paths counted.
 */
export function fulltextSha256(segments: readonly { text: string; heading_path?: readonly string[] }[]): string {
  return createHash("sha256")
    .update(JSON.stringify(segments.map((s) => (s.heading_path === undefined || s.heading_path.length === 0 ? s.text : [s.text, s.heading_path]))), "utf8")
    .digest("hex");
}
