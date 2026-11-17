import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type CommandIo } from "../../src/ops/cli-io.js";
import { setupCheckCommand } from "../../src/ops/cli-sealed-setup-check.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import type { IntegrityValues, RecipientSet, SealedManifest, StrictRecipientSet } from "../../src/sealed/statements.js";
import { sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { REPORT_VALUES } from "../support/integrity.js";
import { chainKeys, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// `groundnote sealed setup-check` (architecture.md §16.16 "As built, 4f-2") with a fake ssh that prints what `ssh -G`
// would, a pin store in a tmpdir and an own last signed manifest; every key, account and path is invented.

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

const AT = "2026-11-15T10:00:00Z";
const FP_ADMIN = `SHA256:${"A".repeat(43)}`;
const OWN_AS_GLOBAL = { authorizedkeyscommand: null, authorizedkeyscommanduser: null, authorizedprincipalscommand: null, authorizedprincipalscommanduser: null, trustedusercakeys: null, ca_keys: null };

function accounts(adminKeys: string[]): IntegrityValues["accounts"] {
  return {
    ...REPORT_VALUES.accounts,
    login: [
      { account: "admin", uid: 1000, gid: 1000, shell: "/bin/bash", key_files: [{ path: "/home/admin/.ssh/authorized_keys", owner: "admin", mode: "0600", keys: adminKeys }], principals: [], ...OWN_AS_GLOBAL },
      { account: "root", uid: 0, gid: 0, shell: "/bin/bash", key_files: [], principals: [], ...OWN_AS_GLOBAL },
    ],
  };
}

/** A pin store of `inst-a` with `sets` pinned and, unless null, an own last signed manifest whose admin holds `adminKeys`. */
function pins(sets: RecipientSet[], adminKeys: string[] | null): string {
  const root = tempDir("groundnote-setup-check-pins-");
  mkdirSync(join(root, "inst-a"), { recursive: true, mode: 0o700 });
  for (const set of sets) {
    const dir = join(root, "inst-a", set.scope);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${set.tier}.jsonl`), `${JSON.stringify({ tier: set.tier, epoch: set.epoch, sha256: epochSha256(canonicalJson(set)), set })}\n`, { mode: 0o600, flag: "a" });
  }
  if (adminKeys !== null) {
    const first = sets[0];
    const manifest: SealedManifest = { v: 1, instance: "inst-a", seq: 4, at: AT, values: { ...REPORT_VALUES, accounts: accounts(adminKeys) }, epochs: [{ scope: "acme", tier: "strict", epoch: 1, sha256: first === undefined ? "0".repeat(64) : epochSha256(canonicalJson(first)) }] };
    writeFileSync(join(root, "inst-a", "manifest.json"), canonicalJson(manifest), { mode: 0o600 });
  }
  return root;
}

/** A fake ssh client: `-G -- <host>` prints a resolved configuration with `forwardagent <value>`, or none for null. */
function fakeSsh(value: string | null): string {
  const dir = tempDir("groundnote-setup-check-ssh-");
  const path = join(dir, "ssh");
  const line = value === null ? "" : `echo "forwardagent ${value}"\n`;
  writeFileSync(path, `#!/bin/bash\n[ "$1" = -G ] && [ "$2" = -- ] || exit 255\necho "user admin"\necho "hostname 192.0.2.10"\n${line}echo "forwardx11 no"\n`, { mode: 0o755 });
  return path;
}

function cli(out: string[] = [], err: string[] = []): CommandIo {
  return {
    env: {},
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: () => Promise.reject(new Error("no fetch in this test")),
    runner: () => ({ status: 127, stderr: "" }),
    cwd: tempDir("groundnote-setup-check-cli-"),
    home: "/nonexistent",
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
  };
}

async function check(ssh: string, root: string): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io = cli(out, err);
  const code = await setupCheckCommand(ssh)(["--host", "admin@192.0.2.10", "--instance", "inst-a", "--pin-dir", root, "--json"], io);
  return { code, out: out.join(""), err: err.join("") };
}

const codes = (out: string): string[] => (JSON.parse(out) as { refused: { code: string }[] }).refused.map((entry) => entry.code);

describe("sealed setup-check", () => {
  it("passes ForwardAgent no and a manifest without a signer key", async () => {
    const result = await check(fakeSsh("no"), pins([strictSet(keys, 1)], [FP_ADMIN]));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ forward_agent: "no", manifest_seq: 4, refused: [], unchecked: [] });
  });

  it.each([["yes"], ["/tmp/invented-agent.sock"], ["$SSH_AUTH_SOCK"]])("refuses ForwardAgent %s for the host", async (value) => {
    const result = await check(fakeSsh(value), pins([strictSet(keys, 1)], [FP_ADMIN]));
    expect(result.code).toBe(3);
    expect(codes(result.out)).toEqual(["sealed-forward-agent"]);
  });

  it("refuses an ssh -G without a forwardagent value", async () => {
    const result = await check(fakeSsh(null), pins([strictSet(keys, 1)], [FP_ADMIN]));
    expect(result.code).toBe(3);
    expect(codes(result.out)).toEqual(["sealed-forward-agent"]);
  });

  it("refuses each signer key of a pinned strict epoch that stands in authorized_keys", async () => {
    const online = sshFingerprint(keys.online.publicKey);
    const recovery = sshFingerprint(keys.recovery.publicKey);
    const result = await check(fakeSsh("no"), pins([strictSet(keys, 1)], [FP_ADMIN, online, recovery]));
    expect(result.code).toBe(3);
    expect(codes(result.out)).toEqual(["sealed-signer-in-authorized-keys", "sealed-signer-in-authorized-keys"]);
    const messages = (JSON.parse(result.out) as { refused: { message: string }[] }).refused.map((entry) => entry.message);
    expect(messages[0]).toContain(online);
    expect(messages[0]).toContain("acme strict epoch 1 (online)");
    expect(messages[0]).toContain('"/home/admin/.ssh/authorized_keys"');
  });

  it("refuses both at once", async () => {
    const result = await check(fakeSsh("yes"), pins([strictSet(keys, 1)], [sshFingerprint(keys.online.publicKey)]));
    expect(result.code).toBe(3);
    expect(codes(result.out)).toEqual(["sealed-forward-agent", "sealed-signer-in-authorized-keys"]);
  });

  it("says the key check did not run without an own last signed manifest or a pinned strict chain", async () => {
    const noManifest = await check(fakeSsh("no"), pins([strictSet(keys, 1)], null));
    expect(noManifest.code).toBe(1);
    expect((JSON.parse(noManifest.out) as { unchecked: string[] }).unchecked[0]).toContain("no own last signed manifest");
    const noPins = await check(fakeSsh("no"), pins([], [FP_ADMIN]));
    expect(noPins.code).toBe(1);
    expect((JSON.parse(noPins.out) as { unchecked: string[] }).unchecked[0]).toContain("no strict chain");
  });
  it("refuses a signer that only an older pinned strict epoch names", async () => {
    const newer = sshKey("ed25519");
    const epoch2: StrictRecipientSet = { ...strictSet(keys, 2), signers: [{ key: newer.publicKey, role: "online" }, { key: keys.recovery.publicKey, role: "recovery" }] };
    const online = sshFingerprint(keys.online.publicKey);
    const result = await check(fakeSsh("no"), pins([strictSet(keys, 1), epoch2], [online]));
    expect(result.code).toBe(3);
    const refused = (JSON.parse(result.out) as { refused: { code: string; message: string }[] }).refused;
    expect(refused.map((entry) => entry.code)).toEqual(["sealed-signer-in-authorized-keys"]);
    expect(refused[0]?.message).toContain("acme strict epoch 1 (online)");
    expect(refused[0]?.message).not.toContain("epoch 2");
  });

  it.each([[""], ["-oProxyCommand=invented"], ["admin@192.0.2.10 -v"]])("refuses --host %j as a usage error before ssh runs", async (host) => {
    const io = cli();
    await expect(setupCheckCommand(fakeSsh("no"))([`--host=${host}`, "--instance", "inst-a"], io)).rejects.toThrow("--host <[user@]host>");
  });
});
