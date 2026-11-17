import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { requireReporterTools } from "../support/reporter-tools.js";

/**
 * The journal service of 4f-2b-1 (`deploy/pam/groundnote-root-watch`, architecture.md §16.16 "Cut of 4f-2b" and
 * "As built, 4f-2b-1") with `--fixture <dir>`: `bin/` is its whole PATH, real tools beside stubs for `journalctl` (replays
 * `journal.jsonl`, takes `--after-cursor`, ends at the last line instead of following), `curl` (records), `logger`
 * (appends the canary to the journal), `systemd-analyze` and `getent`; `/proc`, the trusted programs and every state
 * under the fixture. Every value is invented; never as root, Linux and bash 5 only (GNU stat for the ctime).
 */

const SCRIPT = join(import.meta.dirname, "../../deploy/pam/groundnote-root-watch");
const TOOLS = ["jq", "head", "find", "mkdir", "chmod", "mv", "mktemp", "sync", "realpath", "getconf", "stat", "sleep", "od", "tr", "cut", "id", "uname", "cat", "grep"];
const SEQ_ID = "5eed5eed5eed5eed5eed5eed5eed5eed";
const BOOT = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const MACHINE = "1234567890abcdef1234567890abcdef";
const FAIL_TOKEN = "invented-fail-token";
const BEAT_TOKEN = "invented-beat-token";
const SESSION_KEYS = ["v", "kind", "host", "account", "from_account", "service", "source", "key", "at", "via"];
const GAP_KEYS = ["v", "kind", "host", "reason", "from", "to", "count", "at"];
const FP = "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg";
const BOOT_EPOCH = Math.floor(Date.now() / 1000) - 5000;
const TICKS = 100;

