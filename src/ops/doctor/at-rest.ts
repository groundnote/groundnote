import type { AtRestDetection } from "./checks.js";
import type { DoctorSystem } from "./system.js";

/**
 * Finds out whether the data dir lies on an encrypted volume (redaction.md §11): macOS finds the
 * volume with `df -P` and asks `fdesetup isactive` for the boot volume, `diskutil info -plist`
 * (`FileVault`, `Encrypted`) for any other; Linux walks the block device and its `slaves/` in sysfs for a `CRYPT-`
 * device-mapper uuid, or asks ZFS for the dataset's `encryption`. No dm-crypt in sight says nothing inside a container
 * (`/.dockerenv`, `/run/.containerenv` or a container cgroup). Anything else is undetectable.
 */

const MAX_DEPTH = 8;

/** Linux `dev_t` → `major:minor` (glibc encoding, enough for the 32 bits a JS number keeps exactly here). */
export function majorMinor(dev: number): string {
  const major = Math.floor(dev / 256) & 0xfff;
  const minor = (dev & 0xff) | (Math.floor(dev / 4096) & 0xfff00);
  return `${String(major)}:${String(minor)}`;
}

/** True when the block device or one of its slaves (recursively) is a dm-crypt mapping. */
function cryptBelow(sys: DoctorSystem, dir: string, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (sys.readText(`${dir}/dm/uuid`)?.startsWith("CRYPT-") === true) return true;
  return (sys.readdir(`${dir}/slaves`) ?? []).some((slave) => cryptBelow(sys, `/sys/class/block/${slave}`, depth + 1));
}

/** Octal escapes of `/proc/self/mountinfo` (`\040` for a space). */
const unescape = (field: string): string => field.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

/** The mount that holds `path`: the longest mount point that is a prefix of it. */
export function mountOf(mountinfo: string, path: string): { point: string; fstype: string; source: string } | undefined {
  let best: { point: string; fstype: string; source: string } | undefined;
  for (const line of mountinfo.split("\n")) {
    const [left, right] = line.split(" - ");
    if (left === undefined || right === undefined) continue;
    const point = unescape(left.split(" ")[4] ?? "");
    const [fstype = "", source = ""] = right.split(" ");
    const inside = point === "/" || path === point || path.startsWith(`${point}/`);
    if (inside && (best === undefined || point.length > best.point.length)) best = { point, fstype, source: unescape(source) };
  }
  return best;
}

const CONTAINER_CGROUP = /docker|containerd|kubepods|libpod|lxc/;

/** Under cgroup v2 the cgroup often reads `0::/`, so Kubernetes shows only in the variable every pod gets (docs/cli.md §6). */
function inContainer(sys: DoctorSystem): boolean {
  return sys.lstat("/.dockerenv") !== null || sys.lstat("/run/.containerenv") !== null || (sys.env("KUBERNETES_SERVICE_HOST") ?? "") !== "" || CONTAINER_CGROUP.test(sys.readText("/proc/1/cgroup") ?? "");
}

function blockDetection(sys: DoctorSystem, device: string, what: string): AtRestDetection | undefined {
  const dir = `/sys/dev/block/${device}`;
  if (sys.readdir(dir) === null) return undefined;
  if (cryptBelow(sys, dir, 0)) return { kind: "encrypted", how: `${what} lies on dm-crypt (block device ${device})` };
  // From inside a container, a host that encrypts below its volume looks the same as one that does not.
  if (inContainer(sys)) return { kind: "undetectable", why: `${what} lies on block device ${device} without dm-crypt in sight, and a container does not see the encryption of its host` };
  return { kind: "unencrypted", how: `${what} lies on block device ${device} without dm-crypt` };
}

