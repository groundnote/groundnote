import { z } from "zod";
import type { SealedConfig } from "../config/sealed.js";
import type { Db } from "../db/connection.js";
import type { EpochCode, Failure, PinnedChains, SealedContext, SignedBytes, Tier } from "./chain.js";
import { canonicalJson, parseSignedStatement, pinDecision, recipientFingerprint, verifyNextEpoch } from "./chain.js";
import { sshFingerprint } from "./ssh-signature.js";
import type { RecipientSet, SealedSigner, SignerRole, SshFingerprint, StrictRecipientSet } from "./statements.js";
import { AgeRecipient, HolderId, RecipientSet as RecipientSetSchema, SealedSigner as SealedSignerSchema, SshPublicKey } from "./statements.js";

/**
 * The only writer of `sealed_recipient_set` (architecture.md §16.4, §16.5, D421). The host stores what a signer signed:
 * every epoch is checked with `verifyNextEpoch` against the epochs stored before it, and an epoch no holder would pin
 * (`pinDecision` refuses it) is not stored either, because epochs count without a gap and a stored epoch nobody pins
 * would block its chain for good. The copy pinned on the holders stays authoritative.
 */

export type ChainStoreCode =
  | EpochCode
  | "sealed-chain-not-for-tier"
  | "sealed-interactive-removal-needs-recovery"
  | "sealed-signer-change-needs-recovery";

interface StoredRow {
  tier: Tier;
  epoch: number;
  statement: string;
  signature: string;
  signer_fingerprint: string;
  received_at: string;
}

function storedRows(db: Db): StoredRow[] {
  return db
    .prepare("SELECT tier, epoch, statement, signature, signer_fingerprint, received_at FROM sealed_recipient_set ORDER BY tier DESC, epoch")
    .all() as StoredRow[];
}

/** A stored epoch was checked at its insert; one that no longer parses is a damaged file, not an answer. */
function parseStored(row: StoredRow): RecipientSet {
  const parsed = parseSignedStatement("groundnote-sealed-set", Buffer.from(row.statement, "utf8"));
  if (!parsed.ok) throw new Error(`sealed: stored ${row.tier} epoch ${String(row.epoch)} no longer parses (${parsed.code})`);
  return parsed.statement;
}

/** The newest stored epoch of each chain: what the host checks the next epoch against. */
export function storedChains(db: Db): PinnedChains {
  const pinned: PinnedChains = {};
  for (const set of storedRows(db).map(parseStored)) {
    if (set.tier === "strict") pinned.strict = set;
    else pinned.standard = set;
  }
  return pinned;
}

function failure<C>(code: C): Failure<C> {
  return { ok: false, code };
}

/** A scope of tier `strict` has only the strict chain (16.5). */
function tierAllows(scopeTier: Tier, chain: Tier): boolean {
  return chain === "strict" || scopeTier === "standard";
}

export interface StoredEpoch {
  tier: Tier;
  epoch: number;
  signerFingerprint: SshFingerprint;
  signerRole: SignerRole;
}

/**
 * The heads an epoch of `tier` was checked against: the previous epoch of its chain and, for standard, the strict head
 * whose signers signed it and whose number it names as `strict_epoch`.
 */
function sameHeads(tier: Tier, checked: PinnedChains, now: PinnedChains): boolean {
  if (checked.strict?.epoch !== now.strict?.epoch) return false;
  return tier === "strict" || checked.standard?.epoch === now.standard?.epoch;
}

/**
 * Checks `signed` as the next epoch of its chain and stores it. The signature check awaits `ssh-keygen`, so another
 * submission may store an epoch meanwhile: the insert rereads the heads in one write transaction and answers
 * `sealed-epoch-not-next` when they moved, as if this epoch had come later. Without that a standard epoch checked
 * against strict N could land after strict N+1 with a `strict_epoch` and a signer that N+1 had replaced.
 */
export async function submitEpoch(input: { db: Db; ctx: SealedContext; scopeTier: Tier; signed: SignedBytes; now: Date }): Promise<{ ok: true; stored: StoredEpoch } | Failure<ChainStoreCode>> {
  const { db, ctx, signed } = input;
  const parsed = parseSignedStatement("groundnote-sealed-set", signed.bytes);
  if (!parsed.ok) return parsed;
  if (!tierAllows(input.scopeTier, parsed.statement.tier)) return failure("sealed-chain-not-for-tier");
  const checked = storedChains(db);
  const verified = await verifyNextEpoch(ctx, checked, signed);
  if (!verified.ok) return verified;
  const { epoch } = verified;
  const decision = pinDecision(epoch, null, { personConfirmed: false });
  if (decision.action === "refuse") return failure(decision.code);
  const stored = db
    .transaction(() => {
      if (!sameHeads(epoch.set.tier, checked, storedChains(db))) return false;
      db.prepare("INSERT INTO sealed_recipient_set (tier, epoch, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        epoch.set.tier,
        epoch.set.epoch,
        epoch.text,
        signed.signature,
        epoch.signer.fingerprint,
        input.now.toISOString(),
      );
      return true;
    })
    .immediate();
  if (!stored) return failure("sealed-epoch-not-next");
  return { ok: true, stored: { tier: epoch.set.tier, epoch: epoch.set.epoch, signerFingerprint: epoch.signer.fingerprint, signerRole: epoch.signer.role } };
}

/** A recipient as a draft names it: the fingerprint is the host's to compute, the person compares it in the windows. */
export const DraftRecipient = z.discriminatedUnion("kind", [
  z.object({ holder: HolderId, kind: z.enum(["always-on", "interactive"]), recipient: AgeRecipient, signing_key: SshPublicKey }).strict(),
  z.object({ holder: HolderId, kind: z.literal("recovery"), recipient: AgeRecipient }).strict(),
]);
export const DraftRequest = z
  .object({
    tier: z.enum(["standard", "strict"]),
    recipients: z.array(DraftRecipient).min(2),
    /** Strict only; without it the signers of the stored strict epoch, which an online signer may not change anyway. */
    signers: z.array(SealedSignerSchema).min(2).optional(),
  })
  .strict();
