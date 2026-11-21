import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHeapSnapshot } from "node:v8";
import { request as httpsRequest } from "node:https";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listen } from "../../src/http/listen.js";
import type { Grant, Right } from "../../src/db/ops-store.js";
import { createKeyholderChannelApp, openKeyholderChannel, type KeyholderChannelDeps } from "../../src/http/keyholder-channel.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { listEpochs } from "../../src/sealed/chain-store.js";
import { CHANNEL_MESSAGE_HEADER, CHANNEL_SIGNATURE_HEADER, ChannelPresence, EXPIRY_GRACE_MS, NonceWindow, ReleaseTask, RESEAL_START_PATH, sha256Hex, SpawnBudget, StrangerChecks, type ChannelGate } from "../../src/sealed/channel.js";
import { readOperation } from "../../src/sealed/operations.js";
import { readRelease, releaseTask } from "../../src/sealed/releases.js";
import { HolderJournals } from "../../src/sealed/holder-journal.js";
import { SEALED_CHANNEL_NAMESPACE, sshFingerprint, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { seedEntity } from "../graph/support.js";
import { holderId, KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { insert, NOW, tempDir } from "../support/db.js";
import { ageBlob, SEALED_AT, sealedInsert, seedResealed, SIGNATURE } from "../support/sealed.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";
import { closeOpened, https, opened } from "./keyholder-channel-fixtures.js";
import { CALLER_PART_MAX_BYTES, CallerStore } from "../../src/sealed/caller-store.js";
import { buildExport } from "../../src/export/export.js";
import type { EventInput } from "../../src/holder/event-schema.js";
import { BoundedOnce } from "../../src/holder/events.js";
import { INTEGRITY_PATH, IntegrityGate, integrityGate } from "../../src/holder/integrity-gate.js";
import { openState } from "../../src/holder/state.js";
import { readStops } from "../../src/holder/stop.js";

// The release paths of the key-holder channel (architecture.md §16.14 4g, §16.17 4g-3) with a fake holder. Names, grants,
// holders, keys and values are invented; keys are made by ssh-keygen in a tmpdir.

const ANNA = "anna@example.org";
const VALUE = "ERFUNDEN-TESTWERT-4430";
const SINK = "endpoint:tax-office";
const DAY = 24 * 60 * 60 * 1000;
const OUTCOME = "groundnote-sealed-outcome";
const REPORT = "groundnote-sealed-delivery";
/** The journal head of the fake holder: one line, its `prev` the genesis (16.18 4i-4a). */
const HEAD = { state_id: "5".repeat(32), journal_lines: 1, journal_sha256: "6".repeat(64), journal_prev: "0".repeat(64) };
const pollWith = (lines: number, sha256: string, prev: string): string => `/keyholder/v1/requests?state_id=${HEAD.state_id}&journal_lines=${String(lines)}&journal_sha256=${sha256}&journal_prev=${prev}`;
const POLL = pollWith(HEAD.journal_lines, HEAD.journal_sha256, HEAD.journal_prev);
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "note-id": { form: "value" } },
  purposes: { "tax-filing": { basis: "art-6-1-c" } },
  release: { auto_wait_s: 0 },
};

let keys: ChainKeys;
/** The always-on holder: its `signing_key` stands in the standard epoch, its `auth_key` only in `key_holder`. */
let alwaysOn: { id: string; signing: SshTestKey; auth: SshTestKey };
/** The interactive holder of the same epoch, with a valid `signing_key`. */
let interactive: { id: string; signing: SshTestKey; auth: SshTestKey };
/** An enrolled holder no epoch names. */
let stranger: { id: string; signing: SshTestKey; auth: SshTestKey };
beforeAll(async () => {
  const base = await chainKeys();
  alwaysOn = { id: holderId(), signing: sshKey("ed25519"), auth: sshKey("ed25519") };
  interactive = { id: base.interactive.holder, signing: base.interactiveKey, auth: sshKey("ed25519") };
  stranger = { id: holderId(), signing: sshKey("ed25519"), auth: sshKey("ed25519") };
  keys = { ...base, alwaysOn: recipientEntry("always-on", tagRecipient(), alwaysOn.signing.publicKey, alwaysOn.id) };
});

const fixtures: AppFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) f.close();
  await closeOpened();
});

interface Ready extends AppFixture {
  anna: Grant;
  clock: { now: Date };
  sid: string;
  op: string;
  entity: string;
}

