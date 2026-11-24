import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESEAL_ANSWER, type ChannelAnswer, type HolderClient } from "../../src/holder/client.js";
import type { DecryptPort } from "../../src/holder/decrypt.js";
import type { EncryptPort } from "../../src/holder/encrypt.js";
import { BUSY_WAIT_MS, resealScope, resealSigner, type ResealDeps } from "../../src/holder/reseal.js";
import { signedSha256 } from "../../src/holder/revocations.js";
import type { OpenedState } from "../../src/holder/state.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { RESEAL_BLOB_PATH, RESEAL_END_PATH, RESEAL_START_PATH, ResealAnswer, sha256Hex, type ResealItem } from "../../src/sealed/channel.js";
import { sealEnvelope } from "../../src/sealed/envelope.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { insert, tempDir } from "../support/db.js";
import {
  api,
  capturing,
  client,
  filesUnder,
  holder,
  holderKeys,
  holderPinsStandardTwo,
  holderState,
  host,
  hostPinsStandardTwo,
  listAcme,
  listener,
  ownDecrypt,
  ownRecipient,
  poll,
  releaseConfig,
  request,
  signedDates,
  useReleaseHost,
  VALUE,
  valueForms,
  type Holder,
  type Host,
} from "./release-host-fixtures.js";
import { cli } from "./run-fixtures.js";
import { body } from "../http/fixture.js";

// The re-seal of the always-on holder (architecture.md §16.14 4j, §16.19 4j-3) against the fake host over the real
// channel listener of 4j-1, with the decisions' queue of 4i. X25519 and ssh-keygen test keys made in tmpdirs; every
// holder, grant and value is invented.

useReleaseHost();

/** The encrypt port of the tests: typage through `src/keys/age.ts`, outside `src/holder/` (AT-S3). */
const encrypt: EncryptPort = async (plain, recipients) => ({ ok: true, blob: await encryptToRecipients(plain, recipients) });

interface Rig {
  f: Host;
  port: number;
  c: HolderClient;
  state: OpenedState;
  h: Holder;
  /** Every request body the host's listener read, copied when read. */
  bodies: Buffer[];
  gate: { answer: "ok" | "off" | "refused" | "busy" };
  decrypts: { count: number };
  encrypts: { count: number };
  deps: ResealDeps;
}

async function rig(): Promise<Rig> {
  const f = await host();
  const bodies: Buffer[] = [];
  const { port } = await listener(f, (seen) => bodies.push(Buffer.from(seen)));
  const c = client(f, port);
  const state = await holderState();
  await listAcme(state);
  const h = holder(f, state, c);
  const gate = { answer: "ok" as "ok" | "off" | "refused" | "busy" };
  const decrypts = { count: 0 };
  const encrypts = { count: 0 };
  const own = ownDecrypt();
  const decrypt: DecryptPort = (blob, bucket, signal) => {
    decrypts.count += 1;
    return own(blob, bucket, signal);
  };
  const deps: ResealDeps = {
    config: releaseConfig(port, []),
    keygen: KEYGEN,
    state,
    decisions: h.decisions,
    gate: () => Promise.resolve(gate.answer),
    decrypt,
    encrypt: (plain, recipients, signal) => {
      encrypts.count += 1;
      return encrypt(plain, recipients, signal);
    },
    sign: resealSigner({ keygen: KEYGEN, signingKey: holderKeys().signing.path, signEnv: { HOME: tempDir("holder-home-") } }),
    channel: c,
    now: () => f.clock.now,
  };
  return { f, port, c, state, h, bodies, gate, decrypts, encrypts, deps };
}

/** Releases the next request the host hands through the holder, its outcome posted; the value as text. */
async function releaseOnce(r: Rig): Promise<{ verdict: string; handed?: string; code?: string }> {
  await request(r.f);
  const task = await poll(r.c, r.state);
  return r.h.outcomes.release(r.h.decisions, task, (value) => Promise.resolve(value.toString("utf8")));
}

