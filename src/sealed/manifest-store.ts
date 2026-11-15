import { createHash } from "node:crypto";
import type { Db } from "../db/connection.js";
import type { Failure, PinnedChains } from "./chain.js";
import { canonicalJson, parseSignedStatement } from "./chain.js";
import { verifyManifestScope, type ManifestContext, type ManifestScopeCode } from "./manifest.js";
import { notInFuture } from "./operation.js";
import { sshFingerprint } from "./ssh-signature.js";
import type { IntegrityReport, ManifestEpoch, ManifestSignature, SshPublicKey } from "./statements.js";
import { MAX_MANIFEST_BYTES, SealedManifest } from "./statements.js";

/**
 * The host's store of the integrity manifest (docs/architecture.md §16.16, 4f-1c), the only writer of `sealed_manifest`
 * and `sealed_manifest_signature` (ops migration 0044). The host is no trust anchor: it refuses early what a holder
 * refuses, and a holder checks every manifest it is served again (4f-1e).
 */

const NAMESPACE = "groundnote-sealed-manifest";

export interface StoredManifest {
  seq: number;
  /** The signed bytes as UTF-8, canonical JSON. */
  statement: string;
  statement_sha256: string;
  submitted_at: string;
  /** One per scope the manifest's `epochs` name, sorted by scope. */
  signatures: ManifestSignature[];
}

/** The newest stored manifest with its signatures, or null before the first. */
export function newestManifest(ops: Db): StoredManifest | null {
  const row = ops.prepare("SELECT seq, statement, statement_sha256, submitted_at FROM sealed_manifest ORDER BY seq DESC LIMIT 1").get() as Omit<StoredManifest, "signatures"> | undefined;
  if (row === undefined) return null;
  const signatures = ops.prepare("SELECT scope, signature FROM sealed_manifest_signature WHERE seq = ? ORDER BY scope").all(row.seq) as ManifestSignature[];
  return { ...row, signatures };
}

function newestSeq(ops: Db): number {
  return (ops.prepare("SELECT coalesce(max(seq), 0) AS seq FROM sealed_manifest").get() as { seq: number }).seq;
}

/**
 * Per scope its stored strict head and, beside it, its standard head (`sealingHead()`), sorted as the schema sorts
 * `epochs`; a scope without a strict head is named by no entry, as a standard chain is checked against the strict signers.
 */
export function headEpochs(heads: ReadonlyMap<string, PinnedChains>): ManifestEpoch[] {
  const entries: ManifestEpoch[] = [];
  for (const scope of [...heads.keys()].sort()) {
    const head = heads.get(scope);
    if (head?.strict === undefined) continue;
    if (head.standard !== undefined) entries.push({ scope, tier: "standard", epoch: head.standard.set.epoch, sha256: head.standard.sha256 });
    entries.push({ scope, tier: "strict", epoch: head.strict.set.epoch, sha256: head.strict.sha256 });
  }
  return entries;
}

export interface ManifestDraft {
  /** The canonical statement to sign, `groundnote-sealed-manifest`. */
  statement: string;
  seq: number;
  epochs: ManifestEpoch[];
}

/**
 * The canonical draft from the report of this moment, the next `seq` and the heads. Without any strict head nothing can
 * sign it (`sealed-no-sealing-head`); a draft beyond the manifest's 32 KiB, or otherwise no valid manifest, is
 * `sealed-statement-invalid`.
 */
export function draftManifest(input: { ops: Db; instance: string; report: IntegrityReport; heads: ReadonlyMap<string, PinnedChains>; now: Date }): ({ ok: true } & ManifestDraft) | Failure<"sealed-no-sealing-head" | "sealed-statement-invalid"> {
  const seq = newestSeq(input.ops) + 1;
  const epochs = headEpochs(input.heads);
  if (epochs.length === 0) return { ok: false, code: "sealed-no-sealing-head" };
  const parsed = SealedManifest.safeParse({ v: 1, instance: input.instance, seq, at: input.now.toISOString(), values: input.report.values, epochs });
  if (!parsed.success) return { ok: false, code: "sealed-statement-invalid" };
  const statement = canonicalJson(parsed.data);
  if (Buffer.byteLength(statement, "utf8") > MAX_MANIFEST_BYTES) return { ok: false, code: "sealed-statement-invalid" };
  return { ok: true, statement, seq, epochs };
}

export type ManifestSubmitCode = ManifestScopeCode | "sealed-manifest-seq" | "sealed-head-moved";

export interface ManifestSubmit {
  ops: Db;
  ctx: ManifestContext;
  /** Per scope of `sealed.scopes` with a scope file, its heads (`sealingHead()`); read again in the write transaction. */
  heads(): ReadonlyMap<string, PinnedChains>;
  /** The `auth_key` of every holder and the `signing_key` of every recipient of the stored heads; read again in the write transaction. */
  holderKeys(): readonly SshPublicKey[];
  statement: string;
  signatures: readonly ManifestSignature[];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && new Set(a).size === a.length && a.every((item) => b.includes(item));
}

/**
 * Exactly one above the newest stored `seq`, 1 for the first: a signed manifest with a far `seq` would otherwise close
 * the range for every later one.
 */
function nextSeq(ops: Db, seq: number): boolean {
  return seq === newestSeq(ops) + 1;
}

