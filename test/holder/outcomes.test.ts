import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { HolderClient, type ChannelAnswer } from "../../src/holder/client.js";
import { OUTCOME_SPOOL, outcomeSigner, ReleaseOutcomes, type OutcomeSignPort } from "../../src/holder/outcomes.js";
import { applyChains, type ChannelEpoch } from "../../src/holder/pins.js";
import { ReleaseDecisions } from "../../src/holder/release.js";
import { HeldRevocations, verifyBySshKeygen } from "../../src/holder/revocations.js";
import { openState, SignedLine, type OpenedState } from "../../src/holder/state.js";
import type { Listener } from "../../src/http/listen.js";
import { openKeyholderChannel, type KeyholderChannelDeps } from "../../src/http/keyholder-channel.js";
import { generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { generateChannelTls, type ChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { listEpochs } from "../../src/sealed/chain-store.js";
import { ChannelPresence, NonceWindow, ReleaseTask, SpawnBudget } from "../../src/sealed/channel.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { HolderJournals } from "../../src/sealed/holder-journal.js";
import { readOperation } from "../../src/sealed/operations.js";
import { readRelease } from "../../src/sealed/releases.js";
import { sshFingerprint, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { SealedReleaseOutcome, type RecipientSet } from "../../src/sealed/statements.js";
import { seedEntity } from "../graph/support.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { holderId, KEYGEN, recipientEntry, signStatement, sshKey, sshSign, type SshTestKey } from "../helpers/sealed-keys.js";
import { insert, NOW, tempDir } from "../support/db.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { stateInput } from "./direct-fixtures.js";
import { holderConfig } from "./client-fixtures.js";
import { x25519Decrypter } from "./x25519-decrypt.js";

// The signed outcome and its spool on the always-on holder (architecture.md §16.18 4i-4b): the holder's decisions of
// 4i-2 and 4i-3 on requests a fake host hands over the real channel listener of 4i-4a, which checks every outcome and its
// journal head. The sink is a stub; `endpoint` comes with 4i-4c. Names, grants, holders, keys and values are invented.

const ANNA = "anna@example.org";
const VALUE = "ERFUNDEN-TESTWERT-4471";
const SINK = "endpoint:tax-office";
const DAY = 24 * 60 * 60_000;
const ZEROS = "0".repeat(64);
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "note-id": { form: "value" } },
  purposes: { "tax-filing": { basis: "art-6-1-c" } },
  release: { auto_wait_s: 0, delivery_ttl_s: 30 },
};

let keys: ChainKeys;
let own: KeyIdentity;
let tls: ChannelTls;
/** The always-on holder: its `signing_key` and age recipient stand in the standard epoch, its `auth_key` in `key_holder`. */
let alwaysOn: { id: string; signing: SshTestKey; auth: SshTestKey };

beforeAll(async () => {
  own = await generateKey();
  const base = await chainKeys();
  alwaysOn = { id: holderId(), signing: sshKey("ed25519"), auth: sshKey("ed25519") };
  keys = { ...base, alwaysOn: recipientEntry("always-on", own.recipient, alwaysOn.signing.publicKey, alwaysOn.id) };
  tls = generateChannelTls(new Date());
});

const fixtures: AppFixture[] = [];
const listeners: Listener[] = [];
const states: OpenedState[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) f.close();
  for (const listener of listeners.splice(0)) await listener.close();
  for (const state of states.splice(0)) await close(state);
});

interface Host extends AppFixture {
  clock: { now: Date };
  anna: string;
  sid: string;
  op: string;
}

