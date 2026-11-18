import { readdirSync, readFileSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { format } from "node:util";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChannelAnswer } from "../../src/holder/client.js";
import { HolderError } from "../../src/holder/config.js";
import { deliverySigner, ENDPOINT_ANSWER_BYTES, ENDPOINT_CONTRACT, EndpointSink, releaseToEndpoint, type EndpointSinkDeps } from "../../src/holder/sinks.js";
import { generateChannelTls, type ChannelTls } from "../../src/keys/channel-tls.js";
import { REPORTS_PATH, ReleaseTask } from "../../src/sealed/channel.js";
import { readRelease } from "../../src/sealed/releases.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { NOW, tempDir } from "../support/db.js";
import { client, holder, holderKeys, holderState, host, listener, poll, request, SINK, useReleaseHost, VALUE, type Host } from "./release-host-fixtures.js";

// The sink `endpoint` of the always-on holder (architecture.md §16.18 4i-4c): a local TLS endpoint with a key made in
// the test, no network; and the fake host over the real channel listener, which never sees the plaintext. Names, ids,
// keys and values are invented.

useReleaseHost();

const ID = "tax-office";

interface Received {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

interface Endpoint {
  url: string;
  pin: string;
  received: Received[];
  /** Whether a TLS handshake reached the server at all. */
  connections: number;
}

let tls: ChannelTls;
let other: ChannelTls;
beforeAll(() => {
  tls = generateChannelTls(new Date());
  other = generateChannelTls(new Date());
});

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/** A local https endpoint with the test's key; `answer` writes the response, or leaves it open for a timeout. */
async function endpoint(answer: (res: ServerResponse) => void, path = "/inbox?case=7"): Promise<Endpoint> {
  const seen: Endpoint = { url: "", pin: tls.spki_sha256, received: [], connections: 0 };
  const server = createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.received.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      answer(res);
    });
  });
  server.on("secureConnection", () => {
    seen.connections += 1;
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  seen.url = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}${path}`;
  return seen;
}

const status = (code: number, headers: Record<string, string> = {}) => (res: ServerResponse): void => {
  res.writeHead(code, headers);
  res.end("ok");
};

const task = (sink = SINK): ReleaseTask =>
  ReleaseTask.parse({
    scope: "acme",
    release_id: "rel-abcdefabcdef",
    asked: "groundnote:sealed/acme/s0001",
    ref: "groundnote:sealed/acme/s0001@1",
    n: 1,
    op: "op-aaaaaaaaaaa1",
    sink,
    requester: { grant: "person:1", asserted_by: "host" },
    requested_at: "2026-11-01T12:00:00Z",
    expires_at: "2026-11-01T12:05:00Z",
    tier: "standard",
    epoch: 1,
    blob_sha256: "a".repeat(64),
    blob: "AAAA",
    operation: { statement: "{}", signature: "invented" },
    revocations: [],
    confirmation: null,
    valid_until: null,
    document_date: null,
    dates: null,
  });

/** The sink alone, without a host: `report` is not called in these tests. */
function sink(endpoints: EndpointSinkDeps["endpoints"], bodies: Buffer[], timeoutMs?: number): EndpointSink {
  return new EndpointSink({
    instance: "inst-a",
    holder: "h-invented",
    endpoints,
    sign: () => Promise.reject(new Error("not signed in this test")),
    client: { request: () => Promise.reject(new Error("no host in this test")) },
    now: () => NOW,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    observeBody: (body) => bodies.push(body),
  });
}

const zeroed = (buffer: Buffer): boolean => buffer.every((byte) => byte === 0);

describe("the sink endpoint against a local TLS endpoint (16.18 4i-4c)", () => {
  it("sends the body groundnote-sealed-endpoint/1, the head and the raw value, over the pinned TLS and zeroes it after", async () => {
    const e = await endpoint(status(204));
    const bodies: Buffer[] = [];
    const value = Buffer.from(VALUE, "utf8");
    expect(await sink([{ id: ID, url: e.url, spki_sha256: e.pin }], bodies).handOver(task())(value, "note-id")).toEqual({ delivered: true, at: NOW.toISOString() });
    expect(e.received).toHaveLength(1);
    const [got] = e.received;
    if (got === undefined) throw new Error("the endpoint got nothing");
    expect(got.path).toBe("/inbox?case=7");
    expect(got.headers["content-type"]).toBe("application/octet-stream");
    const newline = got.body.indexOf(0x0a);
    expect(JSON.parse(got.body.subarray(0, newline).toString("utf8"))).toEqual({ contract: ENDPOINT_CONTRACT, release_id: "rel-abcdefabcdef", op: "op-aaaaaaaaaaa1", ref: "groundnote:sealed/acme/s0001@1", kind: "note-id", form: "value" });
    expect(got.body.subarray(newline + 1).toString("utf8")).toBe(VALUE);
    expect(bodies.map(zeroed)).toEqual([true]);
  });

  it("an id outside release.endpoints sends nothing and builds no body", async () => {
    const e = await endpoint(status(204));
    const bodies: Buffer[] = [];
    expect(await sink([{ id: ID, url: e.url, spki_sha256: e.pin }], bodies).handOver(task("endpoint:elsewhere"))(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-unknown" });
    expect(await sink([], bodies).handOver(task())(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-unknown" });
    expect(e.connections).toBe(0);
    expect(bodies).toEqual([]);
  });

  it("a wrong pin ends the connection before a byte of the body is written, and the body is zeroed", async () => {
    const e = await endpoint(status(204));
    const bodies: Buffer[] = [];
    expect(await sink([{ id: ID, url: e.url, spki_sha256: other.spki_sha256 }], bodies).handOver(task())(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-key-mismatch" });
    expect(e.received).toEqual([]);
    expect(bodies.map(zeroed)).toEqual([true]);
  });

  it("a redirect is no delivery and is not followed", async () => {
    const target = await endpoint(status(204));
    const e = await endpoint(status(307, { location: target.url }));
    const bodies: Buffer[] = [];
    expect(await sink([{ id: ID, url: e.url, spki_sha256: e.pin }], bodies).handOver(task())(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-redirect" });
    expect(e.received).toHaveLength(1);
    expect(target.connections).toBe(0);
    expect(bodies.map(zeroed)).toEqual([true]);
  });

  it("an answer other than 2xx is no delivery, one attempt only", async () => {
    for (const code of [400, 500, 503]) {
      const e = await endpoint(status(code));
      const bodies: Buffer[] = [];
      expect(await sink([{ id: ID, url: e.url, spki_sha256: e.pin }], bodies).handOver(task())(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-status" });
      expect(e.received).toHaveLength(1);
      expect(bodies.map(zeroed)).toEqual([true]);
    }
  });

  it("an endpoint that does not answer within the time limit is no delivery, and the body is zeroed", async () => {
    const e = await endpoint(() => undefined);
    const bodies: Buffer[] = [];
    const started = Date.now();
    expect(await sink([{ id: ID, url: e.url, spki_sha256: e.pin }], bodies, 300).handOver(task())(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-timeout" });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(e.received).toHaveLength(1);
    expect(bodies.map(zeroed)).toEqual([true]);
  });

  it("an answer beyond its bound is no delivery", async () => {
    const e = await endpoint((res) => {
      res.writeHead(200);
      res.end(Buffer.alloc(ENDPOINT_ANSWER_BYTES + 1, 0x41));
    });
    const bodies: Buffer[] = [];
    expect(await sink([{ id: ID, url: e.url, spki_sha256: e.pin }], bodies).handOver(task())(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-answer" });
    expect(bodies.map(zeroed)).toEqual([true]);
  });

  it("an endpoint that ends the connection before TLS is unreachable, and the body is zeroed", async () => {
    const server = createTcpServer((socket) => socket.destroy());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const bodies: Buffer[] = [];
    try {
      expect(await sink([{ id: ID, url: `https://127.0.0.1:${String(port)}/inbox`, spki_sha256: tls.spki_sha256 }], bodies).handOver(task())(Buffer.from(VALUE, "utf8"), "note-id")).toEqual({ delivered: false, code: "sealed-endpoint-unreachable" });
    } finally {
      await new Promise((done) => server.close(done));
    }
    expect(bodies.map(zeroed)).toEqual([true]);
  });
});

