import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { DecryptPort } from "../../src/holder/decrypt.js";
import { applyChains, type ChannelEpoch } from "../../src/holder/pins.js";
import { BoundedOnce, releaseEvents } from "../../src/holder/events.js";
import { DENIED_LINES_PER_OP, HOLDER_DENIED_LINES_PER_OP, HOLDER_POT_SUPPRESSED, POT_LINES_PER_OP, ReleaseDecisions, suppressedCode, type DecisionDeps } from "../../src/holder/release.js";
import { HeldRevocations, verifyBySshKeygen } from "../../src/holder/revocations.js";
import { openState, type OpenedState, type SignedLine } from "../../src/holder/state.js";
import { addStop } from "../../src/holder/stop.js";
import { encryptToRecipients, generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { RESEAL_MAP, sha256Hex, type ReleaseTask } from "../../src/sealed/channel.js";
import { sealEnvelope, type EnvelopeContent } from "../../src/sealed/envelope.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { chainKeys, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { NOW, revocation, signed, stateInput } from "./direct-fixtures.js";
import { x25519Decrypter } from "./x25519-decrypt.js";

// The content checks, the journal line and the decryption of a release on the always-on holder (architecture.md §16.14
// 4i, §16.18 4i-3) with the X25519 adapter: blobs as `sealed create` makes them, invented signers, subjects, labels and
// values only.

const CLOCK = new Date(NOW.getTime() + 10 * 60_000);
const CREATED = new Date(NOW.getTime() + 6 * 60_000).toISOString();
const CONFIRMED = new Date(NOW.getTime() - 60 * 60_000).toISOString();
const DAY = 24 * 60 * 60_000;
const VALUE = "ERFUNDEN-0042-WERT";
const LABEL = "Erika Beispiel";
const ENTITY = { type: "entity", ref: "entity/acme-e0001" } as const;
const FLOORS = { "tax-id": "strict" } as const;
const OP = "op-aaaaaaaaaaa1";

let keys: ChainKeys;
let own: KeyIdentity;
let signing: SshTestKey;
let holder: string;
let ids = 0;
const releaseId = (): string => `rel-c${String((ids += 1)).padStart(11, "0")}`;

beforeAll(async () => {
  own = await generateKey();
  signing = sshKey("ed25519");
  const base = await chainKeys();
  keys = { ...base, alwaysOn: recipientEntry("always-on", own.recipient, signing.publicKey) };
  holder = keys.alwaysOn.holder;
});

function epochOf(set: RecipientSet, signer: SshTestKey, confirmed: boolean): ChannelEpoch {
  const signedSet = signStatement(signer, "groundnote-sealed-set", set);
  const confirmations = [];
  if (confirmed) {
    const confirm = { v: 1, instance: "inst-a", scope: "acme", tier: set.tier, epoch: set.epoch, set_sha256: epochSha256(canonicalJson(set)), holder: keys.interactive.holder, at: "2026-11-10T10:00:00Z" };
    const pin = signStatement(keys.interactiveKey, "groundnote-sealed-pin", confirm);
    confirmations.push({ holder: keys.interactive.holder, statement: Buffer.from(pin.bytes).toString("utf8"), signature: pin.signature, received_at: "2026-11-10T10:01:00Z" });
  }
  return { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signedSet.bytes).toString("utf8"), signature: signedSet.signature, received_at: "2026-11-10T10:01:00Z", voided_by: null, confirmations };
}

const chain = (): ChannelEpoch[] => [epochOf(strictSet(keys, 1, FLOORS), keys.online, false), epochOf(standardSet(keys, 1, 1), keys.online, true)];

interface Rig {
  state: OpenedState;
  held: HeldRevocations;
  deps: DecisionDeps;
  decrypt: DecryptPort & { calls: number };
  decisions: ReleaseDecisions;
  close(): Promise<void>;
}

async function rig(over: Partial<DecisionDeps> = {}): Promise<Rig> {
  const dir = join(tempDir("holder-release-content-"), "state");
  const state = openState(stateInput({ dir, holder }));
  const report = await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder, state, answer: { scopes: [{ scope: "acme", epochs: chain() }] }, firstUse: { scope: "acme", compare: () => undefined } });
  expect(report.pinned.map((pin) => `${pin.tier} ${String(pin.epoch)}`)).toEqual(["strict 1", "standard 1"]);
  await state.setState({ ...state.current(), fresh: false });
  const held = new HeldRevocations(state);
  const decrypt = x25519Decrypter(own);
  const deps: DecisionDeps = {
    instance: "inst-a",
    keygen: KEYGEN,
    state,
    held,
    caps: { entry: 10, scope: 100 },
    endpoints: [{ id: "tax-office", url: "https://127.0.0.1/inbox", spki_sha256: "a".repeat(64) }],
    verifyRevocation: verifyBySshKeygen,
    listed: () => Promise.resolve(true),
    gate: () => Promise.resolve("ok"),
    now: () => CLOCK,
    decrypt,
    ...over,
  };
  return {
    state,
    held,
    deps,
    decrypt,
    decisions: new ReleaseDecisions(deps),
    close: async () => {
      await state.writer.run(() => undefined);
      state.release();
    },
  };
}

