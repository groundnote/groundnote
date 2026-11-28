import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, onTestFinished, type TestContext } from "vitest";
import { IntegrityReport } from "../../src/sealed/statements.js";
import { DEBIAN_SSHD_CONFIG } from "../support/debian-sshd-config.js";
import { requireReporterTools } from "../support/reporter-tools.js";

/**
 * The reporter of 16.16 (4f-1b) with `--fixture <dir>`: a fake root tree under `root/`, recorded answers of docker,
 * sshd, systemctl, getent, findmnt and getfacl under `answers/`, `security.capability` values in `xattrs` (beside the
 * real ones), and a `bin/` that is the script's whole PATH:
 * every real tool is a shim that records its argv in `argv.log` before it runs the tool, so the log holds every child
 * process of the run. Never as root: the script refuses a fixture for uid 0.
 */

const SCRIPT = join(import.meta.dirname, "../../deploy/integrity-reporter/groundnote-integrity-report");
const REAL_TOOLS = ["bash", "jq", "perl", "ssh-keygen", "find", "stat", "timeout", "sha256sum", "od", "cat", "readlink", "mktemp", "chmod", "mv", "rm", "date", "sleep"];

function realPath(tool: string): string | null {
  for (const dir of ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin"]) {
    if (existsSync(join(dir, tool))) return join(dir, tool);
  }
  return null;
}

/** A tool the suite needs; only called once skipReason found every one. */
function real(tool: string): string {
  const path = realPath(tool);
  if (path === null) throw new Error(`${tool} is missing`);
  return path;
}

function skipReason(): string | null {
  if (process.platform !== "linux") return `needs Linux with GNU find, stat and coreutils; this is ${process.platform}`;
  const missing = REAL_TOOLS.filter((tool) => realPath(tool) === null);
  if (missing.length > 0) return `needs ${missing.join(", ")}`;
  const gnu = spawnSync(realPath("find") ?? "find", ["--version"], { encoding: "utf8" }).stdout;
  if (!gnu.includes("GNU findutils")) return "needs GNU find";
  // KEY_PL resolves every path by openat2 and exits 70 without it (S41).
  const openat2 = spawnSync(realPath("perl") ?? "perl", ["-e", 'my ($p, $h) = ("/", pack("QQQ", 0x200000, 0, 2)); my $fd = syscall(437, -100, $p, $h, 24); exit($fd >= 0 ? 0 : 1);']);
  return openat2.status === 0 ? null : "needs openat2 (Linux 5.6, not refused by seccomp)";
}

const SKIP = requireReporterTools(process.env, skipReason());
const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");
const hmac = (key: Buffer, text: string): string => createHmac("sha256", key).update(text, "utf8").digest("hex");

// Invented test keys: KEY1 starts with 0x36 and 0x5c, so the inner and the outer pad each meet a zero byte.
const KEY1 = Buffer.from([0x36, 0x5c, 0x00, ...Array.from({ length: 29 }, (_, i) => i + 1)]);
const KEY2 = Buffer.alloc(32, 0xa5);
const DIGEST = (digit: string): string => `sha256:${digit.repeat(64)}`;
const SECCOMP = '{"defaultAction":"SCMP_ACT_ERRNO"}';
// beta's own profile sorts before SECCOMP, so the groundnote container's profile is not the first of the list.
const SECCOMP_BETA = '{"defaultAction":"SCMP_ACT_ALLOW"}';
// security.capability as the kernel stores it (little endian): magic with revision and the effective flag, then
// permitted and inheritable per 32 capabilities. v2 is what root sets; v3 adds the rootid of the user namespace it
// was set in, here an account's uid 1000, so it has no effect on the host. Both name cap_net_raw (13).
const CAPS_V2_NET_RAW = "01000002" + "00200000" + "00000000" + "00000000" + "00000000";
const CAPS_V3_ROOTID_1000 = "01000003" + "00200000" + "00000000" + "00000000" + "00000000" + "e8030000";
const CIFS_OPTIONS = { type: "cifs", device: "//192.0.2.10/backups", o: "username=demo,password=invented-cifs-pw", "\u{1F600}": "astral", "�": "bmp" };
const ARGS = ["serve", "--token=invented-arg-secret", "del:\u007f"];
const ENV = ["PATH=/usr/bin", "GN_SECRET=invented-env-secret"];

/** The reporter's canonical form (S24, R13) as fixed vectors: jq writes DEL as `\u007f` and sorts keys by code point. */
const VECTORS = {
  args: { text: '["serve","--token=invented-arg-secret","del:\\u007f"]', sha256: "58be0c97acc280ed5f061bdb5d3bf0f9bcac1bd893d02d76430ef65b9e7e4355" },
  env: { text: '["GN_SECRET=invented-env-secret","PATH=/usr/bin"]', sha256: "8344cc5ff41d540661f9769e34b0846cf8245bb5622540c492e6601a7cd24195" },
  options: {
    text: '{"o":"username=demo,password=invented-cifs-pw","�":"bmp","\u{1F600}":"astral"}',
    key1: "12cd91095ff4c7b80cf1d3df8fe8678eb8bc8ef81ec1d0ae88b9430883909ddb",
    key2: "b98cb221330b49bb9665f0d06c27289b56fef72dab538e9cd6e25b4ff51ba83e",
  },
};

interface FixtureOptions {
  key?: Buffer | null;
  keyMode?: number;
  args?: readonly string[];
  env?: readonly string[];
  owners?: readonly string[];
  overlays?: readonly { target: string; lower?: string; upper?: string }[];
  config?: string;
  slowWalk?: boolean;
  /** The walk is killed by SIGKILL at once, as the kernel does at the unit's MemoryMax. */
  killWalk?: boolean;
  /** A jq run with this program is killed by SIGKILL. */
  killJq?: string;
  /** The walk's own memory budget in MiB instead of 192. */
  walkMemoryMib?: number;
  /** Further `<host path>\t<hex of security.capability>` lines the walker takes instead of the file's own xattr. */
  xattrs?: readonly string[];
  /** A host path moved away just before its stat (S4 of the review). */
  vanishOnStat?: string;
  /** A host path moved away just after its stat, so its open finds nothing. */
  vanishAfterStat?: string;
  /** The text of /proc/sys/fs/protected_hardlinks, null for none; default `1`. */
  hardlinks?: string | null;
  /** After each walk of a mount, `mv` the first host path onto the second. */
  swapAfterWalk?: readonly [string, string];
  bobKeys?: "zero" | "fifo" | "big" | "proc" | "foreign-symlink" | "alice-target" | "root-link" | "ssh-loop" | "ssh-magic";
  /** sshd names /mnt/nosuidfs/keys/bob for bob, below a directory the run cannot search (EACCES). */
  bobKeysUnseen?: boolean;
  /** bob's authorized_keys as a regular file with this text. */
  bobKeyText?: string;
  /** This many crontabs with long names in the cron spool, to pass the report's 64 KiB. */
  cronFiles?: number;
  /** sshd names `.ssh/principals` for bob: a FIFO, a regular file, or a file below `~/.ssh` as a symlink into alice's directory. */
  bobPrincipals?: "fifo" | "regular" | "symlinked-ssh" | "root-link" | "big";
  /** The run may take the rights of an account to open its files (fixture/switch), as a runner with CAP_SETUID can. */
  switchRights?: boolean;
  /** Perl code put before KEY_PL in every run of it (fixture/key-hook). */
  keyHook?: string;
  /** Further passwd lines. */
  passwd?: string[];
  /** The directory the fixture lies in, tmpdir() by default. */
  under?: string;
  groupWritable?: string;
  oldReport?: string;
  /** Further `<host path>\t<ACL entry>` answers of getfacl. */
  acl?: readonly string[];
  /** /etc/ssh/sshd_config.d/20-invented.conf (or `sshdConfName`) with this text. */
  sshdConf?: string;
  /** Another name in /etc/ssh/sshd_config.d for `sshdConf`. */
  sshdConfName?: string;
  /** A FIFO of this name in /etc/ssh/sshd_config.d. */
  sshdFifo?: string;
  /** /etc/ssh/sshd_config.d/30-invented.conf (or with `main` /etc/ssh/sshd_config) as a symlink to a file of this kind and mode. */
  sshdLink?: { kind?: "file" | "fifo" | "dir" | "device"; mode?: number; way?: "plain" | "open-dir" | "hop"; closed?: boolean; sticky?: boolean; main?: boolean };
  /** sshd_config.d without its default 10-invented.conf. */
  sshdDirEmpty?: boolean;
  /** Host paths of the sshd configuration with these modes, set after the tree is built. */
  sshdModes?: Record<string, number>;
  /** Perl code put before SSHD_PL when it reads a file of the configuration (fixture/sshd-hook). */
  sshdHook?: string;
  /** The listing of sshd_config.d in check_sshd_match ends with 3 (fixture/find-fails). */
  findFails?: boolean;
  /** `sshd -T -C user=<account>` answers per account, as a Match User block gives them. */
  sshdAnswers?: Record<string, string>;
  /** /etc/ssh/sshd_config with this text instead of the default. */
  sshdMain?: string;
  /** /etc/ssh/sshd_config.d as a symlink to a directory beside it. */
  sshdDirLink?: boolean;
  /** The global `sshd -T` answer with this text instead of the default. */
  sshdGlobal?: string;
  /** `systemctl show` answers by unit name, beside the default one of docker.service. */
  units?: Record<string, string>;
  /** The answer of `systemctl show-environment`. */
  managerEnv?: string;
  /** `busctl get-property` answers by property name; a property without one fails, as does every one with `busctlFails`. */
  busctl?: Record<string, string>;
  busctlFails?: boolean;
  /** Further host files (an EnvironmentFile, /proc/<pid>/cmdline, nsswitch.conf, sssd.conf) with this content. */
  hostFiles?: Record<string, string>;
  /** Further host paths as symlinks to these (relative) targets, made after `hostFiles`. */
  hostLinks?: Record<string, string>;
  /** Further entries of the mount table of PID 1 (findmnt), `vfs` by default `rw,nosuid,nodev,relatime` as FUSE has it. */
  mounts?: readonly { target: string; fstype: string; options: string; vfs?: string }[];
  /**
   * The sshd of this MainPID in a mount namespace of its own (`same`: in PID 1's), whose table holds these further
   * mounts; `swap` moves it into another namespace right after findmnt read the table, `gone` ends it before findmnt
   * reads it.
   */
  sshdNamespace?: { pid: number; mounts: readonly { target: string; fstype: string; options: string }[]; same?: boolean; swap?: boolean; gone?: boolean };
}

/** The global commands and their users, none set. */
const SSHD_COMMANDS_NONE = { authorizedkeyscommanduser: "none", authorizedprincipalscommand: "none", authorizedprincipalscommanduser: "none" };

/** A login account's own sshd values where they equal the global ones: never repeated (R3/S3). */
const OWN_AS_GLOBAL = { authorizedkeyscommand: null, authorizedkeyscommanduser: null, authorizedprincipalscommand: null, authorizedprincipalscommanduser: null, trustedusercakeys: null, ca_keys: null };

/** The global `sshd -T` answer of the default fixture: a CA with a principals file, no command. */
const SSHD_GLOBAL = "port 22\nauthorizedkeysfile .ssh/authorized_keys\nauthorizedkeyscommand none\nauthorizedkeyscommanduser none\nauthorizedprincipalscommand none\nauthorizedprincipalscommanduser none\ntrustedusercakeys /etc/ssh/ca.pub\nauthorizedprincipalsfile /etc/ssh/principals/%u\n";

/** The values of `sshd -T` every per-account answer repeats from the global one, as sshd prints all of them. */
const SSHD_GLOBAL_REST = "authorizedkeyscommand none\nauthorizedkeyscommanduser none\nauthorizedprincipalscommand none\nauthorizedprincipalscommanduser none\ntrustedusercakeys /etc/ssh/ca.pub\n";

/** The text of the file a symlink in sshd_config.d leads to (`sshdLink`). */
const SSHD_LINK_TEXT = "PermitRootLogin no\n";
/** The fixture's /etc/ssh/sshd_config unless `sshdMain` names another. */
const SSHD_MAIN_DEFAULT = "AuthorizedKeysFile .ssh/authorized_keys\nInclude /etc/ssh/sshd_config.d/*.conf\n";

interface Run {
  dir: string;
  root: string;
  status: number | null;
  stderr: string;
  report: string | null;
  argv: string;
}

function container(name: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    Id: name.padEnd(64, "0").replace(/[^0-9a-f]/g, "e").slice(0, 64),
    Name: `/${name}`,
    State: { Running: true },
    Path: "/bin/sh",
    Args: [],
    Config: { Image: "busybox:1.36", User: "", Env: [] },
    HostConfig: { Privileged: false, ReadonlyRootfs: false, NetworkMode: "bridge", PidMode: "", IpcMode: "private", UsernsMode: "", CapAdd: null, CapDrop: null, SecurityOpt: null, Devices: [], Sysctls: null },
    NetworkSettings: { Ports: {} },
    Mounts: [],
    Image: DIGEST("3"),
    ...extra,
  };
}

function containers(options: FixtureOptions): Record<string, unknown>[] {
  const own = container("groundnote", {
    Image: DIGEST("1"),
    Path: "/usr/local/bin/docker-entrypoint.sh",
    Args: options.args ?? ARGS,
    Config: { Image: `ghcr.io/groundnote/groundnote@${DIGEST("2")}`, User: "node", Env: options.env ?? ENV },
    HostConfig: {
      Privileged: false, ReadonlyRootfs: true, NetworkMode: "groundnote-net", PidMode: "", IpcMode: "private", UsernsMode: "",
      CapAdd: null, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true", `seccomp=${SECCOMP}`], Devices: [],
      Sysctls: { "net.ipv4.ip_unprivileged_port_start": "0" },
    },
    NetworkSettings: { Ports: { "8787/tcp": [{ HostIp: "127.0.0.1", HostPort: "8787" }], "9000/tcp": null } },
    Mounts: [
      { Type: "bind", Source: "/srv/gn/groundnote.json", Destination: "/app/groundnote.json", RW: false },
      { Type: "volume", Name: "groundnote-data", Source: "/var/lib/docker/volumes/groundnote-data/_data", Destination: "/data", RW: true, Driver: "local" },
      { Type: "volume", Name: "backups-cifs", Source: "/var/lib/docker/volumes/backups-cifs/_data", Destination: "/backups", RW: true, Driver: "local" },
      { Type: "bind", Source: "/var/lib/groundnote-integrity", Destination: "/var/lib/groundnote-integrity", RW: false },
      { Type: "tmpfs", Source: "", Destination: "/tmp", RW: true },
    ],
  });
  const tool = container("zz-tool", {
    Image: DIGEST("3"),
    HostConfig: { Privileged: true, ReadonlyRootfs: false, NetworkMode: "host", PidMode: "host", IpcMode: "host", UsernsMode: "host", CapAdd: ["SYS_ADMIN"], CapDrop: null, SecurityOpt: ["seccomp=unconfined", "apparmor=unconfined"], Devices: [], Sysctls: null },
    Mounts: [{ Type: "bind", Source: "/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }],
  });
  const alpha = container("alpha", {
    Image: DIGEST("5"),
    Config: { Image: "local-build", User: "", Env: [] },
    HostConfig: { Privileged: false, ReadonlyRootfs: false, NetworkMode: "bridge", PidMode: "", IpcMode: "private", UsernsMode: "", CapAdd: null, CapDrop: null, SecurityOpt: null, Devices: [{ PathOnHost: "/dev/fuse", PathInContainer: "/dev/fuse", CgroupPermissions: "rwm" }], Sysctls: null },
  });
  const beta = container("beta", {
    HostConfig: { Privileged: false, ReadonlyRootfs: false, NetworkMode: "bridge", PidMode: "", IpcMode: "private", UsernsMode: "", CapAdd: null, CapDrop: null, SecurityOpt: [`seccomp=${SECCOMP_BETA}`], Devices: [], Sysctls: null },
  });
  return [tool, own, alpha, beta];
}

function sshKey(): { line: string; fingerprint: string } {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const field = (data: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, data.length]), data]);
  const blob = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]);
  return { line: `ssh-ed25519 ${blob.toString("base64")} invented@example`, fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}` };
}

const KEYS = { root: sshKey(), alice: sshKey(), aliceExtra: sshKey(), ca: sshKey(), rootOnly: sshKey() };

function put(root: string, path: string, content: string | Buffer, mode = 0o644): void {
  mkdirSync(dirname(join(root, path)), { recursive: true, mode: 0o755 });
  writeFileSync(join(root, path), content);
  chmodSync(join(root, path), mode);
}

function dir(root: string, path: string, mode = 0o755): void {
  mkdirSync(join(root, path), { recursive: true, mode: 0o755 });
  chmodSync(join(root, path), mode);
}

/** A shim records `<name> <args…>` NUL-separated with a closing newline, then runs the real tool. */
function shim(bin: string, log: string, name: string, body: string): void {
  writeFileSync(join(bin, name), `#!${real("bash")}\nprintf '%s\\0' ${name} "$@" >>'${log}'\nprintf '\\n' >>'${log}'\n${body}\n`, { mode: 0o755 });
}

function fakes(fixture: string, bin: string, log: string): void {
  const jq = real("jq");
  const answers = join(fixture, "answers");
  for (const tool of REAL_TOOLS.filter((name) => !["bash", "perl", "stat", "sleep", "find"].includes(name))) shim(bin, log, tool, `exec ${real(tool)} "$@"`);
  // find-fails: the listing of sshd_config.d that check_sshd_match reads through a process substitution ends with 3.
  shim(bin, log, "find", [
    `${real("find")} "$@"; rc=$?`,
    `if [[ -e '${fixture}/find-fails' && "$1" == '${fixture}/root/etc/ssh/sshd_config.d' && "\${!#}" == -print0 ]]; then exit 3; fi`,
    "exit $rc",
  ].join("\n"));
  // The walk is `perl -e <walker> -- walk …`: slow makes it hang, swap moves a file once it is done. KEY_PL is
  // `perl -e <code> -- <path> … keys|hash <rights>`: key-hook puts code of the fixture before it. SSHD_PL on a symlink
  // is `perl -e <code> -- <path> <full path> <uid> <owners> <root>`: sshd-hook puts code before it.
  shim(bin, log, "perl", [
    `if [[ -e '${fixture}/key-hook' && "$3" == "--" && ( "\${10}" == keys || "\${10}" == hash ) ]]; then exec ${real("perl")} -e "$(<'${fixture}/key-hook')" "$@"; fi`,
    `if [[ -e '${fixture}/sshd-hook' && "$3" == "--" && $# -eq 8 && "$8" == '${fixture}/root' ]]; then exec ${real("perl")} -e "$(<'${fixture}/sshd-hook')" "$@"; fi`,
    'if [[ "$3" != "--" || "$4" != "walk" ]]; then exec ' + real("perl") + ' "$@"; fi',
    `if [[ -e '${fixture}/slow' ]]; then exec ${real("sleep")} 600; fi`,
    `if [[ -e '${fixture}/kill-walk' ]]; then kill -KILL $$; fi`,
    `${real("perl")} "$@"; rc=$?`,
    `if [[ -e '${fixture}/swap' ]]; then read -r src dst <'${fixture}/swap'; ${real("mv")} -f "${fixture}/root$src" "${fixture}/root$dst" 2>/dev/null; fi`,
    "exit $rc",
  ].join("\n"));
  // vanish-on-stat names a host path that is moved away just before its stat, the race of S4.
  shim(bin, log, "stat", [
    `if [[ -f '${fixture}/vanish-on-stat' ]]; then read -r gone <'${fixture}/vanish-on-stat'; if [[ "\${!#}" == "${fixture}/root$gone" && -e "\${!#}" ]]; then ${real("mv")} -f "\${!#}" "\${!#}.gone"; fi; fi`,
    `${real("stat")} "$@"; rc=$?`,
    `if [[ -f '${fixture}/vanish-after-stat' ]]; then read -r gone <'${fixture}/vanish-after-stat'; if [[ "\${!#}" == "${fixture}/root$gone" && -e "\${!#}" ]]; then ${real("mv")} -f "\${!#}" "\${!#}.gone"; fi; fi`,
    "exit $rc",
  ].join("\n"));
  shim(bin, log, "docker", [
    `A='${answers}'`,
    'case "$1" in',
    `  ps) ${jq} -r '.[] | select(.State.Running) | .Id' "$A/containers.json" ;;`,
    `  inspect) shift 4; ${jq} '[.[] | . as $c | select($ARGS.positional | any(. == $c.Id or "/" + . == $c.Name))]' "$A/containers.json" --args "$@" ;;`,
    `  volume) ${jq} --arg n "$4" '[.[$n]]' "$A/volumes.json" ;;`,
    `  image) ${jq} -c --arg i "$6" '.[$i] // []' "$A/images.json" ;;`,
    `  info) cat "$A/docker-info.json" ;;`,
    "  *) exit 64 ;;",
    "esac",
  ].join("\n"));
  // kill-jq names a jq program; the jq that gets it is killed by SIGKILL, as the kernel's OOM killer would.
  shim(bin, log, "jq", [
    `if [[ -f '${fixture}/kill-jq' ]]; then read -r program <'${fixture}/kill-jq'; for a; do [[ $a == "$program" ]] && kill -KILL $$; done; fi`,
    `exec ${jq} "$@"`,
  ].join("\n"));
  // `sshd -T [-o …] -C user=<account>` answers per account; the -o options of the sshd unit stand before -C.
  const sshdBody = [
    `A='${answers}'`,
    'u=""; for a; do if [[ $a == user=* ]]; then u=${a#user=}; fi; done',
    `if [[ -n $u && -e "$A/sshd-T-$u" ]]; then exec ${real("cat")} "$A/sshd-T-$u"; fi`,
    `exec ${real("cat")} "$A/sshd-T"`,
  ].join("\n");
  shim(bin, log, "sshd", sshdBody);
  // The reporter runs the sshd of the unit by its path (S6), in a fixture below its root, logged under that path.
  for (const path of ["/usr/sbin/sshd", "/usr/bin/sshd"]) {
    mkdirSync(join(fixture, "root", dirname(path)), { recursive: true, mode: 0o755 });
    writeFileSync(join(fixture, "root", path), `#!${real("bash")}\nprintf '%s\\0' ${path} "$@" >>'${log}'\nprintf '\\n' >>'${log}'\n${sshdBody}\n`, { mode: 0o755 });
  }
  // A unit without an answer is not there (LoadState=not-found); show-environment answers manager-env or nothing.
  shim(bin, log, "systemctl", [
    `A='${answers}/units'`,
    `if [[ $1 == show-environment ]]; then if [[ -f '${answers}/manager-env' ]]; then exec ${real("cat")} '${answers}/manager-env'; fi; exit 0; fi`,
    `if [[ -f "$A/$4" ]]; then exec ${real("cat")} "$A/$4"; fi`,
    "printf 'FragmentPath=\\nActiveState=inactive\\nMainPID=0\\nDropInPaths=\\nLoadState=not-found\\n'",
  ].join("\n"));
  // `busctl get-property <service> <object> <interface> <property>` answers by the property; a missing answer fails.
  // It records a DBUS_SYSTEM_BUS_ADDRESS it sees, which would point it to another bus.
  shim(bin, log, "busctl", [
    `if [[ -v DBUS_SYSTEM_BUS_ADDRESS ]]; then printf 'busctl-env\\0%s\\0\\n' "$DBUS_SYSTEM_BUS_ADDRESS" >>'${log}'; fi`,
    `if [[ -e '${answers}/busctl-fails' ]]; then exit 1; fi`,
    `exec ${real("cat")} '${answers}/busctl'/"$5"`,
  ].join("\n"));
  shim(bin, log, "getent", `exec ${real("cat")} '${answers}'/"$1"`);
  // `findmnt --task <pid>` answers findmnt-<pid>.json where a test gave one (sshd's own namespace), else PID 1's table.
  // ns-swap: the process moves into another mount namespace right after its table was read; ns-gone: it ended before,
  // and findmnt fails as util-linux 2.38 does.
  shim(bin, log, "findmnt", [
    `if [[ ! -f '${answers}'/findmnt-"$2".json ]]; then exec ${real("cat")} '${answers}/findmnt.json'; fi`,
    `if [[ -f '${fixture}/ns-gone' ]]; then printf 'findmnt: can%st read /proc/%s/mountinfo: No such file or directory\\n' "'" "$2" >&2; exit 1; fi`,
    `${real("cat")} '${answers}'/findmnt-"$2".json; rc=$?`,
    `if [[ -f '${fixture}/ns-swap' ]]; then ${real("ln")} -sfn 'mnt:[4026533000]' '${fixture}/root/proc/'"$2"/ns/mnt; fi`,
    "exit $rc",
  ].join("\n"));
  shim(bin, log, "id", `exec ${real("cat")} '${answers}'/id-G-"$3"`);
  shim(bin, log, "getfacl", `f=\${!#}\nwhile IFS=$'\\t' read -r p a; do [[ "${fixture}/root$p" == "$f" ]] && printf '%s\\n' "$a"; done <'${answers}/acl'; exit 0`);
}

