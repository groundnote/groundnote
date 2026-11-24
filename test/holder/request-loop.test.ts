import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelQueue, type ChannelAnswer, type ChannelPort } from "../../src/holder/client.js";
import { HolderError, type ReleaseBlock } from "../../src/holder/config.js";
import type { EventInput } from "../../src/holder/event-schema.js";
import { BoundedOnce } from "../../src/holder/events.js";
import { OUTCOME_SPOOL, OUTCOMES_PATH } from "../../src/holder/outcomes.js";
import { REPORT_SPOOL } from "../../src/holder/reports.js";
import { HeldRevocations } from "../../src/holder/revocations.js";
import { endRun, POLL_MS, releaseWiring, requestLoop, runEnd, type ReleaseWiring } from "../../src/holder/run.js";
import { readSpool, SerialWriter, type OpenedState } from "../../src/holder/state.js";
import { addStop } from "../../src/holder/stop.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { canonicalJson } from "../../src/sealed/chain.js";
import { REPORTS_PATH, REQUEST_WAIT_CEILING_S, REQUESTS_PATH, type ReleaseTask } from "../../src/sealed/channel.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { api, client, filesUnder, holderState, host, listAcme, listener, ownDecrypt, poll, releaseConfig, request, SINK, useReleaseHost, VALUE, valueForms, type Host } from "./release-host-fixtures.js";

// The request loop of the always-on holder (architecture.md §16.18 4i-6c, w1, w2, w8, w23, w25, S3 of the 4i-6a
// security review), with the wiring `run` makes, against the fake host over the real channel listener and a local TLS
// endpoint with a key made in the test. Holders, keys, grants and values are invented.

useReleaseHost();

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/** A local TLS endpoint that answers 201 and keeps what it got. */
async function endpoint(): Promise<{ endpoints: ReleaseBlock["endpoints"]; received: Buffer[] }> {
  const tls = generateChannelTls(new Date());
  const received: Buffer[] = [];
  const server = createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push(Buffer.concat(chunks));
      res.writeHead(201).end();
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { endpoints: [{ id: "tax-office", url: `https://127.0.0.1:${String((server.address() as AddressInfo).port)}/inbox`, spki_sha256: tls.spki_sha256 }], received };
}

interface Loop {
  f: Host;
  state: OpenedState;
  wiring: ReleaseWiring;
  events: EventInput[];
  /** Every request body the host's listener read. */
  seen: Buffer[];
  /** The waits the loop asked for, in ms. */
  waits: number[];
  end: AbortController;
  /** The port of the host's listener. */
  port: number;
  /** The loop, started; it settles once the run's signal aborted. */
  start: () => Promise<void>;
}

/**
 * The wiring as `run` makes it over the run's end of `runEnd`, its channel queue over `port` (the real client to the
 * fake host by default), and the loop with a wait that records and returns at once unless `pace` is false.
 */
async function loopOn(input: { f: Host; endpoints?: ReleaseBlock["endpoints"]; port?: (plain: ChannelPort) => ChannelPort; pace?: boolean; outer?: AbortSignal; keygen?: string; clock?: () => number }): Promise<Loop> {
  const { f } = input;
  const seen: Buffer[] = [];
  const { port } = await listener(f, (body) => seen.push(Buffer.from(body)));
  const state = await holderState();
  await listAcme(state);
  const plain = client(f, port);
  const end = runEnd(input.outer ?? new AbortController().signal);
  const channel = new ChannelQueue({ client: input.port?.(plain) ?? plain, signal: end.signal });
  const events: EventInput[] = [];
  const wiring = releaseWiring({
    config: releaseConfig(port, input.endpoints ?? [{ id: "tax-office", url: "https://127.0.0.1:9/inbox", spki_sha256: "a".repeat(64) }]),
    keygen: input.keygen ?? KEYGEN,
    signEnv: { HOME: tempDir("holder-home-") },
    state,
    held: new HeldRevocations(state),
    channel,
    decrypt: ownDecrypt(),
    gate: () => Promise.resolve("ok"),
    now: () => f.clock.now,
    signal: end.signal,
    send: (sent) => {
      events.push(...sent);
      return Promise.resolve();
    },
    once: new BoundedOnce(),
    log: jsonLogger(() => undefined),
  });
  if (wiring === null) throw new Error("the wiring was not made with the release block");
  const waits: number[] = [];
  const wait = (ms: number, signal: AbortSignal): Promise<void> => {
    waits.push(ms);
    if (input.pace === false) return Promise.resolve();
    return new Promise((done) => {
      if (signal.aborted) done();
      else signal.addEventListener("abort", () => {
        done();
      }, { once: true });
    });
  };
  return { f, state, wiring, events, seen, waits, end, port, start: () => requestLoop({ release: wiring, channel, signal: end.signal, log: jsonLogger(() => undefined), wait, ...(input.clock === undefined ? {} : { clock: input.clock }) }) };
}