function operation(over: Record<string, unknown> = {}): SignedLine {
  return signed(keys.online, "groundnote-sealed-op", {
    v: 1,
    instance: "inst-a",
    scope: "acme",
    op: OP,
    purpose: { code: "tax-filing", note: "Erfundener Zweck" },
    refs: [
      { ref: "groundnote:sealed/acme/s0001@1", kind: "id-card-no", subject: ENTITY, subject_label: LABEL },
      { ref: "groundnote:sealed/acme/s0002", kind: "id-card-no", subject: ENTITY, subject_label: LABEL },
      { ref: "groundnote:sealed/acme/s0003@1", kind: "tax-id", subject: ENTITY, subject_label: LABEL },
    ],
    requesters: ["service:3"],
    sinks: ["endpoint:tax-office"],
    max_releases: 50,
    not_after: new Date(CLOCK.getTime() + DAY).toISOString(),
    created_at: CREATED,
    ...over,
  });
}

interface Sealed {
  sid: string;
  n: number;
  blob: Buffer;
  sha: string;
}

async function seal(sid = "s0001", n = 1, envelope: Record<string, unknown> = {}): Promise<Sealed> {
  const { value, ...rest } = { v: 1, scope: "acme", sid, version: n, kind: "id-card-no", form: "value", subject: ENTITY, value: VALUE, ...envelope };
  const plain = sealEnvelope({ ...rest, value } as EnvelopeContent);
  const blob = await encryptToRecipients(plain, standardSet(keys, 1, 1).recipients.map((recipient) => recipient.recipient));
  return { sid, n, blob, sha: sha256Hex(blob) };
}

function confirmation(s: Sealed, over: Record<string, unknown> = {}, signer = keys.online): SignedLine {
  return signed(signer, "groundnote-sealed-confirm", { v: 1, instance: "inst-a", scope: "acme", sid: s.sid, n: s.n, blob_sha256: s.sha, subject: ENTITY, subject_label: LABEL, at: CONFIRMED, ...over });
}

function dates(s: Sealed, over: Record<string, unknown> = {}): SignedLine {
  return signed(keys.online, "groundnote-sealed-dates", { v: 1, instance: "inst-a", scope: "acme", sid: s.sid, n: s.n, blob_sha256: s.sha, strict_epoch: 1, valid_until: "2030-01-31", document_date: null, at: CONFIRMED, ...over });
}

function task(s: Sealed, over: Partial<ReleaseTask> = {}): ReleaseTask {
  const ref = `groundnote:sealed/acme/${s.sid}@${String(s.n)}`;
  return {
    scope: "acme",
    release_id: releaseId(),
    asked: ref,
    ref,
    n: s.n,
    op: OP,
    sink: "endpoint:tax-office",
    requester: { grant: "service:3", asserted_by: "host" },
    requested_at: CLOCK.toISOString(),
    expires_at: new Date(CLOCK.getTime() + 5 * 60_000).toISOString(),
    tier: "standard",
    epoch: 1,
    blob_sha256: s.sha,
    blob: s.blob.toString("base64"),
    operation: operation(),
    revocations: [],
    confirmation: confirmation(s),
    valid_until: null,
    document_date: null,
    dates: null,
    maps: [],
    ...over,
  };
}

/** The outcome of 4i-4b is not this file's subject (`outcomes.test.ts`). */
const noOutcome = (): Promise<void> => Promise.resolve();

/** Releases `t` and answers the verdict, the code and the alarm; the value handed over as text, for the tests only. */
async function release(r: Rig, t: ReleaseTask): Promise<{ verdict: string; reason?: string; code?: string; alarm?: string | null; handed?: string }> {
  return r.decisions.release(t, (value) => Promise.resolve(value.toString("utf8")), noOutcome);
}

