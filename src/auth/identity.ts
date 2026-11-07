import type { GrantAuth, GrantKind } from "../db/ops-store.js";

export type Channel = "mcp" | "approval" | "api";

/** A verified credential: what the request proved, before any grant is looked up. */
export interface Credential {
  auth: GrantAuth;
  /** Lowercased email, Access common_name, or SHA-256 hex of a service bearer. */
  identity: string;
}

export function credentialKind(credential: Credential): GrantKind {
  return credential.auth === "email" ? "person" : "service";
}

/** Reads the token of an `Authorization: Bearer <token>` header. */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer +(\S+)$/i.exec(header);
  return match?.[1];
}