/**
 * A channel that answers each request poll with the next of `answers` (an answer, or a throw), every outcome with 201
 * and the rest through the real client; once `answers` is used up it ends the run and fails the poll as a cut would.
 */
function scripted(answers: (() => Promise<ChannelAnswer>)[], end: () => AbortController | null, asks: string[] = []): (plain: ChannelPort) => ChannelPort {
  return (plain) => ({
    request: (method, path, body, signal, answer) => {
      if (path.startsWith(REQUESTS_PATH)) {
        asks.push(path);
        const next = answers.shift();
        if (next !== undefined) return next();
        end()?.abort();
        return Promise.reject(new HolderError("sealed-holder-channel-failed", "the request was cut"));
      }
      if (path === OUTCOMES_PATH) return Promise.resolve({ status: 201, body: { stored: true } });
      return plain.request(method, path, body, signal, answer);
    },
    postFrame: () => Promise.reject(new Error("no frame in this test")),
  });
}

/** An `ssh-keygen` that writes its mode (`sign`, `verify`) into a file of its own before it runs the real one. */
function countingKeygen(): { path: string; verifies: () => number } {
  const dir = tempDir("holder-keygen-");
  const path = join(dir, "ssh-keygen");
  const starts = join(dir, "starts");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$2" >> '${starts}'\nexec '${KEYGEN}' "$@"\n`, { mode: 0o755 });
  return { path, verifies: () => (existsSync(starts) ? readFileSync(starts, "utf8").split("\n").filter((mode) => mode === "verify").length : 0) };
}

/** A request that hangs until `signal` aborts and then fails with its reason, as the client does after the signature. */
function cutBy(signal: AbortSignal | undefined): Promise<ChannelAnswer> {
  return new Promise((_done, fail) => {
    signal?.addEventListener("abort", () => {
      fail(signal.reason instanceof Error ? signal.reason : new Error("the signal's reason is no Error"));
    }, { once: true });
  });
}

const VALUE_BYTES = Buffer.from(VALUE, "utf8");
const formsIn = (bodies: Buffer[]): number[] => valueForms(VALUE).map((form) => bodies.filter((body) => body.includes(form)).length);
const NONE = [0, 0, 0, 0];
const outcomeOf = (f: Host, id: string): { outcome: string; reason: string | null } | undefined => {
  const row = f.stores.scopes.open("acme").prepare("SELECT statement FROM sealed_release_outcome WHERE release_id = ?").get(id) as { statement: string } | undefined;
  return row === undefined ? undefined : (JSON.parse(row.statement) as { outcome: string; reason: string | null });
};

describe("the request loop end to end (w1, w2, w23)", () => {
  it("an endpoint release: journal line, outcome taken, report stored, its event, no plaintext beside the endpoint", async () => {
    const e = await endpoint();
    const f = await host();
    const l = await loopOn({ f, endpoints: e.endpoints });
    const id = await request(f);
    const running = l.start();
    await vi.waitFor(() => {
      expect(l.events.map((event) => event.code)).toContain("sealed-release");
    }, { timeout: 30_000, interval: 50 });
    l.end.abort();
    await running;
    expect(e.received).toHaveLength(1);
    expect(e.received[0]?.includes(VALUE_BYTES)).toBe(true);
    expect(l.events).toEqual([{ code: "sealed-release", scope: "acme", op: f.op, ref: expect.stringContaining("groundnote:sealed/acme/") as string }]);
    expect(l.state.journal().releaseCount({ op: f.op })).toBe(1);
    expect(outcomeOf(f, id)).toMatchObject({ outcome: "released" });
    expect(f.stores.scopes.open("acme").prepare("SELECT 1 FROM sealed_release_delivery WHERE release_id = ?").get(id)).toBeDefined();
    expect(readSpool(l.state.dir, OUTCOME_SPOOL)).toEqual([]);
    expect(formsIn(l.seen)).toEqual(NONE);
    expect(formsIn([Buffer.from(JSON.stringify(l.events), "utf8")])).toEqual(NONE);
    for (const file of filesUnder(l.state.dir)) expect(formsIn([readFileSync(file)])).toEqual(NONE);
  });

  it("a caller release: the loop picks the caller sink by task.sink, the requester gets the value once, the spool is empty", async () => {
    const f = await host({ sinks: ["caller", SINK] });
    const l = await loopOn({ f });
    const id = await request(f, "caller");
    const running = l.start();
    await vi.waitFor(() => {
      expect(l.events.map((event) => event.code)).toContain("sealed-release");
    }, { timeout: 30_000, interval: 50 });
    l.end.abort();
    await running;
    expect(l.events).toEqual([{ code: "sealed-release", scope: "acme", op: f.op, ref: expect.stringContaining("groundnote:sealed/acme/") as string }]);
    expect(formsIn(l.seen)).toEqual([1, 0, 0, 0]);
    expect(readSpool(l.state.dir, OUTCOME_SPOOL)).toEqual([]);
    for (const file of filesUnder(l.state.dir)) expect(formsIn([readFileSync(file)])).toEqual(NONE);
    const fetched = await api(f, "GET", `/v1/sealed/releases/${id}?scope=acme`);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(VALUE_BYTES)).toBe(true);
  });

  it("a stop set while the loop runs refuses the next request with stopped (T1 under run)", async () => {
    const e = await endpoint();
    const f = await host();
    const l = await loopOn({ f, endpoints: e.endpoints });
    await request(f);
    const running = l.start();
    await vi.waitFor(() => {
      expect(l.events.map((event) => event.code)).toContain("sealed-release");
    }, { timeout: 30_000, interval: 50 });
    addStop(l.state.dir, { reason: "invented proof stop", by: "person", now: f.clock.now });
    const second = await request(f);
    await vi.waitFor(() => {
      expect(outcomeOf(f, second)).toMatchObject({ outcome: "denied", reason: "stopped" });
    }, { timeout: 30_000, interval: 50 });
    l.end.abort();
    await running;
    expect(e.received).toHaveLength(1);
    expect(l.events.at(-1)).toEqual({ code: "sealed-release-denied", scope: "acme", op: f.op, ref: expect.stringContaining("groundnote:sealed/acme/") as string, reason: "sealed-holder-stop" });
  });
});