async function api(f: AppFixture & { clock: { now: Date } }, method: string, path: string, payload?: unknown, email = ANNA, signal?: AbortSignal): Promise<Response> {
  const moved = Math.floor((f.clock.now.getTime() - NOW.getTime()) / 1000);
  const jwt = await f.sign({ email }, { aud: AUD.api, issuedAtInS: moved, expiresInS: moved + 300 });
  const init: RequestInit = { method, headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" } };
  if (signal !== undefined) init.signal = signal;
  if (payload !== undefined) init.body = JSON.stringify(payload);
  return f.app.request(path, init);
}

/** `acme` with pinned chains naming the holders above, one value confirmed by a signer, under a signed operation. */
async function ready(options: { sinks?: string[]; autoWait?: number; callerStore?: CallerStore; rights?: Right[]; value?: () => string } = {}): Promise<Ready> {
  const clock = { now: NOW };
  const sealed = { ...SEALED, release: { auto_wait_s: options.autoWait ?? 0, delivery_ttl_s: 30 } };
  const f = await accessApp(["acme", "beta"], {
    now: () => clock.now,
    config: { instance: "inst-a", scopes: [{ name: "acme", providers_allowed: [] }, { name: "beta", providers_allowed: [] }], sealed },
    ...(options.callerStore === undefined ? {} : { callerStore: options.callerStore }),
  });
  fixtures.push(f);
  const anna = f.person(ANNA, ["acme"], options.rights ?? ["read", "sealed-write", "sealed-release", "decide"]);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  insert(db, "review", { seq: 1, id: "acme-r0001", target: `entity/${entity}@2`, verdict: "confirm", via: "single", decided_by: "person:1", decided_by_identity: ANNA, decided_at: "2026-11-01T11:00:00Z", reason: null, new_version: null });
  await pinEpoch(db, keys, strictSet(keys, 1));
  await pinEpoch(db, keys, standardSet(keys, 1, 1));
  const fx = Object.assign(f, { anna, clock });
  const created = await api(fx, "POST", "/v1/sealed", { scope: "acme", kind: "note-id", subject: { type: "entity", ref: `entity/${entity}` }, value: options.value?.() ?? VALUE });
  expect(created.status).toBe(201);
  const sid = /\/(s\d+)@/.exec(((await body(created)) as { ref: string }).ref)?.[1] ?? "";
  const { blob_sha256: hash } = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = 1").get(`acme-${sid}`) as { blob_sha256: string };
  const confirm = { v: 1, instance: "inst-a", scope: "acme", sid, n: 1, blob_sha256: hash, subject: { type: "entity", ref: `entity/${entity}` }, subject_label: "Erika Beispiel", at: "2026-11-01T12:01:00Z" };
  insert(db, "sealed_event", { entry_id: `acme-${sid}`, n: 1, blob_sha256: hash, kind: "confirm", at: confirm.at, by: `SHA256:${"E".repeat(43)}`, statement: canonicalJson(confirm), signature: SIGNATURE, reason_code: null });
  const draft = { scope: "acme", purpose: { code: "tax-filing", note: "Erfundene Notiz" }, refs: [{ ref: `groundnote:sealed/acme/${sid}@1` }], requesters: [anna.id], sinks: options.sinks ?? [SINK], max_releases: 50, not_after: new Date(NOW.getTime() + DAY).toISOString() };
  const drafted = await api(fx, "POST", "/v1/sealed/operations", draft);
  const { op } = (await body(drafted)) as { op: string };
  const text = readOperation(db, op)?.text ?? "";
  const signed = await api(fx, "POST", `/v1/sealed/operations/${op}/signature?scope=acme`, { signature: sshSign(keys.online, "groundnote-sealed-op", Buffer.from(text, "utf8")) });
  expect(signed.status).toBe(200);
  return Object.assign(fx, { sid, op, entity });
}

async function request(f: Ready): Promise<string> {
  const response = await api(f, "POST", `/v1/sealed/acme/${f.sid}/releases`, { operation: f.op, sink: SINK });
  expect(response.status).toBe(202);
  return ((await body(response)) as { release_id: string }).release_id;
}

function gate(f: Ready, options: { budget?: SpawnBudget; verify?: ChannelGate["verify"]; holders?: boolean } = {}): ChannelGate {
  const known = new Map([alwaysOn, interactive, stranger].map((h) => [h.id, h.auth.publicKey]));
  return {
    instance: "inst-a",
    keygen: KEYGEN,
    holder: (id) => {
      const key = options.holders === false ? undefined : known.get(id);
      return key === undefined ? undefined : { auth_key: key, revoked: false };
    },
    nonces: new NonceWindow(),
    strangers: new StrangerChecks(),
    budget: options.budget ?? new SpawnBudget(),
    verify: options.verify ?? verifySshSignature,
    now: () => f.clock.now,
    startedAt: new Date(NOW.getTime() - 60 * 60_000),
    chainKeys: () => new Set(),
  };
}

/** `beta` has no chain; a locked scope throws for its file and its epochs, as `epochsOf` of main.ts does. */
function deps(f: Ready, channelGate: ChannelGate, options: { locked?: readonly string[]; peer?: () => string; callers?: CallerStore; logs?: string[] } = {}): KeyholderChannelDeps {
  const scopeDb = (scope: string) => {
    if (options.locked?.includes(scope) === true) throw new ScopeLockedError(scope, "quick-check-failed");
    return f.stores.scopes.open(scope);
  };
  return {
    gate: channelGate, presence: new ChannelPresence(), scopes: ["beta", "acme"], epochs: (scope) => listEpochs(scopeDb(scope)), scopeDb, peer: options.peer ?? (() => "10.0.0.7"), callers: options.callers ?? new CallerStore(30_000),
    integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null }, log: jsonLogger((line) => options.logs?.push(line)),
    journals: new HolderJournals(f.stores.ops.db, jsonLogger((line) => options.logs?.push(line))),
  };
}

function headers(f: Ready, holder: { id: string; auth: SshTestKey }, method: string, path: string, payload: string | Buffer): Record<string, string> {
  const message = { v: 1, instance: "inst-a", holder: holder.id, method, path, body_sha256: sha256Hex(typeof payload === "string" ? Buffer.from(payload, "utf8") : payload), at: f.clock.now.toISOString(), nonce: randomBytes(32).toString("hex") };
  const bytes = Buffer.from(canonicalJson(message), "utf8");
  return { [CHANNEL_MESSAGE_HEADER]: bytes.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: Buffer.from(sshSign(holder.auth, SEALED_CHANNEL_NAMESPACE, bytes), "utf8").toString("base64"), "content-type": "application/json" };
}

type Channel = ReturnType<typeof createKeyholderChannelApp>;

async function call(f: Ready, channel: Channel, holder: { id: string; auth: SshTestKey }, method: string, path: string, payload: string | Buffer = ""): Promise<{ status: number; json: unknown }> {
  const init: RequestInit = { method, headers: headers(f, holder, method, path, payload) };
  if (method === "POST") init.body = payload;
  const response = await channel.request(path, init);
  const text = await response.text();
  return { status: response.status, json: text === "" ? null : JSON.parse(text) };
}

function outcomeOf(f: Ready, task: ReleaseTask, holder: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, instance: "inst-a", scope: "acme", holder, release_id: task.release_id, op: task.op, ref: task.ref, blob_sha256: task.blob_sha256, outcome: "released", reason: null, sink: task.sink, decided_at: f.clock.now.toISOString(), ...HEAD, ...change };
}

function signedBody(key: SshTestKey, namespace: string, statement: unknown): string {
  const signed = signStatement(key, namespace, statement);
  return JSON.stringify({ statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature });
}

async function fetchTask(f: Ready, channel: Channel): Promise<ReleaseTask> {
  const polled = await call(f, channel, alwaysOn, "GET", POLL);
  expect(polled.status).toBe(200);
  return ReleaseTask.parse(polled.json);
}