const DEFAULT_SPECIAL = ["/snap/other/s", "/tmp/hidden", "/usr/bin/ping-fake", "/usr/bin/su-fake", "/usr/bin/wall-fake", "/usr/local/bin/grp"];

const DEFAULT_OVERLAYS = [
  { target: "/var/lib/docker/overlay2/abc/merged", lower: "l/L1:/var/lib/docker/overlay2/l/L2", upper: "/var/lib/docker/overlay2/abc/diff" },
  { target: "/srv/ovl/merged", lower: "/srv/ovl/lower", upper: "/srv/ovl/upper" },
  { target: "/opt/ga/m" },
  { target: "/opt/acl/m" },
  { target: "/opt/gr/m" },
  { target: "/opt/gd/m" },
];

function tree(root: string, options: FixtureOptions): void {
  for (const path of ["/", "/etc", "/var", "/var/lib", "/usr", "/usr/bin", "/srv", "/opt", "/home", "/run", "/tmp", "/snap"]) dir(root, path);
  dir(root, "/etc/groundnote");
  dir(root, "/var/lib/groundnote-integrity");
  put(root, "/etc/groundnote/integrity-reporter.conf", options.config ?? "# invented\nCONTAINER=groundnote\nUNITS=groundnote-nightly.service\nREPORT_DIR=/var/lib/groundnote-integrity\n");
  const key = options.key === undefined ? KEY1 : options.key;
  if (key !== null) put(root, "/etc/groundnote/integrity-reporter.key", key, options.keyMode ?? 0o600);
  if (options.oldReport !== undefined) put(root, "/var/lib/groundnote-integrity/report.json", options.oldReport);
  put(root, "/usr/local/sbin/groundnote-integrity-report", "#!/bin/bash\n# invented copy\n", 0o755);
  const sshdMain = options.sshdMain ?? SSHD_MAIN_DEFAULT;
  if (options.sshdLink?.main !== true) put(root, "/etc/ssh/sshd_config", sshdMain);
  const confDir = options.sshdDirLink === true ? "/etc/ssh/invented-conf.d" : "/etc/ssh/sshd_config.d";
  if (options.sshdDirEmpty === true) mkdirSync(join(root, confDir), { recursive: true });
  else put(root, `${confDir}/10-invented.conf`, "PasswordAuthentication no\n");
  if (options.sshdDirLink === true) symlinkSync("invented-conf.d", join(root, "etc/ssh/sshd_config.d"));
  if (options.sshdConf !== undefined) put(root, `${confDir}/${options.sshdConfName ?? "20-invented.conf"}`, options.sshdConf);
  if (options.sshdFifo !== undefined) expect(spawnSync("mkfifo", ["-m", "0644", join(root, confDir, options.sshdFifo)]).status).toBe(0);
  if (options.sshdLink !== undefined) {
    const { kind = "file", mode = 0o644, way = "plain", closed = false, sticky = false, main = false } = options.sshdLink;
    // The file sits in /etc/ssh, or in /etc/ssh/invented-open (0777, 1777 when `sticky`, 0755 when `closed`) for `open-dir`;
    // `hop` leads to /etc/ssh/invented-target through a symlink in that directory.
    const file = way === "open-dir" ? "/etc/ssh/invented-open/target" : "/etc/ssh/invented-target";
    if (way !== "plain") mkdirSync(join(root, "etc/ssh/invented-open"));
    if (kind === "file") put(root, file, main ? sshdMain : SSHD_LINK_TEXT, mode);
    if (kind === "fifo") expect(spawnSync("mkfifo", ["-m", "0644", join(root, file)]).status).toBe(0);
    if (kind === "dir") mkdirSync(join(root, file));
    if (way === "hop") symlinkSync("../invented-target", join(root, "etc/ssh/invented-open/hop"));
    if (way !== "plain") chmodSync(join(root, "etc/ssh/invented-open"), closed ? 0o755 : sticky ? 0o1777 : 0o777);
    const up = main ? "" : "../";
    const text = kind === "device" ? "/dev/null" : `${up}${{ plain: "invented-target", "open-dir": "invented-open/target", hop: "invented-open/hop" }[way]}`;
    symlinkSync(text, join(root, main ? "etc/ssh/sshd_config" : join(confDir, "30-invented.conf")));
  }
  for (const [path, mode] of Object.entries(options.sshdModes ?? {})) chmodSync(join(root, path), mode);
  // Debian's own nsswitch.conf: passwd from files and systemd, so a Match User block holds as written (as built, gaps).
  put(root, "/etc/nsswitch.conf", "passwd: files systemd\ngroup: files systemd\n");
  put(root, "/etc/pam.d/sshd", "@include common-auth\n");
  put(root, "/etc/shadow-fake", "invented-shadow-content\n", 0o600);
  symlinkSync("/etc/shadow-fake", join(root, "etc/pam.d/evil"));
  put(root, "/etc/sudoers", "root ALL=(ALL:ALL) ALL\n", 0o440);
  put(root, "/etc/sudoers.d/90-invented", "alice ALL=(ALL) ALL\n", 0o440);
  put(root, "/etc/crontab", "# invented\n");
  put(root, "/var/spool/cron/crontabs/alice", "* * * * * true\n", 0o600);
  put(root, "/srv/gn/groundnote.json", '{"invented":true}\n');
  put(root, "/root/.ssh/authorized_keys", `${KEYS.root.line}\n`, 0o600);
  put(root, "/home/alice/.ssh/authorized_keys", `${KEYS.alice.line}\n`, 0o600);
  put(root, "/etc/ssh/keys/alice", `${KEYS.aliceExtra.line}\n`, 0o644);
  put(root, "/etc/ssh/ca.pub", `${KEYS.ca.line}\n`);
  put(root, "/lib/systemd/system/docker.service", "[Service]\nExecStart=/usr/bin/dockerd\n");
  put(root, "/run/systemd/system/docker.service.d/50-invented.conf", "[Service]\nEnvironment=X=1\n");
  put(root, "/etc/default/docker", "DOCKER_OPTS=\n");
  put(root, "/run/docker.sock", "", 0o660);
  put(root, "/usr/bin/su-fake", "setuid of root\n", 0o4755);
  put(root, "/usr/bin/other", "the swapped-in file\n", 0o755);
  put(root, "/usr/bin/wall-fake", "setgid of root\n", 0o2755);
  put(root, "/usr/local/bin/mine", "setuid of a plain account\n", 0o4755);
  put(root, "/usr/local/bin/grp", "setgid of disk\n", 0o2755);
  put(root, "/usr/bin/ping-fake", "capabilities\n", 0o755);
  put(root, "/tmp/hidden", "setuid in tmp\n", 0o4755);
  put(root, "/mnt/nosuidfs/x", "on a nosuid mount\n", 0o4755);
  put(root, "/var/lib/docker/y", "in Docker's root\n", 0o4755);
  put(root, "/var/lib/containerd/z", "in containerd's root\n", 0o4755);
  put(root, "/snap/core/12/s", "in a snap\n", 0o4755);
  put(root, "/snap/other/s", "under /snap, no snap\n", 0o4755);
  dir(root, "/var/lib/docker", 0o710);
  dir(root, "/var/lib/docker/overlay2", 0o710);
  dir(root, "/var/lib/containerd", 0o711);
  dir(root, "/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs", 0o700);
  for (const path of ["/var/lib/docker/overlay2/abc/merged", "/var/lib/docker/overlay2/abc/diff", "/var/lib/docker/overlay2/l/L1", "/var/lib/docker/overlay2/l/L2", "/srv/ovl/merged", "/srv/ovl/lower", "/srv/ovl/upper"]) dir(root, path);
  for (const [path, mode] of [["/opt/ga", 0o750], ["/opt/acl", 0o700], ["/opt/gr", 0o750], ["/opt/gd", 0o750]] as const) {
    dir(root, path, mode);
    dir(root, `${path}/m`);
  }
  if (options.groupWritable !== undefined) chmodSync(join(root, options.groupWritable), 0o775);
}

function answers(fixture: string, options: FixtureOptions): void {
  const a = join(fixture, "answers");
  mkdirSync(join(a, "units"), { recursive: true });
  writeFileSync(join(a, "containers.json"), JSON.stringify(containers(options)));
  writeFileSync(join(a, "volumes.json"), JSON.stringify({ "groundnote-data": { Name: "groundnote-data", Driver: "local", Options: null }, "backups-cifs": { Name: "backups-cifs", Driver: "local", Options: CIFS_OPTIONS } }));
  writeFileSync(join(a, "images.json"), JSON.stringify({ [DIGEST("1")]: [`ghcr.io/groundnote/groundnote@${DIGEST("2")}`], [DIGEST("3")]: [`busybox@${DIGEST("4")}`], [DIGEST("5")]: [] }));
  writeFileSync(join(a, "docker-info.json"), JSON.stringify({ DockerRootDir: "/var/lib/docker", Driver: "overlay2" }));
  writeFileSync(join(a, "passwd"), ["root:x:0:0:root:/root:/bin/bash", "daemon:x:1:1::/usr/sbin:/usr/sbin/nologin", "alice:x:1000:1000::/home/alice:/bin/bash", "bob:x:1001:999::/home/bob:/bin/bash", "toor:x:0:0::/root:/bin/sh", ...(options.passwd ?? []), ""].join("\n"));
  writeFileSync(join(a, "group"), ["root:x:0:", "disk:x:6:alice", "sudo:x:27:alice", "staff:x:50:", "docker:x:999:", "alice:x:1000:", ""].join("\n"));
  writeFileSync(join(a, "sshd-T"), options.sshdGlobal ?? SSHD_GLOBAL);
  writeFileSync(join(a, "sshd-T-alice"), `authorizedkeysfile .ssh/authorized_keys /etc/ssh/keys/%u\nauthorizedprincipalsfile none\n${SSHD_GLOBAL_REST}`);
  for (const [account, text] of Object.entries(options.sshdAnswers ?? {})) writeFileSync(join(a, `sshd-T-${account}`), text);
  for (const [unit, text] of Object.entries(options.units ?? {})) writeFileSync(join(a, "units", unit), text);
  if (options.managerEnv !== undefined) writeFileSync(join(a, "manager-env"), options.managerEnv);
  mkdirSync(join(a, "busctl"));
  for (const [property, text] of Object.entries(options.busctl ?? {})) writeFileSync(join(a, "busctl", property), text);
  if (options.busctlFails === true) writeFileSync(join(a, "busctl-fails"), "");
  // `id -G` of the accounts whose files a switching run opens with their rights.
  writeFileSync(join(a, "id-G-alice"), "1000\n");
  writeFileSync(join(a, "id-G-bob"), "999 1001\n");
  writeFileSync(join(a, "id-G-daemon"), "1\n");
  writeFileSync(join(a, "units", "docker.service"), "FragmentPath=/lib/systemd/system/docker.service\nDropInPaths=/run/systemd/system/docker.service.d/50-invented.conf\nEnvironmentFiles=/etc/default/docker (ignore_errors=yes)\n");
  writeFileSync(join(a, "acl"), ["/opt/acl\tuser:alice:r-x", ...(options.acl ?? []), ""].join("\n"));
  const fs = (target: string, fstype: string, vfs: string, source = "/dev/invented", fsOptions = "rw") => ({ target, source, fstype, "vfs-options": vfs, "fs-options": fsOptions });
  const overlays = (options.overlays ?? DEFAULT_OVERLAYS).map((o) => fs(o.target, "overlay", "rw,relatime", "overlay", ["rw", ...(o.lower === undefined ? [] : [`lowerdir=${o.lower}`]), ...(o.upper === undefined ? [] : [`upperdir=${o.upper}`])].join(",")));
  const table = [
    fs("/", "ext4", "rw,relatime"),
    fs("/mnt/nosuidfs", "ext4", "rw,nosuid,nodev"),
    fs("/snap/core/12", "squashfs", "ro,nodev,relatime", "/var/lib/snapd/snaps/core_12.snap"),
    fs("/snap/tool/x5", "squashfs", "ro,nodev,relatime", "/var/lib/snapd/snaps/tool_x5.snap"),
    fs("/snap/other", "ext4", "rw,relatime"),
    ...overlays,
    ...(options.mounts ?? []).map((m) => fs(m.target, m.fstype, m.vfs ?? "rw,nosuid,nodev,relatime", "invented-fuse", m.options)),
  ];
  writeFileSync(join(a, "findmnt.json"), JSON.stringify({ filesystems: table }));
  const ns = options.sshdNamespace;
  if (ns !== undefined) {
    const own = ns.mounts.map((m) => fs(m.target, m.fstype, "rw,nosuid,nodev,relatime", "invented-fuse", m.options));
    writeFileSync(join(a, `findmnt-${String(ns.pid)}.json`), JSON.stringify({ filesystems: [...table, ...own] }));
  }
}

/** /proc/<pid>/ns/mnt of PID 1 and of every process with a command line, the same namespace unless `sshdNamespace`. */
function namespaces(root: string, options: FixtureOptions): void {
  const pids = ["1", ...Object.keys(options.hostFiles ?? {}).flatMap((path) => /^\/proc\/([0-9]+)\/cmdline$/.exec(path)?.[1] ?? [])];
  for (const pid of pids) {
    mkdirSync(join(root, "proc", pid, "ns"), { recursive: true, mode: 0o755 });
    const own = options.sshdNamespace !== undefined && options.sshdNamespace.same !== true && String(options.sshdNamespace.pid) === pid;
    symlinkSync(own ? "mnt:[4026532999]" : "mnt:[4026531841]", join(root, "proc", pid, "ns", "mnt"));
  }
}

function makeFixture(options: FixtureOptions = {}): string {
  const fixture = mkdtempSync(join(options.under ?? tmpdir(), "reporter-"));
  chmodSync(fixture, 0o755);
  const root = join(fixture, "root");
  mkdirSync(root, { mode: 0o755 });
  mkdirSync(join(fixture, "bin"));
  tree(root, options);
  for (const [path, text] of Object.entries(options.hostFiles ?? {})) put(root, path, text);
  for (const [path, target] of Object.entries(options.hostLinks ?? {})) {
    mkdirSync(dirname(join(root, path)), { recursive: true, mode: 0o755 });
    rmSync(join(root, path), { force: true });
    symlinkSync(target, join(root, path));
  }
  namespaces(root, options);
  answers(fixture, options);
  fakes(fixture, join(fixture, "bin"), join(fixture, "argv.log"));
  writeFileSync(join(fixture, "argv.log"), "");
  const owners = [
    "/usr/local/bin/mine\t1000\t1000\talice\talice",
    "/usr/local/bin/grp\t1000\t6\talice\tdisk",
    "/usr/bin/ping-fake\t1000\t1000\talice\talice",
    "/run/docker.sock\t0\t999\troot\tdocker",
    "/opt/ga\t0\t50\troot\tstaff",
    "/opt/gd\t0\t999\troot\tdocker",
    "/home/alice/.ssh/authorized_keys\t1000\t1000\talice\talice",
    ...(options.owners ?? []),
  ];
  writeFileSync(join(fixture, "owners"), `${owners.join("\n")}\n`);
  if (options.slowWalk === true) writeFileSync(join(fixture, "slow"), "");
  if (options.killWalk === true) writeFileSync(join(fixture, "kill-walk"), "");
  if (options.switchRights === true) writeFileSync(join(fixture, "switch"), "");
  if (options.keyHook !== undefined) writeFileSync(join(fixture, "key-hook"), options.keyHook);
  if (options.sshdHook !== undefined) writeFileSync(join(fixture, "sshd-hook"), options.sshdHook);
  if (options.findFails === true) writeFileSync(join(fixture, "find-fails"), "");
  if (options.killJq !== undefined) writeFileSync(join(fixture, "kill-jq"), `${options.killJq}\n`);
  if (options.walkMemoryMib !== undefined) writeFileSync(join(fixture, "walk-memory-mib"), `${String(options.walkMemoryMib)}\n`);
  if (options.swapAfterWalk !== undefined) writeFileSync(join(fixture, "swap"), `${options.swapAfterWalk.join(" ")}\n`);
  if (options.sshdNamespace?.swap === true) writeFileSync(join(fixture, "ns-swap"), "");
  if (options.sshdNamespace?.gone === true) writeFileSync(join(fixture, "ns-gone"), "");
  writeFileSync(join(fixture, "xattrs"), [`/usr/bin/ping-fake\t${CAPS_V2_NET_RAW}`, ...(options.xattrs ?? []), ""].join("\n"));
  if (options.vanishOnStat !== undefined) writeFileSync(join(fixture, "vanish-on-stat"), `${options.vanishOnStat}\n`);
  if (options.vanishAfterStat !== undefined) writeFileSync(join(fixture, "vanish-after-stat"), `${options.vanishAfterStat}\n`);
  const hardlinks = options.hardlinks === undefined ? "1\n" : options.hardlinks;
  if (hardlinks !== null) put(root, "/proc/sys/fs/protected_hardlinks", hardlinks);
  if (options.bobKeys !== undefined) bobKeyFile(root, options.bobKeys);
  if (options.bobKeysUnseen === true) {
    writeFileSync(join(fixture, "answers", "sshd-T-bob"), `authorizedkeysfile /mnt/nosuidfs/keys/%u\nauthorizedprincipalsfile none\n${SSHD_GLOBAL_REST}`);
    put(root, "/mnt/nosuidfs/keys/bob", `${KEYS.root.line}\n`, 0o600);
    // The walk prunes the nosuid mount, so only the key file's own check meets the missing search right.
    chmodSync(join(root, "mnt/nosuidfs/keys"), 0o000);
  }
  if (options.bobKeyText !== undefined) put(root, "/home/bob/.ssh/authorized_keys", options.bobKeyText, 0o600);
  for (let i = 0; i < (options.cronFiles ?? 0); i++) put(root, `/var/spool/cron/crontabs/${String(i).padStart(4, "0")}${"x".repeat(200)}`, "# invented\n", 0o600);
  if (options.bobPrincipals !== undefined) bobPrincipalsFile(fixture, options.bobPrincipals);
  return fixture;
}

function bobPrincipalsFile(fixture: string, kind: NonNullable<FixtureOptions["bobPrincipals"]>): void {
  const root = join(fixture, "root");
  writeFileSync(join(fixture, "answers", "sshd-T-bob"), `authorizedkeysfile .ssh/authorized_keys\nauthorizedprincipalsfile .ssh/principals\n${SSHD_GLOBAL_REST}`);
  if (kind === "symlinked-ssh") {
    // alice's directory (owners table) with a principals file bob cannot read, and bob's ~/.ssh pointing into it.
    put(root, "/home/alice/sshdir/principals", "invented-principal-of-alice\n", 0o600);
    mkdirSync(join(root, "home/bob"), { recursive: true, mode: 0o755 });
    symlinkSync(join(root, "home/alice/sshdir"), join(root, "home/bob/.ssh"));
    return;
  }
  mkdirSync(join(root, "home/bob/.ssh"), { recursive: true, mode: 0o755 });
  // bob's own symlink (owners table) onto a file of root that only root may read.
  if (kind === "root-link") {
    put(root, "/etc/invented-secret", "invented-root-secret\n", 0o600);
    symlinkSync(join(root, "etc/invented-secret"), join(root, "home/bob/.ssh/principals"));
  }
  if (kind === "regular") put(root, "/home/bob/.ssh/principals", "invented-principal\n");
  if (kind === "big") put(root, "/home/bob/.ssh/principals", `${"#".repeat(2 * 1024 * 1024)}\ninvented-principal-of-alice\n`);
  if (kind === "fifo") expect(spawnSync("mkfifo", ["-m", "0644", join(root, "home/bob/.ssh/principals")]).status).toBe(0);
}

/** bob's authorized_keys as an account could set it to stop or mislead the root run. */
function bobKeyFile(root: string, kind: NonNullable<FixtureOptions["bobKeys"]>): void {
  const path = join(root, "home/bob/.ssh/authorized_keys");
  // ~/.ssh a symlink onto itself, or a magic link below /proc onto alice's ~/.ssh: a level, not the file.
  if (kind === "ssh-loop" || kind === "ssh-magic") {
    mkdirSync(join(root, "home/bob"), { recursive: true, mode: 0o755 });
    symlinkSync(kind === "ssh-loop" ? ".ssh" : `/proc/self/root${join(root, "home/alice/.ssh")}`, join(root, "home/bob/.ssh"));
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  if (kind === "zero") symlinkSync("/dev/zero", path);
  if (kind === "proc") symlinkSync("/proc/self/environ", path);
  if (kind === "foreign-symlink" || kind === "alice-target") symlinkSync(join(root, "etc/ssh/keys/alice"), path);
  if (kind === "root-link") {
    put(root, "/etc/invented-root-keys", `${KEYS.rootOnly.line}\n`, 0o600);
    symlinkSync(join(root, "etc/invented-root-keys"), path);
  }
  if (kind === "fifo") expect(spawnSync("mkfifo", ["-m", "0644", path]).status).toBe(0);
  // sshd reads the whole file and takes the key behind the filler; the report must not show a file without keys.
  if (kind === "big") put(root, "/home/bob/.ssh/authorized_keys", `${"#".repeat(2 * 1024 * 1024)}\n${KEYS.root.line}\n`, 0o600);
}

function run(fixture: string, extra: string[] = [], prefix: string[] = [], script = SCRIPT): Run {
  const root = join(fixture, "root");
  const command = [...prefix, realPath("bash") ?? "bash", script, "--fixture", fixture, ...extra];
  const result = spawnSync(command[0] ?? "bash", command.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 120_000 });
  const reportPath = join(root, "var/lib/groundnote-integrity/report.json");
  return {
    dir: fixture,
    root,
    status: result.status,
    stderr: result.stderr,
    report: existsSync(reportPath) ? readFileSync(reportPath, "utf8") : null,
    argv: readFileSync(join(fixture, "argv.log"), "latin1"),
  };
}

