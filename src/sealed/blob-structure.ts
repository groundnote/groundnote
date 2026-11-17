import { createHash, createHmac } from "node:crypto";
import { decodeBase64NoPad, parseAgeHeader } from "./age-header.js";
import type { AgeHeaderCode, AgeStanza } from "./age-header.js";
import { decodeAgeRecipient } from "./age-recipient.js";
import type { Failure } from "./chain.js";
import { DOCUMENT_BUCKET } from "./envelope.js";
import type { HolderId, RecipientSet } from "./statements.js";

/**
 * The structural blob check (docs/architecture.md §16.5, proposal §4.6, D422): any holder compares a blob's age header
 * with the signed set of the chain and epoch the blob names, without a key. One stanza per recipient, as many `X25519`
 * and `p256tag` stanzas as the set has recipients of that type, every `p256tag` tag belonging to a distinct recipient of
 * the set, nothing else. X25519 stanzas name no recipient: a swapped X25519 recipient passes (the documented limit),
 * and a tag is computed from public data: any sealer can wrap a stanza to a foreign P-256 key and give it the tag of a
 * pinned holder. Only the checking holder's own unwrap (a full verify, PR 4) proves anything about its own stanza.
 */

export type BlobStructureCode =
  | "sealed-blob-header"
  | "sealed-blob-stanza-type"
  | "sealed-blob-stanza-shape"
  | "sealed-blob-stanza-count"
  | "sealed-blob-recipient-types"
  | "sealed-blob-unknown-tag"
  | "sealed-blob-tag-twice";

export interface BlobStructure {
  x25519: number;
  p256tag: number;
  /** The holders a `p256tag` tag addresses, in stanza order; addressed, not able to decrypt: the tag can be forged. */
  tagsAddressed: HolderId[];
  /** The bytes after the header: nonce and STREAM chunks. */
  payload: number;
}

/** age's STREAM: a 16-byte nonce, then chunks of up to 64 KiB plaintext, each with a 16-byte tag. */
const AGE_NONCE = 16;
const AGE_CHUNK = 65_536;
const AGE_TAG = 16;

/**
 * The plaintext length an age payload of `payload` bytes carries, or undefined when no non-empty plaintext gives that
 * length (16.13 3e): the host checks a client blob's padding from it without a key.
 */
export function agePlaintextLength(payload: number): number | undefined {
  const sealed = payload - AGE_NONCE;
  const chunks = Math.ceil(sealed / (AGE_CHUNK + AGE_TAG));
  const plain = sealed - chunks * AGE_TAG;
  return plain >= 1 && Math.ceil(plain / AGE_CHUNK) === chunks ? plain : undefined;
}

/** The size of the age file of a plaintext of `plain` bytes without its header. */
export function agePayloadLength(plain: number): number {
  return AGE_NONCE + plain + Math.ceil(plain / AGE_CHUNK) * AGE_TAG;
}

/** Room for the age header of a client blob: about a hundred stanzas (16.13 3e). */
export const AGE_HEADER_ALLOWANCE = 16 * 1024;

/**
 * The largest age file a client sends for a document of `maxDocument` bytes (16.13 3e): its base64 in the envelope, the
 * other fields of the envelope (well under one bucket), padded to the bucket, as age payload, and the header allowance.
 * Here rather than beside the route, so the holder derives the bound of its `verify` answer from it (5g).
 */
export function clientBlobLimit(maxDocument: number): number {
  const plain = Math.ceil((4 * Math.ceil(maxDocument / 3) + DOCUMENT_BUCKET) / DOCUMENT_BUCKET) * DOCUMENT_BUCKET;
  return AGE_HEADER_ALLOWANCE + agePayloadLength(plain);
}

/** `-> X25519 <share>` and `-> p256tag <tag> <enc>`: the argument lengths in bytes; every body is the wrapped 16-byte file key. */
const STANZA_ARGS = new Map<string, readonly number[]>([
  ["X25519", [32]],
  ["p256tag", [4, 65]],
]);
const WRAPPED_KEY = 32;
const TAG_LABEL = "age-encryption.org/p256tag";

interface TagRecipient {
  holder: HolderId;
  /** The first four bytes of SHA-256 over the compressed point. */
  hash: Buffer;
}

/** The decoded arguments, or none when the stanza has another type or another shape. */
function stanzaArgs(stanza: AgeStanza): Buffer[] | undefined {
  const lengths = STANZA_ARGS.get(stanza.type);
  if (lengths?.length !== stanza.args.length || stanza.body.length !== WRAPPED_KEY) return undefined;
  const args = stanza.args.map(decodeBase64NoPad);
  return args.every((arg, i): arg is Buffer => arg?.length === lengths[i]) ? args : undefined;
}

/** As typage's `TagRecipient` writes it: HKDF-Extract (HMAC-SHA256) keyed by the label over `enc ‖ sha256(point)[0:4]`. */
function tagOf(enc: Buffer, recipientHash: Buffer): Buffer {
  return createHmac("sha256", TAG_LABEL).update(enc).update(recipientHash).digest().subarray(0, 4);
}

function tagRecipients(set: RecipientSet): TagRecipient[] {
  const tags: TagRecipient[] = [];
  for (const entry of set.recipients) {
    const decoded = decodeAgeRecipient(entry.recipient);
    // The schema decodes every recipient; a set that bypassed it is refused rather than counted.
    if (!decoded.ok) throw new Error(`sealed-blob-set-invalid: ${decoded.code}`);
    if (decoded.recipient.type === "p256tag") tags.push({ holder: entry.holder, hash: createHash("sha256").update(decoded.recipient.key).digest().subarray(0, 4) });
  }
  return tags;
}

export function checkBlobStructure(blob: Uint8Array, set: RecipientSet): { ok: true; structure: BlobStructure } | (Failure<BlobStructureCode> & { header?: AgeHeaderCode }) {
  const parsed = parseAgeHeader(blob, set.recipients.length);
  if (!parsed.ok && parsed.code === "sealed-age-header-stanza-limit") return { ok: false, code: "sealed-blob-stanza-count" };
  if (!parsed.ok) return { ok: false, code: "sealed-blob-header", header: parsed.code };
  const { stanzas } = parsed.header;
  if (stanzas.some((stanza) => !STANZA_ARGS.has(stanza.type))) return { ok: false, code: "sealed-blob-stanza-type" };
  const args = stanzas.map(stanzaArgs);
  if (args.some((arg) => arg === undefined)) return { ok: false, code: "sealed-blob-stanza-shape" };
  if (stanzas.length !== set.recipients.length) return { ok: false, code: "sealed-blob-stanza-count" };
  const expected = tagRecipients(set);
  const tagArgs = args.filter((arg, i): arg is Buffer[] => arg !== undefined && stanzas[i]?.type === "p256tag");
  if (tagArgs.length !== expected.length) return { ok: false, code: "sealed-blob-recipient-types" };
  const tagsAddressed: HolderId[] = [];
  for (const [tag, enc] of tagArgs) {
    if (tag === undefined || enc === undefined) return { ok: false, code: "sealed-blob-stanza-shape" };
    const owner = expected.find((recipient) => tagOf(enc, recipient.hash).equals(tag));
    if (owner === undefined) return { ok: false, code: "sealed-blob-unknown-tag" };
    if (tagsAddressed.includes(owner.holder)) return { ok: false, code: "sealed-blob-tag-twice" };
    tagsAddressed.push(owner.holder);
  }
  return { ok: true, structure: { x25519: stanzas.length - tagArgs.length, p256tag: tagArgs.length, tagsAddressed, payload: blob.length - parsed.header.length } };
}
