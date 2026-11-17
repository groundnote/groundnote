import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadHolderConfig } from "../../src/holder/config.js";
import { HolderEvent, holderEvent, SPOOL_FILE } from "../../src/holder/event-schema.js";
import { alarmEvents, BoundedOnce, MAX_ALARM_EVENTS, Notifier } from "../../src/holder/events.js";
import { hostOnThisMachine, startHeartbeat } from "../../src/holder/heartbeat.js";
import { httpsTransport, type HttpsResult, type HttpsTransport } from "../../src/holder/https.js";
import type { PinAlarm } from "../../src/holder/pins.js";
import { endRun } from "../../src/holder/run.js";
import { openState, readSpool, type OpenedState } from "../../src/holder/state.js";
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

function stateOf(prefix: string): OpenedState {
  return openState({ dir: join(tempDir(prefix), "state"), instance: "inst-a", holder: "h-abcd1234", now: new Date(), uid: process.getuid?.() ?? -1, host: { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) } });
}

const alive = (): boolean => true;

describe("heartbeat (P18, F4, V5)", () => {
  it("is a plain GET of the URL as configured: no body, no header of its own, no User-Agent", async () => {
    seen.length = 0;
    const beat = startHeartbeat({ url: `${base}/ping/invented-check`, transport, log: jsonLogger(() => undefined), alive, intervalMs: 60_000 });
    await waitFor(1);
    beat.stop();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe("/ping/invented-check");
    expect(seen[0]?.body).toBe("");
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual(["connection", "host"]);
  });

  // R3 of the 4d-2 review: the interval is a fake timer and every transport call is counted and awaited, so no
  // assertion depends on how fast a loaded machine answers.
  it("does not follow a redirect and counts it as a failed ping; it stops with the process", async () => {
    seen.length = 0;
    const lines: string[] = [];
    const pings = counted();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const beat = startHeartbeat({ url: `${base}/moved`, transport: pings.transport, log: jsonLogger((line) => lines.push(line)), alive, intervalMs: 30 });
      vi.advanceTimersByTime(30);
      await pings.settled();
      beat.stop();
      vi.advanceTimersByTime(3_000);
      await pings.settled();
      expect(pings.calls()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
    expect(seen.map((request) => request.url)).toEqual(["/moved", "/moved"]);
    expect(lines.filter((line) => line.includes('"holder-heartbeat-failed"') && line.includes('"status":302'))).toHaveLength(2);
    expect(lines.join("")).not.toContain("moved");
  });

  it("is withheld while the holder's loop did not finish a round in its time (S2)", async () => {
    seen.length = 0;
    const lines: string[] = [];
    let healthy = false;
    const pings = counted();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const beat = startHeartbeat({ url: `${base}/ping/withheld`, transport: pings.transport, log: jsonLogger((line) => lines.push(line)), alive: () => healthy, intervalMs: 20 });
      vi.advanceTimersByTime(40);
      expect(pings.calls()).toBe(0);
      expect(lines.filter((line) => line.includes('"holder-heartbeat-withheld"'))).toHaveLength(3);
      healthy = true;
      vi.advanceTimersByTime(20);
      beat.stop();
      await pings.settled();
      expect(pings.calls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect(seen.map((request) => request.url)).toEqual(["/ping/withheld"]);
  });
});

/** The shared transport, with every call counted and kept, so a test can await the pings in flight. */
function counted(): { transport: HttpsTransport; calls: () => number; settled: () => Promise<void> } {
  const flying: Promise<HttpsResult>[] = [];
  return {
    transport: (input) => {
      const call = transport(input);
      flying.push(call);
      return call;
    },
    calls: () => flying.length,
    settled: async () => {
      await Promise.all(flying);
    },
  };
}

describe("the end of a run (S9/R7 of the 4d-2 review)", () => {
  it("cuts a send that hangs, frees the lock at once, and nothing writes into state_dir after release", async () => {
    const state = stateOf("holder-end-");
    const end = new AbortController();
    let posts = 0;
    // A notifier that never answers until the request is cut, and then claims success: the worst case for the spool.
    const hanging: HttpsTransport = (input) =>
      new Promise((done) => {
        posts += 1;
        if (input.signal?.aborted === true) done({ ok: true, status: 200 });
        input.signal?.addEventListener(
          "abort",
          () => {
            done({ ok: true, status: 200 });
          },
          { once: true },
        );
      });
    const notifier = new Notifier({ url: `${base}/events`, instance: "inst-a", holder: "h-abcd1234", transport: hanging, state, now: () => new Date(), signal: end.signal });
    const emitted = notifier.emit({ code: "sealed-holder-stop", reason: "set" });
    while (posts === 0) await new Promise((done) => setTimeout(done, 5));
    // Without the signal at the transport the end would wait for ever; the bound only tells the two apart.
    const ended = await Promise.race([endRun({ end, notifier, state }).then(() => "ended"), new Promise((done) => setTimeout(() => { done("hangs"); }, 5_000))]);
    expect(ended).toBe("ended");
    await emitted;
    openState({ dir: state.dir, instance: "inst-a", holder: "h-abcd1234", now: new Date(), uid: process.getuid?.() ?? -1, host: { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) } }).release();
    await expect(state.appendSpool(SPOOL_FILE, "{}")).rejects.toThrow("sealed-holder-state-released");
    await expect(state.rewriteSpool(SPOOL_FILE, [])).rejects.toThrow("sealed-holder-state-released");
  });
});

describe("notifier events (proposal §5.7)", () => {
  it("an event carries code, instance, scope, holder, op, ref, reason, count and time, and no other field", async () => {
    seen.length = 0;
    const state = stateOf("holder-events-");
    await state.rewriteSpool(SPOOL_FILE, []);
    const notifier = new Notifier({ url: `${base}/events`, instance: "inst-a", holder: "h-abcd1234", transport, state, now: () => new Date("2026-11-12T10:00:00.000Z") });
    await notifier.emit({ code: "sealed-holder-stop", scope: "acme" });
    state.release();
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ v: 1, code: "sealed-holder-stop", instance: "inst-a", holder: "h-abcd1234", scope: "acme", op: null, ref: null, reason: null, count: null, fields: null, manifest: null, at: "2026-11-12T10:00:00.000Z" });
    expect(HolderEvent.safeParse({ ...JSON.parse(seen[0]?.body ?? ""), label: "Invented Name" }).success).toBe(false);
    expect(readSpool(state.dir, SPOOL_FILE)).toEqual([]);
  });

  it("carries fields and manifest of the integrity gate, v 1, field names only and never a value (4f-1e-2b-2 point 2)", () => {
    const from = { instance: "inst-a", holder: "h-abcd1234", at: new Date("2026-11-17T10:00:00.000Z") };
    expect(holderEvent({ code: "sealed-manifest-mismatch", reason: "values", fields: ["image", "files"] }, from)).toMatchObject({ v: 1, fields: ["image", "files"], manifest: null });
    expect(holderEvent({ code: "sealed-manifest-accepted", reason: "after-fresh", manifest: { seq: 7, at: "2026-11-17T09:55:00.000Z" } }, from)).toMatchObject({ v: 1, fields: null, manifest: { seq: 7, at: "2026-11-17T09:55:00.000Z" } });
    const event = holderEvent({ code: "sealed-manifest-mismatch", reason: "values", fields: ["image"] }, from);
    expect(HolderEvent.safeParse({ ...event, fields: ["sha256:invented-value"] }).success).toBe(false);
    expect(HolderEvent.safeParse({ ...event, manifest: { seq: 7, at: "2026-11-17T09:55:00.000Z", sha256: "c".repeat(64) } }).success).toBe(false);
  });

  it("is spooled while the notifier is down and sent in order once it is back; the fresh start's event goes first", async () => {
    seen.length = 0;
    const state = stateOf("holder-spool-");
    let up = false;
    const flaky: HttpsTransport = async (request): Promise<HttpsResult> => (up ? transport(request) : { ok: false, status: null });
    const notifier = new Notifier({ url: `${base}/events`, instance: "inst-a", holder: "h-abcd1234", transport: flaky, state, now: () => new Date() });
    await notifier.emit({ code: "sealed-epoch-pinned" });
    await notifier.emit({ code: "sealed-holder-stop" });
    const codes = (lines: readonly string[]): string[] => lines.map((line) => (JSON.parse(line) as { code: string }).code);
    expect(codes(readSpool(state.dir, SPOOL_FILE))).toEqual(["sealed-holder-fresh", "sealed-epoch-pinned", "sealed-holder-stop"]);
    up = true;
    await Promise.all([notifier.flush(), notifier.flush()]);
    state.release();
    expect(codes(seen.map((request) => request.body))).toEqual(["sealed-holder-fresh", "sealed-epoch-pinned", "sealed-holder-stop"]);
    expect(readSpool(state.dir, SPOOL_FILE)).toEqual([]);
  });
});