/** A second value of the same subject, sealed after the first. */
async function secondValue(f: Host): Promise<string> {
  f.clock.now = new Date(f.clock.now.getTime() + 60_000);
  const created = await api(f, "POST", "/v1/sealed", { scope: "acme", kind: "note-id", subject: { type: "entity", ref: `entity/${f.entity}` }, value: "ERFUNDEN-ZWEITWERT-1186" });
  expect(created.status).toBe(201);
  return /\/(s\d+)@/.exec(((await body(created)) as { ref: string }).ref)?.[1] ?? "";
}

const db = (r: Rig): ReturnType<Host["stores"]["scopes"]["open"]> => r.f.stores.scopes.open("acme");

interface Blob {
  gen: number;
  epoch: number;
  blob_sha256: string;
}

const current = (r: Rig, sid: string): Blob => db(r).prepare("SELECT gen, epoch, blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = 1 ORDER BY gen DESC LIMIT 1").get(`acme-${sid}`) as Blob;
const count = (r: Rig, table: string): number => (db(r).prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c;
const pinOnDisk = (state: OpenedState, sid: string): string | undefined =>
  (JSON.parse(readFileSync(join(state.dir, "hash-pins.json"), "utf8")) as { pins: { sid: string; n: number; sha256: string }[] }).pins.find((pin) => pin.sid === sid && pin.n === 1)?.sha256;
const mapTo = (r: Rig, newSha: string): { old_sha256: string } | undefined => db(r).prepare("SELECT old_sha256 FROM sealed_reseal_map WHERE new_sha256 = ?").get(newSha) as { old_sha256: string } | undefined;

/** Both sides pinned standard epoch 2: the run's own head. */
async function newEpoch(r: Rig): Promise<void> {
  await hostPinsStandardTwo(r.f);
  await holderPinsStandardTwo(r.state);
}

describe("a run re-seals to the own pinned set (16.19 4j-3)", () => {
  it("re-seals a released value: map and generation 2 on the host, the pin followed, generation 2 released through the map, no value anywhere", async () => {
    const r = await rig();
    expect(await releaseOnce(r)).toMatchObject({ verdict: "released", handed: VALUE });
    const before = current(r, r.f.sid);
    expect(r.state.hashPins().map((pin) => pin.sha256)).toEqual([before.blob_sha256]);
    await newEpoch(r);
    const temp = tempDir("holder-reseal-tmp-");
    const saved = process.env.TMPDIR;
    const written: string[] = [];
    process.env.TMPDIR = temp;
    const seenFrom = r.bodies.length;
    let report: Awaited<ReturnType<typeof resealScope>>;
    try {
      report = await capturing(written, () => resealScope(r.deps, "acme"));
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    expect(report).toMatchObject({ verdict: "ended", resealed: 1, skipped: [] });
    const after = current(r, r.f.sid);
    expect(after).toMatchObject({ gen: 2, epoch: 2 });
    expect(mapTo(r, after.blob_sha256)).toEqual({ old_sha256: before.blob_sha256 });
    expect(db(r).prepare("SELECT count FROM sealed_reseal_run_end").all()).toEqual([{ count: 1 }]);
    expect(pinOnDisk(r.state, r.f.sid)).toBe(after.blob_sha256);
    // Start, the frame with the map and the new blob, end: no value in any form in a body, the logs, state_dir or temp.
    const sent = r.bodies.slice(seenFrom);
    expect(sent).toHaveLength(3);
    for (const form of valueForms(VALUE)) {
      expect(sent.some((seen) => seen.includes(form))).toBe(false);
      expect(written.join("").includes(form.toString("utf8"))).toBe(false);
      for (const file of [...filesUnder(r.state.dir), ...filesUnder(temp)]) expect(readFileSync(file).includes(form)).toBe(false);
    }
    // The host serves generation 2 with its map; the confirmation of generation 1 carries over through it.
    expect(await releaseOnce(r)).toMatchObject({ verdict: "released", handed: VALUE });
  });

  it("the hash pin follows, synced, before the upload leaves; start and blob read their answers with the bound of verify", async () => {
    const r = await rig();
    expect(await releaseOnce(r)).toMatchObject({ verdict: "released" });
    const old = current(r, r.f.sid).blob_sha256;
    await newEpoch(r);
    const atUpload: (string | undefined)[] = [];
    const bounds: { path: string; answer: unknown }[] = [];
    r.deps.channel = {
      request: (method, path, payload, signal, answer) => {
        bounds.push({ path, answer });
        return r.c.request(method, path, payload, signal, answer);
      },
      postFrame: (path, frame, signal, answer) => {
        atUpload.push(pinOnDisk(r.state, r.f.sid));
        bounds.push({ path, answer });
        return r.c.postFrame(path, frame, signal, answer);
      },
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 1 });
    const fresh = current(r, r.f.sid).blob_sha256;
    expect(fresh).not.toBe(old);
    expect(atUpload).toEqual([fresh]);
    expect(bounds).toEqual([
      { path: RESEAL_START_PATH, answer: RESEAL_ANSWER },
      { path: RESEAL_BLOB_PATH, answer: RESEAL_ANSWER },
      { path: RESEAL_END_PATH, answer: undefined },
    ]);
  });

  it("the end counts re-sealed and skipped blobs; a pin off the chain is skipped with the hash pin's code and not decrypted", async () => {
    const r = await rig();
    const second = await secondValue(r.f);
    await r.state.pinHash({ scope: "acme", sid: r.f.sid, n: 1, sha256: "b".repeat(64) });
    await newEpoch(r);
    const skipBounds: unknown[] = [];
    r.deps.channel = {
      request: (method, path, payload, signal, answer) => {
        if (path === RESEAL_BLOB_PATH) skipBounds.push(answer);
        return r.c.request(method, path, payload, signal, answer);
      },
      postFrame: (...args) => r.c.postFrame(...args),
    };
    const report = await resealScope(r.deps, "acme");
    expect(report).toMatchObject({ verdict: "ended", resealed: 1, skipped: [{ sid: r.f.sid, n: 1, code: "sealed-release-hash-pin" }] });
    expect(skipBounds).toEqual([RESEAL_ANSWER]);
    expect(r.decrypts.count).toBe(1);
    expect(current(r, r.f.sid).gen).toBe(1);
    expect(current(r, second)).toMatchObject({ gen: 2, epoch: 2 });
    expect(db(r).prepare("SELECT count FROM sealed_reseal_run_end").all()).toEqual([{ count: 1 }]);
  });
});

/** The holder's channel with every served item of `sid` rewritten by `change`, as a host could serve it. */
function rewriting(r: Rig, sid: string, change: (item: ResealItem) => ResealItem): void {
  const rewrite = (answer: ChannelAnswer): ChannelAnswer => {
    const parsed = ResealAnswer.safeParse(answer.body);
    if (!parsed.success || parsed.data.next?.sid !== sid) return answer;
    return { ...answer, body: { ...parsed.data, next: change(parsed.data.next) } };
  };
  r.deps.channel = {
    request: async (...args) => rewrite(await r.c.request(...args)),
    postFrame: async (...args) => rewrite(await r.c.postFrame(...args)),
  };
}

/** An item carrying `blob` instead of its own, with its hash and no maps, so every check before the decryption passes. */
const carrying = (blob: Buffer) => (item: ResealItem): ResealItem => ({ ...item, blob: blob.toString("base64"), blob_sha256: sha256Hex(blob), dates: null, maps: [] });

describe("the envelope binds the item before anything is encrypted (16.6 Scope, S1 of the 4j-3 security review)", () => {
  it("a blob of another entry served under an item is skipped with sealed-release-envelope, nothing encrypted", async () => {
    const r = await rig();
    const second = await secondValue(r.f);
    const firstBlob = (db(r).prepare("SELECT blob FROM sealed_blob WHERE entry_id = ? AND n = 1 AND gen = 1").get(`acme-${r.f.sid}`) as { blob: Buffer }).blob;
    await newEpoch(r);
    rewriting(r, second, carrying(firstBlob));
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 1, skipped: [{ sid: second, n: 1, code: "sealed-release-envelope" }] });
    expect(r.encrypts.count).toBe(1);
    expect(current(r, second).gen).toBe(1);
  });

  it("a blob whose envelope names another scope, or another version, is skipped; nothing encrypted", async () => {
    for (const other of [{ scope: "beta", version: 1 }, { scope: "acme", version: 2 }]) {
      const r = await rig();
      await newEpoch(r);
      const envelope = sealEnvelope({ v: 1, scope: other.scope, sid: r.f.sid, version: other.version, kind: "note-id", subject: { type: "entity", ref: `entity/${r.f.entity}` }, form: "value", value: "ERFUNDENER-FREMDWERT-2207" });
      rewriting(r, r.f.sid, carrying(await encryptToRecipients(envelope, [ownRecipient()])));
      expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 0, skipped: [{ sid: r.f.sid, n: 1, code: "sealed-release-envelope" }] });
      expect(r.decrypts.count).toBe(1);
      expect(r.encrypts.count).toBe(0);
      expect(current(r, r.f.sid).gen).toBe(1);
    }
  });
});

