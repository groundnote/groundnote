import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import type { SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import type { PinnedEpoch, SealedContext } from "../../src/sealed/chain.js";
import { canonicalJson, chainFork, effectiveChain, epochSha256, pinDecision, verifyNextEpoch, verifyPinConfirm } from "../../src/sealed/chain.js";
import { draftEpoch, listEpochs, sealingHead, submitEpoch, submitPinConfirm, type DraftRequest } from "../../src/sealed/chain-store.js";
import type { Recipient, RecipientSet as RecipientSetType, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { RecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";
import { emptyScope } from "../support/redaction.js";
import { ageBlob, blob, entry, sealedInsert, sealedVersion } from "../support/sealed.js";

// Rebase of a recipient chain (D423). Keys are made by ssh-keygen in a tmpdir; every value is invented.

const SET = "groundnote-sealed-set";
const PIN = "groundnote-sealed-pin";
const ctx: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
const AT = "2026-11-10T10:00:00Z";
const CONFIRMED_AT = "2026-11-10T10:00:30Z";
const NOW = new Date("2026-11-10T10:01:00Z");
const CONFIG: SealedConfig = { scopes: { acme: { tier: "strict", detection: "off" } }, kinds: {}, subject_types: ["person", "organisation"], max_document_bytes: 20_971_520, purposes: {}, release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 } };

let online: SshTestKey;
let online2: SshTestKey;
let recovery: SshTestKey;
let interactiveKey: SshTestKey;
let interactive: Extract<Recipient, { kind: "interactive" }>;
let alwaysOn: Recipient;
let recoveryHolder: Recipient;
let strangerKey: SshTestKey;
let stranger: Extract<Recipient, { kind: "interactive" }>;

beforeAll(async () => {
  strangerKey = sshKey("ed25519");
  stranger = recipientEntry("interactive", tagRecipient(), strangerKey.publicKey, "h-strange1");
  online = sshKey("ecdsa");
  online2 = sshKey("ed25519");
  recovery = sshKey("ed25519");
  interactiveKey = sshKey("ecdsa");
  interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey);
  alwaysOn = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

const sha = (set: RecipientSetType): string => epochSha256(canonicalJson(set));
const pin = (set: StrictRecipientSet): PinnedEpoch<StrictRecipientSet> => ({ set, sha256: sha(set) });

function strictSet(epoch: number, change: Partial<StrictRecipientSet> = {}): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: AT,
    recipients: [interactive, recoveryHolder],
    signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }],
    kind_floors: {},
    ...change,
  };
}

/** Epoch `voided.length + base + 1`, building on `base` and voiding `voided`. */
function rebase(base: StrictRecipientSet | null, voided: StrictRecipientSet[], change: Partial<StrictRecipientSet> = {}): StrictRecipientSet {
  const at = (base?.epoch ?? 0) + voided.length + 1;
  return strictSet(at, { supersedes: { base: base?.epoch ?? 0, base_sha256: base === null ? null : sha(base), voided: voided.map(sha) }, ...change });
}

function standardSet(epoch: number, strictEpoch: number, change: Partial<StandardRecipientSet> = {}): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder], strict_epoch: strictEpoch, ...change };
}

function confirmOf(set: RecipientSetType, key: SshTestKey = interactiveKey, holder: string = interactive.holder): { bytes: Uint8Array; signature: string } {
  return signStatement(key, PIN, { v: 1, instance: "inst-a", scope: "acme", tier: set.tier, epoch: set.epoch, set_sha256: sha(set), holder, at: CONFIRMED_AT });
}

async function confirmBy(db: Db, set: RecipientSetType, key: SshTestKey, holder: string): Promise<string> {
  const result = await submitPinConfirm({ db, ctx, tier: set.tier, epoch: set.epoch, signed: confirmOf(set, key, holder), now: NOW });
  return result.ok ? "stored" : result.code;
}

async function store(db: Db, key: SshTestKey, set: RecipientSetType): Promise<string> {
  const result = await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(key, SET, set), now: NOW });
  return result.ok ? "stored" : result.code;
}

async function confirm(db: Db, set: RecipientSetType): Promise<string> {
  const result = await submitPinConfirm({ db, ctx, tier: set.tier, epoch: set.epoch, signed: confirmOf(set), now: NOW });
  return result.ok ? "stored" : result.code;
}

