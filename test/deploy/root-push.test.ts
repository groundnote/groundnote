import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sshFingerprint } from "../../src/sealed/ssh-signature.js";
import { sshKey } from "../helpers/sealed-keys.js";

/**
 * The PAM session hook of 4f-2 (`deploy/pam/groundnote-root-push`, architecture.md §16.16 "As built, 4f-2") with
 * `--fixture <dir>`: config, hostname and spool under the fixture, `bin/` its whole PATH of real tools, and a `curl`
 * that is either the real one or a shim recording what it was given. Every value is invented; never as root.
 */

const SCRIPT = join(import.meta.dirname, "../../deploy/pam/groundnote-root-push");
const TOOLS = ["id", "date", "mktemp", "mv", "rm", "tr", "sed", "head", "awk", "ssh-keygen", "uname", "mkdir", "cat", "sleep", "find", "chmod", "ln"];
const URL_TOKEN = "invented-check-token";
const COMMAND = "/bin/cat /etc/invented-secret-file";
const KEYS = ["v", "kind", "host", "account", "from_account", "service", "source", "key", "at", "via"];
const BOOT_ID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const PAM_PID = 4242;
const PAM_START = 98765;
const SESSION_KEY = `${BOOT_ID.replaceAll("-", "")}-${String(PAM_PID)}-${String(PAM_START)}`;

function realPath(tool: string): string {
  for (const dir of ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/opt/homebrew/bin"]) {
    if (existsSync(join(dir, tool))) return join(dir, tool);
  }
  throw new Error(`${tool} is missing`);
}

// Records argv, the config it read from -K and the body of --data-binary, then answers as `CURL_SHIM_EXIT` says.
const CURL_SHIM = `#!/bin/bash
dir=\${0%/bin/curl}
mkdir -p "$dir/sent"
n=1
while [ -e "$dir/sent/$n.argv" ]; do n=$((n + 1)); done
printf '%s\\n' "$@" > "$dir/sent/$n.argv"
printf '%s %s\\n' "$(ulimit -S -v)" "$(ulimit -S -f)" > "$dir/sent/$n.limits"
if [ -e "$dir/curl-sleep" ]; then : > "$dir/curl-started"; sleep "$(cat "$dir/curl-sleep")"; fi
while [ "$#" -gt 0 ]; do
  case $1 in
    -K) cat "$2" > "$dir/sent/$n.config"; shift ;;
    --data-binary) if [ "$2" = @- ]; then cat > "$dir/sent/$n.body"; else cat "\${2#@}" > "$dir/sent/$n.body"; fi; shift ;;
  esac
  shift
done
exit "$(cat "$dir/curl-exit" 2>/dev/null || echo 0)"
`;

interface Fixture {
  dir: string;
  spool: () => string[];
  sent: () => { argv: string; config: string; body: string; limits: string }[];
  logged: () => string;
  markers: () => Record<string, string>;
}

/** A `/proc` of the fixture: the boot id, the caller (this test process, the hook's PPID) as the child of the PAM process. */
function procFixture(dir: string): void {
  mkdirSync(join(dir, "proc", "sys", "kernel", "random"), { recursive: true });
  writeFileSync(join(dir, "proc", "sys", "kernel", "random", "boot_id"), `${BOOT_ID}\n`);
  const stat = (pid: number, comm: string, ppid: number, start: number): string =>
    `${String(pid)} (${comm}) S ${String(ppid)} ${Array.from({ length: 17 }, () => "0").join(" ")} ${String(start)} 0 0\n`;
  mkdirSync(join(dir, "proc", String(process.pid)));
  writeFileSync(join(dir, "proc", String(process.pid), "stat"), stat(process.pid, "time out) x", PAM_PID, 99999));
  mkdirSync(join(dir, "proc", String(PAM_PID)));
  writeFileSync(join(dir, "proc", String(PAM_PID), "stat"), stat(PAM_PID, "sshd", 1, PAM_START));
}

