import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import type { CommandIo, Stdin } from "../../src/ops/cli-io.js";
import { EXIT } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { EXPECT_FORMAT } from "../../src/ops/cli-sealed-first-use.js";
import { CHAIN_EXPORT_FORMAT, chainPinCommands } from "../../src/ops/cli-sealed-pin.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { epochChanges } from "../../src/sealed/epoch-changes.js";
import { openPinStore, rememberedInstance } from "../../src/sealed/pin-store.js";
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
let interactive: Extract<Recipient, { kind: "interactive" }>;
let alwaysOn: Extract<Recipient, { kind: "always-on" }>;
let recoveryHolder: Extract<Recipient, { kind: "recovery" }>;
let rootOnline: SshTestKey;
let rootHolder: Extract<Recipient, { kind: "interactive" }>;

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
const key16 = (key: string): string => sshFingerprint(key).slice(7, 23);
/**
 * The person's typed values for `strictSet(1)`, per group: online and recovery signer; interactive, always-on and recovery
 * recipient; interactive and always-on signing key; kind floors.
 */
const typed = (onlineKey: SshTestKey = online, holder: Extract<Recipient, { kind: "interactive" }> = interactive): string[] => [
  signer16(onlineKey), "", signer16(recovery), "", holder.fingerprint.slice(0, 20), "", "", recoveryHolder.fingerprint.slice(0, 20), "", key16(holder.signing_key), "", "", "",
];
const { pin, verify } = chainPinCommands("/nonexistent/ssh");
const pinned = (dir: string, instance = "inst-a"): number[] => openPinStore({ root: join(dir, "pins"), instance, scope: "acme", create: false }).history("strict").map((p) => p.set.epoch);
const args = (dir: string, file: string, instance = "inst-a"): string[] => ["--scope", "acme", "--instance", instance, "--file", file, "--pin-dir", join(dir, "pins")];

