import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { commandHelp } from "../../src/ops/cli-help.js";
import { type CommandIo, type OpsCall, type OpsReply } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { diffLines, sealedManifest, SIGNATURES_FORMAT } from "../../src/ops/cli-sealed-manifest.js";
import { sshSignWith } from "../../src/ops/cli-sealed-sign.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { entryDiff, type GroupDiff } from "../../src/sealed/manifest.js";
import { recipientEntry, sshKey, sshSign, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { MAX_MANIFEST_BYTES, type IntegrityValues, type RecipientSet, type SealedManifest, type StrictRecipientSet } from "../../src/sealed/statements.js";
import { tempDir } from "../support/db.js";
import { REPORT_VALUES } from "../support/integrity.js";
import { chainKeys, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { sha256Hex } from "../../src/ops/cli-sealed-dates.js";

// `groundnote sealed manifest draft|show|submit|verify` (architecture.md §16.16, 4f-1d-1) with a stubbed ops socket and a
// pin store in a tmpdir. Keys by ssh-keygen in a tmpdir; every account, path and value is invented.

const AT = "2026-11-15T10:00:00Z";
let keys: ChainKeys;
let strict1: StrictRecipientSet;
let strict2: StrictRecipientSet;
beforeAll(async () => {
  keys = await chainKeys();
  strict1 = strictSet(keys, 1);
  strict2 = strictSet(keys, 2);
});

const hashOf = (set: RecipientSet): string => epochSha256(canonicalJson(set));

function manifest(seq: number, values: Partial<IntegrityValues> = {}, epochs?: SealedManifest["epochs"]): SealedManifest {
  return { v: 1, instance: "inst-a", seq, at: AT, values: { ...REPORT_VALUES, ...values }, epochs: epochs ?? [{ scope: "acme", tier: "strict", epoch: 1, sha256: hashOf(strict1) }] };
}

const bytesOf = (m: SealedManifest): string => canonicalJson(m);

/** A pin store of instance `inst-a` with `sets` pinned under their scopes, and optionally the own last signed manifest. */
function pins(sets: RecipientSet[], last?: SealedManifest): string {
  const root = tempDir("groundnote-manifest-pins-");
  for (const set of sets) {
    const dir = join(root, "inst-a", set.scope);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${set.tier}.jsonl`), `${JSON.stringify({ tier: set.tier, epoch: set.epoch, sha256: hashOf(set), set })}\n`, { mode: 0o600, flag: "a" });
  }
  if (last !== undefined) writeFileSync(join(root, "inst-a", "manifest.json"), bytesOf(last), { mode: 0o600 });
  return root;
}

interface Cli {
  io: CommandIo;
  out: () => string;
  err: () => string;
  posts: unknown[];
}

function cli(): Cli {
  const out: string[] = [];
  const err: string[] = [];
  const posts: unknown[] = [];
  const io: CommandIo = {
    env: {},
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: () => Promise.reject(new Error("no fetch in this test")),
    runner: () => ({ status: 127, stderr: "" }),
    cwd: tempDir("groundnote-manifest-cli-"),
    home: "/nonexistent",
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
  };
  return { io, out: () => out.join(""), err: () => err.join(""), posts };
}

/** Runs `sealed manifest …` with an ops socket that answers `replies` by method and path and records every body. */
async function sealed(c: Cli, args: string[], replies: Record<string, OpsReply> = {}): Promise<number> {
  const call: OpsCall = (method, path, body) => {
    if (body !== undefined) c.posts.push(body);
    const reply = replies[`${method} ${path}`];
    return reply === undefined ? Promise.reject(new Error(`no stub for ${method} ${path}`)) : Promise.resolve(reply);
  };
  return runCommand(["sealed", "manifest", ...args], c.io, () => call);
}

async function verify(root: string, draft: SealedManifest | string, json = false, extra: string[] = []): Promise<{ code: number; out: string; err: string }> {
  const c = cli();
  const file = join(c.io.cwd, "draft.json");
  writeFileSync(file, typeof draft === "string" ? draft : bytesOf(draft));
  const code = await sealed(c, ["verify", "--file", file, "--instance", "inst-a", "--pin-dir", root, ...(json ? ["--json"] : []), ...extra]);
  return { code, out: c.out(), err: c.err() };
}

// Invented digests and fingerprints of a valid form (4f-1d-3).
const RELEASE_DIGEST = `sha256:${"2".repeat(64)}`;
const FP_ADMIN = `SHA256:${"A".repeat(43)}`;
const FP_ROOT = `SHA256:${"B".repeat(43)}`;
const FP_CA = `SHA256:${"C".repeat(43)}`;
const FP_OTHER = `SHA256:${"D".repeat(43)}`;

/** A login account's own sshd values, all as the global ones (never repeated). */
const OWN_AS_GLOBAL = { authorizedkeyscommand: null, authorizedkeyscommanduser: null, authorizedprincipalscommand: null, authorizedprincipalscommanduser: null, trustedusercakeys: null, ca_keys: null };

/** Accounts with root's and the admin's authorized_keys and a TrustedUserCAKeys file, every key invented. */
const keyedAccounts = (adminKeys: string[] = [FP_ADMIN]): IntegrityValues["accounts"] => ({
  ...REPORT_VALUES.accounts,
  ca_keys: { path: "/etc/ssh/user_ca.pub", owner: "root", mode: "0644", keys: [FP_CA] },
  login: [
    { account: "admin", uid: 1000, gid: 1000, shell: "/bin/bash", key_files: [{ path: "/home/admin/.ssh/authorized_keys", owner: "admin", mode: "0600", keys: adminKeys }], principals: [], ...OWN_AS_GLOBAL },
    { account: "root", uid: 0, gid: 0, shell: "/bin/bash", key_files: [{ path: "/root/.ssh/authorized_keys", owner: "root", mode: "0600", keys: [FP_ROOT] }], principals: [], ...OWN_AS_GLOBAL },
  ],
});

/** An expectation file of the own user, 0600, with `override` over a matching default. */
function expectFile(override: Record<string, unknown> = {}, mode = 0o600): string {
  const path = join(tempDir("groundnote-manifest-expect-"), "expect.json");
  const content = {
    format: "groundnote-sealed-manifest-expect/1",
    instance: "inst-a",
    image_digest: RELEASE_DIGEST,
    keys: [
      { account: "admin", fingerprint: FP_ADMIN },
      { account: "root", fingerprint: FP_ROOT },
    ],
    ca_keys: [FP_CA],
    ...override,
  };
  writeFileSync(path, JSON.stringify(content), { mode });
  chmodSync(path, mode);
  return path;
}

describe("groundnote sealed manifest verify --expect (16.16 4f-1d-3, b6)", () => {
  it("passes a draft with the release's image digest and exactly the expected fingerprints", async () => {
    const r = await verify(pins([strict1]), manifest(1, { accounts: keyedAccounts() }), true, ["--expect", expectFile()]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ seq: 1, first: true, expected: true });
    const human = await verify(pins([strict1]), manifest(1, { accounts: keyedAccounts() }), false, ["--expect", expectFile()]);
    expect(human.err).toContain("--expect: the image digest is the release's");
    expect(human.err).not.toContain("without --expect");
  });

  it("names on a first manifest without --expect that nothing was compared from outside the host", async () => {
    const r = await verify(pins([strict1]), manifest(1), true);
    expect(JSON.parse(r.out)).toMatchObject({ expected: false });
    const human = await verify(pins([strict1]), manifest(1));
    expect(human.err).toContain("without --expect neither the image digest nor the key fingerprints were compared");
  });

  it("raises sealed-manifest-mismatch (expect) for another image digest, exit 3", async () => {
    const other = { ...REPORT_VALUES.image, repo_digest: `example/groundnote@sha256:${"9".repeat(64)}` };
    const r = await verify(pins([strict1]), manifest(1, { image: other, accounts: keyedAccounts() }), true, ["--expect", expectFile()]);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "expect" });
    expect(r.err).toContain(`image: the draft names "example/groundnote@sha256:${"9".repeat(64)}", the release's image index digest is ${RELEASE_DIGEST}`);
  });

  it("compares the key fingerprints as sets: a key nobody expected and an expected key that is missing are both named", async () => {
    const r = await verify(pins([strict1]), manifest(1, { accounts: keyedAccounts([FP_ADMIN, FP_OTHER]) }), true, ["--expect", expectFile({ ca_keys: [FP_CA, FP_OTHER] })]);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "expect" });
    expect(r.err).toContain(`key in the draft, not expected: "admin" "${FP_OTHER}"`);
    expect(r.err).toContain(`TrustedUserCAKeys key expected, not in the draft: "${FP_OTHER}"`);
    const moved = await verify(pins([strict1]), manifest(1, { accounts: keyedAccounts() }), false, ["--expect", expectFile({ keys: [{ account: "root", fingerprint: FP_ADMIN }, { account: "root", fingerprint: FP_ROOT }] })]);
    expect(moved.code).toBe(3);
    expect(moved.err).toContain(`key in the draft, not expected: "admin" "${FP_ADMIN}"`);
    expect(moved.err).toContain(`key expected, not in the draft: "root" "${FP_ADMIN}"`);
  });

  it("names a refused key file before --expect, since its keys are unknown", async () => {
    const r = await verify(pins([strict1]), manifest(1, { accounts: operatorRefused }), true, ["--expect", expectFile()]);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "refused" });
  });

  it("S2 of 4f-1d-3: an AuthorizedKeysCommand other than none is the alarm, since its keys are in no key file", async () => {
    const accounts = keyedAccounts();
    const withCommand = { ...accounts, sshd: { ...accounts.sshd, authorizedkeyscommand: "/usr/local/bin/keys %u" } };
    const r = await verify(pins([strict1]), manifest(1, { accounts: withCommand }), true, ["--expect", expectFile()]);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "expect" });
    expect(r.err).toContain('AuthorizedKeysCommand is "/usr/local/bin/keys %u": sshd accepts keys from it that no key file shows');
  });

  // As built, Match blocks (decided by the orchestrator, 2026-11-16): an account's own command is the alarm as well.
  it.each([
    ["keys", { authorizedkeyscommand: "/usr/local/bin/keys %u" }, 'AuthorizedKeysCommand of "admin" is "/usr/local/bin/keys %u": sshd accepts keys from it that no key file shows'],
    ["principals", { authorizedprincipalscommand: "/usr/local/bin/principals %u" }, 'AuthorizedPrincipalsCommand of "admin" is "/usr/local/bin/principals %u": sshd accepts certificates through it that no principals file shows'],
  ] as const)("an account's own %s command other than none is the alarm", async (_name, own, line) => {
    const accounts = keyedAccounts();
    const withOwn = { ...accounts, login: accounts.login.map((entry) => (entry.account === "admin" ? { ...entry, ...own } : entry)) };
    const r = await verify(pins([strict1]), manifest(1, { accounts: withOwn }), true, ["--expect", expectFile()]);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "expect" });
    expect(r.err).toContain(line);
  });

  it("a global AuthorizedPrincipalsCommand other than none is the alarm", async () => {
    const accounts = keyedAccounts();
    const r = await verify(pins([strict1]), manifest(1, { accounts: { ...accounts, sshd: { ...accounts.sshd, authorizedprincipalscommand: "/usr/local/bin/principals %u" } } }), true, ["--expect", expectFile()]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('AuthorizedPrincipalsCommand is "/usr/local/bin/principals %u": sshd accepts certificates through it');
  });

  it("holds an account's own CA file to the expected CA keys as the global one", async () => {
    const accounts = keyedAccounts();
    const own = (keys: string[]) => ({ ...accounts, login: accounts.login.map((entry) => (entry.account === "admin" ? { ...entry, trustedusercakeys: "/etc/ssh/ca-admin.pub", ca_keys: { path: "/etc/ssh/ca-admin.pub", owner: "root", mode: "0644", keys } } : entry)) });
    const same = await verify(pins([strict1]), manifest(1, { accounts: own([FP_CA]) }), true, ["--expect", expectFile()]);
    expect(same.code).toBe(0);
    const other = await verify(pins([strict1]), manifest(1, { accounts: own([FP_OTHER]) }), true, ["--expect", expectFile()]);
    expect(other.code).toBe(3);
    expect(JSON.parse(other.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "expect" });
    expect(other.err).toContain(`TrustedUserCAKeys key of "admin" in the draft, not expected: "${FP_OTHER}"`);
    expect(other.err).toContain(`TrustedUserCAKeys key of "admin" expected, not in the draft: "${FP_CA}"`);
  });

  it("R2 of 4f-1d-3: a draft without TrustedUserCAKeys against an expected CA key names the missing CA key", async () => {
    const r = await verify(pins([strict1]), manifest(1, { accounts: { ...keyedAccounts(), ca_keys: null } }), true, ["--expect", expectFile()]);
    expect(r.code).toBe(3);
    expect(r.err).toContain(`TrustedUserCAKeys key expected, not in the draft: "${FP_CA}"`);
  });

  it("R2 and S4 of 4f-1d-3: a missing file, one without JSON, a symlink and mode 000 end with exit 1", async () => {
    const draft = manifest(1, { accounts: keyedAccounts() });
    const dir = tempDir("groundnote-manifest-expect-");
    const notJson = join(dir, "not-json.json");
    writeFileSync(notJson, "{format:", { mode: 0o600 });
    const link = join(dir, "link.json");
    symlinkSync(expectFile(), link);
    const closed = expectFile();
    chmodSync(closed, 0o000);
    const cases: [string, string][] = [
      [join(dir, "missing.json"), "sealed-expect-invalid"],
      [notJson, "sealed-expect-invalid"],
      [link, "sealed-expect-permissions"],
      [closed, "sealed-expect-invalid"],
    ];
    for (const [path, code] of cases) {
      const r = await verify(pins([strict1]), draft, true, ["--expect", path]);
      expect([path, r.code, (JSON.parse(r.out) as { error: string }).error]).toEqual([path, 1, code]);
    }
  });

  it("R3 of 4f-1d-3: a FIFO under --expect is refused as no regular file without waiting for a writer", async () => {
    const dir = tempDir("groundnote-manifest-expect-");
    const fifo = join(dir, "expect.json");
    const marker = join(dir, "writer-opened");
    expect(spawnSync("mkfifo", ["-m", "600", fifo]).status).toBe(0);
    // The bound of a blocking open: a writer opens the FIFO after 10 s and leaves a marker. A non-blocking open never
    // meets it, so the marker stays absent; the writer then waits on its own open until it is killed.
    const writer = spawn("sh", ["-c", 'sleep 10; : > "$1"; : > "$2"', "sh", fifo, marker], { stdio: "ignore" });
    try {
      const r = await verify(pins([strict1]), manifest(1, { accounts: keyedAccounts() }), true, ["--expect", fifo]);
      expect([r.code, (JSON.parse(r.out) as { error: string }).error]).toEqual([1, "sealed-expect-permissions"]);
      expect(r.err).toContain("is no regular file");
      expect(existsSync(marker)).toBe(false);
    } finally {
      writer.kill();
    }
  }, 30_000);

  it("R5 of 4f-1d-3: a draft with the next seq and nothing changed names no change against the own last", async () => {
    const r = await verify(pins([strict1], manifest(3)), manifest(4));
    expect(r.code).toBe(0);
    expect(r.err).toContain("no change against the own last signed manifest\n");
  });

  it("refuses an expectation open to group or others, of another instance or of another form", async () => {
    const draft = manifest(1, { accounts: keyedAccounts() });
    const open = await verify(pins([strict1]), draft, true, ["--expect", expectFile({}, 0o644)]);
    expect([open.code, (JSON.parse(open.out) as { error: string }).error]).toEqual([1, "sealed-expect-permissions"]);
    for (const override of [{ instance: "inst-b" }, { image_digest: "sha256:XYZ" }, { extra: true }, { keys: [{ account: "root", fingerprint: "SHA256:short" }] }]) {
      const r = await verify(pins([strict1]), draft, true, ["--expect", expectFile(override)]);
      expect([r.code, (JSON.parse(r.out) as { error: string }).error]).toEqual([1, "sealed-expect-invalid"]);
    }
  });
});

