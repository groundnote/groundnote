import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandIo, OpsCall } from "../../src/ops/cli-io.js";
import { runCli, runCommand } from "../../src/ops/cli-run.js";
import { closeStores, openStores, tempDir } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { addKey, keyedDirectory, seal } from "../support/keys.js";
import { hasAgeHeader } from "../../src/keys/age.js";
import { INSTANCE_KEY } from "../../src/keys/directory.js";
import { opsFixture } from "../support/ops.js";
import type { Right } from "../../src/db/ops-store.js";
import { accessApp, keyedAccessApp, AUD, type AppFixture } from "../http/fixture.js";

interface Captured {
  io: CommandIo;
  out: string[];
  err: string[];
}

function capture(env: Record<string, string>, f?: AppFixture): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const io: CommandIo = {
    env,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: (input, init) => {
      if (f === undefined) throw new Error("no app");
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(f.app.request(url.pathname, init));
    },
    runner: () => ({ status: 127, stderr: "not used" }),
    cwd: tempDir("groundnote-cwd-"),
    home: tempDir("groundnote-home-"),
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.reject(new Error("no terminal")), readLine: () => Promise.reject(new Error("no terminal")) },
  };
  return { io, out, err };
}

const noOps: OpsCall = () => Promise.reject(new Error("ops not used"));

