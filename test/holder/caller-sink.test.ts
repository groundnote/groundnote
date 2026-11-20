import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { HolderClient, type ChannelAnswer } from "../../src/holder/client.js";
import { HolderError } from "../../src/holder/config.js";
import { OUTCOME_SPOOL, OUTCOMES_PATH, ReleaseOutcomes, SETTLED, type HeldOutcome, type OwnPass, type RefusedOutcome } from "../../src/holder/outcomes.js";
import { CALLER_RETRY_MS, CallerSink, releaseToCaller } from "../../src/holder/sinks.js";
import { readSpool, SignedLine, type OpenedState } from "../../src/holder/state.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { canonicalJson, FUTURE_SKEW_MS } from "../../src/sealed/chain.js";
import { EXPIRY_GRACE_MS, ReleaseTask, REQUEST_TTL_MS } from "../../src/sealed/channel.js";
import { callerKey } from "../../src/sealed/caller-store.js";
import { readRelease } from "../../src/sealed/releases.js";
import { SealedReleaseOutcome } from "../../src/sealed/statements.js";
import { holderId, KEYGEN, sshKey } from "../helpers/sealed-keys.js";
import { NOW, tempDir } from "../support/db.js";
import { holderConfig } from "./client-fixtures.js";
import { api, capturing, client, close, filesUnder, holder, holderKeys, holderState, host, listener, poll, request, SINK, useReleaseHost, VALUE, valueForms, type Holder, type Host } from "./release-host-fixtures.js";

// The sink `caller` of the always-on holder (architecture.md §16.18 4i-5): the value only as the part of one frame beside
// its `released` outcome, against the fake host of 4g-4 over the real channel listener and the public app sharing one
// caller store; and the sink's rules for sending again against stubs. Names, grants, ids and values are invented.

useReleaseHost();

const zeroed = (buffer: Buffer): boolean => buffer.length > 0 && buffer.every((byte) => byte === 0);
const VALUE_BYTES = Buffer.from(VALUE, "utf8");
const FILLER = Buffer.from("ERFUNDENER-FUELLWERT", "utf8");
const NONE = [0, 0, 0, 0];

/** How many of `bodies` hold each form of the value: raw, base64, base64url, hex. */
const formsIn = (bodies: Buffer[]): number[] => valueForms(VALUE).map((form) => bodies.filter((body) => body.includes(form)).length);

/** The bodies that hold the raw value: the frames the holder posted. */
const framesIn = (bodies: Buffer[]): Buffer[] => bodies.filter((body) => body.includes(VALUE_BYTES));

/** Fills Anna's four places in the caller store, so the host answers `503 caller-store-full`; `free` gives one back. */
function fill(f: Host): { free: () => void } {
  for (let i = 0; i < 4; i += 1) expect(f.callers.hold(callerKey("acme", `rel-fuell0000${String(i)}00`), f.anna, FILLER, f.clock.now)).toBe(true);
  return {
    free: () => {
      f.callers.take(callerKey("acme", "rel-fuell0000000"), f.anna, f.clock.now)?.fill(0);
    },
  };
}

interface Rig {
  f: Host;
  h: Holder;
  channel: HolderClient;
  /** What the holder's spool sends and what the host answered, by status and error. */
  plain: { status: number; body: unknown }[];
  /** Every request body the host's channel read, copied before the channel zeroes it. */
  seen: Buffer[];
  /** Every frame the sink built, kept to see it zeroed. */
  bodies: Buffer[];
  /** The value as `release` handed it, kept to see it zeroed. */
  values: Buffer[];
  /** The spool as it stood when the sink got the value. */
  spoolAtHandOver: string[];
  state: OpenedState;
  id: string;
  task: ReleaseTask;
  run: () => ReturnType<typeof releaseToCaller>;
}

/**
 * The fake host with an operation naming `caller`, its listener, the holder and the sink, with a request handed. `frames`
 * wraps the channel's `postFrame`, `now` is the sink's clock (the host's by default).
 */