/** The sink's report against a stubbed channel: what it posted, and the answer or failure the test chose. */
function reporter(input: { signed: boolean; answer: () => Promise<ChannelAnswer> }): { sink: EndpointSink; posts: { path: string; body: unknown }[] } {
  const posts: { path: string; body: unknown }[] = [];
  const reportSink = new EndpointSink({
    instance: "inst-a",
    holder: "h-invented",
    endpoints: [],
    sign: () => Promise.resolve(input.signed ? { ok: true, signature: "invented-signature" } : { ok: false, started: true, exit: 1, stderr: "" }),
    client: {
      request: (_method, path, body) => {
        posts.push({ path, body });
        return input.answer();
      },
    },
    now: () => NOW,
  });
  return { sink: reportSink, posts };
}

describe("the report of a reached endpoint (16.18 4i-4c)", () => {
  it("posts the signed SealedDelivery to /keyholder/v1/deliveries and counts 201 and 200 as taken", async () => {
    for (const code of [201, 200]) {
      const r = reporter({ signed: true, answer: () => Promise.resolve({ status: code, body: null }) });
      expect(await r.sink.report(task(), NOW.toISOString())).toBe(true);
      expect(r.posts.map((post) => post.path)).toEqual([REPORTS_PATH]);
      const sent = r.posts[0]?.body as { statement: string; signature: string };
      expect(JSON.parse(sent.statement)).toEqual({ v: 1, instance: "inst-a", scope: "acme", holder: "h-invented", release_id: "rel-abcdefabcdef", op: "op-aaaaaaaaaaa1", sink: SINK, delivered_at: NOW.toISOString() });
      expect(sent.signature).toBe("invented-signature");
    }
  });

  it("any other answer is not taken", async () => {
    for (const code of [400, 409, 503]) {
      const r = reporter({ signed: true, answer: () => Promise.resolve({ status: code, body: null }) });
      expect(await r.sink.report(task(), NOW.toISOString())).toBe(false);
    }
  });

  it("a request that fails on the channel is not taken", async () => {
    const r = reporter({ signed: true, answer: () => Promise.reject(new HolderError("sealed-holder-channel-failed", "invented")) });
    expect(await r.sink.report(task(), NOW.toISOString())).toBe(false);
    expect(r.posts).toHaveLength(1);
  });

  it("a signature that fails throws sealed-holder-delivery-unsigned and posts nothing", async () => {
    const r = reporter({ signed: false, answer: () => Promise.resolve({ status: 201, body: null }) });
    await expect(r.sink.report(task(), NOW.toISOString())).rejects.toMatchObject({ code: "sealed-holder-delivery-unsigned" });
    expect(r.posts).toEqual([]);
  });
});

