import type { JWTVerifyGetKey } from "jose";
import type { Env } from "../config/env.js";
import type { Config } from "../config/file.js";
import { verifyAccessJwt, verifyAccessToken } from "./access-jwt.js";
import { secretsEqual } from "./digest.js";
import { bearerToken, type Channel, type Credential } from "./identity.js";
import { agentBearerCredential, serviceBearerCredential } from "./service-bearer.js";
import { sessionCookieName, verifySession } from "./session.js";

interface AccessSettings {
  mode: "cloudflare-access";
  teamDomain: string;
  aud: Readonly<Record<Channel, string>>;
  /** The second Access application in front of `/mcp` (D431); `undefined` without `aud_mcp_agent`. */
  agentApplication: { aud: string; emails: ReadonlySet<string> } | undefined;
  keys: JWTVerifyGetKey;
  sessionSecret: string;
}

export type AuthSettings =
  | AccessSettings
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
    agentApplication:
      config.access.aud_mcp_agent === undefined || config.access.agent_emails === undefined
        ? undefined
        : { aud: config.access.aud_mcp_agent, emails: new Set(config.access.agent_emails) },
    keys,
    sessionSecret: env.sessionSecret,
  };
}

const NO_EMAILS: ReadonlySet<string> = new Set();

/** The e-mails of `access.agent_emails`; empty without the agent application or in dev-token mode. */
export function agentApplicationEmails(settings: AuthSettings): ReadonlySet<string> {
  return settings.mode === "cloudflare-access" && settings.agentApplication !== undefined ? settings.agentApplication.emails : NO_EMAILS;
}

/** The parts of a request that can carry a credential. */
export interface CredentialSource {
  header(name: string): string | undefined;
  cookie(name: string): string | undefined;
}

const JWT_HEADER = "cf-access-jwt-assertion";

/**
 * The JWT on `mcp` (§5.1): an `email` is a person, a `common_name` without one is an agent (D433), never a service,
 * so a service grant is never found on `mcp`. With the agent application (D431) one check covers both audiences and
 * the verified `aud` decides: a token that names the application admits only a listed e-mail or an agent, even if it
 * also names `aud_mcp`, and no failure of one check can fall through to another. That policy admits agents only; a
 * person's e-mail there must not reach their grant.
 */
async function mcpAccessCredential(jwt: string, settings: AccessSettings, now: () => Date): Promise<Credential | undefined> {
  const application = settings.agentApplication;
  const audiences = application === undefined ? [settings.aud.mcp] : [application.aud, settings.aud.mcp];
  const verified = await verifyAccessToken(jwt, audiences, { teamDomain: settings.teamDomain, keys: settings.keys, now });
  if (verified === undefined) return undefined;
  const { credential } = verified;
  if (credential.auth === "access-service") return { auth: "access-agent", identity: credential.identity };
  if (application === undefined || !verified.audiences.includes(application.aud)) return credential;
  return credential.auth === "email" && application.emails.has(credential.identity) ? credential : undefined;
}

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
      if (channel === "mcp") return mcpAccessCredential(jwt, settings, now);
      return verifyAccessJwt(jwt, settings.aud[channel], { teamDomain: settings.teamDomain, keys: settings.keys, now });
    }
    // `mcp` reads no bearer behind Access (§5.4): a `gna_` bearer stays unread even where an agent-bearer grant is left
    // from an earlier dev-token run or a restore.
    return channel === "api" && bearer !== undefined ? serviceBearerCredential(bearer) : undefined;
  }

  if (jwt !== undefined) return undefined;
  switch (channel) {
    case "mcp": {
      if (bearer === undefined) return undefined;
      // A bearer in agent format is never compared with the dev token; the start refuses a dev token in that format.
      const agent = agentBearerCredential(bearer);
      if (agent !== undefined) return agent;
      return secretsEqual(bearer, settings.mcpToken) ? { auth: "email", identity: settings.identity } : undefined;
    }
    case "approval": {
      const cookie = request.cookie(settings.sessionCookie);
      const identity = cookie === undefined ? undefined : verifySession(cookie, settings.sessionSecret, now());
      return identity === undefined ? undefined : { auth: "email", identity };
    }
    case "api":
      return bearer === undefined ? undefined : serviceBearerCredential(bearer);
  }
}