/** An expectation file as the operator writes it from own key, devices and paper; 0600 unless `mode` says otherwise. */
function expectFile(dir: string, onlineKey: SshTestKey, recipients: readonly Recipient[], mode = 0o600, floors: Record<string, "strict"> = {}): string {
  const path = join(dir, `expect-${String(Math.random()).slice(2)}.json`);
  const signers = [{ role: "online", fingerprint: sshFingerprint(onlineKey.publicKey) }, { role: "recovery", fingerprint: sshFingerprint(recovery.publicKey) }];
  const keys = recipients.flatMap((r) => (r.kind === "recovery" ? [] : [{ kind: r.kind, fingerprint: sshFingerprint(r.signing_key) }]));
  writeFileSync(path, JSON.stringify({ format: EXPECT_FORMAT, instance: "inst-a", scope: "acme", signers, recipients: recipients.map((r) => ({ kind: r.kind, fingerprint: r.fingerprint })), signing_keys: keys, kind_floors: floors }));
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
    expect(right.prompts).toHaveLength(13);
    expect(right.prompts[0]).toContain("online signer 1: the first 16 or more characters after SHA256: of its fingerprint (with or without SHA256:)");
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
    const yes = harness(dir, ["ja", alwaysOn.fingerprint, `SHA256:${key16(alwaysOn.signing_key)}`]);
    expect(await pin(args(dir, confirmed), yes.io)).toBe(EXIT.ok);
    expect(yes.prompts).toHaveLength(3);
    expect(yes.err()).toContain(`! new signing key of ${alwaysOn.holder} ${sshFingerprint(alwaysOn.signing_key)}`);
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
    expect(await verify(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }])), run.io)).toBe(EXIT.failed);
    expect(run.err()).toContain("would pin strict epoch 1 (first use not checked, needs --expect)");
    expect(run.err()).toContain("sealed-first-use-unchecked: strict epoch 1 not pinned");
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
    expect(readFileSync(join(dir, "ssh-args"), "utf8").trimEnd().split("\n")).toEqual(["-a", "-x", "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes", "-o", "BatchMode=yes", "--", "ops@host.example.org", "groundnote", "sealed", "chain", "export", "acme", "--stdout"]);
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

  it("a first pin run over a remote that pins epochs and then ends in an alarm still binds the remote (R8)", async () => {
    const dir = tempDir("groundnote-pin-");
    const served = join(dir, "served.json");
    const ssh = join(dir, "fake-ssh");
    writeFileSync(ssh, `#!/bin/sh\ncat '${served}'\n`);
    chmodSync(ssh, 0o755);
    const remote = (instance: string): string[] => ["--scope", "acme", "--instance", instance, "--remote", "ops@host.example.org", "--pin-dir", join(dir, "pins")];
    writeFileSync(served, readFileSync(exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: rootOnline }])));
    const first = harness(dir, typed());
    expect(await chainPinCommands(ssh).pin(remote("inst-a"), first.io)).toBe(EXIT.verifyFailed);
    expect(first.err()).toContain("pinned strict epoch 1 (first-use-confirmed)");
    expect(first.err()).toContain("ALARM sealed-not-a-signer at strict epoch 2");
    expect(pinned(dir)).toEqual([1]);
    expect(rememberedInstance(join(dir, "pins"), "ops@host.example.org")).toBe("inst-a");
    writeFileSync(served, readFileSync(exportFile(dir, [{ set: strictSet(1, { instance: "inst-b" }), by: online }], "inst-b")));
    const moved = harness(dir, typed());
    expect(await chainPinCommands(ssh).pin(remote("inst-b"), moved.io)).toBe(EXIT.verifyFailed);
    expect(moved.err()).toContain("ALARM sealed-remote-instance-mismatch");
    expect(moved.err()).toContain(`from outside the host (your own records or the groundnote.json you deployed), never by asking the host, then remove its entry from ${join(dir, "pins", "remotes.json")} by hand`);
    expect(moved.prompts).toEqual([]);
  });

  it("any other error still reports what is pinned, under --json as stopped internal without its message (R2)", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, typed()).io)).toBe(EXIT.ok);
    const chain = exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }, { set: strictSet(3), by: online, confirmed: true }]);
    let out = "";
    const run = harness(dir);
    expect(await pin([...args(dir, chain), "--json"], { ...run.io, stdout: (text) => (out += text) })).toBe(EXIT.failed);
    expect(JSON.parse(out)).toMatchObject({ pinned: [{ tier: "strict", epoch: 2 }], stopped: { code: "internal", message: "unexpected error", tier: "strict", epoch: 3 }, alarm: null });
    expect(out).not.toContain("unexpected prompt");
    expect(run.err()).toMatch(/\n {2}Error: unexpected prompt: pin strict epoch 3\? type ja:\n {2}at /);
    expect(pinned(dir)).toEqual([1, 2]);
  });

  it("verify without --expect reports the unchecked bootstrap on its own and walks on like pin, not as declined (R10)", async () => {
    const dir = tempDir("groundnote-pin-");
    let out = "";
    const run = harness(dir);
    const io: CommandIo = { ...run.io, stdout: (text) => (out += text) };
    const file = exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: online }, { set: standardSet(1, 2), by: recovery }]);
    expect(await verify([...args(dir, file), "--json"], io)).toBe(EXIT.failed);
    const report = JSON.parse(out) as Record<string, unknown>;
    expect(report).toMatchObject({ mode: "verify", unchecked: { tier: "strict", epoch: 1, code: "sealed-first-use-unchecked" }, stopped: null, alarm: null });
    expect(report.skipped).toEqual([
      { tier: "strict", epoch: 2, reason: "waits for a holder's SealedPinConfirm" },
      { tier: "standard", epoch: 1, reason: "waits for strict epoch 2" },
    ]);
  });
  it("a holder whose signing key root swapped is an alarm at first use, so root never confirms for that holder (S1)", async () => {
    const dir = tempDir("groundnote-pin-");
    const rootKey = sshKey("ecdsa");
    const swapped = { ...interactive, signing_key: rootKey.publicKey };
    const first = strictSet(1, { recipients: [swapped, recoveryHolder] });
    const second = strictSet(2, { recipients: [swapped, rootHolder, recoveryHolder] });
    const confirm = signStatement(rootKey, "groundnote-sealed-pin", { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 2, set_sha256: sha(second), holder: interactive.holder, at: AT });
    const path = exportFile(dir, [{ set: first, by: online }, { set: second, by: online }]);
    const raw = JSON.parse(readFileSync(path, "utf8")) as { epochs: { confirmations: unknown[] }[] };
    raw.epochs[1]?.confirmations.push({ statement: Buffer.from(confirm.bytes).toString("utf8"), signature: confirm.signature });
    writeFileSync(path, JSON.stringify(raw));
    const fromFile = harness(dir, ["ja"]);
    expect(await pin([...args(dir, path), "--expect", expectFile(dir, online, [interactive, recoveryHolder])], fromFile.io)).toBe(EXIT.verifyFailed);
    expect(fromFile.err()).toContain(`in the export, not expected: interactive signing key ${sshFingerprint(rootKey.publicKey)}`);
    const byHand = harness(dir, typed());
    expect(await pin(args(dir, path), byHand.io)).toBe(EXIT.verifyFailed);
    expect(byHand.err()).toContain(`expected, not in the export: interactive signing key SHA256:${key16(interactive.signing_key)}`);
    expect(pinned(dir)).toEqual([]);
  });

  it("a kind floor root dropped is an alarm at first use, and later epochs show old and new floors (S3)", async () => {
    const dir = tempDir("groundnote-pin-");
    const plain = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const dropped = harness(dir);
    expect(await pin([...args(dir, plain), "--expect", expectFile(dir, online, [interactive, recoveryHolder], 0o600, { medical: "strict" })], dropped.io)).toBe(EXIT.verifyFailed);
    expect(dropped.err()).toContain("expected, not in the export: kind floor medical");
    const floored = strictSet(1, { kind_floors: { medical: "strict" } });
    const chain = exportFile(dir, [{ set: floored, by: online }, { set: strictSet(2), by: recovery }]);
    const shown = harness(dir);
    expect(await verify([...args(dir, chain), "--expect", expectFile(dir, online, [interactive, recoveryHolder], 0o600, { medical: "strict" })], shown.io)).toBe(EXIT.ok);
    expect(shown.err()).toContain("  old kind floors (strict): medical\n  new kind floors (strict): none");
  });

  it("an export file over 16 MiB is refused, and padded confirmations reach ssh-keygen once per holder (S6)", async () => {
    const dir = tempDir("groundnote-pin-");
    const big = join(dir, "big.json");
    writeFileSync(big, Buffer.alloc(16 * 1024 * 1024 + 1, 32));
    await expect(pin(args(dir, big), harness(dir).io)).rejects.toThrow("larger than 16 MiB");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, typed()).io)).toBe(EXIT.ok);
    const path = exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: online }]);
    const forged = signStatement(sshKey("ecdsa"), "groundnote-sealed-pin", { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 2, set_sha256: sha(strictSet(2)), holder: interactive.holder, at: AT });
    const stranger = signStatement(sshKey("ecdsa"), "groundnote-sealed-pin", { v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch: 2, set_sha256: sha(strictSet(2)), holder: "h-zzzzzzzz", at: AT });
    const raw = JSON.parse(readFileSync(path, "utf8")) as { epochs: { confirmations: unknown[] }[] };
    for (const signed of [forged, forged, stranger, forged]) raw.epochs[1]?.confirmations.push({ statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature });
    writeFileSync(path, JSON.stringify(raw));
    const run = harness(dir);
    expect(await pin(args(dir, path), run.io)).toBe(EXIT.ok);
    expect(run.err().split("does not count")).toHaveLength(2);
    expect(run.err()).toContain("skipped strict epoch 2: waits for a holder's SealedPinConfirm");
  });
  it("an online epoch that swaps a holder's signing key pins only after its start was typed from the device, a draft shows it first", async () => {
    const dir = tempDir("groundnote-pin-");
    const standard1 = standardSet(1, 1);
    const first = exportFile(dir, [{ set: strictSet(1), by: online }, { set: standard1, by: online, confirmed: true }]);
    expect(await pin(args(dir, first), harness(dir, [...typed(), alwaysOn.fingerprint.slice(0, 20), key16(alwaysOn.signing_key)]).io)).toBe(EXIT.ok);
    const newKey = sshKey("ed25519");
    const swapped: StandardRecipientSet = { ...standardSet(2, 1), recipients: [interactive, { ...alwaysOn, signing_key: newKey.publicKey }, recoveryHolder] };
    const draft = join(dir, "acme-standard-2.json");
    writeFileSync(draft, canonicalJson(swapped));
    await expect(verify(args(dir, draft), harness(dir).io)).rejects.toThrow("an unsigned draft needs verify --draft");
    await expect(pin([...args(dir, draft), "--draft"], harness(dir).io)).rejects.toThrow("--draft only with sealed chain verify");
    const shown = harness(dir);
    expect(await verify([...args(dir, draft), "--draft"], shown.io)).toBe(EXIT.ok);
    expect(shown.err()).toContain("draft of standard epoch 2, unsigned");
    expect(shown.err()).toContain(`! changed signing key of ${alwaysOn.holder} ${sshFingerprint(alwaysOn.signing_key)} -> ${sshFingerprint(newKey.publicKey)}`);
    const file = exportFile(dir, [{ set: strictSet(1), by: online }, { set: standard1, by: online, confirmed: true }, { set: swapped, by: online, confirmed: true }]);
    const justJa = harness(dir, ["ja"]);
    expect(await pin(args(dir, file), justJa.io)).toBe(EXIT.verifyFailed);
    expect(justJa.err()).toContain("ALARM sealed-pin-value-mismatch at standard epoch 2");
    expect(justJa.prompts[0]).toContain(`the signing key of always-on holder ${alwaysOn.holder}`);
    const standardPins = (): number[] => openPinStore({ root: join(dir, "pins"), instance: "inst-a", scope: "acme", create: false }).history("standard").map((p) => p.set.epoch);
    expect(standardPins()).toEqual([1]);
    const wrongStrict = join(dir, "acme-standard-2-wrong.json");
    writeFileSync(wrongStrict, canonicalJson({ ...swapped, strict_epoch: 2 }));
    const named = harness(dir);
    expect(await verify([...args(dir, wrongStrict), "--draft"], named.io)).toBe(EXIT.verifyFailed);
    expect(named.err()).toContain("ALARM sealed-strict-epoch-mismatch at standard epoch 2");
    const right = harness(dir, [sshFingerprint(newKey.publicKey)]);
    expect(await pin(args(dir, file), right.io)).toBe(EXIT.ok);
    expect(right.prompts).toHaveLength(1);
    expect(standardPins()).toEqual([1, 2]);
  });

  it("a typed or pasted fingerprint counts with or without SHA256:, as its start or whole, never shorter than the least length", async () => {
    const dir = tempDir("groundnote-pin-");
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    const short = harness(dir, typed().map((value, i) => (i === 0 ? value.slice(0, 15) : value)));
    expect(await pin(args(dir, file), short.io)).toBe(EXIT.verifyFailed);
    expect(short.err()).toContain("ALARM sealed-first-use-mismatch");
    const forms = [
      sshFingerprint(online.publicKey), "", sshFingerprint(recovery.publicKey).slice(7, 30), "",
      interactive.fingerprint, "", "", recoveryHolder.fingerprint.slice(0, 32).toUpperCase(), "",
      `SHA256:${key16(interactive.signing_key)}`, "", "", "",
    ];
    expect(await pin(args(dir, file), harness(dir, forms).io)).toBe(EXIT.ok);
    expect(pinned(dir)).toEqual([1]);
  });

  it("a waiting strict epoch lets standard epochs naming the pinned strict epoch go on; a waiting standard epoch holds strict", async () => {
    const dir = tempDir("groundnote-pin-");
    const base: Exported[] = [{ set: strictSet(1), by: online }, { set: standardSet(1, 1), by: recovery }];
    expect(await pin(args(dir, exportFile(dir, base)), harness(dir, typed()).io)).toBe(EXIT.ok);
    const run = harness(dir);
    const file = exportFile(dir, [...base, { set: strictSet(2), by: online }, { set: standardSet(2, 1), by: recovery }, { set: standardSet(3, 2), by: recovery }]);
    expect(await pin(args(dir, file), run.io)).toBe(EXIT.ok);
    expect(run.err()).toContain("skipped strict epoch 2: waits for a holder's SealedPinConfirm");
    expect(run.err()).toContain("pinned standard epoch 2 (recovery-signer)");
    expect(run.err()).toContain("skipped standard epoch 3: waits for strict epoch 2");
    const standardPins = openPinStore({ root: join(dir, "pins"), instance: "inst-a", scope: "acme", create: false }).history("standard").map((p) => p.set.epoch);
    expect([pinned(dir), standardPins]).toEqual([[1], [1, 2]]);
    const held = tempDir("groundnote-pin-");
    expect(await pin(args(held, exportFile(held, [{ set: strictSet(1), by: online }])), harness(held, typed()).io)).toBe(EXIT.ok);
    const holding = harness(held);
    expect(await pin(args(held, exportFile(held, [{ set: strictSet(1), by: online }, { set: standardSet(1, 1), by: online }, { set: strictSet(2), by: recovery }])), holding.io)).toBe(EXIT.ok);
    expect(holding.err()).toContain("skipped strict epoch 2: waits until standard epoch 1 is pinned");
    expect(pinned(held)).toEqual([1]);
  });

  it("an unsigned strict rebase on base 0 shown as a draft is an alarm, with the pinned epochs it voids", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }])), harness(dir, typed()).io)).toBe(EXIT.ok);
    const draft = join(dir, "acme-strict-3.json");
    writeFileSync(draft, canonicalJson(strictSet(3, { supersedes: { base: 0, base_sha256: null, voided: [sha(strictSet(1)), sha(strictSet(2))] } })));
    const run = harness(dir);
    expect(await verify([...args(dir, draft), "--draft"], run.io)).toBe(EXIT.verifyFailed);
    expect(run.err()).toContain("rebase on epoch 0, voids epochs 1 (pinned here), 2 (pinned here)");
    expect(run.err()).toContain("ALARM sealed-chain-fork at strict epoch 3");
    expect(pinned(dir)).toEqual([1, 2]);
  });

  it("a pin file open to others and a lock left behind end as code: message with exit 1, after reporting what was pinned", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, typed()).io)).toBe(EXIT.ok);
    const run = (file: string): Promise<{ code: number; err: string }> => {
      const h = harness(dir);
      return runCommand(["sealed", "chain", "pin", ...args(dir, file)], h.io, () => () => Promise.reject(new Error("no ops"))).then((code) => ({ code, err: h.err() }));
    };
    const strictFile = join(dir, "pins", "inst-a", "acme", "strict.jsonl");
    chmodSync(strictFile, 0o644);
    const open = await run(exportFile(dir, [{ set: strictSet(1), by: online }]));
    expect(open.code).toBe(EXIT.failed);
    expect(open.err).toContain(`sealed-pin-store-permissions: ${strictFile} is open to group or others (chmod 600)`);
    chmodSync(strictFile, 0o600);
    writeFileSync(join(dir, "pins", "inst-a", "acme", "standard.lock"), "");
    const busy = await run(exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }, { set: standardSet(1, 2), by: recovery }]));
    expect(busy.code).toBe(EXIT.failed);
    expect(busy.err).toContain("pinned strict epoch 2 (recovery-signer)\n");
    expect(busy.err).toMatch(/sealed-pin-store-busy: \S+standard\.lock exists.* at standard epoch 1, nothing after it pinned/);
    expect(pinned(dir)).toEqual([1, 2]);
  });

  it("--json after a stop prints one complete report: what is pinned, where it stopped and the code (R11)", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, typed()).io)).toBe(EXIT.ok);
    writeFileSync(join(dir, "pins", "inst-a", "acme", "standard.lock"), "");
    let out = "";
    const run = harness(dir);
    const io: CommandIo = { ...run.io, stdout: (text) => (out += text) };
    const file = exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }, { set: standardSet(1, 2), by: recovery }]);
    expect(await runCommand(["sealed", "chain", "pin", ...args(dir, file), "--json"], io, () => () => Promise.reject(new Error("no ops")))).toBe(EXIT.failed);
    expect(out.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(out)).toEqual({
      mode: "pin",
      pinned: [{ tier: "strict", epoch: 2, ground: "recovery-signer" }],
      skipped: [],
      unchecked: null,
      stopped: { code: "sealed-pin-store-busy", message: expect.stringMatching(/standard\.lock exists/) as unknown, tier: "standard", epoch: 1 },
      alarm: null,
      holders_added: [],
    });
    const declined = harness(dir, ["nein"]);
    let answer = "";
    const confirmed = exportFile(dir, [{ set: strictSet(1), by: online }, { set: strictSet(2), by: recovery }, { set: strictSet(3), by: online, confirmed: true }]);
    expect(await pin([...args(dir, confirmed), "--json"], { ...declined.io, stdout: (text) => (answer += text) })).toBe(EXIT.failed);
    expect(JSON.parse(answer)).toMatchObject({ pinned: [], stopped: { code: "sealed-pin-declined", tier: "strict", epoch: 3 }, alarm: null });
  });

  it("names every holder with a signing_key a pinned epoch adds and the resend it needs, sending nothing itself (16.14 4h)", async () => {
    const dir = tempDir("groundnote-pin-");
    expect(await pin(args(dir, exportFile(dir, [{ set: strictSet(1), by: online }])), harness(dir, typed()).io)).toBe(EXIT.ok);
    const run = harness(dir);
    let out = "";
    const file = exportFile(dir, [{ set: strictSet(1), by: online }, { set: standardSet(1, 1), by: recovery }]);
    expect(await pin([...args(dir, file), "--json"], { ...run.io, stdout: (text) => (out += text) })).toBe(EXIT.ok);
    expect(JSON.parse(out)).toMatchObject({ pinned: [{ tier: "standard", epoch: 1 }], holders_added: [alwaysOn.holder] });
    expect(run.err()).toContain(`${alwaysOn.holder} newly has a signing_key in the pinned chains`);
    expect(run.err()).toContain(`groundnote sealed revocations resend --holder ${alwaysOn.holder} --scope acme --instance inst-a --key <file> --pin-dir ${join(dir, "pins")}`);
    expect(run.err()).not.toContain(`--holder ${interactive.holder}`);
  });

  it("CHANGES name a holder whose kind changed under the same holder id", () => {
    const moved = { ...interactive, kind: "always-on" as const };
    const texts = epochChanges(strictSet(1), strictSet(2, { recipients: [moved, recoveryHolder] })).map((change) => change.text);
    expect(texts).toContain(`changed kind of ${interactive.holder} interactive -> always-on`);
  });

  it("prints the stop's message made visible, a path with an escape sequence included (S1 of 4e-4)", async () => {
    const dir = tempDir("groundnote-pin-");
    const pins = join(dir, "pins\u001b[2J");
    mkdirSync(join(pins, "inst-a", "acme"), { recursive: true, mode: 0o755 });
    chmodSync(join(pins, "inst-a", "acme"), 0o755);
    const run = harness(dir);
    const file = exportFile(dir, [{ set: strictSet(1), by: online }]);
    expect(await verify(["--scope", "acme", "--instance", "inst-a", "--file", file, "--pin-dir", pins], run.io)).toBe(EXIT.failed);
    expect(run.err()).toContain("sealed-pin-store-permissions: ");
    expect(run.err()).toContain("pins[U+001B][2J");
    expect(run.err()).not.toContain("\u001b");
  });
});
