import { z } from "zod";
import type { SealedConfig } from "../config/sealed.js";
import type { Db } from "../db/connection.js";
import type { EpochCode, Failure, PinConfirmCode, PinnedChains, PinnedEpoch, SealedContext, SignedBytes, Tier } from "./chain.js";
import { baseOf, canonicalJson, effectiveChain, epochSha256, FUTURE_SKEW_MS, parseSignedStatement, pinDecision, recipientFingerprint, verifyNextEpoch, verifyPinConfirm } from "./chain.js";
import { sshFingerprint } from "./ssh-signature.js";
import type { RecipientSet, SealedSigner, SignerRole, SshFingerprint, StrictRecipientSet, Supersedes } from "./statements.js";
import { AgeRecipient, HolderId, RecipientSet as RecipientSetSchema, SealedSigner as SealedSignerSchema, SshPublicKey, sshKeyBlob } from "./statements.js";

/**
 * The only writer of `sealed_recipient_set` and `sealed_pin_confirm` (architecture.md §16.4, §16.5, D421, D423). The host
 * stores what a signer signed: every epoch is checked with `verifyNextEpoch` against the stored epoch it builds on (the
 * newest, for a rebase its `base`), and an epoch no holder would pin (`pinDecision` refuses it) is not stored either. A
 * refused or wrong epoch is left behind by a rebase, which voids it without a gap; the host stores a rebase only while
 * no epoch it voids is taken and, for a strict rebase, no taken standard epoch builds on one (`evidence`). Blobs go only
 * to the newest epoch with pin evidence (`sealingHead`). The copy pinned on the holders stays authoritative.
 */

export type ChainStoreCode =
  | EpochCode
  | "sealed-chain-not-for-tier"
  | "sealed-interactive-removal-needs-recovery"
  | "sealed-signer-change-needs-recovery"
  | "sealed-void-mismatch"
  | "sealed-void-pinned";

interface StoredRow {
  tier: Tier;
  epoch: number;
  statement: string;
  signature: string;
  signer_fingerprint: string;
  received_at: string;
}

/** A stored epoch was checked at its insert; one that no longer parses is a damaged file, not an answer. */
function parseStored(row: StoredRow): RecipientSet {
  const parsed = parseSignedStatement("groundnote-sealed-set", Buffer.from(row.statement, "utf8"));
  if (!parsed.ok) throw new Error(`sealed: stored ${row.tier} epoch ${String(row.epoch)} no longer parses (${parsed.code})`);
  return parsed.statement;
}

type Entry = PinnedEpoch & { row: StoredRow; voidedBy: number | null };
type Chains = Record<Tier, Entry[]>;

/** One chain as stored, each epoch with its hash and the rebase that voided it; `chain[e - 1]` is epoch `e`. */
function readChain(db: Db, tier: Tier): Entry[] {
  const rows = db.prepare("SELECT tier, epoch, statement, signature, signer_fingerprint, received_at FROM sealed_recipient_set WHERE tier = ? ORDER BY epoch").all(tier) as StoredRow[];
  const chain = effectiveChain(rows.map((row) => ({ row, set: parseStored(row), sha256: epochSha256(row.statement) })));
  if (!chain.ok) throw new Error(`sealed: the stored ${tier} chain is inconsistent (${chain.code})`);
  return chain.epochs;
}

function readChains(db: Db): Chains {
  return { strict: readChain(db, "strict"), standard: readChain(db, "standard") };
}

/** The given epochs as `PinnedChains`, each under its own tier. */
function pinnedChains(...entries: (Entry | undefined)[]): PinnedChains {
  const pinned: PinnedChains = {};
  for (const entry of entries) {
    if (entry === undefined) continue;
    const { set, sha256 } = entry;
    if (set.tier === "strict") pinned.strict = { set, sha256 };
    else pinned.standard = { set, sha256 };
  }
  return pinned;
}

/**
 * What the host checks `next` against (D423): its own chain at the epoch it builds on (the newest, for a rebase its
 * `base`), the other chain at its newest epoch.
 */
function storedChains(db: Db, next: RecipientSet): PinnedChains {
  const chains = readChains(db);
  const at = (tier: Tier): Entry | undefined => {
    const chain = chains[tier];
    return chain[(next.tier === tier ? baseOf(next) : chain.length) - 1];
  };
  return pinnedChains(at("strict"), at("standard"));
}

