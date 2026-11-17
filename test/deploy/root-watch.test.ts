import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { requireReporterTools } from "../support/reporter-tools.js";

/**
 * The journal service of 4f-2b-1 (`deploy/pam/groundnote-root-watch`, architecture.md §16.16 "Cut of 4f-2b" and
 * "As built, 4f-2b-1") with `--fixture <dir>`: `bin/` is its whole PATH, real tools beside stubs for `journalctl` (replays
 * `journal.jsonl`, takes `--after-cursor`, ends at the last line instead of following unless told to hold), `curl` (records), `logger`
 * (appends the canary to the journal), `systemd-analyze` and `getent`; `/proc`, the trusted programs and every state
 * under the fixture. Every value is invented; never as root, Linux and bash 5 only.
 */

const SCRIPT = join(import.meta.dirname, "../../deploy/pam/groundnote-root-watch");
const TOOLS = ["jq", "head", "find", "mkdir", "chmod", "mv", "mktemp", "sync", "realpath", "sleep", "od", "tr", "cut", "id", "uname", "cat", "grep"];
const SEQ_ID = "5eed5eed5eed5eed5eed5eed5eed5eed";
const BOOT = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const MACHINE = "1234567890abcdef1234567890abcdef";
const FAIL_TOKEN = "invented-fail-token";
const BEAT_TOKEN = "invented-beat-token";
const SESSION_KEYS = ["v", "kind", "host", "account", "from_account", "from_uid", "service", "source", "key", "at", "via"];
const GAP_KEYS = ["v", "kind", "host", "reason", "from", "to", "count", "at"];
const FP = "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg";

function toolPath(tool: string): string | null {
  for (const dir of ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin"]) if (existsSync(join(dir, tool))) return join(dir, tool);
  return null;
}

function skipReason(): string | null {
  if (process.platform !== "linux") return "needs Linux";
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
[ "$method" = POST ] && [ -e "$dir/curl-post-exit" ] && exit "$(cat "$dir/curl-post-exit")"
exit "$(cat "$dir/curl-exit" 2>/dev/null || echo 0)"
`;
const JOURNALCTL = `#!/bin/bash
dir=\${0%/bin/journalctl}
printf '%s\\n' "$*" >> "$dir/journalctl-args"
after=''
for a in "$@"; do case $a in --after-cursor=*) after=\${a#*=} ;; esac; done
follow=0
case " $* " in *" --follow "*) follow=1 ;; esac
[ "$follow" = 1 ] || [ ! -e "$dir/no-oldest" ] || exit 0
started=0
[ -n "$after" ] || started=1
while IFS= read -r line; do
  if [ "$started" = 1 ]; then
    case $line in *'"SYSLOG_IDENTIFIER":"PAUSE"'*) sleep 1.5 ;; esac
    printf '%s\\n' "$line"
    continue
  fi
  case $line in *"\\"__CURSOR\\":\\"$after\\""*) started=1 ;; esac
