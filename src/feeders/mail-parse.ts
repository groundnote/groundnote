import { MailId } from "../domain/schemas.js";
import { checkProducedRequest, isBlankLabel, isBlankText, type MAIL_NO_TEXT, MailAuth, NO_SOURCE_LIMITS, type SourceRefusal, type SourceRequest } from "../domain/source-schemas.js";

/**
 * Pure reading of mail headers (docs/feeders.md §10.3). `auth` comes only from `Authentication-Results`
 * and the `From` header; whatever does not read cleanly gives no `auth`, so `sender-no-auth`, and no
 * other header can stand in for it (Q3). Below them the pure reading of a whole message for
 * `sources import` (§16.3).
 */

/** The contract names no text for these fields; an empty one would refuse the whole message. */
export const NO_SUBJECT = "(no subject)";
export const NO_NAME = "(no name)";

export interface MailHeader {
  name: string;
  value: string;
}

const MSG_ID = /<[\x21-\x3B\x3D\x3F-\x7E]+>/;
const MAX_AUTH_VALUES = 20;

function valuesOf(headers: readonly MailHeader[], name: string): string[] {
  return headers.filter((header) => header.name.toLowerCase() === name).map((header) => header.value);
}

/** Only A to Z: `toLowerCase` would turn a Kelvin sign into a `k`, and a look-alike into a listed address. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** The one addr-spec of a `From` value, or null for anything but a single plain mailbox. */
function addrSpecOf(value: string): string | null {
  const bare = value.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\([^()]*\)/g, " ");
  if (/[,;:()]/.test(bare)) return null;
  const angle = /^[^<>]*<([^<>]*)>\s*$/.exec(bare);
  if (angle !== null) return angle[1]?.trim() ?? null;
  return /[<>]/.test(bare) ? null : bare.trim();
}

/** §10.3: the `From` addr-spec, lowercased, and the `Authentication-Results` values, top first. */
export function mailAuthOf(headers: readonly MailHeader[]): MailAuth | undefined {
  const results = valuesOf(headers, "authentication-results");
  const [from, ...otherFrom] = valuesOf(headers, "from");
  if (results.length === 0 || from === undefined || otherFrom.length > 0) return undefined;
  const address = addrSpecOf(from);
  if (address === null) return undefined;
  const auth = MailAuth.safeParse({ from: asciiLower(address), authentication_results: results.slice(0, MAX_AUTH_VALUES) });
  return auth.success ? auth.data : undefined;
}

export function firstMailId(value: string | undefined): string | null {
  const id = value === undefined ? undefined : MSG_ID.exec(value)?.[0];
  if (id === undefined) return null;
  const parsed = MailId.safeParse(`mail:${id}`);
  return parsed.success ? parsed.data : null;
}

/** §10.3: first id of `References`, else `In-Reply-To`, else the mail's own id, in `MailId` form. */
export function threadOf(headers: readonly MailHeader[], id: string): string {
  return firstMailId(valuesOf(headers, "references")[0]) ?? firstMailId(valuesOf(headers, "in-reply-to")[0]) ?? id;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** A tag that separates words on screen; any other tag sits inside a word. */
const BLOCK_TAG = /^<\/?(?:address|article|aside|blockquote|br|dd|div|dl|dt|figure|footer|h[1-6]|header|hr|li|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)\b/i;

function decodeEntity(entity: string, decimal: string | undefined, hex: string | undefined, name: string | undefined): string {
  if (name !== undefined) return NAMED_ENTITIES[name] ?? entity;
  const code = decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number(decimal);
  const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
  return valid ? String.fromCodePoint(code) : entity;
}

/** §7: tags removed, entities decoded in one pass, whitespace collapsed. Linear in the input, and the same input always gives the same text. */
export function htmlToText(html: string): string {
  let text = "";
  let at = 0;
  for (;;) {
    const open = html.indexOf("<", at);
    const close = open === -1 ? -1 : html.indexOf(">", open);
    if (close === -1) {
      text += html.slice(at);
      break;
    }
    text += html.slice(at, open);
    if (BLOCK_TAG.test(html.slice(open, Math.min(close + 1, open + 16)))) text += " ";
    at = close + 1;
  }
  const decoded = text.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (entity, decimal: string | undefined, hex: string | undefined, name: string | undefined) => decodeEntity(entity, decimal, hex, name));
  return decoded.replace(/\s+/gu, " ").trim();
}