describe("a new SealedDates counts against the blob's own set (S5 of 4e-1b, S2 of the 4j-3 security review)", () => {
  it("an item naming another epoch than its blob's is skipped with sealed-blob-structure before its statement is pinned", async () => {
    const r = await rig();
    await newEpoch(r);
    const dates = signedDates(r.f.sid, current(r, r.f.sid).blob_sha256, { valid_until: "2030-01-31", document_date: null });
    rewriting(r, r.f.sid, (item) => ({ ...item, epoch: 2, valid_until: "2030-01-31", dates }));
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 0, skipped: [{ sid: r.f.sid, n: 1, code: "sealed-blob-structure" }] });
    expect(r.state.datePins()).toEqual([]);
    expect(r.decrypts.count).toBe(0);
    expect(current(r, r.f.sid).gen).toBe(1);
  });
});

describe("the date pin before the decryption (4e-1b, 16.14 4j)", () => {
  it("a pinned version served without its statement is skipped with sealed-dates-mismatch and not re-sealed", async () => {
    const r = await rig();
    await r.state.pinDates({ scope: "acme", sid: r.f.sid, n: 1, sha256: "c".repeat(64) });
    await newEpoch(r);
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 0, skipped: [{ sid: r.f.sid, n: 1, code: "sealed-dates-mismatch" }] });
    expect(r.decrypts.count).toBe(0);
    expect(current(r, r.f.sid).gen).toBe(1);
  });

  it("a pinned version whose column differs from the pinned days is skipped with sealed-dates-mismatch", async () => {
    const r = await rig();
    const dates = signedDates(r.f.sid, current(r, r.f.sid).blob_sha256, { valid_until: "2030-01-31", document_date: null });
    insert(db(r), "sealed_version_dates", { entry_id: `acme-${r.f.sid}`, n: 1, statement: dates.statement, signature: dates.signature, signer_fingerprint: `SHA256:${"D".repeat(43)}`, received_at: "2026-11-01T12:00:00Z" });
    await r.state.pinDates({ scope: "acme", sid: r.f.sid, n: 1, sha256: signedSha256(dates.statement) });
    await newEpoch(r);
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 0, skipped: [{ sid: r.f.sid, n: 1, code: "sealed-dates-mismatch" }] });
    expect(r.decrypts.count).toBe(0);
    expect(current(r, r.f.sid).gen).toBe(1);
  });
});