describe("alarms of a poll (S1)", () => {
  const alarm = (code: string, scope: string, epoch = 1): PinAlarm => ({ code, scope, tier: "strict", epoch });

  it("several alarms of one code become one event with their count, and a repeat in the process is not sent again", () => {
    const once = new BoundedOnce();
    const first = alarmEvents([alarm("sealed-chain-fork", "acme"), alarm("sealed-chain-fork", "beta"), alarm("sealed-signature-invalid", "acme")], once);
    expect(first).toEqual([{ code: "sealed-chain-fork", count: 2 }, { code: "sealed-signature-invalid", scope: "acme" }]);
    expect(alarmEvents([alarm("sealed-chain-fork", "acme", 7)], once)).toEqual([]);
  });

  it("beyond the cap of codes the rest is one event, and the memory of alarms stays bounded", () => {
    const many = Array.from({ length: MAX_ALARM_EVENTS + 5 }, (_, i) => alarm(`sealed-invented-${String(i)}`, "acme"));
    const events = alarmEvents(many, new BoundedOnce());
    expect(events).toHaveLength(MAX_ALARM_EVENTS + 1);
    expect(events.at(-1)).toEqual({ code: "sealed-holder-alarms", count: 5 });
    const bounded = new BoundedOnce(3);
    for (let i = 0; i < 50; i += 1) bounded.first(`key-${String(i)}`);
    expect(bounded.size).toBe(3);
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
    identity: "/invented/identity",
    age: { bin: "/invented/libexec/age", plugin: "/invented/libexec/age-plugin-se" },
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

  it("takes the base keys with identity and age (4e-2) and refuses an http URL, a key of a later sub-PR and a relative path; never prints a value", () => {
    expect(load(valid)).toBe("ok");
    const http = load({ ...valid, heartbeat: { deadman_url: "http://10.0.0.9/ping/secret-token" } });
    expect(http).toContain("sealed-holder-config-invalid");
    expect(http).not.toContain("secret-token");
    expect(load({ ...valid, notifier_url: "http://10.0.0.8/hook" })).toContain("notifier_url");
    expect(load({ ...valid, caps: {} })).toContain("sealed-holder-config-invalid");
    expect(load({ ...valid, identity: "identity" })).toContain("identity");
    expect(load({ ...valid, age: { bin: "/invented/age" } })).toContain("age.plugin");
    expect(load({ ...valid, age: { ...valid.age, plugin: "age-plugin-se" } })).toContain("age.plugin");
    expect(load({ ...valid, age: { ...valid.age, extra: "/invented/x" } })).toContain("sealed-holder-config-invalid");
    expect(load({ ...valid, state_dir: "state" })).toContain("state_dir");
    expect(load({ ...valid, host: { ...valid.host, url: "https://10.0.0.2:8443/path" } })).toContain("host.url");
  });

  it("takes only an instance name of groundnote.json: no slash, no dots", () => {
    expect(load({ ...valid, instance: "../other" })).toContain("instance");
    expect(load({ ...valid, instance: "a/b" })).toContain("instance");
    expect(load({ ...valid, instance: ".." })).toContain("instance");
  });

  it("warns when the host resolves to loopback or to an own address (S7); a name that does not resolve is unknown, never a stop (S5)", async () => {
    expect(await hostOnThisMachine("127.0.0.1")).toBe(true);
    expect(await hostOnThisMachine("10.9.9.9", () => Promise.resolve(["10.9.9.9"]), () => ["10.9.9.9"])).toBe(true);
    expect(await hostOnThisMachine("10.9.9.9", () => Promise.resolve(["10.9.9.9"]), () => ["10.0.0.5"])).toBe(false);
    const unresolved = (): Promise<string[]> => Promise.reject(Object.assign(new Error("invented"), { code: "ENOTFOUND" }));
    expect(await hostOnThisMachine("10.9.9.9", unresolved)).toBeNull();
  });
});
