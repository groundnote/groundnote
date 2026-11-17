import { beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import type { ChannelAnswer } from "../../src/holder/client.js";
import { HolderError } from "../../src/holder/config.js";
import { applyChains } from "../../src/holder/pins.js";
import { HeldRevocations, RELAY_VERIFY_PER_ROUND, relayRound, rewindAfterPins, servedStrict, signedSha256, type RelayDeps, type VerifyPort } from "../../src/holder/revocations.js";
import { openState, type OpenedState, type SignedLine } from "../../src/holder/state.js";
import { addStop, resetState, resume } from "../../src/holder/stop.js";
import { RELAY_PATH } from "../../src/sealed/direct.js";
import { KEYGEN, sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { strictSet } from "../support/sealed-chain.js";
import { bench, counted, epochOf, NOW, revocation, revocationList, running, stateInput, type Bench } from "./direct-fixtures.js";

// What the holder holds across restarts, the host's relay (R14) and `resume` out of a fresh state (U1), architecture.md
// §16.14 4h. Every value is invented.

const silent = { info: () => undefined, warn: () => undefined };

function relayEntry(line: SignedLine, scope: string, receivedAt: string): { scope: string; statement: string; signature: string; received_at: string } {
  return { scope, ...line, received_at: receivedAt };
}

/** A relay over a host that serves `pages` in turn and records each path it was asked. */
function relayDeps(state: OpenedState, held: HeldRevocations, pages: ChannelAnswer[], verify: VerifyPort): RelayDeps & { paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    gate: { instance: "inst-a", now: () => NOW, strictOf: servedStrict(state) },
    keygen: KEYGEN,
    held,
    verify,
    request: (path) => {
      paths.push(path);
      return Promise.resolve(pages.shift() ?? { status: 200, body: { revocations: [] } });
    },
    cursor: { since: null },
    log: silent,
    signal: new AbortController().signal,
  };
}

describe("a revocation held binds after a restart, whatever the host serves (B2)", () => {
  it("received over the direct path, then a restart, then a host that withholds it: still held, receipted again without a verification", async () => {
    const b = await bench();
    const line = revocation(b.keys.online);
    const first = counted(b.signing);
    const before = await running(b, first);
    expect((await before.post("revoke", line)).status).toBe(200);
    await before.stop();

    const after = counted(b.signing);
    const run = await running(b, after);
    try {
      const deps = relayDeps(run.state, run.held, [{ status: 200, body: { revocations: [] } }], after.verify);
      await relayRound(deps);
      expect(run.held.get(signedSha256(line.statement))).toEqual(line);
      expect((await run.post("revoke", line)).status).toBe(200);
      expect(after.count).toEqual({ verify: 0, sign: 1 });
    } finally {
      await run.stop();
    }
  });
});

describe("the host's relay (R14)", () => {
  let b: Bench;
  beforeAll(async () => {
    b = await bench();
  });

  it("skips held revocations and foreign scopes without a spawn, verifies at most 64 new ones a round and resumes from its cursor", async () => {
    const state = openState(stateInput(b));
    try {
      const held = new HeldRevocations(state);
      const known = revocation(b.keys.online);
      await held.hold(known);
      const fresh = Array.from({ length: RELAY_VERIFY_PER_ROUND + 6 }, (_, i) => relayEntry(revocation(b.keys.online), "acme", `2026-11-17T09:00:${String(i % 60).padStart(2, "0")}.${String(100 + i)}Z`));
      const foreign = relayEntry(revocation(b.keys.online, { scope: "gamma" }), "gamma", "2026-11-17T08:59:00.000Z");
      let verified = 0;
      const verify: VerifyPort = () => {
        verified += 1;
        return Promise.resolve("ok");
      };
      const page = { status: 200, body: { revocations: [foreign, relayEntry(known, "acme", "2026-11-17T08:59:30.000Z"), ...fresh] } };
      const deps = relayDeps(state, held, [page, { status: 200, body: { revocations: fresh.slice(RELAY_VERIFY_PER_ROUND - 1) } }], verify);

      await relayRound(deps);
      expect(verified).toBe(RELAY_VERIFY_PER_ROUND);
      expect(deps.paths).toEqual([RELAY_PATH]);
      expect(deps.cursor.since).toBe(fresh[RELAY_VERIFY_PER_ROUND - 1]?.received_at);
      expect(fresh.filter((entry) => held.has(signedSha256(entry.statement)))).toHaveLength(RELAY_VERIFY_PER_ROUND);
      const cursor = deps.cursor.since ?? "";

      await relayRound(deps);
      expect(deps.paths[1]).toBe(`${RELAY_PATH}?since=${encodeURIComponent(cursor)}`);
      expect(verified).toBe(RELAY_VERIFY_PER_ROUND + 6);
      expect(fresh.every((entry) => held.has(signedSha256(entry.statement)))).toBe(true);
      expect(held.has(signedSha256(foreign.statement))).toBe(false);
    } finally {
      await state.writer.run(() => undefined);
      state.release();
    }
  });

  it("a host without the relay (404) is logged and the round goes on; a revocation of B's signer is not held", async () => {
    const state = openState(stateInput(b));
    try {
      const held = new HeldRevocations(state);
      const events: string[] = [];
      const ports = counted(b.signing);
      const bad = relayEntry(revocation(b.other.online), "acme", "2026-11-17T09:30:00.000Z");
      const deps = { ...relayDeps(state, held, [{ status: 404, body: null }, { status: 200, body: { revocations: [bad] } }], ports.verify), log: { info: (event: string) => events.push(event), warn: (event: string) => events.push(event) } };
      await relayRound(deps);
      expect(events).toEqual(["holder-relay-absent"]);
      await relayRound(deps);
      expect(ports.count.verify).toBe(1);
      expect(held.has(signedSha256(bad.statement))).toBe(false);
    } finally {
      await state.writer.run(() => undefined);
      state.release();
    }
  });
});

describe("a relayed revocation whose verification timed out is asked again (R3)", () => {
  it("the round stops before it, the cursor stays, and the next round verifies and holds it", async () => {
    const b = await bench();
    const state = openState(stateInput(b));
    try {
      const held = new HeldRevocations(state);
      const first = relayEntry(revocation(b.keys.online), "acme", "2026-11-17T09:00:00.000Z");
      const second = relayEntry(revocation(b.keys.online), "acme", "2026-11-17T09:05:00.000Z");
      const ports = counted(b.signing);
      const page = { status: 200, body: { revocations: [first, second] } };
      const deps = relayDeps(state, held, [{ status: 200, body: { revocations: [first] } }], ports.verify);
      await relayRound(deps);
      expect(held.has(signedSha256(first.statement))).toBe(true);
      expect(deps.cursor.since).toBe(first.received_at);

      ports.timeouts.on = true;
      const timedOut = relayDeps(state, held, [page, page], ports.verify);
      await relayRound(timedOut);
      expect(timedOut.cursor.since).toBe(first.received_at);
      expect(held.has(signedSha256(second.statement))).toBe(false);

      ports.timeouts.on = false;
      await relayRound(timedOut);
      expect(held.has(signedSha256(second.statement))).toBe(true);
      expect(timedOut.cursor.since).toBe(second.received_at);
    } finally {
      await state.writer.run(() => undefined);
      state.release();
    }
  });
});

describe("resume asks for ssh-keygen only out of a fresh state with a served scope", () => {
  it("lifts a stop with an ssh-keygen that cannot be had, and refuses with its error only where lists must be checked", async () => {
    const missing = (): string => {
      throw new HolderError("sealed-ssh-keygen-missing", "invented: no ssh-keygen");
    };
    const plain = { dir: join(tempDir("holder-resume-"), "state"), holder: "h-abcd1234" };
    expect(await resume({ ...stateInput(plain), keygen: missing })).toMatchObject({ fresh_lifted: true });
    addStop(plain.dir, { reason: "invented", by: "person", now: NOW });
    expect((await resume({ ...stateInput(plain), keygen: missing })).removed).toHaveLength(1);

    const b = await bench();
    await expect(resume({ ...stateInput(b), keygen: missing })).rejects.toThrow("sealed-ssh-keygen-missing");
  });
});

describe("the relay reads everything again after a newly pinned epoch (R14)", () => {
  it("a revocation by a signer that only a later strict epoch brings is refused, then held once that epoch is pinned", async () => {
    const b = await bench();
    const state = openState(stateInput(b));
    try {
      const held = new HeldRevocations(state);
      const newcomer = sshKey();
      const early = relayEntry(revocation(newcomer), "acme", "2026-11-17T09:00:00.000Z");
      const later = relayEntry(revocation(b.keys.online), "acme", "2026-11-17T09:10:00.000Z");
      const ports = counted(b.signing);
      const deps = relayDeps(state, held, [], ports.verify);
      // A host that serves by `since`, inclusive, as R14 says.
      deps.request = (path) => {
        deps.paths.push(path);
        const since = new URLSearchParams(path.split("?")[1] ?? "").get("since");
        return Promise.resolve({ status: 200, body: { revocations: [early, later].filter((entry) => since === null || entry.received_at >= since) } });
      };

      await relayRound(deps);
      expect(held.has(signedSha256(early.statement))).toBe(false);
      expect(deps.cursor.since).toBe(later.received_at);
      rewindAfterPins(deps.cursor, []);
      expect(deps.cursor.since).toBe(later.received_at);

      const epoch2 = { ...strictSet(b.keys, 2), signers: [{ key: newcomer.publicKey, role: "online" as const }, { key: b.keys.recovery.publicKey, role: "recovery" as const }] };
      const report = await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder: b.holder, state, answer: { scopes: [{ scope: "acme", epochs: [epochOf(strictSet(b.keys, 1), b.keys.online), epochOf(epoch2, b.keys.recovery)] }] } });
      expect(report.pinned).toHaveLength(1);
      rewindAfterPins(deps.cursor, report.pinned);

      const before = ports.count.verify;
      await relayRound(deps);
      expect(deps.paths.at(-1)).toBe(RELAY_PATH);
      expect(held.has(signedSha256(early.statement))).toBe(true);
      expect(ports.count.verify - before).toBe(1);
    } finally {
      await state.writer.run(() => undefined);
      state.release();
    }
  });
});

