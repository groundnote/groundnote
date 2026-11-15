import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SealedConfig } from "../../src/config/sealed.js";
import { checkSealedIntegrityReport } from "../../src/ops/doctor/integrity-checks.js";
import { MAX_REPORT_BYTES, nodeReportFs, readIntegrityReport, type ReportFile, type ReportFs, type ReportRead } from "../../src/sealed/integrity-report.js";
import type { IntegrityValues } from "../../src/sealed/statements.js";

// The service's reader of the host's integrity report and doctor `sealed-integrity-report` (architecture.md §16.16,
// 4f-1b, S3, S10). File system, mount table and clock are injected; every value is invented.

const H = (char: string): string => char.repeat(64);
const DIR = "/srv/integrity";
const NOW = new Date("2026-11-15T10:00:00Z");
const MINUTE = 60_000;
const ROOT_LINE = "22 1 0:21 / / rw,relatime - overlay overlay rw,lowerdir=/x";
const RO_LINE = `42 22 254:1 /srv/gn/reports ${DIR} ro,nosuid,nodev,relatime - ext4 /dev/vda1 rw`;
const MOUNTS = `${ROOT_LINE}\n${RO_LINE}\n`;

const VALUES: IntegrityValues = {
  image: { repo_digest: `example/groundnote@sha256:${H("2")}`, id: `sha256:${H("1")}` },
  start: {
    path: "/usr/local/bin/groundnote", args_sha256: H("3"), user: "1000:1000", privileged: false, read_only: true, network_mode: "bridge",
    pid_mode: "", ipc_mode: "private", userns_mode: "", cap_add: [], cap_drop: ["ALL"], security_opt: ["no-new-privileges"], devices: [],
    sysctls: [], ports: [], mounts: [{ source: "/srv/gn/reports", target: DIR, read_only: true, volume: null }], env_names: ["TZ"], env_sha256: H("4"),
  },
  accounts: {
    uid0: ["root"],
    root_groups: [],
    sshd: { authorizedkeysfile: ".ssh/authorized_keys", authorizedkeyscommand: "none", trustedusercakeys: "none", authorizedprincipalsfile: "none", authorizedkeyscommanduser: "none", authorizedprincipalscommand: "none", authorizedprincipalscommanduser: "none" },
    ca_keys: null,
    login: [{ account: "root", uid: 0, gid: 0, shell: "/bin/bash", key_files: [], principals: [], authorizedkeyscommand: "none", authorizedkeyscommanduser: "none", authorizedprincipalscommand: "none", authorizedprincipalscommanduser: "none", trustedusercakeys: "none", ca_keys: null }],
  },
  files: { groundnote_json: [], sshd: [{ path: "/etc/ssh/sshd_config", sha256: H("6") }], pam: [], sudoers: [], polkit: [], docker: [], preload: [], fuse: [], cron: [], reporter: [] },
  units: [],
  containers: [],
  stores: [{ path: "/var/lib/docker", owner: "root", mode: "0710" }],
  overlays_unguarded: [],
  snaps: [],
  docker_group: [],
  docker_socket: { owner: "root", group: "docker", mode: "0660" },
  special: [],
};

function reportBytes(at: string, extra: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, at, values: VALUES, ...extra }), "utf8");
}

function instant(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString().replace(".000Z", "Z");
}

const rootFile = (bytes: Buffer, change: Partial<{ uid: number; mode: number }> = {}): ReportFile => ({ kind: "file", uid: 0, mode: 0o644, bytes, ...change });

/** An injected file system that records what was opened with which limit; `open` honours the limit as the real one does. */
function fakeFs(file: ReportFile, mountinfo: string | null = MOUNTS): ReportFs & { opened: [string, number][] } {
  const opened: [string, number][] = [];
  return {
    opened,
    mountinfo: () => mountinfo,
    open: (path, limit) => {
      opened.push([path, limit]);
      return file.kind === "file" ? { ...file, bytes: file.bytes.subarray(0, limit + 1) } : file;
    },
  };
}

const read = (file: ReportFile, mountinfo?: string | null, now = NOW): ReportRead => readIntegrityReport(DIR, fakeFs(file, mountinfo), now);
const missing = (reason: string): ReportRead => ({ ok: false, code: "sealed-manifest-report-missing", reason } as ReportRead);