async function rig(options: { frames?: (inner: HolderClient) => Pick<HolderClient, "postFrame">; now?: () => Date; before?: (f: Host) => void } = {}): Promise<Rig> {
  const f = await host({ sinks: ["caller", SINK] });
  options.before?.(f);
  const seen: Buffer[] = [];
  const { port } = await listener(f, (body) => seen.push(Buffer.from(body)));
  const channel = client(f, port);
  const plain: { status: number; body: unknown }[] = [];
  const counting: Pick<HolderClient, "request"> = {
    request: async (...args) => {
      const answer = await channel.request(...args);
      if (args[1] === OUTCOMES_PATH) plain.push({ status: answer.status, body: answer.body });
      return answer;
    },
  };
  const h = holder(f, await holderState(), counting);
  const bodies: Buffer[] = [];
  const values: Buffer[] = [];
  const spoolAtHandOver: string[] = [];
  const sink = new CallerSink({ client: options.frames?.(channel) ?? channel, outcomes: h.outcomes, now: options.now ?? (() => f.clock.now), signal: new AbortController().signal, retryMs: 0, observeBody: (body) => bodies.push(body) });
  const id = await request(f, "caller");
  const task = await poll(channel, h.state);
  const watched: Pick<CallerSink, "handOver"> = {
    handOver: (t) => {
      const inner = sink.handOver(t);
      return (value) => {
        values.push(value);
        spoolAtHandOver.push(...readSpool(h.state.dir, OUTCOME_SPOOL));
        return inner(value);
      };
    },
  };
  return { f, h, channel, plain, seen, bodies, values, spoolAtHandOver, state: h.state, id, task, run: () => releaseToCaller({ decisions: h.decisions, outcomes: h.outcomes, sink: watched, task }) };
}

const fetchValue = (f: Host, id: string): Promise<Response> => api(f, "GET", `/v1/sealed/releases/${id}?scope=acme`);

/** Whether `text` holds the value in any of its forms. */
const anyForm = (text: string): boolean => valueForms(VALUE).some((form) => text.includes(form.toString("utf8")));

