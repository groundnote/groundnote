import { randomBytes } from "node:crypto";
import { connect } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { SealedConfig } from "../../src/config/sealed.js";
import { jsonLogger } from "../../src/log.js";
import { openKeyholderChannel, type ChannelTlsLoad, type OpenChannelInput } from "../../src/http/keyholder-channel.js";
import { TLS_BOUNDS } from "../../src/http/listen.js";
import { generateChannelTls, spkiSha256 } from "../../src/keys/channel-tls.js";
import { PeerSlots, peerKeys } from "../../src/sealed/peer-limits.js";
import { canonicalJson } from "../../src/sealed/chain.js";
import { CHANNEL_MESSAGE_HEADER, CHANNEL_SIGNATURE_HEADER, ChannelPresence, NonceWindow, sha256Hex, SpawnBudget, StrangerChecks } from "../../src/sealed/channel.js";
import { SEALED_CHANNEL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { holderId, KEYGEN, sshKey, sshSign } from "../helpers/sealed-keys.js";
import { closeOpened, https, opened } from "./keyholder-channel-fixtures.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { EMPTY_HEAD, testJournals } from "../support/journals.js";

// The channel listener (16.14 4d-1, D439) on loopback with an invented TLS key and invented holders.
afterEach(closeOpened);
const BASE = { scopes: { acme: { tier: "strict" } }, kinds: {} };
function input(listen: OpenChannelInput["listen"], tls: () => ChannelTlsLoad, presence = new ChannelPresence(), holders = new Map<string, string>()): OpenChannelInput {
  return {
    listen,
    tls,
    deps: {
      callers: new CallerStore(30_000),
      journals: testJournals(),
      gate: {
        instance: "inst-a",
        keygen: KEYGEN,
        holder: (id) => {
          const key = holders.get(id);
          return key === undefined ? undefined : { auth_key: key, revoked: false };
        },
        nonces: new NonceWindow(),
        strangers: new StrangerChecks(),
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
      integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null },
      log: jsonLogger(() => undefined),
    },
  };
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

    const body = JSON.stringify({ machine: "machine-holder-1", process: "a".repeat(32), state_id: "b".repeat(32), verify: "on", integrity: "off", release: "off", ...EMPTY_HEAD });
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

describe("bounds of the TLS listener (S1 and the commit check)", () => {
  it("has its bounds as constants", () => {
    expect(TLS_BOUNDS).toEqual({ handshakeTimeoutMs: 10_000, requestDeadlineMs: 10_000, checkIntervalMs: 1_000, maxPerAddress: 4, maxPerPrefix: 16, maxConnections: 256 });
  });

  // Other addresses and /64s than 127.0.0.1 are covered by the PeerSlots tests.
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
});
