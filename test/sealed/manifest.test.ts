import { describe, expect, it, vi, type Mock } from "vitest";
import { z } from "zod";
import { canonicalJson, parseSignedStatement } from "../../src/sealed/chain.js";
import { compareIntegrity, entryDiff, manifestEpochs, manifestSeq, verifyManifestScope, type ManifestContext, type ManifestPins } from "../../src/sealed/manifest.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import type { SealedSigner, SshPublicKey, StrictRecipientSet } from "../../src/sealed/statements.js";
import { IntegrityField, IntegrityReport, IntegrityValues, MAX_MANIFEST_BYTES, ManifestSignature, ManifestText, SEALED_STATEMENTS, SealedManifest } from "../../src/sealed/statements.js";
import { KEYGEN, signStatement, sshKey, sshSign } from "../helpers/sealed-keys.js";
import { chainKeys, strictSet } from "../support/sealed-chain.js";

// The integrity manifest's contract (architecture.md §16.16, 4f-1a). Every value is invented; keys are throwaway test keys.

const NAMESPACE = "groundnote-sealed-manifest";
const H = (char: string): string => char.repeat(64);
const FP_A = `SHA256:${"A".repeat(43)}`;
const DIGEST = `sha256:${H("1")}`;
const REPO = `example/groundnote@sha256:${H("2")}`;
const AT = "2026-11-15T10:00:00Z";
const NOW = new Date("2026-11-15T10:01:00Z");
const SSHD_NONE = { authorizedkeyscommand: null, authorizedkeyscommanduser: null, authorizedprincipalscommand: null, authorizedprincipalscommanduser: null, trustedusercakeys: null, ca_keys: null };
const PROXY = {
  name: "proxy", image_id: `sha256:${H("c")}`, repo_digest: null, privileged: false, network_mode: "bridge", pid_mode: "", ipc_mode: "private",
  userns_mode: "", security_opt: [], cap_add: [], devices: [], ports: [{ container: "443/tcp", host_ip: "0.0.0.0", host_port: "443" }], mounts: [],
};

const VALUES: IntegrityValues = {
  image: { repo_digest: REPO, id: DIGEST },
  start: {
    path: "/usr/local/bin/groundnote", args_sha256: H("3"), user: "1000:1000", privileged: false, read_only: true, network_mode: "bridge",
    pid_mode: "", ipc_mode: "private", userns_mode: "", cap_add: [], cap_drop: ["ALL"], security_opt: ["no-new-privileges"], devices: [],
    sysctls: [], ports: [{ container: "8080/tcp", host_ip: "127.0.0.1", host_port: "8080" }],
    mounts: [
      { source: "/srv/groundnote/data", target: "/data", read_only: false, volume: null },
      { source: "/var/lib/docker/volumes/gn-cache/_data", target: "/cache", read_only: false, volume: { name: "gn-cache", driver: "local", type: null, device: null, options_sha256: null } },
    ],
    env_names: ["GROUNDNOTE_CONFIG", "TZ"], env_sha256: H("4"),
  },
  accounts: {
    uid0: ["root"],
    root_groups: [{ group: "sudo", members: ["erika"] }],
    sshd: { authorizedkeysfile: ".ssh/authorized_keys", authorizedkeyscommand: "none", trustedusercakeys: "none", authorizedprincipalsfile: "none", authorizedkeyscommanduser: "none", authorizedprincipalscommand: "none", authorizedprincipalscommanduser: "none" },
    ca_keys: null,
    login: [
      { account: "erika", uid: 1000, gid: 1000, shell: "/bin/bash", key_files: [{ path: "/home/erika/.ssh/authorized_keys", owner: "erika", mode: "0600", keys: [FP_A] }], principals: [], ...SSHD_NONE },
      { account: "root", uid: 0, gid: 0, shell: "/bin/bash", key_files: [], principals: [], ...SSHD_NONE },
    ],
  },
  files: {
    groundnote_json: [{ path: "/srv/groundnote/groundnote.json", sha256: H("5") }],
    sshd: [{ path: "/etc/ssh/sshd_config", sha256: H("6") }, { path: "/etc/ssh/sshd_config.d/10-erfunden.conf", sha256: H("7") }],
    pam: [], sudoers: [{ path: "/etc/sudoers", sha256: H("8") }], polkit: [], docker: [], preload: [], fuse: [],
    cron: [{ path: "/etc/crontab", sha256: H("9") }], reporter: [{ path: "/etc/groundnote/integrity-reporter.conf", sha256: H("a") }],
  },
  units: [{ unit: "docker.service", fragment: { path: "/usr/lib/systemd/system/docker.service", sha256: H("b") }, drop_ins: [], environment_files: [] }],
  containers: [{ ...PROXY, name: "groundnote", image_id: DIGEST, repo_digest: REPO, ports: [] }, PROXY],
  stores: [{ path: "/var/lib/containerd", owner: "root", mode: "0711" }, { path: "/var/lib/docker", owner: "root", mode: "0710" }],
  overlays_unguarded: [],
  snaps: [{ name: "core22", revision: "1663" }, { name: "lxd", revision: "29619" }],
  docker_group: ["erika"],
  docker_socket: { owner: "root", group: "docker", mode: "0660" },
  special: [{ path: "/usr/bin/passwd", mode: "4755", owner: "root", group: "root", sha256: H("d"), caps: null }],
};

const VOLUME = { name: "gn-cache", driver: "local", type: "none", device: "/srv/cache", options_sha256: H("1") };
const MOUNT = { source: "/var/lib/docker/volumes/gn-cache/_data", target: "/cache", read_only: false, volume: VOLUME };
const DEVICE = { host: "/dev/fuse", container: "/dev/fuse", permissions: "rwm" };
const PORT = { container: "8080/tcp", host_ip: "127.0.0.1", host_port: "8080" };
const KEY_FILE = { path: "/etc/ssh/ca.pub", owner: "root", mode: "0644", keys: [FP_A] };
const file = (path: string): { path: string; sha256: string }[] => [{ path, sha256: H("5") }];

