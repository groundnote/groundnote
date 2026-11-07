import type { JWTVerifyGetKey } from "jose";
import type { Env } from "../config/env.js";
import type { Config } from "../config/file.js";
import { verifyAccessJwt } from "./access-jwt.js";
import { secretsEqual } from "./digest.js";
import { bearerToken, type Channel, type Credential } from "./identity.js";
import { serviceBearerCredential } from "./service-bearer.js";
import { sessionCookieName, verifySession } from "./session.js";

export type AuthSettings =
  | {
      mode: "cloudflare-access";
      teamDomain: string;
      aud: Readonly<Record<Channel, string>>;
      keys: JWTVerifyGetKey;
      sessionSecret: string;
    }
  | {
      mode: "dev-token";
      mcpToken: string;
      approvalToken: string;
      identity: string;
      sessionSecret: string;
      sessionCookie: ReturnType<typeof sessionCookieName>;
    };

/** Builds the auth settings; `keys` is required in cloudflare-access mode. */
export function authSettings(env: Env, config: Config, keys: JWTVerifyGetKey | undefined): AuthSettings {
  if (env.authMode === "dev-token") {
    return {
      mode: "dev-token",
      mcpToken: env.dev.mcpToken,
      approvalToken: env.dev.approvalToken,
      identity: env.dev.identity,
      sessionSecret: env.sessionSecret,
      sessionCookie: sessionCookieName(config.public_url),
    };
  }
  if (config.access === undefined) throw new Error("cloudflare-access mode needs `access` in the config");
  if (keys === undefined) throw new Error("cloudflare-access mode needs a JWT key resolver");
  return {
    mode: "cloudflare-access",
    teamDomain: config.access.team_domain,
    aud: { mcp: config.access.aud_mcp, approval: config.access.aud_approval, api: config.access.aud_api },
    keys,
    sessionSecret: env.sessionSecret,
  };
}

/** The parts of a request that can carry a credential. */
export interface CredentialSource {
  header(name: string): string | undefined;
  cookie(name: string): string | undefined;
}

const JWT_HEADER = "cf-access-jwt-assertion";

/**
 * Reads and verifies the credential of a request for a channel (section 5.1). `undefined` means
 * 401: no credential, an invalid one, one this channel does not accept, or a JWT and a bearer at once.
 */
export async function readCredential(
  request: CredentialSource,
  channel: Channel,
  settings: AuthSettings,
  now: () => Date,
): Promise<Credential | undefined> {
  const jwt = request.header(JWT_HEADER);
  const authorization = request.header("authorization");
  if (jwt !== undefined && authorization !== undefined) return undefined;
  const bearer = bearerToken(authorization);

  if (settings.mode === "cloudflare-access") {
    if (jwt !== undefined) {
      return verifyAccessJwt(jwt, settings.aud[channel], { teamDomain: settings.teamDomain, keys: settings.keys, now });
    }
    return channel === "api" && bearer !== undefined ? serviceBearerCredential(bearer) : undefined;
  }

  if (jwt !== undefined) return undefined;
  switch (channel) {
    case "mcp":
      return bearer !== undefined && secretsEqual(bearer, settings.mcpToken)
        ? { auth: "email", identity: settings.identity }
        : undefined;
    case "approval": {
      const cookie = request.cookie(settings.sessionCookie);
      const identity = cookie === undefined ? undefined : verifySession(cookie, settings.sessionSecret, now());
      return identity === undefined ? undefined : { auth: "email", identity };
    }
    case "api":
      return bearer === undefined ? undefined : serviceBearerCredential(bearer);
  }
}