function parsed(result: Run) {
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return IntegrityReport.parse(JSON.parse(result.report ?? "null"));
}

/** The Perl code of one of the script's helpers (OPEN_PL, KEY_PL, WALK_PL). */
function helper(name: string): string {
  const code = new RegExp(`\\nreadonly ${name}='\\n([^']*)'\\n`).exec(readFileSync(SCRIPT, "utf8"))?.[1] ?? "";
  expect(code).toContain("use strict");
  return code;
}

/** The script's walker on its own, over a host directory without a fixture prefix. */
function walkAlone(start: string) {
  return spawnSync(real("perl"), ["-e", helper("WALK_PL"), "--", "walk", "", "-", "192", "-", "0", "0", "root", start], { encoding: "utf8" });
}

/** Skips a test with its reason, or fails it when GROUNDNOTE_REQUIRE_REPORTER=1 asks for every reporter test (CI). */
function needs(ctx: TestContext, reason: string | null): void {
  const skip = requireReporterTools(process.env, reason);
  if (skip !== null) ctx.skip(skip);
}

/**
 * A chain of `levels` directories named `name` below `cwd`, with a setuid file `s` on level `at` or on every level. The
 * test takes it down itself when it ends, level by level and relative to each, since its full path passes PATH_MAX and
 * a removal by path fails with ENAMETOOLONG (R4).
 */
function nest(cwd: string, levels: number, name: string, at: number | "all" = 0): void {
  mkdirSync(cwd, { recursive: true });
  const level = at === "all" ? "1" : `$i == ${String(at)}`;
  const code = `for my $i (1 .. ${String(levels)}) { mkdir("${name}") or die "$!"; chdir("${name}") or die "$!"; next unless ${level}; open(my $f, ">", "s") or die "$!"; print $f "setuid of root\\n"; close($f); chmod(04755, "s") or die "$!"; }`;
  onTestFinished(() => {
    const down = `my $depth = 0; while (-d "${name}") { chdir("${name}") or die "$!"; $depth++; } for (1 .. $depth) { unlink("s"); chdir("..") or die "$!"; rmdir("${name}") or die "$!"; }`;
    expect(spawnSync(real("perl"), ["-e", down], { cwd, encoding: "utf8" }).status).toBe(0);
  });
  expect(spawnSync(real("perl"), ["-e", code], { cwd, encoding: "utf8" }).status).toBe(0);
}

function leftovers(result: Run): string[] {
  return readdirSync(join(result.root, "var/lib/groundnote-integrity")).filter((name) => name !== "report.json");
}

describe("requireReporterTools", () => {
  it("passes the reason on when nothing requires the test", () => {
    expect(requireReporterTools({}, null)).toBeNull();
    expect(requireReporterTools({}, "needs jq")).toBe("needs jq");
    expect(requireReporterTools({ GROUNDNOTE_REQUIRE_REPORTER: "0" }, "needs jq")).toBe("needs jq");
  });

  it("fails instead of skipping when GROUNDNOTE_REQUIRE_REPORTER=1 and a tool is missing", () => {
    expect(() => requireReporterTools({ GROUNDNOTE_REQUIRE_REPORTER: "1" }, "needs jq")).toThrow("GROUNDNOTE_REQUIRE_REPORTER=1, but the reporter's test needs jq");
    expect(requireReporterTools({ GROUNDNOTE_REQUIRE_REPORTER: "1" }, null)).toBeNull();
  });
});

