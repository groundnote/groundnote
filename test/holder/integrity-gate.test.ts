import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HolderConfig, HolderError } from "../../src/holder/config.js";
import type { EventInput } from "../../src/holder/event-schema.js";
import { BoundedOnce } from "../../src/holder/events.js";
import { cachedVerify, INTEGRITY_CHECK_MS, INTEGRITY_OVERDUE_MS, integrityGate, IntegrityGate, OVERDUE_ALARM_MS } from "../../src/holder/integrity-gate.js";
import type { IntegrityInput, IntegrityOutcome } from "../../src/holder/integrity.js";
import { openState, type OpenedState, type OpenStateInput } from "../../src/holder/state.js";
import { liftStops, readStops, resetState } from "../../src/holder/stop.js";
import type { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { tempDir } from "../support/db.js";

// The integrity gate of 16.16 4f-1e-2 around `checkIntegrity`, whose outcomes 4f-1e-1 tests; here a double gives them.
// Every directory is a fresh tmpdir, every value invented.

const UID = process.getuid?.() ?? -1;
const START = new Date("2026-11-15T09:00:00.000Z").getTime();
const MANIFEST = { seq: 4, at: "2026-11-15T08:50:00.000Z", sha256: "c".repeat(64) };

function stateInput(dir: string): OpenStateInput {
  return { dir, instance: "inst-a", holder: "h-abcd1234", now: new Date(START), uid: UID, host: { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) } };
}

function stateDir(): string {
  return join(tempDir("holder-gate-"), "state");
}

interface Harness {
  gate: IntegrityGate;
  state: OpenedState;
  events: EventInput[];
  inputs: IntegrityInput[];
  clock: { t: number };
  next: (outcome: IntegrityOutcome | Error) => void;
  fetches: () => number;
  warnings: { event: string; fields: unknown }[];
}

function harness(options: { dir?: string; fetchFails?: boolean; t?: number } = {}): Harness {
  const dir = options.dir ?? stateDir();
  const state = openState(stateInput(dir));
  const clock = { t: options.t ?? START };
  const events: EventInput[] = [];
  const inputs: IntegrityInput[] = [];
  const once = new BoundedOnce();
  let outcome: IntegrityOutcome | Error = { result: "wait", scopes: [] };
  let fetched = 0;
  const warnings: { event: string; fields: unknown }[] = [];
  const gate = new IntegrityGate({
    state,
    instance: "inst-a",
    keygen: "/invented/ssh-keygen",
    now: () => new Date(clock.t),
    log: { info: () => undefined, warn: (event, fields) => warnings.push({ event, fields }), error: () => undefined },
    fetch: () => {
      fetched += 1;
      return options.fetchFails === true ? Promise.reject(new HolderError("sealed-holder-channel-failed", "invented")) : Promise.resolve({ status: 200, body: {} });
    },
    send: (sent) => {
      events.push(...sent);
      return Promise.resolve();
    },
    first: (key) => once.first(key),
    holderKeys: [],
    check: (input) => {
      inputs.push(input);
      if (outcome instanceof Error) return Promise.reject(outcome);
      if (input.fetched.kind === "transport") return Promise.resolve({ result: "failed" });
      return Promise.resolve(outcome);
    },
  });
  return { gate, state, events, inputs, clock, next: (value) => (outcome = value), fetches: () => fetched, warnings };
}

const signal = new AbortController().signal;
const holderStops = (dir: string): string[] => [...readStops(dir).stops.values()].flatMap((stop) => (stop?.by === "holder" ? [stop.reason] : []));
const iso = (t: number): string => new Date(t).toISOString();
const manifestJson = (dir: string): unknown => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

