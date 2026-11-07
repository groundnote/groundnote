import { createHmac } from "node:crypto";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENT_BODY_MAX_BYTES } from "../../src/config/file.js";
import { bytesToReserve, EventReads } from "../../src/http/event-reads.js";
import { HEADERS_TIMEOUT_MS, listen, REQUEST_TIMEOUT_MS, type Listener } from "../../src/http/listen.js";
import { FEEDER_ENV, jamieFeeder, recording, WEBHOOK_SECRET } from "../support/feeders.js";
import { GRAPH_ENV, graphFeeder } from "../support/graph.js";
import { accessApp, type AppFixture } from "./fixture.js";

/** docs/feeders.md §8: what the event routes hold before a request proved anything, and that it is given back. */

const AT = new Date("2026-11-05T12:00:00.000Z");
const NOW_S = AT.getTime() / 1000;
const JAMIE = "/v1/events/jamie/jamie-one";
const GRAPH = "/v1/events/graph/graph-one";
const BODY = recording("jamie-delivery.json");

const fixtures: AppFixture[] = [];
const listeners: Listener[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(listeners.splice(0).map((l) => l.close()));
  for (const f of fixtures.splice(0)) f.close();
});

const sign = (body: string | Buffer, t: number = NOW_S): string => `t=${String(t)},v0=${createHmac("sha256", WEBHOOK_SECRET).update(`${String(t)}.`).update(body).digest("hex")}`;
const signed = (body: string): Record<string, string> => ({ "content-type": "application/json", "x-jamie-signature": sign(body), "jamie-event": "meeting.completed" });

async function app(limits: Record<string, unknown>): Promise<AppFixture> {
  const f = await accessApp(["acme"], { now: () => AT, config: { feeders: [jamieFeeder(), graphFeeder()], limits: { event_rejections_per_minute: 1000, event_reads_per_address: 1000, ...limits } }, env: { ...FEEDER_ENV, ...GRAPH_ENV } });
  fixtures.push(f);
  return f;
}

async function served(f: AppFixture): Promise<number> {
  const listener = await listen(f.app.fetch, "127.0.0.1", 0);
  listeners.push(listener);
  return listener.port;
}

interface Open {
  socket: Socket;
  /** All that came back, once the server closed the connection. */
  closed: Promise<string>;
}

/** A request that stops after `sent` bytes of its declared body, on a socket of its own. */
function hold(port: number, path: string, head: Record<string, string>, declared: number | null, sent = "{"): Open {
  const socket = connect(port, "127.0.0.1");
  sockets.push(socket);
  let answer = "";
  socket.on("data", (data) => {
    answer += data.toString();
  });
  const closed = new Promise<string>((done) => {
    socket.on("close", () => {
      done(answer);
    });
    socket.on("error", () => undefined);
  });
  const lines = Object.entries({ host: "x", ...head, ...(declared === null ? { "transfer-encoding": "chunked" } : { "content-length": String(declared) }) }).map(([k, v]) => `${k}: ${v}`);
  socket.write(`POST ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n${declared === null ? `${sent.length.toString(16)}\r\n${sent}\r\n` : sent}`);
  return { socket, closed };
}

const statusOf = (answer: string): number => Number(/^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1]);

const postDelivery = (port: number, body: string = BODY, path: string = JAMIE): Promise<Response> => fetch(`http://127.0.0.1:${String(port)}${path}`, { method: "POST", headers: signed(body), body });

/** Waits until the holders have their places: only then does a delivery get a 429. */
async function untilRefused(port: number): Promise<Response> {
  let refused: Response | undefined;
  await vi.waitFor(async () => {
    const response = await postDelivery(port);
    expect(response.status).toBe(429);
    refused = response;
  });
  if (refused === undefined) throw new Error("not refused");
  return refused;
}

const jobs = (f: AppFixture): number => (f.stores.ops.db.prepare("SELECT count(*) AS n FROM feeder_job").get() as { n: number }).n;
const counters = (f: AppFixture): string => f.logs.filter((line) => line.includes("reads_limited")).join("\n");