// ---------------------------------------------------------------- import of files (§16.3)

export type MailImportCode = "import-unparsable" | "import-no-message-id" | "mail-id-invalid" | typeof MAIL_NO_TEXT | "source-invalid" | SourceRefusal;

interface Structured {
  value: string;
  params: Map<string, string>;
}

interface Entity {
  headers: MailHeader[];
  body: string;
}

export interface RawAttachment {
  filename: string | null;
  mediaType: string;
  size: number | null;
  /** The decoded content; null when its transfer encoding could not be decoded. */
  bytes: Uint8Array | null;
}

interface Walked {
  /** The text of this part, null when it holds none. */
  text: string | null;
  plain: boolean;
  /** Some of `text` is HTML flattened by `htmlToText`, which keeps no line: a reply marker no longer starts a line. */
  flattened: boolean;
  attachments: RawAttachment[];
}

const MAX_DEPTH = 20;
const HEADER_NAME = /^[\x21-\x39\x3B-\x7E]+$/;
const ENCODED_WORD = /=\?([^?\s]{1,75})\?([bBqQ])\?([^?\s]*)\?=/g;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Bytes as a string of one char per byte: the parser cuts bytes, and only a part's charset says what they mean. */
function binaryOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("latin1");
}

function decodeCharset(bytes: Uint8Array, charset: string): string | null {
  try {
    return new TextDecoder(charset.trim().toLowerCase(), { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function hexValue(text: string, at: number): number | null {
  const pair = text.slice(at, at + 2);
  return /^[0-9A-Fa-f]{2}$/.test(pair) ? Number.parseInt(pair, 16) : null;
}

function quotedPrintable(body: string): Uint8Array {
  const out = Buffer.alloc(body.length);
  let n = 0;
  for (let at = 0; at < body.length; at += 1) {
    const char = body.charCodeAt(at);
    if (char !== 0x3d) {
      out[n++] = char;
      continue;
    }
    if (body[at + 1] === "\n") {
      at += 1;
    } else if (body[at + 1] === "\r" && body[at + 2] === "\n") {
      at += 2;
    } else {
      const value = hexValue(body, at + 1);
      if (value === null) {
        out[n++] = char;
      } else {
        out[n++] = value;
        at += 2;
      }
    }
  }
  return out.subarray(0, n);
}

function decodeBody(body: string, encoding: string): Uint8Array | null {
  switch (encoding) {
    case "":
    case "7bit":
    case "8bit":
    case "binary":
      return Buffer.from(body, "latin1");
    case "quoted-printable":
      return quotedPrintable(body);
    case "base64": {
      const compact = body.replace(/\s+/g, "");
      return BASE64.test(compact) ? Buffer.from(compact, "base64") : null;
    }
    default:
      return null;
  }
}

function decodeWord(charset: string, encoding: string, payload: string): string | null {
  const name = charset.split("*")[0] ?? charset;
  if (encoding.toLowerCase() === "b") return BASE64.test(payload) ? decodeCharset(Buffer.from(payload, "base64"), name) : null;
  return decodeCharset(quotedPrintable(payload.replaceAll("_", " ")), name);
}

/** A raw header value as text: 8-bit bytes as UTF-8 where they are, Latin-1 otherwise. */
function headerText(value: string): string {
  return /[\x80-\xFF]/.test(value) ? (decodeCharset(Buffer.from(value, "latin1"), "utf-8") ?? value) : value;
}

/** RFC 2047. Whitespace between two encoded words goes; a word that cannot be decoded stays as it is written. */
export function decodeHeaderWords(raw: string): string {
  const value = headerText(raw);
  let out = "";
  let at = 0;
  let afterWord = false;
  for (const match of value.matchAll(ENCODED_WORD)) {
    const between = value.slice(at, match.index);
    if (!afterWord || between.trim() !== "") out += between;
    out += decodeWord(match[1] ?? "", match[2] ?? "", match[3] ?? "") ?? match[0];
    at = match.index + match[0].length;
    afterWord = true;
  }
  return out + value.slice(at);
}

function splitParams(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let at = 0; at < value.length; at += 1) {
    const char = value[at] ?? "";
    if (quoted && char === "\\") {
      current += char + (value[at + 1] ?? "");
      at += 1;
    } else if (char === ";" && !quoted) {
      parts.push(current);
      current = "";
    } else {
      if (char === '"') quoted = !quoted;
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

function unquote(value: string): string {
  const text = value.trim();
  return text.startsWith('"') && text.endsWith('"') && text.length >= 2 ? text.slice(1, -1).replace(/\\(.)/g, "$1") : text;
}

function percentBytes(text: string): number[] {
  const bytes: number[] = [];
  for (let at = 0; at < text.length; at += 1) {
    const value = text[at] === "%" ? hexValue(text, at + 1) : null;
    if (value === null) {
      bytes.push(text.charCodeAt(at) & 0xff);
    } else {
      bytes.push(value);
      at += 2;
    }
  }
  return bytes;
}

interface Continued {
  n: number;
  extended: boolean;
  value: string;
}

/** RFC 2231: `name*=charset'lang'pct`, also in the sections `name*0*=`, `name*1=`. */
function joinContinued(sections: Continued[]): string | null {
  const ordered = [...sections].sort((a, b) => a.n - b.n);
  const first = ordered[0];
  if (first === undefined) return null;
  const head = first.extended ? /^([^']*)'[^']*'(.*)$/s.exec(first.value) : null;
  if (first.extended && head === null) return null;
  const charset = head?.[1] === undefined || head[1] === "" ? "us-ascii" : head[1];
  const bytes = ordered.flatMap((section, i) => {
    const text = i === 0 && head !== null ? (head[2] ?? "") : section.value;
    return section.extended ? percentBytes(text) : [...Buffer.from(text, "latin1")];
  });
  return decodeCharset(Uint8Array.from(bytes), charset);
}

function structured(value: string): Structured {
  const [first = "", ...rest] = splitParams(value);
  const params = new Map<string, string>();
  const continued = new Map<string, Continued[]>();
  for (const part of rest) {
    const cut = part.indexOf("=");
    if (cut <= 0) continue;
    const name = part.slice(0, cut).trim().toLowerCase();
    const text = unquote(part.slice(cut + 1));
    const section = /^([^*]+)(?:\*(\d{1,3}))?(\*)?$/.exec(name);
    if (section === null || (section[2] === undefined && section[3] === undefined)) {
      if (!params.has(name)) params.set(name, text);
      continue;
    }
    const base = section[1] ?? name;
    continued.set(base, [...(continued.get(base) ?? []), { n: Number(section[2] ?? 0), extended: section[3] !== undefined, value: text }]);
  }
  for (const [name, sections] of continued) {
    const joined = joinContinued(sections);
    if (joined !== null) params.set(name, joined);
  }
  return { value: first.trim().toLowerCase(), params };
}

function headersOf(block: string): MailHeader[] | null {
  const headers: MailHeader[] = [];
  for (const line of block.split(/\r?\n/)) {
    const last = headers[headers.length - 1];
    if ((line.startsWith(" ") || line.startsWith("\t")) && last !== undefined) {
      last.value += line;
      continue;
    }
    if (line === "") continue;
    const cut = line.indexOf(":");
    const name = line.slice(0, Math.max(cut, 0)).trimEnd();
    if (cut <= 0 || !HEADER_NAME.test(name)) return null;
    headers.push({ name, value: line.slice(cut + 1).trim() });
  }
  return headers;
}

function entityOf(raw: string): Entity | null {
  const blank = /^\r?\n|\r?\n\r?\n/.exec(raw);
  const headers = headersOf(blank === null ? raw : raw.slice(0, blank.index));
  if (headers === null) return null;
  return { headers, body: blank === null ? "" : raw.slice(blank.index + blank[0].length) };
}

function closesLine(body: string, at: number): boolean {
  const end = body.indexOf("\n", at);
  const rest = body.slice(at, end === -1 ? body.length : end);
  return /^(?:--)?[ \t]*\r?$/.test(rest);
}

/** Next delimiter line at or after `from`, as the index of its `--`. A longer boundary with the same start is another line. */
function nextDelimiter(body: string, delimiter: string, from: number): number {
  let at = from;
  for (;;) {
    const hit = at === 0 && body.startsWith(delimiter) ? 0 : body.indexOf(`\n${delimiter}`, at);
    if (hit === -1) return -1;
    const start = hit === 0 && body.startsWith(delimiter) ? 0 : hit + 1;
    if (closesLine(body, start + delimiter.length)) return start;
    at = start + delimiter.length;
  }
}

/** The parts between the delimiter lines; a missing closing line still ends the last part at the end. */
function partsOf(body: string, boundary: string): string[] | null {
  const delimiter = `--${boundary}`;
  const parts: string[] = [];
  let line = nextDelimiter(body, delimiter, 0);
  if (line === -1) return null;
  for (;;) {
    if (body.startsWith("--", line + delimiter.length)) return parts;
    const eol = body.indexOf("\n", line);
    if (eol === -1) return parts;
    const next = nextDelimiter(body, delimiter, eol);
    if (next === -1) {
      parts.push(body.slice(eol + 1));
      return parts;
    }
    const end = next - 1 > eol ? next - 1 : eol + 1;
    parts.push(body.slice(eol + 1, body[end - 1] === "\r" && end - 1 > eol ? end - 1 : end));
    line = next;
  }
}

function headerValue(headers: readonly MailHeader[], name: string): string | undefined {
  return valuesOf(headers, name)[0];
}

function walkLeaf(entity: Entity, type: Structured): Walked | null {
  const disposition = structured(headerValue(entity.headers, "content-disposition") ?? "");
  const named = disposition.params.get("filename") ?? type.params.get("name") ?? null;
  const encoding = (headerValue(entity.headers, "content-transfer-encoding") ?? "").trim().toLowerCase();
  const isText = type.value === "text/plain" || type.value === "text/html";
  if (isText && disposition.value !== "attachment" && named === null) {
    const bytes = decodeBody(entity.body, encoding);
    if (bytes === null) return null;
    const text = decodeCharset(bytes, type.params.get("charset") ?? "us-ascii");
    if (text === null) return null;
    const plain = type.value === "text/plain";
    return { text: plain ? text.trim() : htmlToText(text), plain, flattened: !plain, attachments: [] };
  }
  const bytes = decodeBody(entity.body, encoding);
  return {
    text: null,
    plain: false,
    flattened: false,
    attachments: [{ filename: named === null ? null : decodeHeaderWords(named), mediaType: type.value, size: bytes?.length ?? null, bytes }],
  };
}

function joinTexts(parts: readonly Walked[]): string | null {
  const texts = parts.flatMap((part) => (part.text === null || part.text === "" ? [] : [part.text]));
  return texts.length === 0 ? null : texts.join("\n\n");
}

/** `alternative`: the first with plain text, else the first with any. All other multiparts: every part in order. */
function walkMultipart(entity: Entity, type: Structured, depth: number): Walked | null {
  const boundary = type.params.get("boundary");
  if (boundary === undefined || boundary === "") return null;
  const raw = partsOf(entity.body, boundary);
  if (raw === null) return null;
  const parts: Walked[] = [];
  for (const part of raw) {
    const walked = walk(part, depth + 1);
    if (walked === null) return null;
    parts.push(walked);
  }
  const attachments = parts.flatMap((part) => part.attachments);
  if (type.value === "multipart/alternative") {
    const chosen = parts.find((part) => part.plain && part.text !== null && part.text !== "") ?? parts.find((part) => part.text !== null && part.text !== "");
    return { text: chosen?.text ?? null, plain: chosen?.plain ?? false, flattened: chosen?.flattened ?? false, attachments };
  }
  const flattened = parts.some((part) => part.flattened && part.text !== null && part.text !== "");
  return { text: joinTexts(parts), plain: parts.some((part) => part.plain), flattened, attachments };
}

function walk(raw: string, depth: number): Walked | null {
  if (depth > MAX_DEPTH) return null;
  const entity = entityOf(raw);
  if (entity === null) return null;
  const type = structured(headerValue(entity.headers, "content-type") ?? "text/plain");
  if (type.value.startsWith("multipart/")) return walkMultipart(entity, type, depth);
  return walkLeaf(entity, type.value.includes("/") ? type : { value: "text/plain", params: type.params });
}

function occurredAt(headers: readonly MailHeader[]): string | null {
  const at = Date.parse((headerValue(headers, "date") ?? "").replace(/\([^()]*\)/g, " ").trim());
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

/** A raw RFC 5322 message, walked: its top headers as written, its text and every attachment with its bytes. */
export interface RawMail {
  headers: MailHeader[];
  text: string | null;
  /** `html` when some of `text` is flattened HTML (architecture.md §17.3, condition 5); null without text. */
  textForm: "plain" | "html" | null;
  attachments: RawAttachment[];
}

/**
 * The one MIME parser of the project, for a file (`importedMail`) and for a feeder that receives raw
 * messages (Gmail `format=raw`, IMAP `BODY.PEEK[]`). Null when the message cannot be walked.
 */
export function parseRawMail(bytes: Uint8Array): RawMail | null {
  const raw = binaryOf(bytes);
  const entity = entityOf(raw);
  if (entity === null) return null;
  const walked = walk(raw, 0);
  if (walked === null) return null;
  const textForm = walked.text === null ? null : walked.flattened ? "html" : "plain";
  return { headers: entity.headers, text: walked.text, textForm, attachments: walked.attachments };
}

/** The `Date` header as an instant, or null when it does not parse. */
export function mailDateOf(headers: readonly MailHeader[]): string | null {
  return occurredAt(headers);
}

/** The first value of a header, by case-insensitive name. */
export function firstHeader(headers: readonly MailHeader[], name: string): string | undefined {
  return headerValue(headers, name);
}

export type ImportedMail = { ok: true; request: SourceRequest; replaced: number } | { ok: false; code: MailImportCode };

/**
 * One message of a file as a request (§16.3), `auth` never: a file can claim any header. Forbidden
 * control characters become spaces (§6.1a); the service alone knows its limits.
 */
export function importedMail(bytes: Uint8Array, scope: string): ImportedMail {
  const entity = entityOf(binaryOf(bytes));
  if (entity === null) return { ok: false, code: "import-unparsable" };
  const messageId = headerValue(entity.headers, "message-id");
  if (messageId === undefined) return { ok: false, code: "import-no-message-id" };
  const id = firstMailId(messageId);
  if (id === null) return { ok: false, code: "mail-id-invalid" };
  const walked = parseRawMail(bytes);
  const at = occurredAt(entity.headers);
  if (walked === null || at === null) return { ok: false, code: "import-unparsable" };
  const subject = decodeHeaderWords(headerValue(entity.headers, "subject") ?? "").trim();
  const from = decodeHeaderWords(headerValue(entity.headers, "from") ?? "").trim();
  const check = checkProducedRequest(
    {
      scope,
      source: { kind: "mail", id, title: isBlankLabel(subject) ? NO_SUBJECT : subject, occurred_at: at, sender: isBlankLabel(from) ? null : from, thread: threadOf(entity.headers, id), link: null },
      // A file's attachments carry no text here, so a mail without readable text stays refused (§16.3).
      ...(walked.text === null || isBlankText(walked.text) ? {} : { text: walked.text }),
      attachments: walked.attachments.map((attachment) => ({ filename: attachment.filename === null || isBlankLabel(attachment.filename) ? NO_NAME : attachment.filename, media_type: attachment.mediaType, size: attachment.size, external: null, text: null, text_origin: null })),
    },
    NO_SOURCE_LIMITS,
  );
  return check.ok ? check : { ok: false, code: check.code };
}

/** `From ` lines separate the messages; `>From ` lines are unescaped (mboxrd, which also reads mboxo). An empty list: no message in it. */
export function splitMbox(bytes: Uint8Array): Uint8Array[] {
  const messages: string[][] = [];
  for (const line of binaryOf(bytes).split("\n")) {
    if (line.startsWith("From ")) messages.push([]);
    else messages[messages.length - 1]?.push(line.replace(/^>(>*From )/, "$1"));
  }
  return messages.map((lines) => Buffer.from(lines.join("\n"), "latin1"));
}