/** The signers a stored epoch was checked against: of its base strict epoch (its own on base 0), for standard of `strict_epoch`. */
function checkedAgainst(entry: Entry, chains: Chains): SealedSigner[] {
  const { set } = entry;
  const strict = set.tier === "strict" ? (chains.strict[baseOf(set) - 1]?.set ?? set) : chains.strict[set.strict_epoch - 1]?.set;
  if (strict?.tier !== "strict") throw new Error(`sealed: stored ${set.tier} epoch ${String(set.epoch)} builds on a strict epoch that is not stored`);
  return strict.signers;
}

function signerRole(entry: Entry, against: readonly SealedSigner[]): SignerRole {
  const role = against.find((signer) => sshFingerprint(signer.key) === entry.row.signer_fingerprint)?.role;
  if (role === undefined) throw new Error(`sealed: the signer of stored ${entry.row.tier} epoch ${String(entry.row.epoch)} is not among the signers it was checked against`);
  return role;
}

function hasRow(db: Db, table: "sealed_pin_confirm" | "sealed_blob", entry: Entry): boolean {
  return db.prepare(`SELECT 1 FROM ${table} WHERE tier = ? AND epoch = ? LIMIT 1`).get(entry.set.tier, entry.set.epoch) !== undefined;
}

/** The stored strict epoch `entry` was checked against: its base (none on base 0), for standard its `strict_epoch`. */
function strictBasis(entry: Entry, chains: Chains): Entry | undefined {
  const { set } = entry;
  return chains.strict[(set.tier === "strict" ? baseOf(set) : set.strict_epoch) - 1];
}

/** Strict epoch 1 or a strict rebase on base 0: a new first use, confirmed by its own interactive holders. */
function isBootstrap(entry: Entry): boolean {
  return entry.set.tier === "strict" && baseOf(entry.set) === 0;
}

/**
 * The stored epoch whose interactive holders may confirm `entry` (`verifyPinConfirm`): its base, for standard on base 0
 * its `strict_epoch`; none at a strict bootstrap, which its own holders confirm.
 */
function confirmerEpoch(entry: Entry, chains: Chains): Entry | undefined {
  const { set } = entry;
  const base = baseOf(set);
  if (set.tier === "strict") return chains.strict[base - 1];
  return base > 0 ? chains.standard[base - 1] : chains.strict[set.strict_epoch - 1];
}

function interactiveKey(entry: Entry, holder: string): string | undefined {
  const recipient = entry.set.recipients.find((r) => r.holder === holder);
  return recipient?.kind === "interactive" ? recipient.signing_key : undefined;
}

function confirmingHolders(db: Db, entry: Entry): string[] {
  const rows = db.prepare("SELECT holder_id FROM sealed_pin_confirm WHERE tier = ? AND epoch = ?").all(entry.set.tier, entry.set.epoch) as { holder_id: string }[];
  return rows.map((row) => row.holder_id);
}

interface Evidence {
  /** Pin evidence (D423): where the host may seal. */
  pinned: (entry: Entry) => boolean;
  /** Taken by a holder (D423): what a rebase may not void. */
  taken: (entry: Entry) => boolean;
}

/**
 * The host's two answers about stored epochs (D423), cached per read of the chains. Both only recurse to earlier epochs
 * (a base, a `strict_epoch`, a confirmer epoch), so they end, and each epoch is answered once.
 *
 * Pin evidence, only for an epoch that counts: a bootstrap has it by a confirmation of its own interactive holder;
 * every other epoch only while its strict basis (`base`, for standard `strict_epoch`) and its confirmer epoch have it,
 * and then by a stored confirmation or a recovery signer. Else a holder that an epoch without evidence brought in, or a
 * recovery key such an epoch named, would vouch for what comes after it.
 *
 * Taken: an epoch that counts with a blob or pin evidence, or with a confirmation by a holder that is, with the same
 * signing key, an interactive holder of the nearest epoch along the confirmer epochs that is itself taken or a
 * bootstrap. A confirmation is a holder's signature and keeps its epoch even on a basis without evidence, but not one
 * by a holder that only an epoch nobody took brought in. A recovery signer counts only through pin evidence: it is the
 * host's inference, and counted on its own a wrong bootstrap could block its chain for good.
 */
