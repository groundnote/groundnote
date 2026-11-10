/**
 * The binary age header (age-encryption.org/v1), read without the cipher: the version line, the stanzas and the MAC
 * line (docs/architecture.md §16.5, D422). Strict where the format has one spelling: printable lines ending in `\n`,
 * arguments separated by one space, canonical unpadded base64, a 32-byte MAC. No longer than the known stanzas need:
 * lines of at most 105 characters, a body of one line and at most 32 bytes. Nothing is decrypted and the MAC is not
 * checked: that needs the file key.
 */

export interface AgeStanza {
  /** The first argument, e.g. `X25519` or `p256tag`. */
  type: string;
  /** The arguments after the type. */
  args: string[];
  body: Buffer;
}

export interface AgeHeader {
  stanzas: AgeStanza[];
  mac: Buffer;
  /** Bytes up to and including the MAC line's `\n`; the payload starts there. */
  length: number;
}

export type AgeHeaderCode =
  | "sealed-age-header-version"
  | "sealed-age-header-line"
  | "sealed-age-header-length"
  | "sealed-age-header-stanza"
  | "sealed-age-header-body"
  | "sealed-age-header-mac"
  | "sealed-age-header-payload"
  | "sealed-age-header-stanza-limit";

const VERSION_LINE = "age-encryption.org/v1";
const BODY_LINE = 64;
/**
 * What the known stanzas need, so a line or a body is refused once it is longer, not after reading it whole: the
 * longest line is `-> p256tag <4-byte tag> <65-byte share>` (3 + 7 + 1 + 6 + 1 + 87 characters), every body the
 * wrapped file key of 32 bytes.
 */
const MAX_LINE = 105;
const MAX_BODY = 32;
/** Nonce (16 bytes) and at least the tag of one chunk (16 bytes) follow every header. */
const MIN_PAYLOAD = 32;

class HeaderError extends Error {
  constructor(readonly code: AgeHeaderCode) {
    super(code);
  }
}

/** Unpadded base64 that re-encodes to itself, so a value has one spelling. */
export function decodeBase64NoPad(text: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]*$/.test(text) || text.length % 4 === 1) return undefined;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64").replace(/=+$/, "") === text ? bytes : undefined;
}

class Lines {
  at = 0;
  constructor(private readonly blob: Uint8Array) {}

  /** The next line without its `\n`; every byte printable ASCII. Looks no further than `max` bytes for the `\n`. */
  next(max: number): string {
    const window = this.blob.subarray(this.at, this.at + max + 1);
    const end = window.indexOf(0x0a);
    if (end < 0) throw new HeaderError(window.length > max ? "sealed-age-header-length" : "sealed-age-header-line");
    const line = window.subarray(0, end);
    if (line.some((byte) => byte < 0x20 || byte > 0x7e)) throw new HeaderError("sealed-age-header-line");
    this.at += end + 1;
    return Buffer.from(line).toString("latin1");
  }
}

/** A full 64-character line would be 48 bytes and need a closing line; the known bodies end in their first line. */
function readBody(lines: Lines): Buffer {
  const body = decodeBase64NoPad(lines.next(BODY_LINE));
  if (body === undefined) throw new HeaderError("sealed-age-header-body");
  if (body.length > MAX_BODY) throw new HeaderError("sealed-age-header-length");
  return body;
}

function readStanza(line: string, lines: Lines): AgeStanza {
  const [type, ...args] = line.slice(3).split(" ");
  if (type === undefined || [type, ...args].some((arg) => !/^[\x21-\x7e]+$/.test(arg))) throw new HeaderError("sealed-age-header-stanza");
  return { type, args, body: readBody(lines) };
}

function parse(blob: Uint8Array, maxStanzas: number): AgeHeader {
  const lines = new Lines(blob);
  if (lines.next(MAX_LINE) !== VERSION_LINE) throw new HeaderError("sealed-age-header-version");
  const stanzas: AgeStanza[] = [];
  for (;;) {
    const line = lines.next(MAX_LINE);
    if (line.startsWith("-> ")) {
      if (stanzas.length === maxStanzas) throw new HeaderError("sealed-age-header-stanza-limit");
      stanzas.push(readStanza(line, lines));
      continue;
    }
    const mac = line.startsWith("--- ") ? decodeBase64NoPad(line.slice(4)) : undefined;
    if (mac?.length !== 32) throw new HeaderError(line.startsWith("---") ? "sealed-age-header-mac" : "sealed-age-header-stanza");
    if (stanzas.length === 0) throw new HeaderError("sealed-age-header-stanza");
    if (blob.length - lines.at < MIN_PAYLOAD) throw new HeaderError("sealed-age-header-payload");
    return { stanzas, mac, length: lines.at };
  }
}

/** Stops at the first stanza beyond `maxStanzas`, before reading it, so a header of many stanzas costs no memory. */
export function parseAgeHeader(blob: Uint8Array, maxStanzas: number): { ok: true; header: AgeHeader } | { ok: false; code: AgeHeaderCode } {
  try {
    return { ok: true, header: parse(blob, maxStanzas) };
  } catch (error) {
    if (error instanceof HeaderError) return { ok: false, code: error.code };
    throw error;
  }
}
