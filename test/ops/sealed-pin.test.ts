import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import type { CommandIo, Stdin } from "../../src/ops/cli-io.js";
import { EXIT } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { CHAIN_EXPORT_FORMAT, chainPinCommands } from "../../src/ops/cli-sealed-pin.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { openPinStore } from "../../src/sealed/pin-store.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import type { Recipient, RecipientSet, StandardRecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { recipientEntry, signStatement, sshKey, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// `groundnote sealed chain pin|verify` on the operator's machine (D424). Keys by ssh-keygen; every value is invented.
// Typed input comes from an injected prompt, never from a terminal; ssh is a fake script, injected only here.

const AT = "2026-11-10T10:00:00Z";
let online: SshTestKey;
let recovery: SshTestKey;
let interactiveKey: SshTestKey;
let interactive: Recipient;
let alwaysOn: Recipient;
let recoveryHolder: Extract<Recipient, { kind: "recovery" }>;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  interactiveKey = sshKey("ecdsa");
  interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey);
  alwaysOn = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
});

const sha = (set: RecipientSet): string => epochSha256(canonicalJson(set));

function strictSet(epoch: number, change: Partial<StrictRecipientSet> = {}): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: AT,
    recipients: [interactive, recoveryHolder],
    signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }],
    kind_floors: {},
    ...change,
  };
}

function standardSet(epoch: number, strictEpoch: number): StandardRecipientSet {
  return { v: 1, instance: "inst-a", scope: "acme", tier: "standard", epoch, created_at: AT, recipients: [interactive, alwaysOn, recoveryHolder], strict_epoch: strictEpoch };
}

interface Exported {
  set: RecipientSet;
  by: SshTestKey;
  confirmed?: boolean;
}

function confirmation(set: RecipientSet): { statement: string; signature: string } {
  const signed = signStatement(interactiveKey, "groundnote-sealed-pin", { v: 1, instance: "inst-a", scope: "acme", tier: set.tier, epoch: set.epoch, set_sha256: sha(set), holder: interactive.holder, at: AT });
  return { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature };
}

function exportFile(dir: string, epochs: readonly Exported[]): string {
  const path = join(dir, `export-${String(Math.random()).slice(2)}.json`);
  const out = epochs.map(({ set, by, confirmed }) => {
    const signed = signStatement(by, "groundnote-sealed-set", set);
    return { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature, confirmations: confirmed === true ? [confirmation(set)] : [] };
  });
  writeFileSync(path, JSON.stringify({ format: CHAIN_EXPORT_FORMAT, instance: "inst-a", scope: "acme", epochs: out }));
  return path;
}

interface Harness {
  io: CommandIo;
  err: () => string;
  prompts: string[];
}

/** Typed answers in order; a prompt beyond them fails the test. */
function harness(dir: string, answers: string[] = []): Harness {
  let err = "";
  const prompts: string[] = [];
  const stdin: Stdin = {
    isTTY: true,
    readAll: () => Promise.reject(new Error("readAll is not used")),
    readSecret: (prompt) => {
      prompts.push(prompt);
      const next = answers.shift();
      return next === undefined ? Promise.reject(new Error(`unexpected prompt: ${prompt}`)) : Promise.resolve(next);
    },
  };
  const io: CommandIo = {
    env: {},
    stdout: () => undefined,
    stderr: (text) => {
      err += text;
    },
    fetch: () => Promise.reject(new Error("no network")),
    runner: spawnRunner,
    cwd: dir,
    home: dir,
    stdin,
  };
  return { io, err: () => err, prompts };
}

const paper = (): string[] => [sshFingerprint(recovery.publicKey).slice(7, 23), recoveryHolder.fingerprint.slice(0, 20)];
const { pin, verify } = chainPinCommands("/nonexistent/ssh");
const pinned = (dir: string): number[] => openPinStore({ root: join(dir, "pins"), instance: "inst-a", scope: "acme", create: false }).history("strict").map((p) => p.set.epoch);
const args = (dir: string, file: string): string[] => ["--scope", "acme", "--file", file, "--pin-dir", join(dir, "pins")];