describe("readIntegrityReport", () => {
  it("reads report.json from the read-only mount at each call, with the limit of 64 KiB", () => {
    const fs = fakeFs(rootFile(reportBytes(instant(-MINUTE))));
    const first = readIntegrityReport(DIR, fs, NOW);
    expect(first).toEqual({ ok: true, report: { v: 1, at: instant(-MINUTE), values: VALUES } });
    readIntegrityReport(DIR, fs, NOW);
    expect(fs.opened).toEqual([[`${DIR}/report.json`, MAX_REPORT_BYTES], [`${DIR}/report.json`, MAX_REPORT_BYTES]]);
    expect(MAX_REPORT_BYTES).toBe(65_536);
  });

  it("absent: no report.json in the mounted directory", () => {
    expect(read({ kind: "absent" })).toEqual(missing("absent"));
  });

  it("unreadable: no regular file, invalid UTF-8, invalid JSON, another schema or a key too many", () => {
    expect(read({ kind: "unreadable" })).toEqual(missing("unreadable"));
    expect(read(rootFile(Buffer.from([0x7b, 0xff, 0x7d])))).toEqual(missing("unreadable"));
    expect(read(rootFile(Buffer.from("{ not json")))).toEqual(missing("unreadable"));
    expect(read(rootFile(Buffer.from(JSON.stringify({ v: 2, at: instant(0), values: VALUES }))))).toEqual(missing("unreadable"));
    expect(read(rootFile(reportBytes(instant(0), { instance: "inst-a" })))).toEqual(missing("unreadable"));
  });

  it("the bound: exactly 64 KiB is read, one byte more is unreadable", () => {
    const bytes = reportBytes(instant(0));
    const pad = (size: number): Buffer => Buffer.concat([bytes, Buffer.from(" ".repeat(size - bytes.length))]);
    expect(read(rootFile(pad(MAX_REPORT_BYTES))).ok).toBe(true);
    expect(read(rootFile(pad(MAX_REPORT_BYTES + 1)))).toEqual(missing("unreadable"));
  });

  it("stale: `at` at most 45 minutes old (S10)", () => {
    expect(read(rootFile(reportBytes(instant(-45 * MINUTE)))).ok).toBe(true);
    expect(read(rootFile(reportBytes(instant(-45 * MINUTE - 1000))))).toEqual(missing("stale"));
  });

  it("stale: `at` at most 5 minutes ahead of the clock", () => {
    expect(read(rootFile(reportBytes(instant(5 * MINUTE)))).ok).toBe(true);
    expect(read(rootFile(reportBytes(instant(5 * MINUTE + 1000))))).toEqual(missing("stale"));
  });

  it("writable: the directory is no mount point, its mount lacks `ro`, or the mount table cannot be read (S3)", () => {
    const file = rootFile(reportBytes(instant(0)));
    expect(read(file, `${ROOT_LINE}\n`)).toEqual(missing("writable"));
    expect(read(file, `${ROOT_LINE}\n${RO_LINE.replace("ro,nosuid", "rw,nosuid")}\n`)).toEqual(missing("writable"));
    expect(read(file, null)).toEqual(missing("writable"));
    // `ro` only in the super options after `-` does not count: they belong to the file system, not to this mount.
    expect(read(file, `${ROOT_LINE}\n42 22 254:1 /srv/gn/reports ${DIR} rw,relatime - ext4 /dev/vda1 ro\n`)).toEqual(missing("writable"));
    // A parent mounted read-only is no mount point of the directory itself.
    expect(read(file, `${ROOT_LINE}\n42 22 254:1 /srv /srv ro - ext4 /dev/vda1 rw\n`)).toEqual(missing("writable"));
  });

  it("writable: the topmost mount on the directory decides, and a writable mount inside it refuses", () => {
    const file = rootFile(reportBytes(instant(0)));
    expect(read(file, `${MOUNTS}43 42 254:1 /other ${DIR} rw - ext4 /dev/vda1 rw\n`)).toEqual(missing("writable"));
    expect(read(file, `${MOUNTS}44 42 254:1 /x ${DIR}/report.json rw - ext4 /dev/vda1 rw\n`)).toEqual(missing("writable"));
    expect(read(file, `${MOUNTS}44 42 254:1 /x ${DIR}/report.json ro - ext4 /dev/vda1 rw\n`).ok).toBe(true);
    expect(read(file, `${MOUNTS}45 22 254:1 /x ${DIR}-other rw - ext4 /dev/vda1 rw\n`).ok).toBe(true);
  });

  it("writable: report.json not owned by uid 0, or writable by group or others", () => {
    const bytes = reportBytes(instant(0));
    expect(read(rootFile(bytes, { uid: 1000 }))).toEqual(missing("writable"));
    expect(read(rootFile(bytes, { mode: 0o664 }))).toEqual(missing("writable"));
    expect(read(rootFile(bytes, { mode: 0o646 }))).toEqual(missing("writable"));
    expect(read(rootFile(bytes, { mode: 0o600 })).ok).toBe(true);
  });

  it("checks the mount before the file, and reads an escaped mount point", () => {
    expect(read({ kind: "absent" }, `${ROOT_LINE}\n`)).toEqual(missing("writable"));
    const spaced = "/srv/gn report";
    const fs = fakeFs(rootFile(reportBytes(instant(0))), `${ROOT_LINE}\n42 22 254:1 /r /srv/gn\\040report ro - ext4 /dev/vda1 rw\n`);
    expect(readIntegrityReport(spaced, fs, NOW).ok).toBe(true);
  });
});

