import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Section 5.3, F5: `__Host-` binds the cookie to this origin; browsers only accept it over https. */
export function sessionCookieName(publicUrl: string): "__Host-gn_session" | "gn_session" {
  return new URL(publicUrl).protocol === "https:" ? "__Host-gn_session" : "gn_session";
}
export const SESSION_LIFETIME_S = 8 * 60 * 60;

const Payload = z.object({ sub: z.string().min(1), exp: z.number().int() }).strict();

function mac(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload, "utf8").digest();
}

/** Dev-token approval session (section 5.3): base64url(`{sub, exp}`) + "." + HMAC-SHA256. */
export function signSession(identity: string, secret: string, now: Date): string {
  const exp = Math.floor(now.getTime() / 1000) + SESSION_LIFETIME_S;
  const payload = Buffer.from(JSON.stringify({ sub: identity, exp }), "utf8").toString("base64url");
  return `${payload}.${mac(secret, payload).toString("base64url")}`;
}

/** The identity of a valid, unexpired session cookie, else `undefined`. */
export function verifySession(value: string, secret: string, now: Date): string | undefined {
  const [payload, signature, ...rest] = value.split(".");
  if (payload === undefined || signature === undefined || rest.length > 0) return undefined;
  const presented = Buffer.from(signature, "base64url");
  const expected = mac(secret, payload);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const parsed = Payload.safeParse(json);
  if (!parsed.success || parsed.data.exp <= Math.floor(now.getTime() / 1000)) return undefined;
  return parsed.data.sub;
}
