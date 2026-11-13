import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { BoundedOnce } from "../../src/holder/events.js";
import { applyChains, type ChannelEpoch } from "../../src/holder/pins.js";
import { openState, type OpenedState } from "../../src/holder/state.js";
import { DeferredBlobs, VerifyMemory, verifyRound, verifyTask, type VerifyDeps, type VerifyOutcome } from "../../src/holder/verify.js";
import { encryptToRecipients, generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { parseVerifySkip, sha256Hex, type AttestationBody, type VerifyTask } from "../../src/sealed/channel.js";
import { sealEnvelope, type EnvelopeContent } from "../../src/sealed/envelope.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { chainKeys, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { x25519Decrypter } from "./x25519-decrypt.js";

// Full verification on the always-on holder (architecture.md §16.14 4e-2, 4e-1b) with the X25519 adapter: client blobs
// as `sealed create` makes them (3e), invented holders, keys, subjects and values only.

const NOW = new Date("2026-11-12T10:00:00.000Z");
const UID = process.getuid?.() ?? -1;
const HOST = { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) };
const CTX = { keygen: KEYGEN, instance: "inst-a" };
const VALUE = "ERFUNDEN-0042-WERT";
const SUBJECT = { type: "external", system: "crm", key: "kontakt-0007" } as const;
const FLOORS = { "tax-id": "strict" } as const;

let keys: ChainKeys;
let own: KeyIdentity;
let signing: SshTestKey;
let holder: string;
let chain: ChannelEpoch[];

function epochOf(set: RecipientSet, signer: SshTestKey, confirmed: boolean, voidedBy: number | null = null): ChannelEpoch {
  const signed = signStatement(signer, "groundnote-sealed-set", set);
  const confirmations = [];
  if (confirmed) {
    const confirm = { v: 1, instance: "inst-a", scope: "acme", tier: set.tier, epoch: set.epoch, set_sha256: epochSha256(canonicalJson(set)), holder: keys.interactive.holder, at: "2026-11-10T10:00:00Z" };
    const pin = signStatement(keys.interactiveKey, "groundnote-sealed-pin", confirm);
    confirmations.push({ holder: keys.interactive.holder, statement: Buffer.from(pin.bytes).toString("utf8"), signature: pin.signature, received_at: "2026-11-10T10:01:00Z" });
  }
  return { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature, received_at: "2026-11-10T10:01:00Z", voided_by: voidedBy, confirmations };
}

const strict4 = (): ChannelEpoch => epochOf(strictSet(keys, 4, FLOORS), keys.recovery, false);

beforeAll(async () => {
  const base = await chainKeys();
  own = await generateKey();
  signing = sshKey("ed25519");
  keys = { ...base, alwaysOn: recipientEntry("always-on", own.recipient, signing.publicKey) };
  holder = keys.alwaysOn.holder;
  // Strict 1, standard 1 on it, strict 2 voided by the recovery signer's rebase 3 on base 1, standard 2 on strict 3.
  const s1 = strictSet(keys, 1, FLOORS);
  const s2 = strictSet(keys, 2, FLOORS);
  const s3 = { ...strictSet(keys, 3, FLOORS), supersedes: { base: 1, base_sha256: epochSha256(canonicalJson(s1)), voided: [epochSha256(canonicalJson(s2))] } };
  chain = [epochOf(s1, keys.online, false), epochOf(standardSet(keys, 1, 1), keys.online, true), epochOf(s2, keys.online, false, 3), epochOf(s3, keys.recovery, false), epochOf(standardSet(keys, 2, 3), keys.online, true)];
});

async function pinned(): Promise<OpenedState> {
  const state = openState({ dir: join(tempDir("holder-verify-"), "state"), instance: "inst-a", holder, now: NOW, uid: UID, host: HOST });
  const report = await applyChains({ ctx: CTX, holder, state, answer: { scopes: [{ scope: "acme", epochs: chain }] }, firstUse: { scope: "acme", compare: () => undefined } });
  expect(report.alarms).toEqual([]);
  expect(report.pinned.map((pin) => `${pin.tier} ${String(pin.epoch)}`)).toEqual(["strict 1", "standard 1", "strict 3", "standard 2"]);
  return state;
}