/** Every nullable set and every list with exactly one entry, so each string field of the schema appears once. */
const FULL: IntegrityValues = {
  image: VALUES.image,
  start: { ...VALUES.start, cap_add: ["NET_BIND_SERVICE"], devices: [DEVICE], sysctls: [{ name: "net.ipv4.ip_unprivileged_port_start", value: "80" }], ports: [PORT], mounts: [MOUNT], env_names: ["TZ"] },
  accounts: {
    uid0: ["root"],
    root_groups: [{ group: "sudo", members: ["erika"] }],
    sshd: VALUES.accounts.sshd,
    ca_keys: { ...KEY_FILE, keys: [], refused: "too-large" },
    login: [{
      account: "erika", uid: 1000, gid: 1000, shell: "/bin/bash", key_files: [{ ...KEY_FILE, path: "/home/erika/.ssh/authorized_keys", owner: "erika" }], principals: file("/etc/ssh/principals/erika"),
      authorizedkeyscommand: "/usr/local/bin/erfunden-keys %u", authorizedkeyscommanduser: "erfunden-keys",
      authorizedprincipalscommand: "/usr/local/bin/erfunden-principals %u", authorizedprincipalscommanduser: "erfunden-principals", trustedusercakeys: "/etc/ssh/ca-erika.pub", ca_keys: { ...KEY_FILE, path: "/etc/ssh/ca-erika.pub" },
    }],
  },
  files: {
    groundnote_json: file("/srv/groundnote/groundnote.json"), sshd: [{ path: "/etc/ssh/sshd_config.d/30-erfunden.conf", sha256: H("6"), content_sha256: H("7") }], pam: file("/etc/pam.d/sshd"), sudoers: file("/etc/sudoers"),
    polkit: file("/etc/polkit-1/rules.d/50-erfunden.rules"), docker: file("/etc/docker/daemon.json"), preload: file("/etc/ld.so.preload"), fuse: file("/etc/fuse.conf"), cron: file("/etc/crontab"),
    reporter: file("/etc/groundnote/integrity-reporter.conf"),
  },
  units: [{ unit: "docker.service", fragment: { path: "/usr/lib/systemd/system/docker.service", sha256: H("b") }, drop_ins: file("/run/systemd/system/docker.service.d/x.conf"), environment_files: file("/etc/default/docker") }],
  containers: [{ ...PROXY, repo_digest: REPO, security_opt: ["seccomp=unconfined"], cap_add: ["NET_ADMIN"], devices: [DEVICE], ports: [PORT], mounts: [MOUNT] }],
  stores: [{ path: "/var/lib/docker", owner: "root", mode: "0710" }],
  overlays_unguarded: ["/var/lib/erfunden/merged"],
  snaps: [{ name: "core22", revision: "1663" }],
  docker_group: ["erika"],
  docker_socket: VALUES.docker_socket,
  special: [{ path: "/usr/bin/ping", mode: "0755", owner: "root", group: "root", sha256: H("d"), caps: "cap_net_raw=ep" }],
};
/** C0, tab, line feed, DEL, C1, two bidi controls, the line and paragraph separators, a lone high and low surrogate. */
const BAD_CHARS = ["\u0007", "\t", "\n", "\u007f", "\u0085", "\u202e", "\u2066", "\u2028", "\u2029", "\ud800", "\udfff"];

type LeafPath = (string | number)[];

function stringLeaves(value: unknown, path: LeafPath = []): LeafPath[] {
  if (typeof value === "string") return [path];
  if (Array.isArray(value)) return value.flatMap((item: unknown, i) => stringLeaves(item, [...path, i]));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, item]: [string, unknown]) => stringLeaves(item, [...path, key]));
  return [];
}

function withLeaf(value: unknown, path: LeafPath, change: (text: string) => string): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return typeof value === "string" ? change(value) : value;
  if (Array.isArray(value)) return value.map((item: unknown, i) => (i === head ? withLeaf(item, rest, change) : item));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]: [string, unknown]) => [key, key === head ? withLeaf(item, rest, change) : item]));
  return value;
}

/** String and enum leaves of a schema, a list counted with one entry. */
function stringLeafCount(schema: z.core.$ZodType): number {
  if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) return stringLeafCount(schema.unwrap());
  if (schema instanceof z.ZodObject) return Object.values(schema.shape).map((inner: z.core.$ZodType) => stringLeafCount(inner)).reduce((sum, count) => sum + count, 0);
  if (schema instanceof z.ZodArray) return stringLeafCount(schema.element);
  // A union is one field however many forms it takes (`shell`: a path or empty).
  if (schema instanceof z.ZodUnion) return Math.max(...schema.options.map((inner: z.core.$ZodType) => stringLeafCount(inner)));
  return schema._zod.def.type === "string" || schema._zod.def.type === "enum" ? 1 : 0;
}

const EPOCHS: SealedManifest["epochs"] = [
  { scope: "acme", tier: "standard", epoch: 2, sha256: H("e") },
  { scope: "acme", tier: "strict", epoch: 1, sha256: H("f") },
  { scope: "beta", tier: "strict", epoch: 1, sha256: H("0") },
];
const MANIFEST: SealedManifest = { v: 1, instance: "inst-a", seq: 3, at: AT, values: VALUES, epochs: EPOCHS };

function manifestWith(values: Partial<IntegrityValues>, rest: Partial<SealedManifest> = {}): SealedManifest {
  return { ...MANIFEST, ...rest, values: { ...VALUES, ...values } };
}

function parses(value: unknown): boolean {
  return SealedManifest.safeParse(value).success;
}

const LEAVES = new Set(["string", "number", "boolean", "literal", "enum"]);

/** The deepest object or array of a schema, the root at `depth`, as `withinDepth` of chain.ts counts a value. */
function containerDepth(schema: z.core.$ZodType, depth: number): number {
  if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) return containerDepth(schema.unwrap(), depth);
  if (schema instanceof z.ZodObject) return Math.max(depth, ...Object.values(schema.shape).map((inner: z.core.$ZodType) => containerDepth(inner, depth + 1)));
  if (schema instanceof z.ZodArray) return Math.max(depth, containerDepth(schema.element, depth + 1));
  if (schema instanceof z.ZodUnion) return Math.max(...schema.options.map((inner: z.core.$ZodType) => containerDepth(inner, depth)));
  if (LEAVES.has(schema._zod.def.type)) return 0;
  throw new Error(`containerDepth: schema type ${schema._zod.def.type} not measured`);
}