const operatorRefused: IntegrityValues["accounts"] = {
  ...REPORT_VALUES.accounts,
  login: [
    { account: "operator", uid: 11, gid: 0, shell: "/sbin/nologin", key_files: [{ path: "/root/.ssh/authorized_keys", owner: null, mode: null, keys: [], refused: "unreadable" }], principals: [], authorizedkeyscommand: null, authorizedkeyscommanduser: null, authorizedprincipalscommand: null, authorizedprincipalscommanduser: null, trustedusercakeys: null, ca_keys: null },
    ...REPORT_VALUES.accounts.login,
  ],
};

describe("groundnote sealed manifest verify (16.16 4f-1d)", () => {
  it("shows the first manifest entry by entry with its seq as the host's word", async () => {
    const r = await verify(pins([strict1]), manifest(4));
    expect(r.code).toBe(0);
    expect(r.err).toContain("FIRST manifest on this machine");
    expect(r.err).toContain("seq 4 is only the host's word");
    expect(r.err).toContain("check the full content below entry by entry");
    expect(r.err).toContain("image: 1 added, 0 removed, 0 changed");
    expect(r.err).toContain("epochs: 1 added");
    expect(r.err).toContain("look-alike letters and private use characters are shown as they look");
  });

  it("after an own last manifest shows only the changed groups, each entry added, removed and changed", async () => {
    const last = manifest(3, { docker_group: ["anna", "bert"] });
    const r = await verify(pins([strict1], last), manifest(4, { docker_group: ["anna", "carla"], docker_socket: { owner: "root", group: "docker", mode: "0666" } }), true);
    expect(r.code).toBe(0);
    const line = JSON.parse(r.out) as { seq: number; first: boolean; diff: GroupDiff[] };
    expect(line).toMatchObject({ seq: 4, first: false });
    expect(line.diff.map((group) => group.group)).toEqual(["docker_group", "docker_socket"]);
    expect(line.diff[0]).toEqual({ group: "docker_group", added: [{ key: "carla", value: "carla", outside_store: false }], removed: [{ key: "bert", value: "bert", outside_store: false }], changed: [] });
    const human = await verify(pins([strict1], last), manifest(4, { docker_group: ["anna", "carla"] }));
    expect(human.err).toContain("docker_group: 1 added, 1 removed, 0 changed\n  + \"carla\" \"carla\"\n  - \"bert\" \"bert\"");
    expect(human.err).not.toContain("image:");
  });

  it("refuses a seq not above the own last and one more than one above it (S5 of 4f-1a); the same bytes pass", async () => {
    const last = manifest(3);
    for (const draft of [manifest(5), manifest(2), manifest(3, { docker_group: ["anna"] })]) {
      const r = await verify(pins([strict1], last), draft, true);
      expect(r.code).toBe(3);
      expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-seq" });
    }
    const again = await verify(pins([strict1], last), last);
    expect(again.code).toBe(0);
    expect(again.err).toContain("the same bytes as the own last signed manifest");
  });

  it("compares every scope and tier with the own pins: pin behind, host behind, fork, a pinned scope left out", async () => {
    const ahead = await verify(pins([strict1]), manifest(1, {}, [{ scope: "acme", tier: "strict", epoch: 2, sha256: hashOf(strict2) }]), true);
    expect([ahead.code, (JSON.parse(ahead.out) as { error: string }).error]).toEqual([1, "sealed-pin-behind"]);
    const behind = await verify(pins([strict1, strict2]), manifest(1), true);
    expect([behind.code, (JSON.parse(behind.out) as { error: string }).error]).toEqual([3, "sealed-host-behind-pin"]);
    const fork = await verify(pins([strict1]), manifest(1, {}, [{ scope: "acme", tier: "strict", epoch: 1, sha256: "f".repeat(64) }]), true);
    expect([fork.code, (JSON.parse(fork.out) as { error: string }).error]).toEqual([3, "sealed-chain-fork"]);
    const beta = { ...strict1, scope: "beta" };
    const left = await verify(pins([strict1, beta]), manifest(1));
    expect(left.code).toBe(3);
    expect(left.err).toContain("ALARM sealed-host-behind-pin: beta strict: the draft names no epoch");
  });

  it("refuses a draft of another instance and one that does not parse", async () => {
    const other = await verify(pins([strict1]), { ...manifest(1), instance: "inst-b" }, true);
    expect([other.code, (JSON.parse(other.out) as { error: string }).error]).toEqual([3, "sealed-instance-mismatch"]);
    const loose = await verify(pins([strict1]), JSON.stringify(manifest(1), null, 2));
    expect(loose.code).toBe(3);
  });

  it("R17: refuses a refused key file, naming account and path and why the report is not signable (RHEL operator)", async () => {
    const r = await verify(pins([strict1]), manifest(1, { accounts: operatorRefused }), true);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "refused" });
    expect(r.err).toContain(`"operator": "/root/.ssh/authorized_keys" refused (unreadable)`);
    expect(r.err).toContain("so this report cannot be signed");
    expect(r.err).toContain("the account operator, gid 0, has the home /root");
  });

  it("refuses a refused principals file the same way", async () => {
    const accounts = { ...REPORT_VALUES.accounts, login: [{ ...REPORT_VALUES.accounts.login[0], account: "root", uid: 0, gid: 0, shell: "/bin/bash", key_files: [], principals: [{ path: "/etc/ssh/principals/root", sha256: null, refused: "unsafe-path" as const }], authorizedkeyscommand: null, authorizedkeyscommanduser: null, authorizedprincipalscommand: null, authorizedprincipalscommanduser: null, trustedusercakeys: null, ca_keys: null }] };
    const r = await verify(pins([strict1]), manifest(1, { accounts }), true);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "refused" });
  });

  it("refuses every entry of overlays_unguarded and an overlay directory open to others; a containerd root of 0711 passes (S13)", async () => {
    const unguarded = await verify(pins([strict1]), manifest(1, { overlays_unguarded: ["/var/lib/docker/overlay2/l1/merged"] }), true);
    expect([unguarded.code, JSON.parse(unguarded.out)]).toEqual([3, expect.objectContaining({ error: "sealed-manifest-mismatch", reason: "store" })]);
    const open = await verify(pins([strict1]), manifest(1, { stores: [{ path: "/var/lib/docker", owner: "root", mode: "0710" }, { path: "/var/lib/docker/overlay2", owner: "root", mode: "0701" }] }), true);
    expect(JSON.parse(open.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "store" });
    const containerd = await verify(pins([strict1]), manifest(1, { stores: [{ path: "/var/lib/containerd", owner: "root", mode: "0711" }, { path: "/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs", owner: "root", mode: "0700" }] }));
    expect(containerd.code).toBe(0);
  });

  it("S2 of 4f-1a: a control sequence in every string of a diff entry is shown visible, keys of nested values too", () => {
    const evil = "a\u001b[2Jb\u202ec\u200bd";
    const diff: GroupDiff[] = [{
      group: "files",
      added: [{ key: `k${evil}`, value: { path: `/p${evil}`, list: [`x${evil}`], [`n${evil}`]: 1 }, outsideStore: false }],
      removed: [{ key: `r${evil}`, value: `v${evil}`, outsideStore: false }],
      changed: [{ key: `c${evil}`, before: { b: `b${evil}` }, after: [`a${evil}`], outsideStore: true }],
    }];
    const text = diffLines(diff).join("\n");
    for (const hidden of ["\u001b", "\u202e", "\u200b"]) expect(text).not.toContain(hidden);
    expect(text.match(/a\\u001b\[2Jb\[U\+202E\]c\[U\+200B\]d/gu)).toHaveLength(9);
    expect(text).toContain("(a revision installed from a file outside the store)");
  });

  it("names the exit codes in --help", () => {
    expect(commandHelp("sealed manifest")).toMatch(/Exit codes: 0 checked or signed; 1 .*; 2 usage; 3 an alarm/u);
  });

  it("S1 of the review: a quote in a host string or an entry key cannot close it and forge fields after it", async () => {
    const forged = `1000:1000", privileged: false, read_only: true, x: "`;
    const sshd = [{ path: `/etc/ssh/a" b`, sha256: "6".repeat(64) }];
    const r = await verify(pins([strict1], manifest(1)), manifest(2, { start: { ...REPORT_VALUES.start, user: forged }, files: { ...REPORT_VALUES.files, sshd } }));
    expect(r.code).toBe(0);
    expect(r.err).toContain(`"user": "1000:1000\\", privileged: false, read_only: true, x: \\""`);
    expect(r.err).toContain(`  + "sshd:/etc/ssh/a\\" b" {"path": "/etc/ssh/a\\" b"`);
    expect(r.err).not.toContain(`"1000:1000", privileged`);
  });

  it("R3: refuses a refused TrustedUserCAKeys file and an overlay directory another account owns", async () => {
    const accounts = { ...REPORT_VALUES.accounts, ca_keys: { path: "/etc/ssh/ca.pub", owner: null, mode: null, keys: [], refused: "unsafe-path" as const } };
    const ca = await verify(pins([strict1]), manifest(1, { accounts }), true);
    expect([ca.code, JSON.parse(ca.out)]).toEqual([3, expect.objectContaining({ error: "sealed-manifest-mismatch", reason: "refused" })]);
    expect(ca.err).toContain(`"TrustedUserCAKeys": "/etc/ssh/ca.pub" refused (unsafe-path)`);
    // As built, Match blocks: an account's own CA file from a Match User block is refused the same way.
    const own = { ...REPORT_VALUES.accounts, login: REPORT_VALUES.accounts.login.map((entry) => ({ ...entry, trustedusercakeys: "/etc/ssh/ca-own.pub", ca_keys: { path: "/etc/ssh/ca-own.pub", owner: "root", mode: "0644", keys: [], refused: "too-large" as const } })) };
    const ownCa = await verify(pins([strict1]), manifest(1, { accounts: own }), true);
    expect([ownCa.code, JSON.parse(ownCa.out)]).toEqual([3, expect.objectContaining({ error: "sealed-manifest-mismatch", reason: "refused" })]);
    expect(ownCa.err).toContain(`"root": "/etc/ssh/ca-own.pub" refused (too-large)`);
    const owned = await verify(pins([strict1]), manifest(1, { stores: [{ path: "/var/lib/docker", owner: "root", mode: "0710" }, { path: "/var/lib/docker/overlay2", owner: "dockremap", mode: "0700" }] }), true);
    expect(JSON.parse(owned.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "store" });
    expect(owned.err).toContain(`store "/var/lib/docker/overlay2" is "dockremap" 0700`);
  });

  it("R6: a seq below the own last says so, never 'with other bytes'", async () => {
    const r = await verify(pins([strict1], manifest(3)), manifest(2));
    expect(r.err).toContain("the draft has seq 2, below the own last signed manifest (seq 3)");
    expect(r.err).not.toContain("with other bytes");
  });

  it("R5: a standard pin the draft leaves out is host behind; an own last manifest that does not parse is pin-store-corrupt", async () => {
    const standard = standardSet(keys, 1, 1);
    const behind = await verify(pins([strict1, standard]), manifest(1), true);
    expect([behind.code, (JSON.parse(behind.out) as { error: string }).error]).toEqual([3, "sealed-host-behind-pin"]);
    const root = pins([strict1]);
    writeFileSync(join(root, "inst-a", "manifest.json"), "{}", { mode: 0o600 });
    const corrupt = await verify(root, manifest(1), true);
    expect([corrupt.code, (JSON.parse(corrupt.out) as { error: string }).error]).toEqual([1, "sealed-pin-store-corrupt"]);
  });

  it("S4: reads a draft only up to its bound and refuses a larger one", async () => {
    const r = await verify(pins([strict1]), "x".repeat(MAX_MANIFEST_BYTES + 1), true);
    expect([r.code, (JSON.parse(r.out) as { error: string }).error]).toEqual([3, "sealed-statement-invalid"]);
  });

  it("R8: an own last manifest that cannot be read is the store's error with exit 1, never a usage error", async () => {
    const root = pins([strict1], manifest(1));
    chmodSync(join(root, "inst-a", "manifest.json"), 0o000);
    const unreadable = await verify(root, manifest(2), true);
    expect([unreadable.code, (JSON.parse(unreadable.out) as { error: string }).error]).toEqual([1, "sealed-pin-store-corrupt"]);
    const dir = pins([strict1]);
    mkdirSync(join(dir, "inst-a", "manifest.json"), { mode: 0o700 });
    const folder = await verify(dir, manifest(1), true);
    expect([folder.code, (JSON.parse(folder.out) as { error: string }).error]).toEqual([1, "sealed-pin-store-permissions"]);
  });

  it("S5 of the review: a refused path that imitates the alarm line is shown as one quoted string", async () => {
    const path = "/root/.ssh/a refused (timeout); root: /y";
    const accounts = { ...REPORT_VALUES.accounts, login: [{ account: "root", uid: 0, gid: 0, shell: "/bin/bash", principals: [], authorizedkeyscommand: null, authorizedkeyscommanduser: null, authorizedprincipalscommand: null, authorizedprincipalscommanduser: null, trustedusercakeys: null, ca_keys: null, key_files: [{ path, owner: null, mode: null, keys: [], refused: "unreadable" as const }] }] };
    const r = await verify(pins([strict1]), manifest(1, { accounts }));
    expect(r.code).toBe(3);
    expect(r.err).toContain(`"root": "/root/.ssh/a refused (timeout); root: /y" refused (unreadable)`);
  });
});

