import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasBearerFormat } from "../../src/config/bearer-format.js";
import { parseEnv } from "../../src/config/env.js";
import { loadConfigFile } from "../../src/config/file.js";
import { CommandError, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runDoctor } from "../../src/ops/doctor/run.js";
import { nodeSystem, type DoctorSystem } from "../../src/ops/doctor/system.js";
import { runCli } from "../../src/ops/cli-run.js";
import { DoctorReport, GrantList, KeyList } from "../../src/ops/schemas.js";
import { closeStores, openStores, tempDir } from "../support/db.js";
import { keyDirectory } from "../support/keys.js";
import { FIXTURE_NOW, opsFixture, type OpsFixture } from "../support/ops.js";
import { stdinOf } from "./support/cli-harness.js";

interface Result {
  code: number;
  out: string;
  err: string;
}

const NO_OPS: OpsCall = () => Promise.reject(new Error("ops not used"));

async function cli(argv: string[], options: { env?: Record<string, string>; ops?: OpsCall; stdin?: Stdin } = {}): Promise<Result> {
  const result: Result = { code: -1, out: "", err: "" };
  result.code = await runCli(argv, {
    env: options.env ?? {},
    stdout: (t) => {
      result.out += t;
    },
    stderr: (t) => {
      result.err += t;
    },
    serve: () => Promise.resolve(),
    fetch: () => Promise.reject(new Error("no fetch in this test")),
    cwd: tempDir("groundnote-setup-cwd-"),
    home: tempDir("groundnote-setup-home-"),
    stdin: options.stdin ?? stdinOf(""),
    ops: options.ops ?? NO_OPS,
  });
  return result;
}

interface Target {
  dir: string;
  config: string;
  opsEnv: string;
}

function target(): Target {
  const dir = tempDir("groundnote-setup-");
  return { dir, config: join(dir, "groundnote.json"), opsEnv: join(dir, "ops.env") };
}

/** Every input of `setup files`, invented; `change` replaces or drops (undefined) single flags. */
function filesArgs(t: Target, change: Record<string, string | undefined> = {}): string[] {
  const flags: Record<string, string | undefined> = {
    config: t.config,
    "ops-env": t.opsEnv,
    instance: "werkstatt",
    zone: "Europe/Berlin",
    "public-url": "https://groundnote.example.org",
    "team-domain": "https://werkstatt.cloudflareaccess.com",
    "aud-mcp": "aud-mcp-0001",
    "aud-approval": "aud-approval-0002",
    "aud-api": "aud-api-0003",
    "at-rest": "luks",
    "data-dir": "/var/lib/groundnote/data",
    "key-dir": "/var/lib/groundnote/keys",
    "backup-directory": "/var/backups/groundnote",
    "deadman-url": "https://hc.example.org/ping/abc",
    "retention-days": "30",
    ...change,
  };
  const args = ["setup", "files", "--scope", "acme", "--scope", "beta"];
  for (const [flag, value] of Object.entries(flags)) if (value !== undefined) args.push(`--${flag}`, value);
  return args;
}

