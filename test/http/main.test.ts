import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { startService, type Running } from "../../src/main.js";
import { generateChannelTls, spkiSha256, writeChannelTls } from "../../src/keys/channel-tls.js";
import { KeyDirectory } from "../../src/keys/directory.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { validConfig } from "../support/config.js";
import { OpsStore } from "../../src/db/ops-store.js";
import { REDACTED_TEXT } from "../../src/db/redaction-columns.js";
import { canaryWord, RULE, seedCanary } from "../support/canary.js";
import { closeStores, NOW, openStores, tempDir } from "../support/db.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { chainKeys, pinEpoch, strictSet } from "../support/sealed-chain.js";
import { randomSecret } from "../support/secrets.js";
import { CHALLENGE, devEnv } from "./fixture.js";

const running: Running[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.close();
});

/** The SPKI pin of the certificate the channel presents; only the pin is compared, as a holder does. */
function tlsPin(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const peer = socket.getPeerX509Certificate();
      socket.end();
      if (peer === undefined) reject(new Error("no peer certificate"));
      else resolve(spkiSha256(peer));
    });
    socket.once("error", reject);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

function opsStatus(socketPath: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, path: "/ops/status", headers: { authorization: `Bearer ${token}` } }, (response) => {
      response.resume();
      response.once("end", () => {
        resolve(response.statusCode ?? 0);
      });
    });
    request.once("error", reject);
    request.end();
  });
}

function opsGet(socketPath: string, token: string, path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // No shared agent: a kept-alive socket of a service this test stopped would be reused and fail with EPIPE.
    const request = httpRequest({ socketPath, path, agent: false, headers: { authorization: `Bearer ${token}` } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      });
    });
    request.once("error", reject);
    request.end();
  });
}

function opsPost(socketPath: string, token: string, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) };
    const request = httpRequest({ socketPath, path, method: "POST", headers }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        text += chunk;
      });
      response.once("end", () => {
        resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as unknown });
      });
    });
    request.once("error", reject);
    request.end(payload);
  });
}