describe("nothing is re-sealed outside its conditions (j9, S5)", () => {
  it("no run without the release block, also with integrity_gate: true", async () => {
    const r = await rig();
    await newEpoch(r);
    const { release, ...withoutBlock } = releaseConfig(r.port, []);
    expect(release).toBeDefined();
    expect(withoutBlock.integrity_gate).toBe(true);
    expect(await resealScope({ ...r.deps, config: withoutBlock }, "acme")).toEqual({ verdict: "off", reason: "release-off" });
    expect(count(r, "sealed_reseal_run")).toBe(0);
    expect(r.decrypts.count).toBe(0);
  });

  it("before the holder pinned the new epoch the host refuses the start; nothing is decrypted", async () => {
    const r = await rig();
    await hostPinsStandardTwo(r.f);
    expect(await resealScope(r.deps, "acme")).toEqual({ verdict: "refused", status: 409, code: "sealed-reseal-not-pinned" });
    expect(count(r, "sealed_reseal_run")).toBe(0);
    expect(r.decrypts.count).toBe(0);
  });

  it("no run while fresh, and none with the integrity gate off", async () => {
    const r = await rig();
    await newEpoch(r);
    await r.state.setState({ ...r.state.current(), fresh: true });
    expect(await resealScope(r.deps, "acme")).toEqual({ verdict: "off", reason: "fresh" });
    await r.state.setState({ ...r.state.current(), fresh: false });
    r.gate.answer = "off";
    expect(await resealScope(r.deps, "acme")).toEqual({ verdict: "off", reason: "integrity" });
    expect(count(r, "sealed_reseal_run")).toBe(0);
    expect(r.decrypts.count).toBe(0);
  });

  it("a stop set by keyholder stop as a second process halts the run at its next blob; the run has no end", async () => {
    const r = await rig();
    const second = await secondValue(r.f);
    await newEpoch(r);
    const config = join(tempDir("holder-reseal-config-"), "groundnote-holder.json");
    writeFileSync(config, JSON.stringify({ ...releaseConfig(r.port, []), state_dir: r.state.dir }), { mode: 0o600 });
    r.deps.channel = {
      request: (...args) => r.c.request(...args),
      postFrame: async (path, frame, signal, answer) => {
        const answered = await r.c.postFrame(path, frame, signal, answer);
        expect(cli(["keyholder", "stop", "--config", config, "--reason", "invented reason"]).status).toBe(0);
        return answered;
      },
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "halted", code: "sealed-reseal-halted", reason: "stopped", resealed: 1 });
    expect(r.decrypts.count).toBe(1);
    expect(current(r, r.f.sid).gen).toBe(2);
    expect(current(r, second).gen).toBe(1);
    expect(count(r, "sealed_reseal_run")).toBe(1);
    expect(count(r, "sealed_reseal_run_end")).toBe(0);
  }, 60_000);

  it("the run's end during the decryption halts with ended, not as a failure of the port; nothing encrypted", async () => {
    const r = await rig();
    await newEpoch(r);
    const end = new AbortController();
    const decrypt = r.deps.decrypt;
    r.deps.signal = end.signal;
    r.deps.decrypt = (blob, bucket, signal) => {
      end.abort();
      return decrypt(blob, bucket, signal);
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "halted", reason: "ended", resealed: 0 });
    expect(r.encrypts.count).toBe(0);
    expect(current(r, r.f.sid).gen).toBe(1);
  });

  it("an integrity deviation halts the run at its next blob", async () => {
    const r = await rig();
    const second = await secondValue(r.f);
    await newEpoch(r);
    r.deps.channel = {
      request: (...args) => r.c.request(...args),
      postFrame: async (path, frame, signal, answer) => {
        const answered = await r.c.postFrame(path, frame, signal, answer);
        r.gate.answer = "refused";
        return answered;
      },
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "halted", reason: "integrity", resealed: 1 });
    expect(current(r, second).gen).toBe(1);
    expect(count(r, "sealed_reseal_run_end")).toBe(0);
  });
});

