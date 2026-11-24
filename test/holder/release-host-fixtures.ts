import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { afterEach, beforeAll, expect, vi } from "vitest";
import { HolderClient } from "../../src/holder/client.js";
import type { HolderConfig, ReleaseBlock } from "../../src/holder/config.js";
import { outcomeSigner, ReleaseOutcomes, type OutcomeSignPort, type RefusedOutcome } from "../../src/holder/outcomes.js";
import { applyChains, type ChannelEpoch } from "../../src/holder/pins.js";
import { ReleaseDecisions } from "../../src/holder/release.js";
import { HeldRevocations, storeList, verifyBySshKeygen } from "../../src/holder/revocations.js";
import { openState, type OpenedState, type SignedLine } from "../../src/holder/state.js";
import type { Listener } from "../../src/http/listen.js";
import { openKeyholderChannel, type KeyholderChannelDeps } from "../../src/http/keyholder-channel.js";
import { generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { generateChannelTls, type ChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { listEpochs } from "../../src/sealed/chain-store.js";
import { ChannelPresence, NonceWindow, ReleaseTask, SpawnBudget, StrangerChecks } from "../../src/sealed/channel.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { HolderJournals } from "../../src/sealed/holder-journal.js";
import { readOperation } from "../../src/sealed/operations.js";
import { sshFingerprint, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import type { RecipientSet, StandardRecipientSet } from "../../src/sealed/statements.js";
import { seedEntity } from "../graph/support.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { holderId, KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { insert, NOW, tempDir } from "../support/db.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { revocation, revocationList, stateInput } from "./direct-fixtures.js";
import { holderConfig } from "./client-fixtures.js";
import { x25519Decrypter } from "./x25519-decrypt.js";

// A fake host over the real channel listener of 4i-4a and the always-on holder's decisions of 4i-2 and 4i-3, shared by
// the tests of the outcome (4i-4b) and of the sink `endpoint` (4i-4c). Names, grants, holders, keys and values are
// invented.

const ANNA = "anna@example.org";
export const VALUE = "ERFUNDEN-TESTWERT-4471";
export const SINK = "endpoint:tax-office";
const DAY = 24 * 60 * 60_000;
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "note-id": { form: "value" } },
  purposes: { "tax-filing": { basis: "art-6-1-c" } },
  release: { auto_wait_s: 0, delivery_ttl_s: 30 },
};

let keys: ChainKeys;
let own: KeyIdentity;
let tls: ChannelTls;
let standardTwo: StandardRecipientSet;
/** The always-on holder: its `signing_key` and age recipient stand in the standard epoch, its `auth_key` in `key_holder`. */
let alwaysOn: { id: string; signing: SshTestKey; auth: SshTestKey };

const fixtures: AppFixture[] = [];
const listeners: Listener[] = [];
const states: OpenedState[] = [];

/** Makes the keys once per file and closes hosts, listeners and states after each test; called at the file's top. */
export function useReleaseHost(): void {
  beforeAll(async () => {
    own = await generateKey();
    const base = await chainKeys();
    alwaysOn = { id: holderId(), signing: sshKey("ed25519"), auth: sshKey("ed25519") };
    keys = { ...base, alwaysOn: recipientEntry("always-on", own.recipient, alwaysOn.signing.publicKey, alwaysOn.id) };
    // Standard epoch 2 adds a second interactive holder (a tag recipient), so a blob of epoch 1 does not pass
    // `checkBlobStructure` against epoch 2 (S2 of the 4j-3 security review).
    const added = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey);
    standardTwo = { ...standardSet(keys, 2, 1), recipients: [...standardSet(keys, 2, 1).recipients, added] };
    tls = generateChannelTls(new Date());
  });
  afterEach(async () => {
    for (const f of fixtures.splice(0)) f.close();
    for (const listener of listeners.splice(0)) await listener.close();
    for (const state of states.splice(0)) await close(state);
  });
}

/** The always-on holder's own age recipient (X25519 in the tests). */
export const ownRecipient = (): string => own.recipient;

/** The always-on holder's id and keys. */
export const holderKeys = (): { id: string; signing: SshTestKey; auth: SshTestKey } => alwaysOn;

export interface Host extends AppFixture {
  clock: { now: Date };
  anna: string;
  sid: string;
  op: string;
  /** The subject's entity id, for a further value of the same subject. */
  entity: string;
  /** The one caller store of the public app and the channel listener, as `main.ts` shares it (4g-4). */
  callers: CallerStore;
}

type Clocked = AppFixture & { clock: { now: Date } };

