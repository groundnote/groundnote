import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import type { Grant } from "../../src/db/ops-store.js";
import { ErrorBody } from "../../src/domain/schemas.js";
import { createKeyholderChannelApp, type KeyholderChannelDeps } from "../../src/http/keyholder-channel.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { parseAgeHeader, type AgeStanza } from "../../src/sealed/age-header.js";
import { CALLER_PART_MAX_BYTES, CallerStore } from "../../src/sealed/caller-store.js";
import { canonicalJson, encryptionRecipients, epochSha256 } from "../../src/sealed/chain.js";
import { listEpochs, sealingHead } from "../../src/sealed/chain-store.js";
import { CHANNEL_MESSAGE_HEADER, CHANNEL_SIGNATURE_HEADER, ChannelPresence, NonceWindow, ReleaseTask, RESEAL_BLOB_PATH, RESEAL_END, RESEAL_END_PATH, RESEAL_MAP, RESEAL_START, RESEAL_START_PATH, sha256Hex, SpawnBudget, StrangerChecks, type ChannelGate } from "../../src/sealed/channel.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { sealEnvelope } from "../../src/sealed/envelope.js";
import { HolderJournals } from "../../src/sealed/holder-journal.js";
import { readOperation } from "../../src/sealed/operations.js";
import { SEALED_CHANNEL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { callTool, mcpClient } from "../e2e/stack.js";
import { seedEntity } from "../graph/support.js";
import { ageFile, b64, holderId, KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, x25519Recipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { insert, NOW } from "../support/db.js";
import { FINGERPRINT, sealedInsert, SIGNATURE } from "../support/sealed.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, type AppFixture } from "./fixture.js";

// The contract of the sealed routes (architecture.md §16.15 5f): one case per code of the error table of 16.10 marked
// PR 3, 4 or 5, each reached through a real route and, where one exists, through the MCP tool, with its HTTP status, the
// `ErrorBody` of 6.1 and `reason` where 16.10 names one. The table is read from architecture.md, so a code added there
// without a case here fails. Names, grants, holders, keys and values are invented.

const ARCHITECTURE = resolve(import.meta.dirname, "../../docs/architecture.md");
/**
 * Words the table sets in backticks that are no error code of PR 3–5: sinks, rights, fields, route parts, and the two
 * codes of D432 the table names as not listed.
 */
const NOT_CODES = ["answers-busy", "answers-open", "at", "caller", "display", "endpoint", "read", "reason", "released", "remedy", "resolve", "rid"];
const DENIED = "`release-denied` with `reason` ∈";

/**
 * The codes of the rows marked PR 5 or lower, the reasons of `release-denied` as `release-denied/<reason>` and a named
 * `` `<code>` with `reason: <reason>` `` as `<code>/<reason>`. A row whose PR cell starts with no number fails.
 */
function tableCodes(): { codes: string[]; words: Set<string> } {
  const lines = readFileSync(ARCHITECTURE, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("Errors (`ErrorBody`"));
  expect(start, "the error table of 16.10").toBeGreaterThan(0);
  const rows: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("|")) rows.push(line);
    else if (rows.length > 0) break;
  }
  const codes = new Set<string>();
  const words = new Set<string>();
  for (const row of rows.slice(2)) {
    const [, cell = "", pr = ""] = row.split(/(?<!\\)\|/).slice(1).map((part) => part.trim());
    const number = /^(\d+)\b/.exec(pr)?.[1];
    expect(number, `the PR cell of ${row.slice(0, 80)}`).toBeDefined();
    if (Number(number) > 5) continue;
    for (const [, code = "", reason = ""] of cell.matchAll(/`([a-z][a-z0-9-]*)` with `reason: ([a-z][a-z0-9-]*)`/g)) codes.add(`${code}/${reason}`);
    const at = cell.indexOf(DENIED);
    const tokens = (text: string): string[] => Array.from(text.matchAll(/`(?:\d{3} )?([a-z][a-z0-9-]*)`/g), (match) => match[1] ?? "");
    for (const token of tokens(at < 0 ? cell : cell.slice(0, at))) (NOT_CODES.includes(token) ? words : codes).add(token);
    if (at < 0) continue;
    codes.add("release-denied");
    for (const token of tokens(cell.slice(at + DENIED.length))) {
      if (NOT_CODES.includes(token)) words.add(token);
      else codes.add(`release-denied/${token}`);
    }
  }
  return { codes: [...codes].sort(), words };
}

/** `ErrorBody` (6.1) with the two fields 16.10 adds to a sealed refusal; any other field fails. */
const SealedErrorBody = ErrorBody.extend({ reason: z.string().optional(), release_id: z.string().optional() }).strict();

const ANNA = "anna@example.org";
/** `sealed-release` and `sealed-release-mcp` without `read`. */
const BERTA = "berta@example.org";
/** `read` only. */
const CARLA = "carla@example.org";
const VALUE = "ERFUNDEN-VERTRAGSWERT-5F01";
const NOTE = "Erfundene Notiz zum Vertragstest";
const SINK = "endpoint:tax-office";
const DAY = 24 * 60 * 60 * 1000;
const SCOPES = ["acme", "beta"];
const SUBJECT = { type: "external", system: "crm", key: "k-1" } as const;
const OUTCOME = "groundnote-sealed-outcome";
/** The journal head of the fake holder: one line, its `prev` the genesis (16.18 4i-4a). */
const HEAD = { state_id: "5".repeat(32), journal_lines: 1, journal_sha256: "6".repeat(64), journal_prev: "0".repeat(64) };
const POLL = `/keyholder/v1/requests?state_id=${HEAD.state_id}&journal_lines=${String(HEAD.journal_lines)}&journal_sha256=${HEAD.journal_sha256}&journal_prev=${HEAD.journal_prev}`;
const REPORT = "groundnote-sealed-delivery";
const FLOORS = { "tax-id": "strict", "floored-id": "strict" } as const;
const SEALED = {
  scopes: { acme: { tier: "standard" }, beta: { tier: "standard" } },
  kinds: {
    "note-id": { form: "value" },
    "id-card": { form: "value", valid_until: true },
    "tax-id": { form: "value", min_tier: "strict" },
    "floored-id": { form: "value" },
    contract: { form: "document", min_tier: "strict" },
  },
  purposes: { "tax-filing": { basis: "art-6-1-c" }, "beta-only": { basis: "art-6-1-b", scopes: ["beta"] } },
  release: { auto_wait_s: 0, delivery_ttl_s: 30 },
};

interface Holder {
  id: string;
  signing: SshTestKey;
  auth: SshTestKey;
}

let keys: ChainKeys;
let stranger: SshTestKey;
/** The always-on holder of the standard epoch. */
let alwaysOn: Holder;
/** The interactive holder of the same epoch. */
let interactive: Holder;
beforeAll(async () => {
  const base = await chainKeys();
  stranger = sshKey("ed25519");
  alwaysOn = { id: holderId(), signing: sshKey("ed25519"), auth: sshKey("ed25519") };
  interactive = { id: base.interactive.holder, signing: base.interactiveKey, auth: sshKey("ed25519") };
  keys = { ...base, alwaysOn: recipientEntry("always-on", tagRecipient(), alwaysOn.signing.publicKey, alwaysOn.id) };
});

interface World extends AppFixture {
  clock: { now: Date };
  entity: string;
  anna: Grant;
  berta: Grant;
  callers: CallerStore;
  /** Run once: before the host encrypts a value it seals, and after ssh-keygen checked signed days. */
  hooks: { encrypt: (() => Promise<void>) | null; verified: (() => Promise<void>) | null };
}

const open: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const client of clients.splice(0)) await client.close();
  for (const f of open.splice(0)) f.close();
});

