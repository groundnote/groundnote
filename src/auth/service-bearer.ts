import { timingSafeEqual } from "node:crypto";
import { bearerIdentity } from "../db/ops-store.js";
import type { Credential } from "./identity.js";

const SERVICE_BEARER = /^gn_[A-Za-z0-9_-]{43}$/;

/** A service bearer as credential; only its SHA-256 hex is ever compared or stored. */
export function serviceBearerCredential(token: string): Credential | undefined {
  if (!SERVICE_BEARER.test(token)) return undefined;
  return { auth: "bearer", identity: bearerIdentity(token) };
}

/** Constant-time comparison of two SHA-256 hex digests. */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}