async function pinStrict4(state: OpenedState): Promise<void> {
  const report = await applyChains({ ctx: CTX, holder, state, answer: { scopes: [{ scope: "acme", epochs: [...chain, strict4()] }] } });
  expect(report.pinned.map((pin) => `${pin.tier} ${String(pin.epoch)}`)).toEqual(["strict 4"]);
}

interface Seal {
  sid?: string;
  epoch?: 1 | 2;
  envelope?: Partial<Record<string, unknown>>;
  fields?: Partial<VerifyTask["fields"]>;
  /** Changes of the signed `SealedDates`; null for a version without a statement and without days. */
  dates?: Record<string, unknown> | null;
  signer?: SshTestKey;
}

async function sealed(input: Seal = {}): Promise<VerifyTask> {
  const sid = input.sid ?? "s0001";
  const epoch = input.epoch ?? 1;
  // A document envelope holds `content_b64` instead of `value`, else its strict schema refuses it before P6 is reached.
  const { value, ...base } = { v: 1, scope: "acme", sid, version: 1, kind: "id-card-no", form: "value", subject: SUBJECT, value: VALUE, ...input.envelope };
  const content = (base.form === "document" ? base : { ...base, value }) as EnvelopeContent;
  const plain = sealEnvelope(content);
  const set = standardSet(keys, epoch, epoch === 1 ? 1 : 3);
  const blob = await encryptToRecipients(plain, set.recipients.map((recipient) => recipient.recipient));
  const blobSha256 = sha256Hex(blob);
  const dated = input.dates !== null;
  const fields = {
    v: 1 as const, scope: "acme", sid, version: 1, kind: content.kind, form: content.form, subject: content.subject,
    media_type: content.form === "document" ? content.media_type : null, valid_until: dated ? "2030-01-31" : null, document_date: null, size_bucket: plain.length,
    ...input.fields,
  };
  let dates: VerifyTask["dates"] = null;
  if (input.dates !== null) {
    const statement = { v: 1, instance: "inst-a", scope: "acme", sid, n: 1, blob_sha256: blobSha256, strict_epoch: epoch === 1 ? 1 : 3, valid_until: "2030-01-31", document_date: null, at: "2026-11-11T10:00:00Z", ...input.dates };
    const signed = signStatement(input.signer ?? keys.online, "groundnote-sealed-dates", statement);
    dates = { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature };
  }
  return { scope: "acme", sid, n: 1, tier: "standard", epoch, blob_sha256: blobSha256, blob: blob.toString("base64"), fields, dates };
}

function deps(state: OpenedState, decrypt = x25519Decrypter(own), memory = new VerifyMemory()): VerifyDeps & { decrypt: ReturnType<typeof x25519Decrypter> } {
  return { keygen: KEYGEN, instance: "inst-a", holder, signingKey: signing.path, signEnv: { HOME: tempDir("holder-verify-home-") }, state, decrypt, memory, now: () => NOW };
}

function attested(outcome: VerifyOutcome): { ok: boolean; alarm: string | null; statement: Record<string, unknown> } {
  if (outcome.action !== "attest") throw new Error(`deferred: ${JSON.stringify(outcome.waiting)}`);
  return { ok: outcome.ok, alarm: outcome.alarm, statement: JSON.parse(outcome.body.statement) as Record<string, unknown> };
}

/** Every file below `dir`, read as text. */
function filesOf(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesOf(path) : [readFileSync(path, "latin1")];
  });
}

