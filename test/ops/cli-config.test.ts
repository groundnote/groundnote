import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HELP } from "../../src/ops/cli-help.js";
import { COMMAND_NAMES } from "../../src/ops/cli-run.js";
import { tempDir } from "../support/db.js";
import { JWT, leaks, run, stdinOf, TOKEN, URL_BASE } from "./support/cli-harness.js";

function home(): { home: string; dir: string; file: string } {
  const h = tempDir("groundnote-cli-home-");
  const dir = join(h, ".config", "groundnote");
  return { home: h, dir, file: join(dir, "cli.json") };
}

function writeCli(file: string, content: unknown, mode = 0o600): void {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(content));
  chmodSync(file, mode);
}

describe("config init", () => {
  it("writes cli.json from stdin with dir 0700 and file 0600, never overwrites, never echoes the token", async () => {
    const h = home();
    const r = await run(["config", "init", "--url", URL_BASE, "--token-stdin"], { env: {}, home: h.home, stdin: stdinOf(`${TOKEN}\n`) });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect(statSync(h.file).mode & 0o777).toBe(0o600);
    expect(statSync(h.dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(h.file, "utf8"))).toEqual({ url: URL_BASE, token: TOKEN });
    const again = await run(["config", "init", "--url", URL_BASE, "--token-stdin", "--json"], { env: {}, home: h.home, stdin: stdinOf(`${TOKEN.replace("A", "B")}\n`) });
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/^target-exists: /);
    expect(JSON.parse(readFileSync(h.file, "utf8"))).toEqual({ url: URL_BASE, token: TOKEN });
    expect(leaks(r, TOKEN) || leaks(again, TOKEN)).toBe(false);
    const status = await run(["status"], { env: {}, home: h.home });
    expect(status.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("reads a terminal secret through the echo-off prompt and prints {path, credential} under --json", async () => {
    const h = home();
    const r = await run(["config", "init", "--url", URL_BASE, "--access-jwt-stdin", "--json"], { env: {}, home: h.home, stdin: { isTTY: true, readAll: () => Promise.reject(new Error("not piped")), readSecret: () => Promise.resolve(JWT), readLine: () => Promise.reject(new Error("no line")) } });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ path: h.file, credential: "access_jwt" });
    expect(leaks(r, JWT)).toBe(false);
  });

  it.each([
    [["config", "init", "--url", URL_BASE], 2, "usage"],
    [["config", "init", "--url", URL_BASE, "--token-stdin", "--access-jwt-stdin"], 2, "usage"],
    [["config", "init", "--url", "http://groundnote.example.org", "--token-stdin"], 2, "url-invalid"],
    [["config", "init", "--token-stdin"], 2, "usage"],
    [["config", "init", "--url", URL_BASE, "--token", TOKEN], 2, "usage"],
    [["config", "init", "--url", URL_BASE, "--api-access-jwt-stdin"], 1, "credentials-invalid"],
  ])("%j → exit %d %s, no file, no secret in output", async (argv, code, error) => {
    const h = home();
    const r = await run(argv, { env: {}, home: h.home, stdin: stdinOf(`${TOKEN}\n`) });
    expect(r.code).toBe(code);
    expect(r.err.startsWith(`${error}: `)).toBe(true);
    expect(() => statSync(h.file)).toThrow();
    expect(leaks(r, TOKEN)).toBe(false);
  });

  it("refuses more than one line on stdin", async () => {
    const h = home();
    const r = await run(["config", "init", "--url", URL_BASE, "--token-stdin"], { env: {}, home: h.home, stdin: stdinOf(`${TOKEN}\nmore\n`) });
    expect(r).toMatchObject({ code: 1, err: expect.stringMatching(/^credentials-invalid: /) as unknown });
    expect(leaks(r, TOKEN)).toBe(false);
  });
});

describe("credentials from cli.json", () => {
  it("needs mode 0600, refuses token and api_access_jwt together and unknown keys", async () => {
    const h = home();
    writeCli(h.file, { url: URL_BASE, token: TOKEN }, 0o644);
    expect((await run(["status"], { env: {}, home: h.home })).err).toMatch(/^credentials-file-permissions: /);
    writeCli(h.file, { url: URL_BASE, token: TOKEN, api_access_jwt: JWT });
    expect(await run(["status"], { env: {}, home: h.home })).toMatchObject({ code: 1, calls: [], err: expect.stringMatching(/^credentials-ambiguous: /) as unknown });
    writeCli(h.file, { url: URL_BASE, token: TOKEN, extra: 1 });
    const invalid = await run(["status"], { env: {}, home: h.home });
    expect(invalid.err).toMatch(/^credentials-invalid: /);
    expect(leaks(invalid, TOKEN)).toBe(false);
  });

  it("takes the environment as the only source when url and a credential are set, never merging", async () => {
    const h = home();
    writeCli(h.file, { url: "https://file.example.org", token: TOKEN });
    const env = await run(["status"], { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_ACCESS_JWT: JWT }, home: h.home });
    expect(env).toMatchObject({ code: 1, calls: [], err: expect.stringMatching(/^credentials-missing: /) as unknown });
    const file = await run(["status"], { env: { GROUNDNOTE_URL: URL_BASE }, home: h.home });
    expect(file.calls[0]?.url.origin).toBe("https://file.example.org");
    const missing = await run(["status"], { env: {}, home: home().home });
    expect(missing.err).toMatch(/^credentials-missing: /);
    const shape = await run(["status"], { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_TOKEN: "gn_short-secret" } });
    expect(shape.err).toMatch(/^credentials-invalid: /);
    expect(shape.err).not.toContain("gn_short-secret");
  });
});