describe("groundnote serve", () => {
  it.each([
    ["dev-token", devEnv(), 201],
    ["cloudflare-access", { GROUNDNOTE_AUTH_MODE: "cloudflare-access", GROUNDNOTE_OPS_TOKEN: randomSecret(), GROUNDNOTE_SESSION_SECRET: randomSecret() }, 400],
  ])("hands the auth mode of the environment to the ops listener: an agent-bearer grant in %s mode (architecture.md §5.4, G2)", async (_mode, env, status) => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    writeFileSync(configPath, JSON.stringify(validConfig()));
    const service = await startService({ ...env, GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: join(dir, "data"), GROUNDNOTE_PORT: String(await freePort()) });
    running.push(service);
    const token = env.GROUNDNOTE_OPS_TOKEN ?? "";
    expect((await opsPost(service.opsSocket, token, "/ops/scopes", { name: "acme" })).status).toBe(201);
    const answer = await opsPost(service.opsSocket, token, "/ops/grants", { kind: "agent", auth: "agent-bearer", scopes: ["acme"], expires_in_days: 7 });
    expect(answer.status).toBe(status);
    if (status === 400) expect(answer.body).toEqual({ error: "agent-bearer-needs-dev-token" });
    else expect(answer.body).toMatchObject({ id: "agent:1", token: expect.stringMatching(/^gna_/) as unknown });
    const access = await opsPost(service.opsSocket, token, "/ops/grants", { kind: "agent", auth: "access-agent", common_name: "runner.access", scopes: ["acme"], expires_in_days: 7 });
    expect(access.status).toBe(201);
  });

  it("replays the journal when a scope opens: the wiring of afterOpen", async () => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    writeFileSync(configPath, JSON.stringify(validConfig()));
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const word = canaryWord();
    const stores = openStores(dataDir);
    stores.scopes.create("acme");
    seedCanary(stores.scopes.open("acme"), word);
    stores.scopes.recordWrite("acme");
    stores.ops.journalRedactions([{ id: "acme-t0001", scope: "acme", seq: 1, target: `rule/${RULE}`, category: "erasure-request", decidedBy: "person:1", decidedByIdentity: "a@example.org", redactedAt: NOW.toISOString(), rotateRequested: false }]);
    closeStores(stores);
    chmodSync(join(dataDir, "scopes"), 0o700);
    chmodSync(join(dataDir, "scopes", "acme.sqlite"), 0o600);
    chmodSync(join(dataDir, "ops.sqlite"), 0o600);

    const env = devEnv();
    const service = await startService({ ...env, GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: dataDir, GROUNDNOTE_PORT: String(await freePort()) });
    running.push(service);
    expect(await opsStatus(service.opsSocket, env.GROUNDNOTE_OPS_TOKEN ?? "")).toBe(200);
    await running.splice(0)[0]?.close();

    const after = openStores(dataDir);
    expect(after.ops.purgeState("acme-t0001")).toBe("litestream");
    const db = after.scopes.open("acme");
    expect(db.prepare("SELECT statement FROM current_version WHERE rule_id = ?").get(RULE)).toEqual({ statement: REDACTED_TEXT });
    closeStores(after);
  });

  it("removes the work folders of a killed process before it opens anything, and leaves a restore alone", async () => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    writeFileSync(configPath, JSON.stringify(validConfig()));
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const killed = [".backup-a", ".verify-b", ".probe-c", ".eval-d"];
    for (const name of killed) {
      mkdirSync(join(dataDir, name), { mode: 0o700 });
      writeFileSync(join(dataDir, name, "copy.sqlite"), "plaintext", { mode: 0o600 });
    }
    writeFileSync(join(dataDir, ".acme.restore-1"), "another process", { mode: 0o600 });
    const service = await startService({ ...devEnv(), GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: dataDir, GROUNDNOTE_PORT: String(await freePort()) });
    running.push(service);
    const left = readdirSync(dataDir);
    for (const name of killed) expect(left).not.toContain(name);
    expect(left).toContain(".acme.restore-1");
  });

  it("books unbooked reranker usage when it stops", async () => {
    const flush = vi.spyOn(RerankStage.prototype, "flush");
    const closeOps = vi.spyOn(OpsStore.prototype, "close");
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    writeFileSync(configPath, JSON.stringify(validConfig()));
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const service = await startService({ ...devEnv(), GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: dataDir, GROUNDNOTE_PORT: String(await freePort()) });
    expect(flush).not.toHaveBeenCalled();
    await service.close();
    expect(flush).toHaveBeenCalledOnce();
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(closeOps.mock.invocationCallOrder.at(-1) ?? 0);
    flush.mockRestore();
    closeOps.mockRestore();
  });

  it("starts the public listener next to the ops listener", async () => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    writeFileSync(configPath, JSON.stringify(validConfig()));
    const port = await freePort();
    const service = await startService({
      ...devEnv(),
      GROUNDNOTE_CONFIG: configPath,
      GROUNDNOTE_DATA_DIR: join(dir, "data"),
      GROUNDNOTE_PORT: String(port),
    });
    running.push(service);
    expect(service.publicPort).toBe(port);
    expect(service.opsSocket).toBe(join(dir, "data", "ops.sock"));

    const health = await fetch(`http://127.0.0.1:${String(port)}/health`);
    expect(await health.json()).toMatchObject({ ok: true, service: "groundnote", instance: "example" });
    const mcp = await fetch(`http://127.0.0.1:${String(port)}/mcp`, { method: "POST" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toBe(CHALLENGE);
    const ops = await fetch(`http://127.0.0.1:${String(port)}/ops/scopes`, { method: "POST" });
    expect(ops.status).toBe(404);
  });

  it("refuses to start with the sealed block when ssh-keygen is missing, and starts with it present", async () => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    const base = validConfig();
    writeFileSync(configPath, JSON.stringify({ ...base, sealed: { scopes: { [parseConfig(base).scopes[0]?.name ?? ""]: { tier: "strict" } }, kinds: {} } }));
    const dev = devEnv();
    const env = { ...dev, GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: join(dir, "data") };
    const missing = join(dir, "no-ssh-keygen");
    await expect(startService({ ...env, GROUNDNOTE_PORT: String(await freePort()) }, missing)).rejects.toMatchObject({ reason: "sealed-ssh-keygen-missing" });
    expect(readdirSync(join(dir, "data"))).not.toContain("ops.sock");
    expect(existsSync(join(dir, "data", "ops.sqlite"))).toBe(false);

    const service = await startService({ ...env, GROUNDNOTE_PORT: String(await freePort()) }, KEYGEN);
    running.push(service);
    expect(await opsStatus(service.opsSocket, dev.GROUNDNOTE_OPS_TOKEN ?? "")).toBe(200);
  });

  it("opens no key-holder channel and serves no verification without the sealed block (16.14 4e-1)", async () => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    writeFileSync(configPath, JSON.stringify(validConfig()));
    const dev = devEnv();
    const service = await startService({ ...dev, GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: join(dir, "data"), GROUNDNOTE_PORT: String(await freePort()) }, KEYGEN);
    running.push(service);
    const scope = parseConfig(validConfig()).scopes[0]?.name ?? "";
    expect(await opsGet(service.opsSocket, dev.GROUNDNOTE_OPS_TOKEN ?? "", "/ops/keyholders")).toEqual({ error: "sealed-off" });
    expect(await opsGet(service.opsSocket, dev.GROUNDNOTE_OPS_TOKEN ?? "", `/ops/sealed/${scope}/verification`)).toEqual({ error: "sealed-off" });
  });

  it("keeps the key-holder channel closed without its TLS key and opens it on sealed.channel.listen once the CLI wrote one (D439)", async () => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    const base = validConfig();
    // A port freed by `freePort` comes back at once, so the two ports are taken apart before either service binds.
    const publicPort = String(await freePort());
    let channelPort = await freePort();
    while (String(channelPort) === publicPort) channelPort = await freePort();
    const sealed = { scopes: { [parseConfig(base).scopes[0]?.name ?? ""]: { tier: "strict" } }, kinds: {}, channel: { listen: { host: "127.0.0.1", port: channelPort } } };
    writeFileSync(configPath, JSON.stringify({ ...base, sealed }));
    const dev = devEnv();
    const keyDir = join(dir, "keys");
    const env = { ...dev, GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: join(dir, "data"), GROUNDNOTE_KEY_DIR: keyDir };
    const closed = await startService({ ...env, GROUNDNOTE_PORT: publicPort }, KEYGEN);
    expect(await opsGet(closed.opsSocket, dev.GROUNDNOTE_OPS_TOKEN ?? "", "/ops/keyholders")).toEqual({ holders: [], channel: { state: "closed", code: "sealed-channel-tls-missing" } });
    await expect(tlsPin(channelPort)).rejects.toThrow();
    await closed.close();

    const tls = generateChannelTls(new Date());
    writeChannelTls(new KeyDirectory(keyDir), tls, false);
    const open = await startService({ ...env, GROUNDNOTE_PORT: publicPort }, KEYGEN);
    running.push(open);
    expect(await opsGet(open.opsSocket, dev.GROUNDNOTE_OPS_TOKEN ?? "", "/ops/keyholders")).toEqual({
      holders: [],
      channel: { state: "open", listen: `127.0.0.1:${String(channelPort)}`, spki_sha256: tls.spki_sha256, not_after: tls.not_after },
    });
    expect(await tlsPin(channelPort)).toBe(tls.spki_sha256);
    running.splice(running.indexOf(open), 1);
    await open.close();
    await expect(tlsPin(channelPort)).rejects.toThrow();
  });

  it("refuses a scope that holds sealed rows outside sealed.scopes before it opens the ops store or a scope", async () => {
    const dir = tempDir("groundnote-main-");
    const configPath = join(dir, "groundnote.json");
    writeFileSync(configPath, JSON.stringify(validConfig()));
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const stores = openStores(dataDir);
    stores.scopes.create("acme");
    const keys = await chainKeys();
    await pinEpoch(stores.scopes.open("acme"), keys, strictSet(keys, 1));
    closeStores(stores);
    const file = join(dataDir, "scopes", "acme.sqlite");
    const before = readFileSync(file);
    const openOps = vi.spyOn(OpsStore, "open");
    await expect(startService({ ...devEnv(), GROUNDNOTE_CONFIG: configPath, GROUNDNOTE_DATA_DIR: dataDir, GROUNDNOTE_PORT: String(await freePort()) })).rejects.toMatchObject({
      reason: "sealed-scope-removed",
    });
    expect(openOps).not.toHaveBeenCalled();
    // Read only: SQLite leaves an empty `-wal` beside the file, but not one byte of the file changed.
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0).toBe(0);
    openOps.mockRestore();
  });
});