function toolPath(tool: string): string | null {
  for (const dir of ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin"]) if (existsSync(join(dir, tool))) return join(dir, tool);
  return null;
}

function skipReason(): string | null {
  if (process.platform !== "linux") return "needs Linux (GNU stat, /proc)";
  if (process.getuid?.() === 0) return "never runs as root";
  const missing = TOOLS.filter((tool) => toolPath(tool) === null);
  if (missing.length > 0) return `misses ${missing.join(", ")}`;
  const bash = spawnSync("/bin/bash", ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" });
  if (Number.parseInt(bash.stdout, 10) < 5) return "needs bash 5";
  return null;
}
const SKIP = requireReporterTools(process.env, skipReason());

const hex = (n: number): string => n.toString(16);
const cursorOf = (i: number, us: number, seq = SEQ_ID): string => `s=${seq};i=${hex(i)};b=${BOOT};m=${hex(i)};t=${hex(us)};x=${hex(i * 7)}`;

const CURL = `#!/bin/bash
dir=\${0%/bin/curl}
mkdir -p "$dir/sent"
n=1
while [ -e "$dir/sent/$n.argv" ]; do n=$((n + 1)); done
printf '%s\\n' "$@" > "$dir/sent/$n.argv"
method=GET
while [ "$#" -gt 0 ]; do
  case $1 in
    -K) cat "$2" > "$dir/sent/$n.config"; shift ;;
    --data-binary) method=POST; cat > "$dir/sent/$n.body"; shift ;;
  esac
  shift
done
printf '%s' "$method" > "$dir/sent/$n.method"
exit "$(cat "$dir/curl-exit" 2>/dev/null || echo 0)"
`;
const JOURNALCTL = `#!/bin/bash
dir=\${0%/bin/journalctl}
printf '%s\\n' "$*" >> "$dir/journalctl-args"
after=''
for a in "$@"; do case $a in --after-cursor=*) after=\${a#*=} ;; esac; done
started=0
[ -n "$after" ] || started=1
while IFS= read -r line; do
  if [ "$started" = 1 ]; then printf '%s\\n' "$line"; continue; fi
  case $line in *"\\"__CURSOR\\":\\"$after\\""*) started=1 ;; esac
done < "$dir/journal.jsonl"
`;
const LOGGER = `#!/bin/bash
dir=\${0%/bin/logger}
if [ "$1" = -p ] && [ "\${6%% *}" = canary ] && [ ! -e "$dir/canary-lost" ]; then
  n=$(( $(grep -c '' "$dir/journal.jsonl") + 1 ))
  us=$(( $(cat "$dir/now-us") + n ))
  printf '{"__CURSOR":"s=${SEQ_ID};i=%x;b=${BOOT};m=%x;t=%x;x=1","__REALTIME_TIMESTAMP":"%s","_TRANSPORT":"syslog","_EXE":"/usr/bin/logger","_PID":"77","_BOOT_ID":"${BOOT}","_SYSTEMD_UNIT":"groundnote-root-watch.service","SYSLOG_IDENTIFIER":"groundnote-root-watch","MESSAGE":"%s"}\\n' "$((n + 1000))" "$n" "$us" "$us" "$6" >> "$dir/journal.jsonl"
else
  printf '%s\\n' "$*" >> "$dir/logged"
fi
`;
const ANALYZE = `#!/bin/bash
dir=\${0%/bin/systemd-analyze}
[ "$1 $2" = "cat-config systemd/journald.conf" ] && cat "$dir/journald.conf"
`;
const GETENT = `#!/bin/bash
dir=\${0%/bin/getent}
grep "^$3:" "$dir/passwd"
`;

interface Entry {
  i: number;
  us?: number;
  transport?: string;
  exe?: string | null;
  pid?: number;
  unit?: string;
  mid?: string;
  ident?: string;
  message: string;
  seq?: string;
}

interface Sent {
  method: string;
  body: Record<string, unknown> | null;
  argv: string;
  config: string;
}

const nowUs = (): number => Date.now() * 1000;

function line(entry: Entry): string {
  const us = entry.us ?? nowUs();
  const record: Record<string, string> = {
    __CURSOR: cursorOf(entry.i, us, entry.seq),
    __REALTIME_TIMESTAMP: String(us),
    _TRANSPORT: entry.transport ?? "syslog",
    _PID: String(entry.pid ?? 5000 + entry.i),
    _BOOT_ID: BOOT,
    SYSLOG_FACILITY: "10",
    MESSAGE: entry.message,
  };
  if (entry.exe !== null) record._EXE = entry.exe ?? "/usr/bin/sudo";
  if (entry.unit !== undefined) record._SYSTEMD_UNIT = entry.unit;
  if (entry.mid !== undefined) record.MESSAGE_ID = entry.mid;
  if (entry.ident !== undefined) record.SYSLOG_IDENTIFIER = entry.ident;
  return JSON.stringify(record);
}

const opened = (svc: string, user = "root", uid: string | null = "0", by = "admin", byUid = 1000): string =>
  `pam_unix(${svc}:session): session opened for user ${user}${uid === null ? "" : `(uid=${uid})`} by ${by}(uid=${String(byUid)})`;

interface Fixture {
  dir: string;
  append: (...entries: Entry[]) => void;
  sent: () => Sent[];
  sessions: () => Record<string, unknown>[];
  gaps: () => Record<string, unknown>[];
  status: () => Record<string, unknown>;
  cursor: () => string | null;
  lastCursor: () => string;
  args: () => string[];
  proc: (pid: number, startEpoch: number | null) => void;
}

function fixture(input: { cursor?: string | null; journald?: string; sessions?: boolean; status?: boolean; persistent?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-root-watch-"));
  for (const sub of ["bin", "credentials", "run", "state", "status", "proc/sys/kernel/random", "root/usr/bin", "root/usr/sbin", "root/usr/lib/openssh"]) mkdirSync(join(dir, sub), { recursive: true });
  for (const tool of TOOLS) symlinkSync(toolPath(tool) ?? "", join(dir, "bin", tool));
  const stubs: [string, string][] = [["curl", CURL], ["journalctl", JOURNALCTL], ["logger", LOGGER], ["systemd-analyze", ANALYZE], ["getent", GETENT]];
  for (const [name, body] of stubs) writeFileSync(join(dir, "bin", name), body, { mode: 0o755 });
  for (const exe of ["usr/bin/su", "usr/bin/sudo", "usr/bin/login", "usr/bin/pkexec", "usr/sbin/sshd-real"]) writeFileSync(join(dir, "root", exe), "");
  // sshd reached through a symlink, as realpath at start resolves it.
  symlinkSync("sshd-real", join(dir, "root", "usr", "sbin", "sshd"));
  writeFileSync(join(dir, "hostname"), "invented-host\n");
  writeFileSync(join(dir, "passwd"), "root:x:0:0::/root:/bin/bash\nadmin:x:1000:1000::/home/admin:/bin/bash\n");
  writeFileSync(join(dir, "proc", "sys", "kernel", "random", "boot_id"), "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0\n");
  writeFileSync(join(dir, "proc", "stat"), `cpu 1 2 3\nbtime ${String(BOOT_EPOCH)}\n`);
  writeFileSync(join(dir, "machine-id"), `${MACHINE}\n`);
  if (input.persistent !== false) mkdirSync(join(dir, "journal", MACHINE), { recursive: true });
  writeFileSync(join(dir, "journald.conf"), input.journald ?? "# /etc/systemd/journald.conf\n[Journal]\n#Storage=auto\n\n# /etc/systemd/journald.conf.d/groundnote-root-watch.conf\n[Journal]\nRateLimitIntervalSec=0\nSplitMode=none\n");
  writeFileSync(join(dir, "root-push.conf"), `FAIL_URL=https://deadman.invalid/${FAIL_TOKEN}/fail\n`, { mode: 0o600 });
  writeFileSync(join(dir, "root-watch.conf"), `# invented\nHEARTBEAT_URL=https://deadman.invalid/${BEAT_TOKEN}\n`, { mode: 0o600 });
  if (input.sessions === true) mkdirSync(join(dir, "sessions"), { mode: 0o755 });
  if (input.status === true) writeFileSync(join(dir, "status", "status.json"), "{}\n");
  writeFileSync(join(dir, "now-us"), String(nowUs()));
  const first = nowUs() - 60_000_000;
  writeFileSync(join(dir, "journal.jsonl"), `${line({ i: 1, us: first, message: "an invented line before", exe: "/usr/bin/cron" })}\n`);
  if (input.cursor === undefined) writeFileSync(join(dir, "state", "cursor"), `${cursorOf(1, first)}\n`);
  else if (input.cursor !== null) writeFileSync(join(dir, "state", "cursor"), input.cursor);
  const list = (sub: string): string[] => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)) : []);
  const sent = (): Sent[] =>
    list("sent")
      .filter((name) => name.endsWith(".argv"))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
      .map((name) => {
        const at = (ext: string): string => (existsSync(join(dir, "sent", name.replace(".argv", ext))) ? readFileSync(join(dir, "sent", name.replace(".argv", ext)), "utf8") : "");
        const body = at(".body");
        return { method: at(".method"), body: body === "" ? null : (JSON.parse(body) as Record<string, unknown>), argv: at(".argv"), config: at(".config") };
      });
  const proc = (pid: number, startEpoch: number | null): void => {
    mkdirSync(join(dir, "proc", String(pid)), { recursive: true });
    if (startEpoch === null) {
      rmSync(join(dir, "proc", String(pid), "stat"), { force: true });
      return;
    }
    const ticks = (startEpoch - BOOT_EPOCH) * TICKS;
    writeFileSync(join(dir, "proc", String(pid), "stat"), `${String(pid)} (sshd: x) S 1 ${Array.from({ length: 17 }, () => "0").join(" ")} ${String(ticks)} 0\n`);
  };
  return {
    dir,
    append: (...entries) => { appendFileSync(join(dir, "journal.jsonl"), entries.map((entry) => `${line(entry)}\n`).join("")); },
    sent,
    sessions: () => sent().filter((s) => s.body?.kind === "root-session").map((s) => s.body ?? {}),
    gaps: () => sent().filter((s) => s.body?.kind === "root-watch-gap").map((s) => s.body ?? {}),
    status: () => JSON.parse(readFileSync(join(dir, "status", "status.json"), "utf8")) as Record<string, unknown>,
    cursor: () => (existsSync(join(dir, "state", "cursor")) ? readFileSync(join(dir, "state", "cursor"), "utf8").trim() : null),
    lastCursor: () => (JSON.parse(readFileSync(join(dir, "journal.jsonl"), "utf8").trim().split("\n").at(-1) ?? "{}") as { __CURSOR: string }).__CURSOR,
    args: () => (existsSync(join(dir, "journalctl-args")) ? readFileSync(join(dir, "journalctl-args"), "utf8").trim().split("\n") : []),
    proc,
  };
}