/** Strict 1 confirmed by its own interactive holder, strict 2 by the online signer and not confirmed. */
async function withStray(two: StrictRecipientSet = strictSet(2, { created_at: "2026-11-10T10:00:01Z" }), signer: SshTestKey = online): Promise<Db> {
  const db = emptyScope();
  expect(await store(db, online, strictSet(1))).toBe("stored");
  expect(await confirm(db, strictSet(1))).toBe("stored");
  expect(await store(db, signer, two)).toBe("stored");
  return db;
}

const stray = (): StrictRecipientSet => strictSet(2, { created_at: "2026-11-10T10:00:01Z" });

describe("rebase: pure functions", () => {
  it("chainShape: voided counts exactly epoch − base − 1, and base_sha256 is null exactly at base 0", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 14 }), fc.boolean(), (base, count, epoch, nullHash) => {
        const set = strictSet(epoch, { supersedes: { base, base_sha256: nullHash ? null : "a".repeat(64), voided: Array.from({ length: count }, () => "b".repeat(64)) } });
        const valid = count === epoch - base - 1 && nullHash === (base === 0);
        expect(RecipientSet.safeParse(set).success).toBe(valid);
      }),
    );
  });

  it("a fork: another hash under the pinned number, a voided range over the pin, another base hash", async () => {
    const one = strictSet(1);
    const two = stray();
    expect(chainFork(pin(two), strictSet(2), sha(strictSet(2)))).toBe(true);
    expect(chainFork(pin(two), rebase(one, [two, strictSet(3)]), "c".repeat(64))).toBe(true);
    expect(chainFork(pin(one), rebase(strictSet(1, { created_at: "2026-11-10T09:00:00Z" }), [two]), "c".repeat(64))).toBe(true);
    expect(chainFork(pin(one), rebase(one, [two]), "c".repeat(64))).toBe(false);
    const forked = await verifyNextEpoch(ctx, { strict: pin(two) }, signStatement(online, SET, rebase(one, [two])));
    expect(forked).toEqual({ ok: false, code: "sealed-chain-fork" });
  });

  it("a rebase is checked against base: a signer change of the online signer is refused, the recovery signer's pinned at once", async () => {
    const one = strictSet(1);
    const rotated = rebase(one, [stray()], { signers: [{ key: online2.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }] });
    const byOnline = await verifyNextEpoch(ctx, { strict: pin(one) }, signStatement(online, SET, rotated));
    if (!byOnline.ok) throw new Error(byOnline.code);
    expect(byOnline.epoch.previous).toEqual(one);
    expect(pinDecision(byOnline.epoch, interactive.holder, { personConfirmed: true })).toEqual({ action: "refuse", code: "sealed-signer-change-needs-recovery" });
    const byRecovery = await verifyNextEpoch(ctx, { strict: pin(one) }, signStatement(recovery, SET, rotated));
    if (!byRecovery.ok) throw new Error(byRecovery.code);
    expect(pinDecision(byRecovery.epoch, null, { personConfirmed: false })).toEqual({ action: "pin", ground: "recovery-signer" });
  });

  it("base 0 is checked as first use: own signers, a person compares, and its own interactive holder may confirm", async () => {
    const fresh = rebase(null, [strictSet(1), stray()]);
    const result = await verifyNextEpoch(ctx, {}, signStatement(online, SET, fresh));
    if (!result.ok) throw new Error(result.code);
    expect(result.epoch.bootstrap).toBe(true);
    expect(pinDecision(result.epoch, interactive.holder, { personConfirmed: false })).toMatchObject({ action: "ask-person", ground: "first-use" });
    expect((await verifyPinConfirm(ctx, result.epoch, confirmOf(fresh))).ok).toBe(true);
    expect(await verifyNextEpoch(ctx, { strict: pin(strictSet(1)) }, signStatement(online, SET, fresh))).toEqual({ ok: false, code: "sealed-chain-fork" });
  });

  it("effectiveChain marks the voided epochs and refuses another order of hashes", () => {
    const one = strictSet(1);
    const two = stray();
    const three = strictSet(3, { created_at: "2026-11-10T10:00:02Z" });
    const chain = effectiveChain([pin(one), pin(two), pin(three), pin(rebase(one, [two, three]))]);
    expect(chain.ok && chain.epochs.map((e) => e.voidedBy)).toEqual([null, 4, 4, null]);
    expect(effectiveChain([pin(one), pin(two), pin(three), pin(rebase(one, [three, two]))])).toEqual({ ok: false, code: "sealed-void-mismatch" });
  });
});