const journalLines = (r: Rig): Record<string, unknown>[] =>
  readFileSync(join(r.state.dir, "journal.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("a release (16.18 4i-3)", () => {
  it("releases a confirmed value: state changes and the release line with the sid of task.ref are synced before the decryption", async () => {
    const r = await rig();
    const s = await seal();
    const t = task(s, { asked: "groundnote:sealed/acme/s0001" });
    let journaledFirst = false;
    r.deps.decrypt = (blob, size, signal) => {
      journaledFirst = r.state.journal().has(t.release_id) && r.state.hashPins().length === 1;
      return r.decrypt(blob, size, signal);
    };
    expect(await release(r, t)).toEqual({ verdict: "released", handed: VALUE });
    expect(journaledFirst).toBe(true);
    const line = journalLines(r).at(-1);
    expect(line).toMatchObject({ kind: "release", release_id: t.release_id, op: OP, scope: "acme", sid: "s0001", n: 1, blob_sha256: s.sha });
    expect(r.state.journal().releaseCount({ scope: "acme", sid: "s0001" })).toBe(1);
    expect(r.state.hashPins()).toEqual([{ scope: "acme", sid: "s0001", n: 1, sha256: s.sha }]);
    expect(r.state.highestN()).toEqual([{ scope: "acme", sid: "s0001", n: 1 }]);
    expect(r.state.confirmAt()).toEqual([{ scope: "acme", sid: "s0001", n: 1, at: CONFIRMED }]);
    await r.close();
  });

  it("the line and the cap per entry take the sid of task.ref, never that of asked (R1 of the 4i-3 review)", async () => {
    const r = await rig({ caps: { entry: 1, scope: 100 } });
    const s = await seal();
    const first = task(s, { asked: "groundnote:sealed/acme/s0002" });
    expect(await release(r, first)).toMatchObject({ verdict: "released" });
    expect(journalLines(r).at(-1)).toMatchObject({ kind: "release", release_id: first.release_id, sid: "s0001" });
    expect(r.state.journal().releaseCount({ scope: "acme", sid: "s0001" })).toBe(1);
    expect(r.state.journal().releaseCount({ scope: "acme", sid: "s0002" })).toBe(0);
    expect(await release(r, task(s, { asked: "groundnote:sealed/acme/s0002" }))).toMatchObject({ verdict: "denied", reason: "cap", code: "sealed-release-cap-entry" });
    await r.close();
  });

  it("every buffer is zeroed also when the envelope fails and when handOver throws (S4 of the 4i-3 security review)", async () => {
    const plains: Buffer[] = [];
    const base = x25519Decrypter(own);
    const r = await rig({
      decrypt: async (blob, size, signal) => {
        const result = await base(blob, size, signal);
        if (result.ok) plains.push(result.plain);
        return result;
      },
    });
    expect(await release(r, task(await seal("s0001", 1, { kind: "tax-id" })))).toMatchObject({ code: "sealed-release-envelope" });
    let handed: Buffer | undefined;
    const thrown = r.decisions.release(task(await seal("s0002", 1), { asked: "groundnote:sealed/acme/s0002" }), (value) => {
      handed = value;
      return Promise.reject(new Error("the sink failed, invented"));
    }, noOutcome);
    await expect(thrown).rejects.toThrow("the sink failed, invented");
    expect(plains).toHaveLength(2);
    for (const plain of plains) expect(plain.every((byte) => byte === 0)).toBe(true);
    expect(handed?.length).toBeGreaterThan(0);
    expect(handed?.every((byte) => byte === 0)).toBe(true);
    await r.close();
  });

  it("zeroes the value when its outcome cannot be recorded, so it reaches nobody (R3 of the 4i-4b review)", async () => {
    const r = await rig();
    const s = await seal();
    const values: Buffer[] = [];
    const original = Buffer.from.bind(Buffer);
    // The value leaves the envelope as `Buffer.from(value, "utf8")`; the buffers made from the invented value are kept.
    const made = (...args: unknown[]): Buffer => {
      const result: unknown = Reflect.apply(original, undefined, args);
      if (!(result instanceof Buffer)) throw new Error("Buffer.from gave no buffer");
      if (args[0] === VALUE) values.push(result);
      return result;
    };
    const spy = vi.spyOn(Buffer, "from").mockImplementation(made as typeof Buffer.from);
    let handed = false;
    try {
      const thrown = r.decisions.release(
        task(s),
        () => {
          handed = true;
          return Promise.resolve();
        },
        () => Promise.reject(new Error("the outcome failed, invented")),
      );
      await expect(thrown).rejects.toThrow("the outcome failed, invented");
    } finally {
      spy.mockRestore();
    }
    expect(handed).toBe(false);
    expect(values).toHaveLength(1);
    expect(values[0]?.length).toBe(Buffer.byteLength(VALUE));
    expect(values[0]?.every((byte) => byte === 0)).toBe(true);
    await r.close();
  });

  it("the same release id again is replay and never decrypted twice, also where only the journal line's append sees it (condition of 4i-1)", async () => {
    const r = await rig();
    const t = task(await seal());
    expect(await release(r, t)).toMatchObject({ verdict: "released" });
    expect(await release(r, { ...t })).toMatchObject({ verdict: "denied", reason: "replay", code: "sealed-release-replay" });
    const blind = await rig();
    const real = blind.state.journal();
    blind.deps.state = { ...blind.state, journal: () => ({ has: () => false, releaseCount: (filter) => real.releaseCount(filter), deniedCount: (filter) => real.deniedCount(filter), head: () => real.head() }) };
    const twice = task(await seal());
    expect(await release(blind, twice)).toMatchObject({ verdict: "released" });
    expect(await release(blind, { ...twice })).toMatchObject({ verdict: "denied", reason: "replay", code: "sealed-release-replay" });
    expect(blind.decrypt.calls).toBe(1);
    expect(journalLines(blind)).toHaveLength(1);
    await r.close();
    await blind.close();
  });

  it("the journal line stands when the decryption fails, and an envelope of another kind is envelope-mismatch after it", async () => {
    const r = await rig({ decrypt: () => Promise.resolve({ ok: false, code: "sealed-blob-unwrap" }) });
    const t = task(await seal());
    expect(await release(r, t)).toMatchObject({ verdict: "denied", reason: "blob-mismatch", code: "sealed-blob-unwrap", alarm: "sealed-blob-unwrap" });
    expect(journalLines(r)).toEqual([expect.objectContaining({ kind: "release", release_id: t.release_id })]);
    expect(await release(r, { ...t })).toMatchObject({ reason: "replay" });
    await r.close();
    const e = await rig();
    const other = task(await seal("s0001", 1, { kind: "tax-id" }));
    expect(await release(e, other)).toMatchObject({ verdict: "denied", reason: "envelope-mismatch", code: "sealed-release-envelope", alarm: "envelope-mismatch" });
    expect(journalLines(e)).toEqual([expect.objectContaining({ kind: "release", release_id: other.release_id })]);
    await e.close();
  });
});

