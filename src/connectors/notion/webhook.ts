import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { parseJson } from "../../feeders/provider-http.js";
import { normalizeNotionId, NotionError } from "./client.js";

/**
 * Notion webhooks (docs/memory.md §7): `X-Notion-Signature` is `sha256=` plus the HMAC-SHA256 of the
 * raw body under the subscription's `verification_token`. An event yields ids only and is never read
 * as content; the token itself is never returned or logged.
 */

const SIGNATURE_HEADER = "x-notion-signature";

const VerificationBody = z.object({ verification_token: z.string().min(1) });

const NotionEvent = z.object({
  type: z.string(),
  entity: z.object({ id: z.string(), type: z.string() }),
});

/** The one-time request that delivers the token when a subscription is created: no signature, no event. */
export function isVerificationRequest(body: Uint8Array): boolean {
  const json = parseJson(new TextDecoder().decode(body));
  return VerificationBody.safeParse(json).success && !NotionEvent.safeParse(json).success;
}

function signatureMatches(secret: string, body: Uint8Array, signature: string): boolean {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`, "utf8");
  const given = Buffer.from(signature, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * The refs an event points to: a page id, `data_source:<id>` or `database:<id>`. The verification
 * request answers an empty list while no secret is set; tell it apart with {@link isVerificationRequest}.
 */
export function verifiedRefs(secret: string | undefined, raw: { headers: Headers; body: Uint8Array }): string[] {
  const signature = raw.headers.get(SIGNATURE_HEADER);
  if (secret === undefined || secret === "") {
    if (signature === null && isVerificationRequest(raw.body)) return [];
    throw new NotionError("webhook-secret-missing");
  }
  // Once the secret is set Notion signs everything: an unsigned body, even one shaped as the verification, is a stranger's.
  if (signature === null) throw new NotionError("signature-missing");
  if (!signatureMatches(secret, raw.body, signature)) throw new NotionError("signature-invalid");
  const event = NotionEvent.safeParse(parseJson(new TextDecoder().decode(raw.body)));
  if (!event.success) throw new NotionError("event-invalid");
  const id = normalizeNotionId(event.data.entity.id);
  if (id === null) return [];
  switch (event.data.entity.type) {
    case "page":
      return [id];
    case "data_source":
      return [`data_source:${id}`];
    case "database":
      return [`database:${id}`];
    default:
      return [];
  }
}