describe.skipIf(SKIP !== null)(`groundnote-integrity-report --fixture${SKIP === null ? "" : ` (skipped: ${SKIP})`}`, () => {
  let full: Run;
  let report: IntegrityReport;

  beforeAll(() => {
    full = run(makeFixture());
    report = parsed(full);
  });

  it("refuses a fixture when run as uid 0", (ctx) => {
    const fixture = makeFixture();
    // As a plain user, a user namespace maps the runner to uid 0 without any privilege on the machine.
    const asRoot = process.getuid?.() === 0 ? [] : ["unshare", "--user", "--map-root-user"];
    const probe = spawnSync(asRoot[0] ?? "true", [...asRoot.slice(1), "true"]);
    needs(ctx, probe.status === 0 ? null : "needs a user namespace to reach uid 0 without root");
    const result = run(fixture, [], asRoot);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--fixture is refused for uid 0");
    expect(result.argv).toBe("");
  });

  it("writes a report the 4f-1a schema takes, with image and start from docker inspect", () => {
    expect(report.v).toBe(1);
    expect(report.values.image).toEqual({ repo_digest: `ghcr.io/groundnote/groundnote@${DIGEST("2")}`, id: DIGEST("1") });
    const start = report.values.start;
    expect(start.path).toBe("/usr/local/bin/docker-entrypoint.sh");
    expect(start.user).toBe("node");
    expect(start.read_only).toBe(true);
    expect(start.cap_drop).toEqual(["ALL"]);
    expect(start.ports).toEqual([{ container: "8787/tcp", host_ip: "127.0.0.1", host_port: "8787" }]);
    expect(start.sysctls).toEqual([{ name: "net.ipv4.ip_unprivileged_port_start", value: "0" }]);
    expect(start.env_names).toEqual(["GN_SECRET", "PATH"]);
    expect(start.mounts.map((m) => m.target)).toEqual(["/app/groundnote.json", "/backups", "/data", "/var/lib/groundnote-integrity"]);
  });

  it("hashes arguments and environment in the canonical form against fixed vectors (S18, S24, R13)", () => {
    expect(sha(VECTORS.args.text)).toBe(VECTORS.args.sha256);
    expect(sha(VECTORS.env.text)).toBe(VECTORS.env.sha256);
    expect(VECTORS.args.text.endsWith("]")).toBe(true);
    expect(report.values.start.args_sha256).toBe(VECTORS.args.sha256);
    expect(report.values.start.env_sha256).toBe(VECTORS.env.sha256);
  });

  it("shows a CIFS volume's type and device, its other options only in the keyed hash (S20, S1 of 4f-1a)", () => {
    expect(hmac(KEY1, VECTORS.options.text)).toBe(VECTORS.options.key1);
    expect(hmac(KEY2, VECTORS.options.text)).toBe(VECTORS.options.key2);
    const volume = report.values.start.mounts.find((m) => m.target === "/backups")?.volume;
    expect(volume).toEqual({ name: "backups-cifs", driver: "local", type: "cifs", device: "//192.0.2.10/backups", options_sha256: VECTORS.options.key1 });
    expect(report.values.start.mounts.find((m) => m.target === "/data")?.volume).toEqual({ name: "groundnote-data", driver: "local", type: null, device: null, options_sha256: null });
    expect(report.values.start.mounts.find((m) => m.target === "/app/groundnote.json")?.volume).toBeNull();
  });

  it("keeps every invented secret out of the report and out of every child's argv", () => {
    for (const secret of ["invented-env-secret", "invented-arg-secret", "invented-cifs-pw", "invented-shadow-content"]) {
      expect(full.report).not.toContain(secret);
      expect(full.argv).not.toContain(secret);
    }
    for (const form of [KEY1.toString("hex"), KEY1.toString("base64"), KEY1.subarray(3).toString("latin1"), [...KEY1].map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join("")]) {
      expect(full.argv).not.toContain(form);
    }
    for (const tool of ["jq", "perl", "sha256sum", "od", "docker", "find", "getfacl", "ssh-keygen", "mktemp", "mv"]) {
      expect(full.argv).toContain(`${tool}\0`);
    }
  });

  it("shows an own seccomp profile only as its hash and plain values in plain", () => {
    expect(report.values.start.security_opt).toEqual(["no-new-privileges:true", `seccomp=sha256:${sha(SECCOMP)}`]);
    const tool = report.values.containers.find((c) => c.name === "zz-tool");
    expect(tool?.security_opt).toEqual(["seccomp=unconfined", "apparmor=unconfined"]);
  });

  it("shows each container the hash of its own seccomp profile, not that of the first one", () => {
    const alpha = report.values.containers.find((c) => c.name === "alpha");
    expect(alpha?.security_opt).toEqual([]);
    const beta = report.values.containers.find((c) => c.name === "beta");
    expect(beta?.security_opt).toEqual([`seccomp=sha256:${sha(SECCOMP_BETA)}`]);
    const own = report.values.containers.find((c) => c.name === "groundnote");
    expect(own?.security_opt).toEqual(["no-new-privileges:true", `seccomp=sha256:${sha(SECCOMP)}`]);
  });

  it("lists every running container sorted, with image, digest and the start part of S12 and S22", () => {
    const list = report.values.containers;
    expect(list.map((c) => c.name)).toEqual(["alpha", "beta", "groundnote", "zz-tool"]);
    expect(list[0]).toMatchObject({ image_id: DIGEST("5"), repo_digest: null, devices: [{ host: "/dev/fuse", container: "/dev/fuse", permissions: "rwm" }] });
    expect(list[3]).toMatchObject({ image_id: DIGEST("3"), repo_digest: `busybox@${DIGEST("4")}`, privileged: true, pid_mode: "host", userns_mode: "host", cap_add: ["SYS_ADMIN"] });
    expect(list[3]?.mounts).toEqual([{ source: "/run/docker.sock", target: "/var/run/docker.sock", read_only: false, volume: null }]);
  });

  it("lists uid 0, root-equal groups with primary members, sshd's values and the login accounts (S1, S14)", () => {
    const accounts = report.values.accounts;
    expect(accounts.uid0).toEqual(["root", "toor"]);
    expect(accounts.root_groups).toEqual([{ group: "disk", members: ["alice"] }, { group: "sudo", members: ["alice"] }]);
    expect(report.values.docker_group).toEqual(["bob"]);
    expect(accounts.sshd).toEqual({ authorizedkeysfile: ".ssh/authorized_keys", authorizedkeyscommand: "none", trustedusercakeys: "/etc/ssh/ca.pub", authorizedprincipalsfile: "/etc/ssh/principals/%u", ...SSHD_COMMANDS_NONE });
    expect(accounts.ca_keys).toEqual({ path: "/etc/ssh/ca.pub", owner: "root", mode: "0644", keys: [KEYS.ca.fingerprint] });
    expect(accounts.login.map((l) => l.account)).toEqual(["alice", "bob", "root", "toor"]);
    const alice = accounts.login[0];
    expect(alice).toMatchObject({ uid: 1000, gid: 1000, shell: "/bin/bash", principals: [], ...OWN_AS_GLOBAL });
    expect(alice?.key_files).toEqual([
      { path: "/home/alice/.ssh/authorized_keys", owner: "alice", mode: "0600", keys: [KEYS.alice.fingerprint] },
      { path: "/etc/ssh/keys/alice", owner: "root", mode: "0644", keys: [KEYS.aliceExtra.fingerprint] },
    ]);
    expect(accounts.login[1]?.key_files).toEqual([]);
    expect(accounts.login[2]?.key_files[0]?.keys).toEqual([KEYS.root.fingerprint]);
  });

  it("hashes the configuration files, leaves a missing one out and never follows a symlink", () => {
    const files = report.values.files;
    const hashOf = (path: string): string => sha(readFileSync(join(full.root, path)));
    expect(files.sshd).toEqual([
      { path: "/etc/ssh/sshd_config", sha256: hashOf("/etc/ssh/sshd_config") },
      { path: "/etc/ssh/sshd_config.d/10-invented.conf", sha256: hashOf("/etc/ssh/sshd_config.d/10-invented.conf") },
    ]);
    expect(files.pam).toEqual([{ path: "/etc/pam.d/evil", sha256: sha("/etc/shadow-fake") }, { path: "/etc/pam.d/sshd", sha256: hashOf("/etc/pam.d/sshd") }]);
    expect(files.pam[0]?.sha256).not.toBe(hashOf("/etc/shadow-fake"));
    expect(files.groundnote_json).toEqual([{ path: "/srv/gn/groundnote.json", sha256: hashOf("/srv/gn/groundnote.json") }]);
    expect(files.cron.map((f) => f.path)).toEqual(["/etc/crontab", "/var/spool/cron/crontabs/alice"]);
    expect(files.reporter.map((f) => f.path)).toEqual(["/etc/groundnote/integrity-reporter.conf", "/usr/local/sbin/groundnote-integrity-report"]);
    expect(files.docker).toEqual([]);
    expect(files.preload).toEqual([]);
    expect(files.fuse).toEqual([]);
    expect(files.polkit).toEqual([]);
  });

  it("lists an account without a shell once it has a key file, as sshd takes its keys for ssh -N", () => {
    const fixture = makeFixture({ passwd: ["tunnel:x:1002:1002::/home/tunnel:/usr/sbin/nologin", "relay:x:1003:1003::/home/relay:"] });
    put(join(fixture, "root"), "/home/tunnel/.ssh/authorized_keys", `${KEYS.aliceExtra.line}\n`, 0o600);
    put(join(fixture, "root"), "/home/relay/.ssh/authorized_keys", `${KEYS.alice.line}\n`, 0o600);
    const login = parsed(run(fixture)).values.accounts.login;
    expect(login.find((l) => l.account === "tunnel")).toMatchObject({ shell: "/usr/sbin/nologin", key_files: [{ path: "/home/tunnel/.ssh/authorized_keys", keys: [KEYS.aliceExtra.fingerprint] }] });
    expect(login.find((l) => l.account === "relay")).toMatchObject({ shell: "", key_files: [{ path: "/home/relay/.ssh/authorized_keys", keys: [KEYS.alice.fingerprint] }] });
    expect(login.map((l) => l.account)).not.toContain("daemon");
  });

  // passwd(5): an empty shell is /bin/sh, so the account stands like one with a login shell, keys or not (R40).
  it("lists an account with an empty shell and no key file as one with a login shell", () => {
    const login = parsed(run(makeFixture({ passwd: ["quiet:x:1004:1004::/home/quiet:"] }))).values.accounts.login;
    expect(login.find((l) => l.account === "quiet")).toEqual({ account: "quiet", uid: 1004, gid: 1004, shell: "", key_files: [], principals: [], ...OWN_AS_GLOBAL });
  });

  // Every level of the path and the file itself are opened by openat2 with RESOLVE_NO_MAGICLINKS, the levels as O_PATH
  // (S40, S41): a hook notes each openat2 call of KEY_PL.
  it("resolves every level of an account's key file by openat2 without magic links", () => {
    const log = join(mkdtempSync(join(tmpdir(), "reporter-openat2-")), "calls");
    const keyHook = [
      "BEGIN {",
      "  *CORE::GLOBAL::syscall = sub {",
      `    if ($_[0] == 437) { my ($f, undef, $r) = unpack("QQQ", $_[3]); open(my $o, ">>", "${log}") or die "no log\\n"; printf $o "%s %x %d\\n", $_[2], $f, $r; }`,
      "    return CORE::syscall($_[0], @_[1 .. $#_]);",
      "  };",
      "}",
    ].join("\n");
    const fixture = makeFixture({ keyHook });
    parsed(run(fixture));
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => line.split(" "));
    const path = join(fixture, "root/home/alice/.ssh/authorized_keys");
    const of = (p: string) => calls.filter((c) => c[0] === p);
    for (const level of ["/home", "/home/alice", "/home/alice/.ssh", "/home/alice/.ssh/authorized_keys"]) {
      expect(of(join(fixture, "root", level)).some((c) => (parseInt(c[1] ?? "0", 16) & 0x200000) !== 0), level).toBe(true);
    }
    expect(of(path).some((c) => (parseInt(c[1] ?? "0", 16) & 0x200000) === 0)).toBe(true);
    expect(calls.every((c) => c[2] === "2")).toBe(true);
  });

  // The meta line is flushed at once: a read that hangs past the timeout still leaves owner and mode (R35, S42).
  it("keeps owner and mode of a key file whose read hangs past its timeout", () => {
    const keyHook = 'BEGIN { if ($ARGV[0] =~ m{/home/bob/\\.ssh/authorized_keys\\z}) { *CORE::GLOBAL::sysread = sub (*\\$$;$) { sleep 600; }; } }';
    const result = run(makeFixture({ keyHook, bobKeyText: `${KEYS.root.line}\n` }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("warning: /home/bob/.ssh/authorized_keys: key file refused as timeout (past 10 s)");
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.key_files).toEqual([{ path: "/home/bob/.ssh/authorized_keys", owner: "root", mode: "0600", keys: [], refused: "timeout" }]);
  }, 60_000);

  // ELOOP on a level comes before owner and mode: the file stands as unsafe-path with both null, and the run goes on
  // (decided by the orchestrator, 2026-11-15).
  it.each([
    ["a symlink loop ~/.ssh → ~/.ssh", "ssh-loop"],
    ["a magic link ~/.ssh below /proc", "ssh-magic"],
  ] as const)("keeps %s as unsafe-path without owner and mode, without stopping", (_name, bobKeys) => {
    const result = run(makeFixture({ bobKeys }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("warning: /home/bob/.ssh/authorized_keys: key file refused as unsafe-path (a magic link or a symlink loop on the way)");
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.key_files).toEqual([{ path: "/home/bob/.ssh/authorized_keys", owner: null, mode: null, keys: [], refused: "unsafe-path" }]);
  });

  // The probe of / as root, before the switch, is what decides that openat2 is missing (no kernel support, or seccomp):
  // KEY_PL exits 70, and the run writes no report (R43).
  it.each(["ENOSYS", "EPERM"])("stops with no report when openat2 of / fails with %s", (errno) => {
    const keyHook = `BEGIN { use POSIX (); *CORE::GLOBAL::syscall = sub { if ($_[0] == 437 && $_[2] eq "/") { $! = POSIX::${errno}(); return -1; } return CORE::syscall($_[0], @_[1 .. $#_]); }; }`;
    const result = run(makeFixture({ keyHook, oldReport: "old\n" }));
    expect(result.status).toBe(5);
    expect(result.stderr).toContain("openat2 is refused");
    expect(result.report).toBe("old\n");
  });

  // Only the probe of / decides that openat2 is missing; EPERM for one path of the account is that path's own.
  it("refuses a key file whose openat2 gives EPERM as unreadable, without stopping", () => {
    const keyHook = 'BEGIN { *CORE::GLOBAL::syscall = sub { if ($_[0] == 437 && $_[2] =~ m{/home/bob/\\.ssh/authorized_keys\\z}) { $! = 1; return -1; } return CORE::syscall($_[0], @_[1 .. $#_]); }; }';
    const result = run(makeFixture({ keyHook, bobKeyText: `${KEYS.root.line}\n` }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("warning: /home/bob/.ssh/authorized_keys: key file refused as unreadable (cannot stat it)");
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.key_files).toEqual([{ path: "/home/bob/.ssh/authorized_keys", owner: null, mode: null, keys: [], refused: "unreadable" }]);
  });

  it("stops with no report when it cannot take the rights of an account (R31)", () => {
    // A plain runner may not change its euid: the switch fails, fail closed.
    const result = run(makeFixture({ switchRights: true, oldReport: "old\n" }));
    expect(result.status).toBe(5);
    expect(result.stderr).toContain("cannot take the groups of the account");
    expect(result.report).toBe("old\n");
  });

  it("binds /etc/fuse.conf under files.fuse", () => {
    const fixture = makeFixture();
    put(join(fixture, "root"), "/etc/fuse.conf", "# invented\n");
    expect(parsed(run(fixture)).values.files.fuse).toEqual([{ path: "/etc/fuse.conf", sha256: sha("# invented\n") }]);
  });

  it("names fragment, a drop-in under /run and an EnvironmentFiles entry per unit (S2)", () => {
    const units = report.values.units;
    expect(units.map((u) => u.unit)).toEqual(["containerd.service", "docker.service", "docker.socket", "groundnote-integrity-report.service", "groundnote-integrity-report.timer", "groundnote-nightly.service", "ssh.service", "ssh.socket", "sshd.service", "sshd.socket"]);
    const docker = units[1];
    expect(docker?.fragment?.path).toBe("/lib/systemd/system/docker.service");
    expect(docker?.drop_ins.map((f) => f.path)).toEqual(["/run/systemd/system/docker.service.d/50-invented.conf"]);
    expect(docker?.environment_files.map((f) => f.path)).toEqual(["/etc/default/docker"]);
    expect(units[0]).toEqual({ unit: "containerd.service", fragment: null, drop_ins: [], environment_files: [] });
  });

  it("lists setuid, setgid and capability files of S17 and skips nosuid, the stores' roots and snaps (S6, S13, S21)", () => {
    const special = report.values.special;
    expect(special.map((s) => s.path)).toEqual(DEFAULT_SPECIAL);
    expect(special.find((s) => s.path === "/usr/bin/su-fake")).toEqual({ path: "/usr/bin/su-fake", mode: "4755", owner: "root", group: "root", sha256: sha("setuid of root\n"), caps: null });
    expect(special.find((s) => s.path === "/usr/bin/wall-fake")?.mode).toBe("2755");
    expect(special.find((s) => s.path === "/usr/bin/ping-fake")).toMatchObject({ owner: "alice", caps: "cap_net_raw=ep" });
    expect(special.find((s) => s.path === "/usr/local/bin/grp")).toMatchObject({ owner: "alice", group: "disk" });
  });

  it("shows the stores, the snaps by their mount entry and the Docker socket (S13, S21)", () => {
    expect(report.values.stores).toEqual([
      { path: "/var/lib/containerd", owner: "root", mode: "0711" },
      { path: "/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs", owner: "root", mode: "0700" },
      { path: "/var/lib/docker", owner: "root", mode: "0710" },
      { path: "/var/lib/docker/overlay2", owner: "root", mode: "0710" },
    ]);
    expect(report.values.snaps).toEqual([{ name: "core", revision: "12" }, { name: "tool", revision: "x5" }]);
    expect(report.values.docker_socket).toEqual({ owner: "root", group: "docker", mode: "0660" });
  });

  it("lists overlay paths without a guarding level, with S28's group and ACL rule (S23)", () => {
    expect(report.values.overlays_unguarded).toEqual(["/opt/acl/m", "/opt/ga/m", "/srv/ovl/lower", "/srv/ovl/merged", "/srv/ovl/upper"]);
  });

  it("lists a store's overlay directory that breaks S28, by a group with x or by an ACL", () => {
    const result = run(makeFixture({
      owners: ["/var/lib/docker/overlay2\t0\t50\troot\tstaff"],
      acl: ["/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs\tgroup:staff:r-x"],
    }));
    expect(parsed(result).values.overlays_unguarded).toEqual([
      "/opt/acl/m", "/opt/ga/m", "/srv/ovl/lower", "/srv/ovl/merged", "/srv/ovl/upper",
      "/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs", "/var/lib/docker/overlay2",
    ]);
  });

  it("writes report.json 0644 by rename and leaves nothing else in the directory", () => {
    expect(leftovers(full)).toEqual([]);
    expect(statSync(join(full.root, "var/lib/groundnote-integrity/report.json")).mode & 0o777).toBe(0o644);
    expect(full.argv).toMatch(/mktemp\0-p\0[^\n]*\.report\.XXXXXXXX\0/);
    expect(full.argv).toMatch(/mv\0-fT\0--\0/);
  });

  it("sees another key, argument and environment value in the hashes", () => {
    const result = run(makeFixture({ key: KEY2, args: ["serve", "--token=other-invented"], env: ["PATH=/usr/bin", "GN_SECRET=other-invented"] }));
    const other = parsed(result);
    expect(other.values.start.mounts.find((m) => m.target === "/backups")?.volume?.options_sha256).toBe(VECTORS.options.key2);
    expect(other.values.start.args_sha256).toBe(sha('["serve","--token=other-invented"]'));
    expect(other.values.start.args_sha256).not.toBe(report.values.start.args_sha256);
    expect(other.values.start.env_sha256).toBe(sha('["GN_SECRET=other-invented","PATH=/usr/bin"]'));
    expect(other.values.start.env_names).toEqual(report.values.start.env_names);
  });

  it.each([
    ["missing", { key: null }, "is missing"],
    ["readable by group", { keyMode: 0o640 }, "open to group or others"],
    ["owned by another account", { owners: ["/etc/groundnote/integrity-reporter.key\t1000\t1000\talice\talice"] }, "does not belong to root"],
    ["short", { key: Buffer.alloc(16, 1) }, "does not hold 32 bytes"],
  ] as const)("refuses a key that is %s and makes none", (_name, options: FixtureOptions, message) => {
    const result = run(makeFixture(options));
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(message);
    expect(result.report).toBeNull();
    if (options.key === null) expect(existsSync(join(result.root, "etc/groundnote/integrity-reporter.key"))).toBe(false);
  });

  it.each([
    ["a report directory level writable by group", { groupWritable: "var/lib" }, "/var/lib is writable by group or others"],
    ["a config not owned by root", { owners: ["/etc/groundnote/integrity-reporter.conf\t1000\t1000\talice\talice"] }, "does not belong to root"],
    ["an unknown config key", { config: "CONTAINER=groundnote\nREPORT_DIR=/var/lib/groundnote-integrity\nEXTRA=1\n" }, "unknown key EXTRA"],
    ["a repeated config key", { config: "CONTAINER=groundnote\nCONTAINER=other\nREPORT_DIR=/var/lib/groundnote-integrity\n" }, "repeats CONTAINER"],
    ["a quoted config value", { config: 'CONTAINER="groundnote"\nREPORT_DIR=/var/lib/groundnote-integrity\n' }, "CONTAINER is no container name"],
  ] as const)("refuses %s (S3)", (_name, options: FixtureOptions, message) => {
    const result = run(makeFixture(options));
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(message);
    expect(result.report).toBeNull();
  });

  it("refuses a reported file swapped between the walk and its open, and writes no report (S6)", () => {
    const result = run(makeFixture({ swapAfterWalk: ["/usr/bin/other", "/usr/bin/su-fake"] }));
    expect(result.status).toBe(5);
    expect(result.stderr).toContain("/usr/bin/su-fake changed between the walk and its check");
    expect(result.report).toBeNull();
  });

  it.each([
    ["swapped", ["/usr/bin/other", "/usr/local/bin/mine"]],
    ["removed", ["/usr/local/bin/mine", "/usr/local/bin/mine-gone"]],
  ] as const)("is not stopped by a plain account's own setuid file %s after the walk (S17)", (_name, swap) => {
    const result = run(makeFixture({ swapAfterWalk: swap }));
    const values = parsed(result).values;
    expect(values.special.map((s) => s.path)).not.toContain("/usr/local/bin/mine");
    expect(values.special.map((s) => s.path)).toContain("/usr/bin/su-fake");
  });

  it.each([
    ["a symlink to /dev/zero", "zero", "0777", "not-regular", "not a regular file"],
    ["a FIFO", "fifo", "0644", "not-regular", "not a regular file"],
    ["a symlink into /proc", "proc", "0777", "unsafe-path", "below /proc, /sys or /dev"],
    ["larger than 1 MiB with a key hidden behind the filler", "big", "0600", "too-large", "larger than 1048576 bytes"],
    ["a symlink along a level of another account", "foreign-symlink", "0777", "unsafe-path", "a symlink along a level of another account"],
    ["a symlink to a file of another account", "alice-target", "0777", "unsafe-path", "owned by another account"],
  ] as const)("marks an account's key file that is %s as refused, without keys and without hanging", (_name, kind, mode, refused, reason) => {
    const owners: Partial<Record<string, string[]>> = { "foreign-symlink": ["/home/bob/.ssh\t1000\t1000\talice\talice"], "alice-target": ["/etc/ssh/keys/alice\t1000\t1000\talice\talice"] };
    const result = run(makeFixture({ bobKeys: kind, owners: owners[kind] ?? [] }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`warning: /home/bob/.ssh/authorized_keys: key file refused as ${refused} (${reason})`);
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.key_files).toEqual([{ path: "/home/bob/.ssh/authorized_keys", owner: "root", mode, keys: [], refused }]);
  });

  it.each([
    ["a FIFO", "fifo", "not-regular", "not a regular file", []],
    ["larger than 1 MiB", "big", "too-large", "larger than 1048576 bytes", []],
    ["below a ~/.ssh that is a symlink into a directory of another account", "symlinked-ssh", "unsafe-path", "a level of another account", ["/home/alice/sshdir\t1000\t1000\talice\talice"]],
  ] as const)("marks an account's principals file %s as refused, with no hash", (_name, kind, refused, reason, owners) => {
    const result = run(makeFixture({ bobPrincipals: kind, owners }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`warning: /home/bob/.ssh/principals: principals file refused as ${refused} (${reason})`);
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.principals).toEqual([{ path: "/home/bob/.ssh/principals", sha256: null, refused }]);
    expect(result.report).not.toContain(sha("invented-principal-of-alice\n"));
  });

  it("hashes an account's own principals file", () => {
    const bob = parsed(run(makeFixture({ bobPrincipals: "regular" }))).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.principals).toEqual([{ path: "/home/bob/.ssh/principals", sha256: sha("invented-principal\n") }]);
  });

  it("stops the walk at its timeout and writes no report", () => {
    const result = run(makeFixture({ slowWalk: true }), ["--walk-timeout", "1"]);
    expect(result.status).toBe(6);
    expect(result.stderr).toContain("passed its timeout of 1 s");
    expect(result.report).toBeNull();
  });

  it("leaves the old report.json whole when jq fails on a list past its bound", () => {
    const env = Array.from({ length: 257 }, (_, i) => `E${String(i)}=invented`);
    const result = run(makeFixture({ env, oldReport: "old\n" }));
    expect(result.status).toBe(7);
    expect(result.stderr).toContain("start.env_names holds 257 entries, more than 256");
    expect(result.report).toBe("old\n");
    expect(leftovers(result)).toEqual([]);
  });

  it("names more unguarded overlay paths than a report holds and writes no report (R17)", () => {
    const overlays = Array.from({ length: 65 }, (_, i) => ({ target: `/srv/many/${String(i).padStart(2, "0")}` }));
    const result = run(makeFixture({ overlays }));
    expect(result.status).toBe(4);
    expect(result.stderr).toContain("65 overlay paths have no guarding level, more than the 64 a report holds; no report written");
    expect(result.report).toBeNull();
  });

  it("is not stopped by directories an account makes and removes during the walk (B1)", () => {
    const fixture = makeFixture();
    const churners = [1, 2, 3, 4].map((w) => {
      const cwd = join(fixture, "root/home/bob/churn", `w${String(w)}`);
      mkdirSync(cwd, { recursive: true });
      return spawn(real("perl"), ["-e", 'while (1) { mkdir("d$_") for 1 .. 400; rmdir("d$_") for 1 .. 400; }'], { cwd, stdio: "ignore" });
    });
    try {
      for (let i = 0; i < 5; i++) {
        const result = run(fixture);
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
      }
      // The window between a directory's lstat and its opening is narrow, so the walker alone walks the churn often.
      for (let i = 0; i < 300; i++) {
        const walk = walkAlone(join(fixture, "root/home/bob/churn"));
        expect(walk.stderr).toBe("");
        expect(walk.status).toBe(0);
      }
    } finally {
      for (const churner of churners) churner.kill("SIGKILL");
    }
  }, 120_000);

  it("walks an account's tree of 2000 levels with 64 descriptors and lists a root setuid file on level 1500 (B1)", (ctx) => {
    const prlimit = realPath("prlimit") ?? "";
    needs(ctx, prlimit === "" ? "needs prlimit" : null);
    const deepFile = `/home/bob/deep${"/d".repeat(1500)}/s`;
    const fixture = makeFixture({ owners: ["/home/bob/\t1001\t1001\tbob\tbob", `${deepFile}\t0\t0\troot\troot`] });
    nest(join(fixture, "root/home/bob/deep"), 2000, "d", 1500);
    const special = parsed(run(fixture, [], [prlimit, "--nofile=64:64"])).values.special;
    expect(special.map((s) => s.path)).toEqual([...DEFAULT_SPECIAL, deepFile].sort());
    expect(special.find((s) => s.path === deepFile)).toMatchObject({ owner: "root", mode: "4755", sha256: sha("setuid of root\n") });
  }, 60_000);

  it("walks 8000 levels of 255-character names in 256 MiB of address space and lists a root setuid file in it (S29)", (ctx) => {
    const prlimit = realPath("prlimit") ?? "";
    needs(ctx, prlimit === "" ? "needs prlimit" : null);
    const name = "n".repeat(255);
    const deepFile = `/home/bob/deep${`/${name}`.repeat(14)}/s`;
    const fixture = makeFixture({ owners: ["/home/bob/\t1001\t1001\tbob\tbob", `${deepFile}\t0\t0\troot\troot`] });
    nest(join(fixture, "root/home/bob/deep"), 8000, name, 14);
    const special = parsed(run(fixture, [], [prlimit, `--as=${String(256 * 1024 * 1024)}`])).values.special;
    expect(special.map((s) => s.path)).toEqual([...DEFAULT_SPECIAL, deepFile].sort());
  }, 120_000);

  it("writes no line for an account's own setuid files on 1300 levels of 255-character names, so bash holds only root's (S32)", (ctx) => {
    const prlimit = realPath("prlimit") ?? "";
    needs(ctx, prlimit === "" ? "needs prlimit" : null);
    const fixture = makeFixture({ owners: ["/home/bob/\t1001\t1001\tbob\tbob"] });
    nest(join(fixture, "root/home/bob/deep"), 1300, "n".repeat(255), "all");
    const result = run(fixture, [], [prlimit, `--as=${String(256 * 1024 * 1024)}`]);
    expect(parsed(result).values.special.map((s) => s.path)).toEqual(DEFAULT_SPECIAL);
  }, 120_000);

  it("stops in the walk, naming it, at a reported file whose path passes 4095 bytes (S32)", () => {
    const fixture = makeFixture();
    nest(join(fixture, "root/opt/deep"), 20, "n".repeat(255), 20);
    const result = run(fixture);
    expect(result.status).toBe(6);
    expect(result.stderr).toMatch(/^walk: \/opt\/deep\/n{190}\.\.\.n+\/s: a reported special file has a path longer than the 4095 bytes the schema takes\n/m);
    expect(result.report).toBeNull();
  });

  it("checks its memory within a wide listing too and names that directory (S33)", () => {
    const fixture = makeFixture({ walkMemoryMib: 1 });
    mkdirSync(join(fixture, "root/home/bob/wide"), { recursive: true });
    for (let i = 0; i < 5000; i++) writeFileSync(join(fixture, "root/home/bob/wide", `f${String(i)}`), "");
    const result = run(fixture);
    expect(result.status).toBe(6);
    expect(result.stderr).toMatch(/^walk: \/[^\n]*\/root\/home\/bob\/wide: the walk passed its memory budget of 1 MiB\n/m);
  });

  it("takes about twice the time for twice the depth (S29)", () => {
    const name = "n".repeat(255);
    const base = mkdtempSync(join(tmpdir(), "reporter-depth-"));
    const timed = (levels: number): number => {
      nest(join(base, String(levels)), levels, name);
      const started = process.hrtime.bigint();
      const walk = walkAlone(join(base, String(levels)));
      expect(walk.stderr).toBe("");
      expect(walk.status).toBe(0);
      return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const once = timed(3000);
    const twice = timed(6000);
    expect(twice).toBeLessThan(3 * once + 500);
  }, 120_000);

  it("stops at its own memory budget and names the path where it stood (S29)", () => {
    const fixture = makeFixture({ walkMemoryMib: 1 });
    nest(join(fixture, "root/home/bob/deep"), 600, "d");
    const result = run(fixture);
    expect(result.status).toBe(6);
    expect(result.stderr).toMatch(/^walk: \/[^\n]*\/root\/home\/bob\/deep\/d\/d[/d]*\.\.\.[/d]*: the walk passed its memory budget of 1 MiB\n/m);
    expect(result.stderr).toContain("the walk of / failed; no report written");
    expect(result.report).toBeNull();
  });

  it("marks a key file it cannot stat as unreadable with no owner or mode, never as missing", () => {
    const fixture = makeFixture({ bobKeysUnseen: true });
    const result = run(fixture);
    // The run root is removed recursively after the run, which a directory without rights would stop.
    chmodSync(join(fixture, "root/mnt/nosuidfs/keys"), 0o755);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("warning: /mnt/nosuidfs/keys/bob: key file refused as unreadable (cannot stat it)");
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.key_files).toEqual([{ path: "/mnt/nosuidfs/keys/bob", owner: null, mode: null, keys: [], refused: "unreadable" }]);
  });

  it("skips a pruned mount by its name before its lstat, so a FUSE mount root cannot stat stops nothing (R18)", () => {
    const base = mkdtempSync(join(tmpdir(), "reporter-prune-"));
    mkdirSync(join(base, "fuse"));
    mkdirSync(join(base, "other"));
    const override = 'BEGIN { *CORE::GLOBAL::lstat = sub { if ($_[0] eq "fuse") { $! = 13; return (); } return CORE::lstat($_[0]); }; }';
    const walk = spawnSync(real("perl"), ["-e", override, "-e", helper("WALK_PL"), "--", "walk", "", "-", "192", "-", "0", "0", "root", base, join(base, "fuse")], { encoding: "utf8" });
    expect(walk.stderr).toBe("");
    expect(walk.status).toBe(0);
  });

  it.each([
    ["a read error, as EIO from a FUSE mount, while hashing (R24)", "sysread", "cannot read"],
    ["a failed resolve of the opened file (R25)", "readlink", "cannot resolve the opened file"],
  ] as const)("refuses a principals file on %s instead of stopping", (_name, call, reason) => {
    const file = join(mkdtempSync(join(tmpdir(), "reporter-hash-")), "principals");
    writeFileSync(file, "invented-principal\n");
    const override = `BEGIN { *CORE::GLOBAL::${call} = sub { $! = 5; return undef; }; }`;
    const me = String(process.getuid?.() ?? 0);
    const result = spawnSync(real("perl"), ["-e", override, "-e", helper("KEY_PL"), "--", file, "1048576", me, me, "-", "", "hash", "-"], { encoding: "utf8" });
    expect(result.stdout).toMatch(new RegExp(`^meta\t[^\n]*\nrefused unreadable ${reason}\n$`));
    expect(result.status).toBe(3);
  });

  it("exits with its own code when an open fails with errno 66, so the error never counts as gone (S31)", () => {
    const override = "BEGIN { *CORE::GLOBAL::sysopen = sub { $! = 66; return 0; }; }";
    const result = spawnSync(real("perl"), ["-e", override, "-e", helper("OPEN_PL"), "--", "nofollow", SCRIPT, "-", "-", real("cat")], { encoding: "utf8" });
    expect(result.status).toBe(70);
    expect(result.stderr).toMatch(/^cannot open: /);
  });

  it.each([".groundnote_json", "del(.groundnote_json)"])("stops and keeps the old report when the jq of %s is killed (S35)", (program) => {
    const result = run(makeFixture({ killJq: program, oldReport: "old\n" }));
    expect(result.status).not.toBe(0);
    expect(result.report).toBe("old\n");
    expect(leftovers(result)).toEqual([]);
  });

  it("refuses a malformed line in the fixture's owners table (S36)", () => {
    const result = run(makeFixture({ owners: ["/usr/bin/su-fake\t0\t0\troot\troot\textra"] }));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("line 8 of the fixture's owners table is malformed");
    expect(result.argv).not.toContain("perl\0");
  });

  it("names a kill from outside as such, not as its timeout (S29)", () => {
    const result = run(makeFixture({ killWalk: true }));
    expect(result.status).toBe(6);
    expect(result.stderr).toContain("the walk of / was killed by signal 9 before its timeout, most likely at the MemoryMax of the unit");
    expect(result.stderr).not.toContain("passed its timeout");
    expect(result.report).toBeNull();
  });

  it("stops, fail closed, when a directory is moved to another parent while the walker is in it (B1)", () => {
    const base = mkdtempSync(join(tmpdir(), "reporter-rename-"));
    mkdirSync(join(base, "a/x"), { recursive: true });
    mkdirSync(join(base, "b"));
    for (let i = 0; i < 3000; i++) writeFileSync(join(base, "a/x", `f${String(i)}`), "");
    const renamer = spawn(real("perl"), ["-e", 'while (1) { rename("a/x", "b/x"); rename("b/x", "a/x"); }'], { cwd: base, stdio: "ignore" });
    try {
      const runs = Array.from({ length: 40 }, () => walkAlone(base));
      const moved = runs.filter((r) => r.status === 5 && r.stderr.endsWith("/x: moved to another parent during the walk; no report\n"));
      expect(moved.length).toBeGreaterThan(0);
      expect(runs.filter((r) => r.status !== 0 && !moved.includes(r))).toEqual([]);
    } finally {
      renamer.kill("SIGKILL");
    }
  }, 60_000);

  it("counts capabilities only with rootid 0, so an account's v3 entry from its own user namespace is none (B2)", () => {
    const fixture = makeFixture({ xattrs: [`/home/bob/v3\t${CAPS_V3_ROOTID_1000}`, `/usr/bin/su-fake\t${CAPS_V3_ROOTID_1000}`] });
    put(join(fixture, "root"), "/home/bob/v3", "invented\n", 0o755);
    const special = parsed(run(fixture)).values.special;
    expect(special.map((s) => s.path)).toEqual(DEFAULT_SPECIAL);
    expect(special.find((s) => s.path === "/usr/bin/su-fake")?.caps).toBeNull();
    expect(special.find((s) => s.path === "/usr/bin/ping-fake")?.caps).toBe("cap_net_raw=ep");
  });

  it("ignores capabilities an account sets in its own user namespace, also under names with a line feed (B2)", (ctx) => {
    const setcap = realPath("setcap") ?? "";
    const unshare = realPath("unshare") ?? "";
    const getcap = realPath("getcap") ?? "";
    needs(ctx, setcap === "" || unshare === "" || getcap === "" ? "needs setcap, getcap and unshare" : null);
    const fixture = makeFixture();
    const root = join(fixture, "root");
    // b: a line feed in the name broke getcap's lines; c: the second line named a root file with the account's caps.
    const files = ["/home/bob/v3", "/home/bob/b\nname", "/home/bob/a\n/usr/bin/su-fake"];
    for (const file of files) {
      put(root, file, "invented\n", 0o755);
      const set = spawnSync(unshare, ["--user", "--map-root-user", setcap, "cap_net_raw+ep", join(root, file)], { encoding: "utf8" });
      needs(ctx, set.status === 0 ? null : `needs an account to set capabilities in its own user namespace: ${set.stderr.trim()}`);
    }
    expect(spawnSync(getcap, [join(root, "home/bob/v3")], { encoding: "utf8" }).stdout).toContain("cap_net_raw=ep");
    const special = parsed(run(fixture)).values.special;
    expect(special.map((s) => s.path)).toEqual(DEFAULT_SPECIAL);
    expect(special.find((s) => s.path === "/usr/bin/su-fake")?.caps).toBeNull();
  });

  it("skips a plain account's own setuid file with a line feed in its name (S17 before the name check)", () => {
    const fixture = makeFixture({ owners: ["/home/bob/\t1001\t1001\tbob\tbob"] });
    put(join(fixture, "root"), "/home/bob/odd\nname", "setuid of bob\n", 0o4755);
    expect(parsed(run(fixture)).values.special.map((s) => s.path)).toEqual(DEFAULT_SPECIAL);
  });

  it("stops with a clear message at a root setuid file whose name the schema refuses (B2)", () => {
    const fixture = makeFixture();
    put(join(fixture, "root"), "/usr/bin/odd\nname", "setuid of root\n", 0o4755);
    const result = run(fixture);
    expect(result.status).toBe(5);
    expect(result.stderr).toContain("a reported special file has a control or invisible character in its name: $'/usr/bin/odd\\nname'");
    expect(result.report).toBeNull();
  });

  it.each([
    ["a first line with PRIVATE KEY above a key", `invented PRIVATE KEY line\n${KEYS.aliceExtra.line}\n`],
    ["a line that is no key", `${KEYS.alice.line}\nnot a key at all\n`],
  ])("refuses an account's key file with %s as unparsed (B3)", (_name, text) => {
    const result = run(makeFixture({ bobKeyText: text }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("warning: /home/bob/.ssh/authorized_keys: key file refused as unparsed (a line ssh-keygen gives no single fingerprint for)");
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.key_files).toEqual([{ path: "/home/bob/.ssh/authorized_keys", owner: "root", mode: "0600", keys: [], refused: "unparsed" }]);
  });

  it("fingerprints every key line as sshd reads it: options, comments, blank lines, CRLF, PRIVATE KEY in a comment (B3)", () => {
    const commented = KEYS.aliceExtra.line.replace("invented@example", "PRIVATE KEY");
    const text = `# invented\n\nfrom="192.0.2.1",no-pty ${KEYS.alice.line}\r\n${commented}\n   \n${KEYS.ca.line}`;
    const bob = parsed(run(makeFixture({ bobKeyText: text }))).values.accounts.login.find((l) => l.account === "bob");
    const keys = bob?.key_files[0]?.keys ?? [];
    expect([...keys].sort()).toEqual([KEYS.alice.fingerprint, KEYS.aliceExtra.fingerprint, KEYS.ca.fingerprint].sort());
    expect(bob?.key_files[0]?.refused).toBeUndefined();
  });

  it("leaves out a crontab gone between its listing and its stat, without stopping (S4)", () => {
    const path = "/var/spool/cron/crontabs/alice";
    const values = parsed(run(makeFixture({ vanishOnStat: path }))).values;
    expect(values.files.cron.map((f) => f.path)).not.toContain(path);
    expect(values.files.cron.map((f) => f.path)).toContain("/etc/crontab");
  });

  // An account's key file has no stat in bash: KEY_PL's level check is its stat, so the file goes as KEY_PL starts.
  it("leaves out an account's key file gone between its listing and its stat, without stopping (S4)", () => {
    const keyHook = 'BEGIN { if ($ARGV[0] =~ m{/home/alice/\\.ssh/authorized_keys\\z}) { rename($ARGV[0], "$ARGV[0].gone") or die "cannot move it\\n"; } }';
    const values = parsed(run(makeFixture({ keyHook }))).values;
    expect(values.accounts.login.find((l) => l.account === "alice")?.key_files.map((f) => f.path)).not.toContain("/home/alice/.ssh/authorized_keys");
    expect(values.files.cron.map((f) => f.path)).toContain("/etc/crontab");
  });

  it("leaves out a crontab gone between its stat and its open, which the open helper exits 66 for (S4)", () => {
    const values = parsed(run(makeFixture({ vanishAfterStat: "/var/spool/cron/crontabs/alice" }))).values;
    expect(values.files.cron.map((f) => f.path)).toEqual(["/etc/crontab"]);
  });

  it.each([
    ["0", "0\n", "fs.protected_hardlinks is 0, not 1"],
    ["unreadable", null, "cannot read /proc/sys/fs/protected_hardlinks"],
  ] as const)("stops without a report when fs.protected_hardlinks is %s", (_name, hardlinks, message) => {
    const result = run(makeFixture({ hardlinks, oldReport: "old\n" }));
    expect(result.status).toBe(8);
    expect(result.stderr).toContain(message);
    expect(result.report).toBe("old\n");
    expect(leftovers(result)).toEqual([]);
  });

  it("refuses an account's key file with more than 64 keys as too-large (S5)", () => {
    const text = `${Array.from({ length: 65 }, () => sshKey().line).join("\n")}\n`;
    const result = run(makeFixture({ bobKeyText: text }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("warning: /home/bob/.ssh/authorized_keys: key file refused as too-large (more than 64 keys)");
    const bob = IntegrityReport.parse(JSON.parse(result.report ?? "null")).values.accounts.login.find((l) => l.account === "bob");
    expect(bob?.key_files).toEqual([{ path: "/home/bob/.ssh/authorized_keys", owner: "root", mode: "0600", keys: [], refused: "too-large" }]);
  }, 60_000);

  it("writes no report past the 64 KiB the service reads and leaves the old one whole (S5)", () => {
    const result = run(makeFixture({ cronFiles: 250, oldReport: "old\n" }));
    expect(result.status).toBe(7);
    expect(result.stderr).toMatch(/report\.json holds \d+ bytes, more than the 65536 the service reads; no report written/);
    expect(result.report).toBe("old\n");
    expect(leftovers(result)).toEqual([]);
  }, 120_000);

  // As built, Match blocks: `sshd -T -C user=<account>` resolves a Match User or Group block, so its values stand per
  // account, and an account whose command or CA differs from the global one is listed whatever its shell.
  it("lists the commands and TrustedUserCAKeys per account as a Match User or Group block sets them", () => {
    const own = (values: { akc?: string; akcu?: string; apc?: string; apcu?: string; tuc?: string }): string =>
      `authorizedkeysfile .ssh/authorized_keys\nauthorizedprincipalsfile /etc/ssh/principals/%u\nauthorizedkeyscommand ${values.akc ?? "none"}\nauthorizedkeyscommanduser ${values.akcu ?? "none"}\nauthorizedprincipalscommand ${values.apc ?? "none"}\nauthorizedprincipalscommanduser ${values.apcu ?? "none"}\ntrustedusercakeys ${values.tuc ?? "/etc/ssh/ca.pub"}\n`;
    const fixture = makeFixture({
      passwd: ["tunnel:x:1002:1002::/home/tunnel:/usr/sbin/nologin", "certs:x:1003:1003::/home/certs:/usr/sbin/nologin", "runner:x:1004:1004::/home/runner:/usr/sbin/nologin"],
      sshdConf: "Match User alice\n  TrustedUserCAKeys /etc/ssh/ca-alice.pub\nMatch Group tunnelers\n  AuthorizedKeysCommand /usr/local/bin/invented-keys %u\n  AuthorizedKeysCommandUser invented-keys\nMatch User certs\n  AuthorizedPrincipalsCommand /usr/local/bin/invented-principals %u\nMatch User runner\n  AuthorizedPrincipalsCommandUser invented-principals\n",
      sshdAnswers: {
        alice: own({ tuc: "/etc/ssh/ca-alice.pub" }),
        tunnel: own({ akc: "/usr/local/bin/invented-keys %u", akcu: "invented-keys" }),
        certs: own({ apc: "/usr/local/bin/invented-principals %u" }),
        runner: own({ apcu: "invented-principals" }),
      },
    });
    put(join(fixture, "root"), "/etc/ssh/ca-alice.pub", `${KEYS.rootOnly.line}\n`);
    const accounts = parsed(run(fixture)).values.accounts;
    expect(accounts.sshd).toMatchObject({ authorizedkeyscommand: "none", trustedusercakeys: "/etc/ssh/ca.pub" });
    expect(accounts.login.find((l) => l.account === "alice")).toMatchObject({
      authorizedkeyscommand: null,
      trustedusercakeys: "/etc/ssh/ca-alice.pub",
      ca_keys: { path: "/etc/ssh/ca-alice.pub", owner: "root", mode: "0644", keys: [KEYS.rootOnly.fingerprint] },
    });
    const bare = { key_files: [], principals: [], ...OWN_AS_GLOBAL };
    expect(accounts.login.find((l) => l.account === "tunnel")).toEqual({
      ...bare, account: "tunnel", uid: 1002, gid: 1002, shell: "/usr/sbin/nologin",
      authorizedkeyscommand: "/usr/local/bin/invented-keys %u", authorizedkeyscommanduser: "invented-keys",
    });
    expect(accounts.login.find((l) => l.account === "certs")).toEqual({
      ...bare, account: "certs", uid: 1003, gid: 1003, shell: "/usr/sbin/nologin", authorizedprincipalscommand: "/usr/local/bin/invented-principals %u",
    });
    expect(accounts.login.find((l) => l.account === "runner")).toEqual({
      ...bare, account: "runner", uid: 1004, gid: 1004, shell: "/usr/sbin/nologin", authorizedprincipalscommanduser: "invented-principals",
    });
    expect(accounts.login.map((l) => l.account)).not.toContain("daemon");
  });

  it.each([
    ["keys", "authorizedkeyscommand /usr/local/bin/invented-keys %u\nauthorizedkeyscommanduser invented-keys\nauthorizedprincipalscommand none\nauthorizedprincipalscommanduser none\n"],
    ["principals", "authorizedkeyscommand none\nauthorizedkeyscommanduser none\nauthorizedprincipalscommand /usr/local/bin/invented-principals %u\nauthorizedprincipalscommanduser invented-principals\n"],
  ] as const)("pins the global %s command and lists every account while it is not none, without repeating it", (_name, commands) => {
    const fixture = makeFixture({ sshdGlobal: `port 22\nauthorizedkeysfile .ssh/authorized_keys\n${commands}trustedusercakeys /etc/ssh/ca.pub\nauthorizedprincipalsfile /etc/ssh/principals/%u\n` });
    const accounts = parsed(run(fixture)).values.accounts;
    const global = Object.fromEntries(commands.trim().split("\n").map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]));
    expect(accounts.sshd).toEqual({ authorizedkeysfile: ".ssh/authorized_keys", trustedusercakeys: "/etc/ssh/ca.pub", authorizedprincipalsfile: "/etc/ssh/principals/%u", ...global });
    expect(accounts.login.find((l) => l.account === "daemon")).toEqual({ account: "daemon", uid: 1, gid: 1, shell: "/usr/sbin/nologin", key_files: [], principals: [], ...OWN_AS_GLOBAL });
  });

  // S4: a CA without a principals file takes a certificate that names the account, so sshd lets every account in.
  it.each([
    ["/etc/ssh/ca.pub", "none", true],
    ["/etc/ssh/ca.pub", "/etc/ssh/principals/%u", false],
    ["none", "none", false],
  ] as const)("with TrustedUserCAKeys %s and AuthorizedPrincipalsFile %s lists every account: %s (S4)", (ca, principals, every) => {
    const global = SSHD_GLOBAL.replace("trustedusercakeys /etc/ssh/ca.pub", `trustedusercakeys ${ca}`).replace("authorizedprincipalsfile /etc/ssh/principals/%u", `authorizedprincipalsfile ${principals}`);
    const login = parsed(run(makeFixture({ sshdGlobal: global }))).values.accounts.login;
    expect(login.map((l) => l.account).includes("daemon")).toBe(every);
  });

  // R3/S3: about 30 system accounts of a Debian host under a global command stay far below the 32 KiB of a manifest.
  it("keeps a Debian host's system accounts under a global command below 32 KiB", () => {
    const system = Array.from({ length: 30 }, (_, i) => `sys${String(i).padStart(2, "0")}:x:${String(100 + i)}:${String(100 + i)}::/nonexistent:/usr/sbin/nologin`);
    const global = SSHD_GLOBAL.replace("authorizedkeyscommand none", "authorizedkeyscommand /usr/local/bin/invented-keys %u");
    const result = run(makeFixture({ passwd: system, sshdGlobal: global }));
    const login = parsed(result).values.accounts.login;
    expect(login.filter((l) => l.account.startsWith("sys"))).toHaveLength(30);
    expect(Buffer.byteLength(result.report ?? "", "utf8")).toBeLessThan(32 * 1024);
  }, 120_000);

  it("names a global command as the cause when it lists more accounts than a report holds", () => {
    const many = Array.from({ length: 260 }, (_, i) => `sys${String(i).padStart(3, "0")}:x:${String(2000 + i)}:${String(2000 + i)}::/nonexistent:/usr/sbin/nologin`);
    const global = SSHD_GLOBAL.replace("authorizedprincipalscommand none", "authorizedprincipalscommand /usr/local/bin/invented-principals %u");
    const result = run(makeFixture({ passwd: many, sshdGlobal: global, oldReport: "old\n" }));
    expect(result.status).toBe(7);
    expect(result.stderr).toContain("more than the 256 a report holds: a global command lists every account");
    expect(result.report).toBe("old\n");
  }, 300_000);

  it.each([
    ["AuthorizedKeysCommand under Match Address", "Match Address 192.0.2.0/24\n  AuthorizedKeysCommand /usr/local/bin/invented-keys %u\n", "line 2: AuthorizedKeysCommand in the Match block of /etc/ssh/sshd_config.d/20-invented.conf line 1"],
    ["AuthorizedPrincipalsCommand under Match RDomain", "Match RDomain invented\n  AuthorizedPrincipalsCommand /usr/local/bin/invented-principals %u\n", "line 2: AuthorizedPrincipalsCommand in the Match block"],
    ["AuthorizedKeysCommandUser under Match LocalAddress", "Match LocalAddress 203.0.113.5\n  AuthorizedKeysCommandUser invented-keys\n", "line 2: AuthorizedKeysCommandUser in the Match block"],
    ["AuthorizedPrincipalsCommandUser under Match Address", "Match Address 192.0.2.9\n  AuthorizedPrincipalsCommandUser invented-principals\n", "line 2: AuthorizedPrincipalsCommandUser in the Match block"],
    ["TrustedUserCAKeys under Match User with LocalPort", "Match User alice LocalPort 2222\nTrustedUserCAKeys /etc/ssh/ca-alice.pub\n", "line 2: TrustedUserCAKeys in the Match block"],
    ["AuthorizedKeysFile under Match Host, lower case and with =", "match host=*.invented.example\n  authorizedkeysfile=/etc/ssh/keys/%u\n", "line 2: authorizedkeysfile in the Match block"],
    ["a double quote in a Match line", "Match User \"alice\"\n  AuthorizedPrincipalsFile /etc/ssh/principals/%u\n", "line 1: a quote, backslash or # in the Match line"],
    ["an Include in a Match block on Address", "Match Address 198.51.100.7\n  Include /etc/ssh/sshd_config.d/30-invented.conf\n", "line 2: an Include in the Match block"],
    ["an Include outside sshd_config.d", "Include /etc/ssh/invented-extra/*.conf\n", "line 1: an Include of files outside /etc/ssh/sshd_config.d/"],
    ["an Include with ..", "Include sshd_config.d/../invented.conf\n", "line 1: an Include of files outside /etc/ssh/sshd_config.d/"],
    ["an Include into a subdirectory", "Include /etc/ssh/sshd_config.d/sub/*.conf\n", "line 1: an Include of files outside /etc/ssh/sshd_config.d/"],
    // S1 of the security review of the Match blocks: four ways the old scanner split a line otherwise than sshd.
    ["a single quote and # in a Match line (S1, 1)", "Match User '*, #' Address 203.0.113.5\n  AuthorizedKeysCommand /usr/local/bin/invented-keys\n", "line 1: a quote, backslash or # in the Match line"],
    ["a line that begins with = (S1, 2)", "=Match Address 203.0.113.5\n  AuthorizedKeysCommand /usr/local/bin/invented-keys\n", "line 1: a line that begins with ="],
    ["a NUL byte (S1, 3)", "Match \0User *\nAddress 203.0.113.5\n  AuthorizedKeysCommand /usr/local/bin/invented-keys\n", ": a NUL or CR byte"],
    ["a quote and # in an Include line (S1, 4)", "Include /etc/ssh/sshd_config.d/a' #' /var/tmp/invented.conf\n", "line 1: a quote, backslash or # in the Include line"],
    ["a CR byte", "PasswordAuthentication no\r\n", ": a NUL or CR byte"],
    ["a # comment behind Match", "Match User alice # invented\n", "line 1: a quote, backslash or # in the Match line"],
    ["a backslash in an Include line", "Include sshd_config.d/a\\ b.conf\n", "line 1: a quote, backslash or # in the Include line"],
    ["a keyword with a hyphen", "Authorized-KeysCommand /usr/local/bin/invented-keys\n", "line 1: a keyword that is not a letter, then letters or digits, followed by blanks or one ="],
    ["a keyword followed by a form feed", "Match\fAddress 203.0.113.5\n", "line 1: a keyword that is not a letter, then letters or digits, followed by blanks or one ="],
    ["a keyword that begins with a digit (R5)", "11Forwarding yes\n", "line 1: a keyword that is not a letter, then letters or digits, followed by blanks or one ="],
    // Five keywords of how a key or host is accepted, decided by the orchestrator, 2026-11-16.
    ["PubkeyAuthentication under Match Address", "Match Address 203.0.113.5\n  PubkeyAuthentication no\n", "line 2: PubkeyAuthentication in the Match block"],
    ["HostbasedAuthentication under Match Host", "Match Host *.invented.example\n  HostbasedAuthentication yes\n", "line 2: HostbasedAuthentication in the Match block"],
    ["IgnoreRhosts under Match LocalAddress", "Match LocalAddress 192.0.2.1\n  IgnoreRhosts no\n", "line 2: IgnoreRhosts in the Match block"],
    ["IgnoreUserKnownHosts under Match Address", "Match Address 198.51.100.7\n  IgnoreUserKnownHosts yes\n", "line 2: IgnoreUserKnownHosts in the Match block"],
    ["GSSAPIAuthentication under Match RDomain", "Match RDomain invented\n  GSSAPIAuthentication yes\n", "line 2: GSSAPIAuthentication in the Match block"],
  ] as const)("stops without a report when %s (as built, Match blocks)", (_name, text, message) => {
    const result = run(makeFixture({ sshdConf: text, oldReport: "old\n" }));
    expect(result.status).toBe(9);
    expect(result.stderr).toContain(`/etc/ssh/sshd_config.d/20-invented.conf${message.startsWith(":") ? "" : " "}${message}`);
    expect(result.report).toBe("old\n");
    expect(leftovers(result)).toEqual([]);
  });

  // OpenSSH 10 prints its keywords in CamelCase; the report reads them without regard to case (decided by the
  // orchestrator, 2026-11-16).
  it("reads sshd -T in CamelCase as in lower case", () => {
    const camel = (text: string): string => text
      .replace(/^authorizedkeysfile /gm, "AuthorizedKeysFile ").replace(/^authorizedkeyscommand /gm, "AuthorizedKeysCommand ")
      .replace(/^authorizedkeyscommanduser /gm, "AuthorizedKeysCommandUser ").replace(/^trustedusercakeys /gm, "TrustedUserCAKeys ")
      .replace(/^authorizedprincipalsfile /gm, "AuthorizedPrincipalsFile ").replace(/^authorizedprincipalscommand /gm, "AuthorizedPrincipalsCommand ")
      .replace(/^authorizedprincipalscommanduser /gm, "AuthorizedPrincipalsCommandUser ").replace(/^port /gm, "Port ");
    const alice = `authorizedkeysfile .ssh/authorized_keys /etc/ssh/keys/%u\nauthorizedprincipalsfile none\n${SSHD_GLOBAL_REST}`;
    expect(camel(alice)).not.toMatch(/^[a-z]/m);
    const accounts = parsed(run(makeFixture({ sshdGlobal: camel(SSHD_GLOBAL), sshdAnswers: { alice: camel(alice) } }))).values.accounts;
    expect(accounts).toEqual(report.values.accounts);
  });

  // A keyword the output of sshd -T lacks never stands as an empty value that could pass for none.
  it.each([
    ["the global output", { sshdGlobal: SSHD_GLOBAL.replace("authorizedprincipalscommanduser none\n", "") }, "sshd -T gives no authorizedprincipalscommanduser"],
    ["an account's output", { sshdAnswers: { alice: `authorizedkeysfile .ssh/authorized_keys\nauthorizedprincipalsfile none\n${SSHD_GLOBAL_REST.replace("authorizedkeyscommand none\n", "")}` } }, "sshd -T -C user=alice gives no authorizedkeyscommand"],
  ] as const)("stops without a report when %s lacks a keyword of the report", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.status).toBe(9);
    expect(result.stderr).toContain(`${message}; no report written`);
    expect(result.report).toBe("old\n");
  });

  // R1: a Match block in sshd_config itself, and an sshd_config.d the report does not follow.
  it.each([
    ["a Match block on Address in sshd_config", { sshdMain: "AuthorizedKeysFile .ssh/authorized_keys\nMatch Address 203.0.113.5\n  AuthorizedKeysCommand /usr/local/bin/invented-keys\n" }, "/etc/ssh/sshd_config line 3: AuthorizedKeysCommand in the Match block of /etc/ssh/sshd_config line 2"],
    ["a symlinked sshd_config.d", { sshdDirLink: true }, "/etc/ssh/sshd_config.d is a symlink the report does not follow"],
    // S5: sshd would read a FIFO or device the report cannot hash; a name shows as printf %q shows it.
    ["a FIFO in sshd_config.d (S5)", { sshdFifo: "30-invented.conf" }, "/etc/ssh/sshd_config.d/30-invented.conf is neither a regular file, a symlink nor a directory, and sshd would load it; no report written"],
    ["a FIFO with a line feed in its name (S5)", { sshdFifo: "30-invented\n.conf" }, "$'/etc/ssh/sshd_config.d/30-invented\\n.conf' is neither a regular file"],
    ["a refused file with a line feed in its name", { sshdConfName: "20-invented\n.conf", sshdConf: "Match Address 203.0.113.5\n  PubkeyAuthentication no\n" }, "$'/etc/ssh/sshd_config.d/20-invented\\n.conf' line 2: PubkeyAuthentication in the Match block of /etc/ssh/sshd_config.d/20-invented\\x0a.conf line 1"],
  ] as const)("stops without a report at %s (as built, Match blocks)", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.status).toBe(9);
    expect(result.stderr).toContain(message);
    expect(result.report).toBe("old\n");
  });

  // S3 and S4 of the review of the Match blocks: what sshd reads through a symlink in sshd_config.d is root's alone and
  // a regular file, and the report pins its content beside the target text.
  it.each([
    ["in sshd_config.d (S3)", {}, "/etc/ssh/sshd_config.d/30-invented.conf", "../invented-target", SSHD_LINK_TEXT],
    ["as sshd_config itself (S7)", { main: true }, "/etc/ssh/sshd_config", "invented-target", SSHD_MAIN_DEFAULT],
    ["through a symlink of root in a directory of root (S6)", { way: "hop", closed: true }, "/etc/ssh/sshd_config.d/30-invented.conf", "../invented-open/hop", SSHD_LINK_TEXT],
  ] as const)("pins a symlink %s by its target text and by the content it leads to", (_name, sshdLink, path, text, content) => {
    const result = run(makeFixture({ sshdLink }));
    expect(result.status, result.stderr).toBe(0);
    const files = parsed(result).values.files.sshd;
    expect(files.find((f) => f.path === path)).toEqual({ path, sha256: sha(text), content_sha256: sha(content) });
    expect(files.filter((f) => "content_sha256" in f)).toHaveLength(1);
  });

  // R13: the owners table stands for another owner, as a run without root cannot chown.
  const NOT_ROOTS = ": a file that root does not own or that group or others may write";
  const OPEN_DIR = ": a directory on its way that group or others may write, sticky bit or not";
  const NOT_REGULAR = ": neither a regular file nor a symlink to one, and sshd would still open it";
  it.each([
    ["a file group may write (S3)", { sshdLink: { mode: 0o664 } }, NOT_ROOTS],
    ["a file others may write (S3)", { sshdLink: { mode: 0o646 } }, NOT_ROOTS],
    ["a file of another account (R13)", { sshdLink: {}, owners: ["/etc/ssh/invented-target\t1000\t1000\talice\talice"] }, NOT_ROOTS],
    ["a file in a directory others may write (S6)", { sshdLink: { way: "open-dir" } }, OPEN_DIR],
    // As sshd's safe_path: a sticky bit does not make such a directory root's alone (decided by the orchestrator, 2026-11-17).
    ["a file in a directory others may write, with the sticky bit (S6)", { sshdLink: { way: "open-dir", sticky: true } }, OPEN_DIR],
    ["a file through a symlink in a directory others may write (S6)", { sshdLink: { way: "hop" } }, OPEN_DIR],
    ["a file through a symlink of another account (S6)", { sshdLink: { way: "hop", closed: true }, owners: ["/etc/ssh/invented-open/hop\t1000\t1000\talice\talice"] }, ": a symlink on its way that root does not own"],
    ["a FIFO (S4)", { sshdLink: { kind: "fifo" } }, NOT_REGULAR],
    ["a directory (S4)", { sshdLink: { kind: "dir" } }, NOT_REGULAR],
    ["a device (S4, S6)", { sshdLink: { kind: "device" } }, ": it leads below /proc, /sys or /dev"],
    ["sshd_config itself, to a file group may write (S7)", { sshdLink: { main: true, mode: 0o664 } }, NOT_ROOTS],
  ] as const)("stops without a report at a symlink to %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    const path = "main" in options.sshdLink ? "/etc/ssh/sshd_config" : "/etc/ssh/sshd_config.d/30-invented.conf";
    expect(result.status, result.stderr).toBe(9);
    expect(result.stderr).toContain(`${path}${message}`);
    expect(result.stderr).toMatch(/; no report written\n/);
    expect(result.report).toBe("old\n");
  });

  // R16 of the review of the Match blocks: a regular file of the configuration goes through the same walk as a symlink's
  // target, every level below the fixture's root and the file root's alone.
  const MAIN = "/etc/ssh/sshd_config";
  const OPEN_CONF_DIR = ": a directory that root does not own or that group or others may write, sticky bit or not";
  const DROP_IN = "/etc/ssh/sshd_config.d/10-invented.conf";
  it.each([
    ["a file in sshd_config.d others may write", { sshdModes: { [DROP_IN]: 0o666 } }, DROP_IN, NOT_ROOTS],
    ["a file in sshd_config.d of another account", { owners: [`${DROP_IN}\t1000\t1000\talice\talice`] }, DROP_IN, NOT_ROOTS],
    ["an sshd_config.d others may write", { sshdModes: { "/etc/ssh/sshd_config.d": 0o777 } }, "/etc/ssh/sshd_config.d", OPEN_CONF_DIR],
    // S10: the directory counts when empty too, a sticky bit no exception.
    ["an empty sshd_config.d others may write", { sshdDirEmpty: true, sshdModes: { "/etc/ssh/sshd_config.d": 0o777 } }, "/etc/ssh/sshd_config.d", OPEN_CONF_DIR],
    ["an empty sshd_config.d others may write, with the sticky bit", { sshdDirEmpty: true, sshdModes: { "/etc/ssh/sshd_config.d": 0o1777 } }, "/etc/ssh/sshd_config.d", OPEN_CONF_DIR],
    ["an empty sshd_config.d of another account", { sshdDirEmpty: true, owners: ["/etc/ssh/sshd_config.d\t1000\t1000\talice\talice"] }, "/etc/ssh/sshd_config.d", OPEN_CONF_DIR],
    ["an sshd_config others may write", { sshdModes: { [MAIN]: 0o666 } }, MAIN, NOT_ROOTS],
    ["an /etc/ssh of another account", { owners: ["/etc/ssh\t1000\t1000\talice\talice"] }, MAIN, ": a directory on its way that root does not own"],
    // No openat2 (Linux before 5.6, or a seccomp filter): the run stops, never opens without the checks.
    ...(["ENOSYS", "EPERM"] as const).map((errno) => [`openat2 failing with ${errno}`, { sshdHook: `BEGIN { use POSIX (); *CORE::GLOBAL::syscall = sub { if ($_[0] == 437) { $! = POSIX::${errno}(); return -1; } return CORE::syscall($_[0], @_[1 .. $#_]); }; }` }, MAIN, ": openat2 is refused ("] as const),
  ] as const)("stops without a report at %s (R16)", (_name, options, path, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.status, result.stderr).toBe(9);
    expect(result.stderr).toContain(`${path}${message}`);
    expect(result.stderr).toMatch(/; no report written\n/);
    expect(result.report).toBe("old\n");
  });

  // The loop over sshd_config.d reads find through a process substitution: a reader that ends otherwise than with 0 or
  // 9 and a listing that fails both stop the run with exit 5 (its exit 9 the cases above show).
  it.each([
    ["the reader of a file ends with another code", { sshdHook: "BEGIN { exit 70; }" }, "/etc/ssh/sshd_config: cannot read the sshd configuration"],
    ["the listing of sshd_config.d fails", { findFails: true }, "/etc/ssh/sshd_config.d: cannot list it"],
  ] as const)("stops with exit 5 and no report when %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.status, result.stderr).toBe(5);
    expect(result.stderr).toContain(message);
    expect(result.report).toBe("old\n");
  });

  it("writes its report over Debian 12's default sshd_config (R5)", () => {
    const result = run(makeFixture({ sshdMain: DEBIAN_SSHD_CONFIG }));
    expect(result.status, result.stderr).toBe(0);
    expect(parsed(result).values.files.sshd.map((f) => f.path)).toContain("/etc/ssh/sshd_config");
  });

  it("writes its report when a Match block on a connection's criterion sets none of the seven values", () => {
    const text = "\n# invented comment\nMatch Address 192.0.2.0/24\n  PasswordAuthentication yes\nMatch all\n  AuthorizedKeysCommand none\nMatch User alice\n  Include sshd_config.d/10-invented.conf\nMatch Group=staff\n\tAuthorizedKeysCommandUser = nobody\n";
    expect(parsed(run(makeFixture({ sshdConf: text }))).values.files.sshd.map((f) => f.path)).toContain("/etc/ssh/sshd_config.d/20-invented.conf");
  });
});