describe("config path, config show", () => {
  it("prints the bare path, or {path, exists}, honouring an absolute XDG_CONFIG_HOME", async () => {
    const h = home();
    expect((await run(["config", "path"], { env: {}, home: h.home })).out).toBe(`${h.file}\n`);
    const xdg = tempDir("groundnote-xdg-");
    const json = await run(["config", "path", "--json"], { env: { XDG_CONFIG_HOME: xdg }, home: h.home });
    expect(JSON.parse(json.out)).toEqual({ path: join(xdg, "groundnote", "cli.json"), exists: false });
  });

  it("tells the source without ever printing a secret", async () => {
    const h = home();
    expect(JSON.parse((await run(["config", "show", "--json"], { env: {}, home: h.home })).out)).toMatchObject({ source: "none", url: null, token: "not set", file_mode_ok: null });
    const env = await run(["config", "show", "--json"], { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_TOKEN: TOKEN }, home: h.home });
    expect(JSON.parse(env.out)).toEqual({ source: "environment", path: h.file, url: URL_BASE, token: "set", api_access_jwt: "not set", access_jwt: "not set", file_mode_ok: null });
    writeCli(h.file, { url: `${URL_BASE}/`, token: TOKEN, access_jwt: JWT }, 0o640);
    const file = await run(["config", "show"], { env: {}, home: h.home });
    expect(file).toMatchObject({ code: 0, out: "" });
    expect(file.err).toContain("source: file");
    expect(file.err).toContain("NOT mode 600");
    expect(file.err).toContain("access_jwt: set");
    expect(leaks(env, TOKEN) || leaks(file, TOKEN, JWT)).toBe(false);
  });
});

describe("approvals open, version, help", () => {
  it("prints only the approval link, without any request", async () => {
    const env = { GROUNDNOTE_URL: URL_BASE };
    expect(await run(["approvals", "open"], { env })).toMatchObject({ code: 0, out: `${URL_BASE}/approval\n`, calls: [] });
    expect((await run(["approvals", "open", "--rule", "acme-0012", "--json"], { env })).out).toBe(`{"url":"${URL_BASE}/approval/rules/acme-0012"}\n`);
    expect(await run(["approvals", "open", "--rule", "../x"], { env })).toMatchObject({ code: 2, out: "" });
    expect(await run(["approvals", "open"], { env: { GROUNDNOTE_URL: "http://evil.example.org" } })).toMatchObject({ code: 1, out: "" });
  });

  it("prints the package version bare or as {version}", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    expect((await run(["version"])).out).toBe(`${pkg.version}\n`);
    expect((await run(["version", "--json"])).out).toBe(`${JSON.stringify({ version: pkg.version })}\n`);
  });

  it("prints help on stderr with exit 0, per command with an example; unknown help is exit 2", async () => {
    const all = await run(["help"]);
    expect(all).toMatchObject({ code: 0, out: "" });
    expect(all.err).toContain("groundnote grants add");
    expect(all.err).toContain("exit codes: 0 ok, 1 error");
    const one = await run(["entity", "create", "--help"]);
    expect(one).toMatchObject({ code: 0, out: "" });
    expect(one.err).toContain("examples:\n  groundnote entity create");
    expect((await run(["help", "sources", "get"])).err).toContain("--include text,attachments");
    expect((await run(["serve", "--help"])).code).toBe(0);
    expect(await run(["help", "decide"])).toMatchObject({ code: 2, out: "" });
    expect(await run([])).toMatchObject({ code: 2, out: "" });
  });

  it("has help with at least one example for every command, each usage naming the command", () => {
    for (const name of COMMAND_NAMES.filter((n) => n !== "help")) {
      const help = HELP[name];
      expect(help, name).toBeDefined();
      expect(help?.examples.length, name).toBeGreaterThan(0);
      expect(help?.usage.every((u) => u.startsWith(`groundnote ${name}`) || u.startsWith(" ")), name).toBe(true);
    }
  });
});
