import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type * as Chain from "../../src/sealed/chain.js";
import type { SealedContext, SignedBytes } from "../../src/sealed/chain.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { submitEpoch, submitPinConfirm } from "../../src/sealed/chain-store.js";
import type { Recipient, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";
import { emptyScope } from "../support/redaction.js";

// The heads an epoch was checked against may move while ssh-keygen runs (D421). The first check after `hold` is set
// waits for it after verifying, so another submission is stored in between, in the same order every run.

const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null }));

vi.mock("../../src/sealed/chain.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Chain>();
  return {
    ...actual,
    verifyNextEpoch: async (...args: Parameters<typeof actual.verifyNextEpoch>) => {
      const hold = gate.hold;
      gate.hold = null;
      const result = await actual.verifyNextEpoch(...args);
      if (hold !== null) await hold;
      return result;
    },
  };
});

const SET = "groundnote-sealed-set";
const ctx: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
const AT = "2026-11-10T10:00:00Z";
const NOW = new Date("2026-11-10T10:01:00Z");

let online: SshTestKey;
let online2: SshTestKey;
let recovery: SshTestKey;
let interactiveKey: SshTestKey;
let interactive: Recipient;
let alwaysOn: Recipient;
let recoveryHolder: Recipient;

beforeAll(async () => {
  online = sshKey("ecdsa");
  online2 = sshKey("ed25519");
  recovery = sshKey("ed25519");
  interactiveKey = sshKey("ecdsa");
  interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey);
  alwaysOn = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

function strictSet(epoch: number, onlineKey: string): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: AT,
    recipients: [interactive, recoveryHolder],
    signers: [{ key: onlineKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }],
    kind_floors: {},
  };
}

function standardSet(epoch: number, strictEpoch: number): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch, strict_epoch: strictEpoch, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder] };
}

const rows = (db: Db): string[] => (db.prepare("SELECT tier || ' ' || epoch AS e FROM sealed_recipient_set ORDER BY tier DESC, epoch").all() as { e: string }[]).map((r) => r.e);

describe("submitEpoch while another submission is stored", () => {
  it("refuses a standard epoch checked against strict 1 once strict 2 replaced its signer, and stores nothing", async () => {
    const db = emptyScope();
    const first = await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(online, SET, strictSet(1, online.publicKey)), now: NOW });
    expect(first.ok).toBe(true);

    let release = (): void => undefined;
    gate.hold = new Promise((resolve) => {
      release = resolve;
    });
    const stale = submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(online, SET, standardSet(1, 1)), now: NOW });
    const ceremony = await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(recovery, SET, strictSet(2, online2.publicKey)), now: NOW });
    expect(ceremony).toMatchObject({ ok: true, stored: { tier: "strict", epoch: 2, signerRole: "recovery" } });
    release();

    expect(await stale).toEqual({ ok: false, code: "sealed-epoch-not-next" });
    expect(rows(db)).toEqual(["strict 1", "strict 2"]);
  });

  it("refuses a strict epoch whose number another submission took meanwhile", async () => {
    const db = emptyScope();
    await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, strictSet(1, online.publicKey)), now: NOW });

    let release = (): void => undefined;
    gate.hold = new Promise((resolve) => {
      release = resolve;
    });
    const late = submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, strictSet(2, online.publicKey)), now: NOW });
    const won = await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(recovery, SET, strictSet(2, online2.publicKey)), now: NOW });
    expect(won.ok).toBe(true);
    release();

    expect(await late).toEqual({ ok: false, code: "sealed-epoch-not-next" });
    expect(rows(db)).toEqual(["strict 1", "strict 2"]);
    const signer = (db.prepare("SELECT statement FROM sealed_recipient_set WHERE epoch = 2").get() as { statement: string }).statement;
    expect(signer).toContain(online2.publicKey.split(" ")[1]);
  });
});

describe("pin confirmation and rebase while the other is stored (D423)", () => {
  const stray = (): StrictRecipientSet => ({ ...strictSet(2, online.publicKey), created_at: "2026-11-10T10:00:01Z" });
  const sha = (set: StrictRecipientSet): string => epochSha256(canonicalJson(set));
  const rebase = (): StrictRecipientSet => ({ ...strictSet(3, online.publicKey), supersedes: { base: 1, base_sha256: sha(strictSet(1, online.publicKey)), voided: [sha(stray())] } });
  const confirmOf = (set: StrictRecipientSet): SignedBytes =>
    signStatement(interactiveKey, "groundnote-sealed-pin", { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: set.epoch, set_sha256: sha(set), holder: interactive.holder, at: "2026-11-10T10:00:30Z" });

  async function withStray(): Promise<Db> {
    const db = emptyScope();
    await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, strictSet(1, online.publicKey)), now: NOW });
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(online, SET, stray()), now: NOW })).toMatchObject({ ok: true });
    return db;
  }

  function hold(): () => void {
    let release = (): void => undefined;
    gate.hold = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  it("refuses a confirmation whose epoch a rebase voided while its signatures were checked", async () => {
    const db = await withStray();
    const release = hold();
    const late = submitPinConfirm({ db, ctx, tier: "strict", epoch: 2, signed: confirmOf(stray()), now: NOW });
    expect(await submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(recovery, SET, rebase()), now: NOW })).toMatchObject({ ok: true });
    release();
    expect(await late).toEqual({ ok: false, code: "sealed-epoch-voided" });
    expect(db.prepare("SELECT count(*) AS n FROM sealed_pin_confirm").get()).toEqual({ n: 0 });
  });

  it("refuses a rebase whose voided epoch was confirmed while its signature was checked", async () => {
    const db = await withStray();
    const release = hold();
    const late = submitEpoch({ db, ctx, scopeTier: "strict", signed: signStatement(recovery, SET, rebase()), now: NOW });
    expect(await submitPinConfirm({ db, ctx, tier: "strict", epoch: 2, signed: confirmOf(stray()), now: NOW })).toMatchObject({ ok: true });
    release();
    expect(await late).toEqual({ ok: false, code: "sealed-void-pinned" });
    expect(rows(db)).toEqual(["strict 1", "strict 2"]);
  });
});
