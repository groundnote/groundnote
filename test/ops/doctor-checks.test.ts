import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { tempPath } from "../../src/backup/directory.js";
import { detectAtRest, dfMountPoint, majorMinor, mountOf, plistFlag } from "../../src/ops/doctor/at-rest.js";
import {
  checkAtRest,
  checkConfigFile,
  checkDataDir,
  checkDataFiles,
  checkDiskSpace,
  checkStaleTemp,
  worst,
  type ConfigFileInput,
  type FileFacts,
} from "../../src/ops/doctor/checks.js";
import { checkApiCredentials, checkBackupAge, checkOpsListener, checkOpsToken, checkRestoreProbe, checkVersion, type ApiSource } from "../../src/ops/doctor/service-checks.js";
import { checkStageBModel, checkStageCBudget } from "../../src/ops/doctor/stage-checks.js";
import { nodeSystem, PROGRAM_ENV, programPath, runProgram, type DoctorSystem } from "../../src/ops/doctor/system.js";
import { Finding } from "../../src/ops/schemas.js";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const UID = 501;
const facts = (path: string, kind: FileFacts["kind"], mode: number, extra: Partial<FileFacts> = {}): FileFacts => ({ path, kind, mode, uid: UID, size: 0, mtimeMs: NOW.getTime(), ...extra });
const status = (f: Finding): string => Finding.parse(f).status;
const ago = (hours: number): string => new Date(NOW.getTime() - hours * HOUR).toISOString();