describe("a release and a re-seal of the same blob at once (R13)", () => {
  it("each turn sees hash-pins.json with the old hash, or the new hash and its map on the host, never a mix", async () => {
    const r = await rig();
    expect(await releaseOnce(r)).toMatchObject({ verdict: "released" });
    const old = current(r, r.f.sid).blob_sha256;
    await newEpoch(r);
    await request(r.f);
    const task = await poll(r.c, r.state);
    const seen: { pin: string | undefined; current: string; mapped: boolean }[] = [];
    const look = (): Promise<void> => {
      const pin = pinOnDisk(r.state, r.f.sid);
      seen.push({ pin, current: current(r, r.f.sid).blob_sha256, mapped: pin !== undefined && mapTo(r, pin)?.old_sha256 === old });
      return Promise.resolve();
    };
    // A turn asked for while the upload is about to leave sees the state only once the item's turn ended.
    const during: Promise<void>[] = [];
    r.deps.channel = {
      request: (...args) => r.c.request(...args),
      postFrame: async (path, frame, signal, answer) => {
        const looked = r.h.decisions.turn(look);
        during.push(looked);
        await Promise.race([looked, new Promise((done) => setTimeout(done, 50))]);
        return r.c.postFrame(path, frame, signal, answer);
      },
    };
    // The release's turn and a turn of its own look at the state as a release would see it.
    const [released, report] = await Promise.all([
      r.h.decisions.release(task, (value) => Promise.resolve(value.toString("utf8")), look),
      resealScope(r.deps, "acme"),
      r.h.decisions.turn(look),
    ]);
    expect(report).toMatchObject({ verdict: "ended", resealed: 1 });
    await Promise.all(during);
    await r.h.decisions.turn(look);
    const fresh = current(r, r.f.sid).blob_sha256;
    expect(seen.length).toBe(4);
    for (const one of seen) {
      const before = one.pin === old && one.current === old;
      const after = one.pin === fresh && one.current === fresh && one.mapped;
      expect(before || after).toBe(true);
    }
    // Generation 1 served after the pin followed is the hash pin's denial; before it, a release.
    expect(["released", "denied"]).toContain(released.verdict);
    if (released.verdict === "denied") expect(released.code).toBe("sealed-release-hash-pin");
  });
});