describe("the confirmation (16.8, 16.6)", () => {
  it("no confirmation, another signer, another blob, another label and at + 5 min + 1 ms are refused before the line; at + 5 min passes", async () => {
    const r = await rig();
    const s = await seal();
    const cases: [ReleaseTask, string, string][] = [
      [task(s, { confirmation: null }), "unconfirmed", "sealed-release-unconfirmed"],
      [task(s, { confirmation: confirmation(s, {}, sshKey("ecdsa")) }), "unconfirmed", "sealed-release-unconfirmed"],
      [task(s, { confirmation: confirmation(s, { blob_sha256: "c".repeat(64) }) }), "unconfirmed", "sealed-release-unconfirmed"],
      [task(s, { confirmation: confirmation(s, { subject_label: "Erika Muster" }) }), "label-mismatch", "sealed-release-label"],
      [task(s, { confirmation: confirmation(s, { subject: { type: "entity", ref: "entity/acme-e0002" } }) }), "unconfirmed", "sealed-release-confirm-subject"],
      [task(s, { confirmation: confirmation(s, { at: new Date(CLOCK.getTime() + 5 * 60_000 + 1).toISOString() }) }), "unconfirmed", "sealed-release-confirm-future"],
    ];
    for (const [t, reason, code] of cases) {
      expect(await release(r, t)).toMatchObject({ verdict: "denied", reason, code });
      expect(journalLines(r).at(-1)).toMatchObject({ kind: "denied", release_id: t.release_id, code });
    }
    expect(r.decrypt.calls).toBe(0);
    expect(r.state.journal().releaseCount({ op: OP })).toBe(0);
    expect(await release(r, task(s, { confirmation: confirmation(s, { at: new Date(CLOCK.getTime() + 5 * 60_000).toISOString() }) }))).toMatchObject({ verdict: "released" });
    await r.close();
  });

  it("an ssh-keygen that cannot start for the confirmation is a denial without a verdict, never an exception (S3 of the 4i-3 security review)", async () => {
    const r = await rig();
    const s = await seal();
    // One signed operation for both, so the second finds it kept and only its new confirmation needs `ssh-keygen`.
    const op = operation();
    expect(await release(r, task(s, { operation: op }))).toMatchObject({ verdict: "released" });
    r.deps.keygen = join(tempDir("holder-release-nokeygen-"), "ssh-keygen-missing");
    const fresh = task(s, { operation: op, confirmation: confirmation(s, { at: new Date(Date.parse(CONFIRMED) + 1).toISOString() }) });
    expect(await release(r, fresh)).toMatchObject({ verdict: "denied", reason: "unconfirmed", code: "sealed-release-confirm-unverified" });
    expect(r.decrypt.calls).toBe(1);
    await r.close();
  });

  it("a confirmation older than the greatest at the holder saw is label-mismatch, also after a restart", async () => {
    const r = await rig();
    const s = await seal();
    expect(await release(r, task(s))).toMatchObject({ verdict: "released" });
    const older = task(s, { confirmation: confirmation(s, { at: new Date(Date.parse(CONFIRMED) - 1).toISOString() }) });
    expect(await release(r, older)).toMatchObject({ reason: "label-mismatch", code: "sealed-release-confirm-older" });
    const dir = r.state.dir;
    await r.close();
    const again = openState(stateInput({ dir, holder }));
    expect(again.confirmAt()).toEqual([{ scope: "acme", sid: "s0001", n: 1, at: CONFIRMED }]);
    expect(again.hashPins()).toHaveLength(1);
    again.release();
  });
});