export type DraftRequest = z.infer<typeof DraftRequest>;

export type DraftCode = "sealed-chain-not-for-tier" | "sealed-chain-unpinned" | "sealed-signers-missing" | "sealed-signers-on-standard" | "sealed-statement-invalid";

/**
 * The next epoch of a chain as canonical text for a signer to sign; writes nothing. `kind_floors` are the kinds with
 * `min_tier: strict`, so the config and the signed chain agree when the epoch is signed.
 */
export function draftEpoch(input: { db: Db; ctx: SealedContext; config: SealedConfig; scopeTier: Tier; request: DraftRequest; now: Date }): { ok: true; tier: Tier; epoch: number; text: string } | Failure<DraftCode> {
  const { request } = input;
  if (!tierAllows(input.scopeTier, request.tier)) return failure("sealed-chain-not-for-tier");
  const stored = storedChains(input.db);
  const recipients = request.recipients.map((recipient) => ({ ...recipient, fingerprint: recipientFingerprint(recipient.recipient) }));
  const head = { v: 1, instance: input.ctx.instance, scope: input.ctx.scope, recipients, created_at: input.now.toISOString() };
  let set: unknown;
  if (request.tier === "strict") {
    const signers = request.signers ?? stored.strict?.signers;
    if (signers === undefined) return failure("sealed-signers-missing");
    const floors = Object.entries(input.config.kinds).filter(([, kind]) => kind.min_tier === "strict").map(([name]) => [name, "strict"] as const);
    set = { ...head, tier: "strict", epoch: (stored.strict?.epoch ?? 0) + 1, signers, kind_floors: Object.fromEntries(floors) };
  } else {
    if (request.signers !== undefined) return failure("sealed-signers-on-standard");
    if (stored.strict === undefined) return failure("sealed-chain-unpinned");
    set = { ...head, tier: "standard", epoch: (stored.standard?.epoch ?? 0) + 1, strict_epoch: stored.strict.epoch };
  }
  const checked = RecipientSetSchema.safeParse(set);
  if (!checked.success) return failure("sealed-statement-invalid");
  return { ok: true, tier: checked.data.tier, epoch: checked.data.epoch, text: canonicalJson(checked.data) };
}

export interface SignerOut {
  role: SignerRole;
  ssh_fingerprint: SshFingerprint;
  key: string;
}

export interface RecipientOut {
  holder: string;
  kind: string;
  recipient: string;
  fingerprint: string;
}

/** One stored epoch as `sealed chain show` and `export` see it: the signed text and what a person compares (16.5). */
export interface EpochOut {
  tier: Tier;
  epoch: number;
  statement: string;
  signature: string;
  signer_fingerprint: string;
  signer_role: SignerRole;
  received_at: string;
  signers: { before: SignerOut[]; after: SignerOut[] };
  recipients: { before: RecipientOut[]; after: RecipientOut[] };
}

function signerOut(signer: SealedSigner): SignerOut {
  return { role: signer.role, ssh_fingerprint: sshFingerprint(signer.key), key: signer.key };
}

function recipientOut(set: RecipientSet | undefined): RecipientOut[] {
  return (set?.recipients ?? []).map((r) => ({ holder: r.holder, kind: r.kind, recipient: r.recipient, fingerprint: r.fingerprint }));
}

/** The signers an epoch was checked against: the previous strict epoch (its own at epoch 1), for standard the strict epoch it names. */
function checkedAgainst(set: RecipientSet, strictByEpoch: ReadonlyMap<number, StrictRecipientSet>): SealedSigner[] {
  const strict = set.tier === "strict" ? (strictByEpoch.get(set.epoch - 1) ?? set) : strictByEpoch.get(set.strict_epoch);
  if (strict === undefined) throw new Error(`sealed: stored standard epoch ${String(set.epoch)} names a strict epoch that is not stored`);
  return strict.signers;
}

/**
 * Every stored epoch, strict first, with old and new signers (role and `SshFingerprint`) and old and new recipients
 * (holder, kind, fingerprint); for a standard epoch the signers are the strict ones it was checked against, before and after.
 */
export function listEpochs(db: Db): EpochOut[] {
  const stored = storedRows(db).map((row) => ({ row, set: parseStored(row) }));
  const sets = stored.map(({ set }) => set);
  const strictByEpoch = new Map(sets.flatMap((set) => (set.tier === "strict" ? [[set.epoch, set] as const] : [])));
  return stored.map(({ row, set }) => {
    const previous = sets.find((other) => other.tier === set.tier && other.epoch === set.epoch - 1);
    const against = checkedAgainst(set, strictByEpoch);
    const role = against.find((signer) => sshFingerprint(signer.key) === row.signer_fingerprint)?.role;
    if (role === undefined) throw new Error(`sealed: the signer of stored ${row.tier} epoch ${String(row.epoch)} is not among the signers it was checked against`);
    const before = set.tier === "strict" ? (previous?.tier === "strict" ? previous.signers : []) : against;
    const after = set.tier === "strict" ? set.signers : against;
    return {
      tier: row.tier,
      epoch: row.epoch,
      statement: row.statement,
      signature: row.signature,
      signer_fingerprint: row.signer_fingerprint,
      signer_role: role,
      received_at: row.received_at,
      signers: { before: before.map(signerOut), after: after.map(signerOut) },
      recipients: { before: recipientOut(previous), after: recipientOut(set) },
    };
  });
}
