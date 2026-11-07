import { createHmac, timingSafeEqual } from "node:crypto";

/** base64url(HMAC-SHA256(secret, "csrf\0" + identity)), section 5.3. */
export function csrfToken(secret: string, identity: string): string {
  return createHmac("sha256", secret).update(`csrf\0${identity}`, "utf8").digest("base64url");
}

export interface CsrfInput {
  origin: string | undefined;
  secFetchSite: string | undefined;
  token: string | undefined;
  publicUrl: string;
  secret: string;
  identity: string;
}

function sameOrigin(input: CsrfInput): boolean {
  if (input.origin !== undefined) return input.origin === new URL(input.publicUrl).origin;
  return input.secFetchSite === "same-origin";
}

/** Both the same-origin check and the CSRF token must pass for a state-changing approval request. */
export function csrfPasses(input: CsrfInput): boolean {
  if (!sameOrigin(input) || input.token === undefined) return false;
  const presented = Buffer.from(input.token, "utf8");
  const expected = Buffer.from(csrfToken(input.secret, input.identity), "utf8");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
