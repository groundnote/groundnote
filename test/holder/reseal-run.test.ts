import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HolderError, type HolderConfig } from "../../src/holder/config.js";
import type { DecryptPort } from "../../src/holder/decrypt.js";
import type { EncryptPort } from "../../src/holder/encrypt.js";
import { SPOOL_FILE, type EventInput } from "../../src/holder/event-schema.js";
import { BoundedOnce, resealEvents } from "../../src/holder/events.js";
import type * as Integrity from "../../src/holder/integrity.js";
import type * as Reseal from "../../src/holder/reseal.js";
import { ResealRuns, runHolder, type ResealLoopInput } from "../../src/holder/run.js";
import { readSpool, type OpenedState } from "../../src/holder/state.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { SpawnBudget } from "../../src/sealed/channel.js";
import { tempDir } from "../support/db.js";
import {
  client,
  close,
  holder,
  holderPinsStandardTwo,
  holderState,
  host,
  hostPinsStandardTwo,
  listAcme,
  listener,
  ownDecrypt,
  poll,
  releaseConfig,
  request,
  useReleaseHost,
  VALUE,
  valueForms,
  type Host,
} from "./release-host-fixtures.js";

// The re-seal under `keyholder run` (architecture.md §16.19 4j-4): `runHolder` against the fake host over the real channel
// listener of 4j-1, which counts the runs it stores, and `ResealRuns` alone. Every holder, key and value is invented.

// `resealScope` as it is, each call and report recorded, unless a test puts another in its place.
const resealed = vi.hoisted(() => ({ calls: [] as string[], reports: [] as unknown[], replace: null as ((deps: Reseal.ResealDeps, scope: string) => Promise<Reseal.ResealReport>) | null }));
vi.mock("../../src/holder/reseal.js", async (importOriginal) => {
  const original = await importOriginal<typeof Reseal>();
  return {
    ...original,
    resealScope: async (deps: Reseal.ResealDeps, scope: string) => {
      resealed.calls.push(scope);
      const report = await (resealed.replace ?? original.resealScope)(deps, scope);
      resealed.reports.push(report);
      return report;
    },
  };
});

// The fake host serves no integrity report: the check answers `ok` here, so the gate opens as on a host that reports.
vi.mock("../../src/holder/integrity.js", async (importOriginal) => {
  const original = await importOriginal<typeof Integrity>();
  return { ...original, checkIntegrity: () => Promise.resolve({ result: "ok" as const, manifest: { seq: 1, at: "2026-11-01T12:00:00Z", sha256: "e".repeat(64) }, repeat: false }) };
});

useReleaseHost();

/** The encryption of the tests: typage through `src/keys/age.ts`, outside `src/holder/` (AT-S3). */
const encrypt: EncryptPort = async (plain, recipients) => ({ ok: true, blob: await encryptToRecipients(plain, recipients) });

/**
 * A place for every message: the host's one place per holder answers `503 keyholder-busy` to a request of the poll that
 * meets the request loop's ask (16.18 4i-6c), so whether the first round pins would depend on timing.
 */
class OpenBudget extends SpawnBudget {
  override acquire(): () => void {
    return () => undefined;
  }
}

interface Bench {
  f: Host;
  port: number;
  /** The holder's `state_dir`, closed again, for `runHolder` to open. */
  dir: string;
  /** Every request body the host's listener read. */
  bodies: Buffer[];
  /** Called with each body the host's listener read. */
  onBody: { act: (seen: Buffer) => void };
}

