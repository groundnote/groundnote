import type { AttachmentIn } from "../domain/source-schemas.js";
import { pdfTextLayer, PDF_LIMITS, type PdfLimits, type PdfNoText } from "./pdf.js";

/** What a feeder has of one attachment: its name, type and, where it fetched them, its bytes. */
export interface FetchedAttachment {
  filename: string;
  media_type: string;
  size: number | null;
  external: string | null;
  bytes: Uint8Array | null;
}

const PDF_TYPES: ReadonlySet<string> = new Set(["application/pdf", "application/x-pdf"]);
const UNTYPED: ReadonlySet<string> = new Set(["application/octet-stream", "binary/octet-stream"]);

/** By its declared type, or by name where a sender declared none: the magic bytes decide in `pdfTextLayer`. */
export function isPdf(attachment: Pick<FetchedAttachment, "filename" | "media_type">): boolean {
  const type = attachment.media_type.trim().toLowerCase();
  return PDF_TYPES.has(type) || (UNTYPED.has(type) && attachment.filename.toLowerCase().endsWith(".pdf"));
}

/** Why an attachment has no text, counted by the caller; never which one. */
export type NoText = PdfNoText | "no-bytes";

/**
 * The attachments of a source as stored: a PDF with a text layer carries that text (`text-layer`), every
 * other attachment stays a name. One at a time, so a large mail never holds two parsed files at once.
 */
export async function readAttachments(attachments: readonly FetchedAttachment[], note: (reason: NoText) => void, limits: PdfLimits = PDF_LIMITS): Promise<AttachmentIn[]> {
  const out: AttachmentIn[] = [];
  for (const attachment of attachments) {
    const base = { filename: attachment.filename, media_type: attachment.media_type, size: attachment.size, external: attachment.external };
    if (!isPdf(attachment)) {
      out.push({ ...base, text: null, text_origin: null });
      continue;
    }
    if (attachment.bytes === null) {
      note("no-bytes");
      out.push({ ...base, text: null, text_origin: null });
      continue;
    }
    const read = await pdfTextLayer(attachment.bytes, limits);
    if (read.kind === "none") note(read.reason);
    out.push(read.kind === "text" ? { ...base, text: read.text, text_origin: "text-layer" } : { ...base, text: null, text_origin: null });
  }
  return out;
}