describe("verifyTask: the envelope (P6) and the blob (4e-2)", () => {
  it("a matching client blob is ok: true, signed with the signing_key, and its days pinned", async () => {
    const state = await pinned();
    const d = deps(state);
    const task = await sealed();
    const outcome = await verifyTask(d, task);
    expect(attested(outcome)).toEqual({ ok: true, alarm: null, statement: { v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: task.blob_sha256, holder, verify_kind: "full", ok: true, at: NOW.toISOString() } });
    if (outcome.action !== "attest") return;
    const checked = await verifySshSignature({ keygen: KEYGEN, namespace: "groundnote-sealed-attest", message: Buffer.from(outcome.body.statement, "utf8"), signature: outcome.body.signature, signers: [signing.publicKey] });
    expect(checked.ok).toBe(true);
    expect(d.decrypt.calls).toBe(1);
    expect(state.datePins()).toEqual([{ scope: "acme", sid: "s0001", n: 1, sha256: sha256Hex(Buffer.from(task.dates?.statement ?? "", "utf8")) }]);
    state.release();
  });

  it("an envelope with another scope, sid, version, kind, form, subject or media type, or a pad off size_bucket, is ok: false with the alarm", async () => {
    const state = await pinned();
    const document = { form: "document", media_type: "text/html", content_b64: Buffer.from("<p>erfunden</p>", "utf8").toString("base64") };
    const cases: [Seal, string][] = [
      [{ envelope: { scope: "beta" } }, "envelope-mismatch"],
      [{ envelope: { sid: "s0002" } }, "envelope-mismatch"],
      [{ envelope: { version: 2 } }, "envelope-mismatch"],
      [{ envelope: { kind: "passport-no" }, fields: { kind: "id-card-no" } }, "envelope-mismatch"],
      [{ envelope: document, fields: { form: "value" } }, "envelope-mismatch"],
      [{ envelope: { subject: { type: "unresolved" } }, fields: { subject: SUBJECT } }, "envelope-mismatch"],
      // A PDF declared, HTML inside.
      [{ envelope: document, fields: { media_type: "application/pdf" } }, "envelope-mismatch"],
      [{ fields: { size_bucket: 512 } }, "envelope-mismatch"],
      [{ fields: { size_bucket: 128 } }, "sealed-blob-decrypt-bound"],
    ];
    for (const [change, alarm] of cases) {
      const task = await sealed({ ...change, dates: null });
      const fields = { ...task.fields, ...change.fields };
      const d = deps(state);
      expect([change, attested(await verifyTask(d, { ...task, fields }))]).toMatchObject([change, { ok: false, alarm }]);
      expect(d.decrypt.calls).toBe(1);
    }
    state.release();
  });

  it("a blob whose hash differs from blob_sha256, and a standard blob of a floored kind, are refused without a call of the port", async () => {
    const state = await pinned();
    const other = await sealed({ sid: "s0002", dates: null });
    const task = await sealed({ dates: null });
    const d = deps(state);
    expect(attested(await verifyTask(d, { ...task, blob: other.blob }))).toMatchObject({ ok: false, alarm: "sealed-blob-mismatch" });
    const floored = await sealed({ sid: "s0003", envelope: { kind: "tax-id" }, dates: null });
    expect(attested(await verifyTask(d, floored))).toMatchObject({ ok: false, alarm: "sealed-blob-floor" });
    expect(d.decrypt.calls).toBe(0);
    state.release();
  });

  it("a stanza of its own wrapped with another file key is sealed-blob-unwrap: the header MAC does not hold", async () => {
    const state = await pinned();
    const task = await sealed({ dates: null });
    const other = await sealed({ dates: null });
    // Recipients in set order: the interactive holder's tag stanza, this holder's X25519 stanza, the recovery stanza.
    const split = (blob: Buffer): { stanzas: string[]; rest: Buffer } => {
      const end = blob.indexOf("\n--- ");
      return { stanzas: blob.subarray(0, end).toString("latin1").split("\n-> "), rest: blob.subarray(end) };
    };
    const a = split(Buffer.from(task.blob, "base64"));
    const b = split(Buffer.from(other.blob, "base64"));
    a.stanzas[2] = b.stanzas[2] ?? "";
    const spliced = Buffer.concat([Buffer.from(a.stanzas.join("\n-> "), "latin1"), a.rest]);
    const d = deps(state);
    expect(attested(await verifyTask(d, { ...task, blob: spliced.toString("base64"), blob_sha256: sha256Hex(spliced) }))).toMatchObject({ ok: false, alarm: "sealed-blob-unwrap" });
    expect(d.decrypt.calls).toBe(1);
    state.release();
  });

  it("a hash checked before is not decrypted again: the same fields get the same attestation, other fields the alarm", async () => {
    const state = await pinned();
    const d = deps(state);
    const task = await sealed();
    const first = await verifyTask(d, task);
    expect(await verifyTask(d, task)).toEqual(first);
    const changed = await verifyTask(d, { ...task, fields: { ...task.fields, subject: { type: "unresolved" } } });
    expect(attested(changed)).toMatchObject({ ok: false, alarm: "sealed-blob-fields-changed" });
    const moved = await verifyTask(d, { ...task, sid: "s0009" });
    expect(attested(moved)).toMatchObject({ ok: false, alarm: "sealed-blob-fields-changed", statement: { sid: "s0009" } });
    expect(d.decrypt.calls).toBe(1);
    state.release();
  });
});