// Its own block: the block above runs the script as a plain runner in beforeAll, which a root run would refuse. Only uid
// 0 can switch to an account, so these tests run as root, in the container and in a CI step of their own.
describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture as root", () => {
  function needsRoot(ctx: TestContext): void {
    const reason = process.getuid?.() !== 0 ? "needs uid 0 to switch to an account" : realPath("setpriv") === null ? "needs setpriv" : null;
    if (reason !== null && process.env.GROUNDNOTE_REQUIRE_REPORTER_ROOT === "1") throw new Error(`GROUNDNOTE_REQUIRE_REPORTER_ROOT=1, but ${reason}`);
    if (reason !== null) ctx.skip(reason);
  }

  // Each openat2 of an account path and each sysread of KEY_PL, and its end, notes the Uid line (real, effective, saved,
  // file system) and the groups; the probe of / runs as root before the switch.
  const hook = (log: string) => [
    "BEGIN {",
    `  my $note = sub { open(my $s, "<", "/proc/self/status") or die "no status\\n"; my @l = grep { /^(Uid|Groups):/ } <$s>; chomp @l; open(my $o, ">>", "${log}") or die "no log\\n"; print $o "$_[0] @l\\n"; };`,
    '  *CORE::GLOBAL::syscall = sub { $note->("open") if $_[0] == 437 && $_[2] ne "/"; return CORE::syscall($_[0], @_[1 .. $#_]); };',
    '  *CORE::GLOBAL::sysread = sub (*\\$$;$) { $note->("read"); return CORE::sysread($_[0], ${$_[1]}, $_[2], $_[3] // 0); };',
    '  eval q{END { $note->("end") }};',
    "}",
  ].join("\n");

  // KEY_PL as root on a host: an invented tree with files of root, of bob (1001, group 999) and a directory bob cannot
  // search; each file opened with bob's or alice's rights.
  it("reads an account's files with the account's rights, root's uid kept as real and saved uid", (ctx) => {
    needsRoot(ctx);
    const base = mkdtempSync("/tmp/reporter-rights-");
    chmodSync(base, 0o755);
    put(base, "/etc/invented-secret", "invented-root-secret\n", 0o600);
    put(base, "/etc/invented-readable", "invented-readable\n", 0o644);
    put(base, "/etc/ssh/keys/alice", `${KEYS.aliceExtra.line}\n`, 0o600);
    put(base, "/locked/bob", "invented-principal\n", 0o644);
    chmodSync(join(base, "locked"), 0o700);
    put(base, "/home/bob/.ssh/own", "invented-principal\n", 0o600);
    symlinkSync(join(base, "etc/invented-secret"), join(base, "home/bob/.ssh/link"));
    // A way through a magic link below /proc, which could lead into a mount namespace of bob's own (S41).
    symlinkSync(`/proc/self/root${join(base, "etc/invented-readable")}`, join(base, "home/bob/.ssh/magic"));
    // bob's second home with a ~/.ssh that is itself such a magic link, onto bob's own ~/.ssh.
    mkdirSync(join(base, "home/bob2"), { mode: 0o755 });
    symlinkSync(`/proc/self/root${join(base, "home/bob/.ssh")}`, join(base, "home/bob2/.ssh"));
    for (const path of ["/home/bob", "/home/bob/.ssh", "/home/bob/.ssh/own", "/home/bob/.ssh/link", "/home/bob/.ssh/magic", "/home/bob2", "/home/bob2/.ssh"]) expect(spawnSync("chown", ["-h", "1001:999", join(base, path)]).status).toBe(0);
    const keyPl = (path: string, mode: string, rights: string, log: string) => {
      writeFileSync(log, "");
      chmodSync(log, 0o666);
      return spawnSync(real("perl"), ["-e", hook(log), "-e", helper("KEY_PL"), "--", join(base, path), "1048576", rights.startsWith("1000") ? "1000" : "1001", "0", "-", "", mode, rights], { encoding: "utf8" });
    };
    const bob = "999:999,1001";
    const link = keyPl("/home/bob/.ssh/link", "hash", bob, join(base, "link.log"));
    expect(link.stdout).toMatch(/^meta\t1001\t999\t[^\n]*\t0777\nrefused unreadable cannot open\n$/);
    expect(link.stdout).not.toContain(sha("invented-root-secret\n"));
    expect(link.status).toBe(3);
    const mine = keyPl("/home/bob/.ssh/own", "hash", bob, join(base, "own.log"));
    expect(mine.stdout).toMatch(new RegExp(`^meta\t1001\t999\t[^\n]*\t0600\n${sha("invented-principal\n")}\n$`));
    expect(mine.status).toBe(0);
    // A key file root keeps for alice with mode 0600: sshd, opening it as alice, cannot read it either.
    const alice = keyPl("/etc/ssh/keys/alice", "keys", "1000:1000", join(base, "alice.log"));
    expect(alice.stdout).toMatch(/^meta\t0\t0\t[^\n]*\t0600\nrefused unreadable cannot open\n$/);
    // Owner, mode and existence of a file bob cannot see stay unknown to the report.
    const locked = keyPl("/locked/bob", "hash", bob, join(base, "locked.log"));
    expect(locked.stdout).toBe("refused unreadable cannot stat it\n");
    const magic = keyPl("/home/bob/.ssh/magic", "hash", bob, join(base, "magic.log"));
    expect(magic.stdout).toMatch(/^meta\t1001\t999\t[^\n]*\t0777\nrefused unsafe-path a magic link or a symlink loop on the way\n$/);
    expect(magic.status).toBe(3);
    // On a level, before any owner and mode: the reporter keeps `unsafe-path` without them and does not stop.
    const magicDir = keyPl("/home/bob2/.ssh/own", "keys", bob, join(base, "magic-dir.log"));
    expect(magicDir.stdout).toBe("refused unsafe-path a magic link or a symlink loop on the way\n");
    expect(magicDir.status).toBe(3);
    // A link onto a mapping of bob's own process: map_files gives EPERM without CAP_CHECKPOINT_RESTORE, which is that
    // path's own error, refused as unreadable, never a stop (S43).
    const sleeper = spawn("sleep", ["600"], { uid: 1001, gid: 999, stdio: "ignore" });
    try {
      const pid = String(sleeper.pid ?? "none");
      // Named as map_files names it (%lx-%lx): listing it needs a capability the container lacks, and root without
      // CAP_SYS_PTRACE may not read bob's maps, so bob reads them.
      const maps = spawnSync("cat", [`/proc/${pid}/maps`], { uid: 1001, gid: 999, encoding: "utf8" });
      const range = /^([0-9a-f]+)-([0-9a-f]+) /.exec(maps.stdout);
      expect(range).not.toBeNull();
      const mapping = `${BigInt(`0x${range?.[1] ?? "0"}`).toString(16)}-${BigInt(`0x${range?.[2] ?? "0"}`).toString(16)}`;
      symlinkSync(`/proc/${pid}/map_files/${mapping}`, join(base, "home/bob/.ssh/mapped"));
      expect(spawnSync("chown", ["-h", "1001:999", join(base, "home/bob/.ssh/mapped")]).status).toBe(0);
      const mapped = keyPl("/home/bob/.ssh/mapped", "keys", bob, join(base, "mapped.log"));
      expect(mapped.stdout).toMatch(/^meta\t1001\t999\t[^\n]*\t0777\nrefused unreadable cannot open\n$/);
      expect(mapped.status).toBe(3);
    } finally {
      sleeper.kill("SIGKILL");
    }
    const notes = readFileSync(join(base, "own.log"), "utf8").trim().split("\n").map((line) => line.split(/\s+/));
    expect(notes.map((n) => n[0])).toEqual(expect.arrayContaining(["open", "read", "end"]));
    expect(notes.filter((n) => n[0] !== "end").every((n) => n.slice(7).includes("1001"))).toBe(true);
    expect(notes.find((n) => n[0] === "end")?.slice(7)).not.toContain("1001");
    expect(notes.every((n) => n[2] === "0" && n[4] === "0")).toBe(true);
    expect(notes.filter((n) => n[0] !== "end").every((n) => n[3] === "1001")).toBe(true);
    expect(notes.find((n) => n[0] === "end")?.[3]).toBe("0");
  });

  // A runner that keeps CAP_SETUID and CAP_SETGID as a plain uid keeps them when it takes the account's euid: the
  // account would open with capabilities, so KEY_PL stops, and the run writes no report (S39, R31).
  it("stops with no report when the account's euid keeps capabilities", (ctx) => {
    needsRoot(ctx);
    const fixture = makeFixture({ switchRights: true, oldReport: "old\n", under: "/tmp" });
    // The runner's uid reads the script from the fixture: the checkout may sit below a home it cannot search.
    const script = join(fixture, "groundnote-integrity-report");
    copyFileSync(SCRIPT, script);
    chmodSync(script, 0o755);
    expect(spawnSync("chown", ["-R", "-h", "65534:65534", fixture]).status).toBe(0);
    chmodSync(join(fixture, "argv.log"), 0o666);
    const runner = ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "--inh-caps=+setuid,+setgid", "--ambient-caps=+setuid,+setgid"];
    const result = run(fixture, [], runner, script);
    expect(result.stderr).toContain("the uid of the account keeps capabilities");
    expect(result.status).toBe(5);
    expect(result.report).toBe("old\n");
  });
});