describe("doctor checks: files", () => {
  const base: ConfigFileInput = {
    host: true,
    euid: UID,
    config: { stat: facts("/g/groundnote.json", "file", 0o644), path: "/g/groundnote.json", parsed: { ok: true } },
    cliJson: { stat: null, path: "/h/cli.json", parsed: { ok: true }, ambiguous: false },
  };

  it("config-file", () => {
    expect(status(checkConfigFile(base))).toBe("ok");
    expect(status(checkConfigFile({ ...base, host: false }))).toBe("skip");
    expect(status(checkConfigFile({ ...base, config: { ...base.config, stat: facts("/g/groundnote.json", "file", 0o664) } }))).toBe("fail");
    expect(status(checkConfigFile({ ...base, config: { ...base.config, stat: facts("/g/groundnote.json", "file", 0o644, { uid: 0 }) } }))).toBe("ok");
    expect(status(checkConfigFile({ ...base, config: { ...base.config, stat: facts("/g/groundnote.json", "file", 0o644, { uid: 77 }) } }))).toBe("fail");
    expect(status(checkConfigFile({ ...base, config: { ...base.config, parsed: { ok: false, message: "backup: Required" } } }))).toBe("fail");
    expect(status(checkConfigFile({ ...base, config: { ...base.config, stat: null } }))).toBe("fail");
    const cli = { ...base.cliJson, stat: facts("/h/cli.json", "file", 0o600) };
    expect(status(checkConfigFile({ ...base, host: false, cliJson: cli }))).toBe("ok");
    expect(status(checkConfigFile({ ...base, cliJson: { ...cli, stat: facts("/h/cli.json", "file", 0o644) } }))).toBe("fail");
    expect(status(checkConfigFile({ ...base, cliJson: { ...cli, ambiguous: true } }))).toBe("fail");
    expect(checkConfigFile({ ...base, cliJson: { ...cli, parsed: { ok: false, message: "not valid JSON" } } }).remedy).not.toBeNull();
  });

  it("data-dir", () => {
    const input = { host: true, euid: UID, path: "/d", realPath: "/d", platform: "darwin" as const, socketPathTooLong: () => false };
    expect(status(checkDataDir({ ...input, stat: facts("/d", "dir", 0o700) }))).toBe("ok");
    expect(status(checkDataDir({ ...input, host: false, stat: null }))).toBe("skip");
    for (const stat of [null, facts("/d", "symlink", 0o777), facts("/d", "dir", 0o750), facts("/d", "dir", 0o700, { uid: 0 }), facts("/d", "file", 0o700)]) {
      expect(status(checkDataDir({ ...input, stat }))).toBe("fail");
    }
  });

  it("data-dir fails when ops.sock would not fit a Unix socket path", () => {
    const asked: string[] = [];
    const tooLong = (path: string, platform: NodeJS.Platform): boolean => {
      asked.push(`${platform} ${path}`);
      return true;
    };
    const finding = checkDataDir({ host: true, euid: UID, path: "/d", realPath: "/d", stat: facts("/d", "dir", 0o700), platform: "linux", socketPathTooLong: tooLong });
    expect(status(finding)).toBe("fail");
    expect(finding.message).toMatch(/\/d\/ops\.sock is longer than a Unix socket path may be on linux/);
    expect(asked).toEqual(["linux /d/ops.sock"]);
  });

  it("data-files", () => {
    const good = [facts("/d/scopes", "dir", 0o700), facts("/d/ops.sqlite", "file", 0o600), facts("/d/ops.sock", "socket", 0o600)];
    expect(status(checkDataFiles({ host: true, euid: UID, entries: good }))).toBe("ok");
    expect(status(checkDataFiles({ host: false, euid: UID, entries: [] }))).toBe("skip");
    expect(status(checkDataFiles({ host: true, euid: UID, entries: [...good, facts("/d/x.sqlite", "file", 0o640)] }))).toBe("fail");
    expect(status(checkDataFiles({ host: true, euid: UID, entries: [facts("/d/link", "symlink", 0o777)] }))).toBe("fail");
    expect(status(checkDataFiles({ host: true, euid: UID, entries: [facts("/d/ops.sqlite", "file", 0o600, { uid: 0 })] }))).toBe("fail");
    // exactly the mode: no special bit and no missing owner bit either
    expect(status(checkDataFiles({ host: true, euid: UID, entries: [facts("/d/ops.sqlite", "file", 0o4600)] }))).toBe("fail");
    expect(status(checkDataFiles({ host: true, euid: UID, entries: [facts("/d/scopes", "dir", 0o1700)] }))).toBe("fail");
    expect(status(checkDataFiles({ host: true, euid: UID, entries: [facts("/d/ops.sqlite", "file", 0o400)] }))).toBe("fail");
    expect(status(checkDataFiles({ host: true, euid: UID, entries: [facts("/d/.backup-x", "dir", 0o755)] }))).toBe("fail");
  });

  it("data-dir checks the ops socket length at the real path", () => {
    const tooLong = (path: string): boolean => path.length > 40;
    const input = { host: true, euid: UID, path: "/d", stat: facts("/d", "dir", 0o700), platform: "linux" as const, socketPathTooLong: tooLong };
    expect(status(checkDataDir({ ...input, realPath: "/d" }))).toBe("ok");
    expect(status(checkDataDir({ ...input, realPath: `/mnt/${"x".repeat(40)}` }))).toBe("fail");
  });

  it("stale-temp recognizes the temporary name of writeNew and the backup copy", () => {
    const path = tempPath("/e/acme/acme-2026-11-05.tar.gz");
    expect(basename(path)).toMatch(/^\.acme-2026-11-05\.tar\.gz\.tmp-[0-9a-f-]{36}$/);
    const entry = { path, name: basename(path), mtimeMs: NOW.getTime() - 2 * HOUR };
    expect(status(checkStaleTemp({ host: true, now: NOW, entries: [{ where: "export", ...entry }] }))).toBe("fail");
    expect(status(checkStaleTemp({ host: true, now: NOW, entries: [{ where: "backup", ...entry }] }))).toBe("fail");
  });

  it("stale-temp", () => {
    const old = NOW.getTime() - 2 * HOUR;
    const entry = (where: "data" | "backup" | "export", name: string, mtimeMs = old) => ({ where, name, path: `/x/${name}`, mtimeMs });
    expect(status(checkStaleTemp({ host: true, now: NOW, entries: [entry("data", "ops.sqlite"), entry("data", ".backup-1", NOW.getTime() - 2 * 3_600_000)] }))).toBe("fail");
    expect(status(checkStaleTemp({ host: true, now: NOW, entries: [entry("data", "ops.sqlite"), entry("data", ".verify-1", NOW.getTime())] }))).toBe("ok");
    expect(status(checkStaleTemp({ host: false, now: NOW, entries: [] }))).toBe("skip");
    for (const e of [entry("data", ".verify-abc"), entry("data", ".probe-abc"), entry("data", ".eval-abc"), entry("data", ".standing-abc"), entry("data", ".acme.sqlite.restore-1"), entry("backup", ".ops.sqlite.tmp-uuid"), entry("export", ".a.tar.gz.tmp-1")]) {
      expect(status(checkStaleTemp({ host: true, now: NOW, entries: [e] }))).toBe("fail");
    }
    expect(status(checkStaleTemp({ host: true, now: NOW, entries: [entry("backup", ".verify-abc")] }))).toBe("ok");
  });

  it("disk-space", () => {
    const GIB = 1024 ** 3;
    const at = (free: number, total = 100 * GIB, largest = 0) => status(checkDiskSpace({ host: true, space: { freeBytes: free, totalBytes: total }, largestSqliteBytes: largest }));
    expect(at(20 * GIB)).toBe("ok");
    expect(at(5 * GIB)).toBe("warn");
    expect(at(0.5 * GIB, 2 * GIB)).toBe("warn");
    expect(at(1.5 * GIB)).toBe("fail");
    expect(at(200 * 1024 ** 2, 1 * GIB)).toBe("fail");
    expect(at(20 * GIB, 100 * GIB, 11 * GIB)).toBe("fail");
    expect(status(checkDiskSpace({ host: false, space: null, largestSqliteBytes: 0 }))).toBe("skip");
    expect(status(checkDiskSpace({ host: true, space: null, largestSqliteBytes: 0 }))).toBe("fail");
  });

  it("at-rest", () => {
    const undetectable = { kind: "undetectable", why: "overlay" } as const;
    expect(status(checkAtRest({ host: true, now: NOW, detection: { kind: "encrypted", how: "FileVault" }, attestedAt: null }))).toBe("ok");
    expect(status(checkAtRest({ host: true, now: NOW, detection: { kind: "unencrypted", how: "no crypt" }, attestedAt: "2026-11-01" }))).toBe("fail");
    expect(status(checkAtRest({ host: true, now: NOW, detection: undetectable, attestedAt: "2026-01-10" }))).toBe("warn");
    expect(status(checkAtRest({ host: true, now: NOW, detection: undetectable, attestedAt: "2025-11-01" }))).toBe("fail");
    expect(status(checkAtRest({ host: true, now: NOW, detection: undetectable, attestedAt: null }))).toBe("fail");
    expect(status(checkAtRest({ host: false, now: NOW, detection: undetectable, attestedAt: null }))).toBe("skip");
  });

  describe("at-rest on Linux in a container: the host's encryption is out of sight", () => {
    function linux(files: { dockerenv?: boolean; containerenv?: boolean; cgroup?: string; crypt?: boolean; kubernetes?: string }): DoctorSystem {
      return {
        ...nodeSystem,
        platform: "linux",
        env: (name) => (name === "KUBERNETES_SERVICE_HOST" ? files.kubernetes : undefined),
        devices: () => ({ dev: 2049, rdev: 0 }),
        readdir: (path) => (path.startsWith("/sys/dev/block/") && !path.endsWith("/slaves") ? [] : null),
        readText: (path) => {
          if (path.endsWith("/dm/uuid")) return files.crypt === true ? "CRYPT-LUKS2-abc" : null;
          return path === "/proc/1/cgroup" ? files.cgroup ?? null : null;
        },
        lstat: (path) => {
          const present = (path === "/.dockerenv" && files.dockerenv === true) || (path === "/run/.containerenv" && files.containerenv === true);
          return present ? { path, kind: "file", mode: 0o644, uid: 0, gid: 0, size: 0, mtimeMs: 0 } : null;
        },
      };
    }

    it("a block device without dm-crypt outside a container stays unencrypted, and a fail", () => {
      const detection = detectAtRest(linux({ cgroup: "0::/init.scope\n" }), "/d");
      expect(detection.kind).toBe("unencrypted");
      expect(status(checkAtRest({ host: true, now: NOW, detection, attestedAt: "2026-01-10" }))).toBe("fail");
    });

    it.each([
      ["/.dockerenv", { dockerenv: true }],
      ["/run/.containerenv", { containerenv: true }],
      ["a docker cgroup", { cgroup: "12:cpu:/docker/abc\n" }],
      ["a kubepods cgroup", { cgroup: "0::/kubepods.slice/pod1\n" }],
      ["Kubernetes with cgroup v2, whose cgroup says nothing", { cgroup: "0::/\n", kubernetes: "10.0.0.1" }],
    ])("%s: undetectable, so the attestation counts as the documentation promises", (_, files) => {
      const detection = detectAtRest(linux(files), "/d");
      expect(detection.kind).toBe("undetectable");
      expect(status(checkAtRest({ host: true, now: NOW, detection, attestedAt: "2026-01-10" }))).toBe("warn");
      expect(status(checkAtRest({ host: true, now: NOW, detection, attestedAt: null }))).toBe("fail");
    });

    it("dm-crypt seen from inside a container still counts as encrypted", () => {
      expect(detectAtRest(linux({ dockerenv: true, crypt: true }), "/d").kind).toBe("encrypted");
    });
  });

  describe("at-rest on macOS: the volume of the data dir", () => {
    const plist = (fileVault: boolean, encrypted: boolean): string =>
      `<?xml version="1.0"?><plist version="1.0"><dict><key>Encrypted</key>\n\t<${String(encrypted)}/><key>FileVault</key>\n\t<${String(fileVault)}/></dict></plist>`;
    const df = (mount: string): string => `Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk5s1 976490576 123456 976367120 1% ${mount}\n`;
    function mac(answers: Record<string, { status: number | null; stdout: string }>): { sys: DoctorSystem; calls: string[] } {
      const calls: string[] = [];
      const sys: DoctorSystem = {
        ...nodeSystem,
        platform: "darwin",
        run: (program, args) => {
          const call = [program, ...args].join(" ");
          calls.push(call);
          return answers[program] ?? { status: null, stdout: "" };
        },
      };
      return { sys, calls };
    }

    it("asks fdesetup for the boot volume", () => {
      for (const mount of ["/", "/System/Volumes/Data"]) {
        const { sys, calls } = mac({ df: { status: 0, stdout: df(mount) }, fdesetup: { status: 1, stdout: "" } });
        expect(detectAtRest(sys, "/Users/a/data").kind).toBe("unencrypted");
        expect(calls).toEqual(["df -P /Users/a/data", "fdesetup isactive"]);
      }
    });

    it("asks diskutil for another volume, not FileVault of the boot volume", () => {
      const off = mac({ df: { status: 0, stdout: df("/Volumes/Ext Drive") }, diskutil: { status: 0, stdout: plist(false, false) }, fdesetup: { status: 0, stdout: "" } });
      expect(detectAtRest(off.sys, "/Volumes/Ext Drive/data")).toMatchObject({ kind: "unencrypted" });
      expect(off.calls).toEqual(["df -P /Volumes/Ext Drive/data", "diskutil info -plist /Volumes/Ext Drive"]);
      const on = mac({ df: { status: 0, stdout: df("/Volumes/Ext Drive") }, diskutil: { status: 0, stdout: plist(false, true) } });
      expect(detectAtRest(on.sys, "/Volumes/Ext Drive/data")).toMatchObject({ kind: "encrypted" });
    });

    it("is undetectable when df or diskutil does not tell", () => {
      expect(detectAtRest(mac({ df: { status: 1, stdout: "" }, fdesetup: { status: 0, stdout: "" } }).sys, "/d").kind).toBe("undetectable");
      expect(detectAtRest(mac({ df: { status: 0, stdout: "garbage" } }).sys, "/d").kind).toBe("undetectable");
      const silent = mac({ df: { status: 0, stdout: df("/Volumes/X") }, diskutil: { status: 0, stdout: "<plist><dict></dict></plist>" } });
      expect(detectAtRest(silent.sys, "/Volumes/X/d").kind).toBe("undetectable");
      const failed = mac({ df: { status: 0, stdout: df("/Volumes/X") }, diskutil: { status: 1, stdout: plist(true, true) } });
      expect(detectAtRest(failed.sys, "/Volumes/X/d").kind).toBe("undetectable");
    });

    it("parses df -P and plist flags", () => {
      expect(dfMountPoint(df("/Volumes/My Disk"))).toBe("/Volumes/My Disk");
      expect(dfMountPoint("Filesystem\nmap auto_home 0 0 0 100% /System/Volumes/Data/home")).toBe("/System/Volumes/Data/home");
      expect(plistFlag(plist(true, false), "FileVault")).toBe(true);
      expect(plistFlag(plist(true, false), "Encrypted")).toBe(false);
      expect(plistFlag("<dict/>", "FileVault")).toBeUndefined();
    });
  });

  it("at-rest helpers: dev_t and mountinfo", () => {
    expect(majorMinor(64769)).toBe("253:1");
    expect(majorMinor(2049)).toBe("8:1");
    const info = ["22 1 0:21 / / rw - overlay overlay rw", "30 22 0:44 / /srv/my\\040data rw - zfs tank/groundnote rw"].join("\n");
    expect(mountOf(info, "/srv/my data/data")).toEqual({ point: "/srv/my data", fstype: "zfs", source: "tank/groundnote" });
    expect(mountOf(info, "/var/lib")?.fstype).toBe("overlay");
  });

  it("a missing system program is undetectable, not a crash (real spawnSync)", () => {
    expect(runProgram("/nonexistent/groundnote-test/zfs", ["get"])).toEqual({ status: null, stdout: "" });
    const zfsMount = "30 22 0:44 / /srv/data rw - zfs tank/groundnote rw";
    const linux: DoctorSystem = { ...nodeSystem, platform: "linux", devices: () => ({ dev: 1, rdev: 0 }), readdir: () => null, readText: () => zfsMount };
    const withoutZfs: DoctorSystem = { ...linux, run: (_program, args) => runProgram("/nonexistent/groundnote-test/zfs", args) };
    expect(detectAtRest(withoutZfs, "/srv/data").kind).toBe("undetectable");
    if (programPath("zfs") === undefined) expect(detectAtRest(linux, "/srv/data").kind).toBe("undetectable");
  });

  it("system programs run from fixed paths with a minimal environment", () => {
    expect(programPath("zfs", (p) => p === "/usr/sbin/zfs")).toBe("/usr/sbin/zfs");
    expect(programPath("df", (p) => p === "/bin/df")).toBe("/bin/df");
    expect(programPath("diskutil", () => false)).toBeUndefined();
    const seen: { env?: NodeJS.ProcessEnv }[] = [];
    const spy = ((path: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      seen.push(options);
      return spawnSync(path, args, options);
    }) as unknown as typeof spawnSync;
    process.env.GROUNDNOTE_OPS_TOKEN = "x".repeat(40);
    try {
      runProgram("/nonexistent/groundnote-test/df", ["-P", "/"], spy);
    } finally {
      delete process.env.GROUNDNOTE_OPS_TOKEN;
    }
    expect(seen[0]?.env).toEqual(PROGRAM_ENV);
    expect(Object.keys(seen[0]?.env ?? {}).filter((k) => k.startsWith("GROUNDNOTE_"))).toEqual([]);
  });
});