/** Scopes acme and beta, both in the `sealed` block; acme has pinned strict and standard chains. */
async function world(options: { sealed?: Record<string, unknown> | null; pins?: boolean; perGrant?: number } = {}): Promise<World> {
  const clock = { now: NOW };
  const hooks: World["hooks"] = { encrypt: null, verified: null };
  const once = async (key: keyof World["hooks"]): Promise<void> => {
    const hook = hooks[key];
    hooks[key] = null;
    if (hook !== null) await hook();
  };
  const callers = new CallerStore(30_000, options.perGrant === undefined ? {} : { perGrant: options.perGrant });
  const sealed = options.sealed === null ? undefined : { ...SEALED, ...options.sealed };
  const f = await accessApp(SCOPES, {
    now: () => clock.now,
    config: { instance: "inst-a", scopes: SCOPES.map((name) => ({ name, providers_allowed: [] })), ...(sealed === undefined ? {} : { sealed }) },
    callerStore: callers,
    sealEncrypt: async (plain, recipients) => {
      await once("encrypt");
      return encryptToRecipients(plain, recipients);
    },
    sealedDates: {
      budget: new SpawnBudget(),
      verify: async (input) => {
        const verified = await verifySshSignature(input);
        await once("verified");
        return verified;
      },
    },
  });
  open.push(f);
  const anna = f.person(ANNA, SCOPES, ["read", "sealed-write", "sealed-release", "sealed-release-mcp", "decide"]);
  const berta = f.person(BERTA, SCOPES, ["sealed-release", "sealed-release-mcp"]);
  f.person(CARLA, SCOPES, ["read"]);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  insert(db, "review", {
    seq: 1, id: "acme-r0001", target: `entity/${entity}@2`, verdict: "confirm", via: "single",
    decided_by: "person:1", decided_by_identity: ANNA, decided_at: "2026-11-01T11:00:00Z", reason: null, new_version: null,
  });
  if (sealed !== undefined && options.pins !== false) {
    await pinEpoch(db, keys, strictSet(keys, 1, FLOORS));
    await pinEpoch(db, keys, standardSet(keys, 1, 1));
  }
  return Object.assign(f, { clock, entity, anna, berta, callers, hooks });
}

async function jwt(w: World, email: string, aud: string): Promise<string> {
  // The token is dated by the test clock, which some cases move on.
  const moved = Math.floor((w.clock.now.getTime() - NOW.getTime()) / 1000);
  return w.sign({ email }, { aud, issuedAtInS: moved, expiresInS: moved + 300 });
}

async function api(w: World, method: string, path: string, payload?: unknown, email = ANNA): Promise<Response> {
  const init: RequestInit = { method, headers: { "cf-access-jwt-assertion": await jwt(w, email, AUD.api), "content-type": "application/json" } };
  if (payload !== undefined) init.body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return w.app.request(path, init);
}

async function tool(w: World, name: string, args: Record<string, unknown>, email = ANNA): Promise<CallToolResult> {
  const client = await mcpClient(w.app, { "cf-access-jwt-assertion": await jwt(w, email, AUD.mcp) });
  clients.push(client);
  return callTool(client, name, args);
}

function checked(json: unknown, code: string, reason?: string): void {
  const parsed = SealedErrorBody.parse(json);
  expect({ error: parsed.error, reason: parsed.reason }).toEqual({ error: code, reason });
}

/** The route's answer: status, a strict `ErrorBody` and its `reason`. */
async function refused(response: Response | Promise<Response>, status: number, code: string, reason?: string): Promise<Response> {
  const answer = await response;
  const json: unknown = await answer.clone().json();
  expect([answer.status, json]).toMatchObject([status, { error: code }]);
  checked(json, code, reason);
  return answer;
}

/** The tool's answer: an error with the same `ErrorBody` and `reason`. */
async function toolRefused(result: CallToolResult | Promise<CallToolResult>, code: string, reason?: string): Promise<void> {
  const answer = await result;
  expect([answer.isError, answer.structuredContent]).toMatchObject([true, { error: code }]);
  checked(answer.structuredContent, code, reason);
}

function ref(sid: string, n?: number, scope = "acme"): string {
  return `groundnote:sealed/${scope}/${sid}${n === undefined ? "" : `@${String(n)}`}`;
}

function scopeDb(w: World, scope = "acme"): ReturnType<World["stores"]["scopes"]["open"]> {
  return w.stores.scopes.open(scope);
}

function entitySubject(w: World, entity = w.entity): { type: "entity"; ref: string } {
  return { type: "entity", ref: `entity/${entity}` };
}

/** The JSON body of a host seal of one value of `kind`. */
function valueSeal(w: World, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { scope: "acme", kind: "note-id", subject: entitySubject(w), value: VALUE, ...change };
}

/** Seals one value through `POST /v1/sealed`; returns its sid. */
async function sealValue(w: World, kind = "note-id"): Promise<string> {
  const created = await api(w, "POST", "/v1/sealed", valueSeal(w, { kind }));
  expect(created.status).toBe(201);
  return /\/(s\d+)@/.exec(((await created.json()) as { ref: string }).ref)?.[1] ?? "";
}

/** A signer's confirmation of the version's current blob as a fixture row: PR 4 has no writer of `sealed_event`. */
function confirm(w: World, sid: string, n = 1, label = "Erika Beispiel"): void {
  const db = scopeDb(w);
  const entryId = `acme-${sid}`;
  const { blob_sha256: hash } = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = ? ORDER BY gen DESC LIMIT 1").get(entryId, n) as { blob_sha256: string };
  const at = `2026-11-01T12:0${String(n)}:00Z`;
  const statement = { v: 1, instance: "inst-a", scope: "acme", sid, n, blob_sha256: hash, subject: entitySubject(w), subject_label: label, at };
  insert(db, "sealed_event", { entry_id: entryId, n, blob_sha256: hash, kind: "confirm", at, by: `SHA256:${"E".repeat(43)}`, statement: canonicalJson(statement), signature: SIGNATURE, reason_code: null });
}

/** A later version of the entity, archived by a person. */
function archive(w: World, entity = w.entity): void {
  insert(scopeDb(w), "entity_version", {
    id: entity, type: "person", name: "Erika Beispiel", aliases: "[]", parent_id: null, valid_from: "2026-11-01", valid_to: "2026-11-02", evidence: null,
    changed_at: "2026-11-02T11:00:00Z", reason: "archived by a person", version: 3, status: "archived", change: "archive", channel: "approval", changed_by: "person:1",
  });
}

function draft(w: World, refs: readonly string[], change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: "acme", purpose: { code: "tax-filing", note: NOTE }, refs: refs.map((entry) => ({ ref: entry })), requesters: [w.anna.id, w.berta.id],
    sinks: [SINK, "display", "caller"], max_releases: 50, not_after: new Date(NOW.getTime() + DAY).toISOString(), ...change,
  };
}

function signOp(text: string, key: SshTestKey = keys.online): string {
  return sshSign(key, "groundnote-sealed-op", Buffer.from(text, "utf8"));
}

/** Drafts the operation and, unless `signed` is false, signs it with the strict chain's online signer. */
async function operation(w: World, refs: readonly string[], change: Record<string, unknown> = {}, signed = true): Promise<{ op: string; text: string }> {
  const drafted = await api(w, "POST", "/v1/sealed/operations", draft(w, refs, change));
  expect(drafted.status).toBe(201);
  const { op } = (await drafted.json()) as { op: string };
  const text = readOperation(scopeDb(w), op)?.text ?? "";
  if (signed) expect((await api(w, "POST", `/v1/sealed/operations/${op}/signature?scope=acme`, { signature: signOp(text) })).status).toBe(200);
  return { op, text };
}

function revokeOf(op: string, change: Record<string, unknown> = {}, key: SshTestKey = keys.online, text?: string): { statement: string; signature: string } {
  const statement = text ?? canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: op, at: NOW.toISOString(), ...change });
  return { statement, signature: sshSign(key, "groundnote-sealed-revoke", Buffer.from(statement, "utf8")) };
}

interface Ready extends World {
  sid: string;
  op: string;
}

/** One value confirmed by a signer under a signed operation naming Anna, Berta and every sink. */
async function ready(options: Parameters<typeof world>[0] & { change?: Record<string, unknown> } = {}): Promise<Ready> {
  const w = await world(options);
  const sid = await sealValue(w);
  confirm(w, sid);
  const { op } = await operation(w, [ref(sid, 1)], options.change);
  return Object.assign(w, { sid, op });
}

function release(w: World, sid: string, payload: Record<string, unknown>, email = ANNA): Promise<Response> {
  return api(w, "POST", `/v1/sealed/acme/${sid}/releases`, payload, email);
}

async function asked(w: Ready, sink = SINK): Promise<string> {
  const response = await release(w, w.sid, { operation: w.op, sink });
  expect(response.status).toBe(202);
  return ((await response.json()) as { release_id: string }).release_id;
}

function status(w: World, id: string, query = ""): Promise<Response> {
  return api(w, "GET", `/v1/sealed/releases/${id}?scope=acme${query}`);
}

// The key-holder channel with the invented holders, as the channel tests of 4g-3 build it.

type Channel = ReturnType<typeof createKeyholderChannelApp>;