describe("SealedManifest, IntegrityValues and IntegrityReport", () => {
  it("is the statement of its own namespace, and a valid manifest and report parse", () => {
    expect(SEALED_STATEMENTS[NAMESPACE]).toBe(SealedManifest);
    expect(SealedManifest.safeParse(MANIFEST).error).toBeUndefined();
    expect(IntegrityReport.safeParse({ v: 1, at: AT, values: VALUES }).success).toBe(true);
  });

  it("takes an account without a shell, listed for its key files", () => {
    const login = VALUES.accounts.login.map((entry) => ({ ...entry, shell: entry.account === "erika" ? "" : entry.shell }));
    expect(parses(manifestWith({ accounts: { ...VALUES.accounts, login } }))).toBe(true);
    expect(parses(manifestWith({ accounts: { ...VALUES.accounts, login: login.map((entry) => ({ ...entry, shell: "bash" })) } }))).toBe(false);
  });

  it("refuses an unknown key at every level", () => {
    const start = VALUES.start;
    const login = VALUES.accounts.login[0];
    const cases: unknown[] = [
      { ...MANIFEST, scope: "acme" },
      manifestWith({ start: { ...start, args: ["--erfunden"] } } as unknown as Partial<IntegrityValues>),
      manifestWith({ image: { ...VALUES.image, tag: "latest" } } as unknown as Partial<IntegrityValues>),
      manifestWith({ accounts: { ...VALUES.accounts, shadow: [] } } as unknown as Partial<IntegrityValues>),
      manifestWith({ accounts: { ...VALUES.accounts, login: [{ ...login, password: "x" }] } } as unknown as Partial<IntegrityValues>),
      manifestWith({ containers: [{ ...PROXY, env: ["A=1"] }] } as unknown as Partial<IntegrityValues>),
      manifestWith({ start: { ...start, mounts: [{ source: "/a", target: "/b", read_only: true, volume: { name: "v", driver: "cifs", type: null, device: null, options_sha256: null, o: "password=x" } }] } } as unknown as Partial<IntegrityValues>),
      { ...MANIFEST, epochs: [{ ...EPOCHS[1], set: "x" }] },
      { ...MANIFEST, values: { ...VALUES, extra: true } },
    ];
    for (const value of cases) expect(parses(value), JSON.stringify(value).slice(0, 200)).toBe(false);
    expect(IntegrityReport.safeParse({ v: 1, at: AT, values: VALUES, instance: "inst-a" }).success).toBe(false);
  });

  it("takes a refused key or principals file only without keys or hash", () => {
    const login = VALUES.accounts.login[0];
    if (login === undefined) throw new Error("fixture");
    const keyFile = { path: "/home/erika/.ssh/authorized_keys", owner: "erika", mode: "0600" };
    const withLogin = (changes: Record<string, unknown>): unknown => ({ ...MANIFEST, values: { ...VALUES, accounts: { ...VALUES.accounts, login: [{ ...login, ...changes }, ...VALUES.accounts.login.slice(1)] } } });
    expect(parses(withLogin({ key_files: [{ ...keyFile, keys: [], refused: "too-large" }] }))).toBe(true);
    expect(parses(withLogin({ key_files: [{ ...keyFile, keys: [FP_A], refused: "too-large" }] }))).toBe(false);
    expect(parses(withLogin({ key_files: [{ ...keyFile, keys: [], refused: "erfunden" }] }))).toBe(false);
    const unseen = { path: keyFile.path, owner: null, mode: null, keys: [] };
    expect(parses(withLogin({ key_files: [{ ...unseen, refused: "unreadable" }] }))).toBe(true);
    expect(parses(withLogin({ key_files: [{ ...unseen, refused: "unsafe-path" }] }))).toBe(true);
    for (const refused of ["too-large", "timeout", "not-regular", "unparsed"]) expect(parses(withLogin({ key_files: [{ ...unseen, refused }] })), refused).toBe(false);
    expect(parses(withLogin({ key_files: [{ ...unseen, keys: [] }] }))).toBe(false);
    expect(parses(withLogin({ key_files: [{ ...unseen, mode: "0600", refused: "unreadable" }] }))).toBe(false);
    expect(parses(manifestWith({ accounts: { ...VALUES.accounts, ca_keys: { path: "/etc/ssh/ca.pub", owner: "root", mode: "0644", keys: [FP_A], refused: "timeout" } } } as unknown as Partial<IntegrityValues>))).toBe(false);
    expect(parses(withLogin({ principals: [{ path: "/home/erika/.ssh/principals", sha256: null, refused: "not-regular" }] }))).toBe(true);
    expect(parses(withLogin({ principals: [{ path: "/home/erika/.ssh/principals", sha256: H("1"), refused: "not-regular" }] }))).toBe(false);
    expect(parses(withLogin({ principals: [{ path: "/home/erika/.ssh/principals", sha256: null }] }))).toBe(false);
  });

  it("refuses start with its arguments or environment in plain (S7, S18)", () => {
    const start = VALUES.start;
    for (const plain of [{ args: ["--token", "erfunden-geheim"] }, { env: ["TOKEN=erfunden"] }, { environment: { TOKEN: "erfunden" } }]) {
      expect(parses(manifestWith({ start: { ...start, ...plain } })), JSON.stringify(plain)).toBe(false);
    }
    const withoutHash = Object.fromEntries(Object.entries(start).filter(([key]) => key !== "args_sha256"));
    expect(parses(manifestWith({ start: withoutHash } as unknown as Partial<IntegrityValues>))).toBe(false);
  });

  it("refuses a value past its bound or outside its form", () => {
    const files = (count: number): { path: string; sha256: string }[] => Array.from({ length: count }, (_, i) => ({ path: `/etc/pam.d/f${String(i).padStart(4, "0")}`, sha256: H("1") }));
    const containers = (count: number): typeof PROXY[] => Array.from({ length: count }, (_, i) => ({ ...PROXY, name: `c${String(i).padStart(4, "0")}` }));
    expect(parses(manifestWith({ files: { ...VALUES.files, pam: files(512) } }))).toBe(true);
    expect(parses(manifestWith({ containers: containers(128) }))).toBe(true);
    const cases: SealedManifest[] = [
      manifestWith({}, { seq: 0 }),
      manifestWith({}, { seq: 2 ** 31 }),
      manifestWith({}, { epochs: [] }),
      manifestWith({}, { epochs: [{ scope: "acme", tier: "strict", epoch: 0, sha256: H("f") }] }),
      manifestWith({ files: { ...VALUES.files, pam: files(513) } }),
      manifestWith({ containers: containers(129) }),
      manifestWith({ stores: [0, 1, 2, 3, 4].map((i) => ({ path: `/var/lib/s${String(i)}`, owner: "root", mode: "0700" })) }),
      manifestWith({ accounts: { ...VALUES.accounts, uid0: [] } }),
      manifestWith({ files: { ...VALUES.files, cron: [{ path: "etc/crontab", sha256: H("9") }] } }),
      manifestWith({ files: { ...VALUES.files, cron: [{ path: "/etc/cron\n.d", sha256: H("9") }] } }),
      manifestWith({ files: { ...VALUES.files, cron: [{ path: `/${"a".repeat(4096)}`, sha256: H("9") }] } }),
      manifestWith({ files: { ...VALUES.files, cron: [{ path: "/etc/crontab", sha256: H("G") }] } }),
      manifestWith({ docker_socket: { owner: "root", group: "docker", mode: "660" } }),
      manifestWith({ docker_group: ["Erika"] }),
      manifestWith({ snaps: [{ name: "core22", revision: "y1663" }] }),
      manifestWith({ special: [{ ...VALUES.special[0], caps: "c".repeat(257) } as IntegrityValues["special"][number]] }),
      manifestWith({ start: { ...VALUES.start, env_names: ["NOT-A-NAME"] } }),
      manifestWith({ start: { ...VALUES.start, ports: [{ container: "8080/sctp", host_ip: "127.0.0.1", host_port: "8080" }] } }),
      manifestWith({ start: { ...VALUES.start, devices: [{ host: "/dev/sda", container: "/dev/sda", permissions: "rwx" }] } }),
      manifestWith({ image: { repo_digest: `Example/x@sha256:${H("2")}`, id: DIGEST } }),
      manifestWith({ accounts: { ...VALUES.accounts, root_groups: [{ group: "docker" as "sudo", members: [] }] } }),
    ];
    for (const value of cases) expect(parses(value), JSON.stringify(value).slice(0, 160)).toBe(false);
  });

  it("refuses every list that entryDiff keys unsorted or doubled, so compareIntegrity has one spelling (S6)", () => {
    const [groundnote, proxy] = VALUES.containers;
    const [core, lxd] = VALUES.snaps;
    const [containerd, docker] = VALUES.stores;
    const [config, dropIn] = VALUES.files.sshd;
    const cases: [string, SealedManifest][] = [
      ["containers unsorted", manifestWith({ containers: [proxy, groundnote] as IntegrityValues["containers"] })],
      ["containers doubled", manifestWith({ containers: [proxy, proxy] as IntegrityValues["containers"] })],
      ["snaps unsorted", manifestWith({ snaps: [lxd, core] as IntegrityValues["snaps"] })],
      ["snaps doubled", manifestWith({ snaps: [core, { name: "core22", revision: "1700" }] as IntegrityValues["snaps"] })],
      ["stores unsorted", manifestWith({ stores: [docker, containerd] as IntegrityValues["stores"] })],
      ["stores doubled", manifestWith({ stores: [docker, docker] as IntegrityValues["stores"] })],
      ["files unsorted", manifestWith({ files: { ...VALUES.files, sshd: [dropIn, config] as IntegrityValues["files"]["sshd"] } })],
      ["files doubled", manifestWith({ files: { ...VALUES.files, sshd: [config, config] as IntegrityValues["files"]["sshd"] } })],
      ["drop-ins unsorted", manifestWith({ units: [{ ...VALUES.units[0], drop_ins: [dropIn, config] } as IntegrityValues["units"][number]] })],
      ["overlays unsorted", manifestWith({ overlays_unguarded: ["/var/b", "/var/a"] })],
      ["overlays doubled", manifestWith({ overlays_unguarded: ["/var/a", "/var/a"] })],
      ["epochs unsorted", manifestWith({}, { epochs: [EPOCHS[1], EPOCHS[0], EPOCHS[2]] as SealedManifest["epochs"] })],
      ["epochs doubled", manifestWith({}, { epochs: [EPOCHS[1], { ...EPOCHS[1], sha256: H("9") }] as SealedManifest["epochs"] })],
      ["special doubled", manifestWith({ special: [VALUES.special[0], { ...VALUES.special[0], mode: "2755" }] as IntegrityValues["special"] })],
      ["login doubled", manifestWith({ accounts: { ...VALUES.accounts, login: [VALUES.accounts.login[0], VALUES.accounts.login[0]] as IntegrityValues["accounts"]["login"] } })],
      ["units doubled", manifestWith({ units: [VALUES.units[0], VALUES.units[0]] as IntegrityValues["units"] })],
      ["docker group doubled", manifestWith({ docker_group: ["erika", "erika"] })],
      ["docker group reversed", manifestWith({ docker_group: ["max", "erika"] })],
      ["uid0 reversed", manifestWith({ accounts: { ...VALUES.accounts, uid0: ["toor", "root"] } })],
      ["root groups reversed", manifestWith({ accounts: { ...VALUES.accounts, root_groups: [{ group: "wheel", members: [] }, { group: "sudo", members: [] }] } })],
      ["login reversed", manifestWith({ accounts: { ...VALUES.accounts, login: [...VALUES.accounts.login].reverse() } })],
      ["units reversed", manifestWith({ units: [{ unit: "ssh.socket", fragment: null, drop_ins: [], environment_files: [] }, { unit: "docker.service", fragment: null, drop_ins: [], environment_files: [] }] })],
      ["special reversed", manifestWith({ special: [{ path: "/usr/bin/sudo", mode: "4755", owner: "root", group: "root", sha256: H("d"), caps: null }, { path: "/usr/bin/passwd", mode: "4755", owner: "root", group: "root", sha256: H("d"), caps: null }] })],
    ];
    for (const [label, value] of cases) {
      const result = SealedManifest.safeParse(value);
      expect(result.success, label).toBe(false);
      expect(result.error?.issues.map((issue) => issue.message).includes("sealed-list-not-sorted"), label).toBe(true);
    }
  });

  it("refuses a control or invisible character in every string field, and takes printable non-ASCII text (S2)", () => {
    expect(SealedManifest.safeParse(manifestWith(FULL)).error).toBeUndefined();
    const leaves = stringLeaves(FULL);
    // `refused` excludes `keys` in each of the three key files and `sha256` of a principals file, so one value holds
    // four string leaves fewer than the schema names: FULL takes `refused` once (ca_keys), `keys` twice and `sha256` once.
    expect(leaves).toHaveLength(stringLeafCount(IntegrityValues) - 4);
    for (const path of leaves) {
      for (const bad of BAD_CHARS) {
        const values = withLeaf(FULL, path, (text) => `${text}${bad}`);
        expect(parses(manifestWith(values as IntegrityValues)), `${path.join(".")} + U+${(bad.codePointAt(0) ?? 0).toString(16)}`).toBe(false);
      }
    }
    expect(parses(manifestWith({ ...FULL, units: [{ unit: "dienst-ä.service", fragment: null, drop_ins: [], environment_files: [] }] }))).toBe(true);
  });

  it("refuses a login account's sshd value that repeats the global one, so a report has one spelling (R3/S3)", () => {
    const login = VALUES.accounts.login[0];
    if (login === undefined) throw new Error("fixture");
    const withOwn = (changes: Record<string, unknown>): unknown => ({ ...MANIFEST, values: { ...VALUES, accounts: { ...VALUES.accounts, login: [{ ...login, ...changes }, ...VALUES.accounts.login.slice(1)] } } });
    for (const key of ["authorizedkeyscommand", "authorizedkeyscommanduser", "authorizedprincipalscommand", "authorizedprincipalscommanduser", "trustedusercakeys"]) {
      expect(parses(withOwn({ [key]: "none" })), key).toBe(false);
      expect(SealedManifest.safeParse(withOwn({ [key]: "none" })).error?.issues.map((issue) => issue.message), key).toContain("sealed-manifest-login-repeats-global");
      expect(parses(withOwn({ [key]: "/usr/local/bin/erfunden" })), key).toBe(true);
    }
  });

  it("sorts by code point as jq does: a path beyond the BMP after one of U+E000–U+FFFF", () => {
    const privateUse = "/var/lib/erfunden-";
    const astral = "/var/lib/erfunden-\u{1f512}";
    expect([privateUse, astral].sort()).toEqual([astral, privateUse]);
    expect(parses(manifestWith({ overlays_unguarded: [privateUse, astral] }))).toBe(true);
    expect(parses(manifestWith({ overlays_unguarded: [astral, privateUse] }))).toBe(false);
    expect(parses(manifestWith({ files: { ...VALUES.files, cron: [{ path: privateUse, sha256: H("9") }, { path: astral, sha256: H("9") }] } }))).toBe(true);
  });

  it("refuses a lone surrogate in a path and in a free string", () => {
    expect(parses(manifestWith({ overlays_unguarded: ["/var/lib/\ud83d"] }))).toBe(false);
    expect(parses(manifestWith({ units: [{ unit: "docker\udd12.service", fragment: null, drop_ins: [], environment_files: [] }] }))).toBe(false);
  });

  it("takes one signature per scope and refuses an unknown key or an invalid scope", () => {
    expect(ManifestSignature.safeParse({ scope: "acme", signature: "erfundene Signatur" }).success).toBe(true);
    expect(ManifestSignature.safeParse({ scope: "acme", signature: "erfundene Signatur", holder: "h-abcdefgh" }).success).toBe(false);
    for (const scope of ["Acme", "a", "acme/beta", ""]) expect(ManifestSignature.safeParse({ scope, signature: "erfundene Signatur" }).success, scope).toBe(false);
    expect(ManifestSignature.safeParse({ scope: "acme", signature: "x".repeat(4097) }).success).toBe(false);
  });

  it("refuses a standard entry without the strict one of its scope", () => {
    const result = SealedManifest.safeParse(manifestWith({}, { epochs: [EPOCHS[0], EPOCHS[2]] as SealedManifest["epochs"] }));
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(["sealed-manifest-standard-without-strict"]);
  });

  it("bounds the signed text at 32 KiB in UTF-8 bytes, also when it has fewer UTF-16 units (S11)", () => {
    expect(MAX_MANIFEST_BYTES).toBe(32_768);
    expect(ManifestText.safeParse("a".repeat(32_768)).success).toBe(true);
    expect(ManifestText.safeParse("a".repeat(32_769)).success).toBe(false);
    const umlauts = "ä".repeat(16_385);
    expect(umlauts.length).toBeLessThan(32_768);
    expect(ManifestText.safeParse(umlauts).success).toBe(false);
    const astral = "\u{1F512}".repeat(8_193);
    expect(astral.length).toBeLessThan(32_768);
    expect(ManifestText.safeParse(astral).success).toBe(false);
    expect(ManifestText.safeParse("").success).toBe(false);
  });

  it("reaches depth 8 at its deepest path, measured on the schema, and parses there; one level more is refused", () => {
    expect(containerDepth(SealedManifest, 1)).toBe(8);
    expect(VALUES.accounts.login[0]?.key_files[0]?.keys).toEqual([FP_A]);
    expect(parseSignedStatement(NAMESPACE, Buffer.from(canonicalJson(MANIFEST))).ok).toBe(true);
    const deeper = JSON.parse(canonicalJson(MANIFEST)) as { values: { accounts: { login: { key_files: { keys: unknown[] }[] }[] } } };
    const keyFile = deeper.values.accounts.login[0]?.key_files[0];
    if (keyFile === undefined) throw new Error("fixture without a key file");
    keyFile.keys = [[FP_A]];
    expect(parseSignedStatement(NAMESPACE, Buffer.from(canonicalJson(deeper)))).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
  });
});