/** The cheap checks before a spawn: the bound beside the route's schema, canonical bytes, `instance`, `at` and `seq`. */
function precheck(input: ManifestSubmit, bytes: Buffer): Failure<ManifestSubmitCode> | { ok: true; manifest: SealedManifest } {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) return { ok: false, code: "sealed-statement-invalid" };
  const parsed = parseSignedStatement(NAMESPACE, bytes);
  if (!parsed.ok) return parsed;
  const manifest = parsed.statement;
  if (manifest.instance !== input.ctx.instance) return { ok: false, code: "sealed-wrong-instance" };
  const future = notInFuture(manifest.at, input.ctx.now);
  if (!future.ok) return future;
  if (!nextSeq(input.ops, manifest.seq)) return { ok: false, code: "sealed-manifest-seq" };
  return { ok: true, manifest };
}

/**
 * `epochs` against the heads: an entry at the epoch of a stored head with another hash is `sealed-chain-fork`; any other
 * difference (another, a missing or an added epoch, a scope's first strict head included) is `sealed-head-moved`.
 */
function headCheck(epochs: readonly ManifestEpoch[], heads: ReadonlyMap<string, PinnedChains>): Failure<ManifestSubmitCode> | null {
  const stored = headEpochs(heads);
  const forked = epochs.some((entry) => stored.some((head) => head.scope === entry.scope && head.tier === entry.tier && head.epoch === entry.epoch && head.sha256 !== entry.sha256));
  if (forked) return { ok: false, code: "sealed-chain-fork" };
  if (canonicalJson(stored) !== canonicalJson(epochs)) return { ok: false, code: "sealed-head-moved" };
  return null;
}

/**
 * Exactly one signature per strict scope `epochs` names, and no named scope without a stored strict head
 * (`sealed-manifest-scope-signature`); then `headCheck`, so a scope whose first strict head came after the draft is a
 * moved head.
 */
function scopeCheck(manifest: SealedManifest, signatures: readonly ManifestSignature[], heads: ReadonlyMap<string, PinnedChains>): Failure<ManifestSubmitCode> | null {
  const named = manifest.epochs.filter((entry) => entry.tier === "strict").map((entry) => entry.scope);
  const signed = signatures.map((entry) => entry.scope);
  if (!sameSet(signed, named) || named.some((scope) => heads.get(scope)?.strict === undefined)) return { ok: false, code: "sealed-manifest-scope-signature" };
  return headCheck(manifest.epochs, heads);
}

/**
 * `POST /ops/sealed/manifest`: the canonical bytes, `instance`, `at`, `seq` exactly one above the stored one, the strict
 * scopes of `epochs` each with a stored strict head and exactly one signature (`sealed-manifest-scope-signature`),
 * `epochs` equal to the heads (`headCheck`: `sealed-chain-fork` or `sealed-head-moved`), each signature checked by
 * `verifyManifestScope` against the signers of that scope's stored strict head. The write transaction reads `seq`, every
 * head and the keys of holders again (`sealed-manifest-seq`, `headCheck`, `sealed-not-a-signer` for a signer that
 * became a holder's key meanwhile), then stores the manifest and its signatures together. The caller runs one submit at
 * a time.
 */
export async function submitManifest(input: ManifestSubmit): Promise<{ ok: true; seq: number; sha256: string } | Failure<ManifestSubmitCode>> {
  const bytes = Buffer.from(input.statement, "utf8");
  const checked = precheck(input, bytes);
  if (!checked.ok) return checked;
  const { manifest } = checked;
  const heads = input.heads();
  const refusal = scopeCheck(manifest, input.signatures, heads);
  if (refusal !== null) return refusal;
  const holderKeys = input.holderKeys();
  const signers: string[] = [];
  for (const { scope, signature } of input.signatures) {
    const strict = heads.get(scope)?.strict;
    if (strict === undefined) throw new Error("sealed: a signed scope lost its strict head between two reads of one map");
    const verified = await verifyManifestScope(input.ctx, strict, strict.set.signers, holderKeys, bytes, signature);
    if (!verified.ok) return verified;
    signers.push(verified.signer.fingerprint);
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const write = input.ops.transaction((): Failure<ManifestSubmitCode> | null => {
    if (!nextSeq(input.ops, manifest.seq)) return { ok: false, code: "sealed-manifest-seq" };
    const moved = headCheck(manifest.epochs, input.heads());
    if (moved !== null) return moved;
    const holders = new Set(input.holderKeys().map(sshFingerprint));
    if (signers.some((fingerprint) => holders.has(fingerprint))) return { ok: false, code: "sealed-not-a-signer" };
    input.ops.prepare("INSERT INTO sealed_manifest (seq, statement, statement_sha256, submitted_at) VALUES (?, ?, ?, ?)").run(manifest.seq, input.statement, sha256, input.ctx.now.toISOString());
    const insert = input.ops.prepare("INSERT INTO sealed_manifest_signature (seq, scope, signature) VALUES (?, ?, ?)");
    for (const { scope, signature } of input.signatures) insert.run(manifest.seq, scope, signature);
    return null;
  });
  const refused = write.immediate();
  return refused ?? { ok: true, seq: manifest.seq, sha256 };
}
