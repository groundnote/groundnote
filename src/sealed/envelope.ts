import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { canonicalJson, type Failure } from "./chain.js";
import { N, SealedKind, Sid, Subject } from "./statements.js";

/**
 * The plaintext inside a blob (proposal §4.5, architecture.md §16.5, §16.13 3b): it binds the ciphertext to scope, sid,
 * version, kind and the subject of row `seq` 1, since age has no associated data. It holds no label. `pad` holds spaces
 * only, so the canonical JSON of a value is a multiple of 256 bytes and of a document a multiple of 64 KiB before it is
 * encrypted: the age file then tells no length finer than its bucket (S2). It never leaves the age payload.
 */

export const VALUE_BUCKET = 256;
export const DOCUMENT_BUCKET = 65_536;

/** The media type of a document: one `type/subtype` in lower case, inside the CHECK of `sealed_version.media_type` (0040). */
export const MediaType = z.string().max(100).regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/);

const Pad = z.string().regex(/^ *$/);
const Common = { v: z.literal(1), scope: ScopeName, sid: Sid, version: N, kind: SealedKind, subject: Subject, pad: Pad };

export const SealedEnvelope = z.discriminatedUnion("form", [
  z.object({ ...Common, form: z.literal("value"), value: z.string().min(1).max(512) }).strict(),
  z
    .object({
      ...Common,
      form: z.literal("document"),
      media_type: MediaType,
      content_b64: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/),
    })
    .strict(),
]);
export type SealedEnvelope = z.infer<typeof SealedEnvelope>;
export type EnvelopeContent = SealedEnvelope extends infer E ? (E extends SealedEnvelope ? Omit<E, "pad"> : never) : never;

const bucketOf = (form: SealedEnvelope["form"]): number => (form === "value" ? VALUE_BUCKET : DOCUMENT_BUCKET);

/** The canonical bytes, padded with spaces to the next multiple of the form's bucket; their length is `size_bucket`. */
export function sealEnvelope(content: EnvelopeContent): Buffer {
  const bare = Buffer.byteLength(canonicalJson({ ...content, pad: "" }), "utf8");
  const bucket = bucketOf(content.form);
  const padded = Math.max(bucket, Math.ceil(bare / bucket) * bucket);
  return Buffer.from(canonicalJson({ ...content, pad: " ".repeat(padded - bare) }), "utf8");
}

/** Strict: the canonical bytes of the schema, padded to the bucket of the form. No failure carries the value. */
export function parseEnvelope(bytes: Uint8Array): { ok: true; envelope: SealedEnvelope } | Failure<"sealed-envelope-invalid"> {
  const invalid = { ok: false, code: "sealed-envelope-invalid" } as const;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalid;
  }
  const parsed = SealedEnvelope.safeParse(raw);
  if (!parsed.success) return invalid;
  // A view of the plaintext, not a copy, and the canonical copy zeroed: a holder zeroes only the buffer it handed in (4e-2, S6).
  const canonical = Buffer.from(canonicalJson(parsed.data), "utf8");
  const same = canonical.equals(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  canonical.fill(0);
  if (!same || bytes.length % bucketOf(parsed.data.form) !== 0) return invalid;
  return { ok: true, envelope: parsed.data };
}