describe("the pace of the loop (w8)", () => {
  it("invalid operations, confirmations and dates each wait POLL_MS before the next ask, with their own ssh-keygen starts", async () => {
    const f = await host();
    // The host's request, polled once to have a task of the right form; the loop then sees only the tasks served here.
    const probe = await listener(f);
    const probeState = await holderState();
    await request(f);
    const base = await poll(client(f, probe.port), probeState);
    const forged = (n: number, change: Partial<ReleaseTask>): ReleaseTask => ({ ...base, release_id: `rel-pace${String(n).padStart(8, "0")}`, ...change });
    const confirmation = base.confirmation;
    if (confirmation === null) throw new Error("the fixture's request carries a confirmation");
    const sid = /\/(s\d+)@/.exec(base.ref)?.[1] ?? "";
    // A `SealedDates` of the served version that parses and fits its days, under a signature over other bytes.
    const dates = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", sid, n: base.n, blob_sha256: base.blob_sha256, strict_epoch: 1, valid_until: "2027-12-31", document_date: null, at: "2026-11-01T12:00:00Z" });
    // Each signature swapped for another valid one by the same signer over other bytes, so `ssh-keygen` runs and refuses.
    const served: ReleaseTask[] = [
      forged(1, { operation: { ...base.operation, signature: confirmation.signature } }),
      forged(2, { confirmation: { ...confirmation, signature: base.operation.signature } }),
      forged(3, { valid_until: "2027-12-31", dates: { statement: dates, signature: confirmation.signature } }),
    ];
    const keygen = countingKeygen();
    const startsAtAsk: number[] = [];
    let end: AbortController | null = null;
    const l = await loopOn({
      f,
      pace: false,
      keygen: keygen.path,
      port: scripted(
        served.map((task) => () => {
          startsAtAsk.push(keygen.verifies());
          return Promise.resolve({ status: 200, body: task });
        }),
        () => end,
      ),
    });
    end = l.end;
    await l.start();
    expect(l.waits).toEqual([POLL_MS, POLL_MS, POLL_MS]);
    expect(l.events.filter((event) => event.code === "sealed-release-denied").map((event) => event.reason)).toEqual(["sealed-signature-invalid", "sealed-release-unconfirmed", "sealed-dates-mismatch"]);
    // Per ask at most one start each for the operation (kept once verified), the list check of V1, the confirmation and
    // the statement: 1 (the operation fails), 3 (operation, list, confirmation), 3 (list, confirmation, statement).
    startsAtAsk.push(keygen.verifies());
    expect(startsAtAsk).toEqual([0, 1, 4, 7]);
  });

  it("409, 503, a channel failure and a 200 without a request each wait POLL_MS (R3)", async () => {
    const f = await host();
    let end: AbortController | null = null;
    const answers = [
      () => Promise.resolve({ status: 409, body: { error: "sealed-holder-journal-behind" } }),
      () => Promise.resolve({ status: 503, body: { error: "keyholder-busy" } }),
      () => Promise.reject(new HolderError("sealed-holder-channel-failed", "invented failure")),
      () => Promise.resolve({ status: 200, body: { invented: true } }),
    ];
    const l = await loopOn({ f, pace: false, port: scripted(answers, () => end) });
    end = l.end;
    await l.start();
    expect(l.waits).toEqual([POLL_MS, POLL_MS, POLL_MS, POLL_MS]);
  });

  it("a 204 well before the wait waits POLL_MS; one after the wait asks again at once", async () => {
    const f = await host();
    let at = 0;
    let end: AbortController | null = null;
    const answers = [
      () => Promise.resolve({ status: 204, body: null }),
      () => {
        at += REQUEST_WAIT_CEILING_S * 1000;
        return Promise.resolve({ status: 204, body: null });
      },
    ];
    const asks: string[] = [];
    const l = await loopOn({ f, pace: false, clock: () => at, port: scripted(answers, () => end, asks) });
    end = l.end;
    await l.start();
    expect(asks).toHaveLength(3);
    expect(l.waits).toEqual([POLL_MS]);
  });

  it("a throw that is no HolderError ends the loop with it (R3)", async () => {
    const f = await host();
    const probe = await listener(f);
    await request(f);
    const task = await poll(client(f, probe.port), await holderState());
    let end: AbortController | null = null;
    const l = await loopOn({ f, pace: false, port: scripted([() => Promise.resolve({ status: 200, body: task })], () => end) });
    end = l.end;
    const failure = new TypeError("invented failure");
    l.wiring.toEndpoint = () => Promise.reject(failure);
    await expect(l.start()).rejects.toBe(failure);
  });
});