describe("EventReads", () => {
  const limits = { event_reads_per_address: 100, event_read_bytes_per_address: 1000, event_reads_per_feeder: 2, event_reads_total: 3, event_read_bytes_per_feeder: 100, event_read_bytes_total: 150, event_read_timeout_ms: 1500 };

  it("bounds reads and bytes per feeder and in total, and gives back what it gave", () => {
    const reads = new EventReads(limits);
    const a1 = reads.admit("a", "x", 10);
    if (typeof a1 === "string") throw new Error(a1);
    expect(reads.admit("a", "x", 10)).toBeTypeOf("function");
    expect(reads.admit("a", "x", 10)).toBe("shared");
    expect(reads.admit("b", "x", 10)).toBeTypeOf("function");
    expect(reads.admit("c", "x", 10)).toBe("shared");
    a1();
    a1();
    expect(reads.admit("c", "x", 10)).toBeTypeOf("function");
    expect(reads.admit("c", "x", 10)).toBe("shared");
    expect(reads.retryAfterS).toBe(2);
  });

  it("refuses by bytes before the count is reached", () => {
    const reads = new EventReads({ ...limits, event_reads_per_feeder: 10, event_reads_total: 10 });
    expect(reads.admit("a", "x", 90)).toBeTypeOf("function");
    expect(reads.admit("a", "x", 11)).toBe("shared");
    expect(reads.admit("a", "x", 10)).toBeTypeOf("function");
    expect(reads.admit("b", "x", 50)).toBeTypeOf("function");
    expect(reads.admit("b", "x", 1)).toBe("shared");
  });

  it("an address has its own bound, by count and by bytes, and it is asked first", () => {
    const reads = new EventReads({ ...limits, event_reads_per_address: 1, event_read_bytes_per_address: 20, event_reads_per_feeder: 10, event_reads_total: 10 });
    expect(reads.admit("a", "x", 21)).toBe("address");
    const held = reads.admit("a", "x", 20);
    if (typeof held === "string") throw new Error(held);
    expect(reads.admit("a", "x", 1)).toBe("address");
    expect(reads.admit("b", "y", 20)).toBeTypeOf("function");
    // A feeder that is full as well still names the address.
    expect(new EventReads({ ...limits, event_reads_per_feeder: 0, event_reads_per_address: 0 }).admit("a", "x", 1)).toBe("address");
    held();
    held();
    expect(reads.admit("a", "x", 1)).toBeTypeOf("function");
  });

  it("a refusal by the address holds nothing of what others share", () => {
    const reads = new EventReads({ ...limits, event_reads_per_address: 1, event_reads_per_feeder: 2, event_reads_total: 2 });
    expect(reads.admit("a", "x", 10)).toBeTypeOf("function");
    for (let i = 0; i < 5; i += 1) expect(reads.admit("a", "x", 10)).toBe("address");
    expect(reads.admit("a", "y", 10)).toBeTypeOf("function");
    expect(reads.admit("a", "z", 10)).toBe("shared");
  });
});

describe("bytesToReserve", () => {
  const request = (headers: Record<string, string>): Request => new Request("http://x.example/", { method: "POST", headers, body: "x", duplex: "half" });

  it("reserves the smaller of the declared length and the limit, and over the limit is 413", () => {
    expect(bytesToReserve(request({ "content-length": "5" }), 100)).toBe(5);
    expect(bytesToReserve(request({ "content-length": "100" }), 100)).toBe(100);
    expect(bytesToReserve(request({}), 100)).toBe(100);
    expect(bytesToReserve(request({ "content-length": "abc" }), 100)).toBe(100);
    expect(() => bytesToReserve(request({ "content-length": "101" }), 100)).toThrow(/payload-too-large/);
  });
});

