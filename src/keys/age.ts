import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, createWriteStream, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import { decodeAgeRecipient } from "../sealed/age-recipient.js";

/** The only file that imports `age-encryption` (docs/redaction.md section 6, AT8). */

/** The largest `.age` file of `plainBytes`: a generous header, the nonce and one tag per 64 KiB chunk. */
export function ageFileLimit(plainBytes: number): number {
  return plainBytes + 1024 + 16 + 16 * (Math.ceil(plainBytes / 65536) + 1);
}

/** First line of every age file; an age header names no key (docs/redaction.md section 9). */
export const AGE_HEADER = "age-encryption.org/v1";
export const SQLITE_MAGIC = "SQLite format 3\0";

/** An identity with what may be said about it: `identity` never goes to a log, an error or an answer. */
export interface KeyIdentity {
  keyId: string;
  recipient: string;
  identity: string;
}

/** No identity fits, or the file is damaged; the message names no key material (`copy-undecryptable`). */
export class Undecryptable extends Error {
  constructor() {
    super("copy-undecryptable");
    this.name = "Undecryptable";
  }
}

/** `k` + the first 12 hex characters of SHA-256 of the recipient string. */
export function keyIdOf(recipient: string): string {
  return `k${createHash("sha256").update(recipient, "utf8").digest("hex").slice(0, 12)}`;
}

/** X25519 only: `generateIdentity()` may return a post-quantum hybrid, which the key table refuses. */
export async function generateKey(): Promise<KeyIdentity> {
  const identity = await generateX25519Identity();
  return describeIdentity(identity);
}

/** The public facts of an identity; a malformed one rejects with `Undecryptable`, never with its text. */
export async function describeIdentity(identity: string): Promise<KeyIdentity> {
  let recipient: string;
  try {
    recipient = await identityToRecipient(identity);
  } catch {
    throw new Undecryptable();
  }
  return { keyId: keyIdOf(recipient), recipient, identity };
}

function encrypter(recipient: string): Encrypter {
  const encrypt = new Encrypter();
  encrypt.addRecipient(recipient);
  return encrypt;
}

function decrypter(identity: KeyIdentity): Decrypter {
  const decrypt = new Decrypter();
  decrypt.addIdentity(identity.identity);
  return decrypt;
}

function fromFile(path: string): { web: ReadableStream<Uint8Array>; close: () => void } {
  const stream = createReadStream(path);
  return { web: Readable.toWeb(stream), close: () => stream.destroy() };
}

/** A failure of the file system stays what it is; everything else came from the cipher. */
function isFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string";
}

/** Encrypts a file by stream to one recipient; `out` must not exist (`wx`, 0600) and goes on failure. */
export async function encryptFile(path: string, out: string, recipient: string): Promise<void> {
  const source = fromFile(path);
  try {
    const cipher = await encrypter(recipient).encrypt(source.web);
    await pipeline(Readable.fromWeb(cipher as unknown as NodeReadableStream<Uint8Array>), createWriteStream(out, { flags: "wx", mode: 0o600 }));
  } catch (error) {
    source.close();
    if (!(isFileError(error) && (error as { code: string }).code === "EEXIST")) rmSync(out, { force: true });
    throw error;
  }
}

/**
 * Decrypts a file by stream into `out` (`wx`, 0600), one `Decrypter` per identity because the header
 * names no key. A chunk is authenticated before it is written and a truncated file fails the stream,
 * so `out` holds a whole file or is gone. Answers the key id that fitted.
 */
export async function decryptFile(path: string, out: string, identities: readonly KeyIdentity[]): Promise<string> {
  for (const identity of identities) {
    const source = fromFile(path);
    let plain: ReadableStream<Uint8Array>;
    try {
      plain = await decrypter(identity).decrypt(source.web);
    } catch (error) {
      source.close();
      if (isFileError(error)) throw error;
      continue;
    }
    try {
      await pipeline(Readable.fromWeb(plain), createWriteStream(out, { flags: "wx", mode: 0o600 }));
      return identity.keyId;
    } catch (error) {
      source.close();
      if (isFileError(error) && (error as { code: string }).code === "EEXIST") throw error;
      rmSync(out, { force: true });
      if (isFileError(error)) throw error;
      throw new Undecryptable();
    }
  }
  throw new Undecryptable();
}

export async function encryptBuffer(content: Uint8Array, recipient: string): Promise<Buffer> {
  return Buffer.from(await encrypter(recipient).encrypt(new Uint8Array(content)));
}

/**
 * One age file to every recipient of a signed chain (`age1…` and `age1tag1…`, typage's `TagRecipient`, no plugin), one
 * stanza each in the order given (docs/architecture.md §16.5). An empty list, a recipient twice or one the schema
 * refuses (`decodeAgeRecipient`) is refused, since the structural check would refuse the file.
 */
export async function encryptToRecipients(content: Uint8Array, recipients: readonly string[]): Promise<Buffer> {
  const valid = recipients.length > 0 && new Set(recipients).size === recipients.length && recipients.every((recipient) => decodeAgeRecipient(recipient).ok);
  if (!valid) throw new Error("sealed-age-recipients-invalid");
  const encrypt = new Encrypter();
  for (const recipient of recipients) encrypt.addRecipient(recipient);
  return Buffer.from(await encrypt.encrypt(new Uint8Array(content)));
}

export async function decryptBuffer(content: Uint8Array, identities: readonly KeyIdentity[]): Promise<{ plain: Buffer; keyId: string }> {
  for (const identity of identities) {
    try {
      return { plain: Buffer.from(await decrypter(identity).decrypt(new Uint8Array(content))), keyId: identity.keyId };
    } catch {
      continue;
    }
  }
  throw new Undecryptable();
}

/** Starts like an age file: the check of every answer and file that must be ciphertext. */
export function hasAgeHeader(content: Uint8Array): boolean {
  return Buffer.from(content.subarray(0, AGE_HEADER.length)).toString("latin1") === AGE_HEADER;
}

/** A name in a directory others may write to holds a FIFO, a link or anything else but a file (`copy-not-regular`). */
export class NotRegularFile extends Error {
  readonly code = "copy-not-regular";
  constructor() {
    super("copy-not-regular");
    this.name = "NotRegularFile";
  }
}

/**
 * For reading what is a regular file and nothing else. Opening a FIFO would block the whole process; `O_NONBLOCK` and
 * `fstat` on the same descriptor leave no gap between the look and the open, which `lstat` before `open` would.
 */
export function openRegular(path: string): number {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (isFileError(error) && ["ELOOP", "ENXIO", "EMLINK"].includes((error as { code: string }).code)) throw new NotRegularFile();
    throw error;
  }
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  throw new NotRegularFile();
}

/** Whether a file holds a plain SQLite database, whatever its name says (`copy-not-encrypted`). */
export function isPlainSqlite(path: string): boolean {
  const fd = openRegular(path);
  try {
    const head = Buffer.alloc(SQLITE_MAGIC.length);
    const read = readSync(fd, head, 0, head.length, 0);
    return read === head.length && head.toString("latin1") === SQLITE_MAGIC;
  } finally {
    closeSync(fd);
  }
}