describe("GET /keyholder/v1/requests", () => {
  it("hands the request once to the always-on holder, every signed part verbatim, with expires_at and the operation's revocation", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    const id = await request(f);
    const db = f.stores.scopes.open("acme");
    const revoke = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: f.op, at: NOW.toISOString() });
    db.prepare("INSERT INTO sealed_operation_revoke (op, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, ?, ?, ?)").run(f.op, revoke, "sig-erfunden", `SHA256:${"x".repeat(43)}`, NOW.toISOString());
    const dates = canonicalJson({ v: 1, scope: "acme", sid: f.sid, n: 1 });
    db.prepare("INSERT INTO sealed_version_dates (entry_id, n, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, ?, ?, ?, ?)").run(`acme-${f.sid}`, 1, dates, "sig-dates", `SHA256:${"d".repeat(43)}`, NOW.toISOString());

    const task = await fetchTask(f, channel);
    const op = db.prepare("SELECT o.statement, s.signature FROM sealed_operation o JOIN sealed_operation_signature s USING (op) WHERE o.op = ?").get(f.op);
    const confirm = db.prepare("SELECT statement, signature FROM sealed_event WHERE entry_id = ?").get(`acme-${f.sid}`);
    const blob = db.prepare("SELECT blob, blob_sha256 FROM sealed_blob WHERE entry_id = ?").get(`acme-${f.sid}`) as { blob: Buffer; blob_sha256: string };
    expect(task).toEqual({
      scope: "acme", release_id: id, asked: `groundnote:sealed/acme/${f.sid}`, ref: `groundnote:sealed/acme/${f.sid}@1`, n: 1, op: f.op, sink: SINK,
      requester: { grant: f.anna.id, asserted_by: "host" }, requested_at: NOW.toISOString(), expires_at: new Date(NOW.getTime() + 5 * 60_000).toISOString(),
      tier: "standard", epoch: 1, blob_sha256: blob.blob_sha256, blob: blob.blob.toString("base64"), operation: op,
      revocations: [{ statement: revoke, signature: "sig-erfunden", received_at: NOW.toISOString() }], confirmation: confirm,
      valid_until: null, document_date: null, dates: { statement: dates, signature: "sig-dates" }, maps: [],
    });
    expect((await call(f, channel, alwaysOn, "GET", POLL)).status).toBe(204);
  });

  it("serves a request's maps verbatim up to the generation of the blob it serves, not the current one (16.19 4j-2)", async () => {
    const f = await ready();
    const db = f.stores.scopes.open("acme");
    const entryId = `acme-${f.sid}`;
    const first = await request(f);
    const second = ageBlob("erfunden neu versiegelt");
    const third = ageBlob("erfunden zweimal neu versiegelt");
    seedResealed(db, entryId, 1, second);
    seedResealed(db, entryId, 1, third);
    const before = readRelease(db, first);
    if (before === undefined) throw new Error("the request of generation 1 is stored");
    expect(releaseTask(db, "acme", before).maps).toEqual([]);
    const later = readRelease(db, await request(f));
    if (later === undefined) throw new Error("the request of generation 3 is stored");
    expect(later.blobSha256).toBe(sha256Hex(third));
    const stored = (sha: string): unknown => db.prepare("SELECT statement, signature FROM sealed_reseal_map WHERE new_sha256 = ?").get(sha);
    expect(releaseTask(db, "acme", later).maps).toEqual([stored(sha256Hex(second)), stored(sha256Hex(third))]);
  });

  it("hands nothing to a holder the epoch names as interactive, nor to one it does not name, nor after expires_at; dates null without a row", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    expect((await call(f, channel, interactive, "GET", POLL)).status).toBe(204);
    expect((await call(f, channel, stranger, "GET", POLL)).status).toBe(204);
    f.clock.now = new Date(NOW.getTime() + 5 * 60_000);
    expect((await call(f, channel, alwaysOn, "GET", POLL)).status).toBe(204);
    f.clock.now = NOW;
    await request(f);
    expect((await fetchTask(f, channel)).dates).toBeNull();
  });

  it("passes over a locked scope beside an open one, and hands nothing after a rebase voided the epoch", async () => {
    const f = await ready();
    await request(f);
    const locked = createKeyholderChannelApp(deps(f, gate(f), { locked: ["beta"] }));
    expect((await call(f, locked, alwaysOn, "GET", POLL)).status).toBe(200);
    await request(f);
    const db = f.stores.scopes.open("acme");
    const one = (db.prepare("SELECT statement FROM sealed_recipient_set WHERE tier = 'standard' AND epoch = 1").get() as { statement: string }).statement;
    const rebase = { ...(JSON.parse(one) as Record<string, unknown>), epoch: 2, created_at: "2026-11-05T11:30:00Z", supersedes: { base: 0, base_sha256: null, voided: [epochSha256(one)] } };
    sealedInsert(db, "sealed_recipient_set", { tier: "standard", epoch: 2, statement: canonicalJson(rebase), signature: SIGNATURE, signer_fingerprint: sshFingerprint(keys.online.publicKey), received_at: SEALED_AT });
    expect((await call(f, createKeyholderChannelApp(deps(f, gate(f))), alwaysOn, "GET", POLL)).status).toBe(204);
  });

  it("counts a second open poll apart from the window, and a re-seal request moves its hour's window refusals to the re-seal (#417)", async () => {
    const f = await ready();
    const channelDeps = deps(f, gate(f));
    const channel = createKeyholderChannelApp(channelDeps);
    const waiting = call(f, channel, alwaysOn, "GET", `${POLL}&wait=20`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await call(f, channel, alwaysOn, "GET", POLL)).toEqual({ status: 503, json: { error: "keyholder-busy" } });
    expect(await call(f, channel, alwaysOn, "GET", POLL)).toEqual({ status: 503, json: { error: "keyholder-busy" } });
    expect(channelDeps.presence.busyCount(alwaysOn.id, f.clock.now)).toEqual({ window: 0, reseal: 0, second_poll: 2 });
    await request(f);
    expect((await waiting).status).toBe(200);
    channelDeps.presence.busy(alwaysOn.id, f.clock.now, "window");
    expect(channelDeps.presence.busyCount(alwaysOn.id, f.clock.now)).toEqual({ window: 1, reseal: 0, second_poll: 2 });
    // Refused by the handler, but an authenticated re-seal request of the holder all the same.
    expect((await call(f, channel, alwaysOn, "POST", RESEAL_START_PATH, "{}")).status).toBe(400);
    expect(channelDeps.presence.busyCount(alwaysOn.id, f.clock.now)).toEqual({ window: 0, reseal: 1, second_poll: 2 });
  });

  it("bounds the poll: one open poll per holder, wait at most 30, and a new request ends a waiting poll at once", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    expect((await call(f, channel, alwaysOn, "GET", `${POLL}&wait=31`)).status).toBe(400);
    const started = Date.now();
    const waiting = call(f, channel, alwaysOn, "GET", `${POLL}&wait=20`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await call(f, channel, alwaysOn, "GET", POLL)).toEqual({ status: 503, json: { error: "keyholder-busy" } });
    const id = await request(f);
    const answer = await waiting;
    expect(answer.status).toBe(200);
    expect((answer.json as { release_id: string }).release_id).toBe(id);
    expect(Date.now() - started).toBeLessThan(10_000);
    const empty = Date.now();
    expect((await call(f, channel, alwaysOn, "GET", `${POLL}&wait=1`)).status).toBe(204);
    expect(Date.now() - empty).toBeGreaterThanOrEqual(900);
  });
});

