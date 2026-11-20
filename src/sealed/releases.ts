import { randomBytes } from "node:crypto";
import type { z } from "zod";
import type { Db } from "../db/connection.js";
import type { Failure, SignedBytes, StatementCode, Tier } from "./chain.js";
import { parseSignedStatement } from "./chain.js";
import { notInFuture } from "./operation.js";
import { countingEpoch } from "./chain-store.js";
import { callerKey, type CallerStore } from "./caller-store.js";
import type { ReleaseRefusal } from "./release-requests.js";
import { EXPIRY_GRACE_MS, type ReleaseTask } from "./channel.js";
import { signerConfirm } from "./events.js";
import type { HolderJournals } from "./holder-journal.js";
import { storedDates, storedMaps } from "./meta.js";
import { sealedRef } from "./ref.js";
import type { SshSignatureCode, verifySshSignature } from "./ssh-signature.js";
import type { Recipient, RecipientSet, ReleaseReason, SshPublicKey } from "./statements.js";

/**
 * Releases on the host (architecture.md §16.4, §16.14 4g, §16.17 4g-1): the only writer of `sealed_release`,
 * `sealed_release_outcome` and `sealed_release_delivery`, and their readers. A request keeps the ref as asked beside the
 * version and the blob it serves (R9). An outcome or a report counts only from the holder the channel authenticated,
 * naming that holder, signed with the `signing_key` of its entry in the signed set of the served blob's epoch, never the
 * `auth_key` (S6); it is bound to the request's operation, version, blob and sink and stored once, and only from the holder
 * the request was handed to (4g-3). `expired` is the host's and unsigned. The routes of 4g-2 and the channel of 4g-3 call it.
 */

export const OUTCOME_NAMESPACE = "groundnote-sealed-outcome";
export const REPORT_NAMESPACE = "groundnote-sealed-delivery";
const DAY_MS = 24 * 60 * 60 * 1000;
/** b1: the host cap, every stored request of a grant in one scope within 24 hours; a constant, never raised by config. */
export const HOST_CAP = 20;

export interface ReleaseContext {
  instance: string;
  scope: string;
  keygen: string;
  /** `verifySshSignature` in production; a counted double in tests. */
  verify: typeof verifySshSignature;
  /** The holder the channel handed the request to in this process; undefined when it handed it to none (4g-3). */
  handedTo(releaseId: string): string | undefined;
  /** Where a value released to `caller` waits for its grant's one fetch (4g-4). */
  callers: CallerStore;
  /** The journal heads the host took per holder and `state_id`, in the ops file (16.18 4i-4a). */
  journals: HolderJournals;
}

/**
 * Wakes what waits on a release in this process: `opened` a holder's poll for a new request, `outcome:<id>` a request or
 * status call waiting for its outcome (4g-3). Every writer of a request or an outcome is in this file, so none is missed.
 */
class ReleaseSignals {
  private readonly waiters = new Map<string, Set<() => void>>();

  /** Resolves on `wake(key)`, after `ms` or when `signal` aborts, whichever comes first. */
  wait(key: string, ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const set = this.waiters.get(key) ?? new Set<() => void>();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        set.delete(done);
        if (set.size === 0 && this.waiters.get(key) === set) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      set.add(done);
      this.waiters.set(key, set);
    });
  }

  wake(key: string): void {
    for (const done of [...(this.waiters.get(key) ?? [])]) done();
  }
}

export const releaseSignals = new ReleaseSignals();
export const OPENED = "opened";
export const outcomeKey = (releaseId: string): string => `outcome:${releaseId}`;

export type OutcomeCode =
  | StatementCode
  | SshSignatureCode
  | "sealed-statement-future"
  | "sealed-outcome-holder"
  | "sealed-outcome-unknown"
  | "sealed-outcome-mismatch"
  | "sealed-outcome-exists"
  /** The journal head the outcome carries stepped back, now or before, under its `state_id` (16.18 4i-4a, d4). */
  | "sealed-outcome-journal-behind"
  /** A `released` outcome for `caller` without its plaintext part, or a part beside any other outcome (4g-4). */
  | "sealed-outcome-part"
  /** No place left in the `CallerStore` for the requesting grant or the instance (4g-4). */
  | "caller-store-full";