/** One `systemctl show` answer of an sshd unit; ExecStart as systemd shows it, its words joined by blanks. */
function sshdUnit(o: { id?: string; load?: string; active?: string; pid?: number; exec?: readonly string[]; path?: string; env?: string; unset?: string; files?: readonly string[]; extra?: readonly string[] }): string {
  const exec = (o.exec ?? ["/usr/sbin/sshd -D $SSHD_OPTS"]).map((argv) => `ExecStart={ path=${o.path ?? "/usr/sbin/sshd"} ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`);
  const files = (o.files ?? ["/etc/default/ssh"]).map((file) => `EnvironmentFiles=${file} (ignore_errors=yes)`);
  return [`Id=${o.id ?? "ssh.service"}`, `LoadState=${o.load ?? "loaded"}`, `ActiveState=${o.active ?? ((o.pid ?? 0) === 0 ? "inactive" : "active")}`, `MainPID=${String(o.pid ?? 0)}`, "FragmentPath=", "DropInPaths=", ...exec, `Environment=${o.env ?? ""}`, `UnsetEnvironment=${o.unset ?? ""}`, ...files, ...(o.extra ?? []), ""].join("\n");
}

const socket = (accept: string, active: string, state: string): string => `LoadState=loaded\nAccept=${accept}\nActiveState=${active}\nUnitFileState=${state}\n`;
const TITLE = (args: string): string => `sshd: /usr/sbin/sshd ${args} [listener] 0 of 10-100 startups\0\0\0\0`;
const DEBIAN_OPTS = (opts: string): Record<string, string> => ({ "/etc/default/ssh": `# invented\nSSHD_OPTS=${opts}\n` });

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: the command line of sshd (as built, gaps)", () => {
  it("passes the -o options of /etc/default/ssh to every sshd -T and takes the listener's title as its command line", () => {
    const result = run(makeFixture({
      units: { "ssh.service": sshdUnit({ pid: 4242 }), "ssh.socket": socket("yes", "inactive", "disabled") },
      hostFiles: { ...DEBIAN_OPTS('"-o Port=2222 -oPasswordAuthentication=no"'), "/proc/4242/cmdline": TITLE("-D -o Port=2222 -oPasswordAuthentication=no") },
    }));
    parsed(result);
    expect(result.argv).toContain("sshd\0-T\0-o\0Port=2222\0-o\0PasswordAuthentication=no\0\n");
    expect(result.argv).toContain("sshd\0-T\0-o\0Port=2222\0-o\0PasswordAuthentication=no\0-C\0user=alice\0\n");
  });

  it("reads $OPTIONS of RHEL's sshd.service from /etc/sysconfig/sshd and compares the raw command line", () => {
    const result = run(makeFixture({
      units: { "sshd.service": sshdUnit({ id: "sshd.service", pid: 77, exec: ["/usr/sbin/sshd -D $OPTIONS"], files: ["/etc/sysconfig/sshd"] }) },
      hostFiles: { "/etc/sysconfig/sshd": "# invented\nOPTIONS='-o LogLevel=VERBOSE'\n", "/proc/77/cmdline": "/usr/sbin/sshd\0-D\0-o\0LogLevel=VERBOSE\0" },
    }));
    parsed(result);
    expect(result.argv).toContain("sshd\0-T\0-o\0LogLevel=VERBOSE\0\n");
  });

  const DEBIAN = { "ssh.service": sshdUnit({}) };
  it.each([
    ["-o sets a value of the report in /etc/default/ssh", { units: DEBIAN, hostFiles: DEBIAN_OPTS('"-o AuthorizedKeysFile=/srv/keys/%u"') }, "sets AuthorizedKeysFile by -o"],
    ["-o sets a keys command in ExecStart", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D -oAuthorizedKeysCommand=/usr/local/bin/keys"] }) } }, "sets AuthorizedKeysCommand by -o"],
    ["-o names Match", { units: DEBIAN, hostFiles: DEBIAN_OPTS("-oMatch=all") }, "sets Match by -o"],
    ["-o takes no Keyword=value", { units: DEBIAN, hostFiles: DEBIAN_OPTS("-oPort") }, "is no Keyword=value"],
    ["-f names another file", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D -f /etc/ssh/sshd_config_invented"] }) } }, "-f /etc/ssh/sshd_config_invented"],
    ["ExecStart names an unknown variable", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D $EXTRA_OPTS"] }) } }, "$EXTRA_OPTS in ExecStart=, a variable the report does not read"],
    ["ExecStart names a variable in braces", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D ${SSHD_OPTS}"] }) } }, "cannot read unambiguously"],
    ["ExecStart holds an empty word", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D  $SSHD_OPTS"] }) } }, "cannot read unambiguously"],
    ["ExecStart runs another program", { units: { "ssh.service": sshdUnit({ path: "/usr/local/sbin/sshd-invented", exec: ["/usr/local/sbin/sshd-invented -D"] }) } }, "not sshd"],
    ["the unit has two ExecStart lines", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D", "/usr/sbin/sshd -D -oPort=2"] }) } }, "has 2 ExecStart= lines"],
    ["a quote does not enclose the value", { units: DEBIAN, hostFiles: DEBIAN_OPTS('-o"Port=1"') }, "a quote that does not enclose the whole value"],
    ["a command substitution stands in the value", { units: DEBIAN, hostFiles: DEBIAN_OPTS('"$(cat /srv/invented)"') }, "a quote that does not enclose the whole value, a $ or a backtick"],
    ["a comment carries a backslash onto the next line", { units: DEBIAN, hostFiles: { "/etc/default/ssh": "# invented \\\nSSHD_OPTS=-oPort=1\n" } }, "a NUL, CR or backslash"],
    ["an argument the report does not read", { units: DEBIAN, hostFiles: DEBIAN_OPTS('"-p 2222"') }, "the sshd argument -p"],
    ["Environment= sets the variable", { units: { "ssh.service": sshdUnit({ env: "SSHD_OPTS=-oPort=1" }) } }, "ssh.service sets Environment=, which an sshd unit must not"],
    ["the service manager's environment sets it", { units: DEBIAN, managerEnv: "LANG=C.UTF-8\nSSHD_OPTS=-oPort=1\n" }, "the environment of the service manager sets SSHD_OPTS"],
    ["the running sshd has other options", { units: { "ssh.service": sshdUnit({ pid: 4242 }) }, hostFiles: { ...DEBIAN_OPTS(""), "/proc/4242/cmdline": "/usr/sbin/sshd\0-D\0-o\0AuthorizedKeysFile=/srv/keys/%u\0" } }, "(MainPID 4242) runs with another command line"],
    ["the listener's title shows other options", { units: { "ssh.service": sshdUnit({ pid: 4242 }) }, hostFiles: { ...DEBIAN_OPTS("-oPort=2222"), "/proc/4242/cmdline": TITLE("-D -oPort=22") } }, "runs with another command line"],
    ["a masked unit's sshd still runs", { units: { "ssh.service": sshdUnit({ load: "masked", pid: 31 }) } }, "ssh.service is masked while in state active with MainPID 31; only an inactive or failed unit without a MainPID may be masked"],
    ["ssh.socket with Accept=yes is active", { units: { ...DEBIAN, "ssh.socket": socket("yes", "active", "enabled") } }, "ssh.socket starts one sshd per connection"],
    ["RHEL's sshd.socket with Accept=yes is enabled", { units: { "sshd.socket": socket("yes", "inactive", "enabled") } }, "sshd.socket starts one sshd per connection"],
    ["ssh.service and sshd.service differ", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D -oPort=1"] }), "sshd.service": sshdUnit({ id: "sshd.service", exec: ["/usr/sbin/sshd -D -oPort=2"], files: [] }) } }, "start sshd with different -o options"],
  ] as const)("stops without a report when %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.stderr).toContain(message);
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });

  it("reads Debian's alias sshd.service once, as the unit it names, in the command line and in units (R7)", () => {
    // Different answers under the two names: without the Id the run would stop on two units with different options.
    const result = run(makeFixture({ units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D -oPort=1"] }), "sshd.service": sshdUnit({ exec: ["/usr/sbin/sshd -D -oPort=2"] }) } }));
    const report = parsed(result);
    expect(result.argv).toContain("sshd\0-T\0-o\0Port=1\0\n");
    const names = report.values.units.map((u) => u.unit);
    expect(names.filter((name) => name === "ssh.service")).toHaveLength(1);
    expect(names).not.toContain("sshd.service");
  });
});

const MATCH_USER = "Match User alice\n  PasswordAuthentication no\n";
const MATCH_GROUP = "Match Group staff\n  X11Forwarding no\n";
const nss = (text: string): Record<string, string> => ({ "/etc/nsswitch.conf": text });

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: Match User while passwd has a source beyond files (as built, gaps, review)", () => {
  it.each([
    ["sss stands in passwd, sssd.conf keeping case", { hostFiles: { ...nss("passwd: files sss [NOTFOUND=return]\ngroup: files sss\n"), "/etc/sssd/sssd.conf": "[domain/corp.invalid]\ncase_sensitive = true\n" }, sshdConf: MATCH_USER }, "while the NSS source sss may resolve"],
    ["passwd names ldap and the block is user=", { hostFiles: nss("passwd: files ldap\ngroup: files\n"), sshdConf: "Match user=alice\n  PasswordAuthentication no\n" }, "while the NSS source ldap may resolve"],
    ["passwd_compat names a source beyond files", { hostFiles: nss("passwd: compat\ngroup: files\npasswd_compat: winbind\n"), sshdConf: MATCH_USER }, "while the NSS source winbind may resolve"],
    ["passwd_compat names compat", { hostFiles: nss("passwd: compat\npasswd_compat: compat\n"), sshdConf: MATCH_USER }, "while compat in the passwd_compat line of /etc/nsswitch.conf may resolve"],
    ["nsswitch.conf has no passwd line", { hostFiles: nss("group: files\nhosts: files dns\n"), sshdConf: MATCH_USER }, "while an /etc/nsswitch.conf without a passwd line may resolve"],
  ] as const)("stops without a report when %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.stderr).toContain("a Match on User, " + message);
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });

  it.each([
    ["Match Group while passwd names sss", { hostFiles: nss("passwd: files sss\ngroup: files sss\ninitgroups: files sss\n"), sshdConf: MATCH_GROUP }],
    ["Match User with files and systemd", { hostFiles: nss("passwd: files systemd\ngroup: files systemd\n"), sshdConf: MATCH_USER }],
    ["Match User with compat whose passwd_compat names files", { hostFiles: nss("passwd: compat\npasswd_compat: files systemd\n"), sshdConf: MATCH_USER }],
    ["a folding source and a block on Address only", { hostFiles: nss("passwd: files sss\n"), sshdConf: "Match Address 198.51.100.0/24\n  PasswordAuthentication no\n" }],
    ["RHEL's nsswitch.conf as authselect's symlink (R1)", { hostFiles: { "/etc/authselect/nsswitch.conf": "passwd: files systemd\n" }, hostLinks: { "/etc/nsswitch.conf": "authselect/nsswitch.conf" }, sshdConf: MATCH_USER }],
  ] as const)("writes the report with %s", (_name, options) => {
    // The default fixture's nsswitch.conf stands beside it; a symlink of hostLinks takes its place.
    const fixture = makeFixture(options);
    parsed(run(fixture));
  });

  it("stops without a report when nsswitch.conf leads to a file group may write (R1)", () => {
    const fixture = makeFixture({ hostFiles: { "/etc/authselect/nsswitch.conf": "passwd: files\n" }, hostLinks: { "/etc/nsswitch.conf": "authselect/nsswitch.conf" }, oldReport: "old\n" });
    chmodSync(join(fixture, "root/etc/authselect/nsswitch.conf"), 0o664);
    const result = run(fixture);
    expect(result.stderr).toContain("/etc/nsswitch.conf: a file that root does not own or that group or others may write");
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });
});

/*
 * RHEL's crypto policy for sshd, decided by the coordinator, 2026-11-17. The unit files of RHEL 8 and 9 follow the
 * spec files of c8s and c9s; the content of opensshserver.config, of /etc/sysconfig/sshd and of 50-redhat.conf is
 * built from what is known, not proven on a real host. A fixture's symlink is relative, since an absolute target
 * would leave the fixture's root.
 */
const CRYPTO = "/etc/crypto-policies/back-ends/opensshserver.config";
const CRYPTO_TARGET = "/usr/share/crypto-policies/DEFAULT/opensshserver.txt";
const CRYPTO_LINK = { [CRYPTO]: "../../../usr/share/crypto-policies/DEFAULT/opensshserver.txt" };
const RHEL8_POLICY = "CRYPTO_POLICY='-oCiphers=aes256-gcm@openssh.com,aes128-ctr -oMACs=hmac-sha2-256-etm@openssh.com -oGSSAPIKexAlgorithms=gss-curve25519-sha256- -o KexAlgorithms=curve25519-sha256 -oHostKeyAlgorithms=ssh-ed25519 -oPubkeyAcceptedKeyTypes=ssh-ed25519 -oCASignatureAlgorithms=ssh-ed25519'\n";
const RHEL9_POLICY = "Ciphers aes256-gcm@openssh.com,aes128-ctr\nMACs hmac-sha2-256-etm@openssh.com\nKexAlgorithms curve25519-sha256\nRequiredRSASize 2048\n";
const rhel8 = (policy: string, sysconfig = "# invented\n") => ({
  units: { "sshd.service": sshdUnit({ id: "sshd.service", exec: ["/usr/sbin/sshd -D $OPTIONS $CRYPTO_POLICY"], files: [CRYPTO, "/etc/sysconfig/sshd"] }) },
  hostFiles: { [CRYPTO_TARGET]: policy, "/etc/sysconfig/sshd": sysconfig },
  hostLinks: CRYPTO_LINK,
});
const rhel9 = (policy: string, include = CRYPTO) => ({
  sshdConf: `# invented\nInclude ${include}\n`,
  sshdConfName: "50-redhat.conf",
  hostFiles: { [CRYPTO_TARGET]: policy },
  hostLinks: CRYPTO_LINK,
});

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: RHEL's crypto policy and the ExecStart block (as built, gaps)", () => {
  it("passes RHEL 8's $CRYPTO_POLICY to sshd -T and pins opensshserver.config in files.sshd", () => {
    const result = run(makeFixture(rhel8(RHEL8_POLICY)));
    const report = parsed(result);
    expect(result.argv).toContain("sshd\0-T\0-o\0Ciphers=aes256-gcm@openssh.com,aes128-ctr\0-o\0MACs=hmac-sha2-256-etm@openssh.com\0");
    expect(result.argv).toContain("-o\0KexAlgorithms=curve25519-sha256\0");
    expect(report.values.files.sshd).toContainEqual({ path: CRYPTO, sha256: sha(CRYPTO_LINK[CRYPTO]), content_sha256: sha(RHEL8_POLICY) });
  });

  it("reads RHEL 9's Include of opensshserver.config through the walk and pins it in files.sshd", () => {
    const report = parsed(run(makeFixture(rhel9(RHEL9_POLICY))));
    expect(report.values.files.sshd).toContainEqual({ path: CRYPTO, sha256: sha(CRYPTO_LINK[CRYPTO]), content_sha256: sha(RHEL9_POLICY) });
  });

  it.each([
    ["RHEL 8's policy sets another keyword", rhel8("CRYPTO_POLICY='-oCiphers=aes128-ctr -oPermitRootLogin=yes'\n"), "-oPermitRootLogin=yes in CRYPTO_POLICY, which may hold only"],
    ["RHEL 8's policy sets a value of the report", rhel8("CRYPTO_POLICY='-oAuthorizedKeysCommand=/usr/local/bin/keys'\n"), "in CRYPTO_POLICY, which may hold only"],
    ["RHEL 8's policy holds a word without -o", rhel8("CRYPTO_POLICY='Ciphers=aes128-ctr'\n"), "Ciphers=aes128-ctr in CRYPTO_POLICY"],
    ["/etc/sysconfig/sshd sets CRYPTO_POLICY too", rhel8(RHEL8_POLICY, "CRYPTO_POLICY=-oCiphers=aes128-ctr\n"), "line 1: CRYPTO_POLICY, while this file may set only OPTIONS"],
    ["RHEL 9's policy sets another keyword", rhel9("Ciphers aes128-ctr\nPermitRootLogin yes\n"), "line 2: PermitRootLogin, while the crypto policy may set only"],
    ["RHEL 9's policy holds a Match block", rhel9("Match All\n  Ciphers aes128-ctr\n"), "line 1: Match, while the crypto policy may set only"],
    ["an Include names another file of crypto-policies", rhel9(RHEL9_POLICY, "/etc/crypto-policies/back-ends/openssh.config"), "an Include of files outside /etc/ssh/sshd_config.d/"],
    ["ExecStart= shows no full block", { units: { "ssh.service": "Id=ssh.service\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nExecStart={ path=/usr/sbin/sshd ; argv[]=/usr/sbin/sshd -D ; ignore_errors=no ; start_time=[n/a] }\n" } }, "an ExecStart= the report cannot read"],
  ] as const)("stops without a report when %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.stderr).toContain(message);
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });

  it.each([
    ["RHEL 8", rhel8(RHEL8_POLICY)],
    ["RHEL 9", rhel9(RHEL9_POLICY)],
  ] as const)("stops without a report when %s's policy file is open to the group", (_name, options) => {
    const fixture = makeFixture({ ...options, oldReport: "old\n" });
    chmodSync(join(fixture, "root", CRYPTO_TARGET), 0o664);
    const result = run(fixture);
    expect(result.stderr).toContain("a file that root does not own or that group or others may write");
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });
});

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: the environment files and command line of the sshd unit (as built, gaps, review)", () => {
  const DEBIAN = { "ssh.service": sshdUnit({}) };

  it("keeps $OPTIONS of an earlier file when a later one does not set it (R2)", () => {
    const result = run(makeFixture({
      units: { "sshd.service": sshdUnit({ id: "sshd.service", exec: ["/usr/sbin/sshd -D $OPTIONS $CRYPTO_POLICY"], files: ["/etc/sysconfig/sshd", CRYPTO] }) },
      hostFiles: { [CRYPTO_TARGET]: RHEL8_POLICY, "/etc/sysconfig/sshd": "OPTIONS='-o LogLevel=VERBOSE'\n" },
      hostLinks: CRYPTO_LINK,
    }));
    parsed(result);
    expect(result.argv).toContain("sshd\0-T\0-o\0LogLevel=VERBOSE\0-o\0Ciphers=aes256-gcm@openssh.com,aes128-ctr\0");
  });

  it("takes RHEL's SSH_USE_STRONG_RNG of digits beside OPTIONS in /etc/sysconfig/sshd", () => {
    const result = run(makeFixture({
      units: { "sshd.service": sshdUnit({ id: "sshd.service", exec: ["/usr/sbin/sshd -D $OPTIONS"], files: ["/etc/sysconfig/sshd"] }) },
      hostFiles: { "/etc/sysconfig/sshd": "# invented\nSSH_USE_STRONG_RNG=0\nOPTIONS=-oLogLevel=VERBOSE\n" },
    }));
    parsed(result);
    expect(result.argv).toContain("sshd\0-T\0-o\0LogLevel=VERBOSE\0\n");
  });

  it.each([
    ["/etc/default/ssh sets LD_PRELOAD (S5)", { units: DEBIAN, hostFiles: { "/etc/default/ssh": "# invented\nSSHD_OPTS=\nLD_PRELOAD=/srv/invented.so\n" } }, "line 3: LD_PRELOAD, while this file may set only SSHD_OPTS"],
    ["/etc/sysconfig/sshd sets another variable (S5)", { units: { "sshd.service": sshdUnit({ id: "sshd.service", exec: ["/usr/sbin/sshd -D $OPTIONS"], files: ["/etc/sysconfig/sshd"] }) }, hostFiles: { "/etc/sysconfig/sshd": "OPENSSL_CONF=/srv/invented.cnf\n" } }, "OPENSSL_CONF, while this file may set only OPTIONS, SSH_USE_STRONG_RNG"],
    ["/etc/sysconfig/sshd gives SSH_USE_STRONG_RNG more than digits (S5)", { units: { "sshd.service": sshdUnit({ id: "sshd.service", exec: ["/usr/sbin/sshd -D $OPTIONS"], files: ["/etc/sysconfig/sshd"] }) }, hostFiles: { "/etc/sysconfig/sshd": "SSH_USE_STRONG_RNG=-oPort=1\n" } }, "line 1: SSH_USE_STRONG_RNG takes digits only"],
    ["the crypto policy sets another variable (R4)", rhel8(`${RHEL8_POLICY}OPENSSL_CONF=/srv/invented.cnf\n`), "OPENSSL_CONF, while this file may set only CRYPTO_POLICY"],
    ["another environment file sets anything (S5)", { units: { "ssh.service": sshdUnit({ files: ["/etc/default/ssh", "/etc/default/ssh-invented"] }) }, hostFiles: { ...DEBIAN_OPTS(""), "/etc/default/ssh-invented": "SSHD_OPTS=-oPort=1\n" } }, "SSHD_OPTS, while this file may set only nothing"],
    ["/etc/default/ssh leads to a directory (R4)", { units: DEBIAN, hostFiles: { "/etc/default/ssh.d/invented": "" }, hostLinks: { "/etc/default/ssh": "ssh.d" } }, "/etc/default/ssh: neither a regular file nor a symlink to one"],
    ["/etc/default/ssh holds a line without NAME=value (R4)", { units: DEBIAN, hostFiles: { "/etc/default/ssh": "SSHD_OPTS\n" } }, "line 1: not NAME=value"],
    ["an EnvironmentFiles= path holds a glob (R3)", { units: { "ssh.service": sshdUnit({ files: ["/etc/default/ssh*"] }) } }, "an EnvironmentFiles= entry the report cannot read unambiguously"],
    ["an EnvironmentFiles= path holds a blank (R3)", { units: { "ssh.service": sshdUnit({ files: ["/etc/default/ssh (invented)"] }) } }, "an EnvironmentFiles= entry the report cannot read unambiguously"],
    ["UnsetEnvironment= names the variable (R4)", { units: { "ssh.service": sshdUnit({ unset: "SSHD_OPTS" }) } }, "unsets SSHD_OPTS by UnsetEnvironment="],
    ["argv[0] is not the path (R4)", { units: { "ssh.service": sshdUnit({ exec: ["/usr/bin/sshd -D"] }) } }, "starts sshd under another name than its path"],
    ["-o has no value (R4)", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D -o"] }) } }, "-o without its value"],
    ["-f has no value (R4)", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D -f"] }) } }, "-f without its value"],
  ] as const)("stops without a report when %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.stderr).toContain(message);
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });

  it("stops without a report when /etc/default/ssh leads to a file group may write (S5)", () => {
    const fixture = makeFixture({ units: DEBIAN, hostFiles: { "/etc/default/ssh-target": "SSHD_OPTS=\n" }, hostLinks: { "/etc/default/ssh": "ssh-target" }, oldReport: "old\n" });
    chmodSync(join(fixture, "root/etc/default/ssh-target"), 0o664);
    const result = run(fixture);
    expect(result.stderr).toContain("/etc/default/ssh: a file that root does not own or that group or others may write");
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });
});

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: the state and program of the sshd unit (as built, gaps, review)", () => {
  it.each([
    ["active", "active"],
    ["reloading", "reloading"],
    ["activating", "activating"],
  ])("stops without a report when the unit is %s without a MainPID (S4)", (_name, active) => {
    const result = run(makeFixture({ units: { "ssh.service": sshdUnit({ active }) }, oldReport: "old\n" }));
    expect(result.stderr).toContain(`ssh.service is ${active} without a MainPID`);
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });

  it("writes the report for a failed unit without a MainPID (S4)", () => {
    parsed(run(makeFixture({ units: { "ssh.service": sshdUnit({ active: "failed" }) } })));
  });

  it("runs sshd -T as the program of the unit, never by PATH (S6)", () => {
    const result = run(makeFixture({ units: { "ssh.service": sshdUnit({ path: "/usr/bin/sshd", exec: ["/usr/bin/sshd -D"] }) } }));
    parsed(result);
    expect(result.argv).toContain("/usr/bin/sshd\0-T\0-C\0user=alice\0");
    expect(result.argv).not.toMatch(/(^|\n)sshd\0-T/);
    expect(result.argv).not.toContain("/usr/sbin/sshd\0-T");
  });
});

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: every environment file, Environment= and a unit that is gone (as built, gaps, review 3)", () => {
  it.each([
    ["/etc/default/ssh sets LD_PRELOAD while ExecStart names no variable (R8)", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D"] }) }, hostFiles: { "/etc/default/ssh": "LD_PRELOAD=/srv/invented.so\n" } }, "line 1: LD_PRELOAD, while this file may set only SSHD_OPTS"],
    ["Environment= sets LD_PRELOAD (S9)", { units: { "ssh.service": sshdUnit({ env: "LD_PRELOAD=/srv/invented.so" }) } }, "ssh.service sets Environment=, which an sshd unit must not"],
    ["a unit not found still runs its sshd (S10)", { units: { "ssh.service": "Id=ssh.service\nLoadState=not-found\nActiveState=active\nMainPID=4242\n" } }, "ssh.service is not-found while in state active with MainPID 4242; only an inactive or failed unit without a MainPID may be not-found, since its sshd may still run"],
    ["a masked unit is still active (S10)", { units: { "ssh.service": "Id=ssh.service\nLoadState=masked\nActiveState=deactivating\nMainPID=0\n" } }, "ssh.service is masked while in state deactivating with MainPID 0; only an inactive or failed unit without a MainPID may be masked"],
    ["ssh.service and sshd.service start different programs (R9)", { units: { "ssh.service": sshdUnit({ exec: ["/usr/sbin/sshd -D"] }), "sshd.service": sshdUnit({ id: "sshd.service", path: "/usr/bin/sshd", exec: ["/usr/bin/sshd -D"], files: [] }) } }, "sshd.service and ssh.service start different programs as sshd"],
    ["compat has no passwd_compat line (R10)", { hostFiles: nss("passwd: compat\ngroup: compat\n"), sshdConf: MATCH_USER }, "a Match on User, while compat without a passwd_compat line, which glibc reads from nis, may resolve"],
  ] as const)("stops without a report when %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.stderr).toContain(message);
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });

  it("stops with exit 5 and no report when there is no sshd and no sshd unit (R9)", () => {
    const fixture = makeFixture({ oldReport: "old\n" });
    for (const path of ["usr/sbin/sshd", "usr/bin/sshd"]) rmSync(join(fixture, "root", path));
    const result = run(fixture);
    expect(result.stderr).toContain("no sshd in /usr/sbin/sshd /usr/bin/sshd /sbin/sshd");
    expect(result.status).toBe(5);
    expect(result.report).toBe("old\n");
  });
});