describe("rebase: host store", () => {
  it("stores an online rebase, but it seals only after a confirmation by an interactive holder of base", async () => {
    const db = await withStray();
    const three = rebase(strictSet(1), [stray()]);
    expect(await store(db, online, three)).toBe("stored");
    expect(sealingHead(db).strict?.set.epoch).toBe(1);
    expect(await confirm(db, stray())).toBe("sealed-epoch-voided");
    expect(await confirm(db, three)).toBe("stored");
    expect(sealingHead(db).strict?.set.epoch).toBe(3);
    const listed = listEpochs(db);
    expect(listed.map((e) => [e.epoch, e.voided_by, e.confirmations.length])).toEqual([[1, null, 1], [2, 3, 0], [3, null, 1]]);
    expect(listed[2]?.recipients.before).toEqual(listed[0]?.recipients.after);
  });

  it("a recovery rebase seals at once", async () => {
    const db = await withStray();
    expect(await store(db, recovery, rebase(strictSet(1), [stray()]))).toBe("stored");
    expect(sealingHead(db).strict?.set.epoch).toBe(3);
  });

  it("refuses an online signer change against base, a wrong base hash and a wrong voided list", async () => {
    const db = await withStray();
    const rotated = rebase(strictSet(1), [stray()], { signers: [{ key: online2.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }] });
    expect(await store(db, online, rotated)).toBe("sealed-signer-change-needs-recovery");
    const wrongBase = rebase(strictSet(1), [stray()]);
    expect(await store(db, online, { ...wrongBase, supersedes: { base: 1, base_sha256: "d".repeat(64), voided: [sha(stray())] } })).toBe("sealed-chain-fork");
    expect(await store(db, online, { ...wrongBase, supersedes: { base: 1, base_sha256: sha(strictSet(1)), voided: ["d".repeat(64)] } })).toBe("sealed-void-mismatch");
    expect(await store(db, online, { ...wrongBase, epoch: 4, supersedes: { base: 2, base_sha256: sha(stray()), voided: ["d".repeat(64)] } })).toBe("sealed-epoch-not-next");
    const counted = await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, { ...wrongBase, supersedes: { base: 0, base_sha256: null, voided: [sha(stray())] } }), now: NOW });
    expect(counted).toEqual({ ok: false, code: "sealed-statement-invalid" });
    expect(listEpochs(db)).toHaveLength(2);
  });

  it("refuses to void an epoch with a confirmation, a recovery signer or a blob", async () => {
    const confirmed = await withStray();
    expect(await confirm(confirmed, stray())).toBe("stored");
    expect(await store(confirmed, recovery, rebase(strictSet(1), [stray()]))).toBe("sealed-void-pinned");

    const byRecovery = await withStray(stray(), recovery);
    expect(await store(byRecovery, recovery, rebase(strictSet(1), [stray()]))).toBe("sealed-void-pinned");

    const sealed = await withStray();
    sealedInsert(sealed, "sealed_entry", entry(1));
    sealedInsert(sealed, "sealed_version", sealedVersion("acme-s0001", 1));
    sealedInsert(sealed, "sealed_blob", blob("acme-s0001", 1, 1, ageBlob("erfundener Wert"), { tier: "strict", epoch: 2 }));
    expect(await store(sealed, recovery, rebase(strictSet(1), [stray()]))).toBe("sealed-void-pinned");
  });

  it("sealingHead never takes an epoch without evidence: strict 1 only after its confirmation, even by the recovery signer", async () => {
    const db = emptyScope();
    expect(await store(db, recovery, strictSet(1))).toBe("stored");
    expect(sealingHead(db)).toEqual({});
    expect(await store(db, online, stray())).toBe("stored");
    expect(sealingHead(db)).toEqual({});
    expect(await confirm(db, strictSet(1))).toBe("stored");
    expect(sealingHead(db).strict?.set.epoch).toBe(1);
  });

  it("drafts a rebase with the stored hashes, and only on an epoch that counts with one after it", async () => {
    const db = await withStray();
    const recipients: DraftRequest["recipients"] = [
      { holder: interactive.holder, kind: "interactive", recipient: interactive.recipient, signing_key: interactive.signing_key },
      { holder: recoveryHolder.holder, kind: "recovery", recipient: recoveryHolder.recipient },
    ];
    const request = { tier: "strict" as const, recipients };
    const draft = draftEpoch({ db, ctx, config: CONFIG, scopeTier: "strict", request: { ...request, rebase: 1 }, now: NOW });
    if (!draft.ok) throw new Error(draft.code);
    expect(JSON.parse(draft.text)).toMatchObject({ epoch: 3, supersedes: { base: 1, base_sha256: sha(strictSet(1)), voided: [sha(stray())] } });
    expect(draftEpoch({ db, ctx, config: CONFIG, scopeTier: "strict", request: { ...request, rebase: 2 }, now: NOW })).toEqual({ ok: false, code: "sealed-rebase-base-invalid" });
  });
});