function evidence(db: Db, chains: Chains): Evidence {
  const pinnedCache = new Map<Entry, boolean>();
  const takenCache = new Map<Entry, boolean>();
  const cached = (cache: Map<Entry, boolean>, entry: Entry, answer: () => boolean): boolean => {
    const hit = cache.get(entry);
    if (hit !== undefined) return hit;
    const value = answer();
    cache.set(entry, value);
    return value;
  };

  const pinned = (entry: Entry): boolean =>
    cached(pinnedCache, entry, () => {
      if (entry.voidedBy !== null) return false;
      const confirmed = hasRow(db, "sealed_pin_confirm", entry);
      if (isBootstrap(entry)) return confirmed;
      const basis = strictBasis(entry, chains);
      const confirmer = confirmerEpoch(entry, chains);
      if (basis === undefined || confirmer === undefined || !pinned(basis) || !pinned(confirmer)) return false;
      return confirmed || signerRole(entry, checkedAgainst(entry, chains)) === "recovery";
    });

  const vouched = (entry: Entry, holder: string): boolean => {
    const first = confirmerEpoch(entry, chains) ?? (isBootstrap(entry) ? entry : undefined);
    const key = first === undefined ? undefined : interactiveKey(first, holder);
    if (first === undefined || key === undefined) return false;
    let ancestor = first;
    while (!isBootstrap(ancestor) && !taken(ancestor)) {
      const next = confirmerEpoch(ancestor, chains);
      if (next === undefined) return false;
      ancestor = next;
    }
    const ancestorKey = interactiveKey(ancestor, holder);
    return ancestorKey !== undefined && sshKeyBlob(ancestorKey).equals(sshKeyBlob(key));
  };

  const taken = (entry: Entry): boolean =>
    cached(takenCache, entry, () => {
      if (entry.voidedBy !== null) return false;
      if (hasRow(db, "sealed_blob", entry) || pinned(entry)) return true;
      return confirmingHolders(db, entry).some((holder) => vouched(entry, holder));
    });

  return { pinned, taken };
}

/** The newest epoch of each chain with pin evidence: the only epochs a blob may be sealed to (D423). */
export function sealingHead(db: Db): PinnedChains {
  const chains = readChains(db);
  const { pinned } = evidence(db, chains);
  return pinnedChains(chains.strict.findLast(pinned), chains.standard.findLast(pinned));
}

/** A stored strict epoch no rebase voided (D423), or undefined: the epochs a signer's `SealedDates` may name (16.14 4e-1b). */
export function countingStrictEpoch(db: Db, epoch: number): StrictRecipientSet | undefined {
  const entry = readChain(db, "strict")[epoch - 1];
  if (entry?.voidedBy !== null || entry.set.tier !== "strict") return undefined;
  return entry.set;
}

/**
 * The stored set of an epoch unless a rebase voided it or, for standard, the strict epoch it was checked against (D423):
 * the set a release serves its blob under (16.17 4g-2); undefined for an unknown or a voided epoch.
 */