/** The properties of an sshd unit that must be empty (S11), each with an invented value that sets it. */
const NAMESPACE_SET = {
  RootDirectory: "/srv/invented",
  RootImage: "/srv/invented.raw",
  BindPaths: "/srv/invented:/etc/ssh",
  BindReadOnlyPaths: "/srv/invented:/etc/ssh",
  TemporaryFileSystem: "/etc/ssh/sshd_config.d",
  InaccessiblePaths: "/etc/ssh/sshd_config.d",
  MountImages: "/srv/invented.raw:/usr",
  ExtensionImages: "/srv/invented.raw",
  ExtensionDirectories: "/srv/invented",
  PassEnvironment: "LD_PRELOAD",
  PAMName: "sshd",
  WorkingDirectory: "/srv/invented",
} as const;
const SETS = (unit: string, name: string): string => `${unit} sets ${name}=, which changes the files, root or environment its sshd sees`;
const BUS = (name: string): string => `busctl\0get-property\0org.freedesktop.systemd1\0/org/freedesktop/systemd1/unit/sshd_2eservice\0org.freedesktop.systemd1.Service\0${name}\0\n`;
/** RHEL 8's sshd.service as systemd 239 shows it: arrays of structures as [unprintable], the newer properties without a line. */
const RHEL8_UNIT = sshdUnit({
  id: "sshd.service", exec: ["/usr/sbin/sshd -D"], files: [],
  extra: ["RootDirectory=", "RootImage=", "BindPaths=[unprintable]", "BindReadOnlyPaths=[unprintable]", "TemporaryFileSystem=[unprintable]", "InaccessiblePaths=", "PassEnvironment=", "PAMName=", "WorkingDirectory=", "ProtectHome=no"],
});
const RHEL8_EMPTY = { BindPaths: "a(ssbt) 0\n", BindReadOnlyPaths: "a(ssbt) 0\n", TemporaryFileSystem: "a(ss) 0\n" };

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: the namespace and environment of the sshd unit and a unit that is not loaded (as built, gaps, S11, S12)", () => {
  it.each([
    ...Object.entries(NAMESPACE_SET).map(([name, value]) => [`${name} is set`, { units: { "ssh.service": sshdUnit({ extra: [`${name}=${value}`] }) } }, SETS("ssh.service", name)] as const),
    ["ProtectHome is yes", { units: { "ssh.service": sshdUnit({ extra: ["ProtectHome=yes"] }) } }, SETS("ssh.service", "ProtectHome")],
    ["ProtectHome is tmpfs", { units: { "ssh.service": sshdUnit({ extra: ["ProtectHome=tmpfs"] }) } }, SETS("ssh.service", "ProtectHome")],
    ["a second line of a property is set", { units: { "ssh.service": sshdUnit({ extra: ["InaccessiblePaths=", "InaccessiblePaths=/etc/ssh/sshd_config.d"] }) } }, SETS("ssh.service", "InaccessiblePaths")],
    ["a running unit sets BindPaths", { units: { "ssh.service": sshdUnit({ pid: 4242, extra: ["BindPaths=/srv/invented:/etc/ssh"] }) }, hostFiles: { ...DEBIAN_OPTS(""), "/proc/4242/cmdline": "/usr/sbin/sshd\0-D\0" } }, SETS("ssh.service", "BindPaths")],
    ["busctl gives BindPaths an entry (systemd 239)", { units: { "sshd.service": RHEL8_UNIT }, busctl: { ...RHEL8_EMPTY, BindPaths: 'a(ssbt) 1 "/srv/invented" "/etc/ssh" false 0\n' } }, SETS("sshd.service", "BindPaths")],
    ["a unit not found is in no state (S12)", { units: { "ssh.service": "Id=ssh.service\nLoadState=not-found\nActiveState=\nMainPID=0\n" } }, "ssh.service is not-found while in no state with MainPID 0; only an inactive or failed unit without a MainPID may be not-found"],
    ["a masked unit is in maintenance (S12)", { units: { "ssh.service": "Id=ssh.service\nLoadState=masked\nActiveState=maintenance\nMainPID=0\n" } }, "ssh.service is masked while in state maintenance with MainPID 0; only an inactive or failed unit"],
    ["a unit not found has no ActiveState line (S12)", { units: { "ssh.service": "Id=ssh.service\nLoadState=not-found\nMainPID=0\n" } }, "ssh.service is not-found while in no state with MainPID 0"],
    ["a masked, failed unit still has a MainPID (S12)", { units: { "ssh.service": "Id=ssh.service\nLoadState=masked\nActiveState=failed\nMainPID=4242\n" } }, "ssh.service is masked while in state failed with MainPID 4242; only an inactive or failed unit without a MainPID may be masked"],
    ["an inactive unit not found still has a MainPID (S12)", { units: { "ssh.service": "Id=ssh.service\nLoadState=not-found\nActiveState=inactive\nMainPID=4242\n" } }, "ssh.service is not-found while in state inactive with MainPID 4242"],
  ] as const)("stops without a report when %s", (_name, options, message) => {
    const result = run(makeFixture({ ...options, oldReport: "old\n" }));
    expect(result.stderr).toContain(message);
    expect(result.status).toBe(9);
    expect(result.report).toBe("old\n");
  });

  it("writes the report for systemd 252's empty lines, ProtectHome=read-only and the unread PrivateTmp and ProtectSystem, without busctl", () => {
    const extra = [...Object.keys(NAMESPACE_SET).map((name) => `${name}=`), "ProtectHome=read-only", "PrivateTmp=yes", "ProtectSystem=full"];
    const result = run(makeFixture({ units: { "ssh.service": sshdUnit({ extra }) } }));
    parsed(result);
    expect(result.argv).toContain("--property=Id,LoadState,ActiveState,MainPID,ExecStart,Environment,UnsetEnvironment,EnvironmentFiles,ProtectHome,RootDirectory,RootImage,BindPaths,BindReadOnlyPaths,TemporaryFileSystem,InaccessiblePaths,MountImages,ExtensionImages,ExtensionDirectories,PassEnvironment,PAMName,WorkingDirectory\0");
    expect(result.argv).not.toContain("busctl\0");
  });

  it("writes the report for systemd 239's [unprintable] lines on busctl's empty arrays, read from the unit's object", () => {
    const result = run(makeFixture({ units: { "sshd.service": RHEL8_UNIT }, busctl: RHEL8_EMPTY }));
    parsed(result);
    for (const name of ["BindPaths", "BindReadOnlyPaths", "TemporaryFileSystem"]) expect(result.argv).toContain(BUS(name));
    expect(result.argv).not.toContain(BUS("InaccessiblePaths"));
  });

  it("asks busctl without a DBUS_SYSTEM_BUS_ADDRESS of its environment (S2 of the security review)", () => {
    const result = run(makeFixture({ units: { "sshd.service": RHEL8_UNIT }, busctl: RHEL8_EMPTY }), [], [real("env"), "DBUS_SYSTEM_BUS_ADDRESS=unix:path=/srv/invented-bus"]);
    parsed(result);
    expect(result.argv).toContain(BUS("BindPaths"));
    expect(result.argv).not.toContain("busctl-env");
  });

  it("stops with exit 5 and no report when busctl fails", () => {
    const result = run(makeFixture({ units: { "sshd.service": RHEL8_UNIT }, busctl: RHEL8_EMPTY, busctlFails: true, oldReport: "old\n" }));
    expect(result.stderr).toContain("sshd.service: busctl cannot read BindPaths");
    expect(result.status).toBe(5);
    expect(result.report).toBe("old\n");
  });

  it("skips a masked, inactive unit with BindPaths set, its namespace unread (S12)", () => {
    const result = run(makeFixture({ units: { "ssh.service": sshdUnit({ load: "masked", extra: ["BindPaths=/srv/invented:/etc/ssh"] }) } }));
    parsed(result);
    expect(result.argv).not.toContain("busctl\0");
  });

  it("writes the report for a masked, failed unit without a MainPID (S12)", () => {
    parsed(run(makeFixture({ units: { "ssh.service": "Id=ssh.service\nLoadState=masked\nActiveState=failed\nMainPID=0\n" } })));
  });
});