const db = (b: Bench): ReturnType<Host["stores"]["scopes"]["open"]> => b.f.stores.scopes.open("acme");
const count = (b: Bench, table: string): number => (db(b).prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c;
const current = (b: Bench): { gen: number; blob_sha256: string } => db(b).prepare("SELECT gen, blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = 1 ORDER BY gen DESC LIMIT 1").get(`acme-${b.f.sid}`) as { gen: number; blob_sha256: string };
const pinOnDisk = (dir: string, sid: string): string | undefined =>
  (JSON.parse(readFileSync(join(dir, "hash-pins.json"), "utf8")) as { pins: { sid: string; n: number; sha256: string }[] }).pins.find((pin) => pin.sid === sid && pin.n === 1)?.sha256;

/**
 * The host with `acme` and one value; the holder's state with the scope pinned at standard epoch 1 and its list, after
 * `released` one release of the value (so its hash is pinned), and with `epochTwo` standard epoch 2 on both sides.
 */
async function bench(options: { released?: boolean; epochTwo?: "both" | "host" | "none" } = {}): Promise<Bench> {
  const f = await host();
  const bodies: Buffer[] = [];
  const onBody: Bench["onBody"] = { act: () => undefined };
  const { port } = await listener(
    f,
    (seen) => {
      const copy = Buffer.from(seen);
      bodies.push(copy);
      onBody.act(copy);
    },
    new OpenBudget(),
  );
  const state: OpenedState = await holderState();
  await listAcme(state);
  if (options.released === true) {
    const c = client(f, port);
    const h = holder(f, state, c);
    await request(f);
    const task = await poll(c, state);
    expect(await h.outcomes.release(h.decisions, task, (value) => Promise.resolve(value.toString("utf8")))).toMatchObject({ verdict: "released", handed: VALUE });
  }
  const epochTwo = options.epochTwo ?? "none";
  if (epochTwo !== "none") await hostPinsStandardTwo(f);
  if (epochTwo === "both") await holderPinsStandardTwo(state);
  await close(state);
  return { f, port, dir: state.dir, bodies, onBody };
}

interface Running {
  run: AbortController;
  done: Promise<void>;
  lines: string[];
  /** The events the notifier was sent. */
  events: EventInput[];
}

/** `runHolder` of the always-on holder with `config` against the bench's host; the own unwrap unless `decrypt` is null. */
function start(b: Bench, config: HolderConfig, decrypt: DecryptPort | null = ownDecrypt()): Running {
  const run = new AbortController();
  const lines: string[] = [];
  const events: EventInput[] = [];
  const done = runHolder(
    {
      config: { ...config, state_dir: b.dir },
      signEnv: { HOME: tempDir("holder-run-home-") },
      log: jsonLogger((line) => lines.push(line)),
      transport: (sent) => {
        if (sent.method === "POST" && sent.body !== undefined) events.push(JSON.parse(sent.body) as EventInput);
        return Promise.resolve({ ok: true, status: 200 });
      },
      now: () => b.f.clock.now,
      uid: process.getuid?.() ?? -1,
      ...(decrypt === null ? {} : { decrypt }),
      encrypt,
    },
    run.signal,
  );
  return { run, done, lines, events };
}

async function stopped(running: Running): Promise<void> {
  running.run.abort();
  await running.done;
}

const WAIT = { timeout: 30_000, interval: 50 };
const withoutBlock = (port: number): HolderConfig => {
  const { release, ...rest } = releaseConfig(port, []);
  expect(release).toBeDefined();
  return rest;
};

describe("no re-seal where release is not wired (j9)", () => {
  it("an existing holder file with integrity_gate: true and without the release block re-seals nothing", async () => {
    resealed.calls.length = 0;
    const b = await bench();
    const config = withoutBlock(b.port);
    expect(config.integrity_gate).toBe(true);
    const running = start(b, config);
    try {
      // The gate's round after the first poll: the start and the pins are behind it.
      await vi.waitFor(() => {
        expect(running.lines.join("\n")).toContain("holder-integrity-accepted");
      }, WAIT);
    } finally {
      await stopped(running);
    }
    expect(resealed.calls).toEqual([]);
    expect(count(b, "sealed_reseal_run")).toBe(0);
  }, 60_000);

  it("with the block but without the own unwrap nothing is re-sealed", async () => {
    resealed.calls.length = 0;
    const b = await bench();
    const running = start(b, releaseConfig(b.port, []), null);
    try {
      await vi.waitFor(() => {
        expect(running.lines.join("\n")).toContain("holder-integrity-accepted");
      }, WAIT);
    } finally {
      await stopped(running);
    }
    expect(running.lines.join("\n")).toContain("holder-release-off");
    expect(resealed.calls).toEqual([]);
    expect(count(b, "sealed_reseal_run")).toBe(0);
  }, 60_000);

  it("with the integrity gate off the run asks and starts nothing on the host", async () => {
    resealed.calls.length = 0;
    resealed.reports.length = 0;
    const b = await bench();
    // A holder file with the block needs the gate (b3); a config past that check reaches the gate's `off`.
    const { integrity_gate: gate, ...config } = releaseConfig(b.port, []);
    expect(gate).toBe(true);
    const running = start(b, config);
    try {
      await vi.waitFor(() => {
        expect(resealed.reports).toEqual([{ verdict: "off", reason: "integrity" }]);
      }, WAIT);
    } finally {
      await stopped(running);
    }
    expect(resealed.calls).toEqual(["acme"]);
    expect(count(b, "sealed_reseal_run")).toBe(0);
  }, 60_000);
});

describe("runs under run (j6)", () => {
  it("one run after a new pin: the first round pins standard epoch 2, one run re-seals to it once the round ended, then none", async () => {
    resealed.calls.length = 0;
    resealed.reports.length = 0;
    const b = await bench({ released: true, epochTwo: "host" });
    const old = current(b).blob_sha256;
    const pinned = vi.spyOn(ResealRuns.prototype, "pinned");
    const running = start(b, releaseConfig(b.port, []));
    try {
      await vi.waitFor(() => {
        expect(count(b, "sealed_reseal_run_end")).toBe(1);
        expect(running.events.map((event) => event.code)).toContain("sealed-reseal-ended");
      }, WAIT);
      await new Promise((done) => setTimeout(done, 500));
    } finally {
      await stopped(running);
    }
    // The poll hands the pin of standard epoch 2 to the re-seal (j6); the start alone would run the served scope too.
    const handed = pinned.mock.calls.some(([pins]) => pins.some((pin) => pin.scope === "acme" && pin.tier === "standard"));
    pinned.mockRestore();
    expect(handed).toBe(true);
    expect(running.events.find((event) => event.code === "sealed-epoch-pinned")).toMatchObject({ scope: "acme" });
    // The start and the pin ask for the same scope in the same round: one run.
    expect(resealed.calls).toEqual(["acme"]);
    expect(resealed.reports).toMatchObject([{ verdict: "ended", resealed: 1, skipped: [] }]);
    expect(count(b, "sealed_reseal_run")).toBe(1);
    expect(current(b)).toMatchObject({ gen: 2 });
    expect(pinOnDisk(b.dir, b.f.sid)).toBe(current(b).blob_sha256);
    expect(pinOnDisk(b.dir, b.f.sid)).not.toBe(old);
    const reseal = running.events.filter((event) => event.code.startsWith("sealed-reseal-"));
    expect(reseal).toMatchObject([{ code: "sealed-reseal-started", scope: "acme" }, { code: "sealed-reseal-ended", scope: "acme", count: 1 }]);
    const said = [...running.lines, ...running.events.map((event) => JSON.stringify(event))].join("\n");
    for (const form of valueForms(VALUE)) expect(said.includes(form.toString("utf8"))).toBe(false);
  }, 60_000);

  it("the run's end while a blob is in flight keeps the hash pin and the map whole; the cut run has no end and is not resumed", async () => {
    resealed.calls.length = 0;
    resealed.reports.length = 0;
    const b = await bench({ released: true, epochTwo: "both" });
    const old = current(b).blob_sha256;
    const running = start(b, releaseConfig(b.port, []));
    // The host has read the frame of the map and the new blob: the run ends before its answer is back.
    b.onBody.act = (seen) => {
      if (seen.includes("old_sha256")) running.run.abort();
    };
    await vi.waitFor(() => {
      expect(running.run.signal.aborted).toBe(true);
    }, WAIT);
    await running.done;
    expect(existsSync(join(b.dir, "lock"))).toBe(false);
    expect(resealed.reports).toMatchObject([{ verdict: "halted", code: "sealed-reseal-halted", reason: "ended", resealed: 0 }]);
    // The pin followed and was synced before the upload; the file is whole.
    const pin = pinOnDisk(b.dir, b.f.sid);
    expect(pin).toMatch(/^[0-9a-f]{64}$/);
    expect(pin).not.toBe(old);
    // On the host map and generation 2 stand together or not at all, read in one statement.
    const seen = db(b).prepare("SELECT (SELECT max(gen) FROM sealed_blob WHERE entry_id = ?) AS gen, (SELECT count(*) FROM sealed_reseal_map) AS maps, (SELECT new_sha256 FROM sealed_reseal_map) AS mapped").get(`acme-${b.f.sid}`) as { gen: number; maps: number; mapped: string | null };
    expect(seen.gen === 2 ? { maps: seen.maps, mapped: seen.mapped } : { maps: seen.maps, mapped: null }).toEqual(seen.gen === 2 ? { maps: 1, mapped: pin } : { maps: 0, mapped: null });
    expect(count(b, "sealed_reseal_run_end")).toBe(0);
    expect(resealed.calls).toEqual(["acme"]);
    const halted = [...running.events, ...readSpool(b.dir, SPOOL_FILE).map((line) => JSON.parse(line) as EventInput)].filter((event) => event.code === "sealed-reseal-halted");
    expect(halted[0]).toMatchObject({ scope: "acme", reason: "ended" });
  }, 60_000);

  it("an error of resealScope that is no HolderError ends the run: runHolder rejects with it and the lock is gone", async () => {
    const b = await bench();
    const failure = new TypeError("invented failure");
    resealed.replace = () => Promise.reject(failure);
    try {
      const running = start(b, releaseConfig(b.port, []));
      await expect(running.done).rejects.toBe(failure);
      expect(running.run.signal.aborted).toBe(false);
    } finally {
      resealed.replace = null;
    }
    expect(existsSync(join(b.dir, "lock"))).toBe(false);
  }, 60_000);
});

/** `ResealRuns` with `resealScope` replaced by `answer`, its sends and logs recorded. */
function runs(answer: (scope: string) => Promise<Reseal.ResealReport>, served: string[] = ["acme"], gated = true): { runs: ResealRuns; end: AbortController; sent: EventInput[]; warned: string[] } {
  const end = new AbortController();
  const sent: EventInput[] = [];
  const warned: string[] = [];
  resealed.replace = (_deps, scope) => answer(scope);
  // `resealScope` is replaced, so only the signal and `integrity_gate` of the deps are read.
  const deps = { signal: end.signal, config: { integrity_gate: gated } } as unknown as ResealLoopInput["deps"];
  const made = new ResealRuns({
    deps,
    served: () => served,
    send: (events) => {
      sent.push(...events);
      return Promise.resolve();
    },
    once: new BoundedOnce(),
    log: {
      info: () => undefined,
      warn: (event) => {
        warned.push(event);
      },
    },
  });
  return { runs: made, end, sent, warned };
}

const ENDED: Reseal.ResealReport = { verdict: "ended", run: "rs-abcdefabcdef", resealed: 0, skipped: [] };

describe("ResealRuns (j6, the errors of resealScope)", () => {
  it("a run per served scope once the first round ended, one after a standard pin, none after a strict one, a halted run not resumed", async () => {
    resealed.calls.length = 0;
    const answers: Reseal.ResealReport[] = [{ verdict: "halted", code: "sealed-reseal-halted", reason: "stopped", run: "rs-abcdefabcdef", resealed: 0, skipped: [] }, ENDED, ENDED];
    const r = runs(() => Promise.resolve(answers.shift() ?? ENDED), ["acme", "beta"]);
    try {
      const looping = r.runs.loop();
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toEqual([]);
      r.runs.roundEnded();
      await vi.waitFor(() => {
        expect(resealed.calls).toEqual(["acme", "beta"]);
      });
      await new Promise((done) => setTimeout(done, 50));
      r.runs.pinned([{ scope: "acme", tier: "strict" }]);
      r.runs.roundEnded();
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toEqual(["acme", "beta"]);
      r.runs.pinned([{ scope: "acme", tier: "standard" }]);
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toEqual(["acme", "beta"]);
      r.runs.roundEnded();
      await vi.waitFor(() => {
        expect(resealed.calls).toEqual(["acme", "beta", "acme"]);
      });
      r.end.abort();
      await looping;
    } finally {
      resealed.replace = null;
    }
    expect(r.sent.map((event) => event.code)).toEqual(["sealed-reseal-started", "sealed-reseal-halted", "sealed-reseal-started", "sealed-reseal-ended", "sealed-reseal-started", "sealed-reseal-ended"]);
  });

  it("a HolderError thrown by a run halts that run with its code; the loop goes on with the next pin", async () => {
    resealed.calls.length = 0;
    let first = true;
    const r = runs(() => {
      if (!first) return Promise.resolve(ENDED);
      first = false;
      return Promise.reject(new HolderError("sealed-hash-pin-conflict", "invented conflict"));
    });
    try {
      const looping = r.runs.loop();
      r.runs.roundEnded();
      await vi.waitFor(() => {
        expect(r.sent).toEqual([{ code: "sealed-reseal-halted", scope: "acme", reason: "sealed-hash-pin-conflict" }]);
      });
      await new Promise((done) => setTimeout(done, 50));
      r.runs.pinned([{ scope: "acme", tier: "standard" }]);
      r.runs.roundEnded();
      await vi.waitFor(() => {
        expect(resealed.calls).toEqual(["acme", "acme"]);
      });
      r.end.abort();
      await looping;
    } finally {
      resealed.replace = null;
    }
    expect(r.warned).toEqual(["holder-reseal-failed"]);
  });

  it("an error that is no HolderError ends the loop with it", async () => {
    const failure = new RangeError("invented failure");
    const r = runs(() => Promise.reject(failure));
    try {
      const looping = r.runs.loop();
      r.runs.roundEnded();
      await expect(looping).rejects.toBe(failure);
    } finally {
      resealed.replace = null;
    }
  });

  it("a scope pinned during a run waits for the end of a later round, not the end of the runs going", async () => {
    resealed.calls.length = 0;
    const r = runs((scope) => {
      // During the run of `acme`, the next poll pins `beta`.
      if (scope === "acme") r.runs.pinned([{ scope: "beta", tier: "standard" }]);
      return Promise.resolve(ENDED);
    });
    try {
      const looping = r.runs.loop();
      r.runs.roundEnded();
      await vi.waitFor(() => {
        expect(resealed.calls).toEqual(["acme"]);
      });
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toEqual(["acme"]);
      r.runs.roundEnded();
      await vi.waitFor(() => {
        expect(resealed.calls).toEqual(["acme", "beta"]);
      });
      r.end.abort();
      await looping;
    } finally {
      resealed.replace = null;
    }
  });

  it("a failure of its own after the run's end is logged; the run's end itself is not", async () => {
    const ending = new HolderError("sealed-holder-run-ended", "the run ended");
    for (const [error, warned] of [[new HolderError("sealed-hash-pin-conflict", "invented conflict"), ["holder-reseal-failed"]], [ending, []]] as const) {
      const r = runs(() => {
        r.end.abort();
        return Promise.reject(error);
      });
      try {
        const looping = r.runs.loop();
        r.runs.roundEnded();
        await looping;
      } finally {
        resealed.replace = null;
      }
      expect(r.warned).toEqual(warned);
      expect(r.sent).toEqual([]);
    }
  });
});

const HELD_OFF: Reseal.ResealReport = { verdict: "off", reason: "integrity" };
const HELD_HALTED: Reseal.ResealReport = { verdict: "halted", code: "sealed-reseal-halted", reason: "integrity", run: "rs-abcdefabcdef", resealed: 0, skipped: [] };

/** Ends `count` rounds one after another, each once the runs it started settled. */
async function rounds(r: ReturnType<typeof runs>, count: number, calls: () => number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const before = calls();
    r.runs.roundEnded();
    await vi.waitFor(() => {
      expect(calls()).toBeGreaterThan(before);
    });
    await new Promise((done) => setTimeout(done, 20));
  }
}