async function api(f: Host | (AppFixture & { clock: { now: Date } }), method: string, path: string, payload?: unknown): Promise<Response> {
  const moved = Math.floor((f.clock.now.getTime() - NOW.getTime()) / 1000);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.api, issuedAtInS: moved, expiresInS: moved + 300 });
  return f.app.request(path, { method, headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
}

/** `acme` with the chains the holder pins, one value with a signer's confirmation, under a signed operation. */
async function host(): Promise<Host> {
  const clock = { now: NOW };
  const f = await accessApp(["acme", "beta"], { now: () => clock.now, config: { instance: "inst-a", scopes: [{ name: "acme", providers_allowed: [] }, { name: "beta", providers_allowed: [] }], sealed: SEALED } });
  fixtures.push(f);
  const anna = f.person(ANNA, ["acme"], ["read", "sealed-write", "sealed-release", "decide"]);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  insert(db, "review", { seq: 1, id: "acme-r0001", target: `entity/${entity}@2`, verdict: "confirm", via: "single", decided_by: "person:1", decided_by_identity: ANNA, decided_at: "2026-11-01T11:00:00Z", reason: null, new_version: null });
  await pinEpoch(db, keys, strictSet(keys, 1));
  await pinEpoch(db, keys, standardSet(keys, 1, 1));
  const fx = Object.assign(f, { clock });
  const created = await api(fx, "POST", "/v1/sealed", { scope: "acme", kind: "note-id", subject: { type: "entity", ref: `entity/${entity}` }, value: VALUE });
  expect(created.status).toBe(201);
  const sid = /\/(s\d+)@/.exec(((await body(created)) as { ref: string }).ref)?.[1] ?? "";
  const { blob_sha256: hash } = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = 1").get(`acme-${sid}`) as { blob_sha256: string };
  const confirm = { v: 1, instance: "inst-a", scope: "acme", sid, n: 1, blob_sha256: hash, subject: { type: "entity", ref: `entity/${entity}` }, subject_label: "Erika Beispiel", at: "2026-11-01T12:01:00Z" };
  const signedConfirm = signStatement(keys.online, "groundnote-sealed-confirm", confirm);
  insert(db, "sealed_event", { entry_id: `acme-${sid}`, n: 1, blob_sha256: hash, kind: "confirm", at: confirm.at, by: sshFingerprint(keys.online.publicKey), statement: Buffer.from(signedConfirm.bytes).toString("utf8"), signature: signedConfirm.signature, reason_code: null });
  const draft = { scope: "acme", purpose: { code: "tax-filing", note: "Erfundene Notiz" }, refs: [{ ref: `groundnote:sealed/acme/${sid}@1` }], requesters: [anna.id], sinks: [SINK], max_releases: 50, not_after: new Date(NOW.getTime() + DAY).toISOString() };
  const { op } = (await body(await api(fx, "POST", "/v1/sealed/operations", draft))) as { op: string };
  const text = readOperation(db, op)?.text ?? "";
  const signedOp = await api(fx, "POST", `/v1/sealed/operations/${op}/signature?scope=acme`, { signature: sshSign(keys.online, "groundnote-sealed-op", Buffer.from(text, "utf8")) });
  expect(signedOp.status).toBe(200);
  return Object.assign(fx, { anna: anna.id, sid, op });
}

async function request(f: Host): Promise<string> {
  const response = await api(f, "POST", `/v1/sealed/acme/${f.sid}/releases`, { operation: f.op, sink: SINK });
  expect(response.status).toBe(202);
  return ((await body(response)) as { release_id: string }).release_id;
}

/** The host's channel listener, a new one standing for a host after its restart: it has handed nothing yet (4g-3). */
async function listener(f: Host): Promise<{ port: number; listener: Listener }> {
  const deps: KeyholderChannelDeps = {
    gate: {
      instance: "inst-a",
      keygen: KEYGEN,
      holder: (id) => (id === alwaysOn.id ? { auth_key: alwaysOn.auth.publicKey, revoked: false } : undefined),
      nonces: new NonceWindow(),
      budget: new SpawnBudget(),
      verify: verifySshSignature,
      now: () => f.clock.now,
      startedAt: new Date(NOW.getTime() - 60 * 60_000),
      chainKeys: () => new Set(),
    },
    presence: new ChannelPresence(),
    scopes: ["beta", "acme"],
    epochs: (scope) => listEpochs(f.stores.scopes.open(scope)),
    scopeDb: (scope) => f.stores.scopes.open(scope),
    peer: () => "10.0.0.7",
    callers: new CallerStore(30_000),
    integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null },
    log: jsonLogger(() => undefined),
    journals: new HolderJournals(f.stores.ops.db, jsonLogger(() => undefined)),
  };
  const opened = await openKeyholderChannel({ listen: { host: "127.0.0.1", port: 0 }, tls: () => ({ ok: true, tls }), deps });
  if (opened.listener === null) throw new Error("the channel did not open");
  listeners.push(opened.listener);
  return { port: opened.listener.port, listener: opened.listener };
}