describe("groundnote sealed manifest draft|show|submit (16.16 4f-1d)", () => {
  const draftReply = (statement: string): OpsReply => ({ status: 200, body: { namespace: "groundnote-sealed-manifest", seq: 4, statement, heads: [{ scope: "acme", strict: 1, standard: null }] } });

  it("draft writes the host's statement, never over a file, and shows the heads visible", async () => {
    const c = cli();
    const statement = bytesOf(manifest(4));
    const replies = { "POST /ops/sealed/manifest/draft": draftReply(statement) };
    expect(await sealed(c, ["draft"], replies)).toBe(0);
    expect(readFileSync(join(c.io.cwd, "manifest-4.json"), "utf8")).toBe(statement);
    expect(c.err()).toContain(`  "acme": strict epoch 1, standard none`);
    expect(await sealed(c, ["draft"], replies)).toBe(1);
    expect(c.err()).toContain("target-exists");
  });

  it("show prints the stored manifest's entries visible, or that none is stored", async () => {
    const none = cli();
    expect(await sealed(none, ["show"], { "GET /ops/sealed/manifest": { status: 200, body: { manifest: null } } })).toBe(0);
    expect(none.err()).toContain("no integrity manifest is stored");
    const c = cli();
    const stored = { seq: 4, statement: bytesOf(manifest(4)), statement_sha256: "a".repeat(64), submitted_at: "2026-11-15T10:00:00\u001bZ", signatures: [{ scope: "acme", signature: "sig" }] };
    expect(await sealed(c, ["show"], { "GET /ops/sealed/manifest": { status: 200, body: { manifest: stored } } })).toBe(0);
    expect(c.err()).toContain(`submitted "2026-11-15T10:00:00\\u001bZ", signed for "acme"`);
    expect(c.err()).toContain("image: 1 added");
  });

  function submitFiles(c: Cli, statement: string, bound = statement): { draft: string; sigs: string } {
    const draft = join(c.io.cwd, "manifest-4.json");
    const sigs = join(c.io.cwd, "manifest-4.sigs.json");
    writeFileSync(draft, statement);
    writeFileSync(sigs, JSON.stringify({ format: SIGNATURES_FORMAT, statement_sha256: sha256Hex(bound), signatures: [{ scope: "acme", signature: "-----BEGIN SSH SIGNATURE-----\nAA==\n-----END SSH SIGNATURE-----" }] }));
    return { draft, sigs };
  }

  it("submit sends statement and signatures of the same draft", async () => {
    const c = cli();
    const statement = bytesOf(manifest(4));
    const { draft, sigs } = submitFiles(c, statement);
    expect(await sealed(c, ["submit", draft, "--signatures", sigs], { "POST /ops/sealed/manifest": { status: 201, body: { seq: 4, statement_sha256: sha256Hex(statement) } } })).toBe(0);
    expect(c.posts).toEqual([{ statement, signatures: [expect.objectContaining({ scope: "acme" })] }]);
    expect(c.err()).toContain("stored integrity manifest seq 4");
    const other = cli();
    const files = submitFiles(other, statement, bytesOf(manifest(5)));
    expect(await sealed(other, ["submit", files.draft, "--signatures", files.sigs])).toBe(2);
    expect(other.posts).toEqual([]);
  });

  it("S5 of 4f-1c: after 409 sealed-head-moved it asks for a new draft checked by verify; after sealed-chain-fork an alarm", async () => {
    const statement = bytesOf(manifest(4));
    const moved = cli();
    const a = submitFiles(moved, statement);
    expect(await sealed(moved, ["submit", a.draft, "--signatures", a.sigs], { "POST /ops/sealed/manifest": { status: 409, body: { error: "sealed-head-moved" } } })).toBe(1);
    expect(moved.err()).toContain("sealed-head-moved: the host's heads moved since the draft; nothing stored. Draft anew and sign the new draft with groundnote sealed manifest sign, which checks it against the pins here");
    const fork = cli();
    const b = submitFiles(fork, statement);
    expect(await sealed(fork, ["submit", b.draft, "--signatures", b.sigs, "--json"], { "POST /ops/sealed/manifest": { status: 409, body: { error: "sealed-chain-fork" } } })).toBe(3);
    expect(fork.err()).toContain("ALARM sealed-chain-fork");
    expect(JSON.parse(fork.out())).toMatchObject({ error: "sealed-chain-fork" });
    expect(existsSync(join(fork.io.cwd, "manifest-5.json"))).toBe(false);
  });

  it("R7: a draft that does not parse is the alarm of verify, exit 3, and nothing is sent", async () => {
    const c = cli();
    const files = submitFiles(c, JSON.stringify(manifest(4), null, 2));
    expect(await sealed(c, ["submit", files.draft, "--signatures", files.sigs, "--json"])).toBe(3);
    expect(c.err()).toContain("ALARM sealed-statement-not-canonical");
    expect(c.posts).toEqual([]);
  });

  it("R5: 409 sealed-head-moved under --json is one line with its code", async () => {
    const c = cli();
    const files = submitFiles(c, bytesOf(manifest(4)));
    expect(await sealed(c, ["submit", files.draft, "--signatures", files.sigs, "--json"], { "POST /ops/sealed/manifest": { status: 409, body: { error: "sealed-head-moved" } } })).toBe(1);
    expect(JSON.parse(c.out())).toMatchObject({ error: "sealed-head-moved" });
  });

  it("S3 of the review: an answer naming another seq or hash than the draft sent is an alarm", async () => {
    const statement = bytesOf(manifest(4));
    for (const answer of [{ seq: 5, statement_sha256: sha256Hex(statement) }, { seq: 4, statement_sha256: "b".repeat(64) }]) {
      const c = cli();
      const files = submitFiles(c, statement);
      expect(await sealed(c, ["submit", files.draft, "--signatures", files.sigs, "--json"], { "POST /ops/sealed/manifest": { status: 201, body: answer } })).toBe(3);
      expect(JSON.parse(c.out())).toMatchObject({ error: "sealed-manifest-mismatch", reason: "answer" });
    }
  });

  it("R5, R6, S4: a signatures file that is not JSON, not UTF-8 or too large and a draft too large are refused before anything is sent", async () => {
    const statement = bytesOf(manifest(4));
    for (const content of [Buffer.from("{not json"), Buffer.from([0xff, 0xfe, 0x7b, 0x7d]), Buffer.alloc(512 * 4_352 + 1, 0x20)]) {
      const c = cli();
      const files = submitFiles(c, statement);
      writeFileSync(files.sigs, content);
      expect(await sealed(c, ["submit", files.draft, "--signatures", files.sigs])).toBe(2);
      expect(c.posts).toEqual([]);
    }
    const big = cli();
    const files = submitFiles(big, statement);
    writeFileSync(files.draft, "x".repeat(MAX_MANIFEST_BYTES + 1));
    expect(await sealed(big, ["submit", files.draft, "--signatures", files.sigs, "--json"])).toBe(3);
    expect(JSON.parse(big.out())).toMatchObject({ error: "sealed-statement-invalid" });
    expect(big.posts).toEqual([]);
  });
});

