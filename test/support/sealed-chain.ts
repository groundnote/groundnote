import { expect } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { canonicalJson, epochSha256, type SealedContext } from "../../src/sealed/chain.js";
import { submitEpoch, submitPinConfirm } from "../../src/sealed/chain-store.js";
import type { Recipient, RecipientSet, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";

// Recipient chains of scope `acme` with pin evidence, for tests that seal (architecture.md §16.5, §16.13 3b). Keys are
// made by ssh-keygen and typage in a tmpdir; only the recovery holder's X25519 identity can decrypt. Nothing is real.

const SET = "groundnote-sealed-set";
const PIN = "groundnote-sealed-pin";
const AT = "2026-11-10T10:00:00Z";
const NOW = new Date("2026-11-10T10:01:00Z");
export const CHAIN_CTX: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };

export interface ChainKeys {
  online: SshTestKey;
  recovery: SshTestKey;
  interactiveKey: SshTestKey;
  interactive: Extract<Recipient, { kind: "interactive" }>;
  alwaysOn: Recipient;
  recoveryHolder: Recipient;
  recoveryIdentity: KeyIdentity;
}

export async function chainKeys(): Promise<ChainKeys> {
  const interactiveKey = sshKey("ecdsa");
  const recoveryIdentity = await generateKey();
  return {
    online: sshKey("ecdsa"),
    recovery: sshKey("ed25519"),
    interactiveKey,
    interactive: recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey),
    alwaysOn: recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey),
    recoveryHolder: recipientEntry("recovery", recoveryIdentity.recipient),
    recoveryIdentity,
  };
}

export function strictSet(keys: ChainKeys, epoch: number, floors: Record<string, "strict"> = {}): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: AT, recipients: [keys.interactive, keys.recoveryHolder],
    signers: [{ key: keys.online.publicKey, role: "online" }, { key: keys.recovery.publicKey, role: "recovery" }], kind_floors: floors,
  };
}

export function standardSet(keys: ChainKeys, epoch: number, strictEpoch: number): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch, strict_epoch: strictEpoch, created_at: AT, recipients: [keys.interactive, keys.alwaysOn, keys.recoveryHolder] };
}

/** Stores the epoch, signed by the online signer, and its interactive holder's pin confirmation. */
export async function pinEpoch(db: Db, keys: ChainKeys, set: RecipientSet): Promise<void> {
  const ctx = { ...CHAIN_CTX, scope: set.scope };
  expect((await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(keys.online, SET, set), now: NOW })).ok).toBe(true);
  const confirm = { v: 1, instance: "inst-a", scope: set.scope, tier: set.tier, epoch: set.epoch, set_sha256: epochSha256(canonicalJson(set)), holder: keys.interactive.holder, at: AT };
  const signed = signStatement(keys.interactiveKey, PIN, confirm);
  expect((await submitPinConfirm({ db, ctx, tier: set.tier, epoch: set.epoch, signed, now: NOW })).ok).toBe(true);
}