export function countingEpoch(db: Db, tier: Tier, epoch: number): RecipientSet | undefined {
  const chains = readChains(db);
  const entry = chains[tier][epoch - 1];
  return entry === undefined || voided(chains, entry) ? undefined : entry.set;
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

function heads(db: Db): Record<Tier, number> {
  const rows = db.prepare("SELECT tier, max(epoch) AS epoch FROM sealed_recipient_set GROUP BY tier").all() as { tier: Tier; epoch: number }[];
  return { strict: rows.find((row) => row.tier === "strict")?.epoch ?? 0, standard: rows.find((row) => row.tier === "standard")?.epoch ?? 0 };
}

/** An epoch of `tier` depends on its own chain and, for standard, on the strict head whose signers signed it. */
function sameHeads(tier: Tier, checked: Record<Tier, number>, now: Record<Tier, number>): boolean {
  return checked.strict === now.strict && (tier === "strict" || checked.standard === now.standard);
}

/**
 * A rebase voids exactly the stored epochs after its base, and a holder may have taken none of them; a strict rebase
 * also not a strict epoch a taken standard epoch builds on: its confirmation shows that its holder pinned that strict
 * epoch, its blob was sealed to it (D423).
 */
function voidRefusal(db: Db, set: RecipientSet, sha256: string): "sealed-void-mismatch" | "sealed-void-pinned" | null {
  if (set.supersedes === undefined) return null;
  const chains = readChains(db);
  const chain = chains[set.tier];
  if (!effectiveChain([...chain.map((entry) => ({ set: entry.set, sha256: entry.sha256 })), { set, sha256 }]).ok) return "sealed-void-mismatch";
  const { base } = set.supersedes;
  const { taken } = evidence(db, chains);
  if (chain.slice(base).some(taken)) return "sealed-void-pinned";
  const relies = chains.standard.some((entry) => entry.set.tier === "standard" && entry.set.strict_epoch > base && taken(entry));
  return set.tier === "strict" && relies ? "sealed-void-pinned" : null;
}

/**
 * Checks `signed` as the next epoch of its chain and stores it. The signature check awaits `ssh-keygen`, so another
 * submission may store an epoch or a confirmation meanwhile: the insert rereads the heads and, for a rebase, what it
 * voids in one write transaction and answers `sealed-epoch-not-next` or `sealed-void-pinned` without writing. Without
 * that a standard epoch checked against strict N could land after strict N+1 with a `strict_epoch` and a signer that
 * N+1 had replaced, and a rebase could void an epoch confirmed meanwhile.
 */
export async function submitEpoch(input: { db: Db; ctx: SealedContext; scopeTier: Tier; signed: SignedBytes; now: Date }): Promise<{ ok: true; stored: StoredEpoch } | Failure<ChainStoreCode>> {
  const { db, ctx, signed } = input;
  const parsed = parseSignedStatement("groundnote-sealed-set", signed.bytes);
  if (!parsed.ok) return parsed;
  const tier = parsed.statement.tier;
  if (!tierAllows(input.scopeTier, tier)) return failure("sealed-chain-not-for-tier");
  const checked = heads(db);
  if (parsed.statement.epoch !== checked[tier] + 1) return failure("sealed-epoch-not-next");
  const verified = await verifyNextEpoch(ctx, storedChains(db, parsed.statement), signed);
  if (!verified.ok) return verified;
  const { epoch } = verified;
  const decision = pinDecision(epoch, null, { personConfirmed: false });
  if (decision.action === "refuse") return failure(decision.code);
  const refused = db
    .transaction((): ChainStoreCode | null => {
      if (!sameHeads(tier, checked, heads(db))) return "sealed-epoch-not-next";
      const voids = voidRefusal(db, epoch.set, epoch.setSha256);
      if (voids !== null) return voids;
      db.prepare("INSERT INTO sealed_recipient_set (tier, epoch, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        tier,
        epoch.set.epoch,
        epoch.text,
        signed.signature,
        epoch.signer.fingerprint,
        input.now.toISOString(),
      );
      return null;
    })
    .immediate();
  if (refused !== null) return failure(refused);
  return { ok: true, stored: { tier, epoch: epoch.set.epoch, signerFingerprint: epoch.signer.fingerprint, signerRole: epoch.signer.role } };
}

export type PinConfirmStoreCode = EpochCode | PinConfirmCode | "sealed-epoch-unknown" | "sealed-epoch-voided" | "sealed-pin-confirm-time" | "sealed-pin-confirm-exists";

/** A rebase voided the stored epoch or, for standard, the strict epoch it was checked against (D423). */
function voided(chains: Chains, entry: Entry): boolean {
  if (entry.voidedBy !== null) return true;
  return entry.set.tier === "standard" && chains.strict[entry.set.strict_epoch - 1]?.voidedBy !== null;
}

/**
 * Stores an interactive holder's `SealedPinConfirm` for a stored epoch that counts (D423), the only writer of
 * `sealed_pin_confirm`: the epoch is checked again against the epoch it builds on, the confirmation by `verifyPinConfirm`
 * (at a bootstrap by the epoch's own interactive holder). A standard epoch whose `strict_epoch` a rebase voided takes no
 * confirmation either. The insert rechecks in one write transaction that no rebase voided the epoch or its strict epoch
 * while the signatures were checked (`sealed-epoch-voided`).
 */
export async function submitPinConfirm(input: { db: Db; ctx: SealedContext; tier: Tier; epoch: number; signed: SignedBytes; now: Date }): Promise<{ ok: true; stored: { tier: Tier; epoch: number; holder: string } } | Failure<PinConfirmStoreCode>> {
  const { db, ctx, tier } = input;
  const chains = readChains(db);
  const target = chains[tier][input.epoch - 1];
  if (target === undefined) return failure("sealed-epoch-unknown");
  if (voided(chains, target)) return failure("sealed-epoch-voided");
  const { set } = target;
  const pinned = pinnedChains(chains[tier][baseOf(set) - 1], set.tier === "standard" ? chains.strict[set.strict_epoch - 1] : undefined);
  const epoch = await verifyNextEpoch(ctx, pinned, { bytes: Buffer.from(target.row.statement, "utf8"), signature: target.row.signature });
  if (!epoch.ok) return epoch;
  const confirm = await verifyPinConfirm(ctx, epoch.epoch, input.signed);
  if (!confirm.ok) return confirm;
  const statement = parseSignedStatement("groundnote-sealed-pin", input.signed.bytes);
  if (!statement.ok) return statement;
  const at = Date.parse(statement.statement.at);
  // The same 5 minutes as trigger `sealed_pin_confirm_time` (0041), which cannot import the constant.
  if (at < Date.parse(set.created_at) || at > input.now.getTime() + FUTURE_SKEW_MS) return failure("sealed-pin-confirm-time");
  const { holder, setSha256 } = confirm.confirm;
  const refused = db
    .transaction((): PinConfirmStoreCode | null => {
      const now = readChains(db);
      const entry = now[tier][input.epoch - 1];
      if (entry === undefined || voided(now, entry)) return "sealed-epoch-voided";
      if (db.prepare("SELECT 1 FROM sealed_pin_confirm WHERE tier = ? AND epoch = ? AND holder_id = ?").get(tier, input.epoch, holder) !== undefined) return "sealed-pin-confirm-exists";
      db.prepare("INSERT INTO sealed_pin_confirm (tier, epoch, holder_id, set_sha256, statement, signature, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        tier,
        input.epoch,
        holder,
        setSha256,
        statement.text,
        input.signed.signature,
        input.now.toISOString(),
      );
      return null;
    })
    .immediate();
  if (refused !== null) return failure(refused);
  return { ok: true, stored: { tier, epoch: input.epoch, holder } };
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
    /** Strict only; without it the signers of the stored strict epoch it builds on, which an online signer may not change anyway. */
    signers: z.array(SealedSignerSchema).min(2).optional(),
    /** A rebase on this epoch of the chain (D423): it voids every stored epoch after it. */
    rebase: z.number().int().min(0).optional(),
  })
  .strict();