/** The value as bytes and in the encodings a careless copy would take on the way: raw, base64, base64url and hex. */
const valueForms = (value: string): Buffer[] => {
  const raw = Buffer.from(value, "utf8");
  return [raw, Buffer.from(raw.toString("base64"), "utf8"), Buffer.from(raw.toString("base64url"), "utf8"), Buffer.from(raw.toString("hex"), "utf8")];
};

const CONSOLE = ["log", "info", "warn", "error", "debug"] as const;

/** Runs `act` with `process.stdout`, `process.stderr` and every `console` method written into `written`. */
async function capturing<T>(written: string[], act: () => Promise<T>): Promise<T> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: string | Uint8Array): boolean => (written.push(String(chunk)), true);
  process.stderr.write = (chunk: string | Uint8Array): boolean => (written.push(String(chunk)), true);
  const spies = CONSOLE.map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      written.push(format(...args));
    }),
  );
  try {
    return await act();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    for (const spy of spies) spy.mockRestore();
  }
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
}

const deliveryRow = (f: Host, id: string): { statement: string } | undefined =>
  f.stores.scopes.open("acme").prepare("SELECT statement FROM sealed_release_delivery WHERE release_id = ?").get(id) as { statement: string } | undefined;

/** The fake host, its listener recording every body it read, and the holder with the endpoint sink. */
async function rig(e: Endpoint): Promise<{ f: Host; seen: Buffer[]; run: () => ReturnType<typeof releaseToEndpoint>; bodies: Buffer[]; values: Buffer[]; id: string; dir: string; count: () => number }> {
  const f = await host();
  const seen: Buffer[] = [];
  const { port } = await listener(f, (body) => seen.push(Buffer.from(body)));
  const channel = client(f, port);
  const h = holder(f, await holderState(), channel);
  const bodies: Buffer[] = [];
  const values: Buffer[] = [];
  const endpointSink = new EndpointSink({
    instance: "inst-a",
    holder: holderKeys().id,
    endpoints: [{ id: ID, url: e.url, spki_sha256: e.pin }],
    sign: deliverySigner({ keygen: KEYGEN, signingKey: holderKeys().signing.path, signEnv: { HOME: tempDir("holder-home-") } }),
    client: channel,
    now: () => f.clock.now,
    observeBody: (body) => bodies.push(body),
  });
  const id = await request(f);
  const polled = await poll(channel, h.state);
  // The value as `release` hands it, kept to see it zeroed after the sink returned.
  const watched: Pick<EndpointSink, "handOver" | "report"> = {
    handOver: (t) => {
      const inner = endpointSink.handOver(t);
      return (value, kind) => {
        values.push(value);
        return inner(value, kind);
      };
    },
    report: (t, at) => endpointSink.report(t, at),
  };
  return {
    f,
    seen,
    bodies,
    values,
    id,
    dir: h.state.dir,
    count: () => h.state.journal().releaseCount({ op: f.op }),
    run: () => releaseToEndpoint({ decisions: h.decisions, outcomes: h.outcomes, sink: watched, task: polled }),
  };
}