done < "$dir/journal.jsonl"
[ "$follow" = 0 ] || [ ! -e "$dir/hold" ] || sleep "$(cat "$dir/hold")"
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
/** jq as the reader runs it, its output line that holds SPLIT-HERE written in two parts 3 s apart (S15). */
const splitJq = (real: string): string => `#!/bin/bash
[ "$1" = --unbuffered ] || exec ${real} "$@"
${real} "$@" | while IFS= read -r line; do
  case $line in
    *SPLIT-HERE*) printf '%s' "\${line%%SPLIT-HERE*}"; sleep 3; printf 'SPLIT-HERE%s\\n' "\${line#*SPLIT-HERE}" ;;
    *) printf '%s\\n' "$line" ;;
  esac
done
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
  uid?: string;
  cursor?: string;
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
    __CURSOR: entry.cursor ?? cursorOf(entry.i, us, entry.seq),
    __REALTIME_TIMESTAMP: String(us),
    _TRANSPORT: entry.transport ?? "syslog",
    _PID: String(entry.pid ?? 5000 + entry.i),
    _BOOT_ID: BOOT,
    SYSLOG_FACILITY: "10",
    // pam_unix writes `by …(uid=getuid())` and the kernel passes the same uid, so by default _UID is that uid.
    _UID: entry.uid ?? (/\(uid=(\d+)\)$/.exec(entry.message)?.[1] ?? "0"),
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
  pushed: () => Record<string, unknown>[];
  gaps: () => Record<string, unknown>[];
  restarts: () => Record<string, unknown>[];
  status: () => Record<string, unknown>;
  cursor: () => string | null;
  lastCursor: () => string;
  args: () => string[];
}

function fixture(input: { cursor?: string | null; journald?: string; status?: boolean; persistent?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-root-watch-"));
  for (const sub of ["bin", "credentials", "check", "state", "status", "root/usr/bin", "root/usr/sbin", "root/usr/lib/openssh"]) mkdirSync(join(dir, sub), { recursive: true });
  for (const tool of TOOLS) symlinkSync(toolPath(tool) ?? "", join(dir, "bin", tool));
  const stubs: [string, string][] = [["curl", CURL], ["journalctl", JOURNALCTL], ["logger", LOGGER], ["systemd-analyze", ANALYZE], ["getent", GETENT]];
  for (const [name, body] of stubs) writeFileSync(join(dir, "bin", name), body, { mode: 0o755 });
  for (const exe of ["usr/bin/su", "usr/bin/sudo", "usr/bin/login", "usr/bin/pkexec", "usr/sbin/sshd-real"]) writeFileSync(join(dir, "root", exe), "");
  // sshd reached through a symlink, as realpath at start resolves it.
  symlinkSync("sshd-real", join(dir, "root", "usr", "sbin", "sshd"));
  writeFileSync(join(dir, "hostname"), "invented-host\n");
  writeFileSync(join(dir, "passwd"), "root:x:0:0::/root:/bin/bash\nadmin:x:1000:1000::/home/admin:/bin/bash\n");
  writeFileSync(join(dir, "machine-id"), `${MACHINE}\n`);
  if (input.persistent !== false) mkdirSync(join(dir, "journal", MACHINE), { recursive: true });
  writeFileSync(join(dir, "journald.conf"), input.journald ?? "# /etc/systemd/journald.conf\n[Journal]\n#Storage=auto\n\n# /etc/systemd/journald.conf.d/groundnote-root-watch.conf\n[Journal]\nRateLimitIntervalSec=0\nSplitMode=none\n");
  writeFileSync(join(dir, "root-push.conf"), `FAIL_URL=https://deadman.invalid/${FAIL_TOKEN}/fail\n`, { mode: 0o600 });
  writeFileSync(join(dir, "root-watch.conf"), `# invented\nHEARTBEAT_URL=https://deadman.invalid/${BEAT_TOKEN}\n`, { mode: 0o600 });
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
  return {
    dir,
    append: (...entries) => { appendFileSync(join(dir, "journal.jsonl"), entries.map((entry) => `${line(entry)}\n`).join("")); },
    sent,
    pushed: () => sent().filter((s) => s.body?.kind === "root-session").map((s) => s.body ?? {}),
    gaps: () => sent().filter((s) => s.body?.kind === "root-watch-gap" && s.body.reason !== "restart").map((s) => s.body ?? {}),
    restarts: () => sent().filter((s) => s.body?.kind === "root-watch-gap" && s.body.reason === "restart").map((s) => s.body ?? {}),
    status: () => JSON.parse(readFileSync(join(dir, "status", "status.json"), "utf8")) as Record<string, unknown>,
    cursor: () => (existsSync(join(dir, "state", "cursor")) ? readFileSync(join(dir, "state", "cursor"), "utf8").trim() : null),
    lastCursor: () => (JSON.parse(readFileSync(join(dir, "journal.jsonl"), "utf8").trim().split("\n").at(-1) ?? "{}") as { __CURSOR: string }).__CURSOR,
    args: () => (existsSync(join(dir, "journalctl-args")) ? readFileSync(join(dir, "journalctl-args"), "utf8").trim().split("\n") : []),
  };
}

