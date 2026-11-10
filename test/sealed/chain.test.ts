import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AGE_HEADER, encryptFile } from "../../src/keys/age.js";
import type { PinnedChains, PinnedEpoch, SealedContext, SignedBytes, VerifiedEpoch } from "../../src/sealed/chain.js";
import { blobTierAllowed, canonicalJson, epochSha256,chainFor, parseSignedStatement, pinDecision, recipientFingerprint, signerChanges, signerView, verifyNextEpoch, verifyPinConfirm, verifyScopeStatement } from "../../src/sealed/chain.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import type { Recipient, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";

const SET = "groundnote-sealed-set";
const ctx: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
const AT = "2026-11-10T10:00:00Z";

let online: SshTestKey;
let recovery: SshTestKey;
let newSigner: SshTestKey;
let outsider: SshTestKey;
let interactiveKey: SshTestKey;
let alwaysOnKey: SshTestKey;
let interactive: Extract<Recipient, { kind: "interactive" }>;
let interactive2: Recipient;
let alwaysOn: Recipient;
let recoveryHolder: Recipient;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  newSigner = sshKey("ed25519");
  outsider = sshKey("ed25519");
  interactiveKey = sshKey("ecdsa");
  alwaysOnKey = sshKey("ed25519");
  interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey);
  interactive2 = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey);
  alwaysOn = recipientEntry("always-on", tagRecipient(), alwaysOnKey.publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

function strictSet(epoch: number, change: Partial<StrictRecipientSet> = {}): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: AT,
    recipients: [interactive, recoveryHolder],
    signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }],
    kind_floors: { "tax-id": "strict" },
    ...change,
  };
}

function standardSet(epoch: number, change: Partial<StandardRecipientSet> = {}): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch, strict_epoch: 1, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder], ...change };
}

async function verified(pinned: PinnedChains, signed: SignedBytes): Promise<VerifiedEpoch> {
  const result = await verifyNextEpoch(ctx, pinned, signed);
  if (!result.ok) throw new Error(result.code);
  return result.epoch;
}

async function code(pinned: PinnedChains, signed: SignedBytes): Promise<string | null> {
  const result = await verifyNextEpoch(ctx, pinned, signed);
  return result.ok ? null : result.code;
}

const pin = <S extends StrictRecipientSet | StandardRecipientSet>(set: S): PinnedEpoch<S> => ({ set, sha256: epochSha256(canonicalJson(set)) });
const pinnedStrict = (): PinnedChains => ({ strict: pin(strictSet(1)) });

