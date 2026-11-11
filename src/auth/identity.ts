import type { GrantAuth, GrantKind } from "../db/ops-store.js";

export type Channel = "mcp" | "approval" | "api";

/** A verified credential: what the request proved, before any grant is looked up. */
export interface Credential {
  auth: GrantAuth;
  /** Lowercased email, Access common_name, or SHA-256 hex of a service or agent bearer. */
  identity: string;
}

/** The auth kinds of an agent grant (D433); no person or service grant carries them (§4.2). */
export function isAgentAuth(auth: GrantAuth): boolean {
  return auth === "access-agent" || auth === "agent-bearer";
}

export function credentialKind(credential: Credential): GrantKind {
  if (credential.auth === "email") return "person";
  return isAgentAuth(credential.auth) ? "agent" : "service";
}

/** Reads the token of an `Authorization: Bearer <token>` header. */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer +(\S+)$/i.exec(header);
  return match?.[1];
}