describe("hash pin, rollback and the blob (16.6)", () => {
  it("another hash for a pinned version and a lower n for an unversioned ref are blob-mismatch, the first with its alarm", async () => {
    const r = await rig();
    expect(await release(r, task(await seal()))).toMatchObject({ verdict: "released" });
    const other = await seal();
    expect(await release(r, task(other))).toMatchObject({ verdict: "denied", reason: "blob-mismatch", code: "sealed-release-hash-pin", alarm: "sealed-release-hash-pin" });
    const second = await seal("s0002", 2);
    expect(await release(r, task(second, { asked: "groundnote:sealed/acme/s0002" }))).toMatchObject({ verdict: "released" });
    const first = await seal("s0002", 1);
    expect(await release(r, task(first, { asked: "groundnote:sealed/acme/s0002" }))).toMatchObject({ reason: "blob-mismatch", code: "sealed-release-rollback", alarm: null });
    expect(r.decrypt.calls).toBe(2);
    await r.close();
  });

  it("a ref signed with @1 stays releasable under a highest n of 2: the rollback rule binds only an unversioned ref (R3 of the 4i-3 review)", async () => {
    const r = await rig();
    const refs = [
      { ref: "groundnote:sealed/acme/s0002", kind: "id-card-no", subject: ENTITY, subject_label: LABEL },
      { ref: "groundnote:sealed/acme/s0002@1", kind: "id-card-no", subject: ENTITY, subject_label: LABEL },
    ];
    const op = operation({ refs });
    expect(await release(r, task(await seal("s0002", 2), { asked: "groundnote:sealed/acme/s0002", operation: op }))).toMatchObject({ verdict: "released" });
    expect(r.state.highestN()).toEqual([{ scope: "acme", sid: "s0002", n: 2 }]);
    expect(await release(r, task(await seal("s0002", 1), { operation: op }))).toMatchObject({ verdict: "released" });
    await r.close();
  });

  it("blob bytes of another hash, a blob of a set the holder has not pinned and a blob out of structure are refused before the line", async () => {
    const r = await rig();
    const s = await seal();
    const swapped = await seal();
    expect(await release(r, task(s, { blob: swapped.blob.toString("base64") }))).toMatchObject({ reason: "blob-mismatch", code: "sealed-blob-mismatch", alarm: "sealed-blob-mismatch" });
    expect(await release(r, task(s, { epoch: 2 }))).toMatchObject({ reason: "blob-mismatch", code: "sealed-release-set-unpinned", alarm: null });
    const junk = Buffer.from("kein age-Format, erfunden");
    const broken = { sid: "s0001", n: 1, blob: junk, sha: sha256Hex(junk) };
    expect(await release(r, task(broken))).toMatchObject({ reason: "blob-mismatch", code: "sealed-blob-structure", alarm: "sealed-blob-structure" });
    expect(r.decrypt.calls).toBe(0);
    await r.close();
  });
});

/** A `SealedResealMap` of `from` to `to`, signed by the always-on holder's `signing_key` unless `signer` is given. */
function resealMap(from: Sealed, to: Sealed, over: Record<string, unknown> = {}, signer: SshTestKey = signing): SignedLine {
  return signed(signer, RESEAL_MAP, { v: 1, instance: "inst-a", scope: "acme", holder, run: "rs-abcdef123456", sid: from.sid, n: from.n, old_sha256: from.sha, new_sha256: to.sha, at: CONFIRMED, ...over });
}

describe("re-sealed versions: the chain of maps (16.19 4j-2)", () => {
  it("a confirmation carries over only through the map: released through it, unconfirmed without it", async () => {
    const r = await rig();
    const first = await seal();
    const second = await seal();
    expect(await release(r, task(second, { confirmation: confirmation(first), maps: [] }))).toMatchObject({ verdict: "denied", reason: "unconfirmed", code: "sealed-release-unconfirmed" });
    expect(await release(r, task(second, { confirmation: confirmation(first), maps: [resealMap(first, second)] }))).toEqual({ verdict: "released", handed: VALUE });
    await r.close();
  });

  it("a missing, foreign or auth_key-signed map is the alarm, before the line and without a decryption", async () => {
    const r = await rig();
    const first = await seal();
    const second = await seal();
    const third = await seal();
    const cases: [string, SignedLine[]][] = [
      ["missing", [resealMap(first, second)]],
      ["foreign version", [resealMap(first, third, { sid: "s0002" })]],
      ["foreign holder", [resealMap(first, third, { holder: keys.interactive.holder }, keys.interactiveKey)]],
      ["auth_key", [resealMap(first, third, {}, sshKey("ed25519"))]],
    ];
    for (const [name, maps] of cases) {
      expect(await release(r, task(third, { confirmation: confirmation(first), maps })), name).toMatchObject({ verdict: "denied", reason: "blob-mismatch", code: "sealed-release-hash-pin", alarm: "sealed-release-hash-pin" });
    }
    expect(r.decrypt.calls).toBe(0);
    expect(r.state.hashPins()).toEqual([]);
    await r.close();
  });

  it("the hash pin follows the map to the served hash in the release's commit; generation 1 served after it is denied, its alarm once per operation", async () => {
    const r = await rig();
    const first = await seal();
    const second = await seal();
    expect(await release(r, task(first))).toMatchObject({ verdict: "released" });
    expect(r.state.hashPins()).toEqual([{ scope: "acme", sid: "s0001", n: 1, sha256: first.sha }]);
    expect(await release(r, task(second, { confirmation: confirmation(first), maps: [resealMap(first, second)] }))).toMatchObject({ verdict: "released" });
    expect(r.state.hashPins()).toEqual([{ scope: "acme", sid: "s0001", n: 1, sha256: second.sha }]);
    const once = new BoundedOnce();
    const alarms: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      const older = task(first);
      const denied = await r.decisions.release(older, (value) => Promise.resolve(value.toString("utf8")), noOutcome);
      expect(denied).toMatchObject({ verdict: "denied", reason: "blob-mismatch", code: "sealed-release-hash-pin", alarm: "sealed-release-hash-pin" });
      if (denied.verdict !== "denied") throw new Error("a denial was expected");
      alarms.push(...releaseEvents(older, { sink: "endpoint", result: denied }, once).filter((event) => event.code === "sealed-release-hash-pin"));
    }
    expect(alarms).toHaveLength(1);
    expect(r.state.hashPins()).toEqual([{ scope: "acme", sid: "s0001", n: 1, sha256: second.sha }]);
    await r.close();
  });

  it("the date pin takes the statement's hash through the chain: generation 2 with the statement of generation 1 is released", async () => {
    const r = await rig();
    const first = await seal();
    const second = await seal();
    const statement = dates(first);
    expect(await release(r, task(first, { dates: statement, valid_until: "2030-01-31" }))).toMatchObject({ verdict: "released" });
    const through = task(second, { confirmation: confirmation(first), dates: statement, valid_until: "2030-01-31", maps: [resealMap(first, second)] });
    expect(await release(r, through)).toMatchObject({ verdict: "released" });
    await r.close();
    // A statement naming a hash off the chain names another blob than the version's: the mismatch with its alarm.
    const fresh = await rig();
    const third = await seal();
    const off = task(second, { confirmation: confirmation(first), dates: dates(third), valid_until: "2030-01-31", maps: [resealMap(first, second)] });
    expect(await release(fresh, off)).toMatchObject({ verdict: "denied", reason: "envelope-mismatch", code: "sealed-dates-mismatch", alarm: "sealed-dates-mismatch" });
    expect(fresh.decrypt.calls).toBe(0);
    await fresh.close();
  });
});

