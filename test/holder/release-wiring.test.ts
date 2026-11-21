import { readdirSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelQueue, VERIFY_ANSWER, type ChannelAnswer, type ChannelPort } from "../../src/holder/client.js";
import type { ReleaseBlock } from "../../src/holder/config.js";
import type { EventInput } from "../../src/holder/event-schema.js";
import { BoundedOnce } from "../../src/holder/events.js";
import type { IntegrityInput, IntegrityOutcome } from "../../src/holder/integrity.js";
import { INTEGRITY_PATH, IntegrityGate, integrityGate } from "../../src/holder/integrity-gate.js";
import { OUTCOME_SPOOL, OUTCOMES_PATH, ReleaseOutcomes } from "../../src/holder/outcomes.js";
import { ReleaseDecisions } from "../../src/holder/release.js";
import { HeldRevocations, verifyBySshKeygen } from "../../src/holder/revocations.js";
import { hello, helloHead, releaseOf, releaseWiring, type HolderRuntime, type ReleaseWiring, type ReleaseWiringInput } from "../../src/holder/run.js";
import type { OpenedState } from "../../src/holder/state.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { REQUESTS_PATH, SpawnBudget, VERIFY_PATH } from "../../src/sealed/channel.js";
import { RELAY_PATH } from "../../src/sealed/direct.js";
import { SEALED_CHANNEL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import type { JournalHead } from "../../src/sealed/statements.js";
import { ROOT } from "../arch/graph.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { client, holderKeys, holderState, host, listAcme, listener, lockOf, ownDecrypt, poll, releaseConfig, request, useReleaseHost, VALUE, type Host } from "./release-host-fixtures.js";

// The one channel queue and the one wiring of release under `run` (architecture.md §16.18 4i-6b, w5, w6, w7, w18, w19;
// S4 of the 4i-6a security review), against the fake host over the real channel listener and a local TLS endpoint with
// a key made in the test. Nothing asks for a request on its own: the tests poll by hand. Holders, keys, grants and values
// are invented.

useReleaseHost();

const HEAD: JournalHead = { state_id: `st-${"a".repeat(32)}`, journal_lines: 0, journal_sha256: "0".repeat(64), journal_prev: "0".repeat(64) };
const FIELDS = { machine: "machine-a", process: "b".repeat(32), verify: "on", integrity: "on", release: "on" } as const;
const UNREACHABLE: ReleaseBlock["endpoints"] = [{ id: "tax-office", url: "https://127.0.0.1:9/inbox", spki_sha256: "a".repeat(64) }];

const turns = (): Promise<void> => new Promise((done) => setImmediate(done));

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/** A local TLS endpoint that answers 201 and counts what it got. */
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

interface Rig {
  f: Host;
  state: OpenedState;
  held: HeldRevocations;
  wiring: ReleaseWiring;
  events: EventInput[];
  hellos: unknown[];
  queue: ChannelQueue;
}

/**
 * A holder state with its list, the host's request polled by hand, and the wiring as `run` makes it, over a queue whose
 * hello is answered here (and recorded) while everything else reaches the fake host.
 */
async function rig(over: Partial<ReleaseWiringInput> & { endpoints?: ReleaseBlock["endpoints"] } = {}): Promise<Rig & { task: Awaited<ReturnType<typeof poll>> }> {
  const f = await host();
  const { port } = await listener(f);
  const state = await holderState();
  await listAcme(state);
  const plain = client(f, port);
  await request(f);
  const task = await poll(plain, state);
  const hellos: unknown[] = [];
  const split: ChannelPort = {
    request: (method, path, body, signal, answer) => {
      if (path !== "/keyholder/v1/hello") return plain.request(method, path, body, signal, answer);
      hellos.push(body);
      return Promise.resolve({ status: 204, body: null });
    },
    postFrame: (path, frame, signal) => plain.postFrame(path, frame, signal),
  };
  const run = new AbortController();
  const queue = new ChannelQueue({ client: split, signal: run.signal });
  const events: EventInput[] = [];
  const held = new HeldRevocations(state);
  const { endpoints, ...rest } = over;
  const wiring = releaseWiring({
    config: releaseConfig(port, endpoints ?? UNREACHABLE),
    keygen: KEYGEN,
    signEnv: { HOME: tempDir("holder-home-") },
    state,
    held,
    channel: queue,
    decrypt: ownDecrypt(),
    gate: () => Promise.resolve("ok"),
    now: () => f.clock.now,
    signal: run.signal,
    send: (sent) => {
      events.push(...sent);
      return Promise.resolve();
    },
    once: new BoundedOnce(),
    log: jsonLogger(() => undefined),
    ...rest,
  });
  if (wiring === null) throw new Error("the wiring was not made with the release block");
  return { f, state, held, wiring, events, hellos, queue, task };
}

describe("the channel's queue (w6)", () => {
  it("a hung outcome POST and a hung frame each hold a hello at a counting fake channel; the run's signal goes with every request", async () => {
    const seen: string[] = [];
    const signals: AbortSignal[] = [];
    const hung: ((answer: ChannelAnswer) => void)[] = [];
    const fake: ChannelPort = {
      request: (_method, path, _body, signal) => {
        seen.push(path);
        if (signal !== undefined) signals.push(signal);
        if (path !== OUTCOMES_PATH) return Promise.resolve({ status: 204, body: null });
        return new Promise((done) => hung.push(done));
      },
      postFrame: (path, _frame, signal) => {
        seen.push(`frame ${path}`);
        if (signal !== undefined) signals.push(signal);
        return new Promise((done) => hung.push(done));
      },
    };
    const run = new AbortController();
    const queue = new ChannelQueue({ client: fake, signal: run.signal });
    const outcome = queue.request("POST", OUTCOMES_PATH, { invented: true });
    const first = hello(queue, FIELDS, () => Promise.resolve(HEAD), new AbortController().signal);
    await turns();
    expect(seen).toEqual([OUTCOMES_PATH]);
    hung.shift()?.({ status: 201, body: null });
    await outcome;
    expect((await first).status).toBe(204);
    expect(seen).toEqual([OUTCOMES_PATH, "/keyholder/v1/hello"]);

    const frame = queue.postFrame(OUTCOMES_PATH, Buffer.from("invented frame", "utf8"));
    const second = hello(queue, FIELDS, () => Promise.resolve(HEAD), new AbortController().signal);
    await turns();
    expect(seen.slice(2)).toEqual([`frame ${OUTCOMES_PATH}`]);
    hung.shift()?.({ status: 201, body: null });
    await frame;
    await second;
    expect(seen.slice(2)).toEqual([`frame ${OUTCOMES_PATH}`, "/keyholder/v1/hello"]);
    run.abort();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(signals).toHaveLength(4);
  });
});

describe("the wiring of release under run (w5, w7, w18, w19, S4)", () => {
  it("without the release block nothing of release is made, and the state takes its own instances afterwards", async () => {
    const f = await host();
    const { port } = await listener(f);
    const state = await holderState();
    const { release, ...config } = releaseConfig(port, UNREACHABLE);
    expect(release).toBeDefined();
    const queue = new ChannelQueue({ client: client(f, port), signal: new AbortController().signal });
    const made = releaseWiring({ config, keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, state, held: new HeldRevocations(state), channel: queue, decrypt: ownDecrypt(), gate: () => Promise.resolve("ok"), now: () => f.clock.now, signal: new AbortController().signal, send: () => Promise.resolve(), once: new BoundedOnce(), log: jsonLogger(() => undefined) });
    expect(made).toBeNull();
    expect(() => new ReleaseDecisions({ instance: "inst-a", keygen: KEYGEN, state, held: new HeldRevocations(state), caps: { entry: 3, scope: 20 }, endpoints: [], verifyRevocation: verifyBySshKeygen, listed: () => Promise.resolve(true), gate: () => Promise.resolve("ok"), now: () => f.clock.now, decrypt: ownDecrypt() })).not.toThrow();
    expect(() => new ReleaseOutcomes({ instance: "inst-a", holder: holderKeys().id, state, sign: () => Promise.reject(new Error("not signed in this test")), client: queue, now: () => f.clock.now, refused: () => undefined, held: () => undefined, unreported: () => undefined })).not.toThrow();
  });

  it("with the block but without the own unwrap nothing of release is made, and the run logs the code (holder-release-off)", async () => {
    const f = await host();
    const { port } = await listener(f);
    const state = await holderState();
    const logged: string[] = [];
    const runtime: HolderRuntime = { config: releaseConfig(port, UNREACHABLE), signEnv: { HOME: tempDir("holder-home-") }, log: jsonLogger((line) => logged.push(line)), transport: () => Promise.reject(new Error("no notifier in this test")), now: () => f.clock.now, uid: 0 };
    const queue = new ChannelQueue({ client: client(f, port), signal: new AbortController().signal });
    const made = releaseOf({ runtime, decrypt: { code: "sealed-age-untrusted" }, keygen: KEYGEN, state, held: new HeldRevocations(state), channel: queue, gate: () => Promise.resolve("ok"), signal: new AbortController().signal, send: () => Promise.resolve(), once: new BoundedOnce() });
    expect(made).toBeNull();
    expect(logged.map((line) => JSON.parse(line) as { event: string; code: string })).toEqual([expect.objectContaining({ event: "holder-release-off", code: "sealed-age-untrusted" })]);
    expect(() => new ReleaseDecisions({ instance: "inst-a", keygen: KEYGEN, state, held: new HeldRevocations(state), caps: { entry: 3, scope: 20 }, endpoints: [], verifyRevocation: verifyBySshKeygen, listed: () => Promise.resolve(true), gate: () => Promise.resolve("ok"), now: () => f.clock.now, decrypt: ownDecrypt() })).not.toThrow();
  });

  it("hands the opened state itself to both instances: a second of either for that state throws (S4)", async () => {
    const r = await rig();
    expect(() => new ReleaseDecisions({ instance: "inst-a", keygen: KEYGEN, state: r.state, held: r.held, caps: { entry: 3, scope: 20 }, endpoints: [], verifyRevocation: verifyBySshKeygen, listed: () => Promise.resolve(true), gate: () => Promise.resolve("ok"), now: () => r.f.clock.now, decrypt: ownDecrypt() })).toThrow(expect.objectContaining({ code: "sealed-holder-release-twice" }));
    expect(() => new ReleaseOutcomes({ instance: "inst-a", holder: holderKeys().id, state: r.state, sign: () => Promise.reject(new Error("not signed in this test")), client: r.queue, now: () => r.f.clock.now, refused: () => undefined, held: () => undefined, unreported: () => undefined })).toThrow(expect.objectContaining({ code: "sealed-holder-release-twice" }));
  });

  it("the decision and the sink read the one release.endpoints: the listed endpoint is tried and fails as unreachable, with its events (w18, w15)", async () => {
    const r = await rig();
    expect(await r.wiring.toEndpoint(r.task)).toEqual({ verdict: "released", delivery: { delivered: false, code: "sealed-endpoint-unreachable" }, report: "none" });
    const place = { scope: "acme", op: r.f.op, ref: r.task.ref };
    expect(r.events).toEqual([{ code: "sealed-release", ...place }, { code: "sealed-endpoint-failed", ...place, reason: "sealed-endpoint-unreachable" }]);
    const unlisted = await rig({ endpoints: [{ id: "other-office", url: "https://127.0.0.1:9/inbox", spki_sha256: "a".repeat(64) }] });
    expect(await unlisted.wiring.toEndpoint(unlisted.task)).toMatchObject({ verdict: "denied", code: "sealed-release-endpoint-unlisted" });
    expect(unlisted.events).toEqual([{ code: "sealed-release-denied", scope: "acme", op: unlisted.f.op, ref: unlisted.task.ref, reason: "sealed-release-endpoint-unlisted" }]);
  });

  it("a hello beside a release in flight carries the journal's head after it (w5)", async () => {
    let entered!: () => void;
    const inGate = new Promise<void>((done) => (entered = done));
    let open!: () => void;
    const gateOpen = new Promise<void>((done) => (open = done));
    const r = await rig({
      gate: async () => {
        entered();
        await gateOpen;
        return "ok";
      },
    });
    const before = r.state.journal().head().journal_lines;
    const releasing = r.wiring.toEndpoint(r.task);
    await inGate;
    const said = hello(r.queue, FIELDS, helloHead(r.state, r.wiring), new AbortController().signal);
    await turns();
    open();
    expect((await said).status).toBe(204);
    expect(await releasing).toMatchObject({ verdict: "released" });
    expect(r.state.journal().head().journal_lines).toBe(before + 1);
    expect(r.hellos).toEqual([expect.objectContaining({ ...FIELDS, state_id: r.state.current().state_id, journal_lines: before + 1, journal_sha256: r.state.journal().head().journal_sha256 })]);
  });

  it("a revocation the direct path holds while the release waits for its line denies the release of the made instance (w7, T3)", async () => {
    let r: Rig | null = null;
    const made = await rig({
      gate: () => {
        // The direct path holds a receipted lock through the run's HeldRevocations after the held ones were read.
        if (r !== null) void r.held.hold(lockOf(r.f.sid));
        return Promise.resolve("ok");
      },
    });
    r = made;
    expect(await made.wiring.toEndpoint(made.task)).toMatchObject({ verdict: "denied", code: "sealed-release-locked" });
    expect(made.events[0]).toEqual({ code: "sealed-release-denied", scope: "acme", op: made.f.op, ref: made.task.ref, reason: "sealed-release-locked" });
    expect(made.state.journal().releaseCount({ op: made.f.op })).toBe(0);
  });

  it("a spool found broken after the value reached the endpoint is sent as its event, and the error goes on (w12, S4)", async () => {
    const e = await endpoint();
    const r = await rig({ endpoints: e.endpoints });
    await r.state.appendSpool(OUTCOME_SPOOL, '{"statement":"cut by an invented cra');
    await expect(r.wiring.toEndpoint(r.task)).rejects.toMatchObject({ code: "sealed-holder-outcome-spool-broken" });
    expect(e.received).toHaveLength(1);
    expect(r.events).toEqual([{ code: "sealed-holder-outcome-spool-broken", scope: "acme", op: r.f.op, ref: r.task.ref }]);
    expect(JSON.stringify(r.events)).not.toContain(VALUE);
  });

  it("no source of the holder but the sinks names observeBody, so run never sets the seam (w19)", () => {
    const dir = join(ROOT, "src/holder");
    const naming = readdirSync(dir).filter((name) => name.endsWith(".ts") && readFileSync(join(dir, name), "utf8").includes("observeBody"));
    expect(naming).toEqual(["sinks.ts"]);
  });
});

describe("the holder's one place on the host (#417)", () => {
  /** How long the host holds a check at most: the release's integrity check frees it once it came back. */
  const HOLD_MS = 3_000;
  const OK: IntegrityOutcome = { result: "ok", manifest: { seq: 1, at: "2026-11-01T12:00:00Z", sha256: "c".repeat(64) }, repeat: false };

  const busy = (answer: { status: number; body: unknown }): boolean =>
    answer.status === 503 && typeof answer.body === "object" && answer.body !== null && "error" in answer.body && answer.body.error === "keyholder-busy";

  interface Placed {
    f: Host;
    state: OpenedState;
    plain: ReturnType<typeof client>;
    wiring: ReleaseWiring;
    /** Resolves once the host checks a message on a held path. */
    inCheck: Promise<void>;
    /** Lets the held checks go on. */
    free: () => void;
    /** The paths whose check the host finished, in order. */
    checked: string[];
  }

  /** A request poll with the journal's head and `wait` seconds, as `requestsPath` makes it with 30. */
  const pollPath = (state: OpenedState, wait: number): string => {
    const head = state.journal().head();
    return `${REQUESTS_PATH}?wait=${String(wait)}&state_id=${state.current().state_id}&journal_lines=${String(head.journal_lines)}&journal_sha256=${head.journal_sha256}&journal_prev=${head.journal_prev}`;
  };
  const polls = (p: Placed): string[] => p.checked.filter((path) => path.startsWith(REQUESTS_PATH));

  /**
   * The host with its one place per holder, whose check of a message on one of the `held` paths waits while it holds
   * that place, until the integrity check of release `gateCall` (1 for the first) came back or `HOLD_MS` passed after it
   * began; the holder's one client, the queue over it and the integrity gate with its request on that client, as `run`
   * wires them. Only the verdict of the manifest is a double: `ok` for every answer that is not busy.
   */
  async function placed(held: readonly string[], gateCall = 1): Promise<Placed> {
    const f = await host();
    let entered!: () => void;
    const inCheck = new Promise<void>((done) => (entered = done));
    let free!: () => void;
    const freed = new Promise<void>((done) => (free = done));
    let calls = 0;
    const checked: string[] = [];
    const verify: typeof verifySshSignature = async (input) => {
      if (input.namespace !== SEALED_CHANNEL_NAMESPACE) return verifySshSignature(input);
      const { path } = JSON.parse(Buffer.from(input.message).toString("utf8")) as { path: string };
      if (held.some((prefix) => path.startsWith(prefix))) {
        entered();
        await freed;
      }
      const result = await verifySshSignature(input);
      checked.push(path);
      return result;
    };
    const { port } = await listener(f, undefined, new SpawnBudget(), verify);
    const state = await holderState();
    await listAcme(state);
    const plain = client(f, port);
    const run = new AbortController();
    const integrity = new IntegrityGate({
      state,
      instance: "inst-a",
      keygen: KEYGEN,
      now: () => f.clock.now,
      log: jsonLogger(() => undefined),
      fetch: (cut) => {
        const fetched = plain.request("GET", INTEGRITY_PATH, undefined, cut);
        calls += 1;
        if (calls !== gateCall) return fetched;
        setTimeout(free, HOLD_MS);
        fetched.then(free, free);
        return fetched;
      },
      send: () => Promise.resolve(),
      first: () => true,
      holderKeys: [],
      check: (input: IntegrityInput) => Promise.resolve(input.fetched.kind === "answer" && !busy(input.fetched) ? OK : { result: "failed" }),
    });
    const wiring = releaseWiring({
      config: releaseConfig(port, UNREACHABLE),
      keygen: KEYGEN,
      signEnv: { HOME: tempDir("holder-home-") },
      state,
      held: new HeldRevocations(state),
      channel: new ChannelQueue({ client: plain, signal: run.signal }),
      decrypt: ownDecrypt(),
      gate: () => integrityGate(integrity, run.signal),
      now: () => f.clock.now,
      signal: run.signal,
      send: () => Promise.resolve(),
      once: new BoundedOnce(),
      log: jsonLogger(() => undefined),
    });
    if (wiring === null) throw new Error("the wiring was not made with the release block");
    return { f, state, plain, wiring, inCheck, free, checked };
  }

  it("a release while the relay and the verify of a poll round are in flight is not refused for busy, nor are they", async () => {
    const p = await placed([RELAY_PATH, VERIFY_PATH]);
    await request(p.f);
    const task = await poll(p.plain, p.state);
    const relay = p.plain.request("GET", RELAY_PATH);
    await p.inCheck;
    const verify = p.plain.request("GET", VERIFY_PATH, undefined, undefined, VERIFY_ANSWER);
    expect(await p.wiring.toEndpoint(task)).toMatchObject({ verdict: "released" });
    expect(busy(await relay)).toBe(false);
    expect(busy(await verify)).toBe(false);
  });

  it("a release while the outcome of the release before it is in flight is not refused for busy", async () => {
    const p = await placed([OUTCOMES_PATH], 2);
    await request(p.f);
    await request(p.f);
    const first = await poll(p.plain, p.state);
    const second = await poll(p.plain, p.state);
    const releasing = p.wiring.toEndpoint(first);
    await p.inCheck;
    expect(await p.wiring.toEndpoint(second)).toMatchObject({ verdict: "released" });
    expect(await releasing).toMatchObject({ verdict: "released" });
  });

  // The long poll beside the place (R2 of the #422 review).
  it("the long poll holds no place while the host holds it: the relay and the verify of a round go through before it answers", async () => {
    const p = await placed([]);
    let answered = false;
    // A wait of 15 s keeps the poll open well past the relay and the verify, also on a loaded machine.
    const polled = p.plain.request("GET", pollPath(p.state, 15)).then((answer) => {
      answered = true;
      return answer;
    });
    // Past the host's check of the poll: from here the host holds no place for it.
    await vi.waitFor(
      () => {
        expect(polls(p)).toHaveLength(1);
      },
      { timeout: 10_000, interval: 20 },
    );
    expect(busy(await p.plain.request("GET", RELAY_PATH))).toBe(false);
    expect(busy(await p.plain.request("GET", VERIFY_PATH, undefined, undefined, VERIFY_ANSWER))).toBe(false);
    expect(answered).toBe(false);
    expect((await polled).status).toBe(204);
  }, 60_000);

  it("the long poll waits for a place another request holds and goes only once that one is answered", async () => {
    const p = await placed([RELAY_PATH]);
    const relay = p.plain.request("GET", RELAY_PATH);
    await p.inCheck;
    const polled = p.plain.request("GET", pollPath(p.state, 1));
    await new Promise((done) => setTimeout(done, 300));
    expect(polls(p)).toEqual([]);
    p.free();
    expect(busy(await relay)).toBe(false);
    expect((await polled).status).toBe(204);
    expect(p.checked.map((path) => path.split("?")[0])).toEqual([RELAY_PATH, REQUESTS_PATH]);
  });
});

describe("the expiry read again in the journal line's turn (S2 of the #422 review)", () => {
  /** The `denied` lines of the state's journal as written. */
  const deniedLines = (state: OpenedState): unknown[] =>
    readFileSync(join(state.dir, "journal.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line))
      .filter((line) => typeof line === "object" && line !== null && "kind" in line && line.kind === "denied");

  it("a request that expired while its gate waited is denied sealed-release-expired, journaled, and nothing is released", async () => {
    let r: Awaited<ReturnType<typeof rig>> | null = null;
    const made = await rig({
      gate: () => {
        // The gate's request waited for the place past the request's `expires_at`, not past the operation's `not_after`.
        if (r !== null) r.f.clock.now = new Date(Date.parse(r.task.expires_at) + 1_000);
        return Promise.resolve("ok");
      },
    });
    r = made;
    expect(await made.wiring.toEndpoint(made.task)).toMatchObject({ verdict: "denied", code: "sealed-release-expired" });
    expect(made.state.journal().releaseCount({ op: made.f.op })).toBe(0);
    expect(deniedLines(made.state)).toEqual([expect.objectContaining({ kind: "denied", release_id: made.task.release_id, reason: "operation", code: "sealed-release-expired" })]);
  });

  it("an operation past not_after while the gate waited is denied sealed-operation-expired, and nothing is released", async () => {
    let r: Awaited<ReturnType<typeof rig>> | null = null;
    const made = await rig({
      gate: () => {
        if (r !== null) r.f.clock.now = new Date(Date.parse(r.task.expires_at) + 2 * 24 * 60 * 60_000);
        return Promise.resolve("ok");
      },
    });
    r = made;
    expect(await made.wiring.toEndpoint(made.task)).toMatchObject({ verdict: "denied", code: "sealed-operation-expired" });
    expect(made.state.journal().releaseCount({ op: made.f.op })).toBe(0);
    expect(deniedLines(made.state)).toEqual([expect.objectContaining({ kind: "denied", release_id: made.task.release_id, reason: "operation", code: "sealed-operation-expired" })]);
  });
});