/** A request of Anna's on the public app, at the host's clock. */
export async function api(f: Host | Clocked, method: string, path: string, payload?: unknown): Promise<Response> {
  const moved = Math.floor((f.clock.now.getTime() - NOW.getTime()) / 1000);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.api, issuedAtInS: moved, expiresInS: moved + 300 });
  return f.app.request(path, { method, headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
}

/**
 * `acme` with the chains the holder pins, one value with a signer's confirmation, under a signed operation that names
 * `sinks` (the endpoint by default).
 */
export async function host(options: { sinks?: string[] } = {}): Promise<Host> {
  const clock = { now: NOW };
  const callers = new CallerStore(30_000);
  const f = await accessApp(["acme", "beta"], { now: () => clock.now, config: { instance: "inst-a", scopes: [{ name: "acme", providers_allowed: [] }, { name: "beta", providers_allowed: [] }], sealed: SEALED }, callerStore: callers });
  fixtures.push(f);
  const anna = f.person(ANNA, ["acme"], ["read", "sealed-write", "sealed-release", "decide"]);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  insert(db, "review", { seq: 1, id: "acme-r0001", target: `entity/${entity}@2`, verdict: "confirm", via: "single", decided_by: "person:1", decided_by_identity: ANNA, decided_at: "2026-11-01T11:00:00Z", reason: null, new_version: null });
  await pinEpoch(db, keys, strictSet(keys, 1));
  await pinEpoch(db, keys, standardSet(keys, 1, 1));
  const fx = Object.assign(f, { clock, callers });
  const created = await api(fx, "POST", "/v1/sealed", { scope: "acme", kind: "note-id", subject: { type: "entity", ref: `entity/${entity}` }, value: VALUE });
  expect(created.status).toBe(201);
  const sid = /\/(s\d+)@/.exec(((await body(created)) as { ref: string }).ref)?.[1] ?? "";
  const { blob_sha256: hash } = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = 1").get(`acme-${sid}`) as { blob_sha256: string };
  const confirm = { v: 1, instance: "inst-a", scope: "acme", sid, n: 1, blob_sha256: hash, subject: { type: "entity", ref: `entity/${entity}` }, subject_label: "Erika Beispiel", at: "2026-11-01T12:01:00Z" };
  const signedConfirm = signStatement(keys.online, "groundnote-sealed-confirm", confirm);
  insert(db, "sealed_event", { entry_id: `acme-${sid}`, n: 1, blob_sha256: hash, kind: "confirm", at: confirm.at, by: sshFingerprint(keys.online.publicKey), statement: Buffer.from(signedConfirm.bytes).toString("utf8"), signature: signedConfirm.signature, reason_code: null });
  const draft = { scope: "acme", purpose: { code: "tax-filing", note: "Erfundene Notiz" }, refs: [{ ref: `groundnote:sealed/acme/${sid}@1` }], requesters: [anna.id], sinks: options.sinks ?? [SINK], max_releases: 50, not_after: new Date(NOW.getTime() + DAY).toISOString() };
  const { op } = (await body(await api(fx, "POST", "/v1/sealed/operations", draft))) as { op: string };
  const text = readOperation(db, op)?.text ?? "";
  const signedOp = await api(fx, "POST", `/v1/sealed/operations/${op}/signature?scope=acme`, { signature: sshSign(keys.online, "groundnote-sealed-op", Buffer.from(text, "utf8")) });
  expect(signedOp.status).toBe(200);
  return Object.assign(fx, { anna: anna.id, sid, op, entity });
}

/** Standard epoch 2 of `acme`, stored on the host as its new sealing head (4j-3). */
export async function hostPinsStandardTwo(f: Host): Promise<void> {
  await pinEpoch(f.stores.scopes.open("acme"), keys, standardTwo);
}

/** The holder pins standard epoch 2 as `run` would after the host served it; the re-seal's own head (4j-3). */
export async function holderPinsStandardTwo(state: OpenedState): Promise<void> {
  const epochs = [epochOf(strictSet(keys, 1), false), epochOf(standardSet(keys, 1, 1), true), epochOf(standardTwo, true)];
  const report = await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder: alwaysOn.id, state, answer: { scopes: [{ scope: "acme", epochs }] } });
  expect(report.alarms).toEqual([]);
}

/** A `SealedDates` of `acme/<sid>@1` by the online signer of strict epoch 1, as `sealed create` signs it (4e-1b). */
export function signedDates(sid: string, blobSha256: string, days: { valid_until: string | null; document_date: string | null }): SignedLine {
  const dates = { v: 1, instance: "inst-a", scope: "acme", sid, n: 1, blob_sha256: blobSha256, strict_epoch: 1, ...days, at: "2026-11-01T12:00:00Z" };
  const signed = signStatement(keys.online, "groundnote-sealed-dates", dates);
  return { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature };
}

export async function request(f: Host, sink = SINK): Promise<string> {
  const response = await api(f, "POST", `/v1/sealed/acme/${f.sid}/releases`, { operation: f.op, sink });
  expect(response.status).toBe(202);
  return ((await body(response)) as { release_id: string }).release_id;
}