describe("sealed chains: verifyNextEpoch", () => {
  it("strict epoch 1 is self-signed by one of its signers and names signer and role", async () => {
    const epoch = await verified({}, signStatement(online, SET, strictSet(1)));
    expect(epoch.bootstrap).toBe(true);
    expect(epoch.signer).toEqual({ fingerprint: sshFingerprint(online.publicKey), role: "online" });
    expect(await code({}, signStatement(outsider, SET, strictSet(1)))).toBe("sealed-not-a-signer");
  });

  it("a later strict epoch needs a signer of the previous one, not one it brings in", async () => {
    const next = strictSet(2, { signers: [{ key: newSigner.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }] });
    expect((await verified(pinnedStrict(), signStatement(online, SET, next))).bootstrap).toBe(false);
    expect(await code(pinnedStrict(), signStatement(newSigner, SET, next))).toBe("sealed-not-a-signer");
  });

  it("refuses a skipped and a repeated epoch", async () => {
    expect(await code(pinnedStrict(), signStatement(online, SET, strictSet(3)))).toBe("sealed-epoch-not-next");
    expect(await code(pinnedStrict(), signStatement(online, SET, strictSet(1)))).toBe("sealed-epoch-not-next");
    expect(await code({}, signStatement(online, SET, strictSet(2)))).toBe("sealed-epoch-not-next");
  });

  it("refuses another namespace, a foreign instance or scope, a flipped byte and a wrong fingerprint", async () => {
    expect(await code(pinnedStrict(), signStatement(online, "groundnote-sealed-confirm", strictSet(2)))).toBe("sealed-signature-invalid");
    expect(await code(pinnedStrict(), signStatement(online, SET, strictSet(2, { instance: "inst-b" })))).toBe("sealed-wrong-instance");
    expect(await code(pinnedStrict(), signStatement(online, SET, strictSet(2, { scope: "other" })))).toBe("sealed-wrong-scope");
    const signed = signStatement(online, SET, strictSet(2));
    const flipped = Buffer.from(canonicalJson(strictSet(2, { created_at: "2026-11-10T10:00:01Z" })), "utf8");
    expect(flipped.length).toBe(signed.bytes.length);
    expect(await code(pinnedStrict(), { bytes: flipped, signature: signed.signature })).toBe("sealed-signature-invalid");
    const lying = strictSet(2, { recipients: [{ ...interactive, fingerprint: "0".repeat(64) }, recoveryHolder] });
    expect(await code(pinnedStrict(), signStatement(online, SET, lying))).toBe("sealed-fingerprint-mismatch");
  });

  it("refuses validly signed bytes that are not canonical: a duplicate key, whitespace, another key order", async () => {
    const text = canonicalJson(strictSet(2));
    const variants = [
      text.replace('"epoch":2', '"epoch":2,"epoch":2'),
      text.replace('"epoch":2', '"epoch": 2'),
      `${text}\n`,
      JSON.stringify(strictSet(2)),
      text.replace('"epoch":2', '"epoch":2.0'),
      text.replace('"epoch":2', '"epoch":2e0'),
    ];
    for (const variant of variants) {
      expect(variant).not.toBe(text);
      const bytes = Buffer.from(variant, "utf8");
      expect(await code(pinnedStrict(), { bytes, signature: sshSign(online, SET, bytes) })).toBe("sealed-statement-not-canonical");
    }
    expect(parseSignedStatement(SET, Buffer.from(text, "utf8")).ok).toBe(true);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
    const invalidUtf8 = Buffer.from(text.replace('"acme"', '"acm\u00e9"'), "latin1");
    for (const bytes of [bom, invalidUtf8]) {
      expect(await code(pinnedStrict(), { bytes, signature: sshSign(online, SET, bytes) })).toBe("sealed-statement-not-canonical");
    }
  });

  it("refuses deeply nested bytes as not canonical instead of overflowing the stack", () => {
    for (const depth of [9, 20_000]) {
      const text = `${"[".repeat(depth)}${"]".repeat(depth)}`;
      expect(parseSignedStatement(SET, Buffer.from(text, "utf8")), String(depth)).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
    }
    const nested = canonicalJson({ ...strictSet(2), kind_floors: { "tax-id": [[[[[[[["strict"]]]]]]]] } });
    expect(parseSignedStatement(SET, Buffer.from(nested, "utf8"))).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
  });

  it("a standard epoch verifies only against the pinned strict epoch's signers", async () => {
    expect(await code({}, signStatement(online, SET, standardSet(1)))).toBe("sealed-chain-unpinned");
    expect(await code(pinnedStrict(), signStatement(alwaysOnKey, SET, standardSet(1)))).toBe("sealed-not-a-signer");
    expect(await code(pinnedStrict(), signStatement(online, SET, standardSet(1, { strict_epoch: 2 })))).toBe("sealed-strict-epoch-mismatch");
    const epoch = await verified(pinnedStrict(), signStatement(online, SET, standardSet(1)));
    expect(epoch.bootstrap).toBe(false);
    expect(epoch.confirmers.tier).toBe("strict");
    expect(await code({ ...pinnedStrict(), standard: pin(standardSet(1)) }, signStatement(online, SET, standardSet(1)))).toBe("sealed-epoch-not-next");
  });
});

describe("sealed chains: scope and holder statements", () => {
  const confirm = { v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: "c".repeat(64), subject: { type: "unresolved" }, at: AT };

  it("a confirm counts from a strict signer only, never from a holder key of the standard chain", async () => {
    const ok = await verifyScopeStatement(ctx, strictSet(1), "groundnote-sealed-confirm", signStatement(online, "groundnote-sealed-confirm", confirm));
    expect(ok.ok && ok.signer.role).toBe("online");
    const holder = await verifyScopeStatement(ctx, strictSet(1), "groundnote-sealed-confirm", signStatement(alwaysOnKey, "groundnote-sealed-confirm", confirm));
    expect(holder).toEqual({ ok: false, code: "sealed-not-a-signer" });
  });

  it("verifyPinConfirm takes only the interactive holder's own key over the same set hash", async () => {
    const epoch = await verified(pinnedStrict(), signStatement(online, SET, strictSet(2)));
    const pin = { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 2, set_sha256: epoch.setSha256, holder: interactive.holder, at: AT };
    expect((await verifyPinConfirm(ctx, epoch, signStatement(interactiveKey, "groundnote-sealed-pin", pin))).ok).toBe(true);
    expect(await verifyPinConfirm(ctx, epoch, signStatement(alwaysOnKey, "groundnote-sealed-pin", pin))).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(await verifyPinConfirm(ctx, epoch, signStatement(interactiveKey, "groundnote-sealed-pin", { ...pin, set_sha256: "d".repeat(64) }))).toEqual({ ok: false, code: "sealed-pin-confirm-mismatch" });
    expect(await verifyPinConfirm(ctx, epoch, signStatement(interactiveKey, "groundnote-sealed-pin", { ...pin, holder: recoveryHolder.holder }))).toEqual({ ok: false, code: "sealed-pin-confirm-not-interactive" });
  });
});

