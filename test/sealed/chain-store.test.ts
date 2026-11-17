import { beforeAll, describe, expect, it } from "vitest";
import type { SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import type { SealedContext } from "../../src/sealed/chain.js";
import { draftEpoch, listEpochs, submitEpoch, type DraftRequest } from "../../src/sealed/chain-store.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import type { Recipient, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";
import { emptyScope } from "../support/redaction.js";
import { recipientSet, sealedInsert } from "../support/sealed.js";

// The single writer of sealed_recipient_set (D421). Keys are made by ssh-keygen in a tmpdir; every value is invented.

const SET = "groundnote-sealed-set";
const ctx: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
const AT = "2026-11-10T10:00:00Z";
const NOW = new Date("2026-11-10T10:01:00Z");
const CONFIG: SealedConfig = { scopes: { acme: { tier: "strict", detection: "off" } }, kinds: { "tax-id": { form: "value", min_tier: "strict" }, "date-of-birth": { form: "value" } }, subject_types: ["person", "organisation"], max_document_bytes: 20_971_520, purposes: {}, release: { operation_max_days: 7, auto_wait_s: 20, delivery_ttl_s: 30 } };

let online: SshTestKey;
let recovery: SshTestKey;
let outsider: SshTestKey;
let interactive: Recipient;
let alwaysOn: Recipient;
let recoveryHolder: Recipient;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  outsider = sshKey("ed25519");
  interactive = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey);
  alwaysOn = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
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

function standardSet(epoch: number): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch, strict_epoch: 1, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder] };
}

/** A recipient as a draft names it: without the fingerprint, which the host computes. */
function draftOf(r: Recipient): DraftRequest["recipients"][number] {
  if (r.kind === "recovery") return { holder: r.holder, kind: r.kind, recipient: r.recipient };
  return { holder: r.holder, kind: r.kind, recipient: r.recipient, signing_key: r.signing_key };
}

const count = (db: Db): number => (db.prepare("SELECT count(*) AS n FROM sealed_recipient_set").get() as { n: number }).n;

async function withEpoch1(): Promise<Db> {
  const db = emptyScope();
  const stored = await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, strictSet(1)), now: NOW });
  expect(stored).toMatchObject({ ok: true, stored: { tier: "strict", epoch: 1, signerRole: "online" } });
  return db;
}

describe("submitEpoch", () => {
  it("stores a self-signed strict epoch 1 with its signer's fingerprint and the canonical text", async () => {
    const db = await withEpoch1();
    const row = db.prepare("SELECT tier, epoch, statement, signer_fingerprint, received_at FROM sealed_recipient_set").get() as Record<string, unknown>;
    expect(row).toMatchObject({ tier: "strict", epoch: 1, signer_fingerprint: sshFingerprint(online.publicKey), received_at: NOW.toISOString() });
    expect(row.statement).toBe(Buffer.from(signStatement(online, SET, strictSet(1)).bytes).toString("utf8"));
  });

  it("stores nothing for epoch 3 after 1", async () => {
    const db = await withEpoch1();
    const result = await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, strictSet(3)), now: NOW });
    expect(result).toEqual({ ok: false, code: "sealed-epoch-not-next" });
    expect(count(db)).toBe(1);
  });

  it("stores nothing that a non-signer signed, neither as epoch 2 nor as epoch 1", async () => {
    const db = await withEpoch1();
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(outsider, SET, strictSet(2)), now: NOW })).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(count(db)).toBe(1);
    const fresh = emptyScope();
    expect(await submitEpoch({ db: fresh, ctx, scopeTier: "strict", signed: signStatement(outsider, SET, strictSet(1)), now: NOW })).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(count(fresh)).toBe(0);
  });

  it("leaves a direct insert with a gap to the trigger", async () => {
    const db = await withEpoch1();
    expect(() => {
      sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 3));
    }).toThrow("sealed-epoch-gap");
  });

  it("refuses a standard chain for a scope of tier strict and stores it for tier standard", async () => {
    const db = await withEpoch1();
    const signed = signStatement(online, SET, standardSet(1));
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed, now: NOW })).toEqual({ ok: false, code: "sealed-chain-not-for-tier" });
    expect(count(db)).toBe(1);
    expect(await submitEpoch({ db, ctx, scopeTier: "standard", signed, now: NOW })).toMatchObject({ ok: true, stored: { tier: "standard", epoch: 1 } });
  });

  it("refuses an epoch no holder would pin: an online signer changing the signers", async () => {
    const db = await withEpoch1();
    const changed = strictSet(2, { signers: [{ key: online.publicKey, role: "online" }, { key: outsider.publicKey, role: "recovery" }] });
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, changed), now: NOW })).toEqual({ ok: false, code: "sealed-signer-change-needs-recovery" });
    expect(count(db)).toBe(1);
  });

  it("refuses an epoch no holder would pin: an online signer removing an interactive holder", async () => {
    const db = emptyScope();
    const second = recipientEntry("interactive", tagRecipient(), sshKey("ed25519").publicKey);
    const both = strictSet(1, { recipients: [interactive, second, recoveryHolder] });
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, both), now: NOW })).toMatchObject({ ok: true });
    const removed = strictSet(2, { recipients: [interactive, recoveryHolder] });
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, removed), now: NOW })).toEqual({ ok: false, code: "sealed-interactive-removal-needs-recovery" });
    expect(count(db)).toBe(1);
  });

  it("refuses an epoch of another instance or scope", async () => {
    const db = emptyScope();
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, strictSet(1, { scope: "beta" })), now: NOW })).toEqual({ ok: false, code: "sealed-wrong-scope" });
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, strictSet(1, { instance: "other" })), now: NOW })).toEqual({ ok: false, code: "sealed-wrong-instance" });
    expect(count(db)).toBe(0);
  });
});