function fixture(input: { curl: "shim" | "real" | "none"; url?: string | null; config?: string; curlExit?: number; sessions?: boolean }): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-root-push-"));
  mkdirSync(join(dir, "bin"));
  for (const tool of TOOLS) symlinkSync(realPath(tool), join(dir, "bin", tool));
  writeFileSync(join(dir, "bin", "logger"), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${join(dir, "logged")}"\n`, { mode: 0o755 });
  if (input.curl === "real") symlinkSync(realPath("curl"), join(dir, "bin", "curl"));
  if (input.curl === "shim") writeFileSync(join(dir, "bin", "curl"), CURL_SHIM, { mode: 0o755 });
  if (input.curlExit !== undefined) writeFileSync(join(dir, "curl-exit"), String(input.curlExit));
  writeFileSync(join(dir, "hostname"), "invented-host\n");
  const url = input.url === undefined ? `https://deadman.invalid/${URL_TOKEN}/fail` : input.url;
  if (input.config !== undefined) writeFileSync(join(dir, "root-push.conf"), input.config, { mode: 0o600 });
  else if (url !== null) writeFileSync(join(dir, "root-push.conf"), `# invented\nFAIL_URL=${url}\n`, { mode: 0o600 });
  procFixture(dir);
  if (input.sessions === true) mkdirSync(join(dir, "sessions"), { mode: 0o755 });
  const list = (sub: string): string[] => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).sort() : []);
  return {
    markers: () => Object.fromEntries(list("sessions").filter((name) => statSync(join(dir, "sessions", name)).isFile()).map((name) => [name, readFileSync(join(dir, "sessions", name), "utf8")])),
    dir,
    spool: () => list("spool").filter((name) => name.startsWith("f-")).map((name) => readFileSync(join(dir, "spool", name), "utf8")),
    sent: () =>
      list("sent")
        .filter((name) => name.endsWith(".argv"))
        .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
        .map((name) => {
          const at = (ext: string): string => (existsSync(join(dir, "sent", name.replace(".argv", ext))) ? readFileSync(join(dir, "sent", name.replace(".argv", ext)), "utf8") : "");
          return { argv: at(".argv"), config: at(".config"), body: at(".body"), limits: at(".limits") };
        }),
    logged: () => (existsSync(join(dir, "logged")) ? readFileSync(join(dir, "logged"), "utf8") : ""),
  };
}

const KEY = sshKey("ed25519");
const PAM_ENV = {
  PAM_TYPE: "open_session",
  PAM_USER: "root",
  PAM_RUSER: "admin",
  PAM_SERVICE: "sshd",
  PAM_RHOST: "192.0.2.7",
  PAM_TTY: "/dev/pts/3",
  SSH_AUTH_INFO_0: `publickey ${KEY.publicKey}\n`,
  SUDO_COMMAND: COMMAND,
  SSH_ORIGINAL_COMMAND: COMMAND,
};

function run(fx: Fixture, env: Record<string, string> = PAM_ENV, args: string[] = []): Promise<{ code: number | null; ms: number }> {
  const started = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn(SCRIPT, ["--fixture", fx.dir, ...args], { env, stdio: "ignore" });
    child.on("close", (code) => { resolveRun({ code, ms: Date.now() - started }); });
    child.on("error", () => { resolveRun({ code: null, ms: Date.now() - started }); });
  });
}
/** The hook started by a shell that first sets `limits` (such as `ulimit -S -f 0`), as a caller of `su` may (S1). */
function runUnder(fx: Fixture, limits: string, env: Record<string, string> = PAM_ENV): Promise<{ code: number | null; ms: number }> {
  const started = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn("/bin/bash", ["-c", `${limits} && exec "$0" "$@"`, SCRIPT, "--fixture", fx.dir], { env, stdio: "ignore" });
    child.on("close", (code) => { resolveRun({ code, ms: Date.now() - started }); });
    child.on("error", () => { resolveRun({ code: null, ms: Date.now() - started }); });
  });
}

/** The hook bounded to `ms` by a SIGKILL of its process group (a run that blocks shows as code null). */
function runBounded(fx: Fixture, ms: number): Promise<{ code: number | null }> {
  return new Promise((resolveRun) => {
    const child = spawn(SCRIPT, ["--fixture", fx.dir], { env: PAM_ENV, stdio: "ignore", detached: true });
    const timer = setTimeout(() => {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, ms);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code });
    });
  });
}

/**
 * The hook's whole process group killed by SIGKILL, as `timeout -s KILL` does, curl included (R1, R9), once the curl
 * shim shows the push has started, so the kill lands during the push however slow the host is.
 */
function runKilledDuringPush(fx: Fixture): Promise<void> {
  return new Promise((resolveRun) => {
    const child = spawn(SCRIPT, ["--fixture", fx.dir], { env: PAM_ENV, stdio: "ignore", detached: true });
    const timer = setInterval(() => {
      if (existsSync(join(fx.dir, "curl-started")) && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, 20);
    child.on("close", () => {
      clearInterval(timer);
      resolveRun();
    });
  });
}


const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A TCP port that accepts and never answers, as a notifier behind a broken link does. */
function silentPort(): Promise<number> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket));
  server.on("close", () => { sockets.forEach((socket) => socket.destroy()); });
  servers.push(server);
  return new Promise((resolvePort) => server.listen(0, "127.0.0.1", () => { resolvePort((server.address() as { port: number }).port); }));
}