describe("rebase: evidence across epochs and chains", () => {
  const two = (): StrictRecipientSet => strictSet(2, { created_at: "2026-11-10T10:00:01Z" });

  it("a recovery signer on an unconfirmed bootstrap is no evidence, so base 0 still voids both", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await store(db, recovery, two())).toBe("stored");
    expect(sealingHead(db)).toEqual({});
    expect(await store(db, online, rebase(null, [strictSet(1), two()]))).toBe("stored");
  });

  it("a standard rebase does not void a confirmed standard epoch, even while its strict epoch has no evidence", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    const one = standardSet(1, 1);
    expect(await store(db, online, one)).toBe("stored");
    expect(await confirm(db, one)).toBe("stored");
    expect(sealingHead(db)).toEqual({});
    const again: StandardRecipientSet = { ...standardSet(2, 1), created_at: "2026-11-10T10:00:02Z", supersedes: { base: 0, base_sha256: null, voided: [sha(one)] } };
    expect(await store(db, online, again)).toBe("sealed-void-pinned");
  });

  it("a standard epoch counts only on a strict epoch with evidence, then a recovery signer seals it at once", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await store(db, recovery, standardSet(1, 1))).toBe("stored");
    expect(await confirm(db, standardSet(1, 1))).toBe("stored");
    expect(sealingHead(db)).toEqual({});
    expect(await confirm(db, strictSet(1))).toBe("stored");
    expect(sealingHead(db).standard?.set.epoch).toBe(1);
  });

  /** Strict 1 unconfirmed, standard 1 on it signed by `signer`. */
  async function onBootstrap(signer: SshTestKey): Promise<Db> {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await store(db, signer, standardSet(1, 1))).toBe("stored");
    return db;
  }
  const fresh = (): StrictRecipientSet => rebase(null, [strictSet(1)], { created_at: "2026-11-10T10:00:02Z" });

  it("a strict rebase does not void a strict epoch a confirmed or sealed-to standard epoch builds on, but a recovery-signed one does not hold it", async () => {
    const confirmed = await onBootstrap(online);
    expect(await confirm(confirmed, standardSet(1, 1))).toBe("stored");
    expect(sealingHead(confirmed)).toEqual({});
    expect(await store(confirmed, online, fresh())).toBe("sealed-void-pinned");

    const sealed = await onBootstrap(online);
    sealedInsert(sealed, "sealed_entry", entry(1));
    sealedInsert(sealed, "sealed_version", sealedVersion("acme-s0001", 1));
    sealedInsert(sealed, "sealed_blob", blob("acme-s0001", 1, 1, ageBlob("erfundener Wert"), { tier: "standard", epoch: 1 }));
    expect(await store(sealed, online, fresh())).toBe("sealed-void-pinned");

    expect(await store(await onBootstrap(recovery), online, fresh())).toBe("stored");
  });

  it("a standard epoch on a voided strict epoch takes no confirmation and no blob and never seals", async () => {
    const db = await onBootstrap(online);
    expect(await store(db, online, fresh())).toBe("stored");
    expect(await confirm(db, standardSet(1, 1))).toBe("sealed-epoch-voided");
    sealedInsert(db, "sealed_entry", entry(1));
    sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 1));
    expect(() => {
      sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 1, ageBlob("erfundener Wert"), { tier: "standard", epoch: 1 }));
    }).toThrow(/sealed-epoch-voided/);
    expect(await confirm(db, fresh())).toBe("stored");
    expect(sealingHead(db).strict?.set.epoch).toBe(2);
    expect(sealingHead(db).standard).toBeUndefined();
  });
});