describe("the switch integrity_gate (decided by the orchestrator, 2026-11-15)", () => {
  const file = {
    instance: "inst-a",
    holder: "h-abcd1234",
    kind: "always-on",
    host: { url: "https://10.0.0.2:8443", channel_spki_sha256: "0".repeat(64) },
    auth_key: "/invented/auth",
    signing_key: "/invented/signing",
    ssh_keygen: "/invented/ssh-keygen",
    identity: "/invented/identity",
    age: { bin: "/invented/age", plugin: "/invented/age-plugin-se" },
    state_dir: "/invented/state",
    heartbeat: { deadman_url: "https://10.0.0.3/ping" },
    notifier_url: "https://10.0.0.3/events",
  };

  it("is off unless set to true, and only a boolean is taken", () => {
    expect(HolderConfig.parse(file).integrity_gate).toBeUndefined();
    expect(HolderConfig.parse({ ...file, integrity_gate: true }).integrity_gate).toBe(true);
    expect(HolderConfig.safeParse({ ...file, integrity_gate: "yes" }).success).toBe(false);
  });

  it("off, integrityGate answers off without a request", async () => {
    expect(await integrityGate(null, signal)).toBe("off");
  });
});

describe("the gate's outcomes (16.16 4f-1e, S4, b1, b8)", () => {
  it("a deviation adds one stop by the holder with code and reason and raises the alarm once per process", async () => {
    const h = harness();
    h.next({ result: "deviation", code: "sealed-manifest-mismatch", reason: "values", fields: ["image"], verified: true });
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toEqual(["integrity sealed-manifest-mismatch values"]);
    expect(h.events).toEqual([{ code: "sealed-manifest-mismatch", reason: "values", fields: ["image"] }]);
    h.clock.t += INTEGRITY_CHECK_MS;
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toHaveLength(1);
    liftStops(h.state.dir, readStops(h.state.dir));
    await h.gate.checkNow(signal);
    expect(holderStops(h.state.dir)).toEqual(["integrity sealed-manifest-mismatch values"]);
    expect(h.events).toHaveLength(1);
    h.state.release();
  });

  it("a deviation with reason null names the code alone", async () => {
    const h = harness();
    h.next({ result: "deviation", code: "sealed-manifest-seq", reason: null, fields: [], verified: false });
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toEqual(["integrity sealed-manifest-seq"]);
    expect(h.events).toEqual([{ code: "sealed-manifest-seq" }]);
    h.state.release();
  });

  it("a wait adds no stop, writes nothing and raises sealed-manifest-pin-skew once per scope", async () => {
    const h = harness();
    h.next({ result: "wait", scopes: ["acme", "beta"] });
    await h.gate.round(signal);
    h.clock.t += INTEGRITY_CHECK_MS;
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toEqual([]);
    expect(manifestJson(h.state.dir)).toEqual({ v: 1, seq: null, sha256: null, at: null, since: iso(START), seen_at: iso(START + INTEGRITY_CHECK_MS), after_fresh: true, overdue_alarm_at: null });
    expect(h.events).toEqual([
      { code: "sealed-manifest-pin-skew", scope: "acme" },
      { code: "sealed-manifest-pin-skew", scope: "beta" },
    ]);
    h.state.release();
  });

  it("2 hours of waits without ok add the stop overdue (b8), checked at every round, not only at a check", async () => {
    const h = harness();
    h.next({ result: "wait", scopes: [] });
    await h.gate.round(signal);
    h.clock.t += INTEGRITY_OVERDUE_MS - 1;
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toEqual([]);
    h.clock.t += 1;
    expect((await h.gate.round(signal)).result).toBe("skipped");
    expect(holderStops(h.state.dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    expect(h.events).toEqual([{ code: "sealed-manifest-pin-skew" }, { code: "sealed-manifest-report-missing", reason: "overdue" }]);
    h.state.release();
  });

  it("a transport error adds no stop, asks again at the next round, and 2 hours of them add the stop overdue (S4)", async () => {
    const h = harness({ fetchFails: true });
    expect((await h.gate.round(signal)).result).toBe("failed");
    expect((await h.gate.round(signal)).result).toBe("failed");
    expect(h.fetches()).toBe(2);
    expect(holderStops(h.state.dir)).toEqual([]);
    expect(await integrityGate(h.gate, signal)).toBe("refused");
    h.clock.t += INTEGRITY_OVERDUE_MS;
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    h.state.release();
  });

  it("a busy channel adds no stop at once, refuses the gate, and 2 hours of it add the stop overdue (#414, b8)", async () => {
    const h = harness();
    h.next({ result: "failed", cause: "busy" });
    expect((await h.gate.round(signal)).result).toBe("failed");
    expect(holderStops(h.state.dir)).toEqual([]);
    h.next({ result: "failed", cause: "busy" });
    expect(await integrityGate(h.gate, signal)).toBe("refused");
    expect(holderStops(h.state.dir)).toEqual([]);
    h.clock.t += INTEGRITY_OVERDUE_MS;
    h.next({ result: "failed", cause: "busy" });
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    expect(h.events).toEqual([{ code: "sealed-manifest-report-missing", reason: "overdue" }]);
    h.state.release();
  });

  it("an exception of the check closes the gate without a stop and is asked again at the next round", async () => {
    const h = harness();
    h.next(new Error("invented"));
    expect((await h.gate.round(signal)).result).toBe("error");
    expect(await integrityGate(h.gate, signal)).toBe("refused");
    expect(holderStops(h.state.dir)).toEqual([]);
    h.next({ result: "ok", manifest: MANIFEST, repeat: false });
    expect((await h.gate.round(signal)).result).toBe("ok");
    h.state.release();
  });
});

describe("accepting a manifest (b2, S15, R11/S19)", () => {
  it("ok writes manifest.json before the event, after-fresh only the first time, a repeat writes nothing, kept over a restart", async () => {
    const dir = stateDir();
    const h = harness({ dir });
    h.next({ result: "ok", manifest: MANIFEST, repeat: false });
    expect(await integrityGate(h.gate, signal)).toBe("ok");
    expect(manifestJson(dir)).toEqual({ v: 1, ...MANIFEST, since: iso(START), seen_at: iso(START), after_fresh: false, overdue_alarm_at: null });
    expect(h.events).toEqual([{ code: "sealed-manifest-accepted", reason: "after-fresh", manifest: { seq: MANIFEST.seq, at: MANIFEST.at } }]);
    h.next({ result: "ok", manifest: MANIFEST, repeat: true });
    await h.gate.checkNow(signal);
    expect(h.events).toHaveLength(1);
    const later = { seq: 5, at: "2026-11-15T09:30:00.000Z", sha256: "d".repeat(64) };
    h.next({ result: "ok", manifest: later, repeat: false });
    await h.gate.checkNow(signal);
    expect(h.events[1]).toEqual({ code: "sealed-manifest-accepted", manifest: { seq: 5, at: later.at } });
    h.state.release();
    const again = harness({ dir });
    expect(again.state.integrity()?.manifest).toEqual(later);
    await again.gate.round(signal);
    expect(again.inputs[0]?.last).toEqual({ seq: 5, sha256: "d".repeat(64) });
    again.state.release();
  });

  it("ok resets the 2 hours of b8", async () => {
    const h = harness();
    h.next({ result: "ok", manifest: MANIFEST, repeat: false });
    h.clock.t += INTEGRITY_OVERDUE_MS - 1;
    await h.gate.round(signal);
    h.clock.t += INTEGRITY_OVERDUE_MS - 1;
    await h.gate.round(signal);
    expect(holderStops(h.state.dir)).toEqual([]);
    h.state.release();
  });
});

describe("a restart never sets back the 2 hours of b8 (security check of 4f-1e-2)", () => {
  it("never ok: they count from the first start with the gate on, over a restart", async () => {
    const dir = stateDir();
    const first = harness({ dir });
    await first.gate.round(signal);
    first.state.release();
    const second = harness({ dir, t: START + INTEGRITY_OVERDUE_MS - 60_000 });
    await second.gate.round(signal);
    expect(holderStops(dir)).toEqual([]);
    second.state.release();
    const third = harness({ dir, t: START + INTEGRITY_OVERDUE_MS });
    await third.gate.round(signal);
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    third.state.release();
  });

  it("after an ok: a restart within the 2 hours stops at the latest 2 hours after that ok", async () => {
    const dir = stateDir();
    const okAt = START + 30 * 60_000;
    const first = harness({ dir, t: okAt });
    first.next({ result: "ok", manifest: MANIFEST, repeat: false });
    await first.gate.round(signal);
    first.state.release();
    expect(manifestJson(dir)).toEqual({ v: 1, ...MANIFEST, since: iso(okAt), seen_at: iso(okAt), after_fresh: false, overdue_alarm_at: null });
    const second = harness({ dir, t: okAt + INTEGRITY_OVERDUE_MS - 1 });
    await second.gate.round(signal);
    expect(holderStops(dir)).toEqual([]);
    second.clock.t += 1;
    await second.gate.round(signal);
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    second.state.release();
  });

  it("a repeat of the accepted bytes moves the start of the 2 hours and raises no event", async () => {
    const dir = stateDir();
    const h = harness({ dir });
    h.next({ result: "ok", manifest: MANIFEST, repeat: false });
    await h.gate.round(signal);
    h.next({ result: "ok", manifest: MANIFEST, repeat: true });
    h.clock.t += INTEGRITY_CHECK_MS;
    await h.gate.round(signal);
    expect(manifestJson(dir)).toEqual({ v: 1, ...MANIFEST, since: iso(START + INTEGRITY_CHECK_MS), seen_at: iso(START + INTEGRITY_CHECK_MS), after_fresh: false, overdue_alarm_at: null });
    expect(h.events).toHaveLength(1);
    h.state.release();
  });
});

describe("manifest.json only with the switch (decided by the orchestrator, 2026-11-15)", () => {
  it("a start without the switch makes no manifest.json, fresh or not; the first start with it makes it with since", async () => {
    const dir = stateDir();
    openState(stateInput(dir)).release();
    openState(stateInput(dir)).release();
    expect(existsSync(join(dir, "manifest.json"))).toBe(false);
    expect(await integrityGate(null, signal)).toBe("off");
    expect(existsSync(join(dir, "manifest.json"))).toBe(false);
    const h = harness({ dir });
    await h.gate.round(signal);
    h.state.release();
    expect(manifestJson(dir)).toEqual({ v: 1, seq: null, sha256: null, at: null, since: iso(START), seen_at: iso(START), after_fresh: true, overdue_alarm_at: null });
  });

  it("a manifest.json that does not parse is corrupt", () => {
    const dir = stateDir();
    openState(stateInput(dir)).release();
    for (const text of ["{", '{"v":1,"seq":3,"sha256":null,"at":null,"since":null,"seen_at":null}\n', '{"v":1,"seq":null,"sha256":null,"at":null}\n']) {
      writeFileSync(join(dir, "manifest.json"), text, { mode: 0o600 });
      expect(() => openState(stateInput(dir))).toThrow(expect.objectContaining({ code: "sealed-holder-state-corrupt" }) as Error);
    }
  });

  it("the switch off for more than 2 hours uses up none of them: since starts anew at the start that turns it on", async () => {
    const dir = stateDir();
    const first = harness({ dir });
    await first.gate.round(signal);
    first.state.release();
    const on = START + 3 * INTEGRITY_OVERDUE_MS;
    const second = harness({ dir, t: on });
    await second.gate.round(signal);
    expect(holderStops(dir)).toEqual([]);
    expect(manifestJson(dir)).toMatchObject({ since: iso(on) });
    second.clock.t = on + INTEGRITY_OVERDUE_MS;
    await second.gate.round(signal);
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    second.state.release();
  });

  it("a since ahead of the own clock counts as overdue, also after a restart, and is not set to now", async () => {
    const dir = stateDir();
    openState(stateInput(dir)).release();
    const ahead = iso(START + INTEGRITY_CHECK_MS);
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify({ v: 1, seq: null, sha256: null, at: null, since: ahead, seen_at: iso(START), after_fresh: true, overdue_alarm_at: null })}\n`, { mode: 0o600 });
    const first = harness({ dir });
    await first.gate.round(signal);
    first.state.release();
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    liftStops(dir, readStops(dir));
    const second = harness({ dir, t: START + 60_000 });
    await second.gate.round(signal);
    second.state.release();
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    expect(manifestJson(dir)).toMatchObject({ since: ahead });
  });
});

const OK = { result: "ok", manifest: MANIFEST, repeat: false } as const;
// Code and reason only: these tests count after-fresh; the manifest an acceptance binds is tested in "the event fields".
const accepted = (events: readonly EventInput[]): EventInput[] =>
  events.filter((event) => event.code === "sealed-manifest-accepted").map(({ code, reason }) => ({ code, ...(reason === undefined ? {} : { reason }) }));
const writeManifest = (dir: string, value: object): void => {
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify({ v: 1, seq: null, sha256: null, at: null, after_fresh: false, overdue_alarm_at: null, ...value })}\n`, { mode: 0o600 });
};

describe("after-fresh follows a fresh state and reset-state, not an empty manifest (R2 of the review of 4f-1e-2a)", () => {
  it("a fresh start over a manifest.json left behind empties it, and the first ok raises after-fresh", async () => {
    const dir = stateDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeManifest(dir, { ...MANIFEST, since: iso(START), seen_at: iso(START) });
    const h = harness({ dir });
    expect(h.state.started).toBe("fresh");
    expect(h.state.integrity()).toEqual({ manifest: null, since: iso(START), seen_at: iso(START), after_fresh: true, overdue_alarm_at: null });
    h.next(OK);
    await h.gate.round(signal);
    expect(accepted(h.events)).toEqual([{ code: "sealed-manifest-accepted", reason: "after-fresh" }]);
    h.state.release();
  });

  it("reset-state empties manifest.json, and the first ok after it raises after-fresh; without the file it writes none", async () => {
    const dir = stateDir();
    const first = harness({ dir });
    first.next(OK);
    await first.gate.round(signal);
    first.next({ result: "ok", manifest: { ...MANIFEST, seq: 5 }, repeat: false });
    await first.gate.checkNow(signal);
    expect(accepted(first.events)).toEqual([{ code: "sealed-manifest-accepted", reason: "after-fresh" }, { code: "sealed-manifest-accepted" }]);
    first.state.release();
    await resetState(stateInput(dir));
    expect(manifestJson(dir)).toMatchObject({ seq: null, after_fresh: true, since: iso(START) });
    const second = harness({ dir });
    second.next(OK);
    await second.gate.round(signal);
    expect(accepted(second.events)).toEqual([{ code: "sealed-manifest-accepted", reason: "after-fresh" }]);
    second.state.release();
    const none = stateDir();
    openState(stateInput(none)).release();
    await resetState(stateInput(none));
    expect(existsSync(join(none, "manifest.json"))).toBe(false);
  });
});

describe("the follow-ups of the review of 4f-1e-2a", () => {
  it("S1: a check cut before manifest.json is written never opens the gate", async () => {
    const dir = stateDir();
    const state = openState(stateInput(dir));
    const cut = new AbortController();
    const gate = new IntegrityGate({
      state,
      instance: "inst-a",
      keygen: "/invented/ssh-keygen",
      now: () => new Date(START),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      fetch: () => Promise.resolve({ status: 200, body: {} }),
      send: () => Promise.resolve(),
      first: () => true,
      holderKeys: [],
      check: () => {
        cut.abort();
        return Promise.resolve(OK);
      },
    });
    expect(await integrityGate(gate, cut.signal)).toBe("refused");
    expect(state.integrity()?.manifest).toBeNull();
    state.release();
  });

  it("R8: integrityGate refuses at a wait and at a deviation", async () => {
    const h = harness();
    h.next({ result: "wait", scopes: ["acme"] });
    expect(await integrityGate(h.gate, signal)).toBe("refused");
    h.next({ result: "deviation", code: "sealed-manifest-seq", reason: null, fields: [], verified: true });
    expect(await integrityGate(h.gate, signal)).toBe("refused");
    h.state.release();
  });

  it("R8: no second overdue stop in the rounds after it", async () => {
    const h = harness();
    await h.gate.round(signal);
    h.clock.t += INTEGRITY_OVERDUE_MS;
    await h.gate.round(signal);
    for (let round = 0; round < 3; round += 1) {
      h.clock.t += 60_000;
      await h.gate.round(signal);
    }
    expect(holderStops(h.state.dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    h.state.release();
  });

  it("S4: a since ahead of the own clock is overdue also when seen_at is more than 2 hours old", async () => {
    const dir = stateDir();
    openState(stateInput(dir)).release();
    writeManifest(dir, { since: iso(START + INTEGRITY_CHECK_MS), seen_at: iso(START - 3 * INTEGRITY_OVERDUE_MS), after_fresh: true });
    const h = harness({ dir });
    await h.gate.round(signal);
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    expect(manifestJson(dir)).toMatchObject({ since: iso(START + INTEGRITY_CHECK_MS) });
    h.state.release();
  });

  it("R8: a seen_at ahead of the own clock is no gap, so since stays", async () => {
    const dir = stateDir();
    openState(stateInput(dir)).release();
    const since = START - INTEGRITY_OVERDUE_MS + 60_000;
    writeManifest(dir, { since: iso(since), seen_at: iso(START + INTEGRITY_OVERDUE_MS), after_fresh: true });
    const h = harness({ dir });
    await h.gate.round(signal);
    expect(holderStops(dir)).toEqual([]);
    expect(manifestJson(dir)).toMatchObject({ since: iso(since), seen_at: iso(START) });
    h.clock.t += 60_000;
    await h.gate.round(signal);
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    h.state.release();
  });

  it("R8: manifest.json as a directory is a corrupt state, not a raw error", () => {
    const dir = stateDir();
    openState(stateInput(dir)).release();
    mkdirSync(join(dir, "manifest.json"), { mode: 0o700 });
    expect(() => openState(stateInput(dir))).toThrow(expect.objectContaining({ code: "sealed-holder-state-corrupt" }) as Error);
    rmSync(join(dir, "manifest.json"), { recursive: true });
  });
});

describe("one spawn per manifest hash, scope and process", () => {
  it("only a valid signature is kept: a refusal or a rejection is asked again (R7/S3)", async () => {
    const refused = vi.fn<typeof verifySshSignature>(() => Promise.resolve({ ok: false, code: "sealed-signature-invalid" } as Awaited<ReturnType<typeof verifySshSignature>>));
    const rejected = vi.fn<typeof verifySshSignature>(() => Promise.reject(new Error("invented")));
    const input = { keygen: "/invented/ssh-keygen", namespace: "groundnote-sealed-manifest", message: Buffer.from("{}"), signature: "sig-a", signers: ["ssh-ed25519 AAAA"] } as Parameters<typeof verifySshSignature>[0];
    const once = cachedVerify(refused);
    await once(input);
    await once(input);
    expect(refused).toHaveBeenCalledTimes(2);
    const again = cachedVerify(rejected);
    await expect(again(input)).rejects.toThrow("invented");
    await expect(again(input)).rejects.toThrow("invented");
    expect(rejected).toHaveBeenCalledTimes(2);
  });

  it("the same manifest, signature and signers verify once; another signature spawns again", async () => {
    const verify = vi.fn<typeof verifySshSignature>(() => Promise.resolve({ ok: true, fingerprint: "SHA256:invented", key: "ssh-ed25519 AAAA" } as Awaited<ReturnType<typeof verifySshSignature>>));
    const cached = cachedVerify(verify);
    const input = { keygen: "/invented/ssh-keygen", namespace: "groundnote-sealed-manifest", message: Buffer.from("{}"), signature: "sig-a", signers: ["ssh-ed25519 AAAA"] } as Parameters<typeof verifySshSignature>[0];
    await cached(input);
    await cached({ ...input, message: Buffer.from("{}") });
    await cached({ ...input, signature: "sig-b" });
    expect(verify).toHaveBeenCalledTimes(2);
  });
});

describe("robustness (4f-1e-2b-1, decided by the orchestrator, 2026-11-17)", () => {
  it("6: a poll that throws at every start adds the stop overdue at the first start after 2 hours", async () => {
    const dir = stateDir();
    for (const t of [START, START + INTEGRITY_OVERDUE_MS - 1]) {
      const h = harness({ dir, t });
      await h.gate.prepare();
      expect(holderStops(dir)).toEqual([]);
      h.state.release();
    }
    const h = harness({ dir, t: START + INTEGRITY_OVERDUE_MS });
    await h.gate.prepare();
    expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
    expect(h.events).toEqual([{ code: "sealed-manifest-report-missing", reason: "overdue" }]);
    expect(h.fetches()).toBe(0);
    h.state.release();
  });

  it("7: round and integrityGate() at once raise one sealed-manifest-accepted, after-fresh once", async () => {
    const state = openState(stateInput(stateDir()));
    const events: EventInput[] = [];
    let checks = 0;
    const gate = new IntegrityGate({
      state,
      instance: "inst-a",
      keygen: "/invented/ssh-keygen",
      now: () => new Date(START),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      fetch: () => Promise.resolve({ status: 200, body: {} }),
      send: (sent) => {
        events.push(...sent);
        return Promise.resolve();
      },
      first: () => true,
      holderKeys: [],
      check: async (input) => {
        checks += 1;
        await new Promise((done) => setTimeout(done, 5));
        return { ...OK, repeat: input.last?.sha256 === MANIFEST.sha256 };
      },
    });
    const [round, gated] = await Promise.all([gate.round(signal), integrityGate(gate, signal), gate.checkNow(signal)]);
    expect(round.result).toBe("ok");
    expect(gated).toBe("ok");
    expect(checks).toBe(3);
    expect(accepted(events)).toEqual([{ code: "sealed-manifest-accepted", reason: "after-fresh" }]);
    state.release();
  });

  it("7: a check whose signal aborts while it waits in the queue answers error without a request", async () => {
    const h = harness();
    h.next(OK);
    const cut = new AbortController();
    const first = h.gate.round(signal);
    const waiting = integrityGate(h.gate, cut.signal);
    cut.abort();
    await first;
    expect(await waiting).toBe("refused");
    expect(h.fetches()).toBe(1);
    h.state.release();
  });

  it("8: a verification that timed out adds no stop, the gate refusing meanwhile, and is asked again at the next round", async () => {
    const h = harness();
    h.next({ result: "failed", cause: "timeout" });
    expect((await h.gate.round(signal)).result).toBe("failed");
    expect(await integrityGate(h.gate, signal)).toBe("refused");
    expect(holderStops(h.state.dir)).toEqual([]);
    expect(h.warnings).toContainEqual({ event: "holder-integrity-failed", fields: { cause: "timeout" } });
    h.next(OK);
    expect((await h.gate.round(signal)).result).toBe("ok");
    expect(h.fetches()).toBe(3);
    h.state.release();
  });
});

describe("the alarm overdue over restarts (review of 4f-1e-2b-1, decided by the orchestrator, 2026-11-17)", () => {
  it("a restart loop raises it once per since and hour, the stop standing throughout; an ok starts it anew", async () => {
    const dir = stateDir();
    const first = harness({ dir });
    await first.gate.prepare();
    first.state.release();
    const overdue = START + INTEGRITY_OVERDUE_MS;
    const alarms: number[] = [];
    for (const t of [overdue, overdue + 10_000, overdue + OVERDUE_ALARM_MS - 1, overdue + OVERDUE_ALARM_MS]) {
      const h = harness({ dir, t });
      await h.gate.prepare();
      alarms.push(h.events.length);
      expect(holderStops(dir)).toEqual(["integrity sealed-manifest-report-missing overdue"]);
      h.state.release();
    }
    expect(alarms).toEqual([1, 0, 0, 1]);
    expect(manifestJson(dir)).toMatchObject({ since: iso(START), overdue_alarm_at: iso(overdue + OVERDUE_ALARM_MS) });
    const h = harness({ dir, t: overdue + OVERDUE_ALARM_MS + 1 });
    h.next(OK);
    await h.gate.round(signal);
    expect(manifestJson(dir)).toMatchObject({ overdue_alarm_at: null });
    h.state.release();
  });
});
