import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** The two events a handed-off task reports (docs/memory.md §8). */
export const CLICKUP_EVENTS = ["taskStatusUpdated", "taskDueDateUpdated"] as const;

const Event = z.object({
  event: z.string().max(100),
  task_id: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
  webhook_id: z.string().max(200).optional(),
});

export const SIGNATURE = /^[0-9a-f]{64}$/;
/** As for the feeders' webhooks: a shorter secret would let anyone sign. */
export const MIN_CLICKUP_SECRET = 16;

/**
 * Checks `X-Signature`, the hex HMAC-SHA256 of the raw body with the webhook secret, and returns only
 * the task id of an event it handles. Nothing of the payload is read as content: status and due date
 * are read fresh from ClickUp, so an old or reordered event cannot set a stale state. Throws when the
 * signature fails.
 */
export function verifyClickupEvent(secret: string, signature: string | null, body: Uint8Array): { task: string } | null {
  if (signature === null || !SIGNATURE.test(signature)) throw new Error("signature-invalid");
  const expected = createHmac("sha256", secret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw new Error("signature-invalid");
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return null;
  }
  const parsed = Event.safeParse(raw);
  if (!parsed.success || !(CLICKUP_EVENTS as readonly string[]).includes(parsed.data.event)) return null;
  return { task: parsed.data.task_id };
}