async function stop(open: Listener): Promise<void> {
  listeners.splice(listeners.indexOf(open), 1);
  await open.close();
}

function client(f: Host, port: number): HolderClient {
  const config = { ...holderConfig(alwaysOn.id, alwaysOn.auth, `https://127.0.0.1:${String(port)}`, tls.spki_sha256), signing_key: alwaysOn.signing.path };
  return new HolderClient({ config, keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => f.clock.now });
}

/** Every outcome request the holder sends, with its release id, the answer's status and the most in flight at once. */
interface Counted {
  client: Pick<HolderClient, "request">;
  posts: { release_id: string; status: number | null }[];
  most: number;
}

function counted(inner: HolderClient): Counted {
  let flying = 0;
  const seen: Counted = {
    posts: [],
    most: 0,
    client: {
      request: async (...args: Parameters<HolderClient["request"]>): Promise<ChannelAnswer> => {
        const [, path, sent] = args;
        if (path !== "/keyholder/v1/outcomes") return inner.request(...args);
        const post: { release_id: string; status: number | null } = { release_id: SealedReleaseOutcome.parse(JSON.parse(SignedLine.parse(sent).statement)).release_id, status: null };
        seen.posts.push(post);
        flying += 1;
        seen.most = Math.max(seen.most, flying);
        try {
          const answer = await inner.request(...args);
          post.status = answer.status;
          return answer;
        } finally {
          flying -= 1;
        }
      },
    },
  };
  return seen;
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
async function holderState(dir?: string): Promise<OpenedState> {
  const at = join(dir ?? join(tempDir("holder-outcomes-"), "state"));
  const state = openState(stateInput({ dir: at, holder: alwaysOn.id }, new Date(NOW.getTime() - 60 * 60_000)));
  states.push(state);
  if (dir !== undefined) return state;
  await applyChains({ ctx: { keygen: KEYGEN, instance: "inst-a" }, holder: alwaysOn.id, state, answer: { scopes: [{ scope: "acme", epochs: [epochOf(strictSet(keys, 1), false), epochOf(standardSet(keys, 1, 1), true)] }] }, firstUse: { scope: "acme", compare: () => undefined } });
  await state.setState({ ...state.current(), fresh: false });
  return state;
}

async function close(state: OpenedState): Promise<void> {
  const index = states.indexOf(state);
  if (index >= 0) states.splice(index, 1);
  await state.writer.run(() => undefined);
  state.release();
}

const decrypt = (): ReturnType<typeof x25519Decrypter> => x25519Decrypter(own);

interface Holder {
  state: OpenedState;
  decisions: ReleaseDecisions;
  outcomes: ReleaseOutcomes;
  decrypt: ReturnType<typeof x25519Decrypter>;
}

function holder(f: Host, state: OpenedState, channel: Pick<HolderClient, "request">, sign?: OutcomeSignPort): Holder {
  const port = decrypt();
  const decisions = new ReleaseDecisions({
    instance: "inst-a",
    keygen: KEYGEN,
    state,
    held: new HeldRevocations(state),
    caps: { entry: 10, scope: 100 },
    verifyRevocation: verifyBySshKeygen,
    listed: () => Promise.resolve(true),
    gate: () => Promise.resolve("ok"),
    now: () => f.clock.now,
    decrypt: port,
  });
  const outcomes = new ReleaseOutcomes({ instance: "inst-a", holder: alwaysOn.id, state, sign: sign ?? outcomeSigner({ keygen: KEYGEN, signingKey: alwaysOn.signing.path, signEnv: { HOME: tempDir("holder-home-") } }), client: channel, now: () => f.clock.now });
  return { state, decisions, outcomes, decrypt: port };
}

/** The poll of 4i-6, here by hand: the next request the host hands, with the journal's head in the query (4i-4a). */
async function poll(channel: HolderClient, state: OpenedState): Promise<ReleaseTask> {
  const head = state.journal().head();
  const answer = await channel.request("GET", `/keyholder/v1/requests?state_id=${state.current().state_id}&journal_lines=${String(head.journal_lines)}&journal_sha256=${head.journal_sha256}&journal_prev=${head.journal_prev}`);
  expect(answer.status).toBe(200);
  return ReleaseTask.parse(answer.body);
}

/** The sink stub: what it was handed, as text, for the tests only. */
function sink(): { handOver: (value: Buffer) => Promise<void>; handed: string[] } {
  const handed: string[] = [];
  return {
    handed,
    handOver: (value) => {
      handed.push(value.toString("utf8"));
      return Promise.resolve();
    },
  };
}

const spoolText = (state: OpenedState): string => {
  try {
    return readFileSync(join(state.dir, "spool", OUTCOME_SPOOL), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
};
const spoolLines = (state: OpenedState): SignedLine[] =>
  spoolText(state)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => SignedLine.parse(JSON.parse(line)));
const journalText = (state: OpenedState): string => readFileSync(join(state.dir, "journal.jsonl"), "utf8");
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const storedStatement = (f: Host, id: string): string | undefined =>
  (f.stores.scopes.open("acme").prepare("SELECT statement FROM sealed_release_outcome WHERE release_id = ?").get(id) as { statement: string } | undefined)?.statement;

describe("the signed outcome (16.18 4i-4b)", () => {
  it("signs a release with the signing_key and the journal's head after its line, spools it and drops it once the host stored it", async () => {
    const f = await host();
    const { port } = await listener(f);
    const channel = client(f, port);
    const h = holder(f, await holderState(), channel);
    const id = await request(f);
    const s = sink();
    expect(await h.outcomes.release(h.decisions, await poll(channel, h.state), s.handOver)).toEqual({ verdict: "released", handed: undefined });
    expect(s.handed).toEqual([VALUE]);
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome).toMatchObject({ outcome: "released", reason: null, holder: alwaysOn.id });
    const line = journalText(h.state).slice(0, -1);
    expect(JSON.parse(storedStatement(f, id) ?? "{}")).toMatchObject({ release_id: id, outcome: "released", state_id: h.state.current().state_id, journal_lines: 1, journal_sha256: sha256(line), journal_prev: ZEROS });
    expect(spoolLines(h.state)).toEqual([]);
  });

  it("keeps the outcome while the host is away, never with a value, and sends the same bytes after both restarted and the id was handed again", async () => {
    const f = await host();
    const first = await listener(f);
    const channel = client(f, first.port);
    let h = holder(f, await holderState(), channel);
    const id = await request(f);
    const task = await poll(channel, h.state);
    await stop(first.listener);
    const s = sink();
    expect(await h.outcomes.release(h.decisions, task, s.handOver)).toMatchObject({ verdict: "released" });
    const kept = spoolLines(h.state);
    expect(kept).toHaveLength(1);
    expect(SealedReleaseOutcome.parse(JSON.parse(kept[0]?.statement ?? "{}"))).toMatchObject({ release_id: id, outcome: "released", journal_lines: 1 });
    const text = spoolText(h.state);
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain(Buffer.from(VALUE, "utf8").toString("base64"));
    expect(text).not.toContain(Buffer.from(VALUE, "utf8").toString("hex"));
    // Handed again while the host is still away: a `replay` journals nothing, so it adds no spool line (d7, R2 of the review).
    expect(await h.outcomes.release(h.decisions, task, s.handOver)).toMatchObject({ verdict: "denied", reason: "replay" });
    expect(spoolLines(h.state)).toEqual(kept);
    expect(h.decrypt.calls).toBe(1);

    const dir = h.state.dir;
    await close(h.state);
    const again = await listener(f);
    const channelAgain = client(f, again.port);
    const seen = counted(channelAgain);
    h = holder(f, await holderState(dir), seen.client);
    const handedAgain = await poll(channelAgain, h.state);
    expect(handedAgain.release_id).toBe(id);
    expect(await h.outcomes.release(h.decisions, handedAgain, s.handOver)).toMatchObject({ verdict: "denied", reason: "replay" });
    expect(h.decrypt.calls).toBe(0);
    expect(s.handed).toEqual([VALUE]);
    // Exactly one POST for the id: the spooled bytes, and no `replay` denial beside them (R4 of the review).
    expect(seen.posts).toEqual([{ release_id: id, status: 201 }]);
    expect(storedStatement(f, id)).toBe(kept[0]?.statement);
    expect(spoolLines(h.state)).toEqual([]);
    // The host answers the same bytes again as a repeat (200), which settles them too.
    expect((await channelAgain.request("POST", "/keyholder/v1/outcomes", kept[0])).status).toBe(200);
  });

  it("a restart between the journal line and the outcome: the id is replay, never decrypted again, its denial sent once without the spool (a2)", async () => {
    const f = await host();
    const first = await listener(f);
    const channel = client(f, first.port);
    const unsigned: OutcomeSignPort = () => Promise.resolve({ ok: false, started: false });
    let h = holder(f, await holderState(), channel, unsigned);
    const id = await request(f);
    const s = sink();
    await expect(h.outcomes.release(h.decisions, await poll(channel, h.state), s.handOver)).rejects.toMatchObject({ code: "sealed-holder-outcome-unsigned" });
    expect(h.decrypt.calls).toBe(1);
    expect(s.handed).toEqual([]);
    expect(h.state.journal().has(id)).toBe(true);
    expect(spoolLines(h.state)).toEqual([]);

    const dir = h.state.dir;
    await close(h.state);
    await stop(first.listener);
    const again = await listener(f);
    const seen = counted(client(f, again.port));
    h = holder(f, await holderState(dir), seen.client);
    const handedAgain = await poll(client(f, again.port), h.state);
    expect(handedAgain.release_id).toBe(id);
    expect(await h.outcomes.release(h.decisions, handedAgain, s.handOver)).toMatchObject({ verdict: "denied", reason: "replay", code: "sealed-release-replay" });
    expect(h.decrypt.calls).toBe(0);
    expect(s.handed).toEqual([]);
    expect(seen.posts).toEqual([{ release_id: id, status: 201 }]);
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome).toMatchObject({ outcome: "denied", reason: "replay" });
    expect(JSON.parse(storedStatement(f, id) ?? "{}")).toMatchObject({ journal_lines: 1, journal_sha256: sha256(journalText(h.state).slice(0, -1)) });
    expect(spoolLines(h.state)).toEqual([]);
  });

  it("a journal cut behind the host's head: the outcome gets 409 sealed-outcome-journal-behind once and leaves the spool (d4)", async () => {
    const f = await host();
    const { port } = await listener(f);
    const channel = client(f, port);
    const seen = counted(channel);
    let h = holder(f, await holderState(), seen.client);
    const before = await request(f);
    const s = sink();
    expect(await h.outcomes.release(h.decisions, await poll(channel, h.state), s.handOver)).toMatchObject({ verdict: "released" });
    const after = await request(f);
    const next = await poll(channel, h.state);
    expect(next.release_id).toBe(after);

    // Emptied with the holder user's write right while the holder was down: the holder cannot see it (S1/R1), the host can.
    const dir = h.state.dir;
    await close(h.state);
    writeFileSync(join(dir, "journal.jsonl"), "");
    h = holder(f, await holderState(dir), seen.client);
    expect(await h.outcomes.release(h.decisions, next, s.handOver)).toMatchObject({ verdict: "released" });
    expect(seen.posts).toEqual([
      { release_id: before, status: 201 },
      { release_id: after, status: 409 },
    ]);
    expect(spoolLines(h.state)).toEqual([]);
    expect(readRelease(f.stores.scopes.open("acme"), after)?.outcome).toBeNull();
    await h.outcomes.flush();
    expect(seen.posts).toHaveLength(2);
    const head = h.state.journal().head();
    const polled = await channel.request("GET", `/keyholder/v1/requests?state_id=${h.state.current().state_id}&journal_lines=${String(head.journal_lines)}&journal_sha256=${head.journal_sha256}&journal_prev=${head.journal_prev}`);
    expect(polled).toMatchObject({ status: 409, body: { error: "sealed-holder-journal-behind" } });
  });

  it("a journaled denial goes through the spool like a release, with the head after its denied line", async () => {
    const f = await host();
    const first = await listener(f);
    const channel = client(f, first.port);
    const h = holder(f, await holderState(), channel);
    const id = await request(f);
    // The requester is the host's word only (16.8): another grant than the operation names is denied after it verified.
    const task = { ...(await poll(channel, h.state)), requester: { grant: "service:9", asserted_by: "host" as const } };
    await stop(first.listener);
    expect(await h.outcomes.release(h.decisions, task, sink().handOver)).toMatchObject({ verdict: "denied", reason: "operation", code: "sealed-release-requester" });
    expect(h.state.journal().has(id)).toBe(true);
    const kept = spoolLines(h.state);
    expect(kept.map((line) => SealedReleaseOutcome.parse(JSON.parse(line.statement)))).toMatchObject([{ release_id: id, outcome: "denied", reason: "operation", journal_lines: 1, journal_sha256: sha256(journalText(h.state).slice(0, -1)) }]);
    expect(h.decrypt.calls).toBe(0);
  });

  it("takes both spooled outcomes after a poll with the later head came between them and the host (two heads, 4i-4a)", async () => {
    const f = await host();
    const first = await listener(f);
    const channel = client(f, first.port);
    const state = await holderState();
    let h = holder(f, state, channel);
    const tasks: ReleaseTask[] = [];
    for (let i = 0; i < 2; i += 1) {
      const id = await request(f);
      const task = await poll(channel, state);
      expect(task.release_id).toBe(id);
      tasks.push(task);
    }
    await stop(first.listener);
    const s = sink();
    for (const task of tasks) expect(await h.outcomes.release(h.decisions, task, s.handOver)).toMatchObject({ verdict: "released" });
    expect(spoolLines(state).map((line) => (JSON.parse(line.statement) as { journal_lines: number }).journal_lines)).toEqual([1, 2]);

    const again = await listener(f);
    const back = client(f, again.port);
    const head = state.journal().head();
    expect(head.journal_lines).toBe(2);
    const polled = await back.request("GET", `/keyholder/v1/requests?state_id=${state.current().state_id}&journal_lines=2&journal_sha256=${head.journal_sha256}&journal_prev=${head.journal_prev}`);
    // The host after its restart hands an open request again (residual of 4g-3); the poll's head is what counts here.
    expect(polled.status).toBe(200);
    expect(tasks.map((task) => task.release_id)).toContain(ReleaseTask.parse(polled.body).release_id);
    const seen = counted(back);
    h = holder(f, state, seen.client);
    await h.outcomes.flush();
    expect(seen.posts).toEqual(tasks.map((task) => ({ release_id: task.release_id, status: 201 })));
    expect(spoolLines(state)).toEqual([]);
    for (const task of tasks) expect(readRelease(f.stores.scopes.open("acme"), task.release_id)?.outcome).toMatchObject({ outcome: "released" });
  });

  it("reads the head of a poll beside a release in the decisions' queue, so the host never marks the holder (decision (a) of the 4i-4a security round)", async () => {
    const f = await host();
    const { port } = await listener(f);
    const channel = client(f, port);
    const h = holder(f, await holderState(), channel);
    const id = await request(f);
    const task = await poll(channel, h.state);
    const next = await request(f);
    const releasing = h.outcomes.release(h.decisions, task, sink().handOver);
    const reading = h.decisions.head();
    expect(await releasing).toMatchObject({ verdict: "released" });
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome).toMatchObject({ outcome: "released" });
    const head = await reading;
    expect(head).toEqual({ state_id: h.state.current().state_id, ...h.state.journal().head() });
    const query = (at: typeof head): string => `/keyholder/v1/requests?state_id=${at.state_id}&journal_lines=${String(at.journal_lines)}&journal_sha256=${at.journal_sha256}&journal_prev=${at.journal_prev}`;
    const polled = await channel.request("GET", query(head));
    expect(polled.status).toBe(200);
    expect(ReleaseTask.parse(polled.body).release_id).toBe(next);
    expect((await channel.request("GET", query(await h.decisions.head()))).status).toBe(204);
  });

  it("a denial without a journal line is sent once and never spooled (d7)", async () => {
    const f = await host();
    const { port } = await listener(f);
    const seen = counted(client(f, port));
    const h = holder(f, await holderState(), seen.client);
    const id = await request(f);
    const task = await poll(client(f, port), h.state);
    f.clock.now = new Date(Date.parse(task.expires_at) + 1000);
    expect(await h.outcomes.release(h.decisions, task, sink().handOver)).toMatchObject({ verdict: "denied", reason: "operation", code: "sealed-release-expired" });
    expect(h.state.journal().has(id)).toBe(false);
    expect(spoolLines(h.state)).toEqual([]);
    expect(seen.posts).toEqual([{ release_id: id, status: 201 }]);
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome).toMatchObject({ outcome: "denied", reason: "operation" });
    expect(JSON.parse(storedStatement(f, id) ?? "{}")).toMatchObject({ journal_lines: 0, journal_sha256: ZEROS, journal_prev: ZEROS });
  });

  it("sends the spool strictly in the journal's order, one at a time, and holds a denial without a line back behind it", async () => {
    const f = await host();
    const first = await listener(f);
    const channel = client(f, first.port);
    const away = counted(channel);
    const state = await holderState();
    let h = holder(f, state, away.client);
    const tasks: ReleaseTask[] = [];
    for (let i = 0; i < 3; i += 1) {
      const id = await request(f);
      const task = await poll(channel, state);
      expect(task.release_id).toBe(id);
      tasks.push(task);
    }
    const ids = tasks.map((task) => task.release_id);
    await stop(first.listener);
    const s = sink();
    for (const task of tasks.slice(0, 2)) expect(await h.outcomes.release(h.decisions, task, s.handOver)).toMatchObject({ verdict: "released" });
    const journaled = journalText(state)
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => (JSON.parse(line) as { release_id: string }).release_id);
    expect(journaled).toEqual(ids.slice(0, 2));
    expect(spoolLines(state).map((line) => SealedReleaseOutcome.parse(JSON.parse(line.statement)).release_id)).toEqual(journaled);
    expect(spoolLines(state).map((line) => (JSON.parse(line.statement) as { journal_lines: number }).journal_lines)).toEqual([1, 2]);

    // Past its expiry the third is denied before its operation verified: no line, and with two outcomes still spooled
    // it is not sent, since its head would run ahead of theirs.
    f.clock.now = new Date(Date.parse(tasks[2]?.expires_at ?? "") + 1000);
    const third = tasks[2];
    if (third === undefined) throw new Error("no third task");
    expect(await h.outcomes.release(h.decisions, third, s.handOver)).toMatchObject({ verdict: "denied", code: "sealed-release-expired" });
    expect(away.posts.map((post) => post.release_id)).not.toContain(ids[2]);
    expect(spoolLines(state)).toHaveLength(2);

    const again = await listener(f);
    const back = counted(client(f, again.port));
    h = holder(f, state, back.client);
    await h.outcomes.flush();
    expect(back.posts).toEqual([
      { release_id: ids[0], status: 201 },
      { release_id: ids[1], status: 201 },
    ]);
    expect(back.most).toBe(1);
    expect(spoolLines(state)).toEqual([]);
    expect(readRelease(f.stores.scopes.open("acme"), ids[2] ?? "")?.outcome).toBeNull();
  });

  it("a denial without a line never overtakes outcomes spooled while the pass before it waited for the host (S1/R1 of the review)", async () => {
    const f = await host();
    const first = await listener(f);
    const channel = client(f, first.port);
    const state = await holderState();
    const tasks: ReleaseTask[] = [];
    for (let i = 0; i < 4; i += 1) {
      const id = await request(f);
      const task = await poll(channel, state);
      expect(task.release_id).toBe(id);
      tasks.push(task);
    }
    const [b, a, c, d] = tasks as [ReleaseTask, ReleaseTask, ReleaseTask, ReleaseTask];
    await stop(first.listener);
    const s = sink();
    let h = holder(f, state, channel);
    expect(await h.outcomes.release(h.decisions, b, s.handOver)).toMatchObject({ verdict: "released" });
    expect(spoolLines(state)).toHaveLength(1);

    // The host is back, and the POST of B hangs until `open`; meanwhile A is denied without a line, C and D are spooled.
    const again = await listener(f);
    const inner = client(f, again.port);
    let open: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    const names = new Map([
      [a.release_id, "A"],
      [b.release_id, "B"],
      [c.release_id, "C"],
      [d.release_id, "D"],
    ]);
    const posts: { who: string; status: number }[] = [];
    const gated: Pick<HolderClient, "request"> = {
      request: async (...args: Parameters<HolderClient["request"]>): Promise<ChannelAnswer> => {
        const [, path, sent] = args;
        if (path !== "/keyholder/v1/outcomes") return inner.request(...args);
        const id = SealedReleaseOutcome.parse(JSON.parse(SignedLine.parse(sent).statement)).release_id;
        if (id === b.release_id) await held;
        const answer = await inner.request(...args);
        posts.push({ who: names.get(id) ?? id, status: answer.status });
        return answer;
      },
    };
    h = holder(f, state, gated);
    const saved = f.clock.now;
    f.clock.now = new Date(Date.parse(a.expires_at) + 1000);
    const deniedA = h.outcomes.release(h.decisions, a, s.handOver);
    await h.decisions.head();
    f.clock.now = saved;
    const releasedC = h.outcomes.release(h.decisions, c, s.handOver);
    const releasedD = h.outcomes.release(h.decisions, d, s.handOver);
    await h.decisions.head();
    expect(spoolLines(state)).toHaveLength(3);
    // Within the grace, so the host would take A's denial if it came: what keeps it back is the holder alone.
    f.clock.now = new Date(Date.parse(a.expires_at) + 2000);
    open();
    expect((await Promise.all([deniedA, releasedC, releasedD])).map((result) => result.verdict)).toEqual(["denied", "released", "released"]);
    expect(posts.slice(0, 3)).toEqual([
      { who: "B", status: 201 },
      { who: "C", status: 201 },
      { who: "D", status: 201 },
    ]);
    expect(posts.slice(3).every((post) => post.who === "A")).toBe(true);
    expect(spoolLines(state)).toEqual([]);
    for (const task of [b, c, d]) expect(readRelease(f.stores.scopes.open("acme"), task.release_id)?.outcome).toMatchObject({ outcome: "released" });
    const head = await h.decisions.head();
    const polled = await inner.request("GET", `/keyholder/v1/requests?state_id=${head.state_id}&journal_lines=${String(head.journal_lines)}&journal_sha256=${head.journal_sha256}&journal_prev=${head.journal_prev}`);
    expect(polled.status).not.toBe(409);
  });
});
