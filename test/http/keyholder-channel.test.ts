import { randomBytes } from "node:crypto";
import { request } from "node:https";
import { connect as tcpConnect } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { SealedConfig } from "../../src/config/sealed.js";
import { jsonLogger } from "../../src/log.js";
import { openKeyholderChannel, type ChannelTlsLoad, type OpenChannelInput } from "../../src/http/keyholder-channel.js";
import { listen, PeerSlots, peerKeys, TLS_BOUNDS, type Listener } from "../../src/http/listen.js";
import { generateChannelTls, spkiSha256 } from "../../src/keys/channel-tls.js";
import { canonicalJson } from "../../src/sealed/chain.js";
import { CHANNEL_MESSAGE_HEADER, CHANNEL_SIGNATURE_HEADER, ChannelPresence, NonceWindow, sha256Hex, SpawnBudget } from "../../src/sealed/channel.js";
import { SEALED_CHANNEL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { holderId, KEYGEN, sshKey, sshSign } from "../helpers/sealed-keys.js";

// The channel listener (16.14 4d-1, D439) on loopback with an invented TLS key and invented holders.
const BASE = { scopes: { acme: { tier: "strict" } }, kinds: {} };
const opened: Listener[] = [];

afterEach(async () => {
  for (const listener of opened.splice(0)) await listener.close();
});

function input(listen: OpenChannelInput["listen"], tls: () => ChannelTlsLoad, presence = new ChannelPresence(), holders = new Map<string, string>()): OpenChannelInput {
  return {
    listen,
    tls,
    deps: {
      gate: {
        instance: "inst-a",
        keygen: KEYGEN,
        holder: (id) => {
          const key = holders.get(id);
          return key === undefined ? undefined : { auth_key: key, revoked: false };
        },
        nonces: new NonceWindow(),
        budget: new SpawnBudget(),
        verify: verifySshSignature,
        now: () => new Date(),
        startedAt: new Date(Date.now() - 60_000),
        chainKeys: () => new Set(),
      },
      presence,
      scopes: [],
      epochs: () => [],
      scopeDb: () => undefined,
      log: jsonLogger(() => undefined),
    },
  };
}

function https(port: number, path: string, method: string, headers: Record<string, string>, body = ""): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("sealed.channel.listen", () => {
  it("admits a private address only, and is absent unless set", () => {
    expect(SealedConfig.parse(BASE).channel).toBeUndefined();
    expect(SealedConfig.safeParse({ ...BASE, channel: { listen: { host: "10.0.0.2", port: 8443 } } }).success).toBe(true);
    expect(SealedConfig.safeParse({ ...BASE, channel: { listen: { host: "fd00::2", port: 8443 } } }).success).toBe(true);
    for (const host of ["0.0.0.0", "203.0.113.7", "::", "localhost"]) expect(SealedConfig.safeParse({ ...BASE, channel: { listen: { host, port: 8443 } } }).success, host).toBe(false);
    expect(SealedConfig.safeParse({ ...BASE, channel: { listen: { host: "10.0.0.2", port: 0 } } }).success).toBe(false);
    expect(SealedConfig.safeParse({ ...BASE, channel: { listen: { host: "10.0.0.2", port: 8443, tls: "x" } } }).success).toBe(false);
  });
});

describe("openKeyholderChannel", () => {
  it("opens nothing and reads no key without sealed.channel", async () => {
    let read = 0;
    const channel = await openKeyholderChannel(input(undefined, () => {
      read += 1;
      return { ok: false, code: "sealed-channel-tls-missing", detail: "" };
    }));
    expect(channel).toEqual({ status: { state: "off" }, listener: null, detail: null });
    expect(read).toBe(0);
  });

  it("stays closed with the code when the TLS key cannot be read", async () => {
    const channel = await openKeyholderChannel(input({ host: "127.0.0.1", port: 0 }, () => ({ ok: false, code: "sealed-channel-tls-missing", detail: "no files" })));
    expect(channel).toEqual({ status: { state: "closed", code: "sealed-channel-tls-missing" }, listener: null, detail: "no files" });
  });

  it("listens over TLS 1.3 with the pinned key, refuses an unsigned request and records the peer of a signed hello", async () => {
    const tls = generateChannelTls(new Date());
    const presence = new ChannelPresence();
    const holder = holderId();
    const key = sshKey();
    const channel = await openKeyholderChannel(input({ host: "127.0.0.1", port: 0 }, () => ({ ok: true, tls }), presence, new Map([[holder, key.publicKey]])));
    if (channel.listener === null) throw new Error("the channel did not open");
    opened.push(channel.listener);
    const port = channel.listener.port;
    expect(channel.status).toEqual({ state: "open", listen: `127.0.0.1:${String(port)}`, spki_sha256: tls.spki_sha256, not_after: tls.not_after });

    const seen = await new Promise<{ pin: string; protocol: string | null }>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
        const peer = socket.getPeerX509Certificate();
        const protocol = socket.getProtocol();
        socket.end();
        if (peer === undefined) reject(new Error("no peer certificate"));
        else resolve({ pin: spkiSha256(peer), protocol });
      });
      socket.on("error", reject);
    });
    expect(seen).toEqual({ pin: tls.spki_sha256, protocol: "TLSv1.3" });
    const old = await new Promise<string>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, maxVersion: "TLSv1.2" }, () => {
        socket.end();
        resolve("connected");
      });
      socket.on("error", () => {
        resolve("refused");
      });
    });
    expect(old).toBe("refused");

    const unsigned = await https(port, "/keyholder/v1/chains", "GET", {});
    expect(unsigned).toEqual({ status: 401, body: JSON.stringify({ error: "keyholder-auth" }) });

    const body = JSON.stringify({ machine: "machine-holder-1", process: "a".repeat(32), state_id: "b".repeat(32) });
    const message = Buffer.from(
      canonicalJson({ v: 1, instance: "inst-a", holder, method: "POST", path: "/keyholder/v1/hello", body_sha256: sha256Hex(Buffer.from(body)), at: new Date().toISOString(), nonce: randomBytes(32).toString("hex") }),
      "utf8",
    );
    const headers = {
      [CHANNEL_MESSAGE_HEADER]: message.toString("base64"),
      [CHANNEL_SIGNATURE_HEADER]: Buffer.from(sshSign(key, SEALED_CHANNEL_NAMESPACE, message), "utf8").toString("base64"),
      "content-type": "application/json",
    };
    expect((await https(port, "/keyholder/v1/hello", "POST", headers, body)).status).toBe(204);
    expect(presence.list()).toMatchObject([{ holder, peer: "127.0.0.1", machine: "machine-holder-1" }]);
  });
});