describe("the date pin (4e-1b, S11)", () => {
  it("an unpinned version with a valid statement is released and pinned; then its pin binds every later request", async () => {
    const r = await rig();
    const s = await seal();
    const statement = dates(s);
    expect(await release(r, task(s, { dates: statement, valid_until: "2030-01-31" }))).toMatchObject({ verdict: "released" });
    expect(r.state.datePins()).toEqual([expect.objectContaining({ scope: "acme", sid: "s0001", n: 1 })]);
    const calls = r.decrypt.calls;
    const pinCases: Partial<ReleaseTask>[] = [
      { dates: null, valid_until: "2030-01-31" },
      { dates: dates(s, { at: "2026-11-17T08:00:00.000Z" }), valid_until: "2030-01-31" },
      { dates: statement, valid_until: "2031-01-31" },
      // S11: another statement naming an epoch above the pin is the mismatch, not pin-behind.
      { dates: dates(s, { strict_epoch: 2 }), valid_until: "2030-01-31" },
    ];
    for (const over of pinCases) expect(await release(r, task(s, over))).toMatchObject({ verdict: "denied", reason: "envelope-mismatch", code: "sealed-dates-mismatch", alarm: "sealed-dates-mismatch" });
    expect(r.decrypt.calls).toBe(calls);
    expect(r.state.journal().releaseCount({ op: OP })).toBe(1);
    // The pin holds the hash of the statement's signed bytes, so the same statement passes again (R2 of the 4i-3 review).
    expect(r.state.datePins()[0]?.sha256).toBe(sha256Hex(Buffer.from(statement.statement, "utf8")));
    expect(await release(r, task(s, { dates: statement, valid_until: "2030-01-31" }))).toMatchObject({ verdict: "released" });
    await r.close();
  });

  it("an unpinned version with a broken statement is refused with the alarm, before the line and without a decryption", async () => {
    const r = await rig();
    const s = await seal();
    const forged = { ...dates(s), signature: dates(s, { at: "2026-11-17T08:00:00.000Z" }).signature };
    expect(await release(r, task(s, { dates: forged, valid_until: "2030-01-31" }))).toMatchObject({ reason: "envelope-mismatch", code: "sealed-dates-mismatch", alarm: "sealed-dates-mismatch" });
    expect(await release(r, task(s, { dates: dates(s), valid_until: "2030-02-01" }))).toMatchObject({ code: "sealed-dates-mismatch" });
    expect(r.decrypt.calls).toBe(0);
    expect(r.state.datePins()).toEqual([]);
    await r.close();
  });

  it("a statement above the newest strict pin is denied with its alarm, spends neither count nor cap, and passes once the pin moved", async () => {
    const r = await rig({ caps: { entry: 1, scope: 1 } });
    const s = await seal();
    const ahead = dates(s, { strict_epoch: 2 });
    expect(await release(r, task(s, { dates: ahead, valid_until: "2030-01-31" }))).toMatchObject({ reason: "envelope-mismatch", code: "sealed-dates-pin-behind", alarm: "sealed-dates-pin-behind" });
    expect(r.decrypt.calls).toBe(0);
    expect(r.state.journal().releaseCount({ op: OP })).toBe(0);
    const report = await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder, state: r.state, answer: { scopes: [{ scope: "acme", epochs: [...chain(), epochOf(strictSet(keys, 2, FLOORS), keys.recovery, false)] }] } });
    expect(report.pinned.map((pin) => `${pin.tier} ${String(pin.epoch)}`)).toEqual(["strict 2"]);
    expect(await release(r, task(s, { dates: ahead, valid_until: "2030-01-31" }))).toMatchObject({ verdict: "released" });
    await r.close();
  });

  it("another statement verify pins between the date step and the line's turn denies the release there, journaled with its alarm, nothing written (w10)", async () => {
    for (const given of ["statement", "none"] as const) {
      const r = await rig();
      const s = await seal();
      // What `verify` (4e-2) pins through the state's writer outside the decisions' queue: another valid statement.
      const other = dates(s, { at: "2026-11-17T08:00:00.000Z" });
      r.deps.state = {
        ...r.state,
        commitRelease: (commit, guard) => {
          void r.state.pinDates({ scope: "acme", sid: s.sid, n: s.n, sha256: sha256Hex(Buffer.from(other.statement, "utf8")) });
          return r.state.commitRelease(commit, guard);
        },
      };
      const t = task(s, { dates: given === "statement" ? dates(s) : null, valid_until: "2030-01-31" });
      expect(await release(r, t), given).toMatchObject({ verdict: "denied", reason: "envelope-mismatch", code: "sealed-dates-mismatch", alarm: "sealed-dates-mismatch" });
      expect(journalLines(r)).toEqual([expect.objectContaining({ kind: "denied", release_id: t.release_id, code: "sealed-dates-mismatch" })]);
      expect(r.state.datePins().map((pin) => pin.sha256)).toEqual([sha256Hex(Buffer.from(other.statement, "utf8"))]);
      expect(r.state.hashPins()).toEqual([]);
      expect(r.state.highestN()).toEqual([]);
      expect(r.decrypt.calls).toBe(0);
      await r.close();
    }
  });
});