describe("verifyTask: the signer's SealedDates and the date pin (4e-1b)", () => {
  it("each field changed, a foreign signer, a voided epoch, one below the blob's and bytes not canonical are ok: false with the alarm, none decrypted, none pinned", async () => {
    const state = await pinned();
    const foreign = sshKey("ed25519");
    const cases: Seal[] = [
      { dates: { instance: "inst-b" } },
      { dates: { scope: "beta" } },
      { dates: { sid: "s0002" } },
      { dates: { n: 2 } },
      { dates: { blob_sha256: "f".repeat(64) } },
      { dates: { valid_until: "2031-01-31" } },
      { dates: { document_date: "2026-01-02" } },
      { dates: {}, signer: foreign },
      { dates: { strict_epoch: 2 } },
      { epoch: 2, dates: { strict_epoch: 1 } },
    ];
    const d = deps(state);
    for (const change of cases) expect([change.dates, attested(await verifyTask(d, await sealed(change)))]).toMatchObject([change.dates, { ok: false, alarm: "sealed-dates-mismatch" }]);
    const task = await sealed();
    const spaced = { ...task, dates: { statement: JSON.stringify(JSON.parse(task.dates?.statement ?? "{}"), null, 1), signature: task.dates?.signature ?? "" } };
    expect(attested(await verifyTask(d, spaced))).toMatchObject({ ok: false, alarm: "sealed-dates-mismatch" });
    expect(d.decrypt.calls).toBe(0);
    expect(state.datePins()).toEqual([]);
    state.release();
  });

  it("an epoch above the own strict pin defers the blob without an alarm; once the pin moved it verifies", async () => {
    const state = await pinned();
    const d = deps(state);
    const task = await sealed({ dates: { strict_epoch: 4 } });
    expect(await verifyTask(d, task)).toEqual({ action: "defer", waiting: { tier: "strict", epoch: 4, dates: true } });
    expect(d.decrypt.calls).toBe(0);
    await pinStrict4(state);
    expect(attested(await verifyTask(d, task))).toMatchObject({ ok: true, alarm: null });
    expect(state.datePins()).toHaveLength(1);
    state.release();
  });

  it("a pinned version served again without its statement, with another valid one, with a changed day or above the pin is ok: false, never deferred", async () => {
    const state = await pinned();
    const task = await sealed();
    expect(attested(await verifyTask(deps(state), task))).toMatchObject({ ok: true });
    // Both validly signed for this very blob, so only the pin tells them apart.
    const later = await sealed({ dates: { at: "2026-11-11T11:00:00Z", blob_sha256: task.blob_sha256 } });
    const ahead = await sealed({ dates: { strict_epoch: 4, blob_sha256: task.blob_sha256 } });
    const served: VerifyTask[] = [
      { ...task, dates: null },
      { ...task, dates: later.dates },
      { ...task, fields: { ...task.fields, valid_until: "2031-01-31" } },
      { ...task, dates: ahead.dates },
    ];
    for (const again of served) {
      // A new process (or a new generation): nothing of the first check is remembered but the date pin.
      const d = deps(state);
      expect(attested(await verifyTask(d, again))).toMatchObject({ ok: false, alarm: "sealed-dates-mismatch" });
      expect(d.decrypt.calls).toBe(0);
    }
    state.release();
  });

  it("the pin is there after a restart; after a fresh state and a new walk an old statement verifies without alarm", async () => {
    const state = await pinned();
    const task = await sealed();
    await verifyTask(deps(state), task);
    state.release();
    const again = openState({ dir: state.dir, instance: "inst-a", holder, now: NOW, uid: UID, host: HOST });
    expect(again.datePins()).toHaveLength(1);
    again.release();
    const fresh = await pinned();
    for (const old of [task, await sealed({ sid: "s0002", dates: { strict_epoch: 3 } }), await sealed({ sid: "s0003", epoch: 2 })]) {
      expect(attested(await verifyTask(deps(fresh), old))).toMatchObject({ ok: true, alarm: null });
    }
    fresh.release();
  });
});