describe("POST /keyholder/v1/outcomes and /deliveries", () => {
  it("over the real listener: the handed holder's outcome ends a waiting status call at once; once; the report only after released", async () => {
    const f = await ready();
    const tls = generateChannelTls(new Date());
    const { gate: channelGate, ...rest } = deps(f, gate(f));
    const listened = await openKeyholderChannel({ listen: { host: "127.0.0.1", port: 0 }, tls: () => ({ ok: true, tls }), deps: { gate: channelGate, ...rest } });
    if (listened.listener === null) throw new Error("the channel did not open");
    opened.push(listened.listener);
    const port = listened.listener.port;
    const send = async (path: string, method: string, payload = ""): Promise<{ status: number; json: unknown }> => {
      const answer = await https(port, path, method, headers(f, alwaysOn, method, path, payload), payload);
      return { status: answer.status, json: answer.body === "" ? null : JSON.parse(answer.body) };
    };
    const id = await request(f);
    const status = api(f, "GET", `/v1/sealed/releases/${id}?scope=acme&wait=30`).then((response) => ({ response, at: Date.now() }));
    const polled = await send(POLL, "GET");
    const task = ReleaseTask.parse(polled.json);
    const report = { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn.id, release_id: id, op: f.op, sink: SINK, delivered_at: NOW.toISOString() };
    expect(await send("/keyholder/v1/deliveries", "POST", signedBody(alwaysOn.signing, REPORT, report))).toEqual({ status: 400, json: { error: "sealed-report-invalid", reason: "sealed-report-not-released" } });

    const outcome = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id));
    const stored = await send("/keyholder/v1/outcomes", "POST", outcome);
    const storedAt = Date.now();
    expect(stored).toEqual({ status: 201, json: { stored: true } });
    const settled = await status;
    expect(settled.response.status).toBe(200);
    // With wait=30 the call ends at the outcome, far before its own deadline; no tighter bound under the load of a full run.
    expect(settled.at - storedAt).toBeLessThan(5000);
    expect(await send("/keyholder/v1/outcomes", "POST", outcome)).toEqual({ status: 200, json: { stored: false } });
    expect(await send("/keyholder/v1/outcomes", "POST", signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id, { outcome: "denied", reason: "user-denied" })))).toEqual({ status: 409, json: { error: "sealed-outcome-exists" } });

    expect(await send("/keyholder/v1/deliveries", "POST", signedBody(alwaysOn.signing, REPORT, report))).toEqual({ status: 201, json: { stored: true } });
    expect(await send("/keyholder/v1/deliveries", "POST", signedBody(alwaysOn.signing, REPORT, { ...report, delivered_at: new Date(NOW.getTime() + 1000).toISOString() }))).toEqual({ status: 409, json: { error: "sealed-report-exists" } });
    expect(readRelease(f.stores.scopes.open("acme"), id)).toMatchObject({ outcome: { outcome: "released", holder: alwaysOn.id }, report: { holder: alwaysOn.id } });
  });

  it("refuses an outcome of a holder the request was never handed to, an interactive one with a valid signing_key too, and one sent over another holder's channel", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    const task = await fetchTask(f, channel);
    const own = signedBody(interactive.signing, OUTCOME, outcomeOf(f, task, interactive.id));
    expect(await call(f, channel, interactive, "POST", "/keyholder/v1/outcomes", own)).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-holder" } });
    const alwaysOns = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id));
    expect(await call(f, channel, interactive, "POST", "/keyholder/v1/outcomes", alwaysOns)).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-holder" } });
    expect(readRelease(f.stores.scopes.open("acme"), task.release_id)?.outcome).toBeNull();
  });

  it("refuses an outcome signed with the holder's auth_key", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    const task = await fetchTask(f, channel);
    const byAuthKey = signedBody(alwaysOn.auth, OUTCOME, outcomeOf(f, task, alwaysOn.id));
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", byAuthKey)).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-not-a-signer" } });
    expect(readRelease(f.stores.scopes.open("acme"), task.release_id)?.outcome).toBeNull();
  });

  it("takes spooled outcomes below a later poll's head; a poll below the greater head stays a step back (16.18 4i-4a, R1, d5)", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    const first = await fetchTask(f, channel);
    await request(f);
    const second = await fetchTask(f, channel);
    // The spool sends the outcomes of lines 1 and 2 after a poll that came with 5 lines (R1 of the 4i-4a review).
    expect((await call(f, channel, alwaysOn, "GET", pollWith(5, "9".repeat(64), "8".repeat(64)))).status).toBe(204);
    const one = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, first, alwaysOn.id));
    const two = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, second, alwaysOn.id, { journal_lines: 2, journal_sha256: "7".repeat(64), journal_prev: HEAD.journal_sha256 }));
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", one)).toEqual({ status: 201, json: { stored: true } });
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", two)).toEqual({ status: 201, json: { stored: true } });
    // A poll below the greater head is a real step back, and the state_id stays refused.
    expect(await call(f, channel, alwaysOn, "GET", pollWith(4, "4".repeat(64), "3".repeat(64)))).toEqual({ status: 409, json: { error: "sealed-holder-journal-behind" } });
    expect(await call(f, channel, alwaysOn, "GET", pollWith(5, "9".repeat(64), "8".repeat(64)))).toEqual({ status: 409, json: { error: "sealed-holder-journal-behind" } });
  });

  it("answers an outcome whose journal stepped back behind the outcomes' head 409 (16.18 4i-4a, d4)", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    const first = await fetchTask(f, channel);
    await request(f);
    const second = await fetchTask(f, channel);
    const one = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, first, alwaysOn.id));
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", one)).toEqual({ status: 201, json: { stored: true } });
    const emptied = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, second, alwaysOn.id, { journal_lines: 0, journal_sha256: "0".repeat(64) }));
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", emptied)).toEqual({ status: 409, json: { error: "sealed-outcome-journal-behind" } });
    expect(readRelease(f.stores.scopes.open("acme"), second.release_id)?.outcome).toBeNull();
    expect(await call(f, channel, alwaysOn, "GET", POLL)).toEqual({ status: 409, json: { error: "sealed-holder-journal-behind" } });
  });

  it("holds the spawn place of the channel check through the outcome's own ssh-keygen", async () => {
    const f = await ready();
    let open: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    const verify: ChannelGate["verify"] = async (input) => {
      if (input.namespace === OUTCOME) await held;
      return verifySshSignature(input);
    };
    const channel = createKeyholderChannelApp(deps(f, gate(f, { budget: new SpawnBudget(2), verify })));
    await request(f);
    const task = await fetchTask(f, channel);
    const pending = call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await call(f, channel, alwaysOn, "GET", POLL)).toEqual({ status: 503, json: { error: "keyholder-busy" } });
    open?.();
    expect((await pending).status).toBe(201);
    expect((await call(f, channel, alwaysOn, "GET", POLL)).status).toBe(204);
  });

  it("counts each 503 keyholder-busy of a holder for doctor, and nothing for an answered request (#417)", async () => {
    const f = await ready();
    let open: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    const verify: ChannelGate["verify"] = async (input) => {
      if (input.namespace === OUTCOME) await held;
      return verifySshSignature(input);
    };
    const channelDeps = deps(f, gate(f, { budget: new SpawnBudget(2), verify }));
    const channel = createKeyholderChannelApp(channelDeps);
    await request(f);
    const task = await fetchTask(f, channel);
    expect(channelDeps.presence.busyCount(alwaysOn.id, f.clock.now)).toEqual({ window: 0, reseal: 0, second_poll: 0 });
    const pending = call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await call(f, channel, alwaysOn, "GET", POLL)).status).toBe(503);
    expect((await call(f, channel, alwaysOn, "GET", POLL)).status).toBe(503);
    expect(channelDeps.presence.busyCount(alwaysOn.id, f.clock.now)).toEqual({ window: 2, reseal: 0, second_poll: 0 });
    open?.();
    expect((await pending).status).toBe(201);
    expect((await call(f, channel, alwaysOn, "GET", POLL)).status).toBe(204);
    expect(channelDeps.presence.busyCount(alwaysOn.id, f.clock.now)).toEqual({ window: 2, reseal: 0, second_poll: 0 });
  });

  it("an integrity check answered 503 keyholder-busy beside the holder's own outcome refuses the release without a stop or an alarm (#414)", async () => {
    const f = await ready();
    let open: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    const verify: ChannelGate["verify"] = async (input) => {
      if (input.namespace === OUTCOME) await held;
      return verifySshSignature(input);
    };
    const channel = createKeyholderChannelApp(deps(f, gate(f, { budget: new SpawnBudget(2), verify })));
    await request(f);
    const task = await fetchTask(f, channel);
    const pending = call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const state = openState({ dir: join(tempDir("holder-busy-"), "state"), instance: "inst-a", holder: alwaysOn.id, now: f.clock.now, uid: process.getuid?.() ?? -1, host: { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) } });
    const events: EventInput[] = [];
    const warnings: { event: string; fields: unknown }[] = [];
    const once = new BoundedOnce();
    const integrity = new IntegrityGate({
      state,
      instance: "inst-a",
      keygen: KEYGEN,
      now: () => f.clock.now,
      log: { info: () => undefined, warn: (event, fields) => warnings.push({ event, fields }), error: () => undefined },
      fetch: async () => {
        const answer = await call(f, channel, alwaysOn, "GET", INTEGRITY_PATH);
        return { status: answer.status, body: answer.json };
      },
      send: (sent) => {
        events.push(...sent);
        return Promise.resolve();
      },
      first: (key) => once.first(key),
      holderKeys: [],
    });
    const signal = new AbortController().signal;
    expect(await integrityGate(integrity, signal)).toBe("busy");
    expect(await integrity.round(signal)).toEqual({ result: "failed", cause: "busy" });
    expect([...readStops(state.dir).stops.values()]).toEqual([]);
    expect(events).toEqual([]);
    expect(warnings).toEqual([
      { event: "holder-integrity-failed", fields: { cause: "busy" } },
      { event: "holder-integrity-failed", fields: { cause: "busy" } },
    ]);
    open?.();
    expect((await pending).status).toBe(201);
  });

  it("answers a scope that does not name the holder, or lies outside the sealed scopes, like an unknown request; a locked one 503", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    const task = await fetchTask(f, channel);
    for (const scope of ["beta", "gamma"]) {
      const body = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id, { scope }));
      expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", body), scope).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-unknown" } });
    }
    const report = { v: 1, instance: "inst-a", scope: "beta", holder: alwaysOn.id, release_id: task.release_id, op: f.op, sink: SINK, delivered_at: NOW.toISOString() };
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/deliveries", signedBody(alwaysOn.signing, REPORT, report))).toEqual({ status: 400, json: { error: "sealed-report-invalid", reason: "sealed-report-unknown" } });
    const strangers = signedBody(stranger.signing, OUTCOME, outcomeOf(f, task, stranger.id));
    expect(await call(f, channel, stranger, "POST", "/keyholder/v1/outcomes", strangers)).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-unknown" } });
    const strangerReport = { ...report, scope: "acme", holder: stranger.id };
    expect(await call(f, channel, stranger, "POST", "/keyholder/v1/deliveries", signedBody(stranger.signing, REPORT, strangerReport))).toEqual({ status: 400, json: { error: "sealed-report-invalid", reason: "sealed-report-unknown" } });
    const locked = createKeyholderChannelApp(deps(f, gate(f), { locked: ["acme"] }));
    expect(await call(f, locked, alwaysOn, "POST", "/keyholder/v1/outcomes", signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)))).toEqual({ status: 503, json: { error: "scope-locked" } });
  });

  it("marks a request expired itself when an outcome comes after the grace, before any process", async () => {
    const f = await ready();
    let spawned = 0;
    const verify: ChannelGate["verify"] = (input) => {
      if (input.namespace === OUTCOME) spawned += 1;
      return verifySshSignature(input);
    };
    const channel = createKeyholderChannelApp(deps(f, gate(f, { verify })));
    await request(f);
    const task = await fetchTask(f, channel);
    f.clock.now = new Date(NOW.getTime() + 10 * 60_000);
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)))).toEqual({ status: 409, json: { error: "sealed-outcome-exists" } });
    expect(spawned).toBe(0);
    expect(readRelease(f.stores.scopes.open("acme"), task.release_id)?.outcome?.outcome).toBe("expired");
  });

  it("serves only the canonical form of a path: a percent-encoded outcomes path is refused before the channel check", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    const task = await fetchTask(f, channel);
    const path = "/keyholder/v1/%6Futcomes";
    expect(await call(f, channel, alwaysOn, "POST", path, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)))).toEqual({ status: 400, json: { error: "validation-failed" } });
    expect(readRelease(f.stores.scopes.open("acme"), task.release_id)?.outcome).toBeNull();
  });

  it("gives the kept spawn place back when a step after the channel check throws", async () => {
    const f = await ready();
    let throwOnce = true;
    const peer = (): string => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("invented failure");
      }
      return "10.0.0.7";
    };
    const channel = createKeyholderChannelApp(deps(f, gate(f), { peer }));
    expect((await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", "{}")).status).toBe(500);
    expect((await call(f, channel, alwaysOn, "GET", POLL)).status).toBe(204);
  });

  it("refuses a plaintext part inside the JSON, and a frame with a part for a sink other than caller (4g-4)", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f)));
    await request(f);
    const task = await fetchTask(f, channel);
    const signed = JSON.parse(signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id))) as Record<string, string>;
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", JSON.stringify({ ...signed, value: VALUE }))).toEqual({ status: 400, json: { error: "validation-failed" } });
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/outcomes", `${JSON.stringify(signed)}\n${VALUE}`)).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } });
    expect(readRelease(f.stores.scopes.open("acme"), task.release_id)?.outcome).toBeNull();
  });
});