describe("resume out of a fresh state needs the list of every served scope (U1)", () => {
  it("refuses without lists, lifts fresh once both are delivered, and after reset-state the old lists count for nothing", async () => {
    const b = await bench();
    const run = await running(b, counted(b.signing));
    const line = revocation(b.keys.online);
    const stateId = run.state.current().state_id;
    try {
      expect((await run.post("revoke", line)).status).toBe(200);
      expect((await run.post("list", revocationList(b.keys.online, { holder: b.holder, state_id: stateId, revoke_sha256: [signedSha256(line.statement)] }))).status).toBe(200);
    } finally {
      await run.stop();
    }
    await expect(resume(stateInput(b))).rejects.toThrow(`sealed-holder-fresh-unlisted: no SealedRevocationList for state ${stateId} in: beta`);

    const second = await running(b, counted(b.signing));
    try {
      expect((await second.post("list", revocationList(b.other.online, { scope: "beta", holder: b.holder, state_id: stateId, revoke_sha256: [] }))).status).toBe(200);
    } finally {
      await second.stop();
    }
    expect(await resume(stateInput(b))).toMatchObject({ fresh_lifted: true });

    const reset = await resetState(stateInput(b));
    await expect(resume(stateInput(b))).rejects.toThrow(`no SealedRevocationList for state ${reset.state_id} in: acme, beta`);
  });
});