/**
 * The host's channel listener, a new one standing for a host after its restart: it has handed nothing yet (4g-3).
 * `observeBody` sees every request body the listener read; `budget` takes the place of the host's spawn places;
 * `verify` that of `ssh-keygen -Y verify`, so a test can hold a check while it holds the place.
 */
export async function listener(f: Host, observeBody?: (body: Uint8Array) => void, budget: SpawnBudget = new SpawnBudget(), verify: typeof verifySshSignature = verifySshSignature): Promise<{ port: number; listener: Listener }> {
  const deps: KeyholderChannelDeps = {
    gate: {
      instance: "inst-a",
      keygen: KEYGEN,
      holder: (id) => (id === alwaysOn.id ? { auth_key: alwaysOn.auth.publicKey, revoked: false } : undefined),
      nonces: new NonceWindow(),
      strangers: new StrangerChecks(),
      budget,
      verify,
      now: () => f.clock.now,
      startedAt: new Date(NOW.getTime() - 60 * 60_000),
      chainKeys: () => new Set(),
    },
    presence: new ChannelPresence(),
    scopes: ["beta", "acme"],
    epochs: (scope) => listEpochs(f.stores.scopes.open(scope)),
    scopeDb: (scope) => f.stores.scopes.open(scope),
    peer: () => "10.0.0.7",
    callers: f.callers,
    integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null },
    log: jsonLogger(() => undefined),
    journals: new HolderJournals(f.stores.ops.db, jsonLogger(() => undefined)),
    ...(observeBody === undefined ? {} : { observeBody }),
  };
  const opened = await openKeyholderChannel({ listen: { host: "127.0.0.1", port: 0 }, tls: () => ({ ok: true, tls }), deps });
  if (opened.listener === null) throw new Error("the channel did not open");
  listeners.push(opened.listener);
  return { port: opened.listener.port, listener: opened.listener };
}

export async function stop(open: Listener): Promise<void> {
  listeners.splice(listeners.indexOf(open), 1);
  await open.close();
}

const configOf = (port: number): HolderConfig => ({ ...holderConfig(alwaysOn.id, alwaysOn.auth, `https://127.0.0.1:${String(port)}`, tls.spki_sha256), signing_key: alwaysOn.signing.path });

export function client(f: Host, port: number): HolderClient {
  return new HolderClient({ config: configOf(port), keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => f.clock.now });
}

function epochOf(set: RecipientSet, confirmed: boolean): ChannelEpoch {
  const signed = signStatement(keys.online, "groundnote-sealed-set", set);
  const confirmations = [];
  if (confirmed) {
    const pin = signStatement(keys.interactiveKey, "groundnote-sealed-pin", { v: 1, instance: "inst-a", scope: "acme", tier: set.tier, epoch: set.epoch, set_sha256: epochSha256(canonicalJson(set)), holder: keys.interactive.holder, at: "2026-11-10T10:00:00Z" });
    confirmations.push({ holder: keys.interactive.holder, statement: Buffer.from(pin.bytes).toString("utf8"), signature: pin.signature, received_at: "2026-11-10T10:01:00Z" });
  }
  return { tier: set.tier, epoch: set.epoch, statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature, received_at: "2026-11-10T10:01:00Z", voided_by: null, confirmations };
}

/** The holder's state an hour before the host's clock, so the operation is younger than it (U2); opened anew on a restart. */
export async function holderState(dir?: string): Promise<OpenedState> {
  const at = join(dir ?? join(tempDir("holder-outcomes-"), "state"));
  const state = openState(stateInput({ dir: at, holder: alwaysOn.id }, new Date(NOW.getTime() - 60 * 60_000)));
  states.push(state);
  if (dir !== undefined) return state;
  await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder: alwaysOn.id, state, answer: { scopes: [{ scope: "acme", epochs: [epochOf(strictSet(keys, 1), false), epochOf(standardSet(keys, 1, 1), true)] }] }, firstUse: { scope: "acme", compare: () => undefined } });
  await state.setState({ ...state.current(), fresh: false });
  return state;
}

export async function close(state: OpenedState): Promise<void> {
  const index = states.indexOf(state);
  if (index >= 0) states.splice(index, 1);
  await state.writer.run(() => undefined);
  state.release();
}

const decrypt = (): ReturnType<typeof x25519Decrypter> => x25519Decrypter(own);

/** The own unwrap of the always-on holder, for a wiring made as `run` makes it (4i-6b). */
export const ownDecrypt = decrypt;

/** The config of the always-on holder as `run` reads it, with a `release` block naming `endpoints` (4i-6b). */
export function releaseConfig(port: number, endpoints: ReleaseBlock["endpoints"]): HolderConfig {
  return { ...configOf(port), integrity_gate: true, release: { caps: { entry: 10, scope: 100 }, endpoints } };
}