function channel(w: World, options: { locked?: readonly string[] } = {}): Channel {
  const known = new Map([alwaysOn, interactive].map((h) => [h.id, h.auth.publicKey]));
  const gate: ChannelGate = {
    instance: "inst-a", keygen: KEYGEN, holder: (id) => {
      const key = known.get(id);
      return key === undefined ? undefined : { auth_key: key, revoked: false };
    },
    nonces: new NonceWindow(), strangers: new StrangerChecks(), budget: new SpawnBudget(), verify: verifySshSignature, now: () => w.clock.now, startedAt: new Date(NOW.getTime() - 60 * 60_000), chainKeys: () => new Set(),
  };
  const opened = (scope: string): ReturnType<World["stores"]["scopes"]["open"]> => {
    if (options.locked?.includes(scope) === true) throw new ScopeLockedError(scope, "quick-check-failed");
    return w.stores.scopes.open(scope);
  };
  const deps: KeyholderChannelDeps = {
    gate, presence: new ChannelPresence(), scopes: ["acme"], epochs: (scope) => listEpochs(opened(scope)), scopeDb: opened, peer: () => "10.0.0.7", callers: w.callers,
    integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null }, log: jsonLogger(() => undefined),
    journals: new HolderJournals(w.stores.ops.db, jsonLogger(() => undefined)),
  };
  return createKeyholderChannelApp(deps);
}

async function call(w: World, ch: Channel, holder: Holder, method: string, path: string, payload: string | Buffer = ""): Promise<{ status: number; json: unknown }> {
  const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const message = { v: 1, instance: "inst-a", holder: holder.id, method, path, body_sha256: sha256Hex(bytes), at: w.clock.now.toISOString(), nonce: randomBytes(32).toString("hex") };
  const signed = Buffer.from(canonicalJson(message), "utf8");
  const headers = { [CHANNEL_MESSAGE_HEADER]: signed.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: Buffer.from(sshSign(holder.auth, SEALED_CHANNEL_NAMESPACE, signed), "utf8").toString("base64"), "content-type": "application/json" };
  const init: RequestInit = { method, headers };
  if (method === "POST") init.body = payload;
  const response = await ch.request(path, init);
  const text = await response.text();
  return { status: response.status, json: text === "" ? null : JSON.parse(text) };
}

async function channelRefused(answer: Promise<{ status: number; json: unknown }>, status: number, code: string, reason?: string): Promise<void> {
  const { status: got, json } = await answer;
  expect([got, json]).toMatchObject([status, { error: code }]);
  checked(json, code, reason);
}

async function task(w: World, ch: Channel): Promise<ReleaseTask> {
  const polled = await call(w, ch, alwaysOn, "GET", POLL);
  expect(polled.status).toBe(200);
  return ReleaseTask.parse(polled.json);
}

function outcomeOf(w: World, handed: ReleaseTask, holder: Holder, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1, instance: "inst-a", scope: "acme", holder: holder.id, release_id: handed.release_id, op: handed.op, ref: handed.ref, blob_sha256: handed.blob_sha256,
    outcome: "released", reason: null, sink: handed.sink, decided_at: w.clock.now.toISOString(), ...HEAD, ...change,
  };
}

function signedBody(key: SshTestKey, namespace: string, statement: unknown): string {
  const signed = signStatement(key, namespace, statement);
  return JSON.stringify({ statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature });
}

function frame(statement: unknown, part: Buffer): Buffer {
  return Buffer.concat([Buffer.from(signedBody(alwaysOn.signing, OUTCOME, statement), "utf8"), Buffer.from("\n", "utf8"), part]);
}

const OUTCOMES = "/keyholder/v1/outcomes";
const DELIVERIES = "/keyholder/v1/deliveries";
const RESEAL_RUN = "rs-abc123def456";

/** A value sealed to standard epoch 1, then standard epoch 2 pinned: the head a re-seal run goes to (16.19 4j-1). */
async function resealing(): Promise<World & { ch: Channel; sid: string; head: RecipientSet; start: (change?: Record<string, unknown>) => Record<string, unknown> }> {
  const w = await world();
  const sid = await sealValue(w);
  const head = standardSet(keys, 2, 1);
  await pinEpoch(scopeDb(w), keys, head);
  const start = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
    v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn.id, run: RESEAL_RUN, tier: "standard", epoch: 2, set_sha256: epochSha256(canonicalJson(head)), started_at: NOW.toISOString(), ...change,
  });
  return Object.assign(w, { ch: channel(w), sid, head, start });
}

/** A request handed to the always-on holder through the channel. */
async function handed(w: Ready, ch: Channel, sink = SINK): Promise<ReleaseTask> {
  await asked(w, sink);
  return task(w, ch);
}

// A blob sealed by the client (16.13 3e) and its signed days (16.14 4e-1b).

function envelope(sid = "s0001", kind = "note-id", scope = "acme"): Buffer {
  return sealEnvelope({ v: 1, scope, sid, version: 1, kind, subject: SUBJECT, form: "value", value: VALUE });
}

/** The recipients of the scope's standard sealing head: interactive (tag), always-on (tag), recovery (X25519). */
function headRecipients(w: World, scope = "acme"): string[] {
  const head = sealingHead(scopeDb(w, scope)).standard;
  if (head === undefined) throw new Error("no standard sealing head");
  return encryptionRecipients(head);
}

async function stanzas(w: World): Promise<AgeStanza[]> {
  const parsed = parseAgeHeader(await encryptToRecipients(envelope(), headRecipients(w)), 8);
  if (!parsed.ok) throw new Error(parsed.code);
  return parsed.header.stanzas;
}

function clientSeal(blob: Buffer, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { scope: "acme", kind: "note-id", subject: SUBJECT, sid: "s0001", epoch: 1, form: "value", blob: blob.toString("base64"), ...change };
}

/** A client blob of kind id-card with its valid_until, signed by the recovery signer unless `key` or `signature` is given. */
async function datedSeal(w: World, options: { change?: Record<string, unknown>; text?: string; key?: SshTestKey; signature?: string; fields?: Record<string, unknown>; scope?: string } = {}): Promise<Record<string, unknown>> {
  const scope = options.scope ?? "acme";
  const blob = await encryptToRecipients(envelope("s0001", "id-card", scope), headRecipients(w, scope));
  const statement = { v: 1, instance: "inst-a", scope, sid: "s0001", n: 1, blob_sha256: sha256Hex(blob), strict_epoch: 1, valid_until: "2027-01-31", document_date: null, at: new Date(NOW.getTime() - 60_000).toISOString(), ...options.change };
  const text = options.text ?? canonicalJson(statement);
  const signature = options.signature ?? sshSign(options.key ?? keys.recovery, "groundnote-sealed-dates", Buffer.from(text, "utf8"));
  return clientSeal(blob, { scope, kind: "id-card", valid_until: "2027-01-31", dates_statement: text, dates_signature: signature, ...options.fields });
}

function seal(w: World, payload: unknown, email = ANNA): Promise<Response> {
  return api(w, "POST", "/v1/sealed", payload, email);
}

const BOUNDARY = "gn-contract-boundary-5f";

/** A document of kind contract through the multipart form of `POST /v1/sealed`. */
async function sealDocument(w: World, mediaType: string): Promise<Response> {
  const parts: [string, string | Buffer, string?][] = [
    ["scope", "acme"], ["kind", "contract"], ["subject", JSON.stringify(entitySubject(w))], ["file", Buffer.from("ERFUNDENES-DOKUMENT-5F"), mediaType],
  ];
  const chunks = parts.flatMap(([name, value, type]) => {
    const head = `--${BOUNDARY}\r\ncontent-disposition: form-data; name="${name}"${type === undefined ? "" : `; filename="scan.pdf"\r\ncontent-type: ${type}`}\r\n\r\n`;
    return [Buffer.from(head), Buffer.from(value), Buffer.from("\r\n")];
  });
  const payload = Buffer.concat([...chunks, Buffer.from(`--${BOUNDARY}--\r\n`)]);
  return w.app.request("/v1/sealed", { method: "POST", headers: { "cf-access-jwt-assertion": await jwt(w, ANNA, AUD.api), "content-type": `multipart/form-data; boundary=${BOUNDARY}` }, body: payload });
}

/** A held place: the first call parks in `hook` until `free` runs. */
function held(): { hook: () => Promise<void>; inside: Promise<void>; free: () => void } {
  let free = (): void => undefined;
  let enter = (): void => undefined;
  const inside = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    free = resolve;
  });
  return {
    hook: () => {
      enter();
      return gate;
    },
    inside, free,
  };
}

