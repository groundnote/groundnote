import { createHash } from "node:crypto";
import { parseSignedStatement } from "../sealed/chain.js";
import { RESEAL_MAP } from "../sealed/channel.js";
import { DATES_NAMESPACE } from "../sealed/dates.js";
import type { PinStore } from "../sealed/pin-store.js";
import { verifySshSignature } from "../sealed/ssh-signature.js";
import type { SealedStatementOf, SshPublicKey } from "../sealed/statements.js";
import { passingSshFailure } from "./blob-checks.js";

/**
 * The chain of re-seal maps a holder is served (docs/architecture.md §16.6 Q13, §16.14 4j, §16.19 4j-2): the stored
 * `SealedResealMap`s of a version from generation 1 to the served blob, verbatim, as `VerifyTask.maps` and
 * `ReleaseTask.maps` carry them. Every check that needs no process comes first: each map of this instance, scope, sid
 * and `n`, each one leading on from the one before it, the last to the served hash. Then each map's signature, by the
 * `signing_key` of the always-on holder of a pinned standard epoch of the scope that the map names, never an `auth_key`
 * (j5: the holder takes every chain from the host, its own maps among them, and `state_dir` keeps its layout). The
 * first failing map ends the walk. On release a verified map is kept by its bytes and the keys it was checked with, as
 * a confirmation is (w8), so a host that serves the same chain again spawns no process for it; verify passes no
 * `VerifiedMaps`, its memory per blob hash stands.
 */

type ResealMap = SealedStatementOf<typeof RESEAL_MAP>;

/** A `SealedResealMap` as the host serves it: the signed text and the armored signature, verbatim. */
export interface ServedMap {
  statement: string;
  signature: string;
}

/** The version the maps must name. */
export interface ChainVersion {
  instance: string;
  scope: string;
  sid: string;
  n: number;
}

/**
 * `ok: true` with the hashes the chain links, generation 1 first and the served hash last (only the served hash for no
 * map); `ok: false` for a chain out of form, a signer that is no always-on holder of a pinned standard epoch or a
 * signature that does not hold; `retry` when `ssh-keygen` could not be started, which says nothing about the map.
 */
export type ChainCheck = { ok: true; hashes: readonly string[] } | { ok: false } | { ok: "retry" };

/** Verified maps kept per process, as confirmations are (`VERIFIED_CONFIRMATIONS` of `release.ts`). */
export const VERIFIED_MAPS = 64;

/** The maps one process verified, by bytes, signature and keys; the least recently used goes first. */
export class VerifiedMaps {
  private readonly keys = new Set<string>();

  constructor(private readonly limit: number = VERIFIED_MAPS) {}

  has(key: string): boolean {
    if (!this.keys.has(key)) return false;
    this.keys.delete(key);
    this.keys.add(key);
    return true;
  }

  add(key: string): void {
    this.keys.delete(key);
    this.keys.add(key);
    const oldest = this.keys.values().next();
    if (this.keys.size > this.limit && oldest.done !== true) this.keys.delete(oldest.value);
  }
}

interface Link {
  map: ResealMap;
  served: ServedMap;
}

/** The maps parsed and bound to the version, each leading on from the one before, the last to `served`; null otherwise. */
function linksOf(version: ChainVersion, served: string, maps: readonly ServedMap[]): Link[] | null {
  const links: Link[] = [];
  for (const one of maps) {
    const parsed = parseSignedStatement(RESEAL_MAP, Buffer.from(one.statement, "utf8"));
    if (!parsed.ok) return null;
    const map = parsed.statement;
    if (map.instance !== version.instance || map.scope !== version.scope || map.sid !== version.sid || map.n !== version.n) return null;
    const before = links.at(-1);
    if (before !== undefined && before.map.new_sha256 !== map.old_sha256) return null;
    links.push({ map, served: one });
  }
  const last = links.at(-1);
  return last === undefined || last.map.new_sha256 === served ? links : null;
}

const hashesOf = (links: readonly Link[], served: string): string[] => {
  const first = links[0]?.map.old_sha256;
  return first === undefined ? [served] : [first, ...links.map((link) => link.map.new_sha256)];
};

/**
 * The hashes the served chain links by its form alone, generation 1 first and the served hash last, or null when the
 * form does not hold; no process, no signature checked: for a check that must come before every other (S11).
 */
export function linkedHashes(version: ChainVersion, served: string, maps: readonly ServedMap[]): string[] | null {
  const links = linksOf(version, served, maps);
  return links === null ? null : hashesOf(links, served);
}

/**
 * The hash a version's `SealedDates` is compared with: the one it names when the chain leads from it to the served hash
 * (generation 1 for a re-sealed version, 16.14 4e-1b, 16.19 4j-2), else the served hash, so a statement naming a hash
 * off the chain fails `datesMatch`.
 */
export function datedHash(dates: { statement: string } | null, served: string, hashes: readonly string[]): string {
  if (dates === null) return served;
  const parsed = parseSignedStatement(DATES_NAMESPACE, Buffer.from(dates.statement, "utf8"));
  return parsed.ok && hashes.includes(parsed.statement.blob_sha256) ? parsed.statement.blob_sha256 : served;
}

/** The `signing_key`s of `holder` where a pinned standard epoch of the scope names it as its always-on holder. */
function alwaysOnKeys(store: Pick<PinStore, "history">, holder: string): SshPublicKey[] {
  const keys = store.history("standard").flatMap((pin) => pin.set.recipients.flatMap((recipient) => (recipient.kind === "always-on" && recipient.holder === holder ? [recipient.signing_key] : [])));
  return [...new Set(keys)];
}

/** One map's signature; `retry` only for an `ssh-keygen` that could not be started (`passingSshFailure`). */
async function signed(keygen: string, link: Link, keys: readonly SshPublicKey[]): Promise<boolean | "retry"> {
  try {
    const verified = await verifySshSignature({ keygen, namespace: RESEAL_MAP, message: Buffer.from(link.served.statement, "utf8"), signature: link.served.signature, signers: keys });
    return verified.ok;
  } catch (error) {
    if (passingSshFailure(error)) return "retry";
    // A failure after `ssh-keygen` started is no proof of a passing state: refused, as `newDates` does (fail-closed).
    if (error instanceof Error && "code" in error) return false;
    throw error;
  }
}

/**
 * Walks the served chain of `version` to the served hash (16.19 4j-2). `store` is the pin store of the version's scope;
 * `verified` keeps what passed, so the same map checked again spawns nothing.
 */
export async function checkChain(input: { keygen: string; store: Pick<PinStore, "history">; version: ChainVersion; served: string; maps: readonly ServedMap[]; verified?: VerifiedMaps }): Promise<ChainCheck> {
  const links = linksOf(input.version, input.served, input.maps);
  if (links === null) return { ok: false };
  const signers = links.map((link) => alwaysOnKeys(input.store, link.map.holder));
  if (signers.some((keys) => keys.length === 0)) return { ok: false };
  for (const [index, link] of links.entries()) {
    const keys = signers[index] ?? [];
    const key = createHash("sha256").update(JSON.stringify([link.served.statement, link.served.signature, keys])).digest("hex");
    if (input.verified?.has(key) === true) continue;
    const verdict = await signed(input.keygen, link, keys);
    if (verdict === "retry") return { ok: "retry" };
    if (!verdict) return { ok: false };
    input.verified?.add(key);
  }
  return { ok: true, hashes: hashesOf(links, input.served) };
}
