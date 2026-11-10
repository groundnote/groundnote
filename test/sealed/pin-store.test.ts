import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { PinnedChains, SealedContext, VerifiedEpoch } from "../../src/sealed/chain.js";
import { verifyNextEpoch } from "../../src/sealed/chain.js";
import { openPinStore } from "../../src/sealed/pin-store.js";
import type { Recipient, StrictRecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// The operator's pin store (D424). Keys by ssh-keygen in a tmpdir; every value is invented.

const ctx: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
let online: SshTestKey;
let recovery: SshTestKey;
let interactive: Recipient;
let recoveryHolder: Recipient;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  interactive = recipientEntry("interactive", tagRecipient(), sshKey("ed25519").publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

function strictSet(epoch: number, created = "2026-11-10T10:00:00Z"): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: created,
    recipients: [interactive, recoveryHolder],
    signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }],
    kind_floors: {},
  };
}

async function verified(pinned: PinnedChains, set: StrictRecipientSet, key: SshTestKey = online): Promise<VerifiedEpoch> {
  const result = await verifyNextEpoch(ctx, pinned, signStatement(key, "groundnote-sealed-set", set));
  if (!result.ok) throw new Error(result.code);
  return result.epoch;
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("pin store", () => {
  it("writes one JSON line per pin, 0600 in 0700 directories, and reads it back", async () => {
    const root = join(tempDir("groundnote-pins-"), "pins");
    const store = openPinStore({ root, instance: "inst-a", scope: "acme", create: true });
    expect([root, join(root, "inst-a"), store.dir].map(mode)).toEqual([0o700, 0o700, 0o700]);
    const one = await verified({}, strictSet(1));
    expect(store.pin(one)).toEqual({ ok: true });
    const two = await verified({ strict: { set: strictSet(1), sha256: one.setSha256 } }, strictSet(2), recovery);
    expect(store.pin(two)).toEqual({ ok: true });
    const file = join(store.dir, "strict.jsonl");
    expect(mode(file)).toBe(0o600);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => Object.keys(line).sort())).toEqual([["epoch", "set", "sha256", "tier"], ["epoch", "set", "sha256", "tier"]]);
    const reopened = openPinStore({ root, instance: "inst-a", scope: "acme", create: false });
    expect(reopened.pinned().strict).toEqual({ set: strictSet(2), sha256: two.setSha256 });
    expect(reopened.history("strict").map((pin) => pin.set.epoch)).toEqual([1, 2]);
    expect(readdirLocks(store.dir)).toEqual([]);
  });

  it("refuses a fork and keeps the pin: another epoch under the pinned number", async () => {
    const root = join(tempDir("groundnote-pins-"), "pins");
    const store = openPinStore({ root, instance: "inst-a", scope: "acme", create: true });
    expect(store.pin(await verified({}, strictSet(1)))).toEqual({ ok: true });
    const before = readFileSync(join(store.dir, "strict.jsonl"), "utf8");
    const other = await verified({}, strictSet(1, "2026-11-10T10:00:05Z"));
    expect(store.pin(other)).toEqual({ ok: false, code: "sealed-chain-fork" });
    expect(readFileSync(join(store.dir, "strict.jsonl"), "utf8")).toBe(before);
  });

  it("refuses a pin file or directory open to group or others", async () => {
    const root = join(tempDir("groundnote-pins-"), "pins");
    const store = openPinStore({ root, instance: "inst-a", scope: "acme", create: true });
    store.pin(await verified({}, strictSet(1)));
    chmodSync(join(store.dir, "strict.jsonl"), 0o644);
    expect(() => openPinStore({ root, instance: "inst-a", scope: "acme", create: false }).pinned()).toThrow(/sealed-pin-store-permissions/);
    chmodSync(join(store.dir, "strict.jsonl"), 0o600);
    chmodSync(join(root, "inst-a"), 0o755);
    expect(() => openPinStore({ root, instance: "inst-a", scope: "acme", create: false })).toThrow(/sealed-pin-store-permissions/);
  });

  it("read-only, a missing store is nothing pinned and creates nothing", () => {
    const root = join(tempDir("groundnote-pins-"), "pins");
    expect(openPinStore({ root, instance: "inst-a", scope: "acme", create: false }).pinned()).toEqual({});
    expect(existsSync(root)).toBe(false);
  });
});

function readdirLocks(dir: string): string[] {
  return ["strict.lock", "standard.lock"].filter((name) => existsSync(join(dir, name)));
}
