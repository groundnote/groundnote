import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import type { CommandIo, Stdin } from "../../src/ops/cli-io.js";
import { EXIT } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { EXPECT_FORMAT } from "../../src/ops/cli-sealed-first-use.js";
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
let rootOnline: SshTestKey;
let rootHolder: Recipient;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  interactiveKey = sshKey("ecdsa");
  interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey);
  alwaysOn = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
  recoveryHolder = recipientEntry("recovery", await x25519Recipient());
  rootOnline = sshKey("ecdsa");
  rootHolder = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey);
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

function exportFile(dir: string, epochs: readonly Exported[], instance = "inst-a"): string {
  const path = join(dir, `export-${String(Math.random()).slice(2)}.json`);
  const out = epochs.map(({ set, by, confirmed }) => {
    const signed = signStatement(by, "groundnote-sealed-set", set);
    return { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature, confirmations: confirmed === true ? [confirmation(set)] : [] };
  });
  writeFileSync(path, JSON.stringify({ format: CHAIN_EXPORT_FORMAT, instance, scope: "acme", epochs: out }));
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
    readSecret: () => Promise.reject(new Error("pinning reads no secret")),
    readLine: (prompt) => {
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

const signer16 = (key: SshTestKey): string => sshFingerprint(key.publicKey).slice(7, 23);
/** The person's typed values for `strictSet(1)`, per group online, recovery signer, interactive, always-on, recovery recipient. */
const typed = (onlineKey: SshTestKey = online, holder: Recipient = interactive): string[] => [signer16(onlineKey), "", signer16(recovery), "", holder.fingerprint.slice(0, 20), "", "", recoveryHolder.fingerprint.slice(0, 20), ""];
const { pin, verify } = chainPinCommands("/nonexistent/ssh");
const pinned = (dir: string, instance = "inst-a"): number[] => openPinStore({ root: join(dir, "pins"), instance, scope: "acme", create: false }).history("strict").map((p) => p.set.epoch);
const args = (dir: string, file: string, instance = "inst-a"): string[] => ["--scope", "acme", "--instance", instance, "--file", file, "--pin-dir", join(dir, "pins")];

/** An expectation file as the operator writes it from own key, devices and paper; 0600 unless `mode` says otherwise. */
function expectFile(dir: string, onlineKey: SshTestKey, recipients: readonly Recipient[], mode = 0o600): string {
  const path = join(dir, `expect-${String(Math.random()).slice(2)}.json`);
  const signers = [{ role: "online", fingerprint: sshFingerprint(onlineKey.publicKey) }, { role: "recovery", fingerprint: sshFingerprint(recovery.publicKey) }];
  writeFileSync(path, JSON.stringify({ format: EXPECT_FORMAT, instance: "inst-a", scope: "acme", signers, recipients: recipients.map((r) => ({ kind: r.kind, fingerprint: r.fingerprint })) }));
  chmodSync(path, mode);
  return path;
}

/** Root on the host: the real recovery signer and recipient, its own online signer and interactive holder, signed by itself. */
const rootBootstrap = (): StrictRecipientSet => strictSet(1, { recipients: [rootHolder, recoveryHolder], signers: [{ key: rootOnline.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }] });

describe("sealed chain pin", () => {
  it("pins strict epoch 1 only after every signer and recipient was typed, a wrong value is an alarm", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const wrong = harness(dir, typed().map((value, i) => (i === 2 ? "A".repeat(16) : value)));
    expect(await pin(args(dir, file), wrong.io)).toBe(EXIT.verifyFailed);
    expect(wrong.err()).toContain("ALARM sealed-first-use-mismatch at strict epoch 1");
    expect(wrong.err()).toContain(`in the export, not expected: recovery signer ${sshFingerprint(recovery.publicKey)}`);
    expect(wrong.err()).toContain(recoveryHolder.fingerprint);
    expect(pinned(dir)).toEqual([]);
    const right = harness(dir, typed());
    expect(await pin(args(dir, file), right.io)).toBe(EXIT.ok);
    expect(right.prompts).toHaveLength(9);
    expect(right.prompts[0]).toContain("online signer 1: first 16 characters after SHA256:");
    expect(pinned(dir)).toEqual([1]);
  });

  it("pins strict epoch 1 from an expectation file and verify checks it without prompts", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const expectation = expectFile(dir, online, [interactive, recoveryHolder]);
    const checked = harness(dir);
    expect(await verify([...args(dir, file), "--expect", expectation], checked.io)).toBe(EXIT.ok);
    expect(checked.err()).toContain("would pin strict epoch 1 (first-use-confirmed)");
    const run = harness(dir);
    expect(await pin([...args(dir, file), "--expect", expectation], run.io)).toBe(EXIT.ok);
    expect(run.prompts).toEqual([]);
    expect(pinned(dir)).toEqual([1]);
  });

  it("first use with the real recovery key but root's online signer and holder is an alarm, from the file and typed", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: rootBootstrap(), by: rootOnline }]);
    const fromFile = harness(dir);
    expect(await pin([...args(dir, file), "--expect", expectFile(dir, online, [interactive, recoveryHolder])], fromFile.io)).toBe(EXIT.verifyFailed);
    expect(fromFile.err()).toContain("ALARM sealed-first-use-mismatch at strict epoch 1");
    expect(fromFile.err()).toContain(`in the export, not expected: online signer ${sshFingerprint(rootOnline.publicKey)}`);
    const byHand = harness(dir, typed());
    expect(await pin(args(dir, file), byHand.io)).toBe(EXIT.verifyFailed);
    expect(byHand.err()).toContain("ALARM sealed-first-use-mismatch");
    expect(byHand.err()).toContain(`expected, not in the export: online signer SHA256:${signer16(online)}`);
    expect(pinned(dir)).toEqual([]);
  });

  it("a foreign holder, an extra recipient and a missing expected recipient are each an alarm", async () => {
    const dir = tempDir("groundnote-pin-");
    const foreign = exportFile(dir, [{ set: strictSet(1, { recipients: [rootHolder, recoveryHolder] }), by: online }]);
    const extra = exportFile(dir, [{ set: strictSet(1, { recipients: [interactive, rootHolder, recoveryHolder] }), by: online }]);
    const plain = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const cases: [string, Recipient[], string][] = [
      [foreign, [interactive, recoveryHolder], `in the export, not expected: interactive recipient ${rootHolder.fingerprint}`],
      [extra, [interactive, recoveryHolder], `in the export, not expected: interactive recipient ${rootHolder.fingerprint}`],
      [plain, [interactive, rootHolder, recoveryHolder], `expected, not in the export: interactive recipient ${rootHolder.fingerprint}`],
    ];
    for (const [file, recipients, line] of cases) {
      const run = harness(dir);
      expect(await pin([...args(dir, file), "--expect", expectFile(dir, online, recipients)], run.io)).toBe(EXIT.verifyFailed);
      expect(run.err()).toContain(line);
    }
    const typedExtra = harness(dir, typed());
    expect(await pin(args(dir, extra), typedExtra.io)).toBe(EXIT.verifyFailed);
    expect(typedExtra.err()).toContain(`in the export, not expected: interactive recipient ${rootHolder.fingerprint}`);
    expect(pinned(dir)).toEqual([]);
  });

  it("an expectation file open to others is refused before anything is fetched", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    await expect(pin([...args(dir, file), "--expect", expectFile(dir, online, [interactive, recoveryHolder], 0o644)], harness(dir).io)).rejects.toThrow("open to group or others");
  });

  it("an export of another instance than --instance is an alarm and pins nothing", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, typed()).io)).toBe(EXIT.ok);
    const other = strictSet(1, { instance: "inst-b" });
    const run = harness(dir, typed());
    expect(await pin(args(dir, exportFile(dir, [{ set: other, by: online }], "inst-b")), run.io)).toBe(EXIT.verifyFailed);
    expect(run.err()).toContain("ALARM sealed-instance-mismatch");
    expect(run.prompts).toEqual([]);
    expect(existsSync(join(dir, "pins", "inst-b"))).toBe(false);
    expect(pinned(dir)).toEqual([1]);
  });

  it("pins a later recovery epoch at once without paper, an online one only with a holder's confirmation and a typed ja", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, typed()).io)).toBe(EXIT.ok);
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
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }])), harness(dir, typed()).io)).toBe(EXIT.ok);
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
    expect(run.err()).toContain("would pin strict epoch 1 (needs the first-use comparison)");
    expect(run.err()).toContain("would pin strict epoch 2 (recovery-signer)");
    expect(existsSync(join(dir, "pins"))).toBe(false);
  });

  it("--remote fetches the export with ssh by fixed arguments and refuses a target that reads as an option", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const ssh = join(dir, "fake-ssh");
    writeFileSync(ssh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(dir, "ssh-args")}'\ncat '${file}'\n`);
    chmodSync(ssh, 0o755);
    const run = harness(dir, typed());
    expect(await chainPinCommands(ssh).pin(["--scope", "acme", "--instance", "inst-a", "--remote", "ops@host.example.org"], run.io)).toBe(EXIT.ok);
    expect(readFileSync(join(dir, "ssh-args"), "utf8").trimEnd().split("\n")).toEqual(["-o", "BatchMode=yes", "--", "ops@host.example.org", "groundnote", "sealed", "chain", "export", "acme", "--stdout"]);
    expect(openPinStore({ root: join(dir, ".config", "groundnote", "sealed-pins"), instance: "inst-a", scope: "acme", create: false }).pinned().strict?.set.epoch).toBe(1);
    for (const target of ["-oProxyCommand=touch", "ops@-oProxyCommand=x", "host;rm"]) {
      const refused = harness(dir);
      expect(await runCommand(["sealed", "chain", "pin", "--scope", "acme", "--instance", "inst-a", `--remote=${target}`], refused.io, () => () => Promise.reject(new Error("no ops")))).toBe(EXIT.usage);
      expect(refused.err()).toContain("--remote needs [user@]host");
    }
  });

  it("a remote stays bound to the instance it was first pinned for; another instance from it is an alarm", async () => {
    const dir = tempDir("groundnote-pin-");
    const served = join(dir, "served.json");
    const ssh = join(dir, "fake-ssh");
    writeFileSync(ssh, `#!/bin/sh\ncat '${served}'\n`);
    chmodSync(ssh, 0o755);
    const remote = (instance: string): string[] => ["--scope", "acme", "--instance", instance, "--remote", "ops@host.example.org", "--pin-dir", join(dir, "pins")];
    writeFileSync(served, readFileSync(exportFile(dir, [{ set: strictSet(1), by: online }])));
    expect(await chainPinCommands(ssh).pin(remote("inst-a"), harness(dir, typed()).io)).toBe(EXIT.ok);
    expect((statSync(join(dir, "pins", "remotes.json")).mode & 0o777).toString(8)).toBe("600");
    writeFileSync(served, readFileSync(exportFile(dir, [{ set: strictSet(1, { instance: "inst-b" }), by: online }], "inst-b")));
    const moved = harness(dir, typed());
    expect(await chainPinCommands(ssh).pin(remote("inst-b"), moved.io)).toBe(EXIT.verifyFailed);
    expect(moved.err()).toContain("ALARM sealed-remote-instance-mismatch");
    expect(moved.prompts).toEqual([]);
    const served2 = harness(dir, typed());
    expect(await chainPinCommands(ssh).pin(remote("inst-a"), served2.io)).toBe(EXIT.verifyFailed);
    expect(served2.err()).toContain("ALARM sealed-instance-mismatch");
    expect(existsSync(join(dir, "pins", "inst-b"))).toBe(false);
  });
});