describe("canonical bytes", () => {
  it("round-trips the canonical text and refuses another spelling or namespace", () => {
    const text = canonicalJson(MANIFEST);
    const withoutV = Object.fromEntries(Object.entries(MANIFEST).filter(([key]) => key !== "v"));
    const parsed = parseSignedStatement(NAMESPACE, Buffer.from(text, "utf8"));
    expect(parsed).toMatchObject({ ok: true, text });
    if (parsed.ok) expect(canonicalJson(parsed.statement)).toBe(text);
    expect(parseSignedStatement(NAMESPACE, Buffer.from(JSON.stringify(MANIFEST, null, 1)))).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
    expect(parseSignedStatement(NAMESPACE, Buffer.from(JSON.stringify({ ...withoutV, v: 1 })))).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
    expect(parseSignedStatement(NAMESPACE, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]))).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
    expect(parseSignedStatement("groundnote-sealed-dates", Buffer.from(text))).toEqual({ ok: false, code: "sealed-statement-invalid" });
    expect(parseSignedStatement(NAMESPACE, Buffer.from(canonicalJson({ ...MANIFEST, scope: "acme" })))).toEqual({ ok: false, code: "sealed-statement-invalid" });
  });
});

describe("compareIntegrity", () => {
  const CHANGES: Record<IntegrityField, (values: IntegrityValues) => IntegrityValues> = {
    image: (v) => ({ ...v, image: { ...v.image, id: `sha256:${H("e")}` } }),
    start: (v) => ({ ...v, start: { ...v.start, env_sha256: H("e") } }),
    accounts: (v) => ({ ...v, accounts: { ...v.accounts, uid0: ["root", "toor"] } }),
    files: (v) => ({ ...v, files: { ...v.files, pam: [{ path: "/etc/pam.d/sshd", sha256: H("e") }] } }),
    units: (v) => ({ ...v, units: [{ unit: "ssh.socket", fragment: null, drop_ins: [{ path: "/run/systemd/system/ssh.socket.d/x.conf", sha256: H("e") }], environment_files: [] }] }),
    containers: (v) => ({ ...v, containers: [...v.containers, { ...PROXY, name: "zz-fremd" }] }),
    stores: (v) => ({ ...v, stores: [{ path: "/var/lib/containerd", owner: "root", mode: "0777" }] }),
    overlays_unguarded: (v) => ({ ...v, overlays_unguarded: ["/var/lib/erfunden/merged"] }),
    snaps: (v) => ({ ...v, snaps: [{ name: "core22", revision: "x1" }] }),
    docker_group: (v) => ({ ...v, docker_group: ["erika", "max"] }),
    docker_socket: (v) => ({ ...v, docker_socket: { ...v.docker_socket, mode: "0666" } }),
    special: (v) => ({ ...v, special: [{ path: "/usr/bin/passwd", mode: "4755", owner: "root", group: "root", sha256: H("d"), caps: "cap_net_raw=ep" }] }),
  };

  it("answers ok for equal values", () => {
    expect(compareIntegrity({ v: 1, at: AT, values: VALUES }, MANIFEST)).toEqual({ ok: true });
  });

  for (const field of IntegrityField.options) {
    it(`names ${field} when it differs, and no value`, () => {
      const values = CHANGES[field](VALUES);
      expect(IntegrityReport.safeParse({ v: 1, at: AT, values }).success).toBe(true);
      expect(compareIntegrity({ v: 1, at: AT, values }, MANIFEST)).toEqual({ ok: false, code: "sealed-manifest-mismatch", fields: [field] });
    });
  }

  // S9 of the review of the Match blocks: a symlink in sshd_config.d whose target text stays while the file it leads to
  // changes differs by content_sha256 alone.
  it("names files when only the content behind a symlink of sshd changed", () => {
    const link = { path: "/etc/ssh/sshd_config.d/30-erfunden.conf", sha256: H("6") };
    const before = { ...VALUES, files: { ...VALUES.files, sshd: [...VALUES.files.sshd, { ...link, content_sha256: H("7") }] } };
    const after = { ...VALUES, files: { ...VALUES.files, sshd: [...VALUES.files.sshd, { ...link, content_sha256: H("8") }] } };
    const manifest = manifestWith(before);
    expect(compareIntegrity({ v: 1, at: AT, values: before }, manifest)).toEqual({ ok: true });
    expect(IntegrityReport.safeParse({ v: 1, at: AT, values: after }).success).toBe(true);
    expect(compareIntegrity({ v: 1, at: AT, values: after }, manifest)).toEqual({ ok: false, code: "sealed-manifest-mismatch", fields: ["files"] });
  });

  it("names every field that differs in the order of the schema", () => {
    const values = CHANGES.special(CHANGES.image(CHANGES.docker_socket(VALUES)));
    expect(compareIntegrity({ v: 1, at: AT, values }, MANIFEST)).toEqual({ ok: false, code: "sealed-manifest-mismatch", fields: ["image", "docker_socket", "special"] });
  });
});