describe.skipIf(process.getuid?.() === 0)("root-session push hook (fixture)", () => {
  it("pushes host, account, source, key fingerprint and time in UTC, never a command, and keeps the token out of argv", async () => {
    const fx = fixture({ curl: "shim" });
    expect((await run(fx)).code).toBe(0);
    const sent = fx.sent();
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0]?.body ?? "") as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(KEYS);
    expect(body).toMatchObject({ v: 1, kind: "root-session", host: "invented-host", account: "root", from_account: "admin", service: "sshd", source: "192.0.2.7", key: sshFingerprint(KEY.publicKey) });
    expect(body.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    for (const text of [sent[0]?.body ?? "", sent[0]?.argv ?? ""]) {
      expect(text).not.toContain("invented-secret-file");
      expect(text).not.toContain("/bin/cat");
      expect(text).not.toContain("pts");
    }
    expect(sent[0]?.argv).not.toContain(URL_TOKEN);
    expect(sent[0]?.config).toContain(URL_TOKEN);
    expect(fx.spool()).toEqual([]);
  });

  it("ends within its 5 s with a spooled finding when the notifier never answers", async () => {
    const port = await silentPort();
    const fx = fixture({ curl: "real", url: `https://127.0.0.1:${String(port)}/${URL_TOKEN}/fail` });
    const { code, ms } = await run(fx);
    expect(code).toBe(0);
    expect(ms).toBeLessThan(5000);
    const spooled = fx.spool();
    expect(spooled).toHaveLength(1);
    expect(JSON.parse(spooled[0] ?? "")).toMatchObject({ kind: "root-session", account: "root" });
    expect(spooled[0]).not.toContain("invented-secret-file");
    expect(fx.logged()).toContain("push failed: finding spooled");
  }, 15_000);

  it.each([
    ["no config", { curl: "shim" as const, url: null }],
    ["a config with another key", { curl: "shim" as const, config: "NOTIFY=https://deadman.invalid/x\n" }],
    ["a URL that is not https", { curl: "shim" as const, url: "http://deadman.invalid/x/fail" }],
    ["no curl", { curl: "none" as const }],
    ["a check that refuses", { curl: "shim" as const, curlExit: 22 }],
  ])("never fails the login with %s, and keeps the finding", async (_, input) => {
    const fx = fixture(input);
    const { code, ms } = await run(fx);
    expect(code).toBe(0);
    expect(ms).toBeLessThan(5000);
    expect(fx.spool()).toHaveLength(1);
  });

  it("never fails the login with a full spool or a spool that is a file, and still pushes once", async () => {
    const full = fixture({ curl: "shim" });
    mkdirSync(join(full.dir, "spool"));
    for (let i = 0; i < 100; i += 1) writeFileSync(join(full.dir, "spool", `f-20261117T000000Z-${String(i).padStart(8, "0")}`), "{}");
    const blocked = fixture({ curl: "shim", curlExit: 7 });
    writeFileSync(join(blocked.dir, "spool"), "");
    expect((await run(full)).code).toBe(0);
    expect(full.spool()).toHaveLength(100);
    expect(full.logged()).toContain("spool full");
    expect(JSON.parse(full.sent()[0]?.body ?? "")).toMatchObject({ kind: "root-session" });
    expect((await run(blocked)).code).toBe(0);
    expect(blocked.logged()).toContain("finding not spooled");
  });

  it("sends spooled findings at the next push and with --retry, oldest first", async () => {
    const fx = fixture({ curl: "shim", curlExit: 7 });
    await run(fx, { ...PAM_ENV, PAM_SERVICE: "sudo" });
    await run(fx, { ...PAM_ENV, PAM_SERVICE: "su" });
    expect(fx.spool()).toHaveLength(2);
    writeFileSync(join(fx.dir, "curl-exit"), "0");
    expect((await run(fx, {}, ["--retry"])).code).toBe(0);
    expect(fx.spool()).toEqual([]);
    const services = fx.sent().slice(-2).map((entry) => (JSON.parse(entry.body) as { service: string }).service);
    expect(services).toEqual(["sudo", "su"]);
  });

  it("pushes nothing for a session of another account or at its close", async () => {
    const fx = fixture({ curl: "shim" });
    await run(fx, { ...PAM_ENV, PAM_USER: "nobody" });
    await run(fx, { ...PAM_ENV, PAM_TYPE: "close_session" });
    expect(fx.sent()).toEqual([]);
    expect(fx.spool()).toEqual([]);
  });

  it("cleans PAM values and leaves the key empty without a public key", async () => {
    const fx = fixture({ curl: "shim" });
    await run(fx, { PAM_TYPE: "open_session", PAM_USER: "root", PAM_SERVICE: "login", PAM_RHOST: 'x"},"command":"y\\' });
    const body = JSON.parse(fx.sent()[0]?.body ?? "") as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(KEYS);
    expect(body).toMatchObject({ service: "login", source: "x????command?:?y?", key: null, from_account: null });
  });
  it("lifts a file size limit of 0 from the caller: the finding is spooled and the push goes out with no limit", async () => {
    const fx = fixture({ curl: "shim" });
    expect((await runUnder(fx, "ulimit -S -f 0")).code).toBe(0);
    const sent = fx.sent();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body ?? "")).toMatchObject({ kind: "root-session", account: "root" });
    expect(sent[0]?.limits.trim().split(" ")[1]).toBe("unlimited");
    const refused = fixture({ curl: "shim", curlExit: 7 });
    expect((await runUnder(refused, "ulimit -S -f 0")).code).toBe(0);
    expect(refused.spool()).toHaveLength(1);
  });

  it.skipIf(process.platform !== "linux")("lifts a small address space limit from the caller, so curl starts", async () => {
    const fx = fixture({ curl: "shim" });
    expect((await runUnder(fx, "ulimit -S -v 18000")).code).toBe(0);
    const sent = fx.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.limits.trim().split(" ")[0]).toBe("unlimited");
    expect(JSON.parse(sent[0]?.body ?? "")).toMatchObject({ kind: "root-session" });
  });
  it("takes the config only when it is its owner's alone, else spools without a push and logs no content (S4)", async () => {
    const fx = fixture({ curl: "shim" });
    chmodSync(join(fx.dir, "root-push.conf"), 0o640);
    expect((await run(fx)).code).toBe(0);
    expect(fx.sent()).toEqual([]);
    expect(fx.spool()).toHaveLength(1);
    expect(fx.logged()).toContain("no file of its owner alone");
    expect(fx.logged()).not.toContain(URL_TOKEN);
  });

  it("reads no config for a session it does not push (S3)", async () => {
    const fx = fixture({ curl: "shim", config: "BROKEN\n" });
    await run(fx, { ...PAM_ENV, PAM_USER: "nobody" });
    expect(fx.logged()).toBe("");
  });

  it("pushes a session whose account cannot be resolved (R3)", async () => {
    const fx = fixture({ curl: "shim" });
    expect((await run(fx, { ...PAM_ENV, PAM_USER: "gn-invented-none" })).code).toBe(0);
    expect(JSON.parse(fx.sent()[0]?.body ?? "")).toMatchObject({ account: "gn-invented-none" });
  });

  it("leaves exactly one finding in the spool when killed during the push (R1)", { timeout: 30_000 }, async () => {
    const fx = fixture({ curl: "shim" });
    writeFileSync(join(fx.dir, "curl-sleep"), "30");
    await runKilledDuringPush(fx);
    const spooled = fx.spool();
    expect(spooled).toHaveLength(1);
    expect(JSON.parse(spooled[0] ?? "")).toMatchObject({ kind: "root-session", account: "root" });
  });

  it("never writes through a spool that is a symlink, and still pushes once (R6)", async () => {
    const fx = fixture({ curl: "shim" });
    const elsewhere = mkdtempSync(join(tmpdir(), "groundnote-root-push-elsewhere-"));
    symlinkSync(elsewhere, join(fx.dir, "spool"));
    expect((await run(fx)).code).toBe(0);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(fx.sent()).toHaveLength(1);
  });
  it("sets priority 0, SCHED_OTHER and IO class best-effort 4 for itself, and a tool that refuses stops nothing", async () => {
    const fx = fixture({ curl: "shim" });
    for (const tool of ["renice", "chrt", "ionice"]) writeFileSync(join(fx.dir, "bin", tool), `#!/bin/bash\nprintf '%s %s\\n' "${tool}" "$*" >> "${join(fx.dir, "priority")}"\nexit 1\n`, { mode: 0o755 });
    const nice = process.platform === "linux" ? "renice -n 19 -p $$ >/dev/null" : "true";
    expect((await runUnder(fx, nice)).code).toBe(0);
    const lines = readFileSync(join(fx.dir, "priority"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    const pid = /^renice 0 -p (\d+)$/.exec(lines[0] ?? "")?.[1];
    expect(pid).toBeDefined();
    expect(lines[1]).toBe(`chrt -o -p 0 ${pid ?? ""}`);
    expect(lines[2]).toBe(`ionice -c 2 -n 4 -p ${pid ?? ""}`);
    expect(fx.sent()).toHaveLength(1);
  });
  it("marks the session with its key: the claim before the push, the 2xx after it, and names itself as via hook", async () => {
    const fx = fixture({ curl: "shim", sessions: true });
    expect((await run(fx)).code).toBe(0);
    expect(JSON.parse(fx.sent()[0]?.body ?? "")).toMatchObject({ via: "hook", service: "sshd" });
    const markers = fx.markers();
    expect(Object.keys(markers).sort()).toEqual([`${SESSION_KEY}.hook`, `${SESSION_KEY}.sent`]);
    for (const content of Object.values(markers)) expect(content).toMatch(/^service=sshd at=\d+\n$/);
    for (const name of Object.keys(markers)) expect(statSync(join(fx.dir, "sessions", name)).mode & 0o777).toBe(0o644);
    expect(readdirSync(join(fx.dir, "sessions")).filter((name) => name.startsWith(".m-"))).toEqual([]);
  });

  it("never leaves out its push for a marker that is there: a K.sent another account wrote stops nothing", async () => {
    const fx = fixture({ curl: "shim", sessions: true });
    writeFileSync(join(fx.dir, "sessions", `${SESSION_KEY}.sent`), "service=sshd at=1\n");
    expect((await run(fx)).code).toBe(0);
    expect(fx.sent()).toHaveLength(1);
    expect(fx.spool()).toEqual([]);
    expect(fx.markers()[`${SESSION_KEY}.sent`]).toBe("service=sshd at=1\n");
    expect(Object.keys(fx.markers())).toContain(`${SESSION_KEY}.hook`);
  });

  it("never writes through a symlink or into a FIFO planted under a marker's name, and still pushes", { timeout: 20_000 }, async () => {
    const fx = fixture({ curl: "shim", sessions: true });
    const elsewhere = mkdtempSync(join(tmpdir(), "groundnote-root-push-fifo-"));
    expect(spawnSync(realPath("mkfifo"), [join(elsewhere, "fifo"), join(fx.dir, "sessions", `${SESSION_KEY}.sent`)]).status).toBe(0);
    symlinkSync(join(elsewhere, "fifo"), join(fx.dir, "sessions", `${SESSION_KEY}.hook`));
    const { code } = await runBounded(fx, 10_000);
    expect(code).toBe(0);
    expect(fx.sent()).toHaveLength(1);
    expect(statSync(join(elsewhere, "fifo")).isFIFO()).toBe(true);
    expect(statSync(join(fx.dir, "sessions", `${SESSION_KEY}.sent`)).isFIFO()).toBe(true);
  });

  it("writes no marker into a directory another account may write, and still pushes", async () => {
    const fx = fixture({ curl: "shim", sessions: true });
    chmodSync(join(fx.dir, "sessions"), 0o775);
    expect((await run(fx)).code).toBe(0);
    expect(fx.sent()).toHaveLength(1);
    expect(fx.markers()).toEqual({});
  });

  it("leaves the claim alone when the push fails, so the journal service pushes", async () => {
    const fx = fixture({ curl: "shim", sessions: true, curlExit: 22 });
    expect((await run(fx)).code).toBe(0);
    expect(Object.keys(fx.markers())).toEqual([`${SESSION_KEY}.hook`]);
    expect(fx.spool()).toHaveLength(1);
  });

  it("never overwrites a claim that is there, and pushes", async () => {
    const fx = fixture({ curl: "shim", sessions: true });
    writeFileSync(join(fx.dir, "sessions", `${SESSION_KEY}.hook`), "service=su at=1\n");
    expect((await run(fx)).code).toBe(0);
    expect(fx.sent()).toHaveLength(1);
    expect(fx.markers()[`${SESSION_KEY}.hook`]).toBe("service=su at=1\n");
  });

  it("pushes without markers where the PAM process cannot be read or the directory is a symlink", async () => {
    const fx = fixture({ curl: "shim", sessions: true });
    writeFileSync(join(fx.dir, "proc", String(PAM_PID), "stat"), "garbage");
    expect((await run(fx)).code).toBe(0);
    expect(fx.sent()).toHaveLength(1);
    expect(fx.markers()).toEqual({});
    const linked = fixture({ curl: "shim" });
    const elsewhere = mkdtempSync(join(tmpdir(), "groundnote-root-push-sessions-"));
    symlinkSync(elsewhere, join(linked.dir, "sessions"));
    expect((await run(linked)).code).toBe(0);
    expect(linked.sent()).toHaveLength(1);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
