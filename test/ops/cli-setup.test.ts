import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasBearerFormat } from "../../src/config/bearer-format.js";
import { parseEnv } from "../../src/config/env.js";
import { isCalendarDay, loadConfigFile } from "../../src/config/file.js";
import type { OpsCall, Stdin } from "../../src/ops/cli-io.js";
import { runCli } from "../../src/ops/cli-run.js";
import { GrantList, KeyList } from "../../src/ops/schemas.js";
import { closeStores, tempDir } from "../support/db.js";
import { keyDirectory } from "../support/keys.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";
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

  it("states an attested volume with today's day in the instance zone", async () => {
    const t = target();
    expect((await cli(filesArgs(t, { "at-rest": "attested" }))).code).toBe(0);
    const atRest = loadConfigFile(t.config).at_rest;
    expect(atRest.kind).toBe("volume");
    expect(isCalendarDay(atRest.attested_at ?? "")).toBe(true);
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
    expect(grants.map((g) => [g.kind, g.scopes, g.rights])).toEqual([
      ["person", ["acme", "beta"], ["read", "propose", "decide"]],
      ["service", ["acme", "beta"], ["extract"]],
      ["service", ["acme", "beta"], ["judge"]],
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
    ["an invalid e-mail", ["--person-email", "anna"]],
    ["an unknown runner", ["--person-email", "anna@example.org", "--runner", "mail", "--token-dir", "/tmp"]],
    ["a runner without a token directory", ["--person-email", "anna@example.org", "--runner", "judge"]],
  ])("refuses %s before any ops call (exit 2)", async (_what, args) => {
    const { f, env, call, calls } = await prepared();
    const r = await cli(["setup", "service", ...args], { env, ops: call });
    expect(r.code).toBe(2);
    expect(r.err).not.toContain("unknown command");
    expect(calls).toEqual([]);
    closeStores(f.stores);
  });
});