describe("entryDiff", () => {
  it("shows every entry of every non-empty group for the first manifest", () => {
    const diff = entryDiff(null, MANIFEST);
    expect(diff.map((group) => group.group)).toEqual(["image", "start", "accounts", "files", "units", "containers", "stores", "snaps", "docker_group", "docker_socket", "special", "epochs"]);
    expect(diff.every((group) => group.removed.length === 0 && group.changed.length === 0)).toBe(true);
    expect(diff.find((group) => group.group === "epochs")?.added.map((entry) => entry.key)).toEqual(["acme/standard", "acme/strict", "beta/strict"]);
    expect(diff.find((group) => group.group === "accounts")?.added.map((entry) => entry.key)).toEqual(["uid0:root", "root_groups:sudo", "sshd", "ca_keys", "login:erika", "login:root"]);
  });

  it("names each entry added, removed and changed, marks a snap revision with x, and shows no value outside them", () => {
    const next = manifestWith(
      {
        files: { ...VALUES.files, sshd: [...VALUES.files.sshd, { path: "/etc/ssh/sshd_config.d/99-neu.conf", sha256: H("1") }] },
        containers: [PROXY],
        snaps: [{ name: "core22", revision: "1663" }, { name: "lxd", revision: "x2" }, { name: "zz-datei", revision: "x1" }],
        docker_socket: { ...VALUES.docker_socket, mode: "0666" },
      },
      { seq: 4, epochs: [EPOCHS[0], { ...EPOCHS[1], epoch: 2, sha256: H("7") }, EPOCHS[2]] as SealedManifest["epochs"] },
    );
    const diff = entryDiff(MANIFEST, next);
    expect(diff.map((group) => group.group)).toEqual(["files", "containers", "snaps", "docker_socket", "epochs"]);
    const of = (name: string): (typeof diff)[number] | undefined => diff.find((group) => group.group === name);
    expect(of("files")).toMatchObject({ added: [{ key: "sshd:/etc/ssh/sshd_config.d/99-neu.conf", outsideStore: false }], removed: [], changed: [] });
    expect(of("containers")).toMatchObject({ added: [], removed: [{ key: "groundnote" }], changed: [] });
    expect(of("snaps")).toMatchObject({
      added: [{ key: "zz-datei", value: { name: "zz-datei", revision: "x1" }, outsideStore: true }],
      removed: [],
      changed: [{ key: "lxd", before: { name: "lxd", revision: "29619" }, after: { name: "lxd", revision: "x2" }, outsideStore: true }],
    });
    expect(of("docker_socket")?.changed).toEqual([{ key: "docker_socket", before: VALUES.docker_socket, after: next.values.docker_socket, outsideStore: false }]);
    expect(of("epochs")?.changed.map((entry) => entry.key)).toEqual(["acme/strict"]);
    const shown = JSON.stringify(diff);
    for (const unchanged of ["/etc/ssh/sshd_config\"", "10-erfunden.conf", "core22", "/usr/bin/passwd", "erika", "proxy", "beta"]) expect(shown, unchanged).not.toContain(unchanged);
  });

  it("does not mark a store revision, and a removed snap is never marked", () => {
    const next = manifestWith({ snaps: [{ name: "core22", revision: "1700" }] });
    const snaps = entryDiff(MANIFEST, next).find((group) => group.group === "snaps");
    expect(snaps?.changed).toEqual([{ key: "core22", before: { name: "core22", revision: "1663" }, after: { name: "core22", revision: "1700" }, outsideStore: false }]);
    expect(snaps?.removed).toEqual([{ key: "lxd", value: { name: "lxd", revision: "29619" }, outsideStore: false }]);
  });

  it("answers nothing for the same manifest", () => {
    expect(entryDiff(MANIFEST, MANIFEST)).toEqual([]);
  });
});