describe("ResealRuns after the integrity gate held a run (D466)", () => {
  it("a pin while the service runs, the gate waits, then answers ok: the run comes at the end of the next round without a new pin, then none", async () => {
    resealed.calls.length = 0;
    // The start's run passes the gate; the gate waits only from the pin on, as in step 7 of the operator proof 4j-5.
    let gate: "wait" | "ok" = "ok";
    const r = runs(() => Promise.resolve(gate === "ok" ? ENDED : HELD_OFF));
    try {
      const looping = r.runs.loop();
      await rounds(r, 1, () => resealed.calls.length);
      expect(resealed.calls).toEqual(["acme"]);
      // Without a pin nothing is due after a run that passed.
      r.runs.roundEnded();
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toEqual(["acme"]);
      // The poll pins standard epoch 2 while the service runs (j6); the manifest naming it is not signed yet.
      gate = "wait";
      r.runs.pinned([{ scope: "acme", tier: "standard" }]);
      await rounds(r, 2, () => resealed.calls.length);
      expect(resealed.calls).toEqual(["acme", "acme", "acme"]);
      // The manifest came: the gate answers ok at the next ask, with no new pin and no restart.
      gate = "ok";
      await rounds(r, 1, () => resealed.calls.length);
      expect(resealed.calls).toEqual(["acme", "acme", "acme", "acme"]);
      // After the run that passed the gate nothing is due any more.
      r.runs.roundEnded();
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toHaveLength(4);
      r.end.abort();
      await looping;
    } finally {
      resealed.replace = null;
    }
    expect(r.sent.map((event) => event.code)).toEqual(["sealed-reseal-started", "sealed-reseal-ended", "sealed-reseal-started", "sealed-reseal-ended"]);
  });

  it("a run the gate cut is not asked again, nor one held by a stop or fresh: a host cannot repeat a run's events each round", async () => {
    resealed.calls.length = 0;
    const r = runs((scope) => Promise.resolve(scope === "acme" ? HELD_HALTED : { verdict: "off", reason: scope === "beta" ? "stopped" : "fresh" }), ["acme", "beta", "gamma"]);
    try {
      const looping = r.runs.loop();
      await rounds(r, 1, () => resealed.calls.length);
      expect(resealed.calls).toEqual(["acme", "beta", "gamma"]);
      r.runs.roundEnded();
      r.runs.roundEnded();
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toHaveLength(3);
      r.end.abort();
      await looping;
    } finally {
      resealed.replace = null;
    }
  });

  it("without the integrity gate a run held as integrity is not asked again (the gate answers off, never ok)", async () => {
    resealed.calls.length = 0;
    const r = runs(() => Promise.resolve(HELD_OFF), ["acme"], false);
    try {
      const looping = r.runs.loop();
      await rounds(r, 1, () => resealed.calls.length);
      r.runs.roundEnded();
      r.runs.roundEnded();
      await new Promise((done) => setTimeout(done, 50));
      expect(resealed.calls).toEqual(["acme"]);
      r.end.abort();
      await looping;
    } finally {
      resealed.replace = null;
    }
  });
});