describe("an endpoint release against the fake host (16.14 4i, 16.18 4i-4c)", () => {
  it("the endpoint gets the value, the host the outcome and the signed report and never the plaintext; no value in logs, state_dir or temp", async () => {
    const e = await endpoint(status(201));
    const r = await rig(e);
    const temp = tempDir("holder-sink-tmp-");
    const before = process.env.TMPDIR;
    const written: string[] = [];
    process.env.TMPDIR = temp;
    let result: Awaited<ReturnType<typeof r.run>>;
    try {
      result = await capturing(written, r.run);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(result).toEqual({ verdict: "released", delivery: { delivered: true, at: NOW.toISOString() }, reported: true });
    const [got] = e.received;
    if (got === undefined || e.received.length !== 1) throw new Error("the endpoint did not get exactly one body");
    const newline = got.body.indexOf(0x0a);
    expect(JSON.parse(got.body.subarray(0, newline).toString("utf8"))).toEqual({ contract: ENDPOINT_CONTRACT, release_id: r.id, op: r.f.op, ref: `groundnote:sealed/acme/${r.f.sid}@1`, kind: "note-id", form: "value" });
    expect(got.body.subarray(newline + 1).toString("utf8")).toBe(VALUE);
    expect(JSON.parse(deliveryRow(r.f, r.id)?.statement ?? "{}")).toMatchObject({ holder: holderKeys().id, release_id: r.id, op: r.f.op, sink: SINK, delivered_at: NOW.toISOString() });
    const atHost = Buffer.concat(r.seen);
    expect(atHost.includes(Buffer.from("delivered_at", "utf8"))).toBe(true);
    expect(valueForms(VALUE).map((form) => atHost.includes(form))).toEqual([false, false, false, false]);
    expect(written.join("")).not.toContain(VALUE);
    for (const file of [...filesUnder(r.dir), ...filesUnder(temp)]) expect(readFileSync(file).includes(VALUE)).toBe(false);
    expect(r.bodies.every(zeroed)).toBe(true);
    expect(r.values.every(zeroed)).toBe(true);
  });

  it("an endpoint that fails gets one attempt: the outcome stays released, the count is spent, no report goes out (c1)", async () => {
    const e = await endpoint(status(500));
    const r = await rig(e);
    expect(await r.run()).toEqual({ verdict: "released", delivery: { delivered: false, code: "sealed-endpoint-status" }, reported: false });
    expect(e.received).toHaveLength(1);
    expect(r.count()).toBe(1);
    expect(readRelease(r.f.stores.scopes.open("acme"), r.id)?.outcome).toMatchObject({ outcome: "released", holder: holderKeys().id });
    expect(deliveryRow(r.f, r.id)).toBeUndefined();
    expect(Buffer.concat(r.seen).includes(Buffer.from("delivered_at", "utf8"))).toBe(false);
    expect(valueForms(VALUE).map((form) => Buffer.concat(r.seen).includes(form))).toEqual([false, false, false, false]);
    expect(r.bodies.every(zeroed)).toBe(true);
    expect(r.values.every(zeroed)).toBe(true);
  });
});