describe("a caller release end to end with the host of 4g-4 (16.14 4i, 16.18 4i-5)", () => {
  it("the host takes the frame, the requester gets the value exactly once; no value in logs, state_dir, temp or the spool", async () => {
    const r = await rig();
    const temp = tempDir("holder-caller-tmp-");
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
    expect(result).toEqual({ verdict: "released", delivery: { delivered: true } });
    // The value went out once, as the part after the first newline, with the spooled outcome as the head.
    const frames = framesIn(r.seen);
    expect(frames).toHaveLength(1);
    const [frame] = frames;
    if (frame === undefined) throw new Error("no frame");
    const newline = frame.indexOf(0x0a);
    expect(frame.subarray(newline + 1).equals(VALUE_BYTES)).toBe(true);
    expect(r.spoolAtHandOver).toEqual([frame.subarray(0, newline).toString("utf8")]);
    const line = SignedLine.parse(JSON.parse(r.spoolAtHandOver[0] ?? ""));
    expect(SealedReleaseOutcome.parse(JSON.parse(line.statement))).toMatchObject({ release_id: r.id, outcome: "released", sink: "caller" });
    // Only that frame holds the value, and no body holds it in another form.
    expect(formsIn(r.seen)).toEqual([1, 0, 0, 0]);
    expect(r.plain).toEqual([]);
    expect(readSpool(r.state.dir, OUTCOME_SPOOL)).toEqual([]);
    expect(r.spoolAtHandOver.some(anyForm)).toBe(false);
    expect(anyForm(written.join(""))).toBe(false);
    for (const file of [...filesUnder(r.state.dir), ...filesUnder(temp)]) expect(formsIn([readFileSync(file)])).toEqual(NONE);
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies.every(zeroed)).toBe(true);
    expect(r.values.every(zeroed)).toBe(true);
    const first = await fetchValue(r.f, r.id);
    expect(first.status).toBe(200);
    expect(Buffer.from(await first.arrayBuffer()).equals(VALUE_BYTES)).toBe(true);
    const second = await fetchValue(r.f, r.id);
    expect(second.status).toBe(410);
    expect(await second.json()).toMatchObject({ error: "release-consumed" });
  });

  it("a full store: the frame goes again after 503 caller-store-full and is taken once a place is free", async () => {
    let full = { free: (): void => undefined };
    const answers: number[] = [];
    const r = await rig({
      before: (f) => {
        full = fill(f);
      },
      frames: (inner) => ({
        postFrame: async (path, frame) => {
          const answer = await inner.postFrame(path, frame);
          answers.push(answer.status);
          if (answer.status === 503) full.free();
          return answer;
        },
      }),
    });
    expect(await r.run()).toEqual({ verdict: "released", delivery: { delivered: true } });
    expect(answers).toEqual([503, 201]);
    expect(r.bodies).toHaveLength(2);
    expect(r.bodies.every(zeroed)).toBe(true);
    expect(r.values.every(zeroed)).toBe(true);
    const fetched = await fetchValue(r.f, r.id);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(VALUE_BYTES)).toBe(true);
  });

  it("a lost answer: the frame goes again, the host answers 200 for the same bytes and holds one copy", async () => {
    const answers: number[] = [];
    const r = await rig({
      frames: (inner) => ({
        postFrame: async (path, frame) => {
          const answer = await inner.postFrame(path, frame);
          answers.push(answer.status);
          if (answers.length === 1) throw new HolderError("sealed-holder-channel-failed", "invented: the answer was lost");
          return answer;
        },
      }),
    });
    expect(await r.run()).toEqual({ verdict: "released", delivery: { delivered: true } });
    expect(answers).toEqual([201, 200]);
    expect(r.bodies).toHaveLength(2);
    expect(r.bodies.every(zeroed)).toBe(true);
    const first = await fetchValue(r.f, r.id);
    expect(Buffer.from(await first.arrayBuffer()).equals(VALUE_BYTES)).toBe(true);
    expect((await fetchValue(r.f, r.id)).status).toBe(410);
  });

  it("no repeat after the grace: a full store at the grace ends the attempts, and the spool sends the outcome without the value", async () => {
    let full = { free: (): void => undefined };
    const answers: number[] = [];
    const sinkClock = { now: NOW };
    const r = await rig({
      now: () => sinkClock.now,
      before: (f) => {
        full = fill(f);
      },
      frames: (inner) => ({
        postFrame: async (path, frame) => {
          // A second attempt would find a place, so one after the grace would show as delivered.
          if (answers.length > 0) full.free();
          const answer = await inner.postFrame(path, frame);
          answers.push(answer.status);
          sinkClock.now = new Date(Date.parse(r.task.expires_at) + EXPIRY_GRACE_MS);
          return answer;
        },
      }),
    });
    expect(await r.run()).toEqual({ verdict: "released", delivery: { delivered: false, code: "sealed-caller-store-full" } });
    expect(answers).toEqual([503]);
    expect(r.bodies.every(zeroed)).toBe(true);
    expect(r.values.every(zeroed)).toBe(true);
    // The outcome stays in the spool; the pass after the hand-over sends it without a part, which the host refuses.
    expect(framesIn(r.seen)).toHaveLength(1);
    expect(r.plain).toEqual([{ status: 400, body: { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } }]);
    expect(readSpool(r.state.dir, OUTCOME_SPOOL)).toHaveLength(1);
    expect(formsIn(r.seen)).toEqual([1, 0, 0, 0]);
  });

  it("a2: a value lost by a crash lets the request expire; the outcome sent again from the spool carries no value", async () => {
    const r = await rig();
    // The crash: the outcome is spooled and synced, the process ends before the frame goes out.
    const crash = {
      handOver: () => (value: Buffer): Promise<never> => {
        r.values.push(value);
        return Promise.reject(new Error("invented crash"));
      },
    };
    await expect(releaseToCaller({ decisions: r.h.decisions, outcomes: r.h.outcomes, sink: crash, task: r.task })).rejects.toThrow("invented crash");
    expect(r.values.every(zeroed)).toBe(true);
    expect(readSpool(r.state.dir, OUTCOME_SPOOL)).toHaveLength(1);
    for (const file of filesUnder(r.state.dir)) expect(formsIn([readFileSync(file)])).toEqual(NONE);
    // The restart: the spool sends the outcome without a part, the host refuses it and nothing of the value goes out.
    const dir = r.state.dir;
    await close(r.state);
    const again = holder(r.f, await holderState(dir), { request: async (...args) => {
      const answer = await r.channel.request(...args);
      r.plain.push({ status: answer.status, body: answer.body });
      return answer;
    } });
    await again.outcomes.flush();
    expect(r.plain).toEqual([{ status: 400, body: { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } }]);
    expect(formsIn(r.seen)).toEqual(NONE);
    expect(readSpool(dir, OUTCOME_SPOOL)).toHaveLength(1);
    // k1 A (4i-6a, w14): at the grace the host checks the grace before the part, so the outcome meets the `expired` row,
    // is answered 409 and leaves the spool; the port hears the `released` outcome dropped (w13).
    r.f.clock.now = new Date(Date.parse(r.task.expires_at) + EXPIRY_GRACE_MS);
    await again.outcomes.flush();
    expect(r.plain).toEqual([
      { status: 400, body: { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } },
      { status: 409, body: { error: "sealed-outcome-exists" } },
    ]);
    expect(readSpool(dir, OUTCOME_SPOOL)).toEqual([]);
    expect(again.refused).toEqual([{ release_id: r.id, outcome: "released", code: "sealed-outcome-exists" }]);
    expect(readRelease(r.f.stores.scopes.open("acme"), r.id)?.outcome?.outcome).toBe("expired");
    // Nothing was ever held for the requester.
    const status = await fetchValue(r.f, r.id);
    expect(status.status).toBe(410);
    expect(await status.json()).toMatchObject({ error: "release-expired" });
    expect(formsIn(r.seen)).toEqual(NONE);
  });
});