describe("groundnote export", () => {
  async function person(f: AppFixture, rights: Right[] = ["read", "decide"]): Promise<string> {
    f.person("anna@example.org", ["acme"], rights);
    return f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
  }

  it("writes the encrypted archive with mode 600, prints --json and never the token", async () => {
    const f = await keyedAccessApp();
    const jwt = await person(f);
    const c = capture({ GROUNDNOTE_URL: "http://127.0.0.1:8794", GROUNDNOTE_ACCESS_JWT: jwt }, f);
    expect(await runCommand(["export", "acme", "--out", "a.tar.gz.age", "--json"], c.io, () => noOps)).toBe(0);
    const path = join(c.io.cwd, "a.tar.gz.age");
    expect(hasAgeHeader(readFileSync(path))).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(c.out.join(""))).toMatchObject({ scope: "acme", file: path });
    expect([...c.out, ...c.err].join("")).not.toContain(jwt);
    expect(await runCommand(["export", "acme", "--out", "a.tar.gz.age"], c.io, () => noOps)).toBe(1);
    expect(c.err.join("")).toContain("target-exists");
    f.close();
  });

  it("maps API errors to exit 1, needs an Access token and refuses plain http to a remote host", async () => {
    const f = await accessApp();
    const jwt = await person(f, ["read"]);
    const c = capture({ GROUNDNOTE_URL: "http://127.0.0.1:8794", GROUNDNOTE_ACCESS_JWT: jwt }, f);
    expect(await runCommand(["export", "acme"], c.io, () => noOps)).toBe(1);
    expect(c.err.join("")).toContain("channel-not-allowed");
    const service = capture({ GROUNDNOTE_URL: "http://127.0.0.1:8794", GROUNDNOTE_API_TOKEN: `gn_${"s".repeat(43)}` }, f);
    expect(await runCommand(["export", "acme"], service.io, () => noOps)).toBe(1);
    expect(service.err.join("")).toContain("credentials-missing");
    const remote = capture({ GROUNDNOTE_URL: "http://groundnote.example.org", GROUNDNOTE_ACCESS_JWT: jwt }, f);
    expect(await runCommand(["export", "acme"], remote.io, () => noOps)).toBe(1);
    expect(remote.err.join("")).toContain("credentials-invalid");
    f.close();
  });

  it("refuses a redirect and never sends the Access headers to another origin", async () => {
    const seen: string[] = [];
    const listen = (handler: Parameters<typeof createServer>[1]) =>
      new Promise<{ url: string; close: () => void }>((done) => {
        const server = createServer(handler);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address() as AddressInfo;
          done({ url: `http://127.0.0.1:${String(address.port)}`, close: () => server.close() });
        });
      });
    const other = await listen((req, res) => {
      seen.push(JSON.stringify(req.headers));
      res.end("{}");
    });
    const origin = await listen((_req, res) => {
      res.writeHead(302, { location: `${other.url}/steal` });
      res.end();
    });
    const c = capture({ GROUNDNOTE_URL: origin.url, GROUNDNOTE_ACCESS_JWT: "eyJ.secret.jwt" });
    c.io.fetch = globalThis.fetch;
    expect(await runCommand(["export", "acme"], c.io, () => noOps)).toBe(1);
    expect(c.err.join("")).toContain("api-unreachable");
    expect([...c.out, ...c.err].join("")).not.toContain("eyJ.secret.jwt");
    expect(seen).toEqual([]);
    origin.close();
    other.close();
  });

  it("reads ~/.config/groundnote/cli.json only with mode 600", async () => {
    const f = await keyedAccessApp();
    const jwt = await person(f);
    const c = capture({}, f);
    const dir = join(c.io.home, ".config", "groundnote");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "cli.json");
    writeFileSync(file, JSON.stringify({ url: "http://localhost:8794", access_jwt: jwt }));
    chmodSync(file, 0o644);
    expect(await runCommand(["export", "acme"], c.io, () => noOps)).toBe(1);
    expect(c.err.join("")).toContain("credentials-file-permissions");
    chmodSync(file, 0o600);
    expect(await runCommand(["export", "acme"], c.io, () => noOps)).toBe(0);
    f.close();
  });

  /** The first `busy` calls answer `503 <code>` with `Retry-After: 60`, every later one goes to the app. */
  function busyThen(c: Captured, busy: number, code: string): { calls: () => number; slept: number[] } {
    let calls = 0;
    const slept: number[] = [];
    const app = c.io.fetch;
    c.io.fetch = (input, init) => {
      calls += 1;
      if (calls > busy) return app(input, init);
      return Promise.resolve(Response.json({ error: code, retry_after_s: 60 }, { status: 503, headers: { "retry-after": "60" } }));
    };
    c.io.sleep = (ms) => {
      slept.push(ms);
      return Promise.resolve();
    };
    return { calls: () => calls, slept };
  }

  it.each(["export-running", "answers-busy"])("waits Retry-After on 503 %s and then writes the archive (D432)", async (code) => {
    const f = await keyedAccessApp();
    const c = capture({ GROUNDNOTE_URL: "http://127.0.0.1:8794", GROUNDNOTE_ACCESS_JWT: await person(f) }, f);
    const busy = busyThen(c, 2, code);

    expect(await runCommand(["export", "acme", "--out", "a.tar.gz.age"], c.io, () => noOps)).toBe(0);

    expect(busy.slept).toEqual([60_000, 60_000]);
    expect(hasAgeHeader(readFileSync(join(c.io.cwd, "a.tar.gz.age")))).toBe(true);
    f.close();
  });

  it("gives up after five waits on 503 export-running, and never waits on another 503", async () => {
    const f = await keyedAccessApp();
    const jwt = await person(f);
    const c = capture({ GROUNDNOTE_URL: "http://127.0.0.1:8794", GROUNDNOTE_ACCESS_JWT: jwt }, f);
    const busy = busyThen(c, 100, "export-running");
    expect(await runCommand(["export", "acme"], c.io, () => noOps)).toBe(1);
    expect([busy.calls(), busy.slept.length]).toEqual([6, 5]);
    expect(c.err.join("")).toContain("export-running");

    const other = capture({ GROUNDNOTE_URL: "http://127.0.0.1:8794", GROUNDNOTE_ACCESS_JWT: jwt }, f);
    const locked = busyThen(other, 100, "scope-locked");
    expect(await runCommand(["export", "acme"], other.io, () => noOps)).toBe(1);
    expect([locked.calls(), locked.slept.length]).toEqual([1, 0]);
    f.close();
  });
});

describe("groundnote backup verify", () => {
  it("exits 3 with --json when a check fails and 1 for an unknown scope", async () => {
    const ops = opsFixture();
    ops.stores.scopes.create("acme");
    const post: OpsCall = async (_method, path, body) => {
      const response = await ops.post(path, body);
      return { status: response.status, body: await response.json() };
    };
    const c = capture({});
    expect(await runCommand(["backup", "verify", "--scope", "acme", "--json"], c.io, () => post)).toBe(3);
    const answer = JSON.parse(c.out.join("")) as { ok: boolean; scopes: { scope: string }[] };
    expect(answer).toMatchObject({ ok: false, scopes: [{ scope: "acme" }] });
    expect(c.err.join("")).toContain("FAILED copy fetch-copy");
    expect(await runCommand(["backup", "verify", "--scope", "beta"], c.io, () => post)).toBe(1);
    expect(c.err.join("")).toContain("scope-unknown");
  });
});

