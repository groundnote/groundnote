import { BlockList, isIP, isIPv4 } from "node:net";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { HolderId, Nonce, SignedText } from "./statements.js";

/**
 * The direct path signer tool → holder (docs/architecture.md §16.9, §16.14 4h, D427): the form both ends share, so the
 * holder's listener (`src/holder/direct.ts`) and the signer tool (`src/ops/cli-sealed-revocations.ts`) cannot drift.
 * Plain HTTP on a private interface: every message and every answer is a statement signed as in 16.5, so the path needs
 * no channel key; the signer tool pins the holder by the `signing_key` of the pinned chain, never by the address.
 */

/** The three requests a holder takes on the direct path; anything else is `404 sealed-direct-refused`. */
export const DIRECT_PATHS = { revoke: "/direct/v1/revoke", list: "/direct/v1/list", probe: "/direct/v1/probe" } as const;
export type DirectKind = keyof typeof DIRECT_PATHS;

/**
 * Body limits per path, checked before a body is parsed: a revocation and a probe are a few hundred bytes with a
 * signature under 1 KiB; a list holds at most 10 000 hashes of 67 bytes in its signed text, JSON-quoted in the body.
 */
export const DIRECT_BODY_LIMIT: Readonly<Record<DirectKind, number>> = { revoke: 8 * 1024, list: 1024 * 1024, probe: 1024 };
/** An answer is one receipt or one holder state with its signature; the signer tool reads no more. */
export const DIRECT_ANSWER_LIMIT = 8 * 1024;
/** One `ssh-keygen` at a time per peer address and this many for the listener as a whole (U6). */
export const DIRECT_SPAWN_LIMIT = 4;
/** The signer tool's deadline per request: a holder's sign or verify takes well under a second. */
export const DIRECT_REQUEST_MS = 20_000;

/** A revocation (`groundnote-sealed-revoke`) or a list (`groundnote-sealed-revocation-list`) as signed. */
export const DirectStatement = z.object({ statement: z.string().min(1).max(DIRECT_BODY_LIMIT.list), signature: z.string().min(1).max(4096) }).strict();
export type DirectStatement = z.infer<typeof DirectStatement>;

/** The probe of `sealed revocations status` and `resend`: a fresh nonce of the signer tool for one scope. */
export const DirectProbe = z.object({ v: z.literal(1), instance: ScopeName, scope: ScopeName, nonce: Nonce }).strict();
export type DirectProbe = z.infer<typeof DirectProbe>;

/**
 * The holder's answer to every accepted message (200): its `SealedRevokeReceipt` (revocation, list) or its
 * `SealedHolderState` (probe), each as signed with its `signing_key`.
 */
export const DirectAnswer = z.object({ statement: SignedText, signature: z.string().min(1).max(4096) }).strict();
export type DirectAnswer = z.infer<typeof DirectAnswer>;

/**
 * The refusals of the holder's listener: `sealed-direct-refused` (400/404/413/415, with a reason that names the check and
 * never a value), `sealed-direct-busy` (503, no place in the spawn budget, or a verification that gave no verdict in time), `sealed-revocation-list-state` (409, a list
 * naming another holder state) and `sealed-revocation-list-incomplete` (409, a list naming a revocation the holder
 * does not hold).
 */
export const DirectRefusal = z
  .object({
    error: z.enum(["sealed-direct-refused", "sealed-direct-busy", "sealed-revocation-list-state", "sealed-revocation-list-incomplete"]),
    reason: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/).optional(),
  })
  .strict();
export type DirectRefusal = z.infer<typeof DirectRefusal>;

/**
 * The private ranges a holder may listen on or be reached at (16.9): loopback, RFC 1918, the shared space 100.64.0.0/10
 * (Tailscale), IPv6 unique local fc00::/7 and ::1. Plain HTTP stays off any public interface, and a wildcard is in none.
 */
const PRIVATE = new BlockList();
for (const [network, prefix] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10]] as const) PRIVATE.addSubnet(network, prefix, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addAddress("::1", "ipv6");

/** An IP literal and a port; an IPv4 address mapped into IPv6 (`::ffff:a.b.c.d`) is the IPv4 address. */
function listenParts(value: string): { host: string; port: number } | null {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):(\d{1,5})$/.exec(value);
  if (match === null) return null;
  const literal = match[1] ?? match[2] ?? "";
  const host = /^::ffff:/i.test(literal) && isIPv4(literal.slice(7)) ? literal.slice(7) : literal;
  const port = Number(match[3]);
  if (isIP(host) === 0 || port < 1 || port > 65_535) return null;
  return { host, port };
}

function privateParts(value: string): boolean {
  const parts = listenParts(value);
  return parts !== null && PRIVATE.check(parts.host, isIPv4(parts.host) ? "ipv4" : "ipv6");
}

const FORM = "must be <ip>:<port> of one interface";
const PRIVATE_ONLY = "must be a private interface address";

/** The holder file's `direct.listen`: `<IPv4>:<port>` or `[<IPv6>]:<port>` of a private interface. */
export const DirectListen = z
  .string()
  .max(64)
  .refine((value) => listenParts(value) !== null, { message: FORM, abort: true })
  .refine(privateParts, { message: PRIVATE_ONLY });

export function directListenParts(value: string): { host: string; port: number } {
  const parts = listenParts(value);
  if (parts === null || !privateParts(value)) throw new Error("sealed: direct.listen not checked by its schema");
  return parts;
}

/** A holder's address in the signer's own file: `http://<ip>:<port>`, nothing after it (the tool builds every path). */
export const DirectUrl = z
  .string()
  .max(80)
  .refine((value) => {
    const match = /^http:\/\/(.+)$/.exec(value);
    return match?.[1] !== undefined && listenParts(match[1]) !== null;
  }, { message: "must be http://<ip>:<port> without path", abort: true })
  .refine((value) => privateParts(value.slice("http://".length)), { message: PRIVATE_ONLY });

/**
 * The signer's own file of holder addresses, `<config dir>/sealed-signer/<instance>/direct.json` (0600 in 0700 levels):
 * written by the operator, never by the host (16.14 4h).
 */
export const DirectAddresses = z
  .object({ v: z.literal(1), holders: z.array(z.object({ holder: HolderId, url: DirectUrl }).strict()).max(64) })
  .strict()
  .refine((file) => new Set(file.holders.map((entry) => entry.holder)).size === file.holders.length, { message: "a holder is named twice" });
export type DirectAddresses = z.infer<typeof DirectAddresses>;

/**
 * `GET /keyholder/v1/revocations?since=` of the host's channel (R14): the signed revocations of the scopes whose chains
 * name the holder, as stored, oldest first, at most `RELAY_PAGE` per answer; `since` is inclusive, so a revocation stored
 * in the same millisecond as the last one of a page is served again and the holder skips it without a spawn.
 */
export const RELAY_PAGE = 256;
export const RELAY_PATH = "/keyholder/v1/revocations";
export const RelayAnswer = z
  .object({
    revocations: z
      .array(z.object({ scope: ScopeName, statement: SignedText, signature: z.string().min(1).max(4096), received_at: Instant }).strict())
      .max(RELAY_PAGE),
  })
  .strict();
export type RelayAnswer = z.infer<typeof RelayAnswer>;