describe("rebase: a confirmation counts only from a confirmer epoch a holder took", () => {
  const at = (second: number): string => `2026-11-10T10:00:0${String(second)}Z`;

  it("strict: a holder brought in by an unconfirmed online epoch neither seals the next one nor blocks the rebase", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await confirm(db, strictSet(1))).toBe("stored");
    const two = strictSet(2, { created_at: at(1), recipients: [interactive, stranger, recoveryHolder] });
    expect(await store(db, online, two)).toBe("stored");
    expect(await confirmBy(db, two, strangerKey, stranger.holder)).toBe("sealed-pin-confirm-not-interactive");
    const three = strictSet(3, { created_at: at(2), recipients: [interactive, stranger, recoveryHolder] });
    expect(await store(db, online, three)).toBe("stored");
    expect(await confirmBy(db, three, strangerKey, stranger.holder)).toBe("stored");
    expect(sealingHead(db).strict?.set.epoch).toBe(1);
    expect(await store(db, recovery, rebase(strictSet(1), [two, three], { created_at: at(3) }))).toBe("stored");
  });

  it("strict: a real holder of a taken ancestor keeps its confirmation across an epoch nobody took", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await confirm(db, strictSet(1))).toBe("stored");
    const two = strictSet(2, { created_at: at(1), recipients: [interactive, stranger, recoveryHolder] });
    expect(await store(db, online, two)).toBe("stored");
    const three = strictSet(3, { created_at: at(2), recipients: [interactive, stranger, recoveryHolder] });
    expect(await store(db, online, three)).toBe("stored");
    expect(await confirm(db, three)).toBe("stored");
    expect(await store(db, recovery, rebase(strictSet(1), [two, three], { created_at: at(3) }))).toBe("sealed-void-pinned");
  });

  it("standard: the same through the standard chain's own predecessor", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await confirm(db, strictSet(1))).toBe("stored");
    const one = standardSet(1, 1);
    expect(await store(db, online, one)).toBe("stored");
    expect(await confirm(db, one)).toBe("stored");
    const recipients = [interactive, alwaysOn, recoveryHolder, stranger];
    const two = standardSet(2, 1, { created_at: at(1), recipients });
    expect(await store(db, online, two)).toBe("stored");
    const three = standardSet(3, 1, { created_at: at(2), recipients });
    expect(await store(db, online, three)).toBe("stored");
    expect(await confirmBy(db, three, strangerKey, stranger.holder)).toBe("stored");
    expect(sealingHead(db).standard?.set.epoch).toBe(1);
    const again = standardSet(4, 1, { created_at: at(3), supersedes: { base: 1, base_sha256: sha(one), voided: [sha(two), sha(three)] } });
    expect(await store(db, recovery, again)).toBe("stored");
    expect(listEpochs(db).filter((e) => e.tier === "standard").map((e) => e.voided_by)).toEqual([null, 4, 4, null]);
  });

  it("a holder only the voided epoch brings in may not confirm the rebase", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await confirm(db, strictSet(1))).toBe("stored");
    const two = strictSet(2, { created_at: at(1), recipients: [interactive, stranger, recoveryHolder] });
    expect(await store(db, online, two)).toBe("stored");
    const three = rebase(strictSet(1), [two], { created_at: at(2), recipients: [interactive, stranger, recoveryHolder] });
    expect(await store(db, online, three)).toBe("stored");
    expect(await confirmBy(db, three, strangerKey, stranger.holder)).toBe("sealed-pin-confirm-not-interactive");
    expect(await confirm(db, three)).toBe("stored");
  });

  it("the removal of an interactive holder is checked against base, not against the voided epoch", async () => {
    const db = emptyScope();
    expect(await store(db, online, strictSet(1))).toBe("stored");
    expect(await confirm(db, strictSet(1))).toBe("stored");
    const two = strictSet(2, { created_at: at(1), recipients: [interactive, stranger, recoveryHolder] });
    expect(await store(db, online, two)).toBe("stored");
    expect(await store(db, online, rebase(strictSet(1), [two], { created_at: at(2), recipients: [stranger, recoveryHolder] }))).toBe("sealed-interactive-removal-needs-recovery");
    expect(await store(db, online, rebase(strictSet(1), [two], { created_at: at(2) }))).toBe("stored");
  });
});