describe("revocations and stop read again before the journal line (T3, condition from the 4i-2 review)", () => {
  it("a request past expires_at at its journal line is host-caused: its code's lines, one summary line, then none (#417, R6)", async () => {
    const r = await rig();
    let clock = CLOCK;
    r.deps.now = () => clock;
    r.deps.state = {
      ...r.state,
      commitRelease: (commit, guard) => {
        // The gate's request waited for the holder's one place past the request's `expires_at`.
        clock = new Date(CLOCK.getTime() + 10 * 60_000);
        return r.state.commitRelease(commit, guard);
      },
    };
    const sealed = await seal();
    const tasks = Array.from({ length: DENIED_LINES_PER_OP + 2 }, () => task(sealed));
    for (const t of tasks) {
      clock = CLOCK;
      expect(await release(r, t)).toMatchObject({ verdict: "denied", reason: "operation", code: "sealed-release-expired" });
    }
    const journal = r.state.journal();
    const op = tasks[0]?.op ?? "";
    expect(journal.deniedCount({ op, codes: new Set(["sealed-release-expired"]) })).toBe(DENIED_LINES_PER_OP);
    expect(journal.deniedCount({ op, codes: new Set([suppressedCode("sealed-release-expired")]) })).toBe(1);
    expect(journal.releaseCount({ op })).toBe(0);
  });
  it("a stop set and a lock held while the release waits for its line deny it, journaled with their code, nothing written and nothing decrypted", async () => {
    const r = await rig();
    r.deps.state = {
      ...r.state,
      commitRelease: (commit, guard) => {
        // A second process sets the stop after the content checks, before the line's turn of the writer.
        addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
        return r.state.commitRelease(commit, guard);
      },
    };
    const stopped = task(await seal());
    expect(await release(r, stopped)).toMatchObject({ verdict: "denied", reason: "stopped", code: "sealed-holder-stop" });
    expect(journalLines(r)).toEqual([expect.objectContaining({ kind: "denied", release_id: stopped.release_id, code: "sealed-holder-stop" })]);
    const l = await rig();
    l.deps.state = {
      ...l.state,
      commitRelease: (commit, guard) => {
        // Queued in the state's writer before the line's turn, as the direct path holds a receipted revocation.
        void l.held.hold(revocation(keys.online, { action: "lock", target: "s0001", at: "2026-11-17T09:58:00.000Z" }));
        return l.state.commitRelease(commit, guard);
      },
    };
    const locked = task(await seal());
    expect(await release(l, locked)).toMatchObject({ verdict: "denied", reason: "operation", code: "sealed-release-locked" });
    expect(journalLines(l)).toEqual([expect.objectContaining({ kind: "denied", code: "sealed-release-locked" })]);
    expect(l.state.hashPins()).toEqual([]);
    expect(r.decrypt.calls + l.decrypt.calls).toBe(0);
    await r.close();
    await l.close();
  });

  it("an unlock the request carried, read again with a lock held meanwhile, stays locked", async () => {
    const r = await rig();
    const unlock = { ...revocation(keys.online, { action: "unlock", target: "s0001", at: "2026-11-17T09:57:00.000Z" }), received_at: CLOCK.toISOString() };
    r.deps.state = {
      ...r.state,
      commitRelease: (commit, guard) => {
        void r.held.hold(revocation(keys.online, { action: "lock", target: "s0001", at: "2026-11-17T09:58:00.000Z" }));
        return r.state.commitRelease(commit, guard);
      },
    };
    expect(await release(r, task(await seal(), { revocations: [unlock] }))).toMatchObject({ code: "sealed-release-locked" });
    expect(r.decrypt.calls).toBe(0);
    await r.close();
  });
});