function envFile(path: string): Record<string, string> {
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("#"));
  return Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("groundnote setup files", () => {
  it("writes a groundnote.json the schema loads and an ops env file (0600) with two different secrets, neither printed", async () => {
    const t = target();
    const r = await cli([...filesArgs(t), "--json"]);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ config: t.config, ops_env: t.opsEnv });
    const config = loadConfigFile(t.config);
    expect(config.public_url).toBe("https://groundnote.example.org");
    expect(config.access).toEqual({ team_domain: "https://werkstatt.cloudflareaccess.com", aud_mcp: "aud-mcp-0001", aud_approval: "aud-approval-0002", aud_api: "aud-api-0003" });
    expect(config.scopes.map((s) => [s.name, s.providers_allowed])).toEqual([["acme", ["anthropic"]], ["beta", ["anthropic"]]]);
    expect(config.at_rest).toEqual({ kind: "volume" });
    expect(config.backup).toMatchObject({ kind: "copy", directory: "/var/backups/groundnote", deadman_url: "https://hc.example.org/ping/abc", retention_days: 30 });
    expect(config.approval).toBeUndefined();
    expect(mode(t.opsEnv)).toBe(0o600);
    const env = envFile(t.opsEnv);
    const parsed = parseEnv(env);
    expect(parsed).toMatchObject({ authMode: "cloudflare-access", configPath: t.config, dataDir: "/var/lib/groundnote/data", keyDir: "/var/lib/groundnote/keys" });
    expect(parsed.opsToken.length).toBeGreaterThanOrEqual(32);
    expect(parsed.sessionSecret.length).toBeGreaterThanOrEqual(32);
    expect(parsed.opsToken).not.toBe(parsed.sessionSecret);
    for (const secret of [parsed.opsToken, parsed.sessionSecret]) expect(r.out + r.err).not.toContain(secret);
    const human = await cli(filesArgs(target()));
    expect(human).toMatchObject({ code: 0, out: "" });
    expect(human.err).toContain("groundnote setup service");
  });

  it("states an attested volume only with the day the person gives in --attested-at", async () => {
    const t = target();
    expect((await cli(filesArgs(t, { "at-rest": "attested", "attested-at": "2026-11-30" }))).code).toBe(0);
    expect(loadConfigFile(t.config).at_rest).toEqual({ kind: "volume", attested_at: "2026-11-30" });
  });

  it("asks at a terminal for a scope list with commas", async () => {
    const t = target();
    const stdin: Stdin = { ...stdinOf(""), isTTY: true, readLine: (prompt) => Promise.resolve(prompt === "scope: " ? "acme, beta" : "") };
    const r = await cli(filesArgs(t).filter((arg, at, all) => arg !== "--scope" && all[at - 1] !== "--scope"), { stdin });
    expect(r.code, r.err).toBe(0);
    expect(loadConfigFile(t.config).scopes.map((s) => s.name)).toEqual(["acme", "beta"]);
  });

  it("refuses an ops env directory that its group or others may write to, before anything is written", async () => {
    const t = target();
    chmodSync(t.dir, 0o770);
    const r = await cli(filesArgs(t));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^target-dir-unsafe: /);
    expect(existsSync(t.config) || existsSync(t.opsEnv)).toBe(false);
  });

  it("a second run overwrites nothing and answers target-exists; one existing target stops both", async () => {
    const t = target();
    expect((await cli(filesArgs(t))).code).toBe(0);
    const before = [readFileSync(t.config, "utf8"), readFileSync(t.opsEnv, "utf8")];
    const again = await cli([...filesArgs(t, { "public-url": "https://other.example.org" }), "--json"]);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/^target-exists: /);
    expect([readFileSync(t.config, "utf8"), readFileSync(t.opsEnv, "utf8")]).toEqual(before);
    const secrets = envFile(t.opsEnv);
    expect(again.out + again.err).not.toContain(secrets.GROUNDNOTE_OPS_TOKEN);
    const half = target();
    writeFileSync(half.opsEnv, "kept\n");
    expect((await cli(filesArgs(half))).err).toMatch(/^target-exists: /);
    expect(existsSync(half.config)).toBe(false);
    expect(readFileSync(half.opsEnv, "utf8")).toBe("kept\n");
  });

  it.each([
    ["an http public url", { "public-url": "http://groundnote.example.org" }],
    ["an http team domain", { "team-domain": "http://werkstatt.cloudflareaccess.com" }],
    ["an empty audience", { "aud-mcp": "" }],
    ["two equal audiences", { "aud-api": "aud-mcp-0001" }],
    ["an unknown at_rest", { "at-rest": "tmpfs" }],
    ["a relative data dir", { "data-dir": "data" }],
    ["a key dir with a space", { "key-dir": "/var/lib/ground note" }],
    ["no retention", { "retention-days": "0" }],
    ["an unknown zone", { zone: "Mars/Olympus" }],
    ["a missing flag without a terminal", { instance: undefined }],
    ["attested without --attested-at", { "at-rest": "attested" }],
    ["--attested-at with luks", { "attested-at": "2026-11-30" }],
    ["a day that does not exist", { "at-rest": "attested", "attested-at": "2026-02-30" }],
    ["a relative --config", { config: "groundnote.json" }],
  ])("refuses %s before anything is written (exit 2)", async (_what, change) => {
    const t = target();
    const r = await cli(filesArgs(t, change));
    expect(r.code, r.err).toBe(2);
    expect(r.err).not.toContain("unknown command");
    expect(existsSync(t.config) || existsSync(t.opsEnv)).toBe(false);
  });

  it("asks at a terminal for an input not given as a flag", async () => {
    const t = target();
    const asked: string[] = [];
    const stdin: Stdin = { ...stdinOf(""), isTTY: true, readLine: (prompt) => (asked.push(prompt), Promise.resolve("werkstatt")) };
    const r = await cli(filesArgs(t, { instance: undefined }), { stdin });
    expect(r.code, r.err).toBe(0);
    expect(asked).toEqual(["instance: "]);
    expect(loadConfigFile(t.config).instance).toBe("werkstatt");
  });
});

