import { timingSafeEqual } from "node:crypto";
import { bearerIdentity } from "../db/ops-store.js";
import type { Credential } from "./identity.js";

const SERVICE_BEARER = /^gn_[A-Za-z0-9_-]{43}$/;
/** Disjoint from `SERVICE_BEARER` by the third character and the length (46 and 47 characters, §5.1). */
const AGENT_BEARER = /^gna_[A-Za-z0-9_-]{43}$/;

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

/** Whether a value has the format of a service or an agent bearer; the dev MCP token must have neither (§3). */
export function hasBearerFormat(value: string): boolean {
  return SERVICE_BEARER.test(value) || AGENT_BEARER.test(value);
}

/** Constant-time comparison of two SHA-256 hex digests. */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}