/** Resolves "closed" when the server ends a raw TCP socket that never starts a handshake, "open" if it is still up after `waitMs`. */
function silentSocket(port: number, waitMs: number): Promise<"closed" | "open"> {
  return new Promise((resolve) => {
    const socket = tcpConnect({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("open");
    }, waitMs);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve("closed");
    });
    socket.on("error", () => undefined);
  });
}

function tlsSocket(port: number, host = "127.0.0.1"): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, rejectUnauthorized: false }, () => {
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/**
 * Whether the server ends `socket` within `ms`. The socket reads what comes: a socket nobody reads sees the server's
 * FIN only once its buffered data is consumed, and then no close ever comes. Without reading, 5 of 6 runs of 80 silent
 * sockets each had one that the server had destroyed after 300 ms and that still looked open 3 s later.
 */
function closedWithin(socket: TLSSocket, ms: number): Promise<boolean> {
  socket.resume();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, ms);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

const ok = (): Response => new Response(null, { status: 204 });

describe("bounds of the TLS listener (S1 and the commit check)", () => {
  it("has its bounds as constants", () => {
    expect(TLS_BOUNDS).toEqual({ handshakeTimeoutMs: 10_000, requestDeadlineMs: 10_000, checkIntervalMs: 1_000, maxPerAddress: 4, maxPerPrefix: 16, maxConnections: 256 });
  });

  it("cuts a peer that never finishes its handshake", async () => {
    const tls = generateChannelTls(new Date());
    const quick = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { handshakeTimeoutMs: 200 } });
    opened.push(quick);
    expect(await silentSocket(quick.port, 3_000)).toBe("closed");
  });

  // Every listener here binds the address its sockets dial: on macOS a listener on "::" with port 0 can share its port
  // with another test's listener on 127.0.0.1 (R10). Other addresses and /64s are covered by the PeerSlots tests.
  it("refuses the fifth socket of one peer address at once and gives the place back on close", async () => {
    const tls = generateChannelTls(new Date());
    const server = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem });
    opened.push(server);
    expect(server.server.maxConnections).toBe(TLS_BOUNDS.maxConnections);
    const four = await Promise.all([1, 2, 3, 4].map(() => tlsSocket(server.port)));
    expect(await silentSocket(server.port, 1_000)).toBe("closed");
    four[0]?.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const again = await tlsSocket(server.port);
    expect(await closedWithin(again, 300)).toBe(false);
    for (const socket of [...four, again]) socket.destroy();
  });

  it("keys IPv4 by address, also when mapped, and IPv6 by address and /64 (S2, R9)", () => {
    expect(peerKeys("10.0.0.9")).toEqual({ address: "10.0.0.9", prefix: null });
    expect(peerKeys("::ffff:10.0.0.9")).toEqual({ address: "10.0.0.9", prefix: null });
    expect(peerKeys("fd12:3456:789a:1::1")).toEqual({ address: "fd12:3456:789a:1:0:0:0:1", prefix: "fd12:3456:789a:1::/64" });
    expect(peerKeys("fd12:3456:789a:1:0:0:0:1").address).toBe(peerKeys("fd12:3456:789a:1::1").address);
    expect(peerKeys("fd12:3456:789a:2::1").prefix).toBe("fd12:3456:789a:2::/64");
    expect(peerKeys("fd12::1%en0").prefix).toBe("fd12:0:0:0::/64");
  });

  const SEGMENT = "fd12:3456:789a:1";
  const bounds = { maxPerAddress: TLS_BOUNDS.maxPerAddress, maxPerPrefix: TLS_BOUNDS.maxPerPrefix };

  it("refuses the fifth socket of one address, and gives the place back on release", () => {
    const slots = new PeerSlots(bounds);
    const four = [1, 2, 3, 4].map(() => slots.take(`${SEGMENT}::66`));
    expect(four.every((release) => release !== null)).toBe(true);
    expect(slots.take(`${SEGMENT}::66`)).toBeNull();
    four[0]?.();
    expect(slots.take(`${SEGMENT}::66`)).not.toBeNull();
    const ipv4 = [1, 2, 3, 4].map(() => slots.take("10.0.0.9"));
    expect(ipv4.every((release) => release !== null)).toBe(true);
    expect(slots.take("::ffff:10.0.0.9")).toBeNull();
    expect(slots.take("10.0.0.10")).not.toBeNull();
  });

  it("lets a holder with its own address in the segment through while a stranger of that /64 holds its four", () => {
    const slots = new PeerSlots(bounds);
    for (let i = 0; i < 4; i++) expect(slots.take(`${SEGMENT}::bad`)).not.toBeNull();
    expect(slots.take(`${SEGMENT}::bad`)).toBeNull();
    for (let i = 0; i < 4; i++) expect(slots.take(`${SEGMENT}::a1`), `holder socket ${String(i)}`).not.toBeNull();
  });

  it("gives many addresses of one /64 together at most 16 places, and another /64 its own", () => {
    const slots = new PeerSlots(bounds);
    const taken = Array.from({ length: 40 }, (_, i) => slots.take(`${SEGMENT}::${(i + 1).toString(16)}`));
    expect(taken.filter((release) => release !== null)).toHaveLength(16);
    expect(slots.take(`${SEGMENT}::ffff`)).toBeNull();
    expect(slots.take("fd12:3456:789a:2::1")).not.toBeNull();
    taken[0]?.();
    expect(slots.take(`${SEGMENT}::ffff`)).not.toBeNull();
  });

  it("keeps the global cap behind the cap per peer", async () => {
    const tls = generateChannelTls(new Date());
    const server = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { maxConnections: 2 } });
    opened.push(server);
    const two = [await tlsSocket(server.port), await tlsSocket(server.port)];
    expect(await silentSocket(server.port, 1_000)).toBe("closed");
    for (const socket of two) socket.destroy();
  });

  it("closes a socket that finished its handshake and sends no request after the deadline", async () => {
    const tls = generateChannelTls(new Date());
    const server = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { requestDeadlineMs: 300, checkIntervalMs: 100 } });
    opened.push(server);
    const silent = await tlsSocket(server.port);
    expect(await closedWithin(silent, 2_000)).toBe(true);
  });

  it("does not cut a long poll whose request came in time", async () => {
    const tls = generateChannelTls(new Date());
    const slow = async (): Promise<Response> => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      return new Response("done", { status: 200 });
    };
    const server = await listen(slow, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { requestDeadlineMs: 300, checkIntervalMs: 100 } });
    opened.push(server);
    expect(await https(server.port, "/keyholder/v1/requests", "GET", {})).toEqual({ status: 200, body: "done" });
  });
});