export type ReportCode =
  | StatementCode
  | SshSignatureCode
  | "sealed-statement-future"
  | "sealed-report-holder"
  | "sealed-report-unknown"
  | "sealed-report-mismatch"
  | "sealed-report-sink"
  | "sealed-report-not-released"
  | "sealed-report-exists";

export interface ReleaseView {
  id: string;
  op: string;
  /** The ref as asked, with or without `@n` (R9). */
  ref: string;
  entryId: string;
  n: number;
  sink: string;
  requesterGrant: string;
  requestedAt: string;
  expiresAt: string;
  blobSha256: string;
  epoch: number;
  outcome: { outcome: "released" | "denied" | "expired"; reason: z.infer<typeof ReleaseReason> | null; holder: string | null; decidedAt: string } | null;
  report: { holder: string | null; at: string } | null;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** `rel-` and 12 random characters of `[a-z0-9]`; 252 of 256 byte values map evenly, the rest are drawn again. */
function newReleaseId(): string {
  let id = "";
  while (id.length < 12) {
    for (const byte of randomBytes(16)) {
      if (byte < 252 && id.length < 12) id += ALPHABET[byte % 36] ?? "";
    }
  }
  return `rel-${id}`;
}

function failure<C>(code: C): Failure<C> {
  return { ok: false, code };
}

const VIEW = `SELECT r.id, r.op, r.ref, r.entry_id, r.n, r.sink, r.requester_grant, r.requested_at, r.expires_at, r.blob_sha256, r.epoch,
    o.outcome, o.reason_code, o.holder_id AS outcome_holder, o.decided_at, d.release_id AS reported, d.holder_id AS report_holder, d.delivered_at AS reported_at
  FROM sealed_release r LEFT JOIN sealed_release_outcome o ON o.release_id = r.id LEFT JOIN sealed_release_delivery d ON d.release_id = r.id`;

interface ViewRow {
  id: string;
  op: string;
  ref: string;
  entry_id: string;
  n: number;
  sink: string;
  requester_grant: string;
  requested_at: string;
  expires_at: string;
  blob_sha256: string;
  epoch: number;
  outcome: "released" | "denied" | "expired" | null;
  /** The CHECK of migration 0051 admits only the closed list of `ReleaseReason`. */
  reason_code: z.infer<typeof ReleaseReason> | null;
  outcome_holder: string | null;
  decided_at: string | null;
  reported: string | null;
  report_holder: string | null;
  reported_at: string | null;
}

function toView(row: ViewRow): ReleaseView {
  return {
    id: row.id, op: row.op, ref: row.ref, entryId: row.entry_id, n: row.n, sink: row.sink, requesterGrant: row.requester_grant,
    requestedAt: row.requested_at, expiresAt: row.expires_at, blobSha256: row.blob_sha256, epoch: row.epoch,
    outcome: row.outcome === null || row.decided_at === null ? null : { outcome: row.outcome, reason: row.reason_code, holder: row.outcome_holder, decidedAt: row.decided_at },
    report: row.reported === null || row.reported_at === null ? null : { holder: row.report_holder, at: row.reported_at },
  };
}

/** The current blob of a version (highest generation), the one a release serves, with its tier and epoch. */
function currentBlob(db: Db, entryId: string, n: number): { blob_sha256: string; tier: Tier; epoch: number } | undefined {
  return db.prepare("SELECT blob_sha256, tier, epoch FROM sealed_blob WHERE entry_id = ? AND n = ? ORDER BY gen DESC LIMIT 1").get(entryId, n) as { blob_sha256: string; tier: Tier; epoch: number } | undefined;
}

/**
 * Who could serve the version's current blob (16.17 4g-2, a4): `voided` when a stored rebase voided its epoch (or, for
 * standard, its strict epoch), `alwaysOn` when the epoch's signed set names an always-on holder. Decided from the stored
 * chain alone, never from a holder's presence.
 */
export function servedBy(db: Db, entryId: string, n: number): { voided: boolean; alwaysOn: boolean } | undefined {
  const blob = currentBlob(db, entryId, n);
  if (blob === undefined) return undefined;
  const set = countingEpoch(db, blob.tier, blob.epoch);
  if (set === undefined) return { voided: true, alwaysOn: false };
  return { voided: false, alwaysOn: alwaysOnOf(set) !== undefined };
}

/**
 * Stores a request for one version (16.14 4g): the ref as asked, `entry_id` and `n` it resolved to, and the current blob
 * of that version with its epoch, the blob a holder is served. The caller has checked operation, ref, requester, sink and
 * state (4g-2); a version without a blob, or a blob of an epoch a stored rebase voided, is a bug, never an answer.
 */
export function openRelease(db: Db, input: { op: string; ref: string; entryId: string; n: number; sink: string; requesterGrant: string; now: Date; expiresAt: Date }): ReleaseView {
  const blob = currentBlob(db, input.entryId, input.n);
  if (blob === undefined) throw new Error("sealed: a release of a version without a blob");
  if (countingEpoch(db, blob.tier, blob.epoch) === undefined) throw new Error("sealed: a release of a blob of a voided epoch");
  const id = newReleaseId();
  db.prepare(
    `INSERT INTO sealed_release (id, op, ref, entry_id, n, sink, requester_grant, requested_at, expires_at, blob_sha256, epoch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.op, input.ref, input.entryId, input.n, input.sink, input.requesterGrant, input.now.toISOString(), input.expiresAt.toISOString(), blob.blob_sha256, blob.epoch);
  const opened = readRelease(db, id);
  if (opened === undefined) throw new Error("sealed: a stored release is not readable");
  releaseSignals.wake(OPENED);
  return opened;
}

/** One release by its id; undefined for an unknown one. */
export function readRelease(db: Db, id: string): ReleaseView | undefined {
  const row = db.prepare(`${VIEW} WHERE r.id = ?`).get(id) as ViewRow | undefined;
  return row === undefined ? undefined : toView(row);
}

/** One release of the grant: a release of another grant answers like an unknown one (`404 release-unknown`, 4g-2). */
export function releaseOfGrant(db: Db, id: string, grant: string): ReleaseView | undefined {
  const row = db.prepare(`${VIEW} WHERE r.id = ? AND r.requester_grant = ?`).get(id, grant) as ViewRow | undefined;
  return row === undefined ? undefined : toView(row);
}

/** The releases of this scope file requested in [`from`, `to`), oldest first: the audit of 4g-2. */
export function releasesBetween(db: Db, from: Date, to: Date): ReleaseView[] {
  const rows = db
    .prepare(`${VIEW} WHERE julianday(r.requested_at) >= julianday(?) AND julianday(r.requested_at) < julianday(?) ORDER BY r.requested_at, r.id`)
    .all(from.toISOString(), to.toISOString()) as ViewRow[];
  return rows.map(toView);
}

/** a3: released plus open requests of the operation, fail-closed; an unmarked request past `expires_at` still counts. */
export function operationReleaseCount(db: Db, op: string): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM sealed_release r LEFT JOIN sealed_release_outcome o ON o.release_id = r.id
        WHERE r.op = ? AND (o.release_id IS NULL OR o.outcome = 'released')`,
    )
    .get(op) as { n: number };
  return row.n;
}

/** What an operation has left of its signed `max_releases`: released plus open requests count (a3), never below 0. */
export function remainingReleases(db: Db, op: string, maxReleases: number): number {
  return Math.max(0, maxReleases - operationReleaseCount(db, op));
}

/** Every stored request of the grant in this scope file within the 24 hours before `now` (b1: every request counts). */
export function grantReleaseCount(db: Db, grant: string, now: Date): number {
  const row = db
    .prepare("SELECT count(*) AS n FROM sealed_release WHERE requester_grant = ? AND julianday(requested_at) > julianday(?)")
    .get(grant, new Date(now.getTime() - DAY_MS).toISOString()) as { n: number };
  return row.n;
}

/** Marks an open request `expired`, unsigned, once `EXPIRY_GRACE_MS` past its `expires_at` (a6). */
export function markExpired(db: Db, id: string, now: Date): { ok: true } | Failure<"sealed-release-unknown" | "release-not-expired" | "sealed-outcome-exists"> {
  const marked = db.transaction((): { ok: true } | Failure<"sealed-release-unknown" | "release-not-expired" | "sealed-outcome-exists"> => {
    const release = readRelease(db, id);
    if (release === undefined) return failure("sealed-release-unknown");
    if (release.outcome !== null) return failure("sealed-outcome-exists");
    if (now.getTime() < Date.parse(release.expiresAt) + EXPIRY_GRACE_MS) return failure("release-not-expired");
    db.prepare("INSERT INTO sealed_release_outcome (release_id, outcome, reason_code, holder_id, statement, holder_sig, decided_at) VALUES (?, 'expired', NULL, NULL, NULL, NULL, ?)").run(id, now.toISOString());
    return { ok: true };
  }).immediate();
  if (marked.ok) releaseSignals.wake(outcomeKey(id));
  return marked;
}

/**
 * The stored set of the blob's tier and epoch, only while it counts: undefined when a stored rebase voided it (or, for
 * standard, its strict epoch) since the request was made. Hand-over, outcome and report all read it, once per call, so a
 * holder of a voided epoch is handed nothing and answers nothing (4g-3).
 */
function countingSet(db: Db, release: ReleaseView): RecipientSet | undefined {
  const blob = db.prepare("SELECT tier FROM sealed_blob WHERE entry_id = ? AND n = ? AND blob_sha256 = ? AND epoch = ? LIMIT 1").get(release.entryId, release.n, release.blobSha256, release.epoch) as { tier: Tier } | undefined;
  return blob === undefined ? undefined : countingEpoch(db, blob.tier, release.epoch);
}

/** The `signing_key` of the holder's entry in the counting set; undefined if it names none. */
function signingKeyIn(set: RecipientSet | undefined, holder: string): SshPublicKey | undefined {
  const entry = set?.recipients.find((recipient) => "holder" in recipient && recipient.holder === holder);
  return entry !== undefined && "signing_key" in entry ? entry.signing_key : undefined;
}

/** The always-on holder of a standard set; a strict set has none (Q9). */
function alwaysOnOf(set: RecipientSet | undefined): Extract<Recipient, { kind: "always-on" }> | undefined {
  return set?.recipients.find((recipient): recipient is Extract<Recipient, { kind: "always-on" }> => recipient.kind === "always-on");
}

/**
 * Condition of 4g-1 for 4g-3: an outcome counts only from the holder the request was handed to, the one that fetched it
 * over the channel, or without a hand-over in this process (a restart forgets them) exactly the always-on holder of the
 * blob's epoch while it counts. Any other holder of the epoch, an interactive one with a valid `signing_key` too, was
 * never handed it; a holder of a voided epoch answers nothing.
 */
function handedOver(set: RecipientSet | undefined, ctx: ReleaseContext, release: ReleaseView, holder: string): boolean {
  if (set === undefined) return false;
  const handed = ctx.handedTo(release.id);
  if (handed !== undefined) return handed === holder;
  return alwaysOnOf(set)?.holder === holder;
}

/**
 * Whether the channel may hand a request of `openReleases` to `holder` (4g-3): `holder` is the always-on holder of the
 * served blob's epoch, an epoch no stored rebase voided since the request was made.
 */
export function servesTo(db: Db, release: ReleaseView, holder: string): boolean {
  return alwaysOnOf(countingSet(db, release))?.holder === holder;
}

/** The open requests of this scope file not past `expires_at`, oldest first: what the channel may hand to a holder. */
export function openReleases(db: Db, now: Date): ReleaseView[] {
  const rows = db
    .prepare(`${VIEW} WHERE o.release_id IS NULL AND julianday(r.expires_at) > julianday(?) ORDER BY r.requested_at, r.id`)
    .all(now.toISOString()) as ViewRow[];
  return rows.map(toView);
}

/**
 * The request as the channel hands it to a holder (16.17 4g-3, `ReleaseTask`): the served blob, the signed operation and
 * its revocations, the signer's newest confirmation, the version's dates and the maps from generation 1 to the served
 * blob (16.19 4j-2), every signed part verbatim.
 */
export function releaseTask(db: Db, scope: string, release: ReleaseView): ReleaseTask {
  const blob = db.prepare("SELECT gen, tier, blob FROM sealed_blob WHERE entry_id = ? AND n = ? AND blob_sha256 = ? AND epoch = ?").get(release.entryId, release.n, release.blobSha256, release.epoch) as { gen: number; tier: Tier; blob: Buffer } | undefined;
  const operation = db.prepare("SELECT o.statement, s.signature FROM sealed_operation o JOIN sealed_operation_signature s ON s.op = o.op WHERE o.op = ?").get(release.op) as { statement: string; signature: string } | undefined;
  const version = db.prepare("SELECT valid_until, document_date FROM sealed_version WHERE entry_id = ? AND n = ?").get(release.entryId, release.n) as { valid_until: string | null; document_date: string | null } | undefined;
  // The triggers of 0051 tie a request to a stored blob, a signed operation and its version.
  if (blob === undefined || operation === undefined || version === undefined) throw new Error("sealed: a request without its blob, signed operation or version");
  const revocations = db.prepare("SELECT statement, signature, received_at FROM sealed_operation_revoke WHERE op = ?").all(release.op) as { statement: string; signature: string; received_at: string }[];
  const confirm = signerConfirm(db, release.entryId, release.n);
  const dates = storedDates(db, release.entryId, release.n);
  return {
    scope,
    release_id: release.id,
    asked: release.ref,
    ref: sealedRef(scope, release.entryId.slice(scope.length + 1), release.n),
    n: release.n,
    op: release.op,
    sink: release.sink,
    requester: { grant: release.requesterGrant, asserted_by: "host" },
    requested_at: release.requestedAt,
    expires_at: release.expiresAt,
    tier: blob.tier,
    epoch: release.epoch,
    blob_sha256: release.blobSha256,
    blob: blob.blob.toString("base64"),
    operation,
    revocations,
    confirmation: confirm === undefined ? null : { statement: confirm.text, signature: confirm.signature },
    valid_until: version.valid_until,
    document_date: version.document_date,
    dates,
    // Up to the served blob's generation: a re-seal after the request was made does not move the blob it serves.
    maps: storedMaps(db, release.entryId, release.n, blob.gen),
  };
}

interface Stored {
  statement: string | null;
  signature: string | null;
}

/** Same bytes again store nothing (`stored: false`), so a holder whose answer was lost may send them again. */
function sameAs(row: Stored | undefined, text: string, signature: string): boolean {
  return row?.statement === text && row.signature === signature;
}

const storedOutcome = (db: Db, id: string): Stored | undefined =>
  db.prepare("SELECT statement, holder_sig AS signature FROM sealed_release_outcome WHERE release_id = ?").get(id) as Stored | undefined;

/**
 * Checks a holder's `SealedReleaseOutcome` and stores it. `holder` is the one the channel authenticated. Every check that
 * needs no process comes before `ssh-keygen` is spawned: canonical bytes, instance and scope, the holder named, a known
 * request, its operation, version, blob and sink, no other outcome, the clock, the holder's key in the blob's epoch.
 */
export async function submitOutcome(db: Db, ctx: ReleaseContext, holder: string, signed: SignedBytes, now: Date, part?: Uint8Array): Promise<{ ok: true; stored: boolean } | Failure<OutcomeCode>> {
  const parsed = parseSignedStatement(OUTCOME_NAMESPACE, signed.bytes);
  if (!parsed.ok) return parsed;
  const outcome = parsed.statement;
  if (outcome.instance !== ctx.instance) return failure("sealed-wrong-instance");
  if (outcome.scope !== ctx.scope) return failure("sealed-wrong-scope");
  if (outcome.holder !== holder) return failure("sealed-outcome-holder");
  const release = readRelease(db, outcome.release_id);
  if (release === undefined) return failure("sealed-outcome-unknown");
  const set = countingSet(db, release);
  if (!handedOver(set, ctx, release, holder)) return failure("sealed-outcome-holder");
  const version = sealedRef(ctx.scope, release.entryId.slice(ctx.scope.length + 1), release.n);
  if (outcome.op !== release.op || outcome.ref !== version || outcome.blob_sha256 !== release.blobSha256 || outcome.sink !== release.sink) return failure("sealed-outcome-mismatch");
  // The repeat and the grace come before the part (k1 A of 16.18 4i-6, coordinator, 2026-11-18): the same bytes stored
  // before are a repeat with or without a part, and an outcome past the grace meets the `expired` row with 409, so the
  // holder drops a `released` outcome for `caller` its spool sends without the value once the request expired.
  const before = storedOutcome(db, release.id);
  if (before !== undefined) return sameAs(before, parsed.text, signed.signature) ? { ok: true, stored: false } : failure("sealed-outcome-exists");
  // Past the grace the request is `expired` whether or not anybody asked its status (S2 of the 4g-3 review): marked here,
  // before any process, and the late outcome meets that row.
  if (now.getTime() >= Date.parse(release.expiresAt) + EXPIRY_GRACE_MS) {
    markExpired(db, release.id, now);
    return failure("sealed-outcome-exists");
  }
  // The plaintext comes beside exactly the outcome that releases to `caller`, never inside the signed bytes (T4).
  if ((release.sink === "caller" && outcome.outcome === "released") !== (part !== undefined)) return failure("sealed-outcome-part");
  const future = notInFuture(outcome.decided_at, now);
  if (!future.ok) return future;
  const key = signingKeyIn(set, holder);
  if (key === undefined) return failure("sealed-outcome-holder");
  const verified = await ctx.verify({ keygen: ctx.keygen, namespace: OUTCOME_NAMESPACE, message: signed.bytes, signature: signed.signature, signers: [key] });
  if (!verified.ok) return verified;
  // The head is checked against the outcomes' head only, and that head advanced, before the insert (d6, R1 of the 4i-4a
  // review): only after the same bytes were answered as a repeat above, and only for a signed outcome. A head advanced
  // before an insert that fails is harmless, since the holder sends the same bytes again and the same head passes.
  if (ctx.journals.check(holder, outcome, "outcome", now) === "behind") return failure("sealed-outcome-journal-behind");
  // The check awaited `ssh-keygen`; the expiry or an equal answer may have stored meanwhile, so the insert looks again.
  const stored = db.transaction((): { ok: true; stored: boolean } | Failure<OutcomeCode> => {
    const meanwhile = storedOutcome(db, release.id);
    if (meanwhile !== undefined) return sameAs(meanwhile, parsed.text, signed.signature) ? { ok: true, stored: false } : failure("sealed-outcome-exists");
    // Checked with the insert, so a `released` row for `caller` is stored only when its value can be held.
    if (part !== undefined && !ctx.callers.admits(release.requesterGrant, now)) return failure("caller-store-full");
    db.prepare("INSERT INTO sealed_release_outcome (release_id, outcome, reason_code, holder_id, statement, holder_sig, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(release.id, outcome.outcome, outcome.reason, holder, parsed.text, signed.signature, outcome.decided_at);
    return { ok: true, stored: true };
  }).immediate();
  if (stored.ok && stored.stored) {
    // In the same turn as the commit, after `admits`: nothing ran between them that could take the place.
    if (part !== undefined && !ctx.callers.hold(callerKey(ctx.scope, release.id), release.requesterGrant, part, now)) throw new Error("sealed: a caller value without its place");
    releaseSignals.wake(outcomeKey(release.id));
  }
  return stored;
}

/**
 * The one fetch of a `caller` value by its grant (16.14 4g, 16.17 4g-4): takes the value out of the store and writes the
 * unsigned `sealed_release_delivery` row in one turn, so of two fetches at once exactly one gets it. `release-consumed`
 * once the row exists, `release-expired` when the value is gone without one (`delivery_ttl_s`, a restart). `withdrawn`
 * names what changed since the outcome (`withdrawnSince`); then the value is taken out, zeroed and dropped, and its code
 * answers. `carries` is what the asking surface can hand out: a held value it cannot carry is refused with
 * `sealed-value-not-text` and left held for another surface, never taken (16.15 5e). The caller builds its answer from
 * the returned buffer and zeroes it.
 */
export function takeCallerValue(
  db: Db,
  callers: CallerStore,
  scope: string,
  release: ReleaseView,
  now: Date,
  withdrawn: (db: Db, release: ReleaseView) => ReleaseRefusal | undefined,
  carries: (value: Uint8Array) => boolean,
): { ok: true; value: Buffer } | Failure<"release-consumed" | "release-expired" | "sealed-value-not-text" | ReleaseRefusal> {
  if (release.sink !== "caller" || release.outcome?.outcome !== "released") throw new Error("sealed: a caller fetch of a request not released to caller");
  if (storedReport(db, release.id) !== undefined) return failure("release-consumed");
  const refusal = withdrawn(db, release);
  const key = callerKey(scope, release.id);
  if (refusal === undefined && callers.passes(key, release.requesterGrant, now, carries) === false) return failure("sealed-value-not-text");
  const value = callers.take(key, release.requesterGrant, now);
  if (refusal !== undefined) {
    value?.fill(0);
    return failure(refusal);
  }
  if (value === undefined) return failure("release-expired");
  try {
    db.prepare("INSERT INTO sealed_release_delivery (release_id, holder_id, statement, signature, delivered_at) VALUES (?, NULL, NULL, NULL, ?)").run(release.id, now.toISOString());
  } catch (error) {
    value.fill(0);
    throw error;
  }
  return { ok: true, value };
}

/**
 * Releases `holder` released into an `endpoint` sink, requested between `from` and `until`, for which the host holds no
 * report (issue #411, doctor `sealed-holder-release-unreported`): a report still in the holder's spool, one it dropped,
 * or an endpoint that failed, which sends none (c1). Oldest first. By `requested_at`, the host's own time, not the
 * outcome's `decided_at` from the holder's clock (a holder whose clock runs far behind would never be seen); the host
 * writes it as `toISOString()` only, so a text comparison with bounds of the same form is exact and takes the index
 * `sealed_release_requested`.
 */
export function unreportedReleases(db: Db, holder: string, from: Date, until: Date): { id: string; requestedAt: string }[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.requested_at FROM sealed_release r JOIN sealed_release_outcome o ON o.release_id = r.id LEFT JOIN sealed_release_delivery d ON d.release_id = r.id
        WHERE r.requested_at >= ? AND r.requested_at <= ? AND o.outcome = 'released' AND o.holder_id = ? AND r.sink LIKE 'endpoint:%' AND d.release_id IS NULL
        ORDER BY r.requested_at, r.id`,
    )
    .all(from.toISOString(), until.toISOString(), holder) as { id: string; requested_at: string }[];
  return rows.map((row) => ({ id: row.id, requestedAt: row.requested_at }));
}

const storedReport = (db: Db, id: string): Stored | undefined =>
  db.prepare("SELECT statement, signature FROM sealed_release_delivery WHERE release_id = ?").get(id) as Stored | undefined;

/**
 * Checks a holder's `SealedDelivery` for an `endpoint` sink and stores it as the one report of the request, only after a
 * `released` outcome of the same holder. The plaintext never passes the host on this path; the `caller` fetch of 4g-4
 * writes its own unsigned row.
 */
export async function submitReport(db: Db, ctx: ReleaseContext, holder: string, signed: SignedBytes, now: Date): Promise<{ ok: true; stored: boolean } | Failure<ReportCode>> {
  const parsed = parseSignedStatement(REPORT_NAMESPACE, signed.bytes);
  if (!parsed.ok) return parsed;
  const report = parsed.statement;
  if (report.instance !== ctx.instance) return failure("sealed-wrong-instance");
  if (report.scope !== ctx.scope) return failure("sealed-wrong-scope");
  if (report.holder !== holder) return failure("sealed-report-holder");
  const release = readRelease(db, report.release_id);
  if (release === undefined) return failure("sealed-report-unknown");
  if (report.op !== release.op || report.sink !== release.sink) return failure("sealed-report-mismatch");
  if (!release.sink.startsWith("endpoint:")) return failure("sealed-report-sink");
  if (release.outcome?.outcome !== "released" || release.outcome.holder !== holder) return failure("sealed-report-not-released");
  const before = storedReport(db, release.id);
  if (before !== undefined) return sameAs(before, parsed.text, signed.signature) ? { ok: true, stored: false } : failure("sealed-report-exists");
  const future = notInFuture(report.delivered_at, now);
  if (!future.ok) return future;
  const key = signingKeyIn(countingSet(db, release), holder);
  if (key === undefined) return failure("sealed-report-holder");
  const verified = await ctx.verify({ keygen: ctx.keygen, namespace: REPORT_NAMESPACE, message: signed.bytes, signature: signed.signature, signers: [key] });
  if (!verified.ok) return verified;
  return db.transaction((): { ok: true; stored: boolean } | Failure<ReportCode> => {
    const meanwhile = storedReport(db, release.id);
    if (meanwhile !== undefined) return sameAs(meanwhile, parsed.text, signed.signature) ? { ok: true, stored: false } : failure("sealed-report-exists");
    db.prepare("INSERT INTO sealed_release_delivery (release_id, holder_id, statement, signature, delivered_at) VALUES (?, ?, ?, ?, ?)")
      .run(release.id, holder, parsed.text, signed.signature, report.delivered_at);
    return { ok: true, stored: true };
  }).immediate();
}