describe("cap lines the host steers through released releases (condition 5 of the 4i-2 review)", () => {
  it("a full cap pot made of released releases leaves room for stop, fresh, gate, floor and an alarm of 4i-3", async () => {
    const r = await rig({ caps: { entry: 3, scope: 3 } });
    const s1 = await seal();
    for (let i = 0; i < 3; i += 1) expect(await release(r, task(s1))).toMatchObject({ verdict: "released" });
    for (let i = 0; i < HOLDER_DENIED_LINES_PER_OP + 1; i += 1) expect(await release(r, task(s1))).toMatchObject({ code: "sealed-release-cap-entry" });
    const s2 = await seal("s0002", 1);
    for (let i = 0; i < POT_LINES_PER_OP - HOLDER_DENIED_LINES_PER_OP + 2; i += 1) expect(await release(r, task(s2, { asked: "groundnote:sealed/acme/s0002" }))).toMatchObject({ code: "sealed-release-cap-scope" });
    const journal = r.state.journal();
    const capCodes = new Set(["sealed-release-cap-entry", suppressedCode("sealed-release-cap-entry"), "sealed-release-cap-scope", suppressedCode("sealed-release-cap-scope")]);
    expect(journal.deniedCount({ op: OP, codes: capCodes })).toBe(POT_LINES_PER_OP);
    expect(journal.deniedCount({ op: OP, codes: new Set([HOLDER_POT_SUPPRESSED]) })).toBe(1);
    r.deps.caps.entry = 10;
    r.deps.caps.scope = 100;
    const journaledAs = async (t: ReleaseTask, code: string): Promise<void> => {
      expect(await release(r, t)).toMatchObject({ verdict: "denied", code });
      expect(journal.deniedCount({ op: OP, codes: new Set([code]) })).toBe(1);
    };
    await journaledAs(task(await seal()), "sealed-release-hash-pin");
    await journaledAs(task(await seal("s0003", 1, { kind: "tax-id" })), "sealed-blob-floor");
    r.deps.gate = () => Promise.resolve("refused");
    await journaledAs(task(s1), "sealed-integrity-gate");
    r.deps.gate = () => Promise.resolve("ok");
    await r.state.setState({ ...r.state.current(), fresh: true });
    await journaledAs(task(s1), "sealed-holder-fresh");
    await r.state.setState({ ...r.state.current(), fresh: false });
    addStop(r.state.dir, { reason: "invented", by: "person", now: CLOCK });
    await journaledAs(task(s1), "sealed-holder-stop");
    expect(journal.deniedCount({ op: OP, codes: new Set([HOLDER_POT_SUPPRESSED]) })).toBe(1);
    await r.close();
  });
});

describe("no value outside the sink (16.14 4i)", () => {
  it("the value reaches no log, no file of state_dir and no file of the temp directory, and every buffer is zeroed", async () => {
    const temp = tempDir("holder-release-tmp-");
    const before = process.env.TMPDIR;
    const written: string[] = [];
    const out = process.stdout.write.bind(process.stdout);
    const err = process.stderr.write.bind(process.stderr);
    let plain: Buffer | undefined;
    let handed: Buffer | undefined;
    const base = x25519Decrypter(own);
    const r = await rig({
      decrypt: async (blob, size, signal) => {
        const result = await base(blob, size, signal);
        if (result.ok) plain = result.plain;
        return result;
      },
    });
    process.env.TMPDIR = temp;
    process.stdout.write = (chunk: string | Uint8Array): boolean => (written.push(String(chunk)), true);
    process.stderr.write = (chunk: string | Uint8Array): boolean => (written.push(String(chunk)), true);
    // Vitest takes `console.*` past `process.stdout.write`, so each method is caught on its own.
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(format(...args));
      }),
    );
    try {
      const result = await r.decisions.release(task(await seal()), (value) => {
        handed = value;
        return Promise.resolve(value.toString("utf8") === VALUE);
      }, noOutcome);
      expect(result).toEqual({ verdict: "released", handed: true });
    } finally {
      process.stdout.write = out;
      process.stderr.write = err;
      for (const spy of spies) spy.mockRestore();
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(written.join("")).not.toContain(VALUE);
    for (const file of [...filesUnder(r.state.dir), ...filesUnder(temp)]) expect(readFileSync(file).includes(VALUE)).toBe(false);
    expect(plain?.every((byte) => byte === 0)).toBe(true);
    expect(handed?.every((byte) => byte === 0)).toBe(true);
    await r.close();
  });
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
}