describe("doctor checks: service and API", () => {
  it("ops-socket and ops-token", () => {
    const socket = "/d/ops.sock";
    expect(status(checkOpsListener({ host: true, socket, answer: { kind: "status" } }))).toBe("ok");
    expect(status(checkOpsListener({ host: true, socket, answer: { kind: "not-sent" } }))).toBe("skip");
    expect(status(checkOpsListener({ host: true, socket, answer: { kind: "rejected" } }))).toBe("ok");
    expect(status(checkOpsListener({ host: true, socket, answer: { kind: "invalid", message: "x" } }))).toBe("fail");
    expect(status(checkOpsListener({ host: true, socket, answer: { kind: "untrusted", message: "x" } }))).toBe("fail");
    expect(status(checkOpsListener({ host: true, socket, answer: { kind: "unreachable", message: "x" } }))).toBe("fail");
    expect(status(checkOpsListener({ host: false, socket, answer: { kind: "not-sent" } }))).toBe("skip");
    expect(status(checkOpsToken({ host: true, token: "set", answer: { kind: "status" } }))).toBe("ok");
    expect(status(checkOpsToken({ host: true, token: "set", answer: { kind: "rejected" } }))).toBe("fail");
    expect(status(checkOpsToken({ host: true, token: "missing", answer: { kind: "not-sent" } }))).toBe("fail");
    expect(status(checkOpsToken({ host: true, token: "short", answer: { kind: "not-sent" } }))).toBe("fail");
    expect(status(checkOpsToken({ host: true, token: "set", answer: { kind: "untrusted", message: "x" } }))).toBe("skip");
    expect(status(checkOpsToken({ host: false, token: "missing", answer: { kind: "not-sent" } }))).toBe("skip");
  });

  it("backup-age", () => {
    const fresh = { name: "acme", recordedAt: ago(2), copyMtimeMs: NOW.getTime() - 2 * HOUR };
    const input = { host: true, now: NOW, kind: "copy" as const, maxHours: 26 };
    expect(status(checkBackupAge({ ...input, items: [fresh] }))).toBe("ok");
    expect(status(checkBackupAge({ ...input, items: [{ ...fresh, recordedAt: undefined }] }))).toBe("ok");
    expect(status(checkBackupAge({ ...input, kind: "litestream", items: [] }))).toBe("warn");
    expect(status(checkBackupAge({ ...input, items: [{ ...fresh, recordedAt: ago(30) }] }))).toBe("fail");
    expect(status(checkBackupAge({ ...input, items: [{ ...fresh, copyMtimeMs: NOW.getTime() - 27 * HOUR }] }))).toBe("fail");
    expect(status(checkBackupAge({ ...input, items: [{ ...fresh, recordedAt: null }] }))).toBe("fail");
    expect(status(checkBackupAge({ ...input, items: [{ ...fresh, copyMtimeMs: null }] }))).toBe("fail");
    const unreadable = checkBackupAge({ ...input, items: [{ ...fresh, recordedAt: "not a time" }] });
    expect(unreadable.status).toBe("fail");
    expect(unreadable.message).toContain("acme: recorded backup time unreadable");
    expect(status(checkBackupAge({ ...input, maxHours: 1, items: [fresh] }))).toBe("fail");
    expect(status(checkBackupAge({ ...input, host: false, items: [] }))).toBe("skip");
  });

  it("restore-probe", () => {
    const input = { host: true, now: NOW, maxHours: 26 };
    expect(status(checkRestoreProbe({ ...input, scopes: [{ scope: "acme", probedAt: ago(3), probeOk: true }] }))).toBe("ok");
    expect(status(checkRestoreProbe({ ...input, scopes: [{ scope: "acme", probedAt: ago(3), probeOk: false }] }))).toBe("fail");
    expect(status(checkRestoreProbe({ ...input, scopes: [{ scope: "acme", probedAt: ago(27), probeOk: true }] }))).toBe("fail");
    expect(status(checkRestoreProbe({ ...input, scopes: [{ scope: "acme", probedAt: null, probeOk: null }] }))).toBe("fail");
    expect(status(checkRestoreProbe({ ...input, scopes: [{ scope: "acme", probedAt: "not a time", probeOk: true }] }))).toBe("fail");
    expect(status(checkRestoreProbe({ ...input, scopes: [{ scope: "acme", probedAt: ago(3), probeOk: true, provenKeyDiscarded: false }] }))).toBe("ok");
    const onDiscarded = checkRestoreProbe({ ...input, scopes: [{ scope: "acme", probedAt: ago(3), probeOk: true, provenKeyDiscarded: true }] });
    expect(onDiscarded.status).toBe("fail");
    expect(onDiscarded.message).toContain("acme: newest probe rests on a discarded key");
    expect(status(checkRestoreProbe({ ...input, scopes: null }))).toBe("skip");
    expect(status(checkRestoreProbe({ ...input, host: false, scopes: null }))).toBe("skip");
  });

  it("api-credentials", () => {
    const source: ApiSource = { kind: "ok", origin: "https://g.example.org", urlOk: true, ambiguous: false, hasApi: true, accessJwtExp: undefined };
    const healthy = { kind: "ok", service: "groundnote" } as const;
    const okStatus = { kind: "ok" } as const;
    const at = (s: ApiSource, health: Parameters<typeof checkApiCredentials>[0]["health"] = healthy, st: Parameters<typeof checkApiCredentials>[0]["status"] = okStatus) => status(checkApiCredentials({ now: NOW, source: s, health, status: st }));
    expect(at(source)).toBe("ok");
    expect(at({ kind: "none" })).toBe("skip");
    expect(at({ kind: "invalid", code: "credentials-file-permissions", message: "mode" })).toBe("fail");
    expect(at({ ...source, urlOk: false })).toBe("fail");
    expect(at({ ...source, ambiguous: true })).toBe("fail");
    expect(at(source, { kind: "error", code: "api-unreachable" })).toBe("fail");
    expect(checkApiCredentials({ now: NOW, source, health: { kind: "error", code: "api-unreachable" }, status: okStatus }).message).toBe("health of https://g.example.org: api-unreachable");
    expect(checkApiCredentials({ now: NOW, source, health: { kind: "error", code: "Call 0800 now" }, status: okStatus }).message).toBe("health of https://g.example.org: unexpected value");
    expect(checkApiCredentials({ now: NOW, source, health: healthy, status: { kind: "error", code: "x\nforged" } }).message).toBe("status of https://g.example.org: unexpected value");
    expect(at(source, { kind: "ok", service: "other" })).toBe("fail");
    expect(at(source, healthy, { kind: "rejected", status: 401 })).toBe("fail");
    const exp = (hours: number) => Math.floor(NOW.getTime() / 1000) + hours * 3600;
    expect(at({ ...source, accessJwtExp: exp(5) })).toBe("ok");
    expect(at({ ...source, accessJwtExp: exp(0.5) })).toBe("warn");
    expect(at({ ...source, accessJwtExp: exp(-1) })).toBe("warn");
  });

  it("version", () => {
    expect(status(checkVersion({ cli: "0.1.0", service: "0.1.0" }))).toBe("ok");
    expect(status(checkVersion({ cli: "0.1.0", service: "0.2.0" }))).toBe("warn");
    expect(status(checkVersion({ cli: "0.1.0", service: null }))).toBe("skip");
    expect(checkVersion({ cli: "0.1.0", service: "0.2.0-rc.1+build.5" }).message).toBe("CLI 0.1.0, service 0.2.0-rc.1+build.5");
    expect(checkVersion({ cli: "0.1.0", service: "1.0 see https://evil.example" }).message).toBe("CLI 0.1.0, service unexpected value");
    expect(checkVersion({ cli: "0.1.0", service: "x".repeat(65) }).message).toBe("CLI 0.1.0, service unexpected value");
  });

  it("worst status for /v1/status", () => {
    expect(worst(["ok", "skip", "warn"])).toBe("warn");
    expect(worst(["ok", "fail", "warn"])).toBe("fail");
    expect(worst([])).toBe("skip");
  });
});