const FUSE_CONF_SET = "/etc/fuse.conf sets user_allow_other, so an account's FUSE mount could show sshd other files than the report; remove the line (docs/guide/host-integrity.md); no report written";
const FUSE_SYS_ADMIN = "/sys/module/fuse/parameters/allow_sys_admin_access";
const fuseMount = (target: string, fstype: string, options: string): FixtureOptions => ({ mounts: [{ target, fstype, options }] });
const fuseOpen = (shown: string, uid: string): string =>
  `${shown} is a FUSE mount of uid ${uid} with allow_other, which could show sshd other files than the report; unmount it (sudo umount ${shown}) and keep user_allow_other out of /etc/fuse.conf; no report written`;

/** Exit 10 with the message, the old report whole, nothing left, and nothing of sshd or an account read before. */
function refusedFuse(fixture: string, message: string): void {
  const result = run(fixture);
  expect(result.stderr).toContain(`groundnote-integrity-report: ${message}`);
  expect(result.status).toBe(10);
  expect(result.report).toBe("old\n");
  expect(leftovers(result)).toEqual([]);
  expect(result.argv).not.toMatch(/sshd\0-T/);
  expect(result.argv).not.toContain("ssh-keygen\0");
  expect(result.argv).not.toContain("root/etc/ssh/sshd_config");
  expect(result.argv).not.toContain("root/etc/nsswitch.conf");
}

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: FUSE of an account (exit 10)", () => {
  it.each([
    ["the plain line", "user_allow_other\n"],
    ["blanks and a comment around it", "  user_allow_other # x\n"],
    ["tab, VT, FF and a comment without a blank", "\t\u000buser_allow_other\u000c#x\n"],
    ["CRLF line ends", "# invented\r\nmount_max = 1000\r\nuser_allow_other\r\n"],
    ["a last line without a line feed", "# invented\nuser_allow_other"],
  ] as const)("stops when /etc/fuse.conf sets user_allow_other: %s", (_name, text) => {
    refusedFuse(makeFixture({ hostFiles: { "/etc/fuse.conf": text }, oldReport: "old\n" }), FUSE_CONF_SET);
  });

  it.each([
    ["a commented line", "#user_allow_other\n"],
    ["a comment after blanks", "  # user_allow_other\n"],
    ["a longer word", "user_allow_other_x\n"],
    ["the word with a value", "user_allow_other x\n"],
    ["mount_max alone", "mount_max = 1000\n"],
  ] as const)("writes its report when /etc/fuse.conf holds %s", (_name, text) => {
    const values = parsed(run(makeFixture({ hostFiles: { "/etc/fuse.conf": text } }))).values;
    expect(values.files.fuse).toEqual([{ path: "/etc/fuse.conf", sha256: sha(text) }]);
  });

  it.each([
    ["a symlink to a file", { hostFiles: { "/etc/fuse.conf.real": "# invented\n" }, hostLinks: { "/etc/fuse.conf": "fuse.conf.real" } }, "(cannot open: "],
    ["a symlink to nothing", { hostLinks: { "/etc/fuse.conf": "invented-nowhere" } }, "(cannot open: "],
    ["a directory", { hostFiles: { "/etc/fuse.conf/invented": "" } }, "(not a regular file)"],
  ] as const)("stops when /etc/fuse.conf is %s", (_name, options: FixtureOptions, reason) => {
    refusedFuse(makeFixture({ ...options, oldReport: "old\n" }), `/etc/fuse.conf is no regular file or cannot be read ${reason}`);
  });

  it("stops when /etc/fuse.conf cannot be read", () => {
    const fixture = makeFixture({ hostFiles: { "/etc/fuse.conf": "# invented\n" }, oldReport: "old\n" });
    chmodSync(join(fixture, "root/etc/fuse.conf"), 0o000);
    refusedFuse(fixture, "/etc/fuse.conf is no regular file or cannot be read (cannot open: Permission denied)");
  });

  it("stops when the fuse module's allow_sys_admin_access is Y", () => {
    const fixture = makeFixture({ hostFiles: { [FUSE_SYS_ADMIN]: "Y\n" }, oldReport: "old\n" });
    refusedFuse(fixture, "the fuse module's allow_sys_admin_access is Y, so root looks into an account's FUSE mount; set it to N (docs/guide/host-integrity.md); no report written");
  });

  it("stops when allow_sys_admin_access is there but cannot be read", () => {
    const fixture = makeFixture({ hostFiles: { [FUSE_SYS_ADMIN]: "N\n" }, oldReport: "old\n" });
    chmodSync(join(fixture, "root", FUSE_SYS_ADMIN), 0o000);
    refusedFuse(fixture, `cannot read ${FUSE_SYS_ADMIN}, so the report cannot tell whether root looks into an account's FUSE mount; no report written`);
  });

  it("writes its report when allow_sys_admin_access is N", () => {
    parsed(run(makeFixture({ hostFiles: { [FUSE_SYS_ADMIN]: "N\n" } })));
  });

  it.each([
    ["sshfs of uid 1001", fuseMount("/home/bob/remote", "fuse.sshfs", "rw,user_id=1001,group_id=1001,allow_other"), fuseOpen("/home/bob/remote", "1001")],
    ["plain fuse", fuseMount("/mnt/invented", "fuse", "rw,user_id=1000,group_id=1000,allow_other"), fuseOpen("/mnt/invented", "1000")],
    ["fuseblk", fuseMount("/media/alice/usb", "fuseblk", "rw,user_id=1000,group_id=1000,default_permissions,allow_other,blksize=4096"), fuseOpen("/media/alice/usb", "1000")],
    ["fuseblk with a subtype", fuseMount("/media/alice/disk", "fuseblk.x", "rw,allow_other,user_id=10,group_id=10"), fuseOpen("/media/alice/disk", "10")],
    ["allow_other without user_id", fuseMount("/mnt/other", "fuse.invented", "rw,allow_other"), fuseOpen("/mnt/other", "none")],
    ["a target with a blank, shown by %q", fuseMount("/home/bob/my share", "fuse.sshfs", "rw,user_id=1001,group_id=1001,allow_other"), fuseOpen("/home/bob/my\\ share", "1001")],
  ] as const)("stops at an account's FUSE mount with allow_other: %s", (_name, options, message) => {
    refusedFuse(makeFixture({ ...options, oldReport: "old\n" }), message);
  });

  it("writes its report over root's FUSE mounts, an account's mount without allow_other and fusectl", () => {
    const mounts = [
      { target: "/var/lib/lxcfs", fstype: "fuse.lxcfs", options: "rw,user_id=0,group_id=0,allow_other" },
      { target: "/proc/cpuinfo", fstype: "fuse.lxcfs", options: "rw,user_id=0,group_id=0,allow_other" },
      { target: "/snap/invented/7", fstype: "fuse.snapfuse", options: "ro,user_id=0,group_id=0,allow_other" },
      { target: "/run/user/1000/gvfs", fstype: "fuse.gvfsd-fuse", options: "rw,user_id=1000,group_id=1000" },
      { target: "/sys/fs/fuse/connections", fstype: "fusectl", options: "rw,allow_other" },
    ];
    parsed(run(makeFixture({ mounts })));
  });

  it("does not take user_id=10 for user_id=0", () => {
    refusedFuse(makeFixture({ ...fuseMount("/mnt/ten", "fuse.sshfs", "rw,user_id=10,group_id=10,allow_other"), oldReport: "old\n" }), fuseOpen("/mnt/ten", "10"));
  });
});

const MODPROBE_NAMED = (shown: string): string =>
  `${shown} names allow_sys_admin_access while the fuse module is not loaded, so the report cannot tell whether root would look into an account's FUSE mount once it loads; remove it, or load the module (sudo modprobe fuse), whose value /sys then shows, but not on a kernel before 6.0, which has no such value and where only removing the mention helps (docs/guide/host-integrity.md); no report written`;
const MODPROBE_UNTRUSTED = ", so the report cannot trust what the fuse module would load with";
const SSHD_4242 = { units: { "ssh.service": sshdUnit({ pid: 4242 }) }, hostFiles: { ...DEBIAN_OPTS(""), "/proc/4242/cmdline": "/usr/sbin/sshd\0-D\0" } };
const SSHFS_BOB = { target: "/tmp/invented-sshfs", fstype: "fuse.sshfs", options: "rw,user_id=1001,group_id=1001,allow_other" };

describe.skipIf(SKIP !== null)("groundnote-integrity-report --fixture: FUSE of an account, security review (exit 10)", () => {
  it("stops before the FUSE check when /etc is group-writable, so fuse.conf's levels are root's alone (S1)", () => {
    const result = run(makeFixture({ groupWritable: "/etc", hostFiles: { "/etc/fuse.conf": "# invented\n" }, oldReport: "old\n" }));
    expect(result.stderr).toBe("groundnote-integrity-report: config directory: /etc is writable by group or others\n");
    expect(result.status).toBe(3);
    expect(result.report).toBe("old\n");
  });

  it.each([
    ["group-writable", { hostFiles: { "/etc/fuse.conf": "# invented\n" } }, 0o664, "belongs to root with mode 0664"],
    ["an account's", { hostFiles: { "/etc/fuse.conf": "# invented\n" }, owners: ["/etc/fuse.conf\t1000\t1000\talice\talice"] }, 0o644, "belongs to alice with mode 0644"],
  ] as const)("stops when /etc/fuse.conf is %s (S1)", (_name, options: FixtureOptions, mode, message) => {
    const fixture = makeFixture({ ...options, oldReport: "old\n" });
    chmodSync(join(fixture, "root/etc/fuse.conf"), mode);
    refusedFuse(fixture, `/etc/fuse.conf ${message}, not to root alone, so an account could put user_allow_other into it after this check`);
  });

  it.each([
    ["/etc/modprobe.d", "/etc/modprobe.d/fuse.conf", "options fuse allow_sys_admin_access=Y\n"],
    ["/usr/lib/modprobe.d with dashes and 1", "/usr/lib/modprobe.d/invented.conf", "# invented\noptions fuse allow-sys-admin-access=1\n"],
    ["/run/modprobe.d, a bare name on a continued line", "/run/modprobe.d/invented.conf", "options fuse max_user_bgreq=10 \\\n  allow_sys_admin_access\n"],
    ["/lib/modprobe.d with a quoted on", "/lib/modprobe.d/invented.conf", 'options fuse allow_sys_admin_access="on"\n'],
    ["/usr/local/lib/modprobe.d with t", "/usr/local/lib/modprobe.d/invented.conf", "options fuse allow_sys_admin_access=t\n"],
    ["the kernel command line", "/proc/cmdline", "BOOT_IMAGE=/vmlinuz root=/dev/invented fuse.allow_sys_admin_access=y quiet\n"],
    ["a quoted token", "/etc/modprobe.d/fuse.conf", 'options fuse "allow_sys_admin_access=1 x"\n'],
    ["a comment that a backslash continues", "/etc/modprobe.d/fuse.conf", "# invented \\\nallow_sys_\\\nadmin_access=1\n"],
    ["an alias in a file without .conf", "/etc/modprobe.d/invented", "alias fs-fuse fuse\noptions fs-fuse ALLOW_SYS_ADMIN_ACCESS=1\n"],
    ["the value N", "/etc/modprobe.d/fuse.conf", "options fuse allow_sys_admin_access=N\n"],
    ["a commented line", "/etc/modprobe.d/fuse.conf", "#options fuse allow_sys_admin_access=Y\n"],
    ["the place itself as a regular file", "/run/modprobe.d", "options fuse allow_sys_admin_access=Y\n"],
    ["a kernel command line with a leading quote", "/proc/cmdline", 'BOOT_IMAGE=/vmlinuz "fuse.allow_sys_admin_access=Y" quiet\n'],
  ] as const)("stops when the fuse module is not loaded and %s names allow_sys_admin_access (S2, round 2)", (_name, path, text) => {
    refusedFuse(makeFixture({ hostFiles: { [path]: text }, oldReport: "old\n" }), MODPROBE_NAMED(path));
  });

  it("shows the path of a file of modprobe.d by %q (round 2)", () => {
    refusedFuse(makeFixture({ hostFiles: { "/etc/modprobe.d/my fuse.conf": "options fuse allow_sys_admin_access=Y\n" }, oldReport: "old\n" }), MODPROBE_NAMED("/etc/modprobe.d/my\\ fuse.conf"));
  });

  it("writes its report when nothing in modprobe.d or the kernel command line names allow_sys_admin_access (S2)", () => {
    const hostFiles = {
      "/etc/modprobe.d/fuse.conf": "options fuse max_user_bgreq=10\nalias fs-fuse fuse\n",
      "/usr/lib/modprobe.d/invented.conf": "# invented\n",
      "/proc/cmdline": "BOOT_IMAGE=/vmlinuz quiet\n",
    };
    parsed(run(makeFixture({ hostFiles })));
  });

  it.each([
    ["a group-writable place", "/etc/modprobe.d", 0o775, {}, "/etc/modprobe.d: a directory that root does not own or that group or others may write, sticky bit or not"],
    ["a group-writable file", "/etc/modprobe.d/fuse.conf", 0o664, {}, "/etc/modprobe.d/fuse.conf: a file that root does not own or that group or others may write"],
    ["a file that cannot be read", "/etc/modprobe.d/fuse.conf", 0o000, {}, "/etc/modprobe.d/fuse.conf: cannot open the file it leads to: Permission denied"],
    ["a symlink to an account's file", "/etc/modprobe.d/fuse.conf", 0o644, { hostFiles: { "/home/alice/invented.conf": "options fuse allow_sys_admin_access=Y\n" }, hostLinks: { "/etc/modprobe.d/fuse.conf": "../../home/alice/invented.conf" }, owners: ["/home/alice/\t1000\t1000\talice\talice"] }, "/etc/modprobe.d/fuse.conf: a file that root does not own or that group or others may write"],
    ["a symlink through an account's directory", "/etc/modprobe.d/fuse.conf", 0o644, { hostFiles: { "/home/alice/conf/invented.conf": "# invented\n" }, hostLinks: { "/etc/modprobe.d/fuse.conf": "../../home/alice/conf/invented.conf" }, owners: ["/home/alice/conf\t1000\t1000\talice\talice"] }, "/etc/modprobe.d/fuse.conf: a directory on its way that root does not own"],
  ] as const)("stops when modprobe.d holds %s (round 2)", (_name, path, mode, options: FixtureOptions, message) => {
    const fixture = makeFixture({ hostFiles: { "/etc/modprobe.d/fuse.conf": "# invented\n" }, ...options, oldReport: "old\n" });
    if (options.hostLinks === undefined) chmodSync(join(fixture, "root", path), mode);
    refusedFuse(fixture, `${message}${MODPROBE_UNTRUSTED}`);
  });

  it("passes over a symlink to exactly /dev/null and a subdirectory of root, as kmod does (round 3)", () => {
    const fixture = makeFixture({
      hostFiles: { "/etc/modprobe.d/sub/invented.conf": "options fuse allow_sys_admin_access=Y\n", "/usr/lib/modprobe.d/fuse.conf": "# invented\n" },
      hostLinks: { "/etc/modprobe.d/fuse.conf": "/dev/null" },
    });
    parsed(run(fixture));
  });

  it.each([
    ["a symlink to another file below /dev", { hostLinks: { "/etc/modprobe.d/fuse.conf": "/dev/zero" } }, "", "/etc/modprobe.d/fuse.conf: it leads below /proc, /sys or /dev"],
    ["a group-writable subdirectory", { hostFiles: { "/etc/modprobe.d/sub/invented.conf": "# invented\n" } }, "/etc/modprobe.d/sub", "/etc/modprobe.d/sub: a directory that root does not own or that group or others may write, sticky bit or not"],
  ] as const)("stops when modprobe.d holds %s (round 3)", (_name, options: FixtureOptions, writable, message) => {
    const fixture = makeFixture({ ...options, oldReport: "old\n" });
    if (writable !== "") chmodSync(join(fixture, "root", writable), 0o775);
    refusedFuse(fixture, `${message}${MODPROBE_UNTRUSTED}`);
  });

  it("stops with exit 5 when sshd's mount namespace changes while its table is read (round 2)", () => {
    const result = run(makeFixture({ ...SSHD_4242, sshdNamespace: { pid: 4242, mounts: [SSHFS_BOB], swap: true }, oldReport: "old\n" }));
    expect(result.stderr).toContain("groundnote-integrity-report: ssh.service: the mount namespace of its sshd (MainPID 4242) changed while the report read its mount table; no report written");
    expect(result.status).toBe(5);
    expect(result.report).toBe("old\n");
  });

  it("stops with exit 5 when sshd ends just before findmnt reads its table (round 3)", () => {
    const result = run(makeFixture({ ...SSHD_4242, sshdNamespace: { pid: 4242, mounts: [SSHFS_BOB], gone: true }, oldReport: "old\n" }));
    expect(result.stderr).toContain("groundnote-integrity-report: ssh.service: its sshd (MainPID 4242) ended while the report read its mount table; no report written");
    expect(result.status).toBe(5);
    expect(result.report).toBe("old\n");
  });

  it.each([
    ["a backslash inside the name", "options fuse allow\\_sys_admin_access=Y\n"],
    ["a backslash before a letter", "options fuse allow_sys_admin_acces\\s=Y\n"],
  ] as const)("stops when modprobe.d names allow_sys_admin_access with %s, which kmod drops (round 3)", (_name, text) => {
    refusedFuse(makeFixture({ hostFiles: { "/etc/modprobe.d/fuse.conf": text }, oldReport: "old\n" }), MODPROBE_NAMED("/etc/modprobe.d/fuse.conf"));
  });

  it("counts a read error of FUSE_NAMES_PL as exit 70, never as an empty file (review R4)", () => {
    // A directory as stdin: every read fails with EISDIR.
    const fd = openSync(tmpdir(), "r");
    onTestFinished(() => {
      closeSync(fd);
    });
    const result = spawnSync(real("perl"), ["-e", helper("FUSE_NAMES_PL")], { stdio: [fd, "pipe", "pipe"], encoding: "utf8" });
    expect(result.stderr).toContain("cannot read: Is a directory");
    expect(result.status).toBe(70);
  });

  it("follows the loaded module, not modprobe.d, once allow_sys_admin_access is in /sys (S2)", () => {
    parsed(run(makeFixture({ hostFiles: { [FUSE_SYS_ADMIN]: "N\n", "/etc/modprobe.d/fuse.conf": "options fuse allow_sys_admin_access=Y\n" } })));
  });

  it("stops at an account's FUSE mount in the mount namespace of a running sshd (S3)", () => {
    const result = run(makeFixture({ ...SSHD_4242, sshdNamespace: { pid: 4242, mounts: [SSHFS_BOB] }, oldReport: "old\n" }));
    expect(result.stderr).toContain("groundnote-integrity-report: /tmp/invented-sshfs is a FUSE mount of uid 1001 with allow_other in the mount namespace of the sshd of ssh.service (MainPID 4242), which could show sshd other files than the report; restart sshd, whose new namespace leaves the mount behind (sudo systemctl restart ssh.service), and keep user_allow_other out of /etc/fuse.conf; no report written");
    expect(result.status).toBe(10);
    expect(result.report).toBe("old\n");
    expect(result.argv).toContain("findmnt\0--task\u00004242\0");
    expect(result.argv).not.toContain("-C\0user=");
    expect(result.argv).not.toContain("ssh-keygen\0");
  });

  it("writes its report over sshd's own namespace with root's mounts alone, and reads no table while sshd shares PID 1's (S3)", () => {
    const lxcfs = { target: "/var/lib/lxcfs", fstype: "fuse.lxcfs", options: "rw,user_id=0,group_id=0,allow_other" };
    parsed(run(makeFixture({ ...SSHD_4242, sshdNamespace: { pid: 4242, mounts: [lxcfs] } })));
    const same = run(makeFixture({ ...SSHD_4242, sshdNamespace: { pid: 4242, mounts: [SSHFS_BOB], same: true } }));
    parsed(same);
    expect(same.argv).not.toContain("findmnt\0--task\u00004242\0");
  });
});