describe("draftEpoch and listEpochs", () => {
  const request = (): DraftRequest => ({ tier: "strict", recipients: [interactive, recoveryHolder].map(draftOf) });

  it("the scope file keeps no row whose tier or epoch differs from its signed statement (0040), so the store reads none", async () => {
    const db = await withEpoch1();
    const stored = db.prepare("SELECT statement, signature, signer_fingerprint, received_at FROM sealed_recipient_set").get() as Record<string, string>;
    for (const row of [{ tier: "standard", epoch: 1 }, { tier: "strict", epoch: 2 }]) {
      expect(() => {
        sealedInsert(db, "sealed_recipient_set", { ...row, ...stored });
      }, JSON.stringify(row)).toThrow(/CHECK constraint failed: json_extract\(statement, '\$\.tier'\) IS tier/);
    }
  });

  it("drafts the next strict epoch with the stored signers and the configured floors; signed, it is stored", async () => {
    const db = await withEpoch1();
    const draft = draftEpoch({ db, ctx, config: CONFIG, scopeTier: "strict", request: request(), now: NOW });
    if (!draft.ok) throw new Error(draft.code);
    expect(draft.epoch).toBe(2);
    const set = JSON.parse(draft.text) as StrictRecipientSet;
    expect(set.kind_floors).toEqual({ "tax-id": "strict" });
    expect(set.signers).toEqual(strictSet(1).signers);
    expect(count(db)).toBe(1);
    const signed = signStatement(recovery, SET, set);
    expect(Buffer.from(signed.bytes).toString("utf8")).toBe(draft.text);
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed, now: NOW })).toMatchObject({ ok: true, stored: { epoch: 2, signerRole: "recovery" } });
  });

  it("drafts no standard epoch for a scope of tier strict and none without a strict epoch", () => {
    const db = emptyScope();
    const recipients = [interactive, alwaysOn, recoveryHolder].map(draftOf);
    expect(draftEpoch({ db, ctx, config: CONFIG, scopeTier: "strict", request: { tier: "standard", recipients }, now: NOW })).toEqual({ ok: false, code: "sealed-chain-not-for-tier" });
    expect(draftEpoch({ db, ctx, config: CONFIG, scopeTier: "standard", request: { tier: "standard", recipients }, now: NOW })).toEqual({ ok: false, code: "sealed-chain-unpinned" });
    expect(draftEpoch({ db, ctx, config: CONFIG, scopeTier: "strict", request: request(), now: NOW })).toEqual({ ok: false, code: "sealed-signers-missing" });
  });

  it("lists old and new signers with role and SSH fingerprint, and old and new recipients", async () => {
    const db = await withEpoch1();
    await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(recovery, SET, strictSet(2, { recipients: [interactive, recoveryHolder] })), now: NOW });
    const [first, second] = listEpochs(db);
    const fingerprints = [
      { role: "online", ssh_fingerprint: sshFingerprint(online.publicKey), key: online.publicKey },
      { role: "recovery", ssh_fingerprint: sshFingerprint(recovery.publicKey), key: recovery.publicKey },
    ];
    expect(first).toMatchObject({ tier: "strict", epoch: 1, signer_role: "online", signers: { before: [], after: fingerprints }, recipients: { before: [] } });
    expect(second).toMatchObject({ epoch: 2, signer_role: "recovery", signer_fingerprint: sshFingerprint(recovery.publicKey), signers: { before: fingerprints, after: fingerprints } });
    expect(second?.recipients.before.map((r) => r.fingerprint)).toEqual([interactive.fingerprint, recoveryHolder.fingerprint]);
  });
});