/** The signed list of `acme` for the state's current `state_id`, so a release passes the list check of V1. */
export async function listAcme(state: OpenedState): Promise<void> {
  const stateId = state.current().state_id;
  await storeList(state, stateId, "acme", revocationList(keys.online, { holder: alwaysOn.id, state_id: stateId, revoke_sha256: [] }));
}

/** A `lock` of the entry `sid` by the online signer of `acme`, a minute before the host's clock. */
export function lockOf(sid: string): SignedLine {
  return revocation(keys.online, { action: "lock", target: sid, at: new Date(NOW.getTime() - 60_000).toISOString() });
}

export interface Holder {
  state: OpenedState;
  decisions: ReleaseDecisions;
  outcomes: ReleaseOutcomes;
  decrypt: ReturnType<typeof x25519Decrypter>;
  /** Every outcome the host answered 409, as the port of `ReleaseOutcomes` heard it (w13). */
  refused: RefusedOutcome[];
}

/** The holder made for each state, with the channel and signer its outcomes go through now. */
const made = new WeakMap<OpenedState, { holder: Holder; route: { channel: Pick<HolderClient, "request">; sign: OutcomeSignPort } }>();

const defaultSign = (): OutcomeSignPort => outcomeSigner({ keygen: KEYGEN, signingKey: alwaysOn.signing.path, signEnv: { HOME: tempDir("holder-home-") } });

/**
 * The decisions and outcomes of `state`, made once per state as a process makes them (16.18 4i-6a, w3, w4); called again
 * for the same state, the same instances send through `channel` and `sign` from then on, as after the host came back.
 */
export function holder(f: Host, state: OpenedState, channel: Pick<HolderClient, "request">, sign?: OutcomeSignPort): Holder {
  const known = made.get(state);
  if (known !== undefined) {
    known.route.channel = channel;
    known.route.sign = sign ?? defaultSign();
    return known.holder;
  }
  const route = { channel, sign: sign ?? defaultSign() };
  const port = decrypt();
  const refused: RefusedOutcome[] = [];
  const decisions = new ReleaseDecisions({
    instance: "inst-a",
    keygen: KEYGEN,
    state,
    held: new HeldRevocations(state),
    caps: { entry: 10, scope: 100 },
    endpoints: [{ id: "tax-office", url: "https://127.0.0.1/inbox", spki_sha256: "a".repeat(64) }],
    verifyRevocation: verifyBySshKeygen,
    listed: () => Promise.resolve(true),
    gate: () => Promise.resolve("ok"),
    now: () => f.clock.now,
    decrypt: port,
  });
  const outcomes = new ReleaseOutcomes({
    instance: "inst-a",
    holder: alwaysOn.id,
    state,
    sign: (bytes) => route.sign(bytes),
    client: { request: (...args) => route.channel.request(...args) },
    now: () => f.clock.now,
    refused: (heard) => {
      refused.push(heard);
    },
    held: () => undefined,
    unreported: () => undefined,
  });
  const fresh: Holder = { state, decisions, outcomes, decrypt: port, refused };
  made.set(state, { holder: fresh, route });
  return fresh;
}

/** The value as bytes and in the encodings a careless copy would take on the way: raw, base64, base64url and hex. */
export const valueForms = (value: string): Buffer[] => {
  const raw = Buffer.from(value, "utf8");
  return [raw, Buffer.from(raw.toString("base64"), "utf8"), Buffer.from(raw.toString("base64url"), "utf8"), Buffer.from(raw.toString("hex"), "utf8")];
};

const CONSOLE = ["log", "info", "warn", "error", "debug"] as const;

/** Runs `act` with `process.stdout`, `process.stderr` and every `console` method written into `written`. */
export async function capturing<T>(written: string[], act: () => Promise<T>): Promise<T> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: string | Uint8Array): boolean => (written.push(String(chunk)), true);
  process.stderr.write = (chunk: string | Uint8Array): boolean => (written.push(String(chunk)), true);
  const spies = CONSOLE.map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      written.push(format(...args));
    }),
  );
  try {
    return await act();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    for (const spy of spies) spy.mockRestore();
  }
}

export function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
}

/** The poll of 4i-6, here by hand: the next request the host hands, with the journal's head in the query (4i-4a). */
export async function poll(channel: HolderClient, state: OpenedState): Promise<ReleaseTask> {
  const head = state.journal().head();
  const answer = await channel.request("GET", `/keyholder/v1/requests?state_id=${state.current().state_id}&journal_lines=${String(head.journal_lines)}&journal_sha256=${head.journal_sha256}&journal_prev=${head.journal_prev}`);
  expect(answer.status).toBe(200);
  return ReleaseTask.parse(answer.body);
}
