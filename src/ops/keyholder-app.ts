import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/connection.js";
import type { OpsStore } from "../db/ops-store.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { chainKeys, listEpochs } from "../sealed/chain-store.js";
import { capIssues } from "../domain/schemas.js";
import { encryptToRecipients } from "../keys/age.js";
import type { Logger } from "../log.js";
import { canonicalJson, recipientFingerprint } from "../sealed/chain.js";
import { sameMachineSignal, type BusyCount, type KeyholderChannelView, type SameMachineSignal } from "../sealed/channel.js";
import { unreportedReleases } from "../sealed/releases.js";
import { SEALED_ENROLL_NAMESPACE, sshFingerprint, verifySshSignature } from "../sealed/ssh-signature.js";
import { AgeRecipient, HolderId, SshPublicKey, sshKeyBlob } from "../sealed/statements.js";
import type { SealedOps } from "./sealed-app.js";

/**
 * Key holders on the host (architecture.md §16.4, §16.9, D425): `keyholder enroll start|finish`, `disable` (the revocation: `revoked_at`) and `list` over
 * the ops socket. This file is the only writer of `key_holder` and `sealed_enroll_challenge`. A holder proves at
 * enrollment that it holds both keys it names: it signs the challenge with its `auth_key` and returns the nonce it
 * decrypted from a blob encrypted to its recipient. A registered holder stays inert until a signed epoch names it (§16.5).
 */

export interface KeyholderRouteDeps {
  sealed: SealedOps | null;
  ops: OpsStore;
  /** The scope files, for the keys their chains show (`chainKeys`). */
  scopes: ScopeStore;
  log: Logger;
  now: () => Date;
  /** The key-holder channel (16.14 4d-1); absent where the service runs none, as in tests of other routes. */
  channel?: KeyholderChannelView | undefined;
}

/** Host on the Mini, holder on the MacBook: two transfers, a decryption and Touch ID; the challenge stays single use (D425). */
export const ENROLL_TTL_MS = 15 * 60_000;
/** Consumed and expired challenges are kept a day for a clear `sealed-enroll-used`, then pruned at the next start. */
const PRUNE_AFTER_MS = 24 * 60 * 60_000;