describe("the locks stay", () => {
  it("no path serves without an enrolled holder, and no listener opens without sealed.channel", async () => {
    const f = await ready();
    const channel = createKeyholderChannelApp(deps(f, gate(f, { holders: false })));
    await request(f);
    for (const [method, path] of [["GET", "/keyholder/v1/requests"], ["POST", "/keyholder/v1/outcomes"], ["POST", "/keyholder/v1/deliveries"]] as const) {
      expect(await call(f, channel, alwaysOn, method, path, method === "POST" ? "{}" : ""), path).toEqual({ status: 401, json: { error: "keyholder-auth" } });
    }
    const off = await openKeyholderChannel({ listen: undefined, tls: () => ({ ok: false, code: "sealed-channel-tls-missing", detail: "" }), deps: deps(f, gate(f)) });
    expect(off).toEqual({ status: { state: "off" }, listener: null, detail: null });
  });
});

// The sink `caller` (architecture.md §16.14 4g, §16.17 4g-4): the holder's frame carries the value beside the signed
// outcome; the host holds it in memory for the requesting grant's one fetch. The value below is invented.
describe("the sink caller", () => {
  const MARKER = "ERFUNDEN-AUSGABE-7781";
  /** The marker as hex, so a failed comparison shows the bytes, never a decoded string. */
  const HEX = Buffer.from(MARKER, "utf8").toString("hex");
  const BOB = "bob@example.org";
  const OUTCOMES = "/keyholder/v1/outcomes";

  async function callerReady(options: { autoWait?: number; perGrant?: number; rights?: Right[]; value?: () => string } = {}): Promise<{ f: Ready; channel: Channel; observed: Buffer[]; answers: Uint8Array[]; logs: string[]; callers: CallerStore }> {
    const observed: Buffer[] = [];
    const answers: Uint8Array[] = [];
    const logs: string[] = [];
    const callers = new CallerStore(30_000, {
      observe: (value) => observed.push(value), observeAnswer: (copy) => answers.push(copy),
      ...(options.perGrant === undefined ? {} : { perGrant: options.perGrant }),
    });
    const f = await ready({
      sinks: ["caller", SINK], callerStore: callers,
      ...(options.autoWait === undefined ? {} : { autoWait: options.autoWait }), ...(options.rights === undefined ? {} : { rights: options.rights }),
      ...(options.value === undefined ? {} : { value: options.value }),
    });
    return { f, channel: createKeyholderChannelApp(deps(f, gate(f), { callers, logs })), observed, answers, logs, callers };
  }

  function postBytes(port: number, path: string, headers: Record<string, string>, payload: Buffer): Promise<number> {
    return new Promise((resolve, reject) => {
      const sent = httpsRequest({ host: "127.0.0.1", port, path, method: "POST", headers, rejectUnauthorized: false }, (res) => {
        res.resume();
        res.on("end", () => {
          resolve(res.statusCode ?? 0);
        });
      });
      sent.on("error", reject);
      sent.end(payload);
    });
  }

  it("S5: over a real listener every byte arrives and the answer's own copy is zeroed once it was sent", async () => {
    const { f, channel, answers } = await callerReady();
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).status).toBe(201);
    const server = await listen(f.app.fetch, "127.0.0.1", 0);
    opened.push(server);
    const jwt = await f.sign({ email: ANNA }, { aud: AUD.api, issuedAtInS: 0, expiresInS: 300 });
    const answer = await fetch(`http://127.0.0.1:${String(server.port)}/v1/sealed/releases/${id}?scope=acme`, { headers: { "cf-access-jwt-assertion": jwt } });
    expect(answer.status).toBe(200);
    expect(Buffer.from(await answer.arrayBuffer()).toString("hex")).toBe(HEX);
    expect(answers).toHaveLength(1);
    await vi.waitFor(() => {
      expect(answers[0]?.every((byte) => byte === 0)).toBe(true);
    });
  });

  it("S4: over the real channel listener every body is zeroed after its answer, also one the channel check refuses", async () => {
    const { f, callers } = await callerReady();
    const bodies: Uint8Array[] = [];
    const tls = generateChannelTls(new Date());
    const { gate: channelGate, ...rest } = deps(f, gate(f), { callers });
    const listened = await openKeyholderChannel({ listen: { host: "127.0.0.1", port: 0 }, tls: () => ({ ok: true, tls }), deps: { gate: channelGate, ...rest, observeBody: (bytes) => bodies.push(bytes) } });
    if (listened.listener === null) throw new Error("the channel did not open");
    opened.push(listened.listener);
    const port = listened.listener.port;
    await requestCaller(f);
    const polled = await https(port, POLL, "GET", headers(f, alwaysOn, "GET", POLL, ""));
    const task = ReleaseTask.parse(JSON.parse(polled.body));
    const sent = frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8"));
    const forged = { ...headers(f, alwaysOn, "POST", OUTCOMES, sent), [CHANNEL_SIGNATURE_HEADER]: headers(f, stranger, "POST", OUTCOMES, sent)[CHANNEL_SIGNATURE_HEADER] ?? "" };
    expect(await postBytes(port, OUTCOMES, forged, sent)).toBe(401);
    expect(await postBytes(port, OUTCOMES, headers(f, alwaysOn, "POST", OUTCOMES, sent), sent)).toBe(201);
    const posted = bodies.filter((bytes) => bytes.length > 0);
    expect(posted).toHaveLength(2);
    for (const bytes of posted) expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  it("S6: a throwing body seam does not keep the channel from zeroing the body", async () => {
    const { f, callers } = await callerReady();
    const seen: Uint8Array[] = [];
    const channel = createKeyholderChannelApp({
      ...deps(f, gate(f), { callers }),
      observeBody: (bytes) => {
        seen.push(bytes);
        throw new Error("erfundener Fehler der Naht");
      },
    });
    const sent = Buffer.concat([Buffer.from("{}\n", "utf8"), Buffer.from(MARKER, "utf8")]);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, sent)).status).toBe(500);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.length).toBe(sent.length);
    expect(seen[0]?.every((byte) => byte === 0)).toBe(true);
  });

  async function requestCaller(f: Ready): Promise<string> {
    const response = await api(f, "POST", `/v1/sealed/acme/${f.sid}/releases`, { operation: f.op, sink: "caller" });
    expect(response.status).toBe(202);
    return ((await body(response)) as { release_id: string }).release_id;
  }

  function frame(key: SshTestKey, statement: unknown, part: Buffer): Buffer {
    return Buffer.concat([Buffer.from(signedBody(key, OUTCOME, statement), "utf8"), Buffer.from("\n", "utf8"), part]);
  }

  const status = (f: Ready, id: string, email = ANNA): Promise<Response> => api(f, "GET", `/v1/sealed/releases/${id}?scope=acme`, undefined, email);
  const zeroed = (value: Buffer | undefined): boolean => value !== undefined && value.length > 0 && value.every((byte) => byte === 0);
  const fetchRow = (f: Ready, id: string): unknown => f.stores.scopes.open("acme").prepare("SELECT holder_id, statement, signature, delivered_at FROM sealed_release_delivery WHERE release_id = ?").get(id);

  it("hands the value once to its grant as bytes with no-store, writes the unsigned row and zeroes the held buffer", async () => {
    const { f, channel, observed } = await callerReady();
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).toEqual({ status: 201, json: { stored: true } });
    // The same frame again stores nothing and holds no second copy.
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).toEqual({ status: 200, json: { stored: false } });
    expect(observed).toHaveLength(1);
    expect(observed[0]?.equals(Buffer.from(MARKER, "utf8"))).toBe(true);
    const first = await status(f, id);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/octet-stream");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("groundnote-handling")).toBe("do-not-store");
    expect(Buffer.from(await first.arrayBuffer()).toString("hex")).toBe(HEX);
    expect(zeroed(observed[0])).toBe(true);
    expect(fetchRow(f, id)).toEqual({ holder_id: null, statement: null, signature: null, delivered_at: NOW.toISOString() });
    const second = await status(f, id);
    expect(second.status).toBe(410);
    expect(second.headers.get("content-type")).toContain("application/json");
    expect((await body(second)).error).toBe("release-consumed");
  });

  it("a waiting POST and a waiting GET at once get the value exactly once", async () => {
    const { f, channel } = await callerReady({ autoWait: 5 });
    const posting = api(f, "POST", `/v1/sealed/acme/${f.sid}/releases`, { operation: f.op, sink: "caller" });
    const polled = await call(f, channel, alwaysOn, "GET", `${POLL}&wait=5`);
    expect(polled.status).toBe(200);
    const task = ReleaseTask.parse(polled.json);
    const getting = api(f, "GET", `/v1/sealed/releases/${task.release_id}?scope=acme&wait=5`);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).status).toBe(201);
    const answers = await Promise.all([posting, getting]);
    const read = await Promise.all(answers.map(async (r) => ({ status: r.status, bytes: Buffer.from(await r.arrayBuffer()) })));
    expect(read.map((r) => r.status).sort()).toEqual([200, 410]);
    expect(read.find((r) => r.status === 200)?.bytes.toString("hex")).toBe(HEX);
    expect(JSON.parse(read.find((r) => r.status === 410)?.bytes.toString("utf8") ?? "{}")).toMatchObject({ error: "release-consumed" });
  });

  it("another grant gets the same 404 release-unknown as an unknown id, without read too, and the value stays for its own", async () => {
    const { f, channel, observed } = await callerReady();
    f.person(BOB, ["acme"], ["sealed-release"]);
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).status).toBe(201);
    const foreign = await status(f, id, BOB);
    const unknown = await status(f, "rel-zzzzzzzzzzzz");
    expect([foreign.status, unknown.status]).toEqual([404, 404]);
    expect(await foreign.text()).toBe(await unknown.text());
    expect(observed[0]?.equals(Buffer.from(MARKER, "utf8"))).toBe(true);
    expect(fetchRow(f, id)).toBeUndefined();
    expect(Buffer.from(await (await status(f, id)).arrayBuffer()).toString("hex")).toBe(HEX);
  });

  it("after delivery_ttl_s the value is zeroed and the fetch is 410 release-expired, without a row", async () => {
    const { f, channel, observed } = await callerReady();
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).status).toBe(201);
    f.clock.now = new Date(NOW.getTime() + 30_000);
    const late = await status(f, id);
    expect(late.status).toBe(410);
    expect((await body(late)).error).toBe("release-expired");
    expect(zeroed(observed[0])).toBe(true);
    expect(fetchRow(f, id)).toBeUndefined();
  });

  it("takes a value only from the holder handed the request, only beside its released outcome for caller, only before the grace", async () => {
    const { f, channel, observed } = await callerReady();
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    const part = (): Buffer => Buffer.from(MARKER, "utf8");
    expect(await call(f, channel, interactive, "POST", OUTCOMES, frame(interactive.signing, outcomeOf(f, task, interactive.id), part()))).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-holder" } });
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)))).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } });
    const denied = outcomeOf(f, task, alwaysOn.id, { outcome: "denied", reason: "user-denied" });
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, denied, part()))).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } });
    expect(await call(f, channel, alwaysOn, "POST", "/keyholder/v1/deliveries", Buffer.concat([Buffer.from("{}\n", "utf8"), part()]))).toEqual({ status: 400, json: { error: "validation-failed" } });
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, Buffer.concat([Buffer.from(signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id)), "utf8"), Buffer.from("\n", "utf8")]))).toEqual({ status: 400, json: { error: "validation-failed" } });
    f.clock.now = new Date(Date.parse(task.expires_at) + EXPIRY_GRACE_MS);
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), part()))).toEqual({ status: 409, json: { error: "sealed-outcome-exists" } });
    expect(observed).toEqual([]);
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome?.outcome).toBe("expired");
  });

  it("k1 A (16.18 4i-6a, w14): repeat and grace before the part; without its part 400 before the grace, 409 at it, the same bytes 200", async () => {
    const { f, channel, observed } = await callerReady();
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    const head = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(f, task, alwaysOn.id));
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, head)).toEqual({ status: 400, json: { error: "sealed-outcome-invalid", reason: "sealed-outcome-part" } });
    // The spool sends the same outcome later without its part: at the grace it meets the `expired` row and is dropped.
    f.clock.now = new Date(Date.parse(task.expires_at) + EXPIRY_GRACE_MS);
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, head)).toEqual({ status: 409, json: { error: "sealed-outcome-exists" } });
    expect(observed).toEqual([]);
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome?.outcome).toBe("expired");

    // Stored with its part, the same bytes again without one are the repeat: 200, nothing held twice.
    const stored = await callerReady();
    const other = await requestCaller(stored.f);
    const handed = await fetchTask(stored.f, stored.channel);
    const signedHead = signedBody(alwaysOn.signing, OUTCOME, outcomeOf(stored.f, handed, alwaysOn.id));
    const withPart = Buffer.concat([Buffer.from(signedHead, "utf8"), Buffer.from("\n", "utf8"), Buffer.from(MARKER, "utf8")]);
    expect((await call(stored.f, stored.channel, alwaysOn, "POST", OUTCOMES, withPart)).status).toBe(201);
    expect(await call(stored.f, stored.channel, alwaysOn, "POST", OUTCOMES, signedHead)).toEqual({ status: 200, json: { stored: false } });
    expect(stored.observed).toHaveLength(1);
    expect(readRelease(stored.f.stores.scopes.open("acme"), other)?.outcome?.outcome).toBe("released");
  });

  it("refuses a part beyond the value bound and a body beyond the channel limit with 413, before anything is held", async () => {
    const { f, channel, observed } = await callerReady();
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    const statement = outcomeOf(f, task, alwaysOn.id);
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, statement, Buffer.alloc(CALLER_PART_MAX_BYTES + 1, 0x41)))).toEqual({ status: 413, json: { error: "payload-too-large" } });
    expect(await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, statement, Buffer.alloc(70 * 1024, 0x41)))).toEqual({ status: 413, json: { error: "payload-too-large" } });
    expect(observed).toEqual([]);
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome).toBeNull();
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, statement, Buffer.alloc(CALLER_PART_MAX_BYTES, 0x41)))).status).toBe(201);
  });

  it("a full store refuses the outcome with 503 caller-store-full and stores no row; a fetch frees the place", async () => {
    const { f, channel, observed } = await callerReady({ perGrant: 1 });
    await requestCaller(f);
    await requestCaller(f);
    // Both were asked at the same instant, so the hand-over order follows the random ids.
    const one = await fetchTask(f, channel);
    const two = await fetchTask(f, channel);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, one, alwaysOn.id), Buffer.from(MARKER, "utf8")))).status).toBe(201);
    const refused = (): Promise<{ status: number; json: unknown }> => call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, two, alwaysOn.id), Buffer.from(MARKER, "utf8")));
    expect(await refused()).toEqual({ status: 503, json: { error: "caller-store-full" } });
    expect(readRelease(f.stores.scopes.open("acme"), two.release_id)?.outcome).toBeNull();
    expect(observed).toHaveLength(1);
    expect((await status(f, one.release_id)).status).toBe(200);
    expect((await refused()).status).toBe(201);
  });

  it("the value is in no log, access line, table, scope or ops file and no export", async () => {
    const { f, channel, logs } = await callerReady();
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).status).toBe(201);
    expect((await status(f, id)).status).toBe(200);
    expect((await status(f, id)).status).toBe(410);
    const marker = Buffer.from(MARKER, "utf8");
    expect(JSON.stringify([f.logs, logs])).not.toContain(MARKER);
    const scope = f.stores.scopes.open("acme");
    for (const db of [scope, f.stores.ops.db]) {
      for (const file of [db.name, `${db.name}-wal`]) if (existsSync(file)) expect(readFileSync(file).includes(marker), file).toBe(false);
    }
    const exported = buildExport(scope, { zone: "Europe/Berlin", now: NOW });
    for (const file of exported.files) expect(file.content.includes(marker), file.name).toBe(false);
  });

  /** A request of the grant released to `caller` with the invented value held for it. */
  async function released(options: { rights?: Right[] } = {}): Promise<{ f: Ready; id: string; observed: Buffer[] }> {
    const { f, channel, observed } = await callerReady(options);
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(MARKER, "utf8")))).status).toBe(201);
    return { f, id, observed };
  }

  it("R2: a requester with sealed-release and without read gets its own value", async () => {
    const { f, id } = await released({ rights: ["sealed-write", "sealed-release"] });
    const answer = await status(f, id);
    expect(answer.status).toBe(200);
    expect(Buffer.from(await answer.arrayBuffer()).toString("hex")).toBe(HEX);
  });

  it("S1: HEAD answers 405 and takes nothing, so the GET after it gets the value", async () => {
    const { f, id, observed } = await released();
    const head = await api(f, "HEAD", `/v1/sealed/releases/${id}?scope=acme`);
    expect(head.status).toBe(405);
    expect(zeroed(observed[0])).toBe(false);
    expect(fetchRow(f, id)).toBeUndefined();
    expect(Buffer.from(await (await status(f, id)).arrayBuffer()).toString("hex")).toBe(HEX);
  });

  it("S2: a caller that went away takes nothing, and the value stays for its next fetch", async () => {
    const { f, id, observed } = await released();
    const gone = new AbortController();
    gone.abort();
    const answer = await api(f, "GET", `/v1/sealed/releases/${id}?scope=acme`, undefined, ANNA, gone.signal);
    expect(answer.headers.get("content-type")).toContain("application/json");
    expect(zeroed(observed[0])).toBe(false);
    expect(fetchRow(f, id)).toBeUndefined();
    expect(Buffer.from(await (await status(f, id)).arrayBuffer()).toString("hex")).toBe(HEX);
  });

  describe("decision 10: a value withdrawn between outcome and fetch is zeroed and refused", () => {
    const revoke = (f: Ready): void => {
      const statement = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: f.op, at: NOW.toISOString() });
      f.stores.scopes.open("acme").prepare("INSERT INTO sealed_operation_revoke (op, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, ?, ?, ?)").run(f.op, statement, "sig-erfunden", `SHA256:${"x".repeat(43)}`, NOW.toISOString());
    };
    const lock = (f: Ready): void => {
      const statement = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "lock", target: f.sid, at: "2026-11-02T10:00:00Z" });
      insert(f.stores.scopes.open("acme"), "sealed_event", { entry_id: `acme-${f.sid}`, n: null, blob_sha256: null, kind: "lock", at: "2026-11-02T10:00:00Z", by: `SHA256:${"E".repeat(43)}`, statement, signature: SIGNATURE, reason_code: null });
    };
    const archive = (f: Ready): void => {
      insert(f.stores.scopes.open("acme"), "entity_version", {
        id: f.entity, type: "person", name: "Erika Beispiel", aliases: "[]", parent_id: null, valid_from: "2026-11-01", valid_to: "2026-11-02", evidence: null,
        changed_at: "2026-11-02T11:00:00Z", reason: "archived by a person", version: 3, status: "archived", change: "archive", channel: "approval", changed_by: "person:1",
      });
    };
    const cases: [string, (f: Ready) => void, [number, string], [number, string]][] = [
      ["a revoked operation", revoke, [403, "operation-revoked"], [403, "operation-revoked"]],
      ["a locked entry", lock, [423, "sealed-locked"], [403, "release-denied"]],
      ["an archived subject", archive, [409, "sealed-subject-archived"], [403, "release-denied"]],
    ];
    for (const [name, change, withRead, withoutRead] of cases) {
      it(name, async () => {
        for (const [rights, expected] of [[undefined, withRead], [["sealed-write", "sealed-release"] satisfies Right[], withoutRead]] as const) {
          const { f, id, observed } = await released(rights === undefined ? {} : { rights: [...rights] });
          change(f);
          const answer = await status(f, id);
          const json = await body(answer);
          expect([answer.status, json.error], name).toEqual(expected);
          if (rights !== undefined) expect(json.reason).toBeUndefined();
          expect(zeroed(observed[0])).toBe(true);
          expect(fetchRow(f, id)).toBeUndefined();
        }
      });
    }
  });

  it("the locks stay: without the block nothing is asked, and without a holder a request only expires", async () => {
    const clock = { now: NOW };
    const off = await accessApp(["acme"], { now: () => clock.now, config: { instance: "inst-a", scopes: [{ name: "acme", providers_allowed: [] }] } });
    fixtures.push(off);
    off.person(ANNA, ["acme"], ["read", "sealed-release"]);
    const offReady = Object.assign(off, { clock });
    expect((await body(await api(offReady, "POST", "/v1/sealed/acme/s0001/releases", { operation: "op-aaaaaaaaaaaa", sink: "caller" }))).error).toBe("sealed-off");
    const { f, observed } = await callerReady();
    const id = await requestCaller(f);
    expect((await status(f, id)).status).toBe(202);
    f.clock.now = new Date(NOW.getTime() + 11 * 60_000);
    expect((await body(await status(f, id))).error).toBe("release-expired");
    expect(observed).toEqual([]);
  });

  /*
   * Spike S6 (architecture.md §16.12): whether a value stays reachable as a JavaScript string on the host, for the host's
   * own seal path of a JSON value and for a caller delivery. Only on demand (GN_SPIKE_S6=1), since each heap snapshot
   * takes seconds. A snapshot collects garbage first and stores each string content once, so a count is the number of
   * distinct reachable strings holding the value, not of copies; it holds no bytes of buffers, and a copy already
   * unreachable is not in it. The needles stay bytes in the test; the value string and the JSON body are made by the
   * test client, in the same heap, so a copy the client kept would count against the host. Each snapshot holds the
   * worker's whole heap, its environment included, so it is deleted once counted.
   */
  it.runIf(process.env.GN_SPIKE_S6 === "1")("S6: finds no reachable string holding a sealed or a delivered value", { timeout: 180_000 }, async () => {
    const needle = (label: string): Buffer => Buffer.concat([Buffer.from(`ERFUNDEN-S6-${label}-`, "utf8"), Buffer.from(randomBytes(12).toString("hex"), "utf8")]);
    const sealNeedle = needle("SEAL");
    const callerNeedle = needle("CALLER");
    const dir = mkdtempSync(join(tmpdir(), "groundnote-s6-"));
    const count = (file: string, bytes: Buffer): number => {
      const heap = readFileSync(file);
      let n = 0;
      for (let at = heap.indexOf(bytes); at >= 0; at = heap.indexOf(bytes, at + 1)) n += 1;
      return n;
    };
    const rows: Record<string, unknown>[] = [];
    const snapshot = (step: string, controls: Record<string, Buffer> = {}): void => {
      const file = writeHeapSnapshot(join(dir, `${step}.heapsnapshot`));
      const seen = Object.fromEntries(Object.entries(controls).map(([name, bytes]) => [name, count(file, bytes)]));
      rows.push({ step, seal_strings: count(file, sealNeedle), caller_strings: count(file, callerNeedle), ...seen });
      rmSync(file);
    };
    // Controls: a string held while the snapshot is taken must be found; a snapshot writes no bytes of a Buffer.
    const stringNeedle = needle("STRING");
    const bufferNeedle = needle("BUFFER");
    const heldString = { value: stringNeedle.toString("utf8") };
    const heldBuffer = Buffer.from(bufferNeedle);
    snapshot("controls", { held_string: stringNeedle, held_buffer: bufferNeedle });
    expect([heldString.value.length, heldBuffer.length]).toEqual([stringNeedle.length, bufferNeedle.length]);
    snapshot("baseline");
    const { f, channel } = await callerReady({ value: () => sealNeedle.toString("utf8") });
    snapshot("after-seal");
    const id = await requestCaller(f);
    const task = await fetchTask(f, channel);
    expect((await call(f, channel, alwaysOn, "POST", OUTCOMES, frame(alwaysOn.signing, outcomeOf(f, task, alwaysOn.id), Buffer.from(callerNeedle)))).status).toBe(201);
    snapshot("caller-held");
    const fetched = await status(f, id);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(callerNeedle)).toBe(true);
    snapshot("caller-fetched");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    snapshot("after-2s");
    rmdirSync(dir);
    writeFileSync(process.env.GN_SPIKE_S6_OUT ?? join(tmpdir(), "groundnote-s6.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    expect(rows[0]).toMatchObject({ held_string: 1, held_buffer: 0 });
    expect(rows.filter((row) => row.seal_strings !== 0 || row.caller_strings !== 0)).toEqual([]);
  });
});