describe("manifestEpochs", () => {
  const PINS: ManifestPins = { strict: [{ epoch: 1, sha256: H("1") }, { epoch: 2, sha256: H("2") }], standard: [{ epoch: 1, sha256: H("3") }] };
  const naming = (entries: SealedManifest["epochs"]): SealedManifest => manifestWith({}, { epochs: entries });

  it("answers equal, behind, ahead and fork per tier", () => {
    expect(manifestEpochs(naming([{ scope: "acme", tier: "standard", epoch: 1, sha256: H("3") }, { scope: "acme", tier: "strict", epoch: 2, sha256: H("2") }]), "acme", PINS)).toEqual({ strict: "equal", standard: "equal" });
    expect(manifestEpochs(naming([{ scope: "acme", tier: "strict", epoch: 1, sha256: H("1") }]), "acme", PINS)).toEqual({ strict: "behind", standard: "behind" });
    expect(manifestEpochs(naming([{ scope: "acme", tier: "standard", epoch: 2, sha256: H("9") }, { scope: "acme", tier: "strict", epoch: 3, sha256: H("9") }]), "acme", PINS)).toEqual({ strict: "ahead", standard: "ahead" });
    expect(manifestEpochs(naming([{ scope: "acme", tier: "standard", epoch: 1, sha256: H("9") }, { scope: "acme", tier: "strict", epoch: 2, sha256: H("9") }]), "acme", PINS)).toEqual({ strict: "fork", standard: "fork" });
    expect(manifestEpochs(naming([{ scope: "acme", tier: "strict", epoch: 1, sha256: H("9") }]), "acme", PINS).strict).toBe("fork");
  });

  it("is a fork for an epoch at or below the pin that the own history lacks", () => {
    const fromTwo: ManifestPins = { strict: [{ epoch: 2, sha256: H("2") }], standard: [] };
    expect(manifestEpochs(naming([{ scope: "acme", tier: "strict", epoch: 1, sha256: H("1") }]), "acme", fromTwo).strict).toBe("fork");
  });

  it("is ahead with nothing pinned, and null where neither names the tier", () => {
    const none: ManifestPins = { strict: [], standard: [] };
    expect(manifestEpochs(naming([{ scope: "acme", tier: "strict", epoch: 1, sha256: H("1") }]), "acme", none)).toEqual({ strict: "ahead", standard: null });
    expect(manifestEpochs(naming([{ scope: "beta", tier: "strict", epoch: 1, sha256: H("1") }]), "acme", none)).toEqual({ strict: null, standard: null });
    expect(manifestEpochs(naming([{ scope: "beta", tier: "strict", epoch: 2, sha256: H("2") }]), "acme", PINS)).toEqual({ strict: "behind", standard: "behind" });
  });
});