const Start = z.object({ holder: HolderId, kind: z.enum(["always-on", "interactive", "recovery"]), recipient: AgeRecipient, auth_key: SshPublicKey }).strict();
const Finish = z.object({ challenge: z.string().regex(/^[0-9a-f]{32}$/), signature: z.string().min(1).max(4096), nonce: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const HolderParam = HolderId;

/** `GET /ops/keyholders`: public data only; fingerprints instead of the keys, nothing of the enrollment nonce. */
export interface KeyholderOut {
  id: string;
  kind: "always-on" | "interactive";
  recipient_fingerprint: string;
  auth_key_fingerprint: string;
  enrolled_at: string;
  revoked_at: string | null;
  status: "active" | "revoked";
}

interface HolderRow {
  id: string;
  kind: "always-on" | "interactive";
  recipient: string;
  auth_key: string;
  enrolled_at: string;
  revoked_at: string | null;
}

interface ChallengeRow {
  id: string;
  holder_id: string;
  kind: "always-on" | "interactive";
  recipient: string;
  auth_key: string;
  statement: string;
  nonce_sha256: string;
  expires_at: string;
  consumed_at: string | null;
}

function fail(status: number, error: string, extra: object = {}): Response {
  return Response.json({ error, ...capIssues(extra) }, { status });
}

async function body(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

/**
 * The `auth_key` stands in no stored chain as a signer's key or a holder's `signing_key` (review of 4d-1): a chain is
 * public, so such a key would let whoever read it take the holder's place on the channel. The channel refuses the case
 * as well, since a chain may name the key after the enrollment.
 */
function authKeyInChain(deps: KeyholderRouteDeps, sealed: SealedOps, authKey: string): boolean {
  const blob = sshKeyBlob(authKey).toString("base64");
  return Object.keys(sealed.config.scopes).some((scope) => deps.scopes.exists(scope) && chainKeys(listEpochs(deps.scopes.open(scope))).has(blob));
}

/** Ops 0042 holds one holder per id, recipient and `auth_key`, revoked rows included; this names which one is taken first. */
function holderConflict(db: Db, id: string, recipient: string, authKey: string): string | null {
  if (db.prepare("SELECT 1 FROM key_holder WHERE id = ?").get(id) !== undefined) return "sealed-holder-exists";
  if (db.prepare("SELECT 1 FROM key_holder WHERE recipient = ?").get(recipient) !== undefined) return "sealed-holder-recipient-taken";
  if (db.prepare("SELECT 1 FROM key_holder WHERE auth_key = ?").get(authKey) !== undefined) return "sealed-holder-auth-key-taken";
  return null;
}

/**
 * A report the host should hold after this long, if it is coming at all (issue #411, S3 of its security review): the
 * request loop sends the report spool before each ask, at most `POLL_MS` (60 s) plus the long poll (30 s) apart, so an
 * hour is some 40 passes. A `503 keyholder-busy` beside the holder's own requests met about every second pass in the
 * proof, so 40 in a row is no collision but a lasting cause: a host that answers 5xx or 401, a holder that does not run.
 */
export const UNREPORTED_AFTER_MS = 60 * 60_000;
/**
 * How far back doctor looks for releases without a report: past the spool's `REPORT_MAX_AGE_MS` (7 days), after which no
 * report can come any more, so a report lost for good stays in sight for weeks, and not for ever.
 */
export const UNREPORTED_WINDOW_MS = 30 * 24 * 60 * 60_000;
/** The release ids `GET /ops/keyholders` names per holder; the count names them all. */
const UNREPORTED_NAMED = 10;

/** Releases of an `endpoint` sink by the holder, older than `UNREPORTED_AFTER_MS`, whose report the host does not hold. */
export interface UnreportedOut {
  count: number;
  /** The oldest of them, at most `UNREPORTED_NAMED`, as `<scope>/<release id>`. */
  releases: string[];
  /**
   * Scopes of `sealed.scopes` that could not be read, with the lock reason or `not-created` (R6 of the #413 review): their
   * reports are unknown, so they are named instead of passed over.
   */
  unreadable: { scope: string; reason: string }[];
}

export type ScopeRead = { scope: string; db: Db } | { scope: string; reason: string };

function readScope(deps: KeyholderRouteDeps, scope: string): ScopeRead {
  try {
    return { scope, db: deps.scopes.open(scope) };
  } catch (error) {
    if (error instanceof ScopeLockedError) return { scope, reason: error.reason };
    if (error instanceof ScopeNotCreatedError) return { scope, reason: "not-created" };
    throw error;
  }
}

export function unreportedOf(scopes: readonly ScopeRead[], id: string, now: Date): UnreportedOut {
  const from = new Date(now.getTime() - UNREPORTED_WINDOW_MS);
  const until = new Date(now.getTime() - UNREPORTED_AFTER_MS);
  const found = scopes
    .flatMap((read) => ("db" in read ? unreportedReleases(read.db, id, from, until).map((release) => ({ ...release, scope: read.scope })) : []))
    .sort((a, b) => (a.requestedAt === b.requestedAt ? 0 : a.requestedAt < b.requestedAt ? -1 : 1));
  const unreadable = scopes.flatMap((read) => ("reason" in read ? [{ scope: read.scope, reason: read.reason }] : []));
  return { count: found.length, releases: found.slice(0, UNREPORTED_NAMED).map((release) => `${release.scope}/${release.id}`), unreadable };
}

/** What the channel saw of a holder since the service started, in memory only (16.14 4d-1); null before its first contact. */
export interface HolderChannelOut {
  last_contact: string;
  peer: string | null;
  machine: string | null;
  process: string | null;
  state_id: string | null;
  same_machine: SameMachineSignal | null;
  duplicate: boolean;
  /** From the holder's last hello (16.14 4e-2); null before one. */
  verify: "on" | "off" | null;
  /** `integrity_gate` of the holder's file from its last hello (16.16 4f-1e-2b-2); null before one. */
  integrity: "on" | "off" | null;
  /** Whether release runs on the holder, from its last hello (16.18 4i-6c, w21); null before one. */
  release: "on" | "off" | null;
  /** Its `503 keyholder-busy` refusals within the last 24 hours by kind (#417, D462, `ChannelPresence.busyCount`). */
  busy: BusyCount;
}

function channelOf(channel: KeyholderChannelView | undefined, id: string, now: Date): HolderChannelOut | null {
  const seen = channel?.presence.list().find((presence) => presence.holder === id);
  if (channel === undefined || seen === undefined) return null;
  return {
    last_contact: seen.last_contact,
    peer: seen.peer,
    machine: seen.machine,
    process: seen.process,
    state_id: seen.state_id,
    same_machine: sameMachineSignal(seen, channel.host),
    duplicate: channel.presence.duplicate(id, now),
    verify: seen.verify,
    integrity: seen.integrity,
    release: seen.release,
    busy: channel.presence.busyCount(id, now),
  };
}

function holderOut(row: HolderRow): KeyholderOut {
  return {
    id: row.id,
    kind: row.kind,
    recipient_fingerprint: recipientFingerprint(row.recipient),
    auth_key_fingerprint: sshFingerprint(row.auth_key),
    enrolled_at: row.enrolled_at,
    revoked_at: row.revoked_at,
    status: row.revoked_at === null ? "active" : "revoked",
  };
}

/** Takes the challenge for the one `finish` it allows, before anything is checked: a failed attempt uses it up too. */
function consume(db: Db, id: string, now: Date): { ok: true; row: ChallengeRow } | { ok: false; status: number; code: string } {
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM sealed_enroll_challenge WHERE id = ?").get(id) as ChallengeRow | undefined;
    if (row === undefined) return { ok: false as const, status: 404, code: "sealed-enroll-unknown" };
    if (row.consumed_at !== null) return { ok: false as const, status: 409, code: "sealed-enroll-used" };
    db.prepare("UPDATE sealed_enroll_challenge SET consumed_at = ? WHERE id = ?").run(now.toISOString(), id);
    if (now.getTime() > Date.parse(row.expires_at)) return { ok: false as const, status: 409, code: "sealed-enroll-expired" };
    return { ok: true as const, row };
  }).immediate();
}

async function start(deps: KeyholderRouteDeps, sealed: SealedOps, input: unknown): Promise<Response> {
  const parsed = Start.safeParse(input);
  if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
  const { holder, kind, recipient, auth_key: authKey } = parsed.data;
  if (kind === "recovery") return fail(409, "sealed-holder-recovery");
  if (kind === "interactive" && !recipient.startsWith("age1tag1")) return fail(409, "sealed-holder-recipient-kind");
  const db = deps.ops.db;
  const conflict = holderConflict(db, holder, recipient, authKey);
  if (conflict !== null) return fail(409, conflict);
  if (authKeyInChain(deps, sealed, authKey)) return fail(409, "sealed-holder-auth-key-in-chain");
  const now = deps.now();
  const id = randomBytes(16).toString("hex");
  const nonce = randomBytes(32).toString("hex");
  const nonceSha256 = sha256(nonce).toString("hex");
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ENROLL_TTL_MS).toISOString();
  // The hash is signed, so the holder's `keyholder enroll answer` can refuse a swapped blob before its plaintext leaves.
  const statement = canonicalJson({ v: 1, instance: sealed.instance, challenge: id, holder, kind, recipient, auth_key: authKey, nonce_sha256: nonceSha256, issued_at: issuedAt, expires_at: expiresAt });
  const blob = await encryptToRecipients(Buffer.from(nonce, "utf8"), [recipient]);
  // A finish may have taken the key while the blob was encrypted; read again where the insert happens.
  const raced = db.transaction((): string | null => {
    const taken = holderConflict(db, holder, recipient, authKey);
    if (taken !== null) return taken;
    db.prepare("DELETE FROM sealed_enroll_challenge WHERE julianday(expires_at) < julianday(?)").run(new Date(now.getTime() - PRUNE_AFTER_MS).toISOString());
    db.prepare(
      "INSERT INTO sealed_enroll_challenge (id, holder_id, kind, recipient, auth_key, statement, nonce_sha256, issued_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    ).run(id, holder, kind, recipient, authKey, statement, nonceSha256, issuedAt, expiresAt);
    return null;
  }).immediate();
  if (raced !== null) return fail(409, raced);
  deps.log.info("sealed-enroll-started", { holder, kind });
  return Response.json({ challenge: id, holder, statement, namespace: SEALED_ENROLL_NAMESPACE, blob: blob.toString("base64"), expires_at: expiresAt }, { status: 201 });
}

async function finish(deps: KeyholderRouteDeps, sealed: SealedOps, input: unknown): Promise<Response> {
  const parsed = Finish.safeParse(input);
  if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
  const db = deps.ops.db;
  const now = deps.now();
  const taken = consume(db, parsed.data.challenge, now);
  if (!taken.ok) return fail(taken.status, taken.code);
  const { row } = taken;
  const verified = await verifySshSignature({ keygen: sealed.keygen, namespace: SEALED_ENROLL_NAMESPACE, message: Buffer.from(row.statement, "utf8"), signature: parsed.data.signature, signers: [row.auth_key] });
  if (!verified.ok) {
    deps.log.info("sealed-enroll-refused", { holder: row.holder_id, code: verified.code });
    return fail(409, verified.code);
  }
  if (!timingSafeEqual(sha256(parsed.data.nonce), Buffer.from(row.nonce_sha256, "hex"))) {
    deps.log.info("sealed-enroll-refused", { holder: row.holder_id, code: "sealed-enroll-nonce" });
    return fail(409, "sealed-enroll-nonce");
  }
  if (authKeyInChain(deps, sealed, row.auth_key)) {
    deps.log.info("sealed-enroll-refused", { holder: row.holder_id, code: "sealed-holder-auth-key-in-chain" });
    return fail(409, "sealed-holder-auth-key-in-chain");
  }
  const enrolledAt = now.toISOString();
  const conflict = db.transaction((): string | null => {
    const taken = holderConflict(db, row.holder_id, row.recipient, row.auth_key);
    if (taken !== null) return taken;
    db.prepare("INSERT INTO key_holder (id, kind, recipient, auth_key, enrolled_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)").run(row.holder_id, row.kind, row.recipient, row.auth_key, enrolledAt);
    return null;
  }).immediate();
  if (conflict !== null) return fail(409, conflict);
  deps.log.info("sealed-holder-enrolled", { holder: row.holder_id, kind: row.kind });
  const holder = holderOut({ id: row.holder_id, kind: row.kind, recipient: row.recipient, auth_key: row.auth_key, enrolled_at: enrolledAt, revoked_at: null });
  return Response.json(holder, { status: 201 });
}

function revoke(deps: KeyholderRouteDeps, id: string): Response {
  const parsed = HolderParam.safeParse(id);
  if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
  const db = deps.ops.db;
  const revokedAt = deps.now().toISOString();
  const result = db.transaction((): { ok: true; row: HolderRow } | { ok: false; status: number; code: string } => {
    const row = db.prepare("SELECT * FROM key_holder WHERE id = ?").get(parsed.data) as HolderRow | undefined;
    if (row === undefined) return { ok: false, status: 404, code: "sealed-holder-unknown" };
    if (row.revoked_at !== null) return { ok: false, status: 409, code: "sealed-holder-revoked" };
    db.prepare("UPDATE key_holder SET revoked_at = ? WHERE id = ?").run(revokedAt, parsed.data);
    return { ok: true, row: { ...row, revoked_at: revokedAt } };
  }).immediate();
  if (!result.ok) return fail(result.status, result.code);
  deps.log.info("sealed-holder-revoked", { holder: parsed.data });
  return Response.json(holderOut(result.row), { status: 200 });
}

export function registerKeyholders(app: Hono, deps: KeyholderRouteDeps): void {
  app.get("/ops/keyholders", (c) => {
    const sealed = deps.sealed;
    if (sealed === null) return fail(409, "sealed-off");
    const rows = deps.ops.db.prepare("SELECT * FROM key_holder ORDER BY enrolled_at, id").all() as HolderRow[];
    const now = deps.now();
    const scopes = Object.keys(sealed.config.scopes).map((scope) => readScope(deps, scope));
    return c.json({ holders: rows.map((row) => ({ ...holderOut(row), channel: channelOf(deps.channel, row.id, now), unreported: unreportedOf(scopes, row.id, now) })), channel: deps.channel?.status ?? { state: "off" } }, 200);
  });

  app.post("/ops/keyholders/enroll", async (c) => {
    if (deps.sealed === null) return fail(409, "sealed-off");
    return start(deps, deps.sealed, await body(c));
  });

  app.post("/ops/keyholders/enroll/finish", async (c) => {
    if (deps.sealed === null) return fail(409, "sealed-off");
    return finish(deps, deps.sealed, await body(c));
  });

  app.post("/ops/keyholders/:id/disable", (c) => {
    if (deps.sealed === null) return fail(409, "sealed-off");
    return revoke(deps, c.req.param("id"));
  });
}
