import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { Credential } from "./identity.js";

export interface AccessJwtSettings {
  teamDomain: string;
  keys: JWTVerifyGetKey;
  now: () => Date;
}

export const CLOCK_TOLERANCE_S = 30;
/** Minimum time between key-set fetches for an unknown `kid`, so forged `kid`s cannot hammer Access. */
export const JWKS_COOLDOWN_MS = 60_000;
/** Keys older than this are refetched on the next verification, so rotated keys drop out. */
export const JWKS_CACHE_MAX_AGE_MS = 10 * 60_000;
export const JWKS_TIMEOUT_MS = 5_000;

/** The Access key set of a team domain with explicit fetch limits (R5). */
export function accessKeySet(teamDomain: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`), {
    cooldownDuration: JWKS_COOLDOWN_MS,
    cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
    timeoutDuration: JWKS_TIMEOUT_MS,
  });
}

/** Printable ASCII without spaces; Unicode case folding could map two addresses to one (R6). */
const ASCII_EMAIL = /^[\x21-\x7e]+$/;

/** The e-mail as a grant stores it; `undefined` for one that is empty or not printable ASCII. */
export function emailIdentity(email: string): string | undefined {
  return ASCII_EMAIL.test(email) ? email.toLowerCase() : undefined;
}

/** JWKS problems are an outage of Cloudflare Access, not a bad credential. */
function isKeySetOutage(error: errors.JOSEError): boolean {
  return error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid;
}

/**
 * Verifies a `Cf-Access-Jwt-Assertion` for one channel's AUD (section 5.1). Returns `undefined`
 * for every invalid token; key-set outages are rethrown.
 */
export async function verifyAccessJwt(
  token: string,
  audience: string,
  settings: AccessJwtSettings,
): Promise<Credential | undefined> {
  return (await verifyAccessToken(token, [audience], settings))?.credential;
}

/**
 * `verifyAccessJwt` for a token that may carry any of several AUDs, in one signature check; also returns
 * the verified `aud` claim, so the caller decides by the audience the signature covers (D431).
 */
export async function verifyAccessToken(
  token: string,
  audiences: readonly string[],
  settings: AccessJwtSettings,
): Promise<{ credential: Credential; audiences: readonly string[] } | undefined> {
  const now = settings.now();
  let payload;
  try {
    ({ payload } = await jwtVerify(token, settings.keys, {
      algorithms: ["RS256"],
      issuer: settings.teamDomain,
      audience: [...audiences],
      clockTolerance: CLOCK_TOLERANCE_S,
      requiredClaims: ["exp"],
      currentDate: now,
    }));
  } catch (error) {
    if (error instanceof errors.JOSEError && !isKeySetOutage(error)) return undefined;
    throw error;
  }
  // jose checks `iat` only together with `maxTokenAge`; a token issued in the future is forged or skewed (R5).
  if (payload.iat !== undefined && payload.iat > Math.floor(now.getTime() / 1000) + CLOCK_TOLERANCE_S) return undefined;
  const credential = credentialOf(payload);
  if (credential === undefined) return undefined;
  // jose has already refused a token whose `aud` names none of `audiences`.
  return { credential, audiences: typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []) };
}

function credentialOf(payload: JWTPayload): Credential | undefined {
  const email = payload.email;
  if (typeof email === "string" && email !== "") {
    const identity = emailIdentity(email);
    return identity === undefined ? undefined : { auth: "email", identity };
  }
  const commonName = payload.common_name;
  if (typeof commonName === "string" && commonName !== "") {
    return { auth: "access-service", identity: commonName };
  }
  return undefined;
}
