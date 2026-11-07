import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ScopeName } from "../domain/schemas.js";
import { RedactionTarget } from "./schemas.js";

/** The preview holds for 15 minutes (docs/redaction.md 5.4). */
export const PREVIEW_LIFETIME_S = 15 * 60;

const Stamp = z.object({ rows: z.number().int(), max_version: z.number().int(), max_decision: z.number().int() }).strict();

const PreviewPayload = z
  .object({
    v: z.literal(1),
    scope: ScopeName,
    primary: RedactionTarget,
    offered: z.array(RedactionTarget),
    stamp: z.record(z.string(), Stamp),
    identity: z.string().min(1),
    exp: z.number().int(),
  })
  .strict();
export type PreviewPayload = z.infer<typeof PreviewPayload>;

function mac(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(`redaction-preview\0${payload}`, "utf8").digest("base64url");
}

/** Stateless like the CSRF token: `base64url(payload).base64url(HMAC)`. The stamp holds counts and version numbers only. */
export function signPreview(secret: string, payload: PreviewPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${mac(secret, encoded)}`;
}

export type VerifiedPreview = { ok: true; payload: PreviewPayload } | { ok: false; code: "preview-invalid" | "preview-expired" };

/** Signature and identity (`preview-invalid`), then expiry (`preview-expired`): step 3 of docs/redaction.md 5.5. */
export function verifyPreview(secret: string, token: string, identity: string, now: Date): VerifiedPreview {
  const [encoded, signature, ...rest] = token.split(".");
  if (encoded === undefined || signature === undefined || rest.length > 0) return { ok: false, code: "preview-invalid" };
  const presented = Buffer.from(signature, "utf8");
  const expected = Buffer.from(mac(secret, encoded), "utf8");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return { ok: false, code: "preview-invalid" };
  const payload = PreviewPayload.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  if (payload.identity !== identity) return { ok: false, code: "preview-invalid" };
  if (payload.exp * 1000 <= now.getTime()) return { ok: false, code: "preview-expired" };
  return { ok: true, payload };
}