describe("doctor checks: stages b and c", () => {
  const semantic = { enabled: true, model: "granite-embedding-311m-multilingual-r2", model_dir: "/m" } as const;
  const expected = { "model.onnx": "aa", "tokenizer.json": "bb" };

  it("stage-b-model", () => {
    const files = [{ name: "model.onnx", sha256: "aa" }, { name: "tokenizer.json", sha256: "bb" }];
    expect(status(checkStageBModel({ semantic, files, expected }))).toBe("ok");
    expect(status(checkStageBModel({ semantic: { ...semantic, enabled: false }, files: null, expected }))).toBe("skip");
    expect(status(checkStageBModel({ semantic, files: null, expected }))).toBe("fail");
    expect(status(checkStageBModel({ semantic, files: [{ name: "model.onnx", sha256: "zz" }, { name: "tokenizer.json", sha256: "bb" }], expected }))).toBe("fail");
    expect(status(checkStageBModel({ semantic, files: [{ name: "model.onnx", sha256: "aa" }], expected }))).toBe("fail");
  });

  it("stage-c-budget", () => {
    const reranker = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1 } as const;
    const scopes = [{ name: "acme", providers_allowed: ["typesafe"], reranker: true }, { name: "beta", providers_allowed: [], reranker: false }];
    expect(status(checkStageCBudget({ reranker, scopes, spentUsd: 1, grantsUsd: [], agentsUsd: 0 }))).toBe("ok");
    expect(status(checkStageCBudget({ reranker: { ...reranker, enabled: false }, scopes, spentUsd: 1, grantsUsd: [], agentsUsd: 0 }))).toBe("skip");
    expect(status(checkStageCBudget({ reranker, scopes: [{ name: "acme", providers_allowed: [], reranker: true }], spentUsd: 1, grantsUsd: [], agentsUsd: 0 }))).toBe("fail");
    expect(status(checkStageCBudget({ reranker, scopes: [{ ...scopes[0], reranker: false }], spentUsd: 1, grantsUsd: [], agentsUsd: 0 } as Parameters<typeof checkStageCBudget>[0]))).toBe("warn");
    expect(status(checkStageCBudget({ reranker, scopes, spentUsd: 4, grantsUsd: [], agentsUsd: 0 }))).toBe("warn");
    expect(status(checkStageCBudget({ reranker, scopes, spentUsd: null, grantsUsd: [], agentsUsd: 0 }))).toBe("skip");
    expect(status(checkStageCBudget({ reranker, scopes, spentUsd: 0.79, grantsUsd: [{ grant_id: "service:1", usd: 0.79 }], agentsUsd: 0 }))).toBe("ok");
    const near = checkStageCBudget({ reranker, scopes, spentUsd: 1.2, grantsUsd: [{ grant_id: "service:1", usd: 1 }, { grant_id: "service:2", usd: 0.2 }], agentsUsd: 0 });
    expect(near).toMatchObject({ status: "warn" });
    expect(near.message).toContain("service:1: 1.00 of 1.00 USD");
    expect(near.message).not.toContain("service:2");
    expect(near.remedy).toContain("monthly_cap_usd_per_grant");
  });

  it("stage-c-budget warns once the agent grants together reach their cap, with sum and cap only (D435)", () => {
    const reranker = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1 } as const;
    const scopes = [{ name: "acme", providers_allowed: ["typesafe"], reranker: true }];
    const grantsUsd = [{ grant_id: "agent:3", usd: 0.5 }, { grant_id: "agent:4", usd: 0.5 }];
    const reached = checkStageCBudget({ reranker, scopes, spentUsd: 1.2, grantsUsd, agentsUsd: 1 });
    expect(reached).toMatchObject({ status: "warn" });
    expect(reached.message).toContain("agent grants spent 1.00 of 1.00 USD together");
    expect(reached.message).not.toContain("agent:");
    expect(reached.remedy).toContain("monthly_cap_usd_agents");
    expect(reached.remedy).toContain("reduce the searches of agent grants");
    expect(checkStageCBudget({ reranker, scopes, spentUsd: 1.2, grantsUsd, agentsUsd: 0.99 })).toMatchObject({ status: "ok" });
    // a service from before D435 reports no agents' sum: nothing to say about it
    expect(checkStageCBudget({ reranker, scopes, spentUsd: 1.2, grantsUsd, agentsUsd: null })).toMatchObject({ status: "ok" });
  });

  it("stage-c-budget: an agents' cap of 0 switches stage c off for agents on purpose, a note and no warning (D435)", () => {
    const reranker = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 0 } as const;
    const scopes = [{ name: "acme", providers_allowed: ["typesafe"], reranker: true }];
    const off = checkStageCBudget({ reranker, scopes, spentUsd: 0, grantsUsd: [], agentsUsd: 0 });
    expect(off).toMatchObject({ status: "ok" });
    expect(off.message).toContain("stage c is off for agent grants (monthly_cap_usd_agents is 0)");
    // a grant near its own cap still warns, and the note on the agents stays beside it
    const near = checkStageCBudget({ reranker, scopes, spentUsd: 1, grantsUsd: [{ grant_id: "person:1", usd: 0.9 }], agentsUsd: 0 });
    expect(near).toMatchObject({ status: "warn" });
    expect(near.message).toContain("person:1: 0.90 of 1.00 USD");
    expect(near.message).toContain("stage c is off for agent grants");
    expect(near.remedy).toContain("monthly_cap_usd_per_grant");
    expect(near.remedy).not.toContain("monthly_cap_usd_agents");
  });

  it("stage-c-budget names the agents' cap reached and a grant near its own cap together (D435)", () => {
    const reranker = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1 } as const;
    const scopes = [{ name: "acme", providers_allowed: ["typesafe"], reranker: true }];
    const both = checkStageCBudget({ reranker, scopes, spentUsd: 2, grantsUsd: [{ grant_id: "person:1", usd: 0.9 }, { grant_id: "agent:3", usd: 0.6 }], agentsUsd: 1.1 });
    expect(both).toMatchObject({ status: "warn" });
    expect(both.message).toContain("agent grants spent 1.10 of 1.00 USD together");
    expect(both.message).toContain("near the cap per grant: person:1: 0.90 of 1.00 USD");
    expect(both.message).not.toContain("agent:3");
    expect(both.remedy).toContain("monthly_cap_usd_agents");
    expect(both.remedy).toContain("monthly_cap_usd_per_grant");
  });
});