describe("sealed chain pin", () => {
  it("pins strict epoch 1 only after the paper values and nothing on a wrong one", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const wrong = harness(dir, ["A".repeat(16), paper()[1] ?? ""]);
    expect(await pin(args(dir, file), wrong.io)).toBe(EXIT.failed);
    expect(wrong.err()).toContain("sealed-pin-paper-mismatch");
    expect(wrong.err()).toContain(sshFingerprint(recovery.publicKey));
    expect(wrong.err()).toContain(recoveryHolder.fingerprint);
    expect(pinned(dir)).toEqual([]);
    const right = harness(dir, paper());
    expect(await pin(args(dir, file), right.io)).toBe(EXIT.ok);
    expect(pinned(dir)).toEqual([1]);
  });

  it("pins a later recovery epoch at once without paper, an online one only with a holder's confirmation and a typed ja", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, paper()).io)).toBe(EXIT.ok);
    const chain: Exported[] = [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }, { set: strictSet(3), by: online }];
    const waiting = harness(dir);
    expect(await pin(args(dir, exportFile(dir, chain)), waiting.io)).toBe(EXIT.ok);
    expect(waiting.prompts).toEqual([]);
    expect(waiting.err()).toContain("skipped strict epoch 3: waits for a holder's SealedPinConfirm");
    expect(pinned(dir)).toEqual([1, 2]);
    const confirmed = exportFile(dir, [...chain.slice(0, 2), { set: strictSet(3), by: online, confirmed: true }, { set: standardSet(1, 3), by: online, confirmed: true }]);
    const declined = harness(dir, ["nein"]);
    expect(await pin(args(dir, confirmed), declined.io)).toBe(EXIT.failed);
    expect(declined.err()).toContain("sealed-pin-declined");
    expect(pinned(dir)).toEqual([1, 2]);
    const yes = harness(dir, ["ja", "ja"]);
    expect(await pin(args(dir, confirmed), yes.io)).toBe(EXIT.ok);
    expect(yes.prompts).toHaveLength(2);
    expect(pinned(dir)).toEqual([1, 2, 3]);
    expect(openPinStore({ root: join(dir, "pins"), instance: "inst-a", scope: "acme", create: false }).pinned().standard?.set.epoch).toBe(1);
  });

  it("a rebase over the pin and another hash under a pinned epoch are a fork: alarm, the pin stays", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }])), harness(dir, paper()).io)).toBe(EXIT.ok);
    const rebase = strictSet(3, { supersedes: { base: 1, base_sha256: sha(strictSet(1)), voided: [sha(strictSet(2))] } });
    const fork = harness(dir);
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }, { set: rebase, by: recovery }])), fork.io)).toBe(EXIT.verifyFailed);
    expect(fork.err()).toContain("ALARM sealed-chain-fork at strict epoch 3");
    const other = harness(dir);
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2, { created_at: "2026-11-10T10:00:09Z" }), by: recovery }])), other.io)).toBe(EXIT.verifyFailed);
    expect(other.err()).toContain("ALARM sealed-chain-fork at strict epoch 2");
    expect(pinned(dir)).toEqual([1, 2]);
  });

  it("verify shows what pinning would do and writes nothing", async () => {
    const dir = tempDir("groundnote-pin-");
    const run = harness(dir);
    expect(await verify(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }])), run.io)).toBe(EXIT.ok);
    expect(run.err()).toContain("would pin strict epoch 1 (needs the paper comparison)");
    expect(run.err()).toContain("would pin strict epoch 2 (recovery-signer)");
    expect(existsSync(join(dir, "pins"))).toBe(false);
  });

  it("--remote fetches the export with ssh by fixed arguments and refuses a target that reads as an option", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const ssh = join(dir, "fake-ssh");
    writeFileSync(ssh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(dir, "ssh-args")}'\ncat '${file}'\n`);
    chmodSync(ssh, 0o755);
    const run = harness(dir, paper());
    expect(await chainPinCommands(ssh).pin(["--scope", "acme", "--remote", "ops@host.example.org"], run.io)).toBe(EXIT.ok);
    expect(readFileSync(join(dir, "ssh-args"), "utf8").trimEnd().split("\n")).toEqual(["-o", "BatchMode=yes", "--", "ops@host.example.org", "groundnote", "sealed", "chain", "export", "acme", "--stdout"]);
    expect(openPinStore({ root: join(dir, ".config", "groundnote", "sealed-pins"), instance: "inst-a", scope: "acme", create: false }).pinned().strict?.set.epoch).toBe(1);
    for (const target of ["-oProxyCommand=touch", "ops@-oProxyCommand=x", "host;rm"]) {
      const refused = harness(dir);
      expect(await runCommand(["sealed", "chain", "pin", "--scope", "acme", `--remote=${target}`], refused.io, () => () => Promise.reject(new Error("no ops")))).toBe(EXIT.usage);
      expect(refused.err()).toContain("--remote needs [user@]host");
    }
  });
});