/** `--check-config` as ExecStartPre= runs it, then the service; stopped by SIGTERM once `until` holds or after `ms`. */
async function run(fx: Fixture, input: { until?: () => boolean; ms?: number; credentials?: boolean; args?: string[]; signal?: NodeJS.Signals } = {}): Promise<{ code: number | null; ms: number }> {
  spawnSync(SCRIPT, ["--check-config", "--fixture", fx.dir], { stdio: "ignore" });
  if (input.credentials !== false) {
    for (const name of ["root-push.conf", "root-watch.conf"]) if (existsSync(join(fx.dir, name))) writeFileSync(join(fx.dir, "credentials", name), readFileSync(join(fx.dir, name)));
  }
  const started = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn(SCRIPT, ["--fixture", fx.dir, ...(input.args ?? [])], { stdio: "ignore" });
    // The signal goes once, as systemd sends it; the service then has its own bounded drain.
    let signalled = false;
    const timer = setInterval(() => {
      if (signalled) return;
      if ((input.until?.() ?? false) || Date.now() - started > (input.ms ?? 20_000)) {
        signalled = true;
        child.kill(input.signal ?? "SIGTERM");
      }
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
    fx.append(...services.map(([svc, exe], n) => ({ i: n + 2, exe, message: svc === "sshd" || svc === "login" ? opened(svc, "root", "0", "", 0) : opened(svc) })));
    await run(fx);
    const pushed = fx.pushed();
    expect(pushed.map((body) => body.service)).toEqual(services.map(([svc]) => svc));
    for (const body of pushed) {
      expect(Object.keys(body)).toEqual(SESSION_KEYS);
      expect(body).toMatchObject({ v: 1, kind: "root-session", host: "invented-host", account: "root", via: "journal" });
      expect(body.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
    expect(pushed[0]).toMatchObject({ from_account: null, from_uid: 0 });
    expect(pushed[1]).toMatchObject({ from_account: "admin", from_uid: 1000 });
    expect(pushed[5]).toMatchObject({ from_account: null, service: "login" });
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
    expect(fx.pushed().map((body) => body.account)).toEqual(["root", "gn-invented-none"]);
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
    expect(fx.pushed().map((body) => [body.source, body.key])).toEqual([["192.0.2.7", FP], [null, null], [null, null]]);
  });

  it("never takes a forged line as a session: logger and _TRANSPORT=journal give one finding forged, a missing _EXE of su one finding unverified", { timeout: T }, async () => {
    const fx = fixture();
    fx.append(
      { i: 2, exe: "/usr/bin/logger", message: opened("sudo") },
      { i: 3, exe: null, message: opened("su") },
      { i: 4, transport: "journal", message: opened("sshd") },
      { i: 5, transport: "journal", mid: "a596d6fe7bfa4994828e72dfac0ffb6c", message: "Suppressed 9 messages from invented.scope" },
    );
    await run(fx);
    expect(fx.pushed()).toEqual([]);
    const gaps = fx.gaps();
    expect(gaps).toHaveLength(2);
    expect(Object.keys(gaps[0] ?? {})).toEqual([...GAP_KEYS, "pairs", "more"]);
    expect(gaps).toMatchObject([
      { reason: "forged", count: 3, host: "invented-host", pairs: [{ service: "sudo", from_account: "admin", from_uid: 1000 }, { service: "sshd", from_account: "admin", from_uid: 1000 }], more: 0 },
      { reason: "unverified", count: 1, pairs: [{ service: "su", from_account: "admin", from_uid: 1000 }], more: 0 },
    ]);
  });

  it("binds a line to the program of its PAM service and to uid 0 where that program writes as root (S13)", { timeout: T }, async () => {
    const fx = fixture();
    fx.append(
      { i: 2, exe: "/usr/bin/sudo", message: opened("sudo") },
      { i: 3, exe: "/usr/bin/su", message: opened("sudo") },
      { i: 4, exe: "/usr/sbin/sshd-real", uid: "1000", message: opened("sshd", "root", "0", "", 0) },
      { i: 5, exe: "/usr/bin/sudo", message: opened("su") },
      { i: 6, exe: "/usr/bin/su", message: opened("su") },
      { i: 7, exe: "/usr/bin/pkexec", message: opened("polkit-1") },
      { i: 8, exe: "/usr/bin/login", uid: "1000", message: opened("login", "root", "0", "", 0) },
      // A borrowed _EXE of sudo with a uid other than the one after `by`.
      { i: 9, exe: "/usr/bin/sudo", uid: "1001", message: opened("sudo") },
    );
    await run(fx);
    expect(fx.pushed().map((body) => body.service)).toEqual(["sudo", "su", "polkit-1"]);
    expect(fx.gaps()).toMatchObject([{ reason: "forged", count: 5 }]);
  });

  it("takes sshd, login and run0 without _EXE on _UID=0, and bundles sudo and su without _EXE as unverified, never as forged", { timeout: T }, async () => {
    const fx = fixture();
    fx.append(
      { i: 2, exe: null, message: opened("sshd", "root", "0", "", 0) },
      { i: 3, exe: null, message: opened("login", "root", "0", "", 0) },
      { i: 4, exe: null, uid: "1000", message: opened("login", "root", "0", "", 0) },
      { i: 5, exe: null, message: opened("sudo") },
      { i: 6, exe: null, message: opened("su") },
    );
    await run(fx);
    expect(fx.pushed().map((body) => body.service)).toEqual(["sshd", "login"]);
    expect(fx.gaps()).toMatchObject([{ reason: "forged", count: 1 }, { reason: "unverified", count: 2 }]);
  });

  // 1000 lines take bash a few seconds, under full load more than the 20 s of other runs, so the run may last 180 s.
  it("names the accounts of a bundle, so a flood of one account hides no line of another, at most 10 and the rest counted", { timeout: T }, async () => {
    const fx = fixture();
    fx.append(...Array.from({ length: 5 }, (_, n) => ({ i: n + 2, exe: null, message: opened("sudo", "root", "0", "admin", 1000) })));
    fx.append({ i: 7, exe: null, message: opened("sudo", "root", "0", "other", 1001) });
    fx.append(...Array.from({ length: 11 }, (_, n) => ({ i: n + 8, exe: "/usr/bin/logger", message: opened("su", "root", "0", `acct${String(n)}`, 2000 + n) })));
    // Two more lines of the eleventh account and one of the first: `more` counts the lines of accounts not named.
    fx.append(
      { i: 19, exe: "/usr/bin/logger", message: opened("su", "root", "0", "acct10", 2010) },
      { i: 20, exe: "/usr/bin/logger", message: opened("su", "root", "0", "acct10", 2010) },
      { i: 21, exe: "/usr/bin/logger", message: opened("su", "root", "0", "acct0", 2000) },
      // S23: a line without _EXE whose _UID is not the uid after `by` fills no foreign pair into `unverified`.
      { i: 22, exe: null, uid: "1000", message: opened("sudo", "root", "0", "victim", 1002) },
    );
    await run(fx);
    const [forged, unverified] = fx.gaps();
    expect(unverified).toMatchObject({ reason: "unverified", count: 6, more: 0, pairs: [{ service: "sudo", from_account: "admin", from_uid: 1000 }, { service: "sudo", from_account: "other", from_uid: 1001 }] });
    // The 11th account's three lines and the forged line of S23 (the victim's pair) are the lines of pairs not named.
    expect(forged).toMatchObject({ reason: "forged", count: 15, more: 4 });
    expect(JSON.stringify(unverified)).not.toContain("victim");
    expect(forged?.pairs).toHaveLength(10);
  });

  it("takes from_uid only as a plain decimal of at most 10 digits (S22)", { timeout: T }, async () => {
    const fx = fixture();
    const by = (uid: string): string => `pam_unix(sshd:session): session opened for user root(uid=0) by (uid=${uid})`;
    fx.append({ i: 2, exe: "/usr/sbin/sshd-real", uid: "0", message: by("0") }, { i: 3, exe: "/usr/sbin/sshd-real", uid: "0", message: by("00") }, { i: 4, exe: "/usr/sbin/sshd-real", uid: "0", message: by("1".repeat(30)) });
    await run(fx);
    expect(fx.pushed().map((body) => body.from_uid)).toEqual([0, null, null]);
    for (const s of fx.sent().filter((sent) => sent.body?.kind === "root-session")) expect(s.body).not.toBeNull();
  });

  it("moves the cursor past a bundle that closed while a later one is open, and loses no line (S24)", { timeout: T }, async () => {
    const fx = fixture();
    writeFileSync(join(fx.dir, "bundle-every"), "3");
    const before = fx.cursor();
    fx.append(
      { i: 2, exe: "/usr/bin/logger", message: opened("sudo") },
      { i: 3, exe: null, ident: "PAUSE", message: opened("su") },
    );
    const afterForged = (JSON.parse(readFileSync(join(fx.dir, "journal.jsonl"), "utf8").trim().split("\n")[1] ?? "{}") as { __CURSOR: string }).__CURSOR;
    writeFileSync(join(fx.dir, "hold"), "30");
    // Killed half a second after the forged finding went out, so its cursor is written, before the later bundle closes.
    let sentAt = 0;
    const settled = (): boolean => {
      if (sentAt === 0 && fx.gaps().some((body) => body.reason === "forged")) sentAt = Date.now();
      return sentAt !== 0 && Date.now() - sentAt > 500;
    };
    await run(fx, { until: settled, signal: "SIGKILL", ms: 20_000 });
    expect(fx.gaps().map((body) => body.reason)).toContain("forged");
    expect(fx.cursor()).not.toBe(before);
    if (!fx.gaps().some((body) => body.reason === "unverified")) expect(fx.cursor()).toBe(afterForged);
    rmSync(join(fx.dir, "hold"));
    await run(fx);
    expect(fx.gaps().filter((body) => body.reason === "unverified").reduce((sum, body) => sum + Number(body.count), 0)).toBeGreaterThanOrEqual(1);
    expect(fx.cursor()).toBe(fx.lastCursor());
  });

  it("holds the cursor behind an open bundle, so a kill before its finding loses no line", { timeout: T }, async () => {
    const fx = fixture();
    const before = fx.cursor();
    fx.append({ i: 2, exe: "/usr/bin/logger", message: opened("sudo") }, { i: 3, exe: "/usr/bin/su", message: opened("su") });
    writeFileSync(join(fx.dir, "hold"), "30");
    await run(fx, { until: () => fx.pushed().length > 0, signal: "SIGKILL", ms: 15_000 });
    expect(fx.gaps()).toEqual([]);
    expect(fx.cursor()).toBe(before);
    rmSync(join(fx.dir, "hold"));
    await run(fx);
    expect(fx.gaps()).toMatchObject([{ reason: "forged", count: 1 }]);
    expect(fx.cursor()).toBe(fx.lastCursor());
  });

  it("bundles a flood of 1000 unverified lines into one finding per minute and pushes a real session before the last", { timeout: 240_000 }, async () => {
    const fx = fixture();
    fx.append(...Array.from({ length: 1000 }, (_, n) => ({ i: n + 2, exe: null, message: opened("sudo") })));
    fx.append({ i: 1002, exe: "/usr/sbin/sshd-real", message: opened("sshd", "root", "0", "", 0) });
    await run(fx, { ms: 180_000 });
    const posts = fx.sent().filter((s) => s.method === "POST").map((s) => s.body ?? {});
    // A slow host may close a bundle after its 60 s and open the next: the bound is one finding per minute, the
    // counts of all of them add up to the flood, and the real session goes out before the last of them.
    const unverified = posts.filter((body) => body.reason === "unverified");
    expect(unverified.length).toBeGreaterThanOrEqual(1);
    expect(unverified.reduce((sum, body) => sum + Number(body.count), 0)).toBe(1000);
    const session = posts.findIndex((body) => body.kind === "root-session" && body.service === "sshd");
    expect(session).toBeGreaterThanOrEqual(0);
    expect(session).toBeLessThan(posts.lastIndexOf(unverified.at(-1) ?? {}));
  });

  it("keeps a line a read cut off and joins it with the rest, and never writes a cursor of another form (S15)", { timeout: T }, async () => {
    const fx = fixture();
    const before = fx.cursor();
    rmSync(join(fx.dir, "bin", "jq"));
    writeFileSync(join(fx.dir, "bin", "jq"), splitJq(toolPath("jq") ?? ""), { mode: 0o755 });
    fx.append({ i: 2, ident: "SPLIT-HERE", message: opened("sudo") });
    fx.append({ i: 3, cursor: "not-a-cursor", exe: "/usr/bin/login", message: opened("login") });
    fx.append({ i: 4, exe: "/usr/bin/su", message: opened("su") });
    await run(fx);
    expect(fx.gaps()).toEqual([]);
    expect(fx.pushed().map((body) => body.service)).toEqual(["sudo", "su"]);
    expect(fx.cursor()).not.toBe(before);
    expect(fx.cursor()).toBe(fx.lastCursor());
  });

  it("turns JOURNAL_DROPPED of journald into a finding dropped at once, with the count", { timeout: T }, async () => {
    const fx = fixture();
    fx.append({ i: 2, transport: "driver", exe: null, mid: "a596d6fe7bfa4994828e72dfac0ffb6c", message: "Suppressed 42 messages from session-7.scope" });
    await run(fx);
    expect(fx.gaps()).toMatchObject([{ reason: "dropped", count: 42 }]);
    expect(fx.status().findings).toMatchObject([{ reason: "restart" }, { reason: "dropped" }]);
  });

  describe("cursor", () => {
    it("continues at the cursor after a restart, without a gap or a duplicate, and writes it atomically", { timeout: T }, async () => {
      const fx = fixture();
      fx.append({ i: 2, message: opened("sudo") });
      await run(fx);
      fx.append({ i: 3, exe: "/usr/bin/su", message: opened("su") });
      await run(fx);
      expect(fx.pushed().map((body) => body.service)).toEqual(["sudo", "su"]);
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
      expect(fx.pushed()).toHaveLength(1);
    });

    it("reports every restart once, with the cursor's time and the last status, and loses no line after it (S17)", { timeout: T }, async () => {
      const fx = fixture({ cursor: null });
      fx.append({ i: 2, message: opened("sudo") });
      await run(fx);
      expect(fx.restarts()).toEqual([]);
      const lastStatus = String(fx.status().at);
      fx.append({ i: 3, exe: "/usr/bin/su", message: opened("su") });
      await run(fx);
      const restarts = fx.restarts();
      expect(restarts).toHaveLength(1);
      expect(Object.keys(restarts[0] ?? {})).toEqual(GAP_KEYS);
      expect(restarts[0]).toMatchObject({ to: lastStatus, count: null });
      expect(restarts[0]?.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(fx.pushed().map((body) => body.service)).toEqual(["sudo", "su"]);
    });

    it("reports a restart at a cursor set past a session (S17)", { timeout: T }, async () => {
      const fx = fixture();
      const later = nowUs();
      fx.append({ i: 2, message: opened("sudo") }, { i: 3, us: later, message: "an invented later line", exe: "/usr/bin/cron" });
      writeFileSync(join(fx.dir, "state", "cursor"), `${cursorOf(3, later)}\n`);
      await run(fx);
      expect(fx.pushed()).toEqual([]);
      expect(fx.restarts()).toMatchObject([{ reason: "restart", from: new Date(Math.floor(later / 1_000_000) * 1000).toISOString().replace(".000", "") }]);
    });

    it("withholds the ping while the restart finding has no 2xx", { timeout: T }, async () => {
      const fx = fixture();
      writeFileSync(join(fx.dir, "curl-post-exit"), "7");
      // Stopped after two tries of the restart finding, however slow the host.
      await run(fx, { until: () => fx.sent().filter((sent) => sent.body?.reason === "restart").length >= 2, ms: 30_000 });
      expect(fx.sent().filter((s) => s.method === "GET")).toEqual([]);
      expect(fx.sent().filter((s) => s.method === "POST").map((s) => s.body?.reason)).toContain("restart");
    });

    it("holds cursor and order while the push fails, then sends in order", { timeout: T }, async () => {
      const fx = fixture();
      const before = fx.cursor();
      fx.append({ i: 2, message: opened("sudo") }, { i: 3, exe: "/usr/bin/su", message: opened("su") });
      writeFileSync(join(fx.dir, "curl-exit"), "7");
      // Stopped once the status shows the failing push, not after a fixed time, so a slow host waits as long as it needs.
      await run(fx, { until: () => existsSync(join(fx.dir, "status", "status.json")) && fx.status().state === "push-failing", ms: 20_000 });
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
      expect(status).toMatchObject({ v: 1, storage: "persistent", pending_since: null, findings: [{ reason: "restart" }] });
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
      await run(fx, { until: () => existsSync(join(fx.dir, "status", "status.json")) && fx.status().state === "config-refused", ms: 20_000 });
      expect(fx.status().state).toBe("config-refused");
      expect(fx.sent().filter((s) => s.method === "GET")).toEqual([]);
      expect(readFileSync(join(fx.dir, "check", "config-verdict"), "utf8")).toBe("FAIL_URL=ok\nHEARTBEAT_URL=refused\n");
      expect(statSync(join(fx.dir, "check", "config-verdict")).mode & 0o777).toBe(0o644);
    });

    it("writes no verdict into a check directory that is a symlink, so the service refuses (S14)", { timeout: T }, async () => {
      const fx = fixture();
      const elsewhere = mkdtempSync(join(tmpdir(), "groundnote-root-watch-elsewhere-"));
      rmSync(join(fx.dir, "check"), { recursive: true });
      symlinkSync(elsewhere, join(fx.dir, "check"));
      await run(fx, { until: () => existsSync(join(fx.dir, "status", "status.json")) && fx.status().state === "config-refused", ms: 20_000 });
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(fx.status().state).toBe("config-refused");
    });

    it("writes status.json where --status-dir says, also under a fixture", { timeout: T }, async () => {
      const fx = fixture();
      mkdirSync(join(fx.dir, "elsewhere"));
      await run(fx, { args: ["--status-dir", join(fx.dir, "elsewhere")] });
      expect(JSON.parse(readFileSync(join(fx.dir, "elsewhere", "status.json"), "utf8"))).toMatchObject({ v: 1 });
      expect(existsSync(join(fx.dir, "status", "status.json"))).toBe(false);
      expect(spawnSync(SCRIPT, ["--status-dir", "relative"], { stdio: "ignore" }).status).toBe(2);
    });

    it("reports a journal without an oldest entry as journal-reset and reaches ok once the canary came back (V2)", { timeout: T }, async () => {
      const fx = fixture();
      writeFileSync(join(fx.dir, "no-oldest"), "");
      writeFileSync(join(fx.dir, "hold"), "30");
      fx.append({ i: 2, message: opened("sudo") });
      await run(fx, { until: () => existsSync(join(fx.dir, "status", "status.json")) && fx.status().state === "ok", ms: 20_000 });
      expect(fx.status().state).toBe("ok");
      expect(fx.gaps()).toMatchObject([{ reason: "journal-reset" }]);
      expect(fx.pushed()).toHaveLength(1);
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
      expect(fx.status().findings).toMatchObject([...reasons, "restart"].map((reason) => ({ reason })));
    });

    it("takes RateLimitBurst=0 as the rate limit off", { timeout: T }, async () => {
      const fx = fixture({ journald: "[Journal]\nRateLimitBurst=0\nSplitMode=none\n" });
      await run(fx);
      expect(fx.gaps()).toEqual([]);
      expect(fx.sent().filter((s) => s.method === "GET")).toHaveLength(1);
    });
  });
});
