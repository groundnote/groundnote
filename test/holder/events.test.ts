import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadHolderConfig } from "../../src/holder/config.js";
import { HolderEvent, Notifier, SPOOL_FILE } from "../../src/holder/events.js";
import { hostOnThisMachine, startHeartbeat } from "../../src/holder/heartbeat.js";
import { httpsTransport, type HttpsResult, type HttpsTransport } from "../../src/holder/https.js";
import { openState, readSpool } from "../../src/holder/state.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { tempDir } from "../support/db.js";

// Heartbeat, notifier events and the holder's file (architecture.md §16.14 4d-2, F4, V5). The HTTPS server binds
// 127.0.0.1, the address the transport dials; its pair is invented.

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const seen: Seen[] = [];
let server: Server;
let base: string;
let transport: HttpsTransport;

beforeAll(async () => {
  const tls = generateChannelTls(new Date());
  server = createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      if (req.url === "/moved") res.writeHead(302, { location: "/elsewhere" }).end();
      else if (req.url === "/down") res.writeHead(503).end();
      else res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  transport = httpsTransport({ trust: { ca: tls.certPem, checkServerIdentity: () => undefined } });
});

afterAll(async () => {
  await new Promise((done) => server.close(done));
});

function waitFor(count: number): Promise<void> {
  return new Promise((done) => {
    const tick = (): void => {
      if (seen.length >= count) done();
      else setTimeout(tick, 10);
    };
    tick();
  });
}

describe("heartbeat (P18, F4, V5)", () => {
  it("is a plain GET of the URL as configured: no body, no header of its own, no User-Agent", async () => {
    seen.length = 0;
    const beat = startHeartbeat({ url: `${base}/ping/invented-check`, transport, log: jsonLogger(() => undefined), intervalMs: 60_000 });
    await waitFor(1);
    beat.stop();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe("/ping/invented-check");
    expect(seen[0]?.body).toBe("");
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual(["connection", "host"]);
  });

  it("does not follow a redirect and counts it as a failed ping; it stops with the process", async () => {
    seen.length = 0;
    const lines: string[] = [];
    const beat = startHeartbeat({ url: `${base}/moved`, transport, log: jsonLogger((line) => lines.push(line)), intervalMs: 30 });
    await waitFor(2);
    beat.stop();
    const count = seen.length;
    await new Promise((done) => setTimeout(done, 120));
    expect(seen.length).toBe(count);
    expect(seen.every((request) => request.url === "/moved")).toBe(true);
    expect(lines.some((line) => line.includes('"holder-heartbeat-failed"') && line.includes('"status":302'))).toBe(true);
    expect(lines.join("")).not.toContain("moved");
  });
});

describe("notifier events (proposal §5.7)", () => {
  it("an event carries code, instance, scope, holder, op, ref, reason and time, and no other field", async () => {
    seen.length = 0;
    const state = openState({ dir: join(tempDir("holder-events-"), "state"), instance: "inst-a", now: new Date(), uid: process.getuid?.() ?? -1 });
    const notifier = new Notifier({ url: `${base}/events`, instance: "inst-a", holder: "h-abcd1234", transport, state, now: () => new Date("2026-11-12T10:00:00.000Z") });
    await notifier.emit({ code: "sealed-holder-stop", scope: "acme" });
    state.release();
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ v: 1, code: "sealed-holder-stop", instance: "inst-a", holder: "h-abcd1234", scope: "acme", op: null, ref: null, reason: null, at: "2026-11-12T10:00:00.000Z" });
    expect(HolderEvent.safeParse({ ...JSON.parse(seen[0]?.body ?? ""), label: "Invented Name" }).success).toBe(false);
    expect(readSpool(state.dir, SPOOL_FILE)).toEqual([]);
  });

  it("is spooled while the notifier is down and sent in order once it is back", async () => {
    seen.length = 0;
    const state = openState({ dir: join(tempDir("holder-spool-"), "state"), instance: "inst-a", now: new Date(), uid: process.getuid?.() ?? -1 });
    let up = false;
    const flaky: HttpsTransport = async (request): Promise<HttpsResult> => (up ? transport(request) : { ok: false, status: null });
    const notifier = new Notifier({ url: `${base}/events`, instance: "inst-a", holder: "h-abcd1234", transport: flaky, state, now: () => new Date() });
    await notifier.emit({ code: "sealed-holder-fresh" });
    await notifier.emit({ code: "sealed-holder-stop" });
    expect(readSpool(state.dir, SPOOL_FILE).map((line) => (JSON.parse(line) as { code: string }).code)).toEqual(["sealed-holder-fresh", "sealed-holder-stop"]);
    up = true;
    await notifier.flush();
    state.release();
    expect(seen.map((request) => (JSON.parse(request.body) as { code: string }).code)).toEqual(["sealed-holder-fresh", "sealed-holder-stop"]);
    expect(readSpool(state.dir, SPOOL_FILE)).toEqual([]);
  });
});

describe("the holder's file and the self-check", () => {
  const valid = {
    instance: "inst-a",
    holder: "h-abcd1234",
    kind: "always-on",
    host: { url: "https://10.0.0.2:8443", channel_spki_sha256: "a".repeat(64) },
    auth_key: "/invented/auth",
    signing_key: "/invented/signing",
    ssh_keygen: "/usr/bin/ssh-keygen",
    state_dir: "/invented/state",
    heartbeat: { deadman_url: "https://10.0.0.9/ping/abc" },
    notifier_url: "https://10.0.0.8/hook",
  };

  function load(value: unknown): string {
    const path = join(tempDir("holder-config-"), "groundnote-holder.json");
    writeFileSync(path, JSON.stringify(value));
    try {
      loadHolderConfig(path);
      return "ok";
    } catch (error) {
      return error instanceof Error ? error.message : "";
    }
  }

  it("takes the base keys and refuses an http URL, a key of a later sub-PR and a relative path; never prints a value", () => {
    expect(load(valid)).toBe("ok");
    const http = load({ ...valid, heartbeat: { deadman_url: "http://10.0.0.9/ping/secret-token" } });
    expect(http).toContain("sealed-holder-config-invalid");
    expect(http).not.toContain("secret-token");
    expect(load({ ...valid, notifier_url: "http://10.0.0.8/hook" })).toContain("notifier_url");
    expect(load({ ...valid, identity: "/invented/identity" })).toContain("sealed-holder-config-invalid");
    expect(load({ ...valid, state_dir: "state" })).toContain("state_dir");
    expect(load({ ...valid, host: { ...valid.host, url: "https://10.0.0.2:8443/path" } })).toContain("host.url");
  });

  it("warns when the host resolves to loopback or to an own address (S7)", async () => {
    expect(await hostOnThisMachine("127.0.0.1")).toBe(true);
    expect(await hostOnThisMachine("10.9.9.9", () => Promise.resolve(["10.9.9.9"]), () => ["10.9.9.9"])).toBe(true);
    expect(await hostOnThisMachine("10.9.9.9", () => Promise.resolve(["10.9.9.9"]), () => ["10.0.0.5"])).toBe(false);
  });
});