describe("the re-seal events (a6)", () => {
  it("start, one skip event per code with its count, the alarm of a skip once per scope and code, the end with its count", () => {
    const once = new BoundedOnce();
    const skipped = [
      { sid: "s0001", n: 1, code: "sealed-dates-mismatch" },
      { sid: "s0002", n: 1, code: "sealed-dates-mismatch" },
      { sid: "s0003", n: 2, code: "sealed-release-envelope" },
    ];
    const report: Reseal.ResealReport = { verdict: "ended", run: "rs-abcdefabcdef", resealed: 0, skipped };
    expect(resealEvents("acme", report, once)).toEqual([
      { code: "sealed-reseal-started", scope: "acme" },
      { code: "sealed-reseal-skipped", scope: "acme", reason: "sealed-dates-mismatch", count: 2 },
      { code: "sealed-dates-mismatch", scope: "acme" },
      { code: "sealed-reseal-skipped", scope: "acme", reason: "sealed-release-envelope", count: 1 },
      { code: "sealed-reseal-ended", scope: "acme", count: 0 },
    ]);
    expect(resealEvents("acme", { ...report, verdict: "halted", code: "sealed-reseal-halted", reason: "integrity" }, once)).toEqual([
      { code: "sealed-reseal-started", scope: "acme" },
      { code: "sealed-reseal-skipped", scope: "acme", reason: "sealed-dates-mismatch", count: 2 },
      { code: "sealed-reseal-skipped", scope: "acme", reason: "sealed-release-envelope", count: 1 },
      { code: "sealed-reseal-halted", scope: "acme", reason: "integrity" },
    ]);
    expect(resealEvents("acme", { verdict: "off", reason: "unpinned" }, once)).toEqual([]);
    expect(resealEvents("acme", { verdict: "refused", status: 409, code: "sealed-reseal-not-pinned" }, once)).toEqual([]);
  });
});