/** `--check-config` as ExecStartPre= runs it, then the service; stopped by SIGTERM once `until` holds or after `ms`. */
async function run(fx: Fixture, input: { until?: () => boolean; ms?: number; credentials?: boolean } = {}): Promise<{ code: number | null; ms: number }> {
  spawnSync(SCRIPT, ["--check-config", "--fixture", fx.dir], { stdio: "ignore" });
  if (input.credentials !== false) {
    for (const name of ["root-push.conf", "root-watch.conf"]) if (existsSync(join(fx.dir, name))) writeFileSync(join(fx.dir, "credentials", name), readFileSync(join(fx.dir, name)));
  }
  const started = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn(SCRIPT, ["--fixture", fx.dir], { stdio: "ignore" });
    const timer = setInterval(() => {
      if ((input.until?.() ?? false) || Date.now() - started > (input.ms ?? 20_000)) child.kill("SIGTERM");
    }, 50);
    child.on("close", (code) => {
      clearInterval(timer);
      resolveRun({ code, ms: Date.now() - started });
    });
  });
}

const T = 40_000;

describe.skipIf(SKIP !== null)(`groundnote-root-watch --fixture${SKIP === null ? "" : ` (skipped: ${SKIP})`}`, () => {
  it("pushes every service line of the hook's list, in its Debian and RHEL form, once each and as via journal", { timeout: T }, async () => {
    const fx = fixture();
    const services: [string, string][] = [["sshd", "/usr/sbin/sshd-real"], ["sudo", "/usr/bin/sudo"], ["sudo-i", "/usr/bin/sudo"], ["su", "/usr/bin/su"], ["su-l", "/usr/bin/su"], ["login", "/usr/bin/login"], ["polkit-1", "/usr/bin/pkexec"]];
    fx.append(...services.map(([svc, exe], n) => ({ i: n + 2, exe, message: svc === "sshd" ? opened(svc, "root", "0", "", 0) : opened(svc) })));
    await run(fx);
    const pushed = fx.sessions();
    expect(pushed.map((body) => body.service)).toEqual(services.map(([svc]) => svc));
    for (const body of pushed) {
      expect(Object.keys(body)).toEqual(SESSION_KEYS);
      expect(body).toMatchObject({ v: 1, kind: "root-session", host: "invented-host", account: "root", via: "journal" });
      expect(body.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
    expect(pushed[0]).toMatchObject({ from_account: null });
    expect(pushed[1]).toMatchObject({ from_account: "admin" });
    for (const s of fx.sent()) expect(s.argv).not.toMatch(/invented-(fail|beat)-token/);
    expect(fx.sent().filter((s) => s.method === "POST").every((s) => s.config.includes(FAIL_TOKEN))).toBe(true);
    expect(fx.cursor()).toBe(fx.lastCursor());
  });

  it("pushes nothing for another account, cron, systemd-user or runuser, and takes the form without uid through getent", { timeout: T }, async () => {
    const fx = fixture();
    fx.append(
      { i: 2, message: opened("sudo", "admin", "1000") },
      { i: 3, exe: "/usr/sbin/cron", message: opened("cron") },
      { i: 4, exe: "/usr/lib/systemd/systemd", message: opened("systemd-user") },
      { i: 5, exe: "/usr/sbin/runuser", message: opened("runuser") },
      { i: 6, exe: "/usr/bin/su", message: opened("su", "admin", null) },
      { i: 7, exe: "/usr/bin/su", message: opened("su", "root", null) },
      { i: 8, exe: "/usr/bin/su", message: opened("su", "gn-invented-none", null) },
    );
    await run(fx);
    expect(fx.sessions().map((body) => body.account)).toEqual(["root", "gn-invented-none"]);
  });

  it("takes source and key of an SSH login from its Accepted line of the same PID, at most 60 s before", { timeout: T }, async () => {
    const fx = fixture();
    const now = nowUs();
    fx.append(
      { i: 2, exe: "/usr/sbin/sshd-real", pid: 900, us: now - 2_000_000, message: `Accepted publickey for root from 192.0.2.7 port 50022 ssh2: ED25519 ${FP}` },
      { i: 3, exe: "/usr/sbin/sshd-real", pid: 900, us: now, message: opened("sshd", "root", "0", "", 0) },
      { i: 4, exe: "/usr/sbin/sshd-real", pid: 901, us: now - 90_000_000, message: `Accepted password for root from 192.0.2.8 port 50023 ssh2` },
      { i: 5, exe: "/usr/sbin/sshd-real", pid: 901, us: now, message: opened("sshd", "root", "0", "", 0) },
      { i: 6, exe: "/usr/bin/logger", pid: 902, us: now, message: `Accepted publickey for root from 198.51.100.9 port 1 ssh2: ED25519 ${FP}` },
      { i: 7, exe: "/usr/sbin/sshd-real", pid: 902, us: now, message: opened("sshd", "root", "0", "", 0) },
    );
    await run(fx);
    expect(fx.sessions().map((body) => [body.source, body.key])).toEqual([["192.0.2.7", FP], [null, null], [null, null]]);
  });

  it("never takes a forged line as a session or a marker: logger, a missing _EXE and _TRANSPORT=journal give one finding forged", { timeout: T }, async () => {
    const fx = fixture({ sessions: true });
    fx.append(
      { i: 2, exe: "/usr/bin/logger", message: opened("sudo") },
      { i: 3, exe: null, message: opened("su") },
      { i: 4, transport: "journal", message: opened("sshd") },
      { i: 5, transport: "journal", mid: "a596d6fe7bfa4994828e72dfac0ffb6c", message: "Suppressed 9 messages from invented.scope" },
    );
    await run(fx);
    expect(fx.sessions()).toEqual([]);
    const gaps = fx.gaps();
    expect(gaps).toHaveLength(1);
    expect(Object.keys(gaps[0] ?? {})).toEqual(GAP_KEYS);
    expect(gaps[0]).toMatchObject({ reason: "forged", count: 4, host: "invented-host" });
    expect(readdirSync(join(fx.dir, "sessions"))).toEqual([]);
  });

  it("turns JOURNAL_DROPPED of journald into a finding dropped at once, with the count", { timeout: T }, async () => {
    const fx = fixture();
    fx.append({ i: 2, transport: "driver", exe: null, mid: "a596d6fe7bfa4994828e72dfac0ffb6c", message: "Suppressed 42 messages from session-7.scope" });
    await run(fx);
    expect(fx.gaps()).toMatchObject([{ reason: "dropped", count: 42 }]);
    expect(fx.status().findings).toMatchObject([{ reason: "dropped" }]);
  });

  describe("dedup with the hook", () => {
    const keyOf = (pid: number, startEpoch: number): string => `${BOOT}-${String(pid)}-${String((startEpoch - BOOT_EPOCH) * TICKS)}`;
    const setup = (pid: number, svc = "sshd"): { fx: Fixture; key: string } => {
      const fx = fixture({ sessions: true });
      const start = Math.floor(Date.now() / 1000) - 20;
      fx.proc(pid, start);
      fx.append({ i: 2, pid, exe: svc === "sshd" ? "/usr/sbin/sshd-real" : "/usr/bin/sudo", message: opened(svc, "root", "0", "", 0) });
      return { fx, key: keyOf(pid, start) };
    };
    const mark = (fx: Fixture, name: string, svc = "sshd"): void => { writeFileSync(join(fx.dir, "sessions", name), `service=${svc} at=1\n`, { mode: 0o644 }); };

    it("skips a session whose K.sent the hook wrote after its K.hook, while the session opened", { timeout: T }, async () => {
      const { fx, key } = setup(4100);
      mark(fx, `${key}.hook`);
      mark(fx, `${key}.sent`);
      await run(fx);
      expect(fx.sessions()).toEqual([]);
      expect(fx.cursor()).toBe(fx.lastCursor());
    });

    it("pushes after 1 s without a marker and writes none itself (the directory is root's alone)", { timeout: T }, async () => {
      const { fx } = setup(4101);
      const { ms } = await run(fx);
      expect(fx.sessions()).toHaveLength(1);
      expect(ms).toBeGreaterThanOrEqual(1000);
      expect(readdirSync(join(fx.dir, "sessions"))).toEqual([]);
    });

    it("waits for K.sent until 3.5 s after K.hook, then pushes", { timeout: T }, async () => {
      const { fx, key } = setup(4102);
      mark(fx, `${key}.hook`);
      const { ms } = await run(fx);
      expect(fx.sessions()).toHaveLength(1);
      expect(ms).toBeGreaterThanOrEqual(2500);
    });

    it("pushes at once when the claim is removed while it waits", { timeout: T }, async () => {
      const { fx, key } = setup(4103);
      mark(fx, `${key}.hook`);
      setTimeout(() => { rmSync(join(fx.dir, "sessions", `${key}.hook`)); }, 300);
      await run(fx, { until: () => fx.sessions().length > 0 });
      expect(fx.sessions()).toHaveLength(1);
    });

    it.each([
      ["the process is gone", (fx: Fixture, key: string) => { fx.proc(4104, null); mark(fx, `${key}.hook`); mark(fx, `${key}.sent`); }],
      ["the process started after the entry", (fx: Fixture) => { fx.proc(4104, Math.floor(Date.now() / 1000) + 30); }],
      ["K.sent names another service", (fx: Fixture, key: string) => { mark(fx, `${key}.hook`); mark(fx, `${key}.sent`, "su"); }],
      ["K.sent stands without K.hook (R12)", (fx: Fixture, key: string) => { mark(fx, `${key}.sent`); }],
      ["K.sent is a symlink", (fx: Fixture, key: string) => { mark(fx, `${key}.hook`); mark(fx, "elsewhere"); symlinkSync("elsewhere", join(fx.dir, "sessions", `${key}.sent`)); }],
      ["K.sent is a FIFO", (fx: Fixture, key: string) => { mark(fx, `${key}.hook`); spawnSync("mkfifo", [join(fx.dir, "sessions", `${key}.sent`)]); }],
      ["the directory is open to the group", (fx: Fixture, key: string) => { mark(fx, `${key}.hook`); mark(fx, `${key}.sent`); chmodSync(join(fx.dir, "sessions"), 0o775); }],
    ])("pushes when %s", { timeout: T }, async (_, arrange) => {
      const { fx, key } = setup(4104);
      arrange(fx, key);
      await run(fx);
      expect(fx.sessions()).toHaveLength(1);
    });

    it("pushes when K.sent came later than 5 s after the session line, as one a new root writes (R12)", { timeout: T }, async () => {
      const fx = fixture({ sessions: true });
      const start = Math.floor(Date.now() / 1000) - 60;
      fx.proc(4105, start);
      fx.append({ i: 2, pid: 4105, exe: "/usr/sbin/sshd-real", us: nowUs() - 20_000_000, message: opened("sshd", "root", "0", "", 0) });
      const key = keyOf(4105, start);
      mark(fx, `${key}.hook`);
      mark(fx, `${key}.sent`);
      // The mtime set back as `touch -d` would: the ctime still says when the file was written.
      spawnSync("touch", ["-d", "@" + String(Math.floor(Date.now() / 1000) - 19), join(fx.dir, "sessions", `${key}.sent`), join(fx.dir, "sessions", `${key}.hook`)]);
      await run(fx);
      expect(fx.sessions()).toHaveLength(1);
    });
  });

  describe("cursor", () => {
    it("continues at the cursor after a restart, without a gap or a duplicate, and writes it atomically", { timeout: T }, async () => {
      const fx = fixture();
      fx.append({ i: 2, message: opened("sudo") });
      await run(fx);
      fx.append({ i: 3, exe: "/usr/bin/su", message: opened("su") });
      await run(fx);
      expect(fx.sessions().map((body) => body.service)).toEqual(["sudo", "su"]);
      expect(fx.gaps()).toEqual([]);
      const follows = fx.args().filter((a) => a.includes("--follow"));
      expect(follows).toHaveLength(2);
      expect(follows[1]).toContain("--after-cursor=s=");
      expect(follows[1]).not.toMatch(/ -b /);
      expect(readdirSync(join(fx.dir, "state"))).toEqual(["cursor"]);
    });

    it.each([
      ["first-start", { cursor: null }, undefined],
      ["cursor-missing", { cursor: null, status: true }, undefined],
      ["cursor-invalid", { cursor: "s=zz;i=1\n" }, undefined],
      ["journal-reset", { cursor: `${cursorOf(1, 1, "abcabcabcabcabcabcabcabcabcabcab")}\n` }, undefined],
      ["rotated", { cursor: `${cursorOf(1, 1)}\n` }, 3],
    ])("reports %s and reads the whole boot", { timeout: T }, async (reason, input, count) => {
      const fx = fixture(input);
      if (reason === "rotated") writeFileSync(join(fx.dir, "journal.jsonl"), `${line({ i: 5, message: "oldest left" })}\n`);
      fx.append({ i: 6, message: opened("sudo") });
      await run(fx);
      const gaps = fx.gaps();
      expect(gaps[0]).toMatchObject({ reason, kind: "root-watch-gap" });
      if (count !== undefined) expect(gaps[0]).toMatchObject({ count });
      expect(fx.args().find((a) => a.includes("--follow"))).toMatch(/ -b /);
      expect(fx.sessions()).toHaveLength(1);
    });

    it("holds cursor and order while the push fails, then sends in order", { timeout: T }, async () => {
      const fx = fixture();
      const before = fx.cursor();
      fx.append({ i: 2, message: opened("sudo") }, { i: 3, exe: "/usr/bin/su", message: opened("su") });
      writeFileSync(join(fx.dir, "curl-exit"), "7");
      await run(fx, { ms: 2500 });
      expect(fx.cursor()).toBe(before);
      expect(fx.status().state).toBe("push-failing");
      expect(fx.status().pending_since).not.toBeNull();
      writeFileSync(join(fx.dir, "curl-exit"), "0");
      const tried = fx.sent().length;
      await run(fx);
      expect(fx.sent().slice(tried).filter((s) => s.body?.kind === "root-session").map((s) => s.body?.service)).toEqual(["sudo", "su"]);
      expect(fx.cursor()).toBe(fx.lastCursor());
    });
  });

  describe("visibility", () => {
    it("pings the heartbeat once the canary came back, and writes status.json 0644 without a secret", { timeout: T }, async () => {
      const fx = fixture();
      await run(fx);
      const pings = fx.sent().filter((s) => s.method === "GET");
      expect(pings).toHaveLength(1);
      expect(pings[0]?.config).toContain(BEAT_TOKEN);
      expect(pings[0]?.argv).not.toContain(BEAT_TOKEN);
      const status = fx.status();
      expect(Object.keys(status)).toEqual(["v", "at", "state", "storage", "canary_at", "heartbeat_at", "pending_since", "findings"]);
      expect(status).toMatchObject({ v: 1, storage: "persistent", pending_since: null, findings: [] });
      expect(status.canary_at).not.toBeNull();
      expect(status.heartbeat_at).not.toBeNull();
      expect(statSync(join(fx.dir, "status", "status.json")).mode & 0o777).toBe(0o644);
      expect(readFileSync(join(fx.dir, "status", "status.json"), "utf8")).not.toMatch(/invented-(fail|beat)-token/);
    });

    it("withholds the ping and reports canary-missing when the canary does not come back", { timeout: T }, async () => {
      const fx = fixture({ persistent: false });
      writeFileSync(join(fx.dir, "canary-lost"), "");
      await run(fx);
      expect(fx.sent().filter((s) => s.method === "GET")).toEqual([]);
      expect(fx.gaps()).toMatchObject([{ reason: "canary-missing" }]);
      expect(fx.status()).toMatchObject({ storage: "volatile", canary_at: null, heartbeat_at: null });
    });

    it("refuses a configuration open to the group: config-refused, no push and no ping", { timeout: T }, async () => {
      const fx = fixture();
      chmodSync(join(fx.dir, "root-watch.conf"), 0o640);
      fx.append({ i: 2, message: opened("sudo") });
      await run(fx, { until: () => existsSync(join(fx.dir, "status", "status.json")) && fx.status().state === "config-refused", ms: 5000 });
      expect(fx.status().state).toBe("config-refused");
      expect(fx.sent().filter((s) => s.method === "GET")).toEqual([]);
      expect(readFileSync(join(fx.dir, "run", "config-verdict"), "utf8")).toBe("FAIL_URL=ok\nHEARTBEAT_URL=refused\n");
    });

    it.each([
      ["without the drop-in", "# /etc/systemd/journald.conf\n[Journal]\n#RateLimitIntervalSec=30s\n", ["journald-ratelimit", "journald-split"]],
      ["with the rate limit on", "[Journal]\nRateLimitIntervalSec=30s\nSplitMode=none\n", ["journald-ratelimit"]],
      ["with SplitMode=uid", "[Journal]\nRateLimitIntervalSec=0\nSplitMode=uid\n", ["journald-split"]],
      ["with a drop-in another drop-in overrides", "[Journal]\nRateLimitIntervalSec=0\nSplitMode=none\n[Journal]\nRateLimitIntervalSec=10s\n", ["journald-ratelimit"]],
    ])("reports journald %s as a finding and withholds the ping", { timeout: T }, async (_, journald, reasons) => {
      const fx = fixture({ journald });
      await run(fx);
      expect(fx.gaps().map((body) => body.reason)).toEqual(reasons);
      expect(fx.sent().filter((s) => s.method === "GET")).toEqual([]);
      expect(fx.status().findings).toMatchObject(reasons.map((reason) => ({ reason })));
    });

    it("takes RateLimitBurst=0 as the rate limit off", { timeout: T }, async () => {
      const fx = fixture({ journald: "[Journal]\nRateLimitBurst=0\nSplitMode=none\n" });
      await run(fx);
      expect(fx.gaps()).toEqual([]);
      expect(fx.sent().filter((s) => s.method === "GET")).toHaveLength(1);
    });
  });
});