export type DraftRequest = z.infer<typeof DraftRequest>;

export type DraftCode = "sealed-chain-not-for-tier" | "sealed-chain-unpinned" | "sealed-signers-missing" | "sealed-signers-on-standard" | "sealed-statement-invalid" | "sealed-rebase-base-invalid";

/** The `supersedes` of a rebase on `base`: only an epoch that counts, with at least one stored epoch after it. */
function rebaseOn(chain: readonly Entry[], base: number): { ok: true; supersedes: Supersedes; set: RecipientSet | undefined } | Failure<"sealed-rebase-base-invalid"> {
  const entry = chain[base - 1];
  if (base >= chain.length || (entry !== undefined && entry.voidedBy !== null)) return failure("sealed-rebase-base-invalid");
  return { ok: true, supersedes: { base, base_sha256: entry?.sha256 ?? null, voided: chain.slice(base).map((voided) => voided.sha256) }, set: entry?.set };
}

/**
 * The next epoch of a chain as canonical text for a signer to sign; writes nothing. `kind_floors` are the kinds with
 * `min_tier: strict`, so the config and the signed chain agree when the epoch is signed. With `rebase` it builds on that
 * epoch and lists every stored epoch after it as voided (D423).
 */
export function draftEpoch(input: { db: Db; ctx: SealedContext; config: SealedConfig; scopeTier: Tier; request: DraftRequest; now: Date }): { ok: true; tier: Tier; epoch: number; text: string } | Failure<DraftCode> {
  const { request } = input;
  if (!tierAllows(input.scopeTier, request.tier)) return failure("sealed-chain-not-for-tier");
  const chains = readChains(input.db);
  const chain = chains[request.tier];
  let base = chain.at(-1)?.set;
  let rebase = {};
  if (request.rebase !== undefined) {
    const on = rebaseOn(chain, request.rebase);
    if (!on.ok) return on;
    base = on.set;
    rebase = { supersedes: on.supersedes };
  }
  const recipients = request.recipients.map((recipient) => ({ ...recipient, fingerprint: recipientFingerprint(recipient.recipient) }));
  const head = { v: 1, instance: input.ctx.instance, scope: input.ctx.scope, recipients, created_at: input.now.toISOString(), epoch: chain.length + 1, ...rebase };
  let set: unknown;
  if (request.tier === "strict") {
    const signers = request.signers ?? (base?.tier === "strict" ? base.signers : undefined);
    if (signers === undefined) return failure("sealed-signers-missing");
    const floors = Object.entries(input.config.kinds).filter(([, kind]) => kind.min_tier === "strict").map(([name]) => [name, "strict"] as const);
    set = { ...head, tier: "strict", signers, kind_floors: Object.fromEntries(floors) };
  } else {
    if (request.signers !== undefined) return failure("sealed-signers-on-standard");
    const strict = chains.strict.at(-1)?.set;
    if (strict === undefined) return failure("sealed-chain-unpinned");
    set = { ...head, tier: "standard", strict_epoch: strict.epoch };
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

/** A stored `SealedPinConfirm` as signed. */
export interface ConfirmOut {
  holder: string;
  statement: string;
  signature: string;
  received_at: string;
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
  /** The rebase that voided this epoch (D423); null while it counts. */
  voided_by: number | null;
  signers: { before: SignerOut[]; after: SignerOut[] };
  recipients: { before: RecipientOut[]; after: RecipientOut[] };
  confirmations: ConfirmOut[];
}

function signerOut(signer: SealedSigner): SignerOut {
  return { role: signer.role, ssh_fingerprint: sshFingerprint(signer.key), key: signer.key };
}

function recipientOut(set: RecipientSet | undefined): RecipientOut[] {
  return (set?.recipients ?? []).map((r) => ({ holder: r.holder, kind: r.kind, recipient: r.recipient, fingerprint: r.fingerprint }));
}

function confirmationsOf(db: Db, entry: Entry): ConfirmOut[] {
  return db
    .prepare("SELECT holder_id AS holder, statement, signature, received_at FROM sealed_pin_confirm WHERE tier = ? AND epoch = ? ORDER BY holder_id")
    .all(entry.set.tier, entry.set.epoch) as ConfirmOut[];
}

/**
 * Every stored epoch, strict first, with old and new signers (role and `SshFingerprint`) and old and new recipients
 * (holder, kind, fingerprint) against the epoch it builds on (for a rebase its `base`); for a standard epoch the old
 * signers are those of the strict epoch its predecessor was checked against (none without one), the new ones those it
 * was checked against (`signerView`). Voided epochs stay listed with `voided_by`.
 */
export function listEpochs(db: Db): EpochOut[] {
  const chains = readChains(db);
  return [...chains.strict, ...chains.standard].map((entry) => {
    const { row, set } = entry;
    const previous = chains[set.tier][baseOf(set) - 1]?.set;
    const against = checkedAgainst(entry, chains);
    const previousStrict = previous?.tier === "standard" ? chains.strict[previous.strict_epoch - 1]?.set : previous;
    const before = previousStrict?.tier === "strict" ? previousStrict.signers : [];
    const after = set.tier === "strict" ? set.signers : against;
    return {
      tier: row.tier,
      epoch: row.epoch,
      statement: row.statement,
      signature: row.signature,
      signer_fingerprint: row.signer_fingerprint,
      signer_role: signerRole(entry, against),
      received_at: row.received_at,
      voided_by: entry.voidedBy,
      signers: { before: before.map(signerOut), after: after.map(signerOut) },
      recipients: { before: recipientOut(previous), after: recipientOut(set) },
      confirmations: confirmationsOf(db, entry),
    };
  });
}

function statementOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Every key a stored chain shows in public, as base64 key blobs: the signers' keys and each holder's `signing_key`.
 * An `auth_key` among them would authenticate whoever read the chain, so neither enrollment nor the channel takes one.
 * Kept beside the chain store, not in `channel.ts`, so the holder (16.14 4d-2) reads the message form without the store.
 */
export function chainKeys(epochs: readonly EpochOut[]): Set<string> {
  const keys = new Set<string>();
  for (const epoch of epochs) {
    for (const signer of epoch.signers.after) keys.add(sshKeyBlob(signer.key).toString("base64"));
    const set = RecipientSetSchema.safeParse(statementOf(epoch.statement));
    if (!set.success) continue;
    if (set.data.tier === "strict") for (const signer of set.data.signers) keys.add(sshKeyBlob(signer.key).toString("base64"));
    for (const recipient of set.data.recipients) if ("signing_key" in recipient) keys.add(sshKeyBlob(recipient.signing_key).toString("base64"));
  }
  return keys;
}
