import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { commandHelp } from "../../src/ops/cli-help.js";
import { type CommandIo, type OpsCall, type OpsReply } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { diffLines, SIGNATURES_FORMAT } from "../../src/ops/cli-sealed-manifest.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import type { GroupDiff } from "../../src/sealed/manifest.js";
import type { IntegrityValues, RecipientSet, SealedManifest, StrictRecipientSet } from "../../src/sealed/statements.js";
import { tempDir } from "../support/db.js";
import { REPORT_VALUES } from "../support/integrity.js";
import { chainKeys, strictSet, type ChainKeys } from "../support/sealed-chain.js";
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

async function verify(root: string, draft: SealedManifest | string, json = false): Promise<{ code: number; out: string; err: string }> {
  const c = cli();
  const file = join(c.io.cwd, "draft.json");
  writeFileSync(file, typeof draft === "string" ? draft : bytesOf(draft));
  const code = await sealed(c, ["verify", "--file", file, "--instance", "inst-a", "--pin-dir", root, ...(json ? ["--json"] : [])]);
  return { code, out: c.out(), err: c.err() };
}

const operatorRefused: IntegrityValues["accounts"] = {
  ...REPORT_VALUES.accounts,
  login: [
    { account: "operator", uid: 11, gid: 0, shell: "/sbin/nologin", key_files: [{ path: "/root/.ssh/authorized_keys", owner: null, mode: null, keys: [], refused: "unreadable" }], principals: [] },
    ...REPORT_VALUES.accounts.login,
  ],
};

describe("groundnote sealed manifest verify (16.16 4f-1d)", () => {
  it("shows the first manifest entry by entry with its seq as the host's word", async () => {
    const r = await verify(pins([strict1]), manifest(4));
    expect(r.code).toBe(0);
    expect(r.err).toContain("FIRST manifest on this machine");
    expect(r.err).toContain("seq 4 is the host's word");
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
    expect(line.diff[0]).toMatchObject({ added: [{ key: "carla" }], removed: [{ key: "bert" }], changed: [] });
    const human = await verify(pins([strict1], last), manifest(4, { docker_group: ["anna", "carla"] }));
    expect(human.err).toContain("docker_group: 1 added, 1 removed, 0 changed\n  + carla \"carla\"\n  - bert \"bert\"");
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
    expect(r.err).toContain("operator: /root/.ssh/authorized_keys refused (unreadable)");
    expect(r.err).toContain("so this report cannot be signed");
    expect(r.err).toContain("the account operator, gid 0, has the home /root");
  });

  it("refuses a refused principals file the same way", async () => {
    const accounts = { ...REPORT_VALUES.accounts, login: [{ ...REPORT_VALUES.accounts.login[0], account: "root", uid: 0, gid: 0, shell: "/bin/bash", key_files: [], principals: [{ path: "/etc/ssh/principals/root", sha256: null, refused: "unsafe-path" as const }] }] };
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
    expect(text.match(/a\[U\+001B\]\[2Jb\[U\+202E\]c\[U\+200B\]d/gu)).toHaveLength(9);
    expect(text).toContain("(a revision installed from a file outside the store)");
  });

  it("names the exit codes in --help", () => {
    expect(commandHelp("sealed manifest")).toMatch(/Exit codes: 0 checked; 1 .*; 2 usage; 3 an alarm/u);
  });
});

describe("groundnote sealed manifest draft|show|submit (16.16 4f-1d)", () => {
  const draftReply = (statement: string): OpsReply => ({ status: 200, body: { namespace: "groundnote-sealed-manifest", seq: 4, statement, heads: [{ scope: "acme\u202e", strict: 1, standard: null }] } });

  it("draft writes the host's statement, never over a file, and shows the heads visible", async () => {
    const c = cli();
    const statement = bytesOf(manifest(4));
    const replies = { "POST /ops/sealed/manifest/draft": draftReply(statement) };
    expect(await sealed(c, ["draft"], replies)).toBe(0);
    expect(readFileSync(join(c.io.cwd, "manifest-4.json"), "utf8")).toBe(statement);
    expect(c.err()).toContain("acme[U+202E]: strict epoch 1, standard none");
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
    expect(c.err()).toContain("submitted 2026-11-15T10:00:00[U+001B]Z, signed for acme");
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
    expect(await sealed(c, ["submit", draft, "--signatures", sigs], { "POST /ops/sealed/manifest": { status: 201, body: { seq: 4, statement_sha256: "b".repeat(64) } } })).toBe(0);
    expect(c.posts).toEqual([{ statement, signatures: [expect.objectContaining({ scope: "acme" })] }]);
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
    expect(moved.err()).toContain("sealed-head-moved: the host's heads moved since the draft; nothing stored. Draft anew and check the new draft with groundnote sealed manifest verify");
    const fork = cli();
    const b = submitFiles(fork, statement);
    expect(await sealed(fork, ["submit", b.draft, "--signatures", b.sigs, "--json"], { "POST /ops/sealed/manifest": { status: 409, body: { error: "sealed-chain-fork" } } })).toBe(3);
    expect(fork.err()).toContain("ALARM sealed-chain-fork");
    expect(JSON.parse(fork.out())).toMatchObject({ error: "sealed-chain-fork" });
    expect(existsSync(join(fork.io.cwd, "manifest-5.json"))).toBe(false);
  });
});