describe("the end of a run (w25, S3 of the 4i-6a security review)", () => {
  it("the run's end has a HolderError as its reason, from the run's signal and from endRun", async () => {
    const outer = new AbortController();
    const end = runEnd(outer.signal);
    outer.abort();
    expect(end.signal.reason).toBeInstanceOf(HolderError);
    expect((end.signal.reason as HolderError).code).toBe("sealed-holder-run-ended");
    const own = new AbortController();
    await endRun({ end: own, notifier: { drain: () => Promise.resolve() }, state: { writer: new SerialWriter(), release: () => undefined } });
    expect(own.signal.reason).toMatchObject({ code: "sealed-holder-run-ended" });
  });

  it("a report cut by the run's end leaves the delivery and keeps the report in its spool for the next run, without an event (issue #411)", async () => {
    const e = await endpoint();
    const f = await host();
    let reporting!: () => void;
    const reported = new Promise<void>((done) => (reporting = done));
    const outer = new AbortController();
    const l = await loopOn({
      f,
      endpoints: e.endpoints,
      outer: outer.signal,
      port: (plain) => ({
        request: (method, path, body, signal, answer) => {
          if (path !== REPORTS_PATH) return plain.request(method, path, body, signal, answer);
          reporting();
          // As the client does once the signal aborted after the signature: it throws the signal's reason.
          return cutBy(signal);
        },
        postFrame: (path, frame, signal) => plain.postFrame(path, frame, signal),
      }),
    });
    const id = await request(f);
    const task = await poll(client(f, l.port), l.state);
    expect(task.release_id).toBe(id);
    const releasing = l.wiring.toEndpoint(task);
    await reported;
    // A bare abort, as SIGTERM gives it to `run`.
    outer.abort();
    expect(await releasing).toEqual({ verdict: "released", delivery: { delivered: true, at: expect.any(String) as string }, report: "spooled" });
    expect(l.events.map((event) => event.code)).toEqual(["sealed-release"]);
    expect(readSpool(l.state.dir, REPORT_SPOOL)).toHaveLength(1);
  });

  it("the run's end while a frame is sent: the loop ends before the lock goes, and the outcome stays in the spool", async () => {
    const f = await host({ sinks: ["caller", SINK] });
    let framing!: () => void;
    const framed = new Promise<void>((done) => (framing = done));
    const l = await loopOn({
      f,
      port: (plain) => ({
        request: (method, path, body, signal, answer) => plain.request(method, path, body, signal, answer),
        postFrame: (_path, _frame, signal) => {
          framing();
          return cutBy(signal);
        },
      }),
    });
    const id = await request(f, "caller");
    const order: string[] = [];
    const loop = l.start().then(() => order.push("loop"));
    await framed;
    await endRun({ end: l.end, notifier: { drain: () => Promise.resolve() }, state: { writer: l.state.writer, release: () => order.push("lock") }, loop });
    expect(order).toEqual(["loop", "lock"]);
    expect(readSpool(l.state.dir, OUTCOME_SPOOL).map((line) => line.includes(id))).toEqual([true]);
    expect((await api(f, "GET", `/v1/sealed/releases/${id}?scope=acme`)).status).not.toBe(200);
  });
});