const BUSY: ChannelAnswer = { status: 503, body: { error: "keyholder-busy" } };

describe("an upload answered 503 keyholder-busy (S1 of the 4j-4 security review, option A)", () => {
  /** A released value and both sides on standard epoch 2: the pin moves before the upload. */
  async function pinnedRig(): Promise<{ r: Rig; frames: Buffer[]; waits: number[] }> {
    const r = await rig();
    expect(await releaseOnce(r)).toMatchObject({ verdict: "released" });
    await newEpoch(r);
    const waits: number[] = [];
    r.deps.wait = (ms) => {
      waits.push(ms);
      return Promise.resolve();
    };
    return { r, frames: [], waits };
  }

  it("sends the same signed frame again after the wait: map and generation 2 stored, the pin on its hash", async () => {
    const { r, frames, waits } = await pinnedRig();
    r.deps.channel = {
      request: (...args) => r.c.request(...args),
      postFrame: (path, frame, signal, answer) => {
        frames.push(frame);
        return frames.length === 1 ? Promise.resolve(BUSY) : r.c.postFrame(path, frame, signal, answer);
      },
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 1 });
    expect(waits).toEqual([BUSY_WAIT_MS]);
    expect(frames).toHaveLength(2);
    expect(frames[1]?.equals(frames[0] ?? Buffer.alloc(0))).toBe(true);
    expect(r.encrypts.count).toBe(1);
    const after = current(r, r.f.sid);
    expect(after.gen).toBe(2);
    expect(mapTo(r, after.blob_sha256)).toBeDefined();
    expect(pinOnDisk(r.state, r.f.sid)).toBe(after.blob_sha256);
  });

  it("the run's end during the wait halts with ended and sends nothing more", async () => {
    const { r, frames } = await pinnedRig();
    const end = new AbortController();
    r.deps.signal = end.signal;
    r.deps.wait = () => {
      end.abort();
      return Promise.resolve();
    };
    r.deps.channel = {
      request: (...args) => r.c.request(...args),
      postFrame: (_path, frame) => {
        frames.push(frame);
        return Promise.resolve(BUSY);
      },
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "halted", reason: "ended", resealed: 0 });
    expect(frames).toHaveLength(1);
    expect(current(r, r.f.sid).gen).toBe(1);
  });

  it("a stop set by keyholder stop during the wait halts with stopped before the frame goes again", async () => {
    const { r, frames } = await pinnedRig();
    const config = join(tempDir("holder-reseal-config-"), "groundnote-holder.json");
    writeFileSync(config, JSON.stringify({ ...releaseConfig(r.port, []), state_dir: r.state.dir }), { mode: 0o600 });
    r.deps.wait = () => {
      expect(cli(["keyholder", "stop", "--config", config, "--reason", "invented reason"]).status).toBe(0);
      return Promise.resolve();
    };
    r.deps.channel = {
      request: (...args) => r.c.request(...args),
      postFrame: (path, frame, signal, answer) => {
        frames.push(frame);
        return frames.length === 1 ? Promise.resolve(BUSY) : r.c.postFrame(path, frame, signal, answer);
      },
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "halted", reason: "stopped", resealed: 0 });
    expect(frames).toHaveLength(1);
    expect(current(r, r.f.sid).gen).toBe(1);
  }, 60_000);

  it("a frame the host stored already, sent again after its answer was lost, is stored once and counts as uploaded", async () => {
    const { r, frames } = await pinnedRig();
    r.deps.channel = {
      request: (...args) => r.c.request(...args),
      postFrame: async (path, frame, signal, answer) => {
        frames.push(frame);
        await r.c.postFrame(path, frame, signal, answer);
        return r.c.postFrame(path, frame, signal, answer);
      },
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 1 });
    expect(count(r, "sealed_reseal_map")).toBe(1);
    expect(current(r, r.f.sid).gen).toBe(2);
  });
});