describe("verifyRound: the poll's verification with skip (4e-2)", () => {
  function fakeHost(tasks: VerifyTask[], onPost: () => void = () => undefined) {
    const done = new Set<string>();
    const paths: string[] = [];
    const posted: AttestationBody[] = [];
    const request = (method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
      if (method === "POST") {
        onPost();
        const attestation = body as AttestationBody;
        posted.push(attestation);
        done.add((JSON.parse(attestation.statement) as { sid: string }).sid);
        return Promise.resolve({ status: 201, body: {} });
      }
      paths.push(path);
      const skip = parseVerifySkip(new URL(path, "https://host.invalid").search);
      if (!skip.ok) return Promise.resolve({ status: 400, body: { error: "validation-failed" } });
      const next = tasks.find((task) => !done.has(task.sid) && !skip.refs.some((ref) => ref.scope === task.scope && ref.sid === task.sid && ref.n === task.n));
      return Promise.resolve(next === undefined ? { status: 204, body: null } : { status: 200, body: structuredClone(next) });
    };
    return { request, paths, posted };
  }

  it("a deferred blob holds no younger one, is sent as skip, and is verified once the pin moved; the value is in no log, event, attestation or file", async () => {
    const state = await pinned();
    const tasks = [await sealed({ sid: "s0001", dates: { strict_epoch: 4 } }), await sealed({ sid: "s0002" }), await sealed({ sid: "s0003", epoch: 2 })];
    const host = fakeHost(tasks, () => {
      // Durable before the attestation leaves (S4): the file on disk already holds every pin of a passed statement.
      const onDisk = JSON.parse(readFileSync(join(state.dir, "date-pins.json"), "utf8")) as { pins: unknown[] };
      expect(onDisk.pins).toHaveLength(state.datePins().length);
    });
    const events: unknown[] = [];
    const logs: string[] = [];
    const d = deps(state);
    const round = { deps: d, request: host.request, deferred: new DeferredBlobs(), send: (sent: readonly unknown[]) => Promise.resolve(void events.push(...sent)), first: ((once) => (key: string) => once.first(key))(new BoundedOnce()), log: (event: string, fields: unknown) => void logs.push(JSON.stringify({ event, fields })), signal: new AbortController().signal };
    await verifyRound(round);
    expect(host.posted.map((body) => (JSON.parse(body.statement) as { sid: string; ok: boolean }).sid)).toEqual(["s0002", "s0003"]);
    expect(host.paths).toEqual(["/keyholder/v1/verify", "/keyholder/v1/verify?skip=acme/s0001@1", "/keyholder/v1/verify?skip=acme/s0001@1", "/keyholder/v1/verify?skip=acme/s0001@1"]);
    expect(events).toEqual([{ code: "sealed-dates-pin-behind", scope: "acme", ref: "groundnote:sealed/acme/s0001@1" }]);
    await pinStrict4(state);
    await verifyRound(round);
    expect(host.paths.at(-2)).toBe("/keyholder/v1/verify");
    expect(host.posted.map((body) => JSON.parse(body.statement) as { sid: string; ok: boolean }).map((s) => `${s.sid} ${String(s.ok)}`)).toEqual(["s0002 true", "s0003 true", "s0001 true"]);
    expect(events).toHaveLength(1);
    expect(d.decrypt.calls).toBe(3);
    const everything = [...logs, JSON.stringify(events), JSON.stringify(host.posted), ...filesOf(state.dir)].join("\n");
    expect(everything).not.toContain(VALUE);
    expect(everything).not.toContain(Buffer.from(VALUE, "utf8").toString("base64"));
    state.release();
  });

  it("with 16 deferred refs it asks no further until its pin moved", async () => {
    const state = await pinned();
    const deferred = new DeferredBlobs();
    for (let i = 0; i < 16; i += 1) deferred.add({ scope: "acme", sid: `s${String(1000 + i)}`, n: 1 }, { tier: "strict", epoch: 4, dates: true });
    const host = fakeHost([await sealed()]);
    const round = { deps: deps(state), request: host.request, deferred, send: () => Promise.resolve(), first: () => true, log: () => undefined, signal: new AbortController().signal };
    await verifyRound(round);
    expect(host.paths).toEqual([]);
    await pinStrict4(state);
    await verifyRound(round);
    expect(host.paths[0]).toBe("/keyholder/v1/verify");
    expect(host.posted).toHaveLength(1);
    state.release();
  });
});