/** Every case; the key is the code, or `<code>/<reason>` for a reason the table names. */
const CASES: Record<string, () => Promise<void>> = {
  // Shared with every sealed route (16.10, PR 3–5).

  "ref-invalid": async () => {
    const w = await world();
    await refused(api(w, "GET", "/v1/sealed/resolve?ref=kaputt"), 400, "ref-invalid");
    await toolRefused(tool(w, "sealed_resolve", { ref: "kaputt" }), "ref-invalid");
  },

  "sealed-unknown": async () => {
    const w = await world();
    await refused(api(w, "GET", `/v1/sealed/resolve?ref=${encodeURIComponent(ref("s0009", 1))}`), 404, "sealed-unknown");
    await toolRefused(tool(w, "sealed_resolve", { ref: ref("s0009", 1) }), "sealed-unknown");
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref("s0009", 1)])), 404, "sealed-unknown");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref("s0009", 1)])), "sealed-unknown");
  },

  "version-unknown": async () => {
    const w = await world();
    const sid = await sealValue(w);
    await refused(api(w, "GET", `/v1/sealed/resolve?ref=${encodeURIComponent(ref(sid, 2))}`), 404, "version-unknown");
    await toolRefused(tool(w, "sealed_resolve", { ref: ref(sid, 2) }), "version-unknown");
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref(sid, 2)])), 404, "version-unknown");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref(sid, 2)])), "version-unknown");
  },

  "sealed-pending": async () => {
    const w = await world();
    const sid = await sealValue(w);
    await refused(api(w, "GET", `/v1/sealed/resolve?ref=${encodeURIComponent(ref(sid))}`), 409, "sealed-pending");
    await toolRefused(tool(w, "sealed_resolve", { ref: ref(sid) }), "sealed-pending");
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref(sid)])), 409, "sealed-pending");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref(sid)])), "sealed-pending");
    const { op } = await operation(w, [ref(sid, 1)]);
    await refused(release(w, sid, { operation: op, sink: SINK, version: 1 }), 409, "sealed-pending");
    await toolRefused(tool(w, "sealed_release", { ref: ref(sid, 1), operation: op, sink: SINK }), "sealed-pending");
  },

  "sealed-unconfirmed": async () => {
    const w = await world();
    const sid = await sealValue(w);
    confirm(w, sid, 1, "Erika Muster");
    const { op } = await operation(w, [ref(sid, 1)]);
    await refused(release(w, sid, { operation: op, sink: SINK }), 409, "sealed-unconfirmed");
    await toolRefused(tool(w, "sealed_release", { ref: ref(sid, 1), operation: op, sink: SINK }), "sealed-unconfirmed");
  },

  unauthorized: async () => {
    const w = await world();
    await refused(w.app.request("/v1/sealed", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(valueSeal(w)) }), 401, "unauthorized");
  },

  "channel-not-allowed": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w), CARLA), 403, "channel-not-allowed");
    await toolRefused(tool(w, "sealed_create", valueSeal(w), CARLA), "channel-not-allowed");
    await toolRefused(tool(w, "sealed_release", { ref: ref("s0001", 1), operation: "op-aaaaaaaaaaaa", sink: SINK }, CARLA), "channel-not-allowed");
  },

  "scope-not-allowed": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { scope: "delta" })), 403, "scope-not-allowed");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { scope: "delta" })), "scope-not-allowed");
    await toolRefused(tool(w, "sealed_release", { ref: ref("s0001", 1, "delta"), operation: "op-aaaaaaaaaaaa", sink: SINK }), "scope-not-allowed");
  },

  "rate-limited": async () => {
    const w = await ready();
    const ch = channel(w);
    const handedTask = await handed(w, ch);
    const id = handedTask.release_id;
    // Five waits at once: four take the grant's places and wait for the outcome, so the first answer is the fifth's 429.
    const answers = Array.from({ length: 5 }, () => status(w, id, "&wait=15"));
    const first = await Promise.race(answers.map(async (answer, index) => (await answer, index)));
    await refused(answers[first] ?? Promise.reject(new Error("no answer")), 429, "rate-limited");
    await toolRefused(tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: id, wait: 15 }), "rate-limited");
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(w, handedTask, alwaysOn)))).status).toBe(201);
    expect((await Promise.all(answers)).map((answer) => answer.status).sort()).toEqual([200, 200, 200, 200, 429]);
  },

  "scope-locked": async () => {
    const w = await world();
    w.stores.ops.raiseVersionCount("beta", 999);
    await refused(api(w, "GET", `/v1/sealed/resolve?ref=${encodeURIComponent(ref("s0001", 1, "beta"))}`), 503, "scope-locked");
    await toolRefused(tool(w, "sealed_resolve", { ref: ref("s0001", 1, "beta") }), "scope-locked");
    const r = await ready();
    const ch = channel(r);
    const handedTask = await handed(r, ch);
    await channelRefused(call(r, channel(r, { locked: ["acme"] }), alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(r, handedTask, alwaysOn))), 503, "scope-locked");
  },

  "sealed-busy": async () => {
    const w = await world();
    // The grant's second dated seal goes to beta: a second one in acme would queue behind the first in `sealSerialized`.
    await pinEpoch(scopeDb(w, "beta"), keys, { ...strictSet(keys, 1, FLOORS), scope: "beta" });
    await pinEpoch(scopeDb(w, "beta"), keys, { ...standardSet(keys, 1, 1), scope: "beta" });
    const place = held();
    w.hooks.verified = place.hook;
    const first = seal(w, await datedSeal(w));
    try {
      await place.inside;
      const busy = await refused(seal(w, await datedSeal(w, { scope: "beta" })), 503, "sealed-busy");
      expect(busy.headers.get("retry-after")).toBe("10");
    } finally {
      place.free();
    }
    expect((await first).status).toBe(201);
    // A document being read holds the grant's whole document budget: a second one waits for the read time (90 s).
    let reached = (): void => undefined;
    const reading = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let stop = (): void => undefined;
    const stalled = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          stop = () => {
            controller.error(new Error("erfundener Abbruch"));
          };
        },
        pull: () => {
          reached();
          return new Promise<void>(() => undefined);
        },
      },
      { highWaterMark: 0 },
    );
    const headers = { "cf-access-jwt-assertion": await jwt(w, ANNA, AUD.api), "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
    const reader = Promise.resolve(w.app.request("/v1/sealed", { method: "POST", headers, body: stalled, duplex: "half" }));
    try {
      await reading;
      const document = await refused(sealDocument(w, "application/pdf"), 503, "sealed-busy");
      expect(document.headers.get("retry-after")).toBe("90");
    } finally {
      stop();
    }
    expect((await reader).status).toBe(400);
  },

  "read-timeout": async () => {
    const w = await world();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    let pulled = (): void => undefined;
    const reading = new Promise<void>((resolve) => {
      pulled = resolve;
    });
    const stalled = new ReadableStream<Uint8Array>({ pull: () => (pulled(), new Promise<void>(() => undefined)) }, { highWaterMark: 0 });
    const headers = { "cf-access-jwt-assertion": await jwt(w, ANNA, AUD.api), "content-type": "application/json" };
    const answer = Promise.resolve(w.app.request("/v1/sealed", { method: "POST", headers, body: stalled, duplex: "half" }));
    await reading;
    // Past the body's read time of `POST /v1/sealed` (90 s).
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await refused(answer, 408, "read-timeout");
  },

  "payload-too-large": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { value: "x".repeat(300 * 1024) })), 413, "payload-too-large");
    const r = await ready({ change: { sinks: ["caller"] } });
    const ch = channel(r);
    const handedTask = await handed(r, ch, "caller");
    await channelRefused(call(r, ch, alwaysOn, "POST", OUTCOMES, frame(outcomeOf(r, handedTask, alwaysOn), Buffer.alloc(CALLER_PART_MAX_BYTES + 1, 0x41))), 413, "payload-too-large");
  },

  "sealed-off": async () => {
    const w = await world({ sealed: null });
    await refused(seal(w, valueSeal(w)), 409, "sealed-off");
    await toolRefused(tool(w, "sealed_create", valueSeal(w)), "sealed-off");
    await refused(release(w, "s0001", { operation: "op-aaaaaaaaaaaa", sink: SINK }), 409, "sealed-off");
    await toolRefused(tool(w, "sealed_release", { ref: ref("s0001", 1), operation: "op-aaaaaaaaaaaa", sink: SINK }), "sealed-off");
  },

  "sealed-scope-off": async () => {
    const w = await world({ sealed: { scopes: { acme: { tier: "standard" } }, purposes: { "tax-filing": { basis: "art-6-1-c" } } } });
    await refused(seal(w, valueSeal(w, { scope: "beta" })), 409, "sealed-scope-off");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { scope: "beta" })), "sealed-scope-off");
    await refused(api(w, "POST", "/v1/sealed/beta/s0001/releases", { operation: "op-aaaaaaaaaaaa", sink: SINK }), 409, "sealed-scope-off");
    await toolRefused(tool(w, "sealed_release", { ref: ref("s0001", 1, "beta"), operation: "op-aaaaaaaaaaaa", sink: SINK }), "sealed-scope-off");
  },

  "validation-failed": async () => {
    const w = await world();
    await refused(seal(w, "{not json"), 400, "validation-failed");
    await refused(release(w, "s0001", { operation: "op-aaaaaaaaaaaa", sink: "nowhere" }), 400, "validation-failed");
    const r = await ready();
    const ch = channel(r);
    const handedTask = await handed(r, ch);
    const signed = JSON.parse(signedBody(alwaysOn.signing, OUTCOME, outcomeOf(r, handedTask, alwaysOn))) as Record<string, unknown>;
    await channelRefused(call(r, ch, alwaysOn, "POST", OUTCOMES, JSON.stringify({ ...signed, value: VALUE })), 400, "validation-failed");
  },

  // `POST /v1/sealed` and `GET /v1/sealed/:scope/next` (PR 3).

  "sealed-kind-unknown": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { kind: "unknown-kind" })), 400, "sealed-kind-unknown");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { kind: "unknown-kind" })), "sealed-kind-unknown");
    await refused(api(w, "GET", "/v1/sealed/acme/next?kind=unknown-kind"), 400, "sealed-kind-unknown");
  },

  "sealed-form-mismatch": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { kind: "contract" })), 400, "sealed-form-mismatch");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { kind: "contract" })), "sealed-form-mismatch");
  },

  "sealed-valid-until-not-allowed": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { valid_until: "2027-01-31" })), 400, "sealed-valid-until-not-allowed");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { valid_until: "2027-01-31" })), "sealed-valid-until-not-allowed");
  },

  "sealed-subject-type": async () => {
    const w = await world();
    const department = seedEntity(scopeDb(w), { name: "Vertrieb", type: "department", status: "active" });
    await refused(seal(w, valueSeal(w, { subject: entitySubject(w, department) })), 400, "sealed-subject-type");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { subject: entitySubject(w, department) })), "sealed-subject-type");
  },

  "sealed-subject-unresolved": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { subject: { type: "unresolved" } })), 400, "sealed-subject-unresolved");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { subject: { type: "unresolved" } })), "sealed-subject-unresolved");
  },

  "sealed-media-type": async () => {
    const w = await world();
    await refused(sealDocument(w, "application"), 400, "sealed-media-type");
  },

  "sealed-blob-padding": async () => {
    const w = await world();
    const blob = await encryptToRecipients(envelope().subarray(0, 255), headRecipients(w));
    await refused(seal(w, clientSeal(blob)), 400, "sealed-blob-padding");
  },

  "sealed-blob-header": async () => {
    const w = await world();
    await refused(seal(w, clientSeal(Buffer.from("not an age file"))), 400, "sealed-blob-header");
  },

  "sealed-blob-stanza-type": async () => {
    const w = await world();
    const own = await stanzas(w);
    const scrypt = { type: "scrypt", args: [b64(Buffer.alloc(16, 1)), "18"], body: Buffer.alloc(32, 5) };
    await refused(seal(w, clientSeal(ageFile(own.map((stanza, i) => (i === 2 ? scrypt : stanza))))), 400, "sealed-blob-stanza-type");
  },

  "sealed-blob-stanza-shape": async () => {
    const w = await world();
    const own = await stanzas(w);
    const shaped = own.map((stanza) => (stanza.type === "X25519" ? { ...stanza, args: [...stanza.args, "extra"] } : stanza));
    await refused(seal(w, clientSeal(ageFile(shaped))), 400, "sealed-blob-stanza-shape");
  },

  "sealed-blob-stanza-count": async () => {
    const w = await world();
    const blob = await encryptToRecipients(envelope(), [...headRecipients(w), await x25519Recipient()]);
    await refused(seal(w, clientSeal(blob)), 400, "sealed-blob-stanza-count");
  },

  "sealed-blob-recipient-types": async () => {
    const w = await world();
    const [tag = "", , recovery = ""] = headRecipients(w);
    const blob = await encryptToRecipients(envelope(), [tag, await x25519Recipient(), recovery]);
    await refused(seal(w, clientSeal(blob)), 400, "sealed-blob-recipient-types");
  },

  "sealed-blob-unknown-tag": async () => {
    const w = await world();
    const [, second = "", recovery = ""] = headRecipients(w);
    const blob = await encryptToRecipients(envelope(), [tagRecipient(), second, recovery]);
    await refused(seal(w, clientSeal(blob)), 400, "sealed-blob-unknown-tag");
  },

  "sealed-blob-tag-twice": async () => {
    const w = await world();
    const own = await stanzas(w);
    const first = own[0];
    if (first === undefined) throw new Error("no stanza");
    await refused(seal(w, clientSeal(ageFile(own.map((stanza, i) => (i === 1 ? first : stanza))))), 400, "sealed-blob-tag-twice");
  },

  // Subject and sealing head (PR 3).

  "sealed-subject-unknown": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { subject: { type: "entity", ref: "entity/acme-e9999" } })), 404, "sealed-subject-unknown");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { subject: { type: "entity", ref: "entity/acme-e9999" } })), "sealed-subject-unknown");
  },

  "sealed-subject-archived": async () => {
    const w = await world();
    const archived = seedEntity(scopeDb(w), { name: "Erika Beispiel", type: "person", status: "active" });
    archive(w, archived);
    await refused(seal(w, valueSeal(w, { subject: entitySubject(w, archived) })), 409, "sealed-subject-archived");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { subject: entitySubject(w, archived) })), "sealed-subject-archived");
    const r = await ready();
    archive(r);
    await refused(api(r, "POST", "/v1/sealed/operations", draft(r, [ref(r.sid, 1)])), 409, "sealed-subject-archived");
    await toolRefused(tool(r, "sealed_operation_propose", draft(r, [ref(r.sid, 1)])), "sealed-subject-archived");
    await refused(release(r, r.sid, { operation: r.op, sink: SINK }), 409, "sealed-subject-archived");
    await toolRefused(tool(r, "sealed_release", { ref: ref(r.sid, 1), operation: r.op, sink: SINK }), "sealed-subject-archived");
  },

  redacted: async () => {
    const w = await world();
    insert(scopeDb(w), "redaction", { seq: 1, id: "acme-t0001", target: `entity/${w.entity}`, category: "other", decided_by: "person:1", decided_by_identity: ANNA, redacted_at: "2026-11-01T10:00:00Z" });
    await refused(seal(w, valueSeal(w)), 409, "redacted");
    await toolRefused(tool(w, "sealed_create", valueSeal(w)), "redacted");
  },

  "sealed-no-sealing-head": async () => {
    const w = await world({ pins: false });
    await refused(seal(w, valueSeal(w)), 409, "sealed-no-sealing-head");
    await toolRefused(tool(w, "sealed_create", valueSeal(w)), "sealed-no-sealing-head");
    // The operation routes: a signature in beta, whose chain has no strict head.
    const r = await world();
    const { op, text } = await operation(r, [ref(await sealConfirmed(r), 1)], {}, false);
    scopeDb(r, "beta").prepare("INSERT INTO sealed_operation (op, statement, drafted_by, drafted_at) VALUES (?, ?, 'person:1', ?)").run(op, text, NOW.toISOString());
    await refused(api(r, "POST", `/v1/sealed/operations/${op}/signature?scope=beta`, { signature: signOp(text) }), 409, "sealed-no-sealing-head");
  },

  "sealed-kind-floor": async () => {
    const w = await world();
    await refused(seal(w, valueSeal(w, { kind: "floored-id" })), 409, "sealed-kind-floor");
    await toolRefused(tool(w, "sealed_create", valueSeal(w, { kind: "floored-id" })), "sealed-kind-floor");
  },

  "sealed-head-moved": async () => {
    // Through `POST /v1/sealed` and `sealed_create` only. The signature route of an operation checks with ssh-keygen
    // through no seam a test can hold, so its reread is proved at the function in test/http/sealed-operations.test.ts
    // ("refuses with 409 sealed-head-moved …"), and its status is the static 409 of `OPERATION_STATUS`.
    const w = await world();
    let epoch = 1;
    const rebase = async (): Promise<void> => {
      epoch += 1;
      await pinEpoch(scopeDb(w), keys, standardSet(keys, epoch, 1));
    };
    w.hooks.encrypt = rebase;
    await refused(seal(w, valueSeal(w)), 409, "sealed-head-moved");
    w.hooks.encrypt = rebase;
    await toolRefused(tool(w, "sealed_create", valueSeal(w)), "sealed-head-moved");
  },

  "sealed-entry-moved": async () => {
    const w = await world();
    const blob = await encryptToRecipients(envelope("s0002"), headRecipients(w));
    await refused(seal(w, clientSeal(blob, { sid: "s0002" })), 409, "sealed-entry-moved");
  },

  "sealed-epoch-not-head": async () => {
    const w = await world();
    const blob = await encryptToRecipients(envelope(), headRecipients(w));
    await refused(seal(w, clientSeal(blob, { epoch: 2 })), 409, "sealed-epoch-not-head");
  },

  // `POST /v1/sealed` with a day (4e-1b) and the signed statements of the operation routes (4b).

  "sealed-dates-unsigned": async () => {
    const w = await world();
    const payload = await datedSeal(w);
    await refused(seal(w, Object.fromEntries(Object.entries(payload).filter(([key]) => !key.startsWith("dates_")))), 400, "sealed-dates-unsigned");
  },

  "sealed-dates-mismatch": async () => {
    const w = await world();
    await refused(seal(w, await datedSeal(w, { change: { instance: "inst-b" } })), 400, "sealed-dates-mismatch");
  },

  "sealed-statement-not-canonical": async () => {
    const w = await world();
    const blob = await encryptToRecipients(envelope("s0001", "id-card"), headRecipients(w));
    const statement = { v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: sha256Hex(blob), strict_epoch: 1, valid_until: "2027-01-31", document_date: null, at: NOW.toISOString() };
    await refused(seal(w, await datedSeal(w, { text: JSON.stringify(statement, null, 1) })), 400, "sealed-statement-not-canonical");
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    const loose = JSON.stringify({ v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: op, at: NOW.toISOString() }, null, 1);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, revokeOf(op, {}, keys.online, loose)), 400, "sealed-statement-not-canonical");
  },

  "sealed-statement-invalid": async () => {
    const w = await world();
    await refused(seal(w, await datedSeal(w, { change: { label: "x" } })), 400, "sealed-statement-invalid");
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, revokeOf(op, { label: "x" })), 400, "sealed-statement-invalid");
  },

  "sealed-statement-future": async () => {
    const w = await world();
    const later = new Date(NOW.getTime() + 6 * 60_000).toISOString();
    await refused(seal(w, await datedSeal(w, { change: { at: later } })), 400, "sealed-statement-future");
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, revokeOf(op, { at: later })), 422, "sealed-statement-future");
  },

  "sealed-not-a-signer": async () => {
    const w = await world();
    await refused(seal(w, await datedSeal(w, { key: stranger })), 400, "sealed-not-a-signer");
  },

  "sealed-signature-invalid": async () => {
    const w = await world();
    const other = sshSign(keys.recovery, "groundnote-sealed-dates", Buffer.from("andere Bytes", "utf8"));
    await refused(seal(w, await datedSeal(w, { signature: other })), 400, "sealed-signature-invalid");
    const { op, text } = await operation(w, [ref(await sealConfirmed(w), 1)], {}, false);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/signature?scope=acme`, { signature: signOp(`${text} `) }), 422, "sealed-signature-invalid");
  },

  "sealed-signature-malformed": async () => {
    const w = await world();
    await refused(seal(w, await datedSeal(w, { signature: "keine Signatur" })), 400, "sealed-signature-malformed");
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, { ...revokeOf(op), signature: "keine Signatur" }), 400, "sealed-signature-malformed");
  },

  "sealed-dates-epoch": async () => {
    const w = await world();
    await refused(seal(w, await datedSeal(w, { change: { strict_epoch: 9 } })), 409, "sealed-dates-epoch");
  },

  // The operation routes (4b).

  "sealed-purpose-unknown": async () => {
    const w = await world();
    const sid = await sealConfirmed(w);
    const unknown = { purpose: { code: "unknown-purpose", note: "" } };
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref(sid, 1)], unknown)), 400, "sealed-purpose-unknown");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref(sid, 1)], unknown)), "sealed-purpose-unknown");
  },

  "sealed-operation-ref-scope": async () => {
    const w = await world();
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref("s0001", 1, "beta")])), 400, "sealed-operation-ref-scope");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref("s0001", 1, "beta")])), "sealed-operation-ref-scope");
  },

  "sealed-operation-signer": async () => {
    const w = await world();
    const { op, text } = await operation(w, [ref(await sealConfirmed(w), 1)], {}, false);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/signature?scope=acme`, { signature: signOp(text, stranger) }), 403, "sealed-operation-signer");
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, revokeOf(op, {}, stranger)), 403, "sealed-operation-signer");
  },

  "sealed-operation-unknown": async () => {
    const w = await world();
    await refused(api(w, "GET", "/v1/sealed/operations/op-aaaaaaaaaaaa?scope=acme"), 404, "sealed-operation-unknown");
  },

  "sealed-purpose-not-allowed": async () => {
    const w = await world();
    const sid = await sealConfirmed(w);
    const betaOnly = { purpose: { code: "beta-only", note: "" } };
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref(sid, 1)], betaOnly)), 409, "sealed-purpose-not-allowed");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref(sid, 1)], betaOnly)), "sealed-purpose-not-allowed");
  },

  "sealed-operation-signed": async () => {
    const w = await world();
    const { op, text } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/signature?scope=acme`, { signature: signOp(text, keys.recovery) }), 409, "sealed-operation-signed");
  },

  "sealed-operation-revoke-exists": async () => {
    const w = await world();
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    const path = `/v1/sealed/operations/${op}/revoke?scope=acme`;
    expect((await api(w, "POST", path, revokeOf(op))).status).toBe(200);
    await refused(api(w, "POST", path, revokeOf(op, {}, keys.recovery)), 409, "sealed-operation-revoke-exists");
  },

  "sealed-operation-lifetime": async () => {
    const w = await world();
    const sid = await sealConfirmed(w);
    const long = { not_after: new Date(NOW.getTime() + 8 * DAY).toISOString() };
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref(sid, 1)], long)), 422, "sealed-operation-lifetime");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref(sid, 1)], long)), "sealed-operation-lifetime");
  },

  "sealed-operation-revoke-target": async () => {
    const w = await world();
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, revokeOf("op-bbbbbbbbbbbb")), 422, "sealed-operation-revoke-target");
  },

  "sealed-wrong-instance": async () => {
    const w = await world();
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, revokeOf(op, { instance: "inst-b" })), 422, "sealed-wrong-instance");
  },

  "sealed-wrong-scope": async () => {
    const w = await world();
    const { op } = await operation(w, [ref(await sealConfirmed(w), 1)]);
    await refused(api(w, "POST", `/v1/sealed/operations/${op}/revoke?scope=acme`, revokeOf(op, { scope: "beta" })), 422, "sealed-wrong-scope");
  },

  // A release (4g-2, 5e).

  "release-unknown": async () => {
    const w = await ready();
    await refused(status(w, "rel-aaaaaaaaaaaa"), 404, "release-unknown");
    await toolRefused(tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: "rel-aaaaaaaaaaaa" }), "release-unknown");
  },

  "sealed-document-not-mcp": async () => {
    const w = await world();
    const created = await sealDocument(w, "application/pdf");
    expect(created.status).toBe(201);
    const document = /\/(s\d+)@/.exec(((await created.json()) as { ref: string }).ref)?.[1] ?? "";
    confirm(w, document);
    const { op } = await operation(w, [ref(document, 1)]);
    await toolRefused(tool(w, "sealed_release", { ref: ref(document, 1), operation: op, sink: "caller" }), "sealed-document-not-mcp");
  },

  "sealed-value-not-text": async () => {
    const w = await ready({ change: { sinks: ["caller"] } });
    const id = (await tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: "caller" })).structuredContent?.release_id as string;
    const ch = channel(w);
    const handedTask = await task(w, ch);
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, frame(outcomeOf(w, handedTask, alwaysOn), Buffer.from([0x45, 0xff, 0xfe, 0x52])))).status).toBe(201);
    const result = await tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: id });
    await toolRefused(result, "sealed-value-not-text");
    expect(result.structuredContent).toMatchObject({ release_id: id });
  },

  "release-denied": async () => {
    const w = await world();
    const sid = await sealValue(w);
    const { op } = await operation(w, [ref(sid, 1)]);
    await refused(release(w, sid, { operation: op, sink: SINK }, BERTA), 403, "release-denied");
    await toolRefused(tool(w, "sealed_release", { ref: ref(sid, 1), operation: op, sink: SINK }, BERTA), "release-denied");
  },

  "sealed-epoch-voided": async () => {
    const w = await ready();
    const db = scopeDb(w);
    const one = (db.prepare("SELECT statement FROM sealed_recipient_set WHERE tier = 'standard' AND epoch = 1").get() as { statement: string }).statement;
    const rebase = { ...standardSet(keys, 2, 1), created_at: "2026-11-10T10:00:02Z", supersedes: { base: 0, base_sha256: null, voided: [epochSha256(one)] } };
    sealedInsert(db, "sealed_recipient_set", { tier: "standard", epoch: 2, statement: canonicalJson(rebase), signature: SIGNATURE, signer_fingerprint: FINGERPRINT, received_at: "2026-11-10T10:00:03Z" });
    await refused(release(w, w.sid, { operation: w.op, sink: SINK }), 409, "sealed-epoch-voided");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: SINK }), "sealed-epoch-voided");
  },

  "sealed-locked": async () => {
    const w = await ready();
    const at = "2026-11-02T10:00:00Z";
    const statement = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "lock", target: w.sid, at });
    sealedInsert(scopeDb(w), "sealed_event", { entry_id: `acme-${w.sid}`, n: null, blob_sha256: null, kind: "lock", at, by: FINGERPRINT, statement, signature: SIGNATURE, reason_code: null });
    await refused(release(w, w.sid, { operation: w.op, sink: SINK }), 423, "sealed-locked");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: SINK }), "sealed-locked");
  },

  "ref-not-in-operation": async () => {
    const w = await ready();
    await refused(release(w, "s0009", { operation: w.op, sink: SINK }), 403, "ref-not-in-operation");
    await toolRefused(tool(w, "sealed_release", { ref: ref("s0009", 1), operation: w.op, sink: SINK }), "ref-not-in-operation");
  },

  "holder-unavailable": async () => {
    const w = await ready();
    await refused(release(w, w.sid, { operation: w.op, sink: "display" }), 503, "holder-unavailable");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: "display" }), "holder-unavailable");
  },

  // The key-holder channel (4g-3, 4g-4).

  "sealed-outcome-invalid": async () => {
    const w = await ready();
    const ch = channel(w);
    const handedTask = await handed(w, ch);
    await channelRefused(call(w, ch, interactive, "POST", OUTCOMES, signedBody(interactive.signing, OUTCOME, outcomeOf(w, handedTask, interactive))), 400, "sealed-outcome-invalid", "sealed-outcome-holder");
  },

  "sealed-outcome-invalid/sealed-outcome-part": async () => {
    const w = await ready();
    const ch = channel(w);
    const handedTask = await handed(w, ch);
    await channelRefused(call(w, ch, alwaysOn, "POST", OUTCOMES, `${signedBody(alwaysOn.signing, OUTCOME, outcomeOf(w, handedTask, alwaysOn))}\n${VALUE}`), 400, "sealed-outcome-invalid", "sealed-outcome-part");
  },

  "sealed-report-invalid": async () => {
    const w = await ready();
    const ch = channel(w);
    const handedTask = await handed(w, ch);
    const report = { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn.id, release_id: handedTask.release_id, op: w.op, sink: SINK, delivered_at: NOW.toISOString() };
    await channelRefused(call(w, ch, alwaysOn, "POST", DELIVERIES, signedBody(alwaysOn.signing, REPORT, report)), 400, "sealed-report-invalid", "sealed-report-not-released");
  },

  // The re-seal paths of the channel (16.19 4j-1).

  "sealed-reseal-not-pinned": async () => {
    const r = await resealing();
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, r.start({ epoch: 1 }))), 409, "sealed-reseal-not-pinned");
  },

  "sealed-reseal-exists": async () => {
    const r = await resealing();
    expect((await call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, r.start()))).status).toBe(201);
    const other = r.start({ started_at: new Date(NOW.getTime() - 1000).toISOString() });
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, other)), 409, "sealed-reseal-exists");
  },

  "sealed-reseal-run-ended": async () => {
    const r = await resealing();
    expect((await call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, r.start()))).status).toBe(201);
    const end = { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn.id, run: RESEAL_RUN, count: 0, ended_at: NOW.toISOString() };
    expect((await call(r, r.ch, alwaysOn, "POST", RESEAL_END_PATH, signedBody(alwaysOn.signing, RESEAL_END, end))).status).toBe(201);
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_BLOB_PATH, JSON.stringify({ run: RESEAL_RUN, scope: "acme", sid: r.sid, n: 1, code: "sealed-dates-mismatch" })), 409, "sealed-reseal-run-ended");
  },

  "sealed-reseal-invalid": async () => {
    const r = await resealing();
    const future = r.start({ started_at: new Date(NOW.getTime() + DAY).toISOString() });
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, future)), 400, "sealed-reseal-invalid", "sealed-statement-future");
  },

  "sealed-reseal-holder": async () => {
    const r = await resealing();
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, r.start({ holder: interactive.id }))), 400, "sealed-reseal-invalid", "sealed-reseal-holder");
  },

  "sealed-reseal-run-unknown": async () => {
    const r = await resealing();
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_BLOB_PATH, JSON.stringify({ run: RESEAL_RUN, scope: "acme", sid: r.sid, n: 1, code: "sealed-dates-mismatch" })), 400, "sealed-reseal-invalid", "sealed-reseal-run-unknown");
  },

  "keyholder-auth": async () => {
    const r = await resealing();
    const unknown: Holder = { id: holderId(), signing: stranger, auth: stranger };
    await channelRefused(call(r, r.ch, unknown, "POST", RESEAL_BLOB_PATH, Buffer.alloc(2 * 64 * 1024, 0x41)), 401, "keyholder-auth");
  },

  "sealed-reseal-skip-invalid": async () => {
    const r = await resealing();
    expect((await call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, r.start()))).status).toBe(201);
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_BLOB_PATH, JSON.stringify({ run: RESEAL_RUN, scope: "acme", sid: "s9999", n: 1, code: "sealed-dates-mismatch" })), 400, "sealed-reseal-invalid", "sealed-reseal-skip-invalid");
  },

  "sealed-reseal-map-invalid": async () => {
    const r = await resealing();
    expect((await call(r, r.ch, alwaysOn, "POST", RESEAL_START_PATH, signedBody(alwaysOn.signing, RESEAL_START, r.start()))).status).toBe(201);
    const upload = await encryptToRecipients(Buffer.from("erfunden neu versiegelt", "utf8"), encryptionRecipients({ set: r.head, sha256: epochSha256(canonicalJson(r.head)) }));
    const map = { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn.id, run: RESEAL_RUN, sid: r.sid, n: 1, old_sha256: "f".repeat(64), new_sha256: sha256Hex(upload), at: NOW.toISOString() };
    const body = Buffer.concat([Buffer.from(signedBody(alwaysOn.signing, RESEAL_MAP, map), "utf8"), Buffer.from("\n", "utf8"), upload]);
    await channelRefused(call(r, r.ch, alwaysOn, "POST", RESEAL_BLOB_PATH, body), 400, "sealed-reseal-invalid", "sealed-reseal-map-invalid");
  },

  "sealed-outcome-exists": async () => {
    const w = await ready();
    const ch = channel(w);
    const handedTask = await handed(w, ch);
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(w, handedTask, alwaysOn)))).status).toBe(201);
    const denied = outcomeOf(w, handedTask, alwaysOn, { outcome: "denied", reason: "user-denied" });
    await channelRefused(call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, denied)), 409, "sealed-outcome-exists");
  },

  "sealed-report-exists": async () => {
    const w = await ready();
    const ch = channel(w);
    const handedTask = await handed(w, ch);
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(w, handedTask, alwaysOn)))).status).toBe(201);
    const report = { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn.id, release_id: handedTask.release_id, op: w.op, sink: SINK, delivered_at: NOW.toISOString() };
    expect((await call(w, ch, alwaysOn, "POST", DELIVERIES, signedBody(alwaysOn.signing, REPORT, report))).status).toBe(201);
    const again = { ...report, delivered_at: new Date(NOW.getTime() + 1000).toISOString() };
    await channelRefused(call(w, ch, alwaysOn, "POST", DELIVERIES, signedBody(alwaysOn.signing, REPORT, again)), 409, "sealed-report-exists");
  },

  "keyholder-busy": async () => {
    const w = await ready();
    const ch = channel(w);
    const waiting = call(w, ch, alwaysOn, "GET", `${POLL}&wait=20`);
    await vi.waitFor(async () => {
      await channelRefused(call(w, ch, alwaysOn, "GET", POLL), 503, "keyholder-busy");
    }, { timeout: 10_000 });
    await asked(w);
    expect((await waiting).status).toBe(200);
  },

  "sealed-outcome-journal-behind": async () => {
    const w = await ready();
    const ch = channel(w);
    const one = await handed(w, ch);
    const two = await handed(w, ch);
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(w, one, alwaysOn)))).status).toBe(201);
    const emptied = outcomeOf(w, two, alwaysOn, { journal_lines: 0, journal_sha256: "0".repeat(64) });
    await channelRefused(call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, emptied)), 409, "sealed-outcome-journal-behind");
  },

  "sealed-holder-journal-behind": async () => {
    const w = await ready();
    const ch = channel(w);
    const one = await handed(w, ch);
    const two = await handed(w, ch);
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, outcomeOf(w, one, alwaysOn)))).status).toBe(201);
    const emptied = outcomeOf(w, two, alwaysOn, { journal_lines: 0, journal_sha256: "0".repeat(64) });
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, emptied))).status).toBe(409);
    await channelRefused(call(w, ch, alwaysOn, "GET", POLL), 409, "sealed-holder-journal-behind");
  },

  "caller-store-full": async () => {
    const w = await ready({ perGrant: 1, change: { sinks: ["caller"] } });
    const ch = channel(w);
    await asked(w, "caller");
    await asked(w, "caller");
    const one = await task(w, ch);
    const two = await task(w, ch);
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, frame(outcomeOf(w, one, alwaysOn), Buffer.from(VALUE, "utf8")))).status).toBe(201);
    await channelRefused(call(w, ch, alwaysOn, "POST", OUTCOMES, frame(outcomeOf(w, two, alwaysOn), Buffer.from(VALUE, "utf8"))), 503, "caller-store-full");
  },

  // The operation's and the release's own state (PR 4).

  "operation-required": async () => {
    const w = await ready();
    await refused(release(w, w.sid, { operation: "op-aaaaaaaaaaaa", sink: SINK }), 403, "operation-required");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: "op-aaaaaaaaaaaa", sink: SINK }), "operation-required");
  },

  "operation-unsigned": async () => {
    const w = await world();
    const sid = await sealConfirmed(w);
    const { op } = await operation(w, [ref(sid, 1)], {}, false);
    await refused(release(w, sid, { operation: op, sink: SINK }), 403, "operation-unsigned");
    await toolRefused(tool(w, "sealed_release", { ref: ref(sid, 1), operation: op, sink: SINK }), "operation-unsigned");
  },

  "operation-expired": async () => {
    const w = await ready();
    w.clock.now = new Date(NOW.getTime() + DAY + 60_000);
    await refused(release(w, w.sid, { operation: w.op, sink: SINK }), 403, "operation-expired");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: SINK }), "operation-expired");
  },

  "operation-exhausted": async () => {
    const w = await ready({ change: { max_releases: 1 } });
    await asked(w);
    await refused(release(w, w.sid, { operation: w.op, sink: SINK }), 403, "operation-exhausted");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: SINK }), "operation-exhausted");
  },

  "operation-revoked": async () => {
    const w = await ready();
    expect((await api(w, "POST", `/v1/sealed/operations/${w.op}/revoke?scope=acme`, revokeOf(w.op))).status).toBe(200);
    await refused(release(w, w.sid, { operation: w.op, sink: SINK }), 403, "operation-revoked");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: SINK }), "operation-revoked");
  },

  "requester-not-in-operation": async () => {
    const w = await ready({ change: { requesters: ["service:3"] } });
    await refused(release(w, w.sid, { operation: w.op, sink: SINK }), 403, "requester-not-in-operation");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: SINK }), "requester-not-in-operation");
  },

  "sink-not-in-operation": async () => {
    const w = await ready({ change: { sinks: [SINK] } });
    await refused(release(w, w.sid, { operation: w.op, sink: "caller" }), 403, "sink-not-in-operation");
    await toolRefused(tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: "caller" }), "sink-not-in-operation");
  },

  "release-pending": async () => {
    const w = await ready();
    const id = await asked(w);
    const pending = await status(w, id);
    expect([pending.status, await pending.json()]).toMatchObject([202, { status: "release-pending", release_id: id }]);
    const result = await tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: id });
    expect([result.isError, result.structuredContent]).toMatchObject([undefined, { status: "release-pending", release_id: id }]);
  },

  "release-expired": async () => {
    const w = await ready();
    const id = await asked(w);
    w.clock.now = new Date(NOW.getTime() + 11 * 60_000);
    await refused(status(w, id), 410, "release-expired");
    await toolRefused(tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: id }), "release-expired");
  },

  "release-consumed": async () => {
    const w = await ready({ change: { sinks: ["caller"] } });
    const ch = channel(w);
    const viaApi = await handed(w, ch, "caller");
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, frame(outcomeOf(w, viaApi, alwaysOn), Buffer.from(VALUE, "utf8")))).status).toBe(201);
    expect((await status(w, viaApi.release_id)).status).toBe(200);
    await refused(status(w, viaApi.release_id), 410, "release-consumed");
    const id = (await tool(w, "sealed_release", { ref: ref(w.sid, 1), operation: w.op, sink: "caller" })).structuredContent?.release_id as string;
    const viaTool = await task(w, ch);
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, frame(outcomeOf(w, viaTool, alwaysOn), Buffer.from(VALUE, "utf8")))).status).toBe(201);
    expect((await tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: id })).isError).not.toBe(true);
    await toolRefused(tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: id }), "release-consumed");
  },

  "purpose-sensitive": async () => {
    const w = await world();
    const sid = await sealConfirmed(w);
    const sensitive = { purpose: { code: "tax-filing", note: "Zugang: AKIAZ4XQ7VWERFUNDEN1" } };
    await refused(api(w, "POST", "/v1/sealed/operations", draft(w, [ref(sid, 1)], sensitive)), 422, "purpose-sensitive");
    await toolRefused(tool(w, "sealed_operation_propose", draft(w, [ref(sid, 1)], sensitive)), "purpose-sensitive");
  },
};

/** One value of the entity, confirmed by a signer; returns its sid. */
async function sealConfirmed(w: World): Promise<string> {
  const sid = await sealValue(w);
  confirm(w, sid);
  return sid;
}

// `release-denied` with each reason of 16.10, from the always-on holder's denial through the channel, read by the route
// and by `sealed_release_status`.
for (const reason of ["cap", "stopped", "pre-check", "user-denied", "envelope-mismatch", "label-mismatch", "blob-mismatch", "unconfirmed", "replay", "operation"]) {
  CASES[`release-denied/${reason}`] = async () => {
    const w = await ready();
    const ch = channel(w);
    const handedTask = await handed(w, ch);
    const denied = outcomeOf(w, handedTask, alwaysOn, { outcome: "denied", reason });
    expect((await call(w, ch, alwaysOn, "POST", OUTCOMES, signedBody(alwaysOn.signing, OUTCOME, denied))).status).toBe(201);
    await refused(status(w, handedTask.release_id), 403, "release-denied", reason);
    await toolRefused(tool(w, "sealed_release_status", { ref: ref(w.sid, 1), release_id: handedTask.release_id }), "release-denied", reason);
  };
}

describe("the error table of 16.10 against the sealed routes and tools (16.15 5f)", () => {
  it("has exactly one case per code of the rows marked PR 5 or lower, and every word it skips is in the table", () => {
    const { codes, words } = tableCodes();
    expect(codes.filter((code) => !Object.hasOwn(CASES, code)), "codes without a case").toEqual([]);
    expect(Object.keys(CASES).filter((code) => !codes.includes(code)), "cases without a code").toEqual([]);
    expect([...words].sort()).toEqual(NOT_CODES);
  });

  for (const [code, run] of Object.entries(CASES)) it(code, run, 20_000);
});