describe("the bound on open reads, on a real socket", () => {
  it("N+1 open requests: 429 with Retry-After, the connection closed, no body read, a counter", async () => {
    const f = await app({ event_reads_per_feeder: 2, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const first = hold(port, JAMIE, signed(BODY), BODY.length);
    const second = hold(port, JAMIE, signed(BODY), BODY.length);
    const refused = await untilRefused(port);
    expect(refused.headers.get("retry-after")).toBe("9");
    expect(refused.headers.get("connection")).toBe("close");
    expect(await refused.json()).toEqual({ error: "rate-limited" });
    expect(counters(f)).toContain('"counter":"reads_limited"');

    const third = hold(port, JAMIE, signed(BODY), BODY.length);
    expect(statusOf(await third.closed)).toBe(429);
    first.socket.destroy();
    second.socket.destroy();
  });

  it("in process: the refused request's stream is never pulled, and past the read's time the holder gets 408", async () => {
    const f = await app({ event_reads_per_feeder: 1, event_read_timeout_ms: 500 });
    const never = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) }, { highWaterMark: 0 });
    const holder = Promise.resolve(f.app.request(JAMIE, { method: "POST", headers: signed("x"), body: never, duplex: "half" }));
    const counted = (onPull: () => void): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            onPull();
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
    let pulled = 0;
    await vi.waitFor(async () => {
      const refused = await f.app.request(JAMIE, { method: "POST", headers: signed("x"), body: counted(() => undefined), duplex: "half" });
      expect(refused.status).toBe(429);
      // Only while the holder holds its place is this the answer asked about here, so the count starts now.
      const again = await f.app.request(JAMIE, {
        method: "POST",
        headers: signed("x"),
        body: counted(() => {
          pulled += 1;
        }),
        duplex: "half",
      });
      expect(again.status).toBe(429);
    });
    expect(pulled).toBe(0);
    const stalled = await holder;
    expect(stalled.status).toBe(408);
    expect(stalled.headers.get("connection")).toBe("close");
    expect(await stalled.json()).toEqual({ error: "read-timeout" });
    expect((await f.app.request(JAMIE, { method: "POST", headers: signed(BODY), body: BODY })).status).toBe(202);
  });

  it("the total holds over all event routes, Graph included", async () => {
    const f = await app({ event_reads_per_feeder: 5, event_reads_total: 2, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const jamie = hold(port, JAMIE, signed(BODY), BODY.length);
    const graph = hold(port, GRAPH, {}, 100);
    await untilRefused(port);
    const graphRefused = await fetch(`http://127.0.0.1:${String(port)}${GRAPH}`, { method: "POST", body: "{}" });
    expect(graphRefused.status).toBe(429);
    jamie.socket.destroy();
    graph.socket.destroy();
  });

  it("the bytes: a body of unknown length reserves the whole limit, so a second one waits", async () => {
    const f = await app({ event_read_bytes_per_feeder: EVENT_BODY_MAX_BYTES, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const chunked = hold(port, JAMIE, signed(BODY), null);
    await untilRefused(port);
    chunked.socket.destroy();
    await vi.waitFor(async () => {
      expect((await postDelivery(port)).status).toBe(202);
    });
  });

  it("a Graph validation reads no body and takes no place", async () => {
    const f = await app({ event_reads_per_feeder: 1, event_reads_total: 1, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const holder = hold(port, GRAPH, {}, 100);
    await untilRefused(port);
    const validation = await fetch(`http://127.0.0.1:${String(port)}${GRAPH}?validationToken=abc`, { method: "POST" });
    expect(validation.status).toBe(200);
    expect(await validation.text()).toBe("abc");
    holder.socket.destroy();
  });
});

describe("the bound per address, on a real socket", () => {
  const from = (address: string, head: Record<string, string>): Record<string, string> => ({ ...head, "x-forwarded-for": address });
  const deliver = (port: number, address: string): Promise<Response> => fetch(`http://127.0.0.1:${String(port)}${JAMIE}`, { method: "POST", headers: from(address, signed(BODY)), body: BODY });

  it("a few open requests of one address no longer fill the feeder: another address still delivers", async () => {
    const f = await app({ trusted_proxy: true, event_reads_per_address: 2, event_reads_per_feeder: 3, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const holders = [hold(port, JAMIE, from("192.0.2.1", signed(BODY)), BODY.length), hold(port, JAMIE, from("192.0.2.1", signed(BODY)), BODY.length)];
    await vi.waitFor(async () => {
      expect((await deliver(port, "192.0.2.1")).status).toBe(429);
    });
    expect(f.logs.join("\n")).toContain('"counter":"address_reads_limited"');
    expect((await deliver(port, "192.0.2.2")).status).toBe(202);
    expect(jobs(f)).toBe(1);
    for (const holder of holders) holder.socket.destroy();
  });

  it("a refusal by the address leaves its budget of refusals alone: a read place is not a verdict on the sender", async () => {
    const f = await app({ trusted_proxy: true, event_reads_per_address: 1, event_rejections_per_minute: 2, event_read_timeout_ms: 9000 });
    const port = await served(f);
    // The holder going away is the one refusal of this test, so at least two refused reads must not have counted.
    const holder = hold(port, JAMIE, from("192.0.2.1", signed(BODY)), BODY.length);
    await vi.waitFor(async () => {
      expect((await deliver(port, "192.0.2.1")).status).toBe(429);
    });
    await deliver(port, "192.0.2.1");
    holder.socket.destroy();
    await holder.closed;
    await vi.waitFor(async () => {
      expect((await deliver(port, "192.0.2.1")).status).toBe(202);
    });
  });

  it("reserves what is declared, not the limit: small bodies from one address do not meet its bytes", async () => {
    const f = await app({ trusted_proxy: true, event_reads_per_address: 4, event_read_bytes_per_address: EVENT_BODY_MAX_BYTES, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const holders = [1, 2, 3, 4].map(() => hold(port, JAMIE, from("192.0.2.1", signed(BODY)), BODY.length));
    await vi.waitFor(async () => {
      expect((await deliver(port, "192.0.2.1")).status).toBe(429);
    });
    for (const holder of holders) {
      expect(holder.socket.readyState).toBe("open");
      holder.socket.destroy();
    }
  });

  it("without a declared length the whole limit is reserved, here all of the address's bytes", async () => {
    const f = await app({ trusted_proxy: true, event_reads_per_address: 4, event_read_bytes_per_address: EVENT_BODY_MAX_BYTES, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const chunked = hold(port, JAMIE, from("192.0.2.1", signed(BODY)), null);
    await vi.waitFor(async () => {
      expect((await deliver(port, "192.0.2.1")).status).toBe(429);
    });
    expect((await deliver(port, "192.0.2.2")).status).toBe(202);
    chunked.socket.destroy();
  });

  it("IPv6 counts by its /64: a neighbour in the prefix waits, another prefix delivers", async () => {
    const f = await app({ trusted_proxy: true, event_reads_per_address: 1, event_read_timeout_ms: 9000 });
    const port = await served(f);
    const holder = hold(port, JAMIE, from("2001:db8:1:1::a", signed(BODY)), BODY.length);
    await vi.waitFor(async () => {
      expect((await deliver(port, "2001:db8:1:1::b")).status).toBe(429);
    });
    expect((await deliver(port, "2001:db8:1:2::a")).status).toBe(202);
    holder.socket.destroy();
  });

  it("the defaults hold four deliveries of one address at once and refuse the fifth", async () => {
    const f = await accessApp(["acme"], { now: () => AT, config: { feeders: [jamieFeeder(), graphFeeder()] }, env: { ...FEEDER_ENV, ...GRAPH_ENV } });
    fixtures.push(f);
    const port = await served(f);
    const holders = [1, 2, 3, 4].map(() => hold(port, JAMIE, signed(BODY), BODY.length));
    await untilRefused(port);
    for (const holder of holders) {
      expect(holder.socket.readyState).toBe("open");
      holder.socket.destroy();
    }
  });
});

describe("places come back, and a real delivery goes through afterwards", () => {
  const LIMITS = { event_reads_per_feeder: 1, event_read_timeout_ms: 9000 };

  it("after a finished delivery", async () => {
    const f = await app(LIMITS);
    const port = await served(f);
    expect((await postDelivery(port)).status).toBe(202);
    expect((await postDelivery(port)).status).toBe(202);
    expect(jobs(f)).toBe(1);
  });

  it("after a wrong signature", async () => {
    const f = await app(LIMITS);
    const port = await served(f);
    const wrong = await fetch(`http://127.0.0.1:${String(port)}${JAMIE}`, { method: "POST", headers: { ...signed(BODY), "x-jamie-signature": sign("other") }, body: BODY });
    expect(wrong.status).toBe(401);
    expect((await postDelivery(port)).status).toBe(202);
    expect(jobs(f)).toBe(1);
  });

  it("after a body over the limit: chunked, so it took a place, on the same feeder", async () => {
    const f = await app(LIMITS);
    const port = await served(f);
    const big = hold(port, JAMIE, signed(BODY), null, "x".repeat(EVENT_BODY_MAX_BYTES + 1));
    expect(statusOf(await big.closed)).toBe(413);
    expect((await postDelivery(port)).status).toBe(202);
    expect(jobs(f)).toBe(1);
  });

  it("after a sender that went away", async () => {
    const f = await app(LIMITS);
    const port = await served(f);
    const gone = hold(port, JAMIE, signed(BODY), BODY.length);
    await untilRefused(port);
    gone.socket.destroy();
    await vi.waitFor(async () => {
      expect((await postDelivery(port)).status).toBe(202);
    });
    expect(jobs(f)).toBe(1);
  });

  it("after the read's time: the connection ends well before Jamie's 30 s", async () => {
    const f = await app({ ...LIMITS, event_read_timeout_ms: 150 });
    const port = await served(f);
    const started = Date.now();
    const stalled = hold(port, JAMIE, signed(BODY), BODY.length);
    const answer = await stalled.closed;
    expect(statusOf(answer)).toBe(408);
    expect(answer).toContain('{"error":"read-timeout"}');
    expect(Date.now() - started).toBeLessThan(5000);
    // Its own read has the same short time, which a loaded machine can miss, and a sender would try again as well.
    await vi.waitFor(async () => {
      expect((await postDelivery(port)).status).toBe(202);
    });
    expect(jobs(f)).toBe(1);
  });
});

describe("the listener and the config", () => {
  it("binds shorter timeouts than Node's", async () => {
    const f = await app({});
    const listener = await listen(f.app.fetch, "127.0.0.1", 0);
    listeners.push(listener);
    expect((listener.server as unknown as { requestTimeout: number }).requestTimeout).toBe(REQUEST_TIMEOUT_MS);
    expect((listener.server as unknown as { headersTimeout: number }).headersTimeout).toBe(HEADERS_TIMEOUT_MS);
  });

  it("refuses a read time at Jamie's timeout, and bytes below the largest body", async () => {
    await expect(app({ event_read_timeout_ms: 30_000 })).rejects.toThrow(/event_read_timeout_ms/);
    await expect(app({ event_read_bytes_total: EVENT_BODY_MAX_BYTES - 1 })).rejects.toThrow(/event_read_bytes_total/);
  });
});

describe("two budgets: garbage does not use up a feeder's deliveries", () => {
  const from = (address: string, head: Record<string, string> = {}): Record<string, string> => ({ ...head, "x-forwarded-for": address });
  const request = (f: AppFixture, path: string, head: Record<string, string>, body: string = BODY): Promise<Response> => Promise.resolve(f.app.request(path, { method: "POST", headers: head, body }));
  const proxied = (limits: Record<string, unknown>): Promise<AppFixture> => app({ trusted_proxy: true, ...limits });

  it("garbage spends only its address's budget, and a real delivery from elsewhere goes through", async () => {
    const f = await proxied({ events_per_minute: 1, event_rejections_per_minute: 2 });
    for (const status of [401, 401, 429]) expect((await request(f, JAMIE, from("192.0.2.1", { "x-jamie-signature": "garbage" }))).status).toBe(status);
    const refused = await request(f, JAMIE, from("192.0.2.1", signed(BODY)));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await request(f, JAMIE, from("192.0.2.2", signed(BODY)))).status).toBe(202);
    expect(jobs(f)).toBe(1);
  });

  it("a wrong signature counts against the address after the read, not against the feeder", async () => {
    const f = await proxied({ events_per_minute: 1, event_rejections_per_minute: 1 });
    const wrong = { ...signed(BODY), "x-jamie-signature": sign("other") };
    expect((await request(f, JAMIE, from("192.0.2.1", wrong))).status).toBe(401);
    expect((await request(f, JAMIE, from("192.0.2.1", wrong))).status).toBe(429);
    expect((await request(f, JAMIE, from("192.0.2.2", signed(BODY)))).status).toBe(202);
  });

  it("unknown feeder ids count on the same budget, and over it known and unknown cannot be told apart", async () => {
    const f = await proxied({ event_rejections_per_minute: 2 });
    const guess = (id: string): Promise<Response> => request(f, `/v1/events/jamie/${id}`, from("192.0.2.1"));
    expect((await guess("gibt-es-nicht")).status).toBe(404);
    expect((await guess("graph-one")).status).toBe(404);
    expect((await guess("gibt-es-auch-nicht")).status).toBe(429);
    expect((await guess("jamie-one")).status).toBe(429);
    expect((await request(f, GRAPH, from("192.0.2.1"), "{}")).status).toBe(429);
    expect((await guess("nochmal")).headers.get("retry-after")).not.toBeNull();
  });

  it("Graph: an unreadable batch spends the address's budget, not the feeder's", async () => {
    const f = await proxied({ events_per_minute: 1, event_rejections_per_minute: 2 });
    expect((await request(f, GRAPH, from("192.0.2.1"), "kein json")).status).toBe(202);
    expect((await request(f, GRAPH, from("192.0.2.1"), "{}")).status).toBe(202);
    expect((await request(f, GRAPH, from("192.0.2.1"), "{}")).status).toBe(429);
    const validation = await f.app.request(`${GRAPH}?validationToken=abc`, { method: "POST", headers: from("192.0.2.2") });
    expect(validation.status).toBe(200);
  });

  it("the Graph validation spends its own budget per address, an oversized one the address's refusals", async () => {
    const f = await proxied({ events_per_minute: 1, event_rejections_per_minute: 1, event_validations_per_minute: 1 });
    const validate = (address: string): Promise<Response> => Promise.resolve(f.app.request(`${GRAPH}?validationToken=abc`, { method: "POST", headers: from(address) }));
    const long = await f.app.request(`${GRAPH}?validationToken=${"x".repeat(1025)}`, { method: "POST", headers: from("192.0.2.1") });
    expect(long.status).toBe(400);
    expect((await validate("192.0.2.1")).status).toBe(429);
    expect((await validate("192.0.2.2")).status).toBe(200);
    const limited = await validate("192.0.2.2");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(f.logs.join("\n")).toContain('"counter":"validations_limited"');
    expect((await validate("192.0.2.3")).status).toBe(200);
    expect((await request(f, JAMIE, from("192.0.2.3"), BODY)).status).toBe(401);
  });

  it("validations over their budget spend no refusals of the address", async () => {
    const f = await proxied({ event_rejections_per_minute: 1, event_validations_per_minute: 1 });
    const validate = (): Promise<Response> => Promise.resolve(f.app.request(`${GRAPH}?validationToken=abc`, { method: "POST", headers: from("192.0.2.1") }));
    expect((await validate()).status).toBe(200);
    for (let i = 0; i < 3; i += 1) expect((await validate()).status).toBe(429);
    expect((await request(f, GRAPH, from("192.0.2.1"), "{}")).status).toBe(202);
  });
});
