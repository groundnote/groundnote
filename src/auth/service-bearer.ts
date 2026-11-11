import { timingSafeEqual } from "node:crypto";
import { AGENT_BEARER, SERVICE_BEARER } from "../config/bearer-format.js";
import { bearerIdentity } from "../db/ops-store.js";
import type { Credential } from "./identity.js";

/** A service bearer as credential; only its SHA-256 hex is ever compared or stored. */
export function serviceBearerCredential(token: string): Credential | undefined {
  if (!SERVICE_BEARER.test(token)) return undefined;
  return { auth: "bearer", identity: bearerIdentity(token) };
}

/** An agent bearer as credential (D433); like a service bearer, only its SHA-256 hex is compared or stored. */
export function agentBearerCredential(token: string): Credential | undefined {
  if (!AGENT_BEARER.test(token)) return undefined;
  return { auth: "agent-bearer", identity: bearerIdentity(token) };
}

/** Constant-time comparison of two SHA-256 hex digests. */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}