describe("nodeReportFs", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function temp(): string {
    const dir = mkdtempSync(join(tmpdir(), "gn-integrity-"));
    dirs.push(dir);
    return dir;
  }

  it("gives owner, mode and at most limit + 1 bytes from one descriptor; absent, a symlink and a directory as such", () => {
    const dir = temp();
    writeFileSync(join(dir, "report.json"), "x".repeat(100), { mode: 0o644 });
    symlinkSync(join(dir, "report.json"), join(dir, "link.json"));
    mkdirSync(join(dir, "sub"));
    const file = nodeReportFs.open(join(dir, "report.json"), 10);
    expect(file).toMatchObject({ kind: "file", uid: process.getuid?.() ?? -1 });
    expect(file.kind === "file" ? [file.bytes.length, file.mode & 0o022] : null).toEqual([11, 0]);
    expect(nodeReportFs.open(join(dir, "missing.json"), 10)).toEqual({ kind: "absent" });
    expect(nodeReportFs.open(join(dir, "link.json"), 10)).toEqual({ kind: "unreadable" });
    expect(nodeReportFs.open(join(dir, "sub"), 10)).toEqual({ kind: "unreadable" });
  });

  it("a temporary directory is no read-only mount, so the real reader refuses it as writable", () => {
    const dir = temp();
    writeFileSync(join(dir, "report.json"), reportBytes(instant(0)), { mode: 0o644 });
    expect(readIntegrityReport(dir, nodeReportFs, NOW)).toEqual(missing("writable"));
  });
});

describe("doctor sealed-integrity-report", () => {
  const base = { scopes: { acme: { tier: "strict" } }, kinds: {} };
  const channel = { listen: { host: "127.0.0.1", port: 8443 } };
  const withDir = SealedConfig.parse({ ...base, channel, integrity: { report_dir: DIR } });
  const ok: ReportRead = { ok: true, report: { v: 1, at: instant(-MINUTE), values: VALUES } };

  it("skips without a host, without a readable config and while the channel is closed", () => {
    expect(checkSealedIntegrityReport({ host: false, config: { sealed: withDir }, read: ok }).status).toBe("skip");
    expect(checkSealedIntegrityReport({ host: true, config: undefined, read: null }).status).toBe("skip");
    expect(checkSealedIntegrityReport({ host: true, config: {}, read: null }).status).toBe("skip");
    expect(checkSealedIntegrityReport({ host: true, config: { sealed: SealedConfig.parse({ ...base, integrity: { report_dir: DIR } }) }, read: missing("absent") }).status).toBe("skip");
  });

  it("fails while the channel is open and no report directory is set", () => {
    const finding = checkSealedIntegrityReport({ host: true, config: { sealed: SealedConfig.parse({ ...base, channel }) }, read: null });
    expect(finding).toMatchObject({ status: "fail", message: "sealed.channel is set, but sealed.integrity.report_dir is not, so the service has no report to serve" });
  });

  it("names the path and `at` when the report is good, never its values", () => {
    const finding = checkSealedIntegrityReport({ host: true, config: { sealed: withDir }, read: ok });
    expect(finding).toMatchObject({ status: "ok", message: `report.json in ${DIR} is read-only, owned by root and from ${instant(-MINUTE)}` });
    expect(JSON.stringify(finding)).not.toContain("example/groundnote");
  });

  it.each(["absent", "stale", "unreadable", "writable"])("fails for reason %s with code, reason and a fix", (reason) => {
    const finding = checkSealedIntegrityReport({ host: true, config: { sealed: withDir }, read: missing(reason) });
    expect(finding.status).toBe("fail");
    expect(finding.message).toContain(`(sealed-manifest-report-missing, reason ${reason})`);
    expect(finding.remedy).toContain("docs/guide/host-integrity.md");
  });
});

describe("sealed.integrity.report_dir", () => {
  it.each(["/srv/integrity", "/run/groundnote/integrity"])("admits the absolute path %s", (dir) => {
    expect(SealedConfig.safeParse({ scopes: {}, kinds: {}, integrity: { report_dir: dir } }).success).toBe(true);
  });

  it.each(["srv/integrity", "/srv/integrity/", "/srv/../etc", "/srv//integrity", "/", ""])("refuses %j", (dir) => {
    expect(SealedConfig.safeParse({ scopes: {}, kinds: {}, integrity: { report_dir: dir } }).success).toBe(false);
  });

  it("is off by default and takes no other key", () => {
    expect(SealedConfig.parse({ scopes: {}, kinds: {} }).integrity).toBeUndefined();
    expect(SealedConfig.safeParse({ scopes: {}, kinds: {}, integrity: { report_dir: DIR, other: true } }).success).toBe(false);
  });
});