function zfsDetection(sys: DoctorSystem, dataset: string, what: string): AtRestDetection {
  const result = sys.run("zfs", ["get", "-H", "-o", "value", "encryption", dataset]);
  if (result.status !== 0) return { kind: "undetectable", why: `zfs get encryption ${dataset} did not answer` };
  const value = result.stdout.trim();
  if (value === "") return { kind: "undetectable", why: `zfs get encryption ${dataset} did not answer` };
  if (value === "off") return { kind: "unencrypted", how: `${what} lies on ZFS dataset ${dataset} with encryption off` };
  return { kind: "encrypted", how: `${what} lies on ZFS dataset ${dataset} (encryption ${value})` };
}

function linux(sys: DoctorSystem, dataDir: string): AtRestDetection {
  const what = dataDir;
  const devices = sys.devices(dataDir);
  if (devices === null) return { kind: "undetectable", why: `${dataDir} cannot be read` };
  const direct = blockDetection(sys, majorMinor(devices.dev), what);
  if (direct !== undefined) return direct;
  const mount = mountOf(sys.readText("/proc/self/mountinfo") ?? "", dataDir);
  if (mount?.fstype === "zfs") return zfsDetection(sys, mount.source, what);
  if (mount?.source.startsWith("/dev/") === true) {
    const node = sys.devices(mount.source);
    const viaSource = node === null ? undefined : blockDetection(sys, majorMinor(node.rdev), what);
    if (viaSource !== undefined) return viaSource;
  }
  return { kind: "undetectable", why: `${what} lies on ${mount?.fstype ?? "an unknown file system"} (container or network file system)` };
}

/** The mount point in the second line of `df -P <path>` (the last column, which may contain spaces). */
export function dfMountPoint(stdout: string): string | undefined {
  return /^.+?\s+\d+\s+\d+\s+\d+\s+\d+%\s+(\/.*)$/.exec(stdout.split("\n")[1] ?? "")?.[1];
}

/** A `<true/>` or `<false/>` value of `key` in a `diskutil info -plist` answer. */
export function plistFlag(plist: string, key: string): boolean | undefined {
  const value = new RegExp(`<key>${key}</key>\\s*<(true|false)\\s*/>`).exec(plist)?.[1];
  return value === undefined ? undefined : value === "true";
}

/** The volumes FileVault covers: the root and, since Catalina, its data volume. */
const BOOT_VOLUMES = new Set(["/", "/System/Volumes/Data"]);

function fileVault(sys: DoctorSystem): AtRestDetection {
  const result = sys.run("fdesetup", ["isactive"]);
  if (result.status === 0) return { kind: "encrypted", how: "FileVault is on (fdesetup isactive)" };
  if (result.status === 1) return { kind: "unencrypted", how: "FileVault is off (fdesetup isactive)" };
  return { kind: "undetectable", why: "fdesetup isactive did not answer" };
}

function darwin(sys: DoctorSystem, dataDir: string): AtRestDetection {
  const df = sys.run("df", ["-P", dataDir]);
  const mount = df.status === 0 ? dfMountPoint(df.stdout) : undefined;
  if (mount === undefined) return { kind: "undetectable", why: `df -P ${dataDir} named no mount point` };
  if (BOOT_VOLUMES.has(mount)) return fileVault(sys);
  const info = sys.run("diskutil", ["info", "-plist", mount]);
  const flags = info.status === 0 ? [plistFlag(info.stdout, "FileVault"), plistFlag(info.stdout, "Encrypted")] : [];
  if (flags.includes(true)) return { kind: "encrypted", how: `${dataDir} lies on the encrypted volume ${mount} (diskutil info)` };
  if (flags.includes(false)) return { kind: "unencrypted", how: `${dataDir} lies on the volume ${mount}, which is not encrypted (diskutil info)` };
  return { kind: "undetectable", why: `diskutil info ${mount} did not say whether the volume is encrypted` };
}

export function detectAtRest(sys: DoctorSystem, dataDir: string): AtRestDetection {
  if (sys.platform === "darwin") return darwin(sys, dataDir);
  if (sys.platform === "linux") return linux(sys, dataDir);
  return { kind: "undetectable", why: `encryption cannot be detected on ${sys.platform}` };
}
