import { z } from "zod";
import type { PaperlessFeederConfig, PaperlessSecrets } from "../config/feeders.js";
import { isBlankText, type SourceRequest } from "../domain/source-schemas.js";
import { isTransportError, parseJson, readLimited, type FetchLike } from "../feeders/provider-http.js";

/**
 * Text of scanned documents from Paperless-ngx (decision 4 on intelligence): Groundnote does no OCR of
 * its own; where a sender names an attachment by `paperless:<id>`, the text Paperless recognised is taken
 * over as `ocr`. Read only (`GET /api/documents/<id>/`), at intake: a repeat makes no version while
 * Paperless keeps its text, a new recognition there does. A document Paperless cannot give leaves the
 * attachment a name.
 */

const PAPERLESS_REF = /^paperless:(\d{1,12})$/;
const TIMEOUT_MS = 10_000;
/** `AttachmentIn.text` holds at most this. */
const MAX_TEXT_CHARS = 2_000_000;

const DocumentContent = z.object({ content: z.string().nullable().optional() });

export type PaperlessMiss = "not-found" | "auth-failed" | "unreachable" | "invalid" | "empty";

export type PaperlessText = { ok: true; text: string } | { ok: false; miss: PaperlessMiss };

export interface PaperlessClient {
  documentText(id: string): Promise<PaperlessText>;
}

export function paperlessClient(feeder: Pick<PaperlessFeederConfig, "base_url">, secrets: PaperlessSecrets, fetch: FetchLike): PaperlessClient {
  const base = feeder.base_url.replace(/\/+$/, "");
  return {
    async documentText(id) {
      let response: Response;
      try {
        response = await fetch(`${base}/api/documents/${encodeURIComponent(id)}/?fields=content`, {
          method: "GET",
          headers: { authorization: `Token ${secrets.apiToken}`, accept: "application/json; version=5" },
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        if (isTransportError(error)) return { ok: false, miss: "unreachable" };
        throw error;
      }
      if (response.status === 404) return { ok: false, miss: "not-found" };
      if (response.status === 401 || response.status === 403) return { ok: false, miss: "auth-failed" };
      if (!response.ok) return { ok: false, miss: "unreachable" };
      const body = await readLimited(response);
      const parsed = DocumentContent.safeParse(body === null ? undefined : parseJson(body));
      if (!parsed.success) return { ok: false, miss: "invalid" };
      const text = parsed.data.content ?? "";
      return isBlankText(text) ? { ok: false, miss: "empty" } : { ok: true, text: text.slice(0, MAX_TEXT_CHARS) };
    },
  };
}

/** Who asks and for which scope; only a configured grant for a served scope makes Paperless be asked. */
export interface PaperlessServed {
  scopes: ReadonlySet<string>;
  grants: ReadonlySet<string>;
}

/**
 * Fills the text of every attachment that names a Paperless document and has none, for a scope this
 * Paperless serves and a grant it trusts. Never fails the request itself: a miss is counted and the attachment
 * keeps its name only; a mail whose only text would have come from it is then `mail-no-text` (D412).
 */
export async function withPaperlessText(request: SourceRequest, caller: { grant: string }, served: PaperlessServed, client: PaperlessClient, note: (miss: PaperlessMiss | "grant-not-allowed") => void): Promise<SourceRequest> {
  if (!served.scopes.has(request.scope)) return request;
  if (!served.grants.has(caller.grant)) {
    if (request.attachments.some((a) => a.text === null && PAPERLESS_REF.test(a.external ?? ""))) note("grant-not-allowed");
    return request;
  }
  const attachments = [];
  for (const attachment of request.attachments) {
    const id = attachment.text === null ? PAPERLESS_REF.exec(attachment.external ?? "")?.[1] : undefined;
    if (id === undefined) {
      attachments.push(attachment);
      continue;
    }
    const got = await client.documentText(id);
    if (!got.ok) note(got.miss);
    attachments.push(got.ok ? { ...attachment, text: got.text, text_origin: "ocr" as const } : attachment);
  }
  return { ...request, attachments };
}