describe("sealed chains: signerView (D424)", () => {
  it("a standard epoch shows before the signers of the strict epoch its predecessor was checked against", async () => {
    const two = strictSet(2, { signers: [{ key: online.publicKey, role: "online" }, { key: newSigner.publicKey, role: "recovery" }] });
    const pinned: PinnedChains = { strict: pin(two), standard: pin(standardSet(1)) };
    const epoch = await verified(pinned, signStatement(online, SET, standardSet(2, { strict_epoch: 2 })));
    const strictAt = (n: number): StrictRecipientSet | undefined => [strictSet(1), two].find((set) => set.epoch === n);
    expect(signerView(epoch, strictAt)).toEqual({ before: strictSet(1).signers, after: two.signers });
    const first = await verified(pinnedStrict(), signStatement(online, SET, standardSet(1)));
    expect(signerView(first, strictAt)).toEqual({ before: [], after: strictSet(1).signers });
  });
});

describe("sealed chains: pinDecision", () => {
  it("strict epoch 1 is pinned only after a person compared the fingerprints", async () => {
    const epoch = await verified({}, signStatement(online, SET, strictSet(1)));
    expect(pinDecision(epoch, alwaysOn.holder, { personConfirmed: false })).toEqual({ action: "ask-person", ground: "first-use" });
    expect(signerView(epoch, () => undefined)).toEqual({ before: [], after: strictSet(1).signers });
    expect(pinDecision(epoch, null, { personConfirmed: true })).toEqual({ action: "pin", ground: "first-use-confirmed" });
  });

  it("an online signer's epoch waits for the interactive holder's confirmation", async () => {
    const epoch = await verified(pinnedStrict(), signStatement(online, SET, strictSet(2, { recipients: [interactive, interactive2, recoveryHolder] })));
    expect(pinDecision(epoch, alwaysOn.holder, { personConfirmed: true })).toEqual({ action: "wait-for-confirm" });
    expect(pinDecision(epoch, interactive2.holder, { personConfirmed: true })).toEqual({ action: "wait-for-confirm" });
    expect(pinDecision(epoch, interactive.holder, { personConfirmed: false })).toEqual({ action: "ask-person", ground: "interactive-window" });
    expect(signerView(epoch, () => undefined)).toEqual({ before: strictSet(1).signers, after: strictSet(1).signers });
    expect(pinDecision(epoch, interactive.holder, { personConfirmed: true })).toEqual({ action: "pin", ground: "person-confirmed-here" });
    const pin = { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 2, set_sha256: epoch.setSha256, holder: interactive.holder, at: AT };
    const confirmed = await verifyPinConfirm(ctx, epoch, signStatement(interactiveKey, "groundnote-sealed-pin", pin));
    if (!confirmed.ok) throw new Error(confirmed.code);
    expect(pinDecision(epoch, alwaysOn.holder, { personConfirmed: false, confirm: confirmed.confirm })).toEqual({ action: "pin", ground: "holder-confirmed" });
  });

  it("a confirmation of another epoch does not count", async () => {
    const two = await verified(pinnedStrict(), signStatement(online, SET, strictSet(2)));
    const pin = { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 2, set_sha256: two.setSha256, holder: interactive.holder, at: AT };
    const confirmed = await verifyPinConfirm(ctx, two, signStatement(interactiveKey, "groundnote-sealed-pin", pin));
    if (!confirmed.ok) throw new Error(confirmed.code);
    const other = await verified(pinnedStrict(), signStatement(online, SET, strictSet(2, { created_at: "2026-11-10T11:00:00Z" })));
    expect(pinDecision(other, alwaysOn.holder, { personConfirmed: false, confirm: confirmed.confirm })).toEqual({ action: "wait-for-confirm" });
  });

  it("removing the interactive holder needs the recovery signer, whose epochs pin without a confirmation", async () => {
    const replaced = strictSet(2, { recipients: [interactive2, recoveryHolder] });
    const byOnline = await verified(pinnedStrict(), signStatement(online, SET, replaced));
    expect(pinDecision(byOnline, alwaysOn.holder, { personConfirmed: true })).toEqual({ action: "refuse", code: "sealed-interactive-removal-needs-recovery" });
    const rotated = strictSet(2, { recipients: [{ ...interactive, signing_key: outsider.publicKey }, recoveryHolder] });
    expect(pinDecision(await verified(pinnedStrict(), signStatement(online, SET, rotated)), interactive.holder, { personConfirmed: true }).action).toBe("refuse");
    const moved = strictSet(2, { recipients: [{ ...interactive, recipient: tagRecipient(), fingerprint: "" }, recoveryHolder] });
    moved.recipients = moved.recipients.map((r) => ({ ...r, fingerprint: recipientFingerprint(r.recipient) }));
    expect(pinDecision(await verified(pinnedStrict(), signStatement(online, SET, moved)), interactive.holder, { personConfirmed: true }).action).toBe("refuse");
    const byRecovery = await verified(pinnedStrict(), signStatement(recovery, SET, replaced));
    expect(byRecovery.signer.role).toBe("recovery");
    expect(pinDecision(byRecovery, alwaysOn.holder, { personConfirmed: false })).toEqual({ action: "pin", ground: "recovery-signer" });
  });

  it("an online signer cannot change the signers: no role swap, no new or dropped key; the recovery signer can", async () => {
    const refused = { action: "refuse", code: "sealed-signer-change-needs-recovery" };
    const swapped = strictSet(2, { signers: [{ key: online.publicKey, role: "recovery" }, { key: recovery.publicKey, role: "online" }] });
    const swap = await verified(pinnedStrict(), signStatement(online, SET, swapped));
    expect(signerChanges(strictSet(1), swap.set).added).toHaveLength(2);
    expect(pinDecision(swap, interactive.holder, { personConfirmed: true })).toEqual(refused);
    const newRecovery = strictSet(2, { signers: [{ key: online.publicKey, role: "online" }, { key: newSigner.publicKey, role: "recovery" }] });
    expect(pinDecision(await verified(pinnedStrict(), signStatement(online, SET, newRecovery)), interactive.holder, { personConfirmed: true })).toEqual(refused);
    for (const role of ["online", "recovery"] as const) {
      const added = strictSet(2, { signers: [...strictSet(1).signers, { key: newSigner.publicKey, role }] });
      expect(pinDecision(await verified(pinnedStrict(), signStatement(online, SET, added)), interactive.holder, { personConfirmed: true })).toEqual(refused);
      expect(pinDecision(await verified(pinnedStrict(), signStatement(recovery, SET, added)), null, { personConfirmed: false }).action).toBe("pin");
    }
    expect(pinDecision(await verified(pinnedStrict(), signStatement(recovery, SET, newRecovery)), alwaysOn.holder, { personConfirmed: false })).toEqual({ action: "pin", ground: "recovery-signer" });
    expect(signerChanges(strictSet(1), strictSet(2))).toEqual({ added: [], removed: [] });
  });

  it("PoC role swap: the swapped online key cannot then replace the interactive holder without a confirmation", async () => {
    const swapped = strictSet(2, { signers: [{ key: online.publicKey, role: "recovery" }, { key: recovery.publicKey, role: "online" }] });
    const swap = await verified(pinnedStrict(), signStatement(online, SET, swapped));
    expect(swap.signer.role).toBe("online");
    for (const holder of [null, alwaysOn.holder, interactive.holder]) {
      expect(pinDecision(swap, holder, { personConfirmed: holder !== null }).action).toBe("refuse");
    }
  });

  it("standard epoch 1 is confirmed by the interactive holder of the pinned strict chain", async () => {
    const epoch = await verified(pinnedStrict(), signStatement(online, SET, standardSet(1)));
    expect(pinDecision(epoch, alwaysOn.holder, { personConfirmed: false })).toEqual({ action: "wait-for-confirm" });
    expect(pinDecision(epoch, interactive.holder, { personConfirmed: true })).toEqual({ action: "pin", ground: "person-confirmed-here" });
  });
});