describe("groundnote restore", () => {
  it("refuses --from export, existing targets and needs --to", async () => {
    const lines: string[] = [];
    const io = { env: {}, stdout: (t: string) => lines.push(t), stderr: (t: string) => lines.push(t), serve: () => Promise.resolve() };
    expect(await runCli(["restore", "--scope", "acme", "--to", "/tmp/x.sqlite", "--from", "export"], io)).toBe(2);
    expect(await runCli(["restore", "--scope", "acme"], io)).toBe(2);
    expect(lines.join("")).toContain("--to <path> is required");
  });

  it("restores from the configured copy directory through the CLI (exit 0, then 3 without a copy)", async () => {
    const cwd = tempDir("groundnote-cli-restore-");
    mkdirSync(join(cwd, "data"), { mode: 0o700 });
    const stores = openStores(join(cwd, "data"), ["acme"]);
    stores.scopes.create("acme");
    const directory = join(cwd, "copies");
    mkdirSync(join(directory, "scopes"), { recursive: true });
    execFileSync("sqlite3", [stores.scopes.path("acme"), `.backup '${join(directory, "scopes", "acme.sqlite")}'`]);
    const keys = await keyedDirectory(stores.ops, ["acme"]);
    await seal(join(directory, "scopes", "acme.sqlite"), stores.ops, "acme");
    closeStores(stores);
    const config = { ...validConfig(), scopes: [{ name: "acme", providers_allowed: [] }], backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } };
    writeFileSync(join(cwd, "groundnote.json"), JSON.stringify(config));
    const c = capture({ GROUNDNOTE_CONFIG: join(cwd, "groundnote.json"), GROUNDNOTE_DATA_DIR: "data", GROUNDNOTE_KEY_DIR: keys.root ?? "" });
    c.io.cwd = cwd;
    expect(await runCommand(["restore", "--scope", "acme", "--to", "out.sqlite"], c.io, () => noOps)).toBe(0);
    expect(existsSync(join(cwd, "out.sqlite"))).toBe(true);
    rmSync(join(directory, "scopes", "acme.sqlite.age"));
    expect(await runCommand(["restore", "--scope", "acme", "--to", "out2.sqlite"], c.io, () => noOps)).toBe(3);
    expect(c.err.join("")).toContain("FAILED fetch-copy");
    expect(existsSync(join(cwd, "out2.sqlite"))).toBe(false);
  });

  it("--ops: refuses what belongs to a scope, restores a signed copy, and refuses one that proves nothing", async () => {
    const cwd = tempDir("groundnote-cli-restore-");
    mkdirSync(join(cwd, "data"), { mode: 0o700 });
    const stores = openStores(join(cwd, "data"), ["acme"]);
    const directory = join(cwd, "copies");
    mkdirSync(directory, { recursive: true });
    const copy = join(directory, "ops.sqlite");
    stores.ops.db.prepare("VACUUM INTO ?").run(copy);
    const keys = await keyedDirectory(stores.ops, ["acme"]);
    await seal(copy, stores.ops, INSTANCE_KEY);
    closeStores(stores);
    const config = { ...validConfig(), scopes: [{ name: "acme", providers_allowed: [] }], backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } };
    writeFileSync(join(cwd, "groundnote.json"), JSON.stringify(config));
    const c = capture({ GROUNDNOTE_CONFIG: join(cwd, "groundnote.json"), GROUNDNOTE_DATA_DIR: "data", GROUNDNOTE_KEY_DIR: keys.root ?? "" });
    c.io.cwd = cwd;
    expect(await runCommand(["restore", "--ops", "--scope", "acme", "--to", "x.sqlite"], c.io, () => noOps)).toBe(2);
    expect(await runCommand(["restore", "--ops", "--to", "ops.sqlite", "--json"], c.io, () => noOps)).toBe(0);
    expect(existsSync(join(cwd, "ops.sqlite"))).toBe(true);
    expect(c.err.join("")).toContain("restored ops.sqlite");
    rmSync(join(directory, "ops.sqlite.age.mac"));
    expect(await runCommand(["restore", "--ops", "--to", "ops2.sqlite"], c.io, () => noOps)).toBe(3);
    expect(c.err.join("")).toContain("FAILED fetch-copy: copy-unauthenticated");
    expect(existsSync(join(cwd, "ops2.sqlite"))).toBe(false);
  });

  it("an ops.sqlite that cannot be read ends the command by name, in both forms, before a key is loaded", async () => {
    const cwd = tempDir("groundnote-cli-restore-");
    mkdirSync(join(cwd, "data"), { mode: 0o700 });
    const stores = openStores(join(cwd, "data"), ["acme"]);
    stores.scopes.create("acme");
    const directory = join(cwd, "copies");
    mkdirSync(join(directory, "scopes"), { recursive: true });
    const keys = await keyedDirectory(stores.ops, ["acme"]);
    closeStores(stores);
    const config = { ...validConfig(), scopes: [{ name: "acme", providers_allowed: [] }], backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } };
    writeFileSync(join(cwd, "groundnote.json"), JSON.stringify(config));
    const c = capture({ GROUNDNOTE_CONFIG: join(cwd, "groundnote.json"), GROUNDNOTE_DATA_DIR: "data", GROUNDNOTE_KEY_DIR: keys.root ?? "" });
    c.io.cwd = cwd;
    writeFileSync(join(cwd, "garbage.sqlite"), "x".repeat(4096));
    for (const form of [["--scope", "acme"], ["--ops"]]) {
      for (const journal of ["garbage.sqlite", "absent.sqlite"]) {
        c.err.length = 0;
        expect(await runCommand(["restore", ...form, "--to", "out.sqlite", "--journal", journal], c.io, () => noOps), `${form[0] ?? ""} ${journal}`).not.toBe(0);
        expect(c.err.join("")).toContain("journal-unreadable");
      }
    }
    writeFileSync(join(cwd, "data", "ops.sqlite"), "x".repeat(4096));
    rmSync(join(cwd, "data", "ops.sqlite-wal"), { force: true });
    rmSync(join(cwd, "data", "ops.sqlite-shm"), { force: true });
    for (const form of [["--scope", "acme"], ["--ops"]]) {
      c.err.length = 0;
      expect(await runCommand(["restore", ...form, "--to", "out.sqlite"], c.io, () => noOps)).not.toBe(0);
      expect(c.err.join("")).toContain("journal-unreadable");
    }
    expect(existsSync(join(cwd, "out.sqlite"))).toBe(false);
  });

  it("restore does not count a key that ops.sqlite records as discarded, even with its file left behind", async () => {
    const cwd = tempDir("groundnote-cli-");
    mkdirSync(join(cwd, "data"), { mode: 0o700 });
    const stores = openStores(join(cwd, "data"), ["acme"]);
    stores.scopes.create("acme");
    const directory = join(cwd, "copies");
    mkdirSync(join(directory, "scopes"), { recursive: true });
    execFileSync("sqlite3", [stores.scopes.path("acme"), `.backup '${join(directory, "scopes", "acme.sqlite")}'`]);
    const keys = await keyedDirectory(stores.ops, ["acme"]);
    await seal(join(directory, "scopes", "acme.sqlite"), stores.ops, "acme");
    const old = stores.ops.currentKeyId("acme") ?? "";
    const next = await addKey(keys, "acme");
    stores.ops.rotateKey({ scope: "acme", keyId: next.keyId, recipient: next.recipient });
    const config = { ...validConfig(), scopes: [{ name: "acme", providers_allowed: [] }], backup: { kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 } };
    writeFileSync(join(cwd, "groundnote.json"), JSON.stringify(config));
    const c = capture({ GROUNDNOTE_CONFIG: join(cwd, "groundnote.json"), GROUNDNOTE_DATA_DIR: "data", GROUNDNOTE_KEY_DIR: keys.root ?? "" });
    c.io.cwd = cwd;
    expect(await runCommand(["restore", "--scope", "acme", "--to", "before.sqlite"], c.io, () => noOps)).toBe(0);
    stores.ops.discardKey("acme", old);
    closeStores(stores);
    expect(keys.present("acme", old)).toBe(true);
    expect(await runCommand(["restore", "--scope", "acme", "--to", "after.sqlite"], c.io, () => noOps)).toBe(3);
    expect(c.err.join("")).toContain("FAILED fetch-copy: copy-unauthenticated");
    expect(existsSync(join(cwd, "after.sqlite"))).toBe(false);
  });
});