/** A spool line for the stubs; its content is not read by the sink. */
const LINE: SignedLine = { statement: '{"invented":true}', signature: "invented-signature" };

const OWN = "rel-abcdefabcdef";
const EARLIER = "rel-earlier00001";

const task = (sink = "caller", expires = new Date("2026-11-05T12:05:00Z")): ReleaseTask =>
  ReleaseTask.parse({
    scope: "acme",
    release_id: OWN,
    asked: "groundnote:sealed/acme/s0001",
    ref: "groundnote:sealed/acme/s0001@1",
    n: 1,
    op: "op-aaaaaaaaaaa1",
    sink,
    requester: { grant: "person:1", asserted_by: "host" },
    requested_at: "2026-11-05T12:00:00Z",
    expires_at: expires.toISOString(),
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
    maps: [],
  });

/**
 * The sink against stubbed passes and answers: `passes` lists what each pass does (`own` sends the frame, the others
 * stand for a pass that did not reach it), `answers` what each frame gets.
 */
function stubbed(input: { passes: ("own" | "behind" | "absent")[]; answers: (() => Promise<ChannelAnswer>)[]; now?: () => Date; defaultWait?: boolean; signal?: AbortSignal }): { sink: CallerSink; frames: Buffer[]; settled: boolean[]; bodies: Buffer[]; signals: (AbortSignal | undefined)[]; passes: () => number } {
  const frames: Buffer[] = [];
  const settled: boolean[] = [];
  const bodies: Buffer[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  let pass = 0;
  let answer = 0;
  const outcomes: Pick<ReleaseOutcomes, "passWith"> = {
    passWith: async <T>(_id: string, own: (line: SignedLine) => Promise<{ answer: ChannelAnswer | null; result: T }>): Promise<OwnPass<T>> => {
      const step = input.passes[Math.min(pass, input.passes.length - 1)];
      pass += 1;
      if (step === "absent") return { reached: false, held: false };
      if (step === "behind") return { reached: false, held: true };
      const sent = await own(LINE);
      settled.push(sent.answer !== null && SETTLED.has(sent.answer.status));
      return { reached: true, result: sent.result };
    },
  };
  const client: Pick<HolderClient, "postFrame"> = {
    postFrame: (path, frame, signal) => {
      expect(path).toBe(OUTCOMES_PATH);
      frames.push(Buffer.from(frame));
      signals.push(signal);
      const next = input.answers[Math.min(answer, input.answers.length - 1)];
      answer += 1;
      if (next === undefined) throw new Error("no answer in this test");
      return next();
    },
  };
  const sink = new CallerSink({ client, outcomes, now: input.now ?? (() => NOW), signal: input.signal ?? new AbortController().signal, ...(input.defaultWait === true ? {} : { retryMs: 0 }), observeBody: (body) => bodies.push(body) });
  return { sink, frames, settled, bodies, signals, passes: () => pass };
}

const answering = (status: number, body: unknown = null) => (): Promise<ChannelAnswer> => Promise.resolve({ status, body });

describe("the sink caller's rules for sending again (16.17 4g-4, 16.18 4i-5)", () => {
  it("the frame is the spool line as compact JSON, a newline and the raw value, zeroed after the attempt", async () => {
    const s = stubbed({ passes: ["own"], answers: [answering(201)] });
    expect(await s.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: true });
    expect(s.frames).toEqual([Buffer.concat([Buffer.from(`${JSON.stringify(LINE)}\n`, "utf8"), VALUE_BYTES])]);
    expect(s.settled).toEqual([true]);
    expect(s.bodies.every(zeroed)).toBe(true);
  });

  it("any other answer ends the attempts after one frame: 409 settles the outcome, 400, 413 and another 503 keep it", async () => {
    for (const [status, body, settled] of [[409, { error: "sealed-outcome-exists" }, true], [400, { error: "sealed-outcome-invalid" }, false], [413, { error: "payload-too-large" }, false], [503, { error: "keyholder-busy" }, false], [503, { error: "scope-locked" }, false]] as const) {
      const s = stubbed({ passes: ["own"], answers: [answering(status, body), answering(201)] });
      expect(await s.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-status" });
      expect(s.frames).toHaveLength(1);
      expect(s.settled).toEqual([settled]);
      expect(s.bodies.every(zeroed)).toBe(true);
    }
  });

  it("503 caller-store-full and a lost answer go again before the grace, and never once the grace is reached", async () => {
    const full = stubbed({ passes: ["own"], answers: [answering(503, { error: "caller-store-full" }), answering(201)] });
    expect(await full.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: true });
    expect(full.frames).toHaveLength(2);
    const lost = stubbed({ passes: ["own"], answers: [() => Promise.reject(new HolderError("sealed-holder-channel-failed", "invented")), answering(201)] });
    expect(await lost.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: true });
    expect(lost.frames).toHaveLength(2);
    expect(lost.bodies.every(zeroed)).toBe(true);
    const grace = new Date(Date.parse(task().expires_at) + EXPIRY_GRACE_MS);
    const clock = { now: NOW };
    const lostAtGrace = (): Promise<ChannelAnswer> => {
      clock.now = grace;
      return Promise.reject(new HolderError("sealed-holder-channel-failed", "invented"));
    };
    const late = stubbed({ passes: ["own"], answers: [lostAtGrace, answering(201)], now: () => clock.now });
    expect(await late.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-unreachable" });
    expect(late.frames).toHaveLength(1);
    const before = new Date(grace.getTime() - 1);
    const justBefore = stubbed({ passes: ["own"], answers: [answering(503, { error: "caller-store-full" }), answering(201)], now: () => before });
    expect(await justBefore.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: true });
  });

  it("an outcome before it not settled holds the frame back until it is, and an outcome gone from the spool sends nothing", async () => {
    const behind = stubbed({ passes: ["behind", "behind", "own"], answers: [answering(201)] });
    expect(await behind.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: true });
    expect(behind.frames).toHaveLength(1);
    const absent = stubbed({ passes: ["absent", "own"], answers: [answering(201)] });
    expect(await absent.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-unsent" });
    expect(absent.frames).toEqual([]);
  });

  it("a request that throws something other than a channel failure is passed on, and the frame is zeroed", async () => {
    const s = stubbed({ passes: ["own"], answers: [() => Promise.reject(new Error("invented fault"))] });
    await expect(s.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).rejects.toThrow("invented fault");
    expect(s.bodies).toHaveLength(1);
    expect(s.bodies.every(zeroed)).toBe(true);
  });

  it("a task for another sink builds no frame and sends nothing", async () => {
    const s = stubbed({ passes: ["own"], answers: [answering(201)] });
    expect(await s.sink.handOver(task(SINK))(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-sink" });
    expect(s.passes()).toBe(0);
    expect(s.frames).toEqual([]);
    expect(s.bodies).toEqual([]);
  });

  it("the frame goes again only after CALLER_RETRY_MS when the sink sets no wait of its own", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const s = stubbed({ passes: ["own"], answers: [answering(503, { error: "caller-store-full" }), answering(201)], defaultWait: true });
      const delivered = s.sink.handOver(task())(Buffer.from(VALUE, "utf8"));
      await vi.advanceTimersByTimeAsync(0);
      expect(s.frames).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(CALLER_RETRY_MS - 1);
      expect(s.frames).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await delivered).toEqual({ delivered: true });
      expect(s.frames).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a far expires_at ends the resends at the hand-over plus REQUEST_TTL_MS, FUTURE_SKEW_MS and the grace; an honest one at its own (w20, k2)", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const full = answering(503, { error: "caller-store-full" });
      const bound = REQUEST_TTL_MS + FUTURE_SKEW_MS + EXPIRY_GRACE_MS;
      const far = stubbed({ passes: ["own"], answers: [full], now: () => new Date(), defaultWait: true });
      let ended = false;
      const delivered = far.sink.handOver(task(undefined, new Date(NOW.getTime() + 24 * 60 * 60_000)))(Buffer.from(VALUE, "utf8")).finally(() => {
        ended = true;
      });
      await vi.advanceTimersByTimeAsync(bound - 1);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toBe(true);
      expect(await delivered).toEqual({ delivered: false, code: "sealed-caller-store-full" });
      expect(far.frames).toHaveLength(bound / CALLER_RETRY_MS);
      // b3 of 4g: an honest `expires_at` lies within REQUEST_TTL_MS of the request, so it ends at its own grace, uncut.
      const honest = stubbed({ passes: ["own"], answers: [full], now: () => new Date(), defaultWait: true });
      const own = honest.sink.handOver(task(undefined, new Date(Date.now() + REQUEST_TTL_MS)))(Buffer.from(VALUE, "utf8"));
      await vi.advanceTimersByTimeAsync(REQUEST_TTL_MS + EXPIRY_GRACE_MS);
      expect(await own).toEqual({ delivered: false, code: "sealed-caller-store-full" });
      expect(honest.frames).toHaveLength((REQUEST_TTL_MS + EXPIRY_GRACE_MS) / CALLER_RETRY_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the run's signal ends the resends: no frame after it, the wait cut short, nothing sent once it aborted (w25)", async () => {
    const run = new AbortController();
    const s = stubbed({
      passes: ["own"],
      answers: [
        () => {
          run.abort();
          return Promise.resolve({ status: 503, body: { error: "caller-store-full" } });
        },
        answering(201),
      ],
      defaultWait: true,
      signal: run.signal,
    });
    expect(await s.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-store-full" });
    expect(s.frames).toHaveLength(1);
    expect(s.signals).toEqual([run.signal]);
    expect(s.bodies.every(zeroed)).toBe(true);

    const waiting = new AbortController();
    const cut = stubbed({ passes: ["own"], answers: [answering(503, { error: "caller-store-full" }), answering(201)], defaultWait: true, signal: waiting.signal });
    const started = Date.now();
    setTimeout(() => {
      waiting.abort();
    }, 20);
    expect(await cut.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-store-full" });
    expect(Date.now() - started).toBeLessThan(CALLER_RETRY_MS);
    expect(cut.frames).toHaveLength(1);

    // As the run aborts (R1 of the review): no HolderError as the reason, while the frame is signed or sent.
    const signing = new AbortController();
    const mid = stubbed({
      passes: ["own"],
      answers: [
        () => {
          signing.abort();
          // What `postFrame` throws then: the signal's reason, here the bare AbortError of `abort()`.
          return Promise.reject(new DOMException("This operation was aborted", "AbortError"));
        },
        answering(201),
      ],
      signal: signing.signal,
    });
    expect(await mid.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-unsent" });
    expect(mid.frames).toHaveLength(1);
    expect(mid.settled).toEqual([false]);
    expect(mid.bodies.every(zeroed)).toBe(true);

    const gone = stubbed({ passes: ["own"], answers: [answering(201)], signal: AbortSignal.abort() });
    expect(await gone.sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-unsent" });
    expect(gone.passes()).toBe(0);
    expect(gone.frames).toEqual([]);
  });
});

/** A spooled outcome of `releaseId` as the spool holds it; signed bytes and signature are invented, never checked here. */
function spoolLine(releaseId: string): string {
  const statement = canonicalJson(
    SealedReleaseOutcome.parse({
      v: 1, instance: "inst-a", scope: "acme", holder: holderKeys().id, release_id: releaseId, op: "op-aaaaaaaaaaa1", ref: "groundnote:sealed/acme/s0001@1",
      blob_sha256: "a".repeat(64), outcome: "released", reason: null, sink: "caller", decided_at: NOW.toISOString(),
      state_id: "0".repeat(32), journal_lines: 1, journal_sha256: "b".repeat(64), journal_prev: "0".repeat(64),
    }),
  );
  return JSON.stringify({ statement, signature: "invented-signature" });
}

/** What `act` threw, or null. */
function thrownBy(act: () => unknown): unknown {
  try {
    act();
    return null;
  } catch (error) {
    return error;
  }
}

/** What the host answers a frame it took. */
const TAKEN: ChannelAnswer = { status: 201, body: { stored: true } };

/** The real `ReleaseOutcomes` on a holder state with `ids` spooled; plain POSTs answer from `answers`, then 201. */
async function spooled(ids: string[], answers: number[], onPost: () => void = () => undefined): Promise<{ outcomes: ReleaseOutcomes; state: OpenedState; events: string[]; refused: RefusedOutcome[]; held: HeldOutcome[] }> {
  const state = await holderState();
  for (const id of ids) await state.appendSpool(OUTCOME_SPOOL, spoolLine(id));
  const events: string[] = [];
  const refused: RefusedOutcome[] = [];
  const held: HeldOutcome[] = [];
  const outcomes = new ReleaseOutcomes({
    instance: "inst-a",
    holder: holderKeys().id,
    state,
    sign: () => Promise.reject(new Error("not signed in this test")),
    client: {
      request: (_method, _path, body) => {
        events.push(`post ${SealedReleaseOutcome.parse(JSON.parse(SignedLine.parse(body).statement)).release_id}`);
        onPost();
        const status = answers.shift() ?? 201;
        return Promise.resolve({ status, body: status === 409 ? { error: "sealed-outcome-journal-behind" } : status === 400 ? { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } : null });
      },
    },
    now: () => NOW,
    unreported: () => undefined,
    refused: (heard) => {
      refused.push(heard);
    },
    held: (heard) => {
      held.push(heard);
    },
  });
  return { outcomes, state, events, refused, held };
}

const spoolIds = (state: OpenedState): string[] => readSpool(state.dir, OUTCOME_SPOOL).map((line) => SealedReleaseOutcome.parse(JSON.parse(SignedLine.parse(JSON.parse(line)).statement)).release_id);

describe("passWith on the real outcomes' spool (16.18 4i-5)", () => {
  it("an earlier outcome goes first as a plain POST, then the own one through the frame, both settled", async () => {
    const s = await spooled([EARLIER, OWN], []);
    const pass = await s.outcomes.passWith(OWN, (line) => {
      s.events.push(`frame ${SealedReleaseOutcome.parse(JSON.parse(line.statement)).release_id}`);
      return Promise.resolve({ answer: TAKEN, result: "taken" });
    });
    expect(pass).toEqual({ reached: true, result: "taken" });
    expect(s.events).toEqual([`post ${EARLIER}`, `frame ${OWN}`]);
    expect(spoolIds(s.state)).toEqual([]);
  });

  it("an earlier outcome not settled stops the pass before the frame and leaves the spool as it was", async () => {
    const s = await spooled([EARLIER, OWN], [503]);
    const pass = await s.outcomes.passWith(OWN, () => {
      s.events.push("frame");
      return Promise.resolve({ answer: TAKEN, result: "taken" });
    });
    expect(pass).toEqual({ reached: false, held: true });
    expect(s.events).toEqual([`post ${EARLIER}`]);
    expect(spoolIds(s.state)).toEqual([EARLIER, OWN]);
  });

  it("a release id the spool does not hold sends nothing", async () => {
    const s = await spooled([EARLIER], []);
    const pass = await s.outcomes.passWith(OWN, () => {
      s.events.push("frame");
      return Promise.resolve({ answer: TAKEN, result: "taken" });
    });
    expect(pass).toEqual({ reached: false, held: false });
    expect(s.events).toEqual([]);
    expect(spoolIds(s.state)).toEqual([EARLIER]);
  });

  it("the grace reached while an earlier outcome was sent: no frame goes out, and the own outcome stays spooled", async () => {
    const clock = { now: NOW };
    const s = await spooled([EARLIER, OWN], [], () => {
      clock.now = new Date(Date.parse(task().expires_at) + EXPIRY_GRACE_MS);
    });
    const frames: Buffer[] = [];
    const sink = new CallerSink({
      client: {
        postFrame: (_path, frame) => {
          frames.push(Buffer.from(frame));
          return Promise.resolve({ status: 201, body: null });
        },
      },
      outcomes: s.outcomes,
      now: () => clock.now,
      signal: new AbortController().signal,
      retryMs: 0,
    });
    expect(await sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-unsent" });
    expect(frames).toEqual([]);
    expect(s.events).toEqual([`post ${EARLIER}`]);
    expect(spoolIds(s.state)).toEqual([OWN]);
  });

  it("the run's signal aborted while an earlier outcome was sent: no frame goes out, and the own outcome stays spooled (R2 of the 4i-6a review)", async () => {
    const run = new AbortController();
    const s = await spooled([EARLIER, OWN], [], () => {
      run.abort();
    });
    const frames: Buffer[] = [];
    const sink = new CallerSink({
      client: {
        postFrame: (_path, frame) => {
          frames.push(Buffer.from(frame));
          return Promise.resolve({ status: 201, body: null });
        },
      },
      outcomes: s.outcomes,
      now: () => NOW,
      signal: run.signal,
      retryMs: 0,
    });
    expect(await sink.handOver(task())(Buffer.from(VALUE, "utf8"))).toEqual({ delivered: false, code: "sealed-caller-unsent" });
    expect(frames).toEqual([]);
    expect(s.events).toEqual([`post ${EARLIER}`]);
    expect(spoolIds(s.state)).toEqual([OWN]);
  });

  it("every outcome answered 409 reaches the port with its outcome and the host's code, a plain POST and the frame alike (w13)", async () => {
    const s = await spooled([EARLIER, OWN], [409]);
    const pass = await s.outcomes.passWith(OWN, () => Promise.resolve({ answer: { status: 409, body: { error: "sealed-outcome-exists" } }, result: "refused" }));
    expect(pass).toEqual({ reached: true, result: "refused" });
    expect(spoolIds(s.state)).toEqual([]);
    expect(s.refused).toEqual([
      { release_id: EARLIER, outcome: "released", code: "sealed-outcome-journal-behind" },
      { release_id: OWN, outcome: "released", code: "sealed-outcome-exists" },
    ]);
    const kept = await spooled([EARLIER], [400, 503]);
    await kept.outcomes.flush();
    await kept.outcomes.flush();
    expect(kept.refused).toEqual([]);
    expect(spoolIds(kept.state)).toEqual([EARLIER]);
    // The 400 that holds up the spool reaches the port `held` with the host's reason; the 503 does not (w14, 4i-6b).
    expect(kept.held).toEqual([{ release_id: EARLIER, status: 400, code: "sealed-outcome-part" }]);
  });

  it("a last spool line cut by a crash throws sealed-holder-outcome-spool-broken before anything is sent, and stays (w12)", async () => {
    const s = await spooled([EARLIER], []);
    const cut = spoolLine(OWN).slice(0, 40);
    await s.state.appendSpool(OUTCOME_SPOOL, cut);
    await expect(s.outcomes.flush()).rejects.toMatchObject({ code: "sealed-holder-outcome-spool-broken" });
    await expect(s.outcomes.passWith(OWN, () => Promise.resolve({ answer: TAKEN, result: "taken" }))).rejects.toMatchObject({ code: "sealed-holder-outcome-spool-broken" });
    expect(s.events).toEqual([]);
    expect(readSpool(s.state.dir, OUTCOME_SPOOL)).toEqual([spoolLine(EARLIER), cut]);
    // A line that is JSON and no signed outcome is no outcome either.
    const other = await spooled([], []);
    await other.state.appendSpool(OUTCOME_SPOOL, JSON.stringify({ statement: '{"invented":true}', signature: "invented-signature" }));
    await expect(other.outcomes.flush()).rejects.toBeInstanceOf(HolderError);
  });

  it("a second ReleaseOutcomes for the same state throws sealed-holder-release-twice (w4)", async () => {
    const s = await spooled([], []);
    const again = (): ReleaseOutcomes =>
      new ReleaseOutcomes({ instance: "inst-a", holder: holderKeys().id, state: s.state, sign: () => Promise.reject(new Error("not signed in this test")), client: { request: () => Promise.reject(new Error("not sent in this test")) }, now: () => NOW, refused: () => undefined, held: () => undefined, unreported: () => undefined });
    expect(thrownBy(again)).toMatchObject({ code: "sealed-holder-release-twice" });
    const other = await holderState();
    expect(() => new ReleaseOutcomes({ instance: "inst-a", holder: holderKeys().id, state: other, sign: () => Promise.reject(new Error("not signed in this test")), client: { request: () => Promise.reject(new Error("not sent in this test")) }, now: () => NOW, refused: () => undefined, held: () => undefined, unreported: () => undefined })).not.toThrow();
  });
});

describe("postFrame over a pinned TLS listener (16.17 4g-4, 16.18 4i-5)", () => {
  it("sends the frame's bytes as they are, as application/octet-stream", async () => {
    const tls = generateChannelTls(new Date());
    const received: { headers: Record<string, string | string[] | undefined>; body: Buffer }[] = [];
    const server = createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(201, { "content-type": "application/json" });
        res.end('{"stored":true}');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const url = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const channel = new HolderClient({ config: holderConfig(holderId(), sshKey("ed25519"), url, tls.spki_sha256), keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => NOW });
      const frame = Buffer.concat([Buffer.from(`${JSON.stringify(LINE)}\n`, "utf8"), VALUE_BYTES]);
      expect(await channel.postFrame(OUTCOMES_PATH, frame)).toEqual({ status: 201, body: { stored: true } });
      expect(received).toHaveLength(1);
      expect(received[0]?.headers["content-type"]).toBe("application/octet-stream");
      expect(received[0]?.headers["content-length"]).toBe(String(frame.length));
      expect(received[0]?.body.equals(frame)).toBe(true);
      // The run's signal (w25): aborted, the frame is not sent and the request fails.
      await expect(channel.postFrame(OUTCOMES_PATH, frame, AbortSignal.abort(new HolderError("sealed-holder-channel-failed", "invented: the run ended")))).rejects.toBeInstanceOf(HolderError);
      expect(received).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });
});