describe("sealed test recipients", () => {
  it("typage encrypts to the age1tag1 and age1 recipients of the helper", async () => {
    const plain = join(tmpdir(), "plain.txt");
    writeFileSync(plain, "invented");
    for (const [i, recipient] of [interactive.recipient, recoveryHolder.recipient].entries()) {
      // The bech32 data part never holds a "1", so only a tag recipient has a second one.
      expect(recipient).toMatch(i === 0 ? /^age1tag1/ : /^age1[^1]+$/);
      const out = join(tmpdir(), `out-${String(i)}.age`);
      await encryptFile(plain, out, recipient);
      expect(readFileSync(out, "utf8").startsWith(AGE_HEADER)).toBe(true);
    }
  });
});

describe("sealed chains: tiers of blobs", () => {
  it("chainFor is max(scope tier, kind min_tier)", () => {
    expect(chainFor("standard", undefined)).toBe("standard");
    expect(chainFor("standard", "strict")).toBe("strict");
    expect(chainFor("strict", undefined)).toBe("strict");
  });

  it("a standard blob of a kind the strict chain floors is refused, whatever the config says", () => {
    expect(blobTierAllowed(strictSet(1), "tax-id", "standard")).toEqual({ ok: false, code: "sealed-kind-floor" });
    expect(blobTierAllowed(strictSet(1), "tax-id", "strict")).toEqual({ ok: true });
    expect(blobTierAllowed(strictSet(1), "date-of-birth", "standard")).toEqual({ ok: true });
    expect(blobTierAllowed(strictSet(1), "constructor", "standard")).toEqual({ ok: true });
  });
});