describe("manifestSeq", () => {
  const last = { seq: 3, sha256: H("a") };

  it("takes a seq above the last, or the same bytes again", () => {
    expect(manifestSeq(null, last)).toEqual({ ok: true, repeat: false });
    expect(manifestSeq(last, { seq: 4, sha256: H("b") })).toEqual({ ok: true, repeat: false });
    expect(manifestSeq(last, { seq: 3, sha256: H("a") })).toEqual({ ok: true, repeat: true });
  });

  it("refuses a lower seq and the same seq with other bytes", () => {
    expect(manifestSeq(last, { seq: 2, sha256: H("a") })).toEqual({ ok: false, code: "sealed-manifest-seq" });
    expect(manifestSeq(last, { seq: 3, sha256: H("b") })).toEqual({ ok: false, code: "sealed-manifest-seq" });
  });
});

describe("verifyManifestScope (Q14)", () => {
  type Keys = Awaited<ReturnType<typeof chainKeys>>;
  const scoped = async (): Promise<{ a: Keys; b: Keys; strictA: StrictRecipientSet; strictB: StrictRecipientSet }> => {
    const a = await chainKeys();
    const b = await chainKeys();
    return { a, b, strictA: strictSet(a, 1), strictB: { ...strictSet(b, 1), scope: "beta" } };
  };
  const context = (): ManifestContext & { verify: Mock<typeof verifySshSignature> } => ({ keygen: KEYGEN, instance: "inst-a", now: NOW, verify: vi.fn(verifySshSignature) });
  /** The hash MANIFEST names for the strict epoch of the set's scope. */
  const named = (set: StrictRecipientSet): { set: StrictRecipientSet; sha256: string } => ({ set, sha256: set.scope === "beta" ? H("0") : H("f") });
  const check = (
    ctx: ManifestContext,
    set: StrictRecipientSet,
    signed: { bytes: Uint8Array; signature: string },
    newest: readonly SealedSigner[] = set.signers,
    holderKeys: readonly SshPublicKey[] = [],
  ): ReturnType<typeof verifyManifestScope> => verifyManifestScope(ctx, named(set), newest, holderKeys, signed.bytes, signed.signature);

  it("accepts a signer of the scope's strict chain and fails for the other scope", async () => {
    const { a, strictA, strictB } = await scoped();
    const signed = signStatement(a.online, NAMESPACE, MANIFEST);
    const ctx = context();
    expect(await check(ctx, strictA, signed)).toMatchObject({ ok: true, manifest: { seq: 3 }, signer: { role: "online" } });
    expect(await check(ctx, strictB, signed)).toEqual({ ok: false, code: "sealed-not-a-signer" });
  });

  it("does not count a signer of B's strict chain for A", async () => {
    const { b, strictA, strictB } = await scoped();
    const signed = signStatement(b.recovery, NAMESPACE, MANIFEST);
    expect(await check(context(), strictB, signed)).toMatchObject({ ok: true, signer: { role: "recovery" } });
    expect(await check(context(), strictA, signed)).toEqual({ ok: false, code: "sealed-not-a-signer" });
  });

  it("does not count a holder's signing_key or auth_key", async () => {
    const { a, strictA } = await scoped();
    expect(await check(context(), strictA, signStatement(a.interactiveKey, NAMESPACE, MANIFEST))).toEqual({ ok: false, code: "sealed-not-a-signer" });
    const authKey = sshKey("ed25519");
    expect(await check(context(), strictA, signStatement(authKey, NAMESPACE, MANIFEST), strictA.signers, [authKey.publicKey])).toEqual({ ok: false, code: "sealed-not-a-signer" });
  });

  it("does not count a strict signer that is also a holder's signing_key or auth_key", async () => {
    const { a, strictA } = await scoped();
    const overlapping: StrictRecipientSet = { ...strictA, signers: [{ key: a.interactiveKey.publicKey, role: "online" }, { key: a.recovery.publicKey, role: "recovery" }] };
    expect(await check(context(), overlapping, signStatement(a.interactiveKey, NAMESPACE, MANIFEST))).toEqual({ ok: false, code: "sealed-not-a-signer" });
    const byOnline = signStatement(a.online, NAMESPACE, MANIFEST);
    expect((await check(context(), strictA, byOnline)).ok).toBe(true);
    expect(await check(context(), strictA, byOnline, strictA.signers, [a.online.publicKey])).toEqual({ ok: false, code: "sealed-not-a-signer" });
  });

  it("counts only a signer the newest pinned strict epoch still names (S4, S19)", async () => {
    const { a, strictA } = await scoped();
    const replacement = sshKey("ecdsa");
    const newest: SealedSigner[] = [{ key: replacement.publicKey, role: "online" }, { key: a.recovery.publicKey, role: "recovery" }];
    expect(await check(context(), strictA, signStatement(a.online, NAMESPACE, MANIFEST), newest)).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(await check(context(), strictA, signStatement(a.recovery, NAMESPACE, MANIFEST), newest)).toMatchObject({ ok: true, signer: { role: "recovery" } });
    expect(await check(context(), strictA, signStatement(replacement, NAMESPACE, MANIFEST), newest)).toEqual({ ok: false, code: "sealed-not-a-signer" });
  });

  it("refuses a manifest that does not name the scope's pinned strict epoch, or names it with another hash, before any spawn", async () => {
    const { a, b, strictA, strictB } = await scoped();
    const ctx = context();
    const onlyAcme = signStatement(b.online, NAMESPACE, manifestWith({}, { epochs: [EPOCHS[1]] as SealedManifest["epochs"] }));
    expect(await check(ctx, strictB, onlyAcme)).toEqual({ ok: false, code: "sealed-manifest-scope-signature" });
    const signedA = signStatement(a.online, NAMESPACE, MANIFEST);
    expect(await check(ctx, strictSet(a, 2), signedA)).toEqual({ ok: false, code: "sealed-manifest-scope-signature" });
    expect(await verifyManifestScope(ctx, { set: strictA, sha256: H("9") }, strictA.signers, [], signedA.bytes, signedA.signature)).toEqual({ ok: false, code: "sealed-chain-fork" });
    expect(ctx.verify).not.toHaveBeenCalled();
  });

  it("never spawns after a failed cheap check", async () => {
    const { a, strictA } = await scoped();
    const ctx = context();
    const sign = (statement: unknown): { bytes: Uint8Array; signature: string } => signStatement(a.online, NAMESPACE, statement);
    const special = Array.from({ length: 300 }, (_, i) => ({ path: `/usr/bin/erfunden-${String(i).padStart(4, "0")}`, mode: "4755", owner: "root", group: "root", sha256: H("d"), caps: null }));
    const tooLarge = Buffer.from(canonicalJson(manifestWith({ special })));
    expect(tooLarge.byteLength).toBeGreaterThan(MAX_MANIFEST_BYTES);
    expect(parseSignedStatement(NAMESPACE, tooLarge).ok).toBe(true);
    const cases: [{ bytes: Uint8Array; signature: string }, string][] = [
      [{ bytes: tooLarge, signature: sshSign(a.online, NAMESPACE, tooLarge) }, "sealed-statement-invalid"],
      [{ bytes: Buffer.from(JSON.stringify(MANIFEST, null, 1)), signature: sign(MANIFEST).signature }, "sealed-statement-not-canonical"],
      [sign({ ...MANIFEST, seq: 0 }), "sealed-statement-invalid"],
      [sign({ ...MANIFEST, instance: "inst-b" }), "sealed-wrong-instance"],
      [sign({ ...MANIFEST, at: "2026-11-15T10:07:00Z" }), "sealed-statement-future"],
    ];
    for (const [signed, code] of cases) expect(await check(ctx, strictA, signed), code).toEqual({ ok: false, code });
    expect(ctx.verify).not.toHaveBeenCalled();
  });

  it("refuses a signature over other bytes or under another namespace after one spawn each", async () => {
    const { a, strictA } = await scoped();
    const ctx = context();
    const bytes = Buffer.from(canonicalJson(MANIFEST));
    const other = sshSign(a.online, NAMESPACE, Buffer.from(canonicalJson({ ...MANIFEST, seq: 4 })));
    expect(await check(ctx, strictA, { bytes, signature: other })).toEqual({ ok: false, code: "sealed-signature-invalid" });
    expect(await check(ctx, strictA, { bytes, signature: sshSign(a.online, "groundnote-sealed-dates", bytes) })).toEqual({ ok: false, code: "sealed-signature-invalid" });
    expect(await check(ctx, strictA, { bytes, signature: "kein Armor" })).toEqual({ ok: false, code: "sealed-signature-malformed" });
    expect(ctx.verify).toHaveBeenCalledTimes(3);
  });

  it("throws for a strict chain of another instance", async () => {
    const { a, strictA } = await scoped();
    await expect(check(context(), { ...strictA, instance: "inst-b" }, signStatement(a.online, NAMESPACE, MANIFEST))).rejects.toThrow(/another instance/);
  });
});