describe("start, a skip, end and the gate answered 503 keyholder-busy (#417, D462)", () => {
  /**
   * The rig's channel, as it stands, with the first request to `path` answered busy before it reaches the host: the
   * channel check's answer, so the host took nothing of it. Counts the requests to `path` and keeps their bodies.
   */
  function busyOnce(r: Rig, path: string): { bodies: unknown[] } {
    const inner = r.deps.channel;
    const seen = { bodies: [] as unknown[] };
    r.deps.channel = {
      request: (method, asked, payload, signal, answer) => {
        if (asked !== path) return inner.request(method, asked, payload, signal, answer);
        seen.bodies.push(payload);
        return seen.bodies.length === 1 ? Promise.resolve(BUSY) : inner.request(method, asked, payload, signal, answer);
      },
      postFrame: (...args) => inner.postFrame(...args),
    };
    return seen;
  }

  async function waiting(): Promise<{ r: Rig; waits: number[] }> {
    const r = await rig();
    expect(await releaseOnce(r)).toMatchObject({ verdict: "released" });
    await newEpoch(r);
    const waits: number[] = [];
    r.deps.wait = (ms) => {
      waits.push(ms);
      return Promise.resolve();
    };
    return { r, waits };
  }

  it("sends the same start again after the wait, under a channel message signed anew; the run ends once", async () => {
    const { r, waits } = await waiting();
    const start = busyOnce(r, RESEAL_START_PATH);
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 1 });
    expect(waits).toEqual([BUSY_WAIT_MS]);
    expect(start.bodies).toHaveLength(2);
    expect(start.bodies[1]).toEqual(start.bodies[0]);
    expect(db(r).prepare("SELECT count FROM sealed_reseal_run_end").all()).toEqual([{ count: 1 }]);
  });

  it("sends the same end again after the wait; the host stores one end", async () => {
    const { r, waits } = await waiting();
    const end = busyOnce(r, RESEAL_END_PATH);
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 1 });
    expect(waits).toEqual([BUSY_WAIT_MS]);
    expect(end.bodies).toHaveLength(2);
    expect(db(r).prepare("SELECT count FROM sealed_reseal_run_end").all()).toEqual([{ count: 1 }]);
  });

  it("sends the same skip again after the wait; the blob counts as skipped once", async () => {
    const r = await rig();
    await newEpoch(r);
    const envelope = sealEnvelope({ v: 1, scope: "beta", sid: r.f.sid, version: 1, kind: "note-id", subject: { type: "entity", ref: `entity/${r.f.entity}` }, form: "value", value: "ERFUNDENER-FREMDWERT-3318" });
    rewriting(r, r.f.sid, carrying(await encryptToRecipients(envelope, [ownRecipient()])));
    const waits: number[] = [];
    r.deps.wait = (ms) => {
      waits.push(ms);
      return Promise.resolve();
    };
    const blob = busyOnce(r, RESEAL_BLOB_PATH);
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 0, skipped: [{ sid: r.f.sid, n: 1, code: "sealed-release-envelope" }] });
    expect(waits).toEqual([BUSY_WAIT_MS]);
    expect(blob.bodies).toHaveLength(2);
    expect(blob.bodies[1]).toEqual(blob.bodies[0]);
  });

  it("asks the gate again after the wait when its request met busy, before the run and before an item", async () => {
    const { r, waits } = await waiting();
    const answers: ("ok" | "busy")[] = ["busy", "ok", "busy", "ok"];
    r.deps.gate = () => Promise.resolve(answers.shift() ?? "ok");
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "ended", resealed: 1 });
    expect(waits).toEqual([BUSY_WAIT_MS, BUSY_WAIT_MS]);
    expect(answers).toEqual([]);
  });

  it("the run's end while the gate waits halts the run with ended, nothing sent after it", async () => {
    const { r } = await waiting();
    const end = new AbortController();
    r.deps.signal = end.signal;
    const answers: ("ok" | "busy")[] = ["ok", "busy"];
    r.deps.gate = () => Promise.resolve(answers.shift() ?? "ok");
    r.deps.wait = () => {
      end.abort();
      return Promise.resolve();
    };
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "halted", reason: "ended", resealed: 0 });
    expect(current(r, r.f.sid).gen).toBe(1);
  });

  it("an item whose gate met busy waits outside the decisions' turn: a hello's head is read and a release decided meanwhile", async () => {
    const { r } = await waiting();
    let entered!: () => void;
    const inWait = new Promise<void>((done) => (entered = done));
    let goOn!: () => void;
    const released = new Promise<void>((done) => (goOn = done));
    r.deps.wait = async () => {
      entered();
      await released;
    };
    const answers: ("ok" | "busy")[] = ["ok", "busy"];
    r.deps.gate = () => Promise.resolve(answers.shift() ?? "ok");
    const running = resealScope(r.deps, "acme");
    await inWait;
    const head = await Promise.race([r.h.decisions.head().then(() => "read"), new Promise<string>((done) => setTimeout(() => {
          done("held");
        }, 2_000))]);
    expect(head).toBe("read");
    expect(await releaseOnce(r)).toMatchObject({ verdict: "released", handed: VALUE });
    goOn();
    expect(await running).toMatchObject({ verdict: "ended", resealed: 1 });
  });

  it("the item's new turn asks the gate again: refused there halts with integrity, nothing re-sealed (R3)", async () => {
    const { r, waits } = await waiting();
    const answers: ("ok" | "busy" | "refused")[] = ["ok", "busy", "ok", "refused"];
    r.deps.gate = () => Promise.resolve(answers.shift() ?? "ok");
    expect(await resealScope(r.deps, "acme")).toMatchObject({ verdict: "halted", reason: "integrity", resealed: 0 });
    expect(waits).toEqual([BUSY_WAIT_MS]);
    expect(answers).toEqual([]);
    expect(current(r, r.f.sid).gen).toBe(1);
  });

  it("a skip answered busy waits outside the decisions' turn: a hello's head is read meanwhile (R3)", async () => {
    const r = await rig();
    await newEpoch(r);
    const envelope = sealEnvelope({ v: 1, scope: "beta", sid: r.f.sid, version: 1, kind: "note-id", subject: { type: "entity", ref: `entity/${r.f.entity}` }, form: "value", value: "ERFUNDENER-FREMDWERT-5172" });
    rewriting(r, r.f.sid, carrying(await encryptToRecipients(envelope, [ownRecipient()])));
    let entered!: () => void;
    const inWait = new Promise<void>((done) => (entered = done));
    let goOn!: () => void;
    const released = new Promise<void>((done) => (goOn = done));
    r.deps.wait = async () => {
      entered();
      await released;
    };
    busyOnce(r, RESEAL_BLOB_PATH);
    const running = resealScope(r.deps, "acme");
    await inWait;
    const head = await Promise.race([r.h.decisions.head().then(() => "read"), new Promise<string>((done) => setTimeout(() => {
          done("held");
        }, 2_000))]);
    expect(head).toBe("read");
    goOn();
    expect(await running).toMatchObject({ verdict: "ended", resealed: 0, skipped: [{ sid: r.f.sid, n: 1, code: "sealed-release-envelope" }] });
  });
});