describe("groundnote sealed manifest sign (16.16 4f-1d-2)", () => {
  // verifyManifestScope refuses an `at` in the future: the clock stands after AT.
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-15T12:00:00Z") }));
  afterEach(() => vi.useRealTimers());

  const FAKE_SIGNATURE = "-----BEGIN SSH SIGNATURE-----\nAA==\n-----END SSH SIGNATURE-----\n";
  const noSocket: OpsCall = () => Promise.reject(new Error("sign uses no socket"));

  interface Run {
    code: number;
    out: string;
    err: string;
    prompts: string[];
    /** How often `ssh-keygen -Y sign` ran; null when the run went through `runCommand`, which takes no signer. */
    signed: number | null;
    sigs: string;
    file: string;
  }

  interface SignOptions {
    key?: SshTestKey;
    typed?: string[];
    env?: Record<string, string>;
    sigs?: string;
    defaultSigs?: boolean;
    file?: string;
    json?: boolean;
    sshSign?: typeof sshSignWith;
    extra?: string[];
  }

  /** `sign` through `runCommand` with the typed answers in order; with `sshSign` directly, every signing counted. */
  async function sign(root: string, draft: SealedManifest, opts: SignOptions = {}): Promise<Run> {
    const c = cli();
    const prompts: string[] = [];
    const typed = [...(opts.typed ?? Array.from({ length: 20 }, () => "ja"))];
    const readLine = (prompt: string): Promise<string> => {
      prompts.push(prompt);
      return Promise.resolve(typed.shift() ?? "");
    };
    c.io = { ...c.io, env: opts.env ?? {}, stdin: { ...c.io.stdin, readLine } };
    const file = opts.file ?? join(c.io.cwd, "manifest-4.json");
    if (opts.file === undefined) writeFileSync(file, bytesOf(draft));
    const sigs = opts.sigs ?? join(c.io.cwd, "manifest-4.signatures.json");
    const args = ["sign", "--file", file, "--instance", "inst-a", "--key", `${(opts.key ?? keys.recovery).path}.pub`, "--pin-dir", root, ...(opts.defaultSigs === true ? [] : ["--signatures", sigs]), ...(opts.json === true ? ["--json"] : []), ...(opts.extra ?? [])];
    const done = (code: number, signed: number | null): Run => ({ code, out: c.out(), err: c.err(), prompts, signed, sigs, file });
    const sshSign = opts.sshSign;
    if (sshSign === undefined) return done(await runCommand(["sealed", "manifest", ...args], c.io, () => noSocket), null);
    let signed = 0;
    const counted: typeof sshSignWith = (...rest) => {
      signed += 1;
      return sshSign(...rest);
    };
    const code = await sealedManifest(args, c.io, () => noSocket, counted).catch((error: unknown) => {
      c.io.stderr(`${error instanceof Error && "code" in error ? String(error.code) : String(error)}\n`);
      return -1;
    });
    return done(code, signed);
  }

  interface SigsFile {
    format: string;
    statement_sha256: string;
    signatures: { scope: string; signature: string }[];
  }
  const sigsOf = (path: string): SigsFile => JSON.parse(readFileSync(path, "utf8")) as SigsFile;
  const own = (root: string): string => join(root, "inst-a", "manifest.json");
  const pinMore = (root: string, set: RecipientSet): void => {
    writeFileSync(join(root, "inst-a", set.scope, `${set.tier}.jsonl`), `${JSON.stringify({ tier: set.tier, epoch: set.epoch, sha256: hashOf(set), set })}\n`, { flag: "a", mode: 0o600 });
  };
  /** A strict epoch of `beta` whose signers are two keys of its own. */
  const betaSet = (recipients?: StrictRecipientSet["recipients"]): { set: StrictRecipientSet; online: SshTestKey } => {
    const online = sshKey("ed25519");
    const set: StrictRecipientSet = { ...strict1, scope: "beta", recipients: recipients ?? strict1.recipients, signers: [{ key: online.publicKey, role: "online" }, { key: sshKey("ed25519").publicKey, role: "recovery" }] };
    return { set, online };
  };
  const both = (beta: StrictRecipientSet, acme: StrictRecipientSet = strict1): SealedManifest["epochs"] => [
    { scope: "acme", tier: "strict", epoch: acme.epoch, sha256: hashOf(acme) },
    { scope: "beta", tier: "strict", epoch: beta.epoch, sha256: hashOf(beta) },
  ];

  it("signs the first manifest after a ja for its seq and one per group, keeps it 0600, and prints the --json line", async () => {
    const root = pins([strict1]);
    const draft = manifest(4);
    const r = await sign(root, draft, { json: true });
    expect(r.code).toBe(0);
    expect(r.err).toContain("FIRST manifest on this machine");
    expect(r.err).toContain(`at "${AT}"`);
    expect(r.prompts[0]).toBe("accept seq 4, only the host's word, as the first manifest on this machine? type ja: ");
    expect(r.prompts.slice(1)).toEqual(entryDiff(null, draft).map((diff) => `sign the ${diff.group} shown above? type ja: `));
    expect(JSON.parse(r.out)).toEqual({ instance: "inst-a", seq: 4, statement_sha256: sha256Hex(bytesOf(draft)), scopes: ["acme"], signatures: r.sigs, count: 1, not_checked_here: [], expected: false });
    expect(sigsOf(r.sigs)).toMatchObject({ format: SIGNATURES_FORMAT, statement_sha256: sha256Hex(bytesOf(draft)), signatures: [{ scope: "acme" }] });
    expect(readFileSync(own(root), "utf8")).toBe(bytesOf(draft));
    expect(statSync(own(root)).mode & 0o777).toBe(0o600);
    // The FIRST warning stays only where no own manifest.json exists.
    const next = await verify(root, manifest(5, { docker_group: ["anna"] }));
    expect(next.code).toBe(0);
    expect(next.err).not.toContain("FIRST manifest");
  });

  it("4f-1d-3: signs with a matching --expect, and an image digest of another release signs nothing and asks nothing", async () => {
    const root = pins([strict1]);
    const draft = manifest(4, { accounts: keyedAccounts() });
    const ok = await sign(root, draft, { json: true, extra: ["--expect", expectFile()] });
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ seq: 4, count: 1, expected: true });
    const other = pins([strict1]);
    const wrong = await sign(other, draft, { json: true, extra: ["--expect", expectFile({ image_digest: `sha256:${"9".repeat(64)}` })] });
    expect(wrong.code).toBe(3);
    expect(JSON.parse(wrong.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "expect" });
    expect(wrong.prompts).toEqual([]);
    expect(existsSync(own(other))).toBe(false);
    expect(existsSync(wrong.sigs)).toBe(false);
  });

  it("writes the signatures file beside the draft by default", async () => {
    const r = await sign(pins([strict1]), manifest(4), { defaultSigs: true });
    expect(r.code).toBe(0);
    expect(r.err).toContain(`1 signature(s) checked here in ${r.sigs}`);
    expect(sigsOf(r.sigs).signatures).toHaveLength(1);
  });

  it("after an own last manifest asks ja only per changed group; a refused group signs nothing", async () => {
    const last = manifest(3, { docker_group: ["anna", "bert"] });
    const draft = manifest(4, { docker_group: ["anna", "carla"], docker_socket: { owner: "root", group: "docker", mode: "0666" } });
    const ok = await sign(pins([strict1], last), draft);
    expect(ok.code).toBe(0);
    expect(ok.prompts).toEqual(["sign the docker_group shown above? type ja: ", "sign the docker_socket shown above? type ja: "]);
    const root = pins([strict1], last);
    const no = await sign(root, draft, { typed: ["ja", "nein"] });
    expect(no.code).toBe(1);
    expect(no.err).toContain("sealed-op-declined");
    expect(existsSync(no.sigs)).toBe(false);
    expect(readFileSync(own(root), "utf8")).toBe(bytesOf(last));
  });

  it("without a ja for the first seq nothing is signed", async () => {
    const root = pins([strict1]);
    const r = await sign(root, manifest(4), { typed: ["nein"] });
    expect([r.code, r.prompts.length]).toEqual([1, 1]);
    expect(existsSync(r.sigs)).toBe(false);
    expect(existsSync(own(root))).toBe(false);
  });

  it("refuses an SSH session before anything is read", async () => {
    const r = await sign(pins([strict1]), manifest(4), { env: { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" }, file: "/nonexistent/draft.json" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("sealed-op-forwarded-agent");
    expect(r.err).not.toContain("cannot read");
  });

  it("refuses an at in the future of this clock before anything is asked", async () => {
    const r = await sign(pins([strict1]), { ...manifest(4), at: "2026-11-17T10:00:00Z" });
    expect([r.code, r.prompts.length]).toEqual([1, 0]);
    expect(r.err).toContain("sealed-statement-future");
  });

  it("R17: a draft with a refused key file is refused, nothing shown to sign (RHEL operator)", async () => {
    const r = await sign(pins([strict1]), manifest(4, { accounts: operatorRefused }), { json: true });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-mismatch", reason: "refused" });
    expect(r.prompts).toEqual([]);
    expect(existsSync(r.sigs)).toBe(false);
  });

  it("S5 of 4f-1c: a draft naming a head not pinned here signs nothing, a fork is the alarm", async () => {
    const moved = await sign(pins([strict1]), manifest(4, {}, [{ scope: "acme", tier: "strict", epoch: 2, sha256: hashOf(strict2) }]));
    expect([moved.code, moved.prompts.length]).toEqual([1, 0]);
    expect(moved.err).toContain("sealed-pin-behind");
    const fork = await sign(pins([strict1]), manifest(4, {}, [{ scope: "acme", tier: "strict", epoch: 1, sha256: "f".repeat(64) }]), { json: true });
    expect(fork.code).toBe(3);
    expect(JSON.parse(fork.out)).toMatchObject({ error: "sealed-chain-fork" });
    expect(fork.prompts).toEqual([]);
  });

  it("R1: after seq 4 is signed and the head moves, a new draft of seq 4 with the higher epoch is signed as a re-sign", async () => {
    const root = pins([strict1]);
    expect((await sign(root, manifest(4))).code).toBe(0);
    // The host answered 409 sealed-head-moved; the new epoch is pinned here and the host drafts seq 4 again.
    pinMore(root, strict2);
    const again = manifest(4, {}, [{ scope: "acme", tier: "strict", epoch: 2, sha256: hashOf(strict2) }]);
    const r = await sign(root, again);
    expect(r.code).toBe(0);
    expect(r.err).toContain("re-sign of seq 4 after head moved");
    expect(r.prompts).toEqual(["sign the epochs shown above? type ja: "]);
    expect(readFileSync(own(root), "utf8")).toBe(bytesOf(again));
    expect(sigsOf(r.sigs).statement_sha256).toBe(sha256Hex(bytesOf(again)));
  });

  it("R1 of the review of 4f-1d-3: with --expect, verify and sign still name a re-sign and the same bytes", async () => {
    const accounts = keyedAccounts();
    const root = pins([strict1]);
    const first = manifest(4, { accounts });
    expect((await sign(root, first, { extra: ["--expect", expectFile()] })).code).toBe(0);
    const repeatVerify = await verify(root, first, false, ["--expect", expectFile()]);
    expect(repeatVerify.code).toBe(0);
    expect(repeatVerify.err).toContain("--expect: the image digest is the release's");
    expect(repeatVerify.err).toContain("the same bytes as the own last signed manifest: nothing changed");
    const repeatSign = await sign(root, first, { extra: ["--expect", expectFile()] });
    expect(repeatSign.code).toBe(0);
    expect(repeatSign.err).toContain("the same bytes as the own last signed manifest: nothing changed");
    pinMore(root, strict2);
    const again = manifest(4, { accounts }, [{ scope: "acme", tier: "strict", epoch: 2, sha256: hashOf(strict2) }]);
    const resignVerify = await verify(root, again, false, ["--expect", expectFile()]);
    expect(resignVerify.code).toBe(0);
    expect(resignVerify.err).toContain("--expect: the image digest is the release's");
    expect(resignVerify.err).toContain("re-sign of seq 4 after head moved");
    const resignSign = await sign(root, again, { extra: ["--expect", expectFile()] });
    expect(resignSign.code).toBe(0);
    expect(resignSign.err).toContain("re-sign of seq 4 after head moved");
    expect(resignSign.prompts).toEqual(["sign the epochs shown above? type ja: "]);
  });

  it("R2 of the review of 4f-1d-3: sign with an invalid expectation file ends with exit 1 and asks nothing", async () => {
    const root = pins([strict1]);
    const r = await sign(root, manifest(4, { accounts: keyedAccounts() }), { json: true, extra: ["--expect", expectFile({ image_digest: "sha256:XYZ" })] });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-expect-invalid" });
    expect(r.prompts).toEqual([]);
    expect(existsSync(own(root))).toBe(false);
  });

  it("R10: verify names a re-sign after a moved head in its --json line", async () => {
    const r = await verify(pins([strict1, strict2], manifest(4)), manifest(4, {}, [{ scope: "acme", tier: "strict", epoch: 2, sha256: hashOf(strict2) }]), true);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ seq: 4, first: false, repeat: false, resign: true });
  });

  it("S4, R11: a newly named head pinned here counts as moved: a first standard epoch or a new scope is signed as a re-sign", async () => {
    const standard = standardSet(keys, 1, 1);
    const root = pins([strict1]);
    expect((await sign(root, manifest(4))).code).toBe(0);
    pinMore(root, standard);
    const withStandard = manifest(4, {}, [
      { scope: "acme", tier: "standard", epoch: 1, sha256: hashOf(standard) },
      { scope: "acme", tier: "strict", epoch: 1, sha256: hashOf(strict1) },
    ]);
    const r = await sign(root, withStandard);
    expect(r.code).toBe(0);
    expect(r.err).toContain("re-sign of seq 4 after head moved");
    expect(readFileSync(own(root), "utf8")).toBe(bytesOf(withStandard));

    const beta: StrictRecipientSet = { ...strict1, scope: "beta" };
    const scopes = pins([strict1]);
    expect((await sign(scopes, manifest(4))).code).toBe(0);
    const notPinned = await sign(scopes, manifest(4, {}, both(beta)));
    expect([notPinned.code, notPinned.prompts.length]).toEqual([1, 0]);
    expect(notPinned.err).toContain("sealed-pin-behind");
    mkdirSync(join(scopes, "inst-a", "beta"), { mode: 0o700 });
    pinMore(scopes, beta);
    const added = await sign(scopes, manifest(4, {}, both(beta)));
    expect(added.code).toBe(0);
    expect(added.err).toContain("re-sign of seq 4 after head moved");
    expect(sigsOf(added.sigs).signatures.map((entry) => entry.scope)).toEqual(["acme", "beta"]);
  });

  for (const [name, last, draft, sets] of [
    ["the same epochs with other content", () => manifest(4, { docker_group: ["xaver"] }), () => manifest(4), () => [strict1]],
    ["a lower epoch", () => manifest(4, {}, [{ scope: "acme", tier: "strict", epoch: 2, sha256: hashOf(strict2) }]), () => manifest(4), () => [strict1]],
    [
      "a scope left out",
      () => manifest(4, {}, [{ scope: "acme", tier: "strict", epoch: 1, sha256: hashOf(strict1) }, { scope: "beta", tier: "strict", epoch: 1, sha256: "b".repeat(64) }]),
      () => manifest(4, {}, [{ scope: "acme", tier: "strict", epoch: 2, sha256: hashOf(strict2) }]),
      () => [strict1, strict2],
    ],
  ] as const) {
    it(`R1, R3: the same seq with other bytes and ${name} is the alarm, before and under the lock`, async () => {
      const before = await verify(pins(sets(), last()), draft(), true);
      expect(before.code).toBe(3);
      expect(JSON.parse(before.out)).toMatchObject({ error: "sealed-manifest-seq" });
      // Under the lock: another run keeps `last` while this one signs.
      const root = pins(sets());
      const racing: typeof sshSignWith = (...rest) => {
        writeFileSync(own(root), bytesOf(last()), { mode: 0o600 });
        return sshSignWith(...rest);
      };
      const r = await sign(root, draft(), { sshSign: racing, json: true });
      expect([r.code, r.signed]).toEqual([3, 1]);
      expect(JSON.parse(r.out)).toMatchObject({ error: "sealed-manifest-seq" });
      expect(r.err).toContain("ALARM sealed-manifest-seq");
      expect(existsSync(r.sigs)).toBe(false);
      expect(readFileSync(own(root), "utf8")).toBe(bytesOf(last()));
    });
  }

  it("one signature per key for two scopes; a key of neither scope is refused", async () => {
    const beta: StrictRecipientSet = { ...strict1, scope: "beta" };
    const draft = manifest(4, {}, both(beta));
    const r = await sign(pins([strict1, beta]), draft, { sshSign: sshSignWith });
    expect([r.code, r.signed]).toEqual([0, 1]);
    const entries = sigsOf(r.sigs).signatures;
    expect(entries.map((entry) => entry.scope)).toEqual(["acme", "beta"]);
    expect(entries[0]?.signature).toBe(entries[1]?.signature);
    const neither = await sign(pins([strict1, beta]), draft, { key: keys.interactiveKey });
    expect([neither.code, neither.prompts.length]).toEqual([1, 0]);
    expect(neither.err).toContain("sealed-operation-signer");
  });

  it("R2: one entry per scope: a second signer adds other scopes, the same key replaces its entry, another key of a signed scope is refused before signing", async () => {
    const { set: beta, online: betaSigner } = betaSet();
    const root = pins([strict1, beta]);
    const draft = manifest(4, {}, both(beta));
    const first = await sign(root, draft);
    expect(sigsOf(first.sigs).signatures.map((entry) => entry.scope)).toEqual(["acme"]);
    const second = await sign(root, draft, { key: betaSigner, sigs: first.sigs, file: first.file });
    expect(second.code).toBe(0);
    expect(second.prompts).toEqual(["sign seq 4 with no change against the own last signed manifest? type ja: "]);
    // S5: only the own entry counts; the other signer's is named apart.
    expect(second.err).toContain(`signed seq 4 for "beta"; 1 signature(s) checked here in ${first.sigs}; also in the file, not checked here: "acme"`);
    expect(sigsOf(first.sigs).signatures.map((entry) => entry.scope)).toEqual(["acme", "beta"]);
    const third = await sign(root, draft, { key: betaSigner, sigs: first.sigs, file: first.file, json: true });
    expect(JSON.parse(third.out)).toMatchObject({ scopes: ["beta"], count: 1, not_checked_here: ["acme"] });
    expect(readFileSync(own(root), "utf8")).toBe(bytesOf(draft));

    const before = readFileSync(first.sigs, "utf8");
    const other = await sign(root, draft, { key: keys.online, sigs: first.sigs, file: first.file });
    expect([other.code, other.prompts.length]).toEqual([2, 0]);
    expect(other.err).toContain("holds a signature of another key for \"acme\"");
    expect(readFileSync(first.sigs, "utf8")).toBe(before);

    const ecdsa = await sign(root, draft, { key: keys.online });
    const once = sigsOf(ecdsa.sigs).signatures;
    const twice = await sign(root, draft, { key: keys.online, sigs: ecdsa.sigs, file: ecdsa.file });
    expect(twice.code).toBe(0);
    const replaced = sigsOf(ecdsa.sigs).signatures;
    expect(replaced.map((entry) => entry.scope)).toEqual(["acme"]);
    expect(replaced[0]?.signature).not.toBe(once[0]?.signature);
  });

  it("R5: a signer that is a holder's signing_key in another scope pinned here counts for no manifest", async () => {
    const { set: beta } = betaSet([recipientEntry("interactive", tagRecipient(), keys.recovery.publicKey), keys.recoveryHolder]);
    const root = pins([strict1, beta]);
    const r = await sign(root, manifest(4, {}, both(beta)));
    expect(r.code).toBe(1);
    expect(r.err).toContain("sealed-not-a-signer");
    expect(existsSync(r.sigs)).toBe(false);
    expect(existsSync(own(root))).toBe(false);
  });

  it("R6, R7: a signatures file of another draft or one that would pass 512 entries is refused before anything is asked", async () => {
    const draft = manifest(4);
    const c = cli();
    const otherDraft = join(c.io.cwd, "other.json");
    writeFileSync(otherDraft, JSON.stringify({ format: SIGNATURES_FORMAT, statement_sha256: "0".repeat(64), signatures: [{ scope: "acme", signature: FAKE_SIGNATURE }] }));
    const other = await sign(pins([strict1]), draft, { sigs: otherDraft });
    expect([other.code, other.prompts.length]).toEqual([2, 0]);
    expect(other.err).toContain("holds the signatures of another draft");
    const full = join(c.io.cwd, "full.json");
    const signatures = Array.from({ length: 512 }, (_, index) => ({ scope: `s${String(index).padStart(3, "0")}`, signature: FAKE_SIGNATURE }));
    writeFileSync(full, JSON.stringify({ format: SIGNATURES_FORMAT, statement_sha256: sha256Hex(bytesOf(draft)), signatures }));
    const root = pins([strict1]);
    const r = await sign(root, draft, { sigs: full });
    expect([r.code, r.prompts.length]).toEqual([2, 0]);
    expect(r.err).toContain("would hold more than 512 signatures");
    expect(existsSync(own(root))).toBe(false);
  });

  it("a broken signature is caught before any file is written", async () => {
    const root = pins([strict1]);
    const r = await sign(root, manifest(4), { sshSign: (_keygen, _file, namespace, bytes) => Promise.resolve(sshSign(keys.interactiveKey, namespace, bytes)) });
    expect(r.signed).toBe(1);
    expect(r.err).toContain("sealed-not-a-signer");
    expect(existsSync(r.sigs)).toBe(false);
    expect(existsSync(own(root))).toBe(false);
  });

  it("two runs at once: the one finding manifest.lock gets sealed-pin-store-busy and writes nothing", async () => {
    const root = pins([strict1]);
    writeFileSync(join(root, "inst-a", "manifest.lock"), "", { mode: 0o600 });
    const r = await sign(root, manifest(4));
    expect(r.code).toBe(1);
    expect(r.err).toContain("sealed-pin-store-busy");
    expect(existsSync(r.sigs)).toBe(false);
    expect(existsSync(own(root))).toBe(false);
  });

  it("names sign in the help, with its exit codes", () => {
    const help = commandHelp("sealed manifest");
    expect(help).toContain("groundnote sealed manifest sign --file <draft> --instance <name> --key <file.pub>");
    expect(help).toContain("sealed-op-declined");
    expect(help).toContain("re-sign");
    expect(help).toContain("refused with sealed-statement-future, exit 1");
    expect(help).not.toContain("made with ssh-keygen -Y sign");
  });
});