describe("groundnote setup service", () => {
  function fixtureCall(f: OpsFixture): { call: OpsCall; calls: string[] } {
    const calls: string[] = [];
    const call: OpsCall = async (method, path, body) => {
      calls.push(`${method} ${path}`);
      const response = await f.app.request(path, {
        method,
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    return { call, calls };
  }

  async function prepared(): Promise<{ f: OpsFixture; env: Record<string, string>; tokens: string; call: OpsCall; calls: string[] }> {
    const t = target();
    expect((await cli(filesArgs(t))).code).toBe(0);
    const keyDir = keyDirectory();
    const f = opsFixture({ keyDir });
    return { f, env: { GROUNDNOTE_CONFIG: t.config, GROUNDNOTE_KEY_DIR: keyDir.root ?? "" }, tokens: tempDir("groundnote-setup-tokens-"), ...fixtureCall(f) };
  }

  it("creates the scopes, the instance key, a key per scope, a person grant and the runner grants with token files 0600", async () => {
    const { f, env, tokens, call } = await prepared();
    const argv = ["setup", "service", "--person-email", "anna@example.org", "--runner", "extraction", "--runner", "judge", "--token-dir", tokens, "--json"];
    const r = await cli(argv, { env, ops: call });
    expect(r.code, r.err).toBe(0);
    const keys = KeyList.parse(await (await f.get("/ops/keys")).json()).keys;
    expect(keys.filter((k) => k.current).map((k) => k.scope).sort()).toEqual(["@instance", "acme", "beta"]);
    const grants = GrantList.parse(await (await f.get("/ops/grants")).json()).grants;
    expect(grants.map((g) => [g.kind, g.auth, g.scopes, g.rights])).toEqual([
      ["person", "email", ["acme", "beta"], ["read", "propose", "decide"]],
      ["service", "bearer", ["acme", "beta"], ["extract"]],
      ["service", "bearer", ["acme", "beta"], ["judge"]],
    ]);
    for (const name of ["runner.token", "judge.token"]) {
      const file = join(tokens, name);
      expect(mode(file)).toBe(0o600);
      const token = readFileSync(file, "utf8").trim();
      expect(hasBearerFormat(token)).toBe(true);
      expect(r.out + r.err).not.toContain(token);
    }
    expect(JSON.parse(r.out)).toMatchObject({ scopes: ["acme", "beta"], token_files: [join(tokens, "runner.token"), join(tokens, "judge.token")] });
    expect(f.logs.join("")).not.toContain(readFileSync(join(tokens, "runner.token"), "utf8").trim());
    closeStores(f.stores);
  });

  it("without runners creates no service grant and needs no token directory", async () => {
    const { f, env, call } = await prepared();
    const r = await cli(["setup", "service", "--person-email", "anna@example.org"], { env, ops: call });
    expect(r.code, r.err).toBe(0);
    const grants = GrantList.parse(await (await f.get("/ops/grants")).json()).grants;
    expect(grants.map((g) => g.kind)).toEqual(["person"]);
    closeStores(f.stores);
  });

  it("binds a runner grant to an Access client id: exactly its one right, no token, no token file", async () => {
    const { f, env, call } = await prepared();
    const argv = ["setup", "service", "--person-email", "anna@example.org", "--runner-access-common-name", "judge=judge-client-0002.access", "--runner-access-common-name", "extraction=runner-client-0001.access", "--json"];
    const r = await cli(argv, { env, ops: call });
    expect(r.code, r.err).toBe(0);
    const grants = GrantList.parse(await (await f.get("/ops/grants")).json()).grants;
    expect(grants.map((g) => [g.kind, g.auth, g.identity, g.scopes, g.rights, g.label])).toEqual([
      ["person", "email", "anna@example.org", ["acme", "beta"], ["read", "propose", "decide"], null],
      ["service", "access-service", "runner-client-0001.access", ["acme", "beta"], ["extract"], "extraction runner"],
      ["service", "access-service", "judge-client-0002.access", ["acme", "beta"], ["judge"], "sample judge"],
    ]);
    expect(JSON.parse(r.out)).toMatchObject({ grants: grants.map((g) => g.id), token_files: [] });
    expect(r.out + r.err).not.toMatch(/gna?_/);
    const human = await prepared();
    const text = await cli(["setup", "service", "--person-email", "anna@example.org", "--runner-access-common-name", "judge=judge-client-0002.access"], { env: human.env, ops: human.call });
    expect(text.code, text.err).toBe(0);
    expect(text.out).toBe("");
    expect(text.err).toContain("(sample judge), Access client id judge-client-0002.access, no token file");
    closeStores(f.stores);
    closeStores(human.f.stores);
  });

  it("mixes a bearer runner with a token file and an Access runner without one", async () => {
    const { f, env, tokens, call } = await prepared();
    const argv = ["setup", "service", "--person-email", "anna@example.org", "--runner", "extraction", "--runner-access-common-name", "judge=judge-client-0002.access", "--token-dir", tokens];
    const r = await cli(argv, { env, ops: call });
    expect(r.code, r.err).toBe(0);
    const grants = GrantList.parse(await (await f.get("/ops/grants")).json()).grants;
    expect(grants.filter((g) => g.kind === "service").map((g) => [g.auth, g.rights])).toEqual([
      ["bearer", ["extract"]],
      ["access-service", ["judge"]],
    ]);
    expect(readdirSync(tokens)).toEqual(["runner.token"]);
    closeStores(f.stores);
  });

  it("an existing token file is target-exists before any ops call", async () => {
    const { f, env, tokens, call, calls } = await prepared();
    writeFileSync(join(tokens, "judge.token"), "kept\n");
    const r = await cli(["setup", "service", "--person-email", "anna@example.org", "--runner", "judge", "--token-dir", tokens], { env, ops: call });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^target-exists: /);
    expect(calls).toEqual([]);
    expect(readFileSync(join(tokens, "judge.token"), "utf8")).toBe("kept\n");
    closeStores(f.stores);
  });

  it.each([
    ["not writable for this user", 0o500, "target-dir-unwritable"],
    ["writable by others", 0o777, "target-dir-unsafe"],
  ])("a token directory %s is refused before any ops call", async (_what, dirMode, code) => {
    const { f, env, tokens, call, calls } = await prepared();
    chmodSync(tokens, dirMode);
    const r = await cli(["setup", "service", "--person-email", "anna@example.org", "--runner", "extraction", "--token-dir", tokens], { env, ops: call });
    chmodSync(tokens, 0o700);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(new RegExp(`^${code}: `));
    expect(calls).toEqual([]);
    closeStores(f.stores);
  });

  it("a second run stops at scope-exists and creates no second grant", async () => {
    const { f, env, call } = await prepared();
    expect((await cli(["setup", "service", "--person-email", "anna@example.org"], { env, ops: call })).code).toBe(0);
    const again = await cli(["setup", "service", "--person-email", "anna@example.org"], { env, ops: call });
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/^scope-exists: /);
    expect(GrantList.parse(await (await f.get("/ops/grants")).json()).grants).toHaveLength(1);
    closeStores(f.stores);
  });

  it.each([
    ["an invalid e-mail", ["--person-email", "anna"]],
    ["an unknown runner", ["--person-email", "anna@example.org", "--runner", "mail", "--token-dir", "/tmp"]],
    ["a runner without a token directory", ["--person-email", "anna@example.org", "--runner", "judge"]],
    ["an empty Access client id", ["--person-email", "anna@example.org", "--runner-access-common-name", "judge="]],
    ["an Access client id with a blank", ["--person-email", "anna@example.org", "--runner-access-common-name", "judge=judge client"]],
    ["an Access client id with a line break", ["--person-email", "anna@example.org", "--runner-access-common-name", "judge=judge-client\n0002"]],
    ["an Access client id outside ASCII", ["--person-email", "anna@example.org", "--runner-access-common-name", "judge=jüdge-client"]],
    ["an Access client id longer than the service takes", ["--person-email", "anna@example.org", "--runner-access-common-name", `judge=${"a".repeat(201)}`]],
    ["an Access client id without a runner", ["--person-email", "anna@example.org", "--runner-access-common-name", "judge-client-0002"]],
    ["an Access client id for an unknown runner", ["--person-email", "anna@example.org", "--runner-access-common-name", "mail=mail-client-0003"]],
    ["two Access client ids for one runner", ["--person-email", "anna@example.org", "--runner-access-common-name", "judge=judge-client-0002", "--runner-access-common-name", "judge=judge-client-0004"]],
    ["one Access client id for both runners", ["--person-email", "anna@example.org", "--runner-access-common-name", "extraction=shared-client-0005", "--runner-access-common-name", "judge=shared-client-0005"]],
    ["one runner with a token and an Access client id", ["--person-email", "anna@example.org", "--runner", "judge", "--token-dir", "/tmp", "--runner-access-common-name", "judge=judge-client-0002"]],
  ])("refuses %s before any ops call (exit 2)", async (_what, args) => {
    const { f, env, call, calls } = await prepared();
    const r = await cli(["setup", "service", ...args], { env, ops: call });
    expect(r.code).toBe(2);
    expect(r.err).not.toContain("unknown command");
    expect(r.err).not.toContain("Unknown option");
    expect(calls).toEqual([]);
    closeStores(f.stores);
  });
});

describe("groundnote doctor after setup files, setup service, backup run and backup probe", () => {
  const umasks: number[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    for (const mask of umasks.splice(0)) process.umask(mask);
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  });

  /** A Mac whose data volume FileVault encrypts; everything else is the real host. */
  const SYSTEM: DoctorSystem = {
    ...nodeSystem,
    platform: "darwin",
    statfs: () => ({ freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 }),
    run: (program) =>
      program === "df"
        ? { status: 0, stdout: "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s5 100 50 50 50% /System/Volumes/Data\n" }
        : { status: program === "fdesetup" ? 0 : null, stdout: "" },
    onPath: (name) => name === "age",
  };

  it("shows no fail: the backup chain closes what setup leaves open", async () => {
    // The service sets this umask at start (src/config/startup.ts); the fixture runs without that start.
    umasks.push(process.umask(0o077));
    const stores = openStores(tempDir("groundnote-setup-data-"));
    const keyDir = keyDirectory();
    const backups = tempDir("groundnote-setup-backups-");
    const t = target();
    const files = await cli(filesArgs(t, { "data-dir": stores.dataDir, "key-dir": keyDir.root ?? "", "backup-directory": backups }));
    expect(files.code, files.err).toBe(0);
    const f = opsFixture({ stores, keyDir, backup: loadConfigFile(t.config).backup });
    const calls: string[] = [];
    const call: OpsCall = async (method, path, body) => {
      calls.push(`${method} ${path}`);
      const response = await f.app.request(path, { method, headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    };
    const env = envFile(t.opsEnv);
    for (const argv of [["setup", "service", "--person-email", "anna@example.org"], ["backup", "run"], ["backup", "probe"]]) {
      const r = await cli(argv, { env, ops: call });
      expect(r.code, `${argv.join(" ")}: ${r.err}`).toBe(0);
    }
    const server = createServer();
    servers.push(server);
    await new Promise<void>((done) => server.listen(join(stores.dataDir, "ops.sock"), done));
    chmodSync(join(stores.dataDir, "ops.sock"), 0o600);
    const out: string[] = [];
    const unreachable = (): Promise<never> => Promise.reject(new CommandError("ops-unreachable", "not asked in this test"));
    const ops = async (path: string): Promise<unknown> => (await call("GET", path)).body;
    const code = await runDoctor(["--json"], {
      env,
      cwd: t.dir,
      home: tempDir("groundnote-setup-home-"),
      stdout: (text) => out.push(text),
      stderr: () => undefined,
      cliVersion: "0.0.0-test",
      now: () => new Date(FIXTURE_NOW.getTime() + 60 * 60 * 1000),
      system: SYSTEM,
      remote: {
        opsStatus: () => ops("/ops/status"),
        grants: () => ops("/ops/grants"),
        keyholders: () => ops("/ops/keyholders"),
        feedersStatus: unreachable,
        extractionStatus: unreachable,
        evalStatus: unreachable,
        notionVerification: unreachable,
        sealedChain: unreachable,
        sealedVerification: unreachable,
        sealedManifest: unreachable,
        health: () => Promise.resolve({ ok: true, service: "groundnote", instance: "werkstatt", version: "0.0.0-test" }),
        apiStatus: unreachable,
      },
    });
    const checks = DoctorReport.parse(JSON.parse(out.join(""))).checks;
    expect(checks.filter((c) => c.status === "fail").map((c) => `${c.id}: ${c.message}`)).toEqual([]);
    expect(code).toBe(0);
    closeStores(stores);
  });
});
