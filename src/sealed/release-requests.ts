import type { Db } from "../db/connection.js";
import { entryLocked, lastSignerConfirmedVersion, releasable } from "./events.js";
import { readOperation } from "./operations.js";
import { SEALED_REF } from "./ref.js";
import { EXPIRY_GRACE_MS } from "./channel.js";
import { grantReleaseCount, HOST_CAP, markExpired, operationReleaseCount, outcomeKey, releaseOfGrant, releaseSignals, servedBy, type ReleaseView } from "./releases.js";
import { currentSubject, entityArchived } from "./subjects.js";

/**
 * The host order of a release request (architecture.md §16.8, §16.17 4g-2), shared by `POST /v1/sealed/:scope/:sid/releases`
 * and the MCP tool of 5e, so both answer and log a refusal alike (as `refusals.ts` does for the store and the operations,
 * D440). The caller has checked right, body, the grant's scope and the scope's sealed state; it runs this in one write
 * transaction with the insert, so requests at once pass neither `max_releases` nor the host cap.
 */

export type ReleaseRefusal =
  | "operation-required"
  | "operation-unsigned"
  | "operation-expired"
  | "operation-revoked"
  | "operation-exhausted"
  | "ref-not-in-operation"
  /** `ref-not-in-operation` decided by the entry's last signer confirmation (S1 of the 4g-2 review): an entry-level answer. */
  | "ref-not-signer-confirmed"
  | "requester-not-in-operation"
  | "sink-not-in-operation"
  | "cap"
  | "sink-unserved"
  | "version-unknown"
  | "sealed-pending"
  | "sealed-unconfirmed"
  | "sealed-subject-archived"
  | "sealed-locked"
  | "sealed-epoch-voided"
  | "holder-unavailable"
  /** `holder-unavailable` for a version the last signer confirmation chose: an entry-level answer (S1, round 2). */
  | "holder-unavailable-signer"
  /** A `caller` release of a form its surface does not deliver: a document through MCP (16.15 5g part (1), built in 5e). */
  | "sealed-document-not-mcp";

/** The forms of an entry (16.2). */
export type SealedForm = "value" | "document";
/** What the api route delivers to `caller`: both forms (a document as bytes, 4g-4). */
export const API_CALLER_FORMS: readonly SealedForm[] = ["value", "document"];
/** What the MCP tools deliver to `caller`: a value only (16.15 5g, option A of spike S7). */
export const MCP_CALLER_FORMS: readonly SealedForm[] = ["value"];

export interface ReleaseAsked {
  scope: string;
  sid: string;
  operation: string | undefined;
  sink: string;
  version: number | undefined;
  grant: string;
  /** The forms a `caller` release may deliver on the asking surface, with no default (16.15 5g part (1)). */
  callerForms: readonly SealedForm[];
}

/**
 * Whether a `caller` release of the entry may go out on a surface delivering `forms`. The form is read from the entry;
 * an entry it cannot read refuses, never passes.
 */
export function callerFormAdmitted(db: Db, entryId: string, forms: readonly SealedForm[]): boolean {
  const row = db.prepare("SELECT form FROM sealed_entry WHERE id = ?").get(entryId) as { form: SealedForm } | undefined;
  return row !== undefined && forms.includes(row.form);
}

export type ReleaseCheck = { ok: true; op: string; n: number; notAfter: number } | { ok: false; code: ReleaseRefusal };

/** The sinks no holder of PR 4 serves: `display` and `restore` need the interactive holder of PR 6 and 10 (`caller` since 4g-4). */
const UNSERVED_SINKS: ReadonlySet<string> = new Set(["display", "restore"]);

type SignedRefs = RegExpExecArray[];

/**
 * S4, the part decided without reading the entry: the sid stands among the signed refs, and an explicit version is one
 * of the signed `@n` unless an unversioned entry of the sid is signed too. Everything visible is decided before the
 * entry is first read (S1 of the 4g-2 review, round 2, decided by the orchestrator, 2026-11-17).
 */
function signedRefs(refs: readonly { ref: string }[], asked: ReleaseAsked): { ok: true; signed: SignedRefs } | { ok: false; code: ReleaseRefusal } {
  const signed = refs.map((entry) => SEALED_REF.exec(entry.ref)).filter((match): match is RegExpExecArray => match?.[1] === asked.scope && match[2] === asked.sid);
  if (signed.length === 0) return { ok: false, code: "ref-not-in-operation" };
  const unversioned = signed.some((match) => match[3] === undefined);
  if (asked.version !== undefined && !unversioned && !signed.some((match) => Number(match[3]) === asked.version)) return { ok: false, code: "ref-not-in-operation" };
  return { ok: true, signed };
}

/**
 * S4, the part that reads the entry, first step of the entry state: without a version the last signer-confirmed one is
 * asked, and an unversioned signed ref admits only that one (a2). `bySigner` when the last signer confirmation chose
 * the version, so the answers that follow stay entry-level.
 */
function admittedVersion(db: Db, signed: SignedRefs, asked: ReleaseAsked): { ok: true; n: number; bySigner: boolean } | { ok: false; code: ReleaseRefusal } {
  if (asked.version !== undefined && signed.some((match) => Number(match[3]) === asked.version)) return { ok: true, n: asked.version, bySigner: false };
  const lastSigner = lastSignerConfirmedVersion(db, `${asked.scope}-${asked.sid}`);
  const n = asked.version ?? lastSigner;
  const admits = n !== null && signed.some((match) => (match[3] === undefined ? n === lastSigner : n === Number(match[3])));
  return admits ? { ok: true, n, bySigner: true } : { ok: false, code: "ref-not-signer-confirmed" };
}

/** P12: the version's current subject is an archived or merged-away entity. */
function subjectArchived(db: Db, entryId: string, n: number): boolean {
  const subject = currentSubject(db, entryId, n);
  return subject?.type === "entity" && subject.ref !== null && entityArchived(db, subject.ref.slice("entity/".length));
}

/**
 * Entry and version state, after every check the entry does not decide: the version admitted (S4 with the last signer
 * confirmation), the version, its matching signer confirmation (`releasable`), P12, the conditions of the 4g-1 reviews
 * (`locked`, a blob of a voided epoch), then whether the blob's epoch names an always-on holder (a4). For `caller` the
 * surface's forms come right after the version exists (16.15 5g part (1)): a document is strict and no always-on holder
 * serves a strict blob, so after the holder step it would answer `holder-unavailable` and invite a retry. Every answer
 * here is entry-level; `holder-unavailable` too where the last signer confirmation chose the version.
 */
function entryState(db: Db, signed: SignedRefs, asked: ReleaseAsked): { ok: true; n: number } | { ok: false; code: ReleaseRefusal } {
  const fail = (code: ReleaseRefusal): { ok: false; code: ReleaseRefusal } => ({ ok: false, code });
  const version = admittedVersion(db, signed, asked);
  if (!version.ok) return version;
  const { n } = version;
  const entryId = `${asked.scope}-${asked.sid}`;
  if (db.prepare("SELECT 1 FROM sealed_version WHERE entry_id = ? AND n = ?").get(entryId, n) === undefined) return fail("version-unknown");
  // First of the entry's own state, so a document never waits on a holder no surface may deliver it from.
  if (asked.sink === "caller" && !callerFormAdmitted(db, entryId, asked.callerForms)) return fail("sealed-document-not-mcp");
  const state = releasable(db, entryId, n);
  if (!state.ok) return fail(state.code);
  if (subjectArchived(db, entryId, n)) return fail("sealed-subject-archived");
  if (entryLocked(db, entryId)) return fail("sealed-locked");
  const served = servedBy(db, entryId, n);
  if (served === undefined) return fail("version-unknown");
  if (served.voided) return fail("sealed-epoch-voided");
  if (!served.alwaysOn) return fail(version.bySigner ? "holder-unavailable-signer" : "holder-unavailable");
  return { ok: true, n };
}

/**
 * The order after right and body; the first failure answers: operation (a1: missing, unknown and another scope's alike),
 * signed, open, not revoked, not exhausted (a3) → ref as far as the signed bytes decide it (S4) → requester → sink → host
 * cap (b1) → a sink no holder serves (S2 of the 4g-2 review) → entry state, from the version the last signer
 * confirmation admits on (S1, round 2) → epoch holder.
 */
export function checkRelease(db: Db, asked: ReleaseAsked, now: Date): ReleaseCheck {
  const fail = (code: ReleaseRefusal): ReleaseCheck => ({ ok: false, code });
  const stored = asked.operation === undefined ? undefined : readOperation(db, asked.operation);
  if (stored === undefined) return fail("operation-required");
  if (stored.signature === null) return fail("operation-unsigned");
  const op = stored.statement;
  const notAfter = Date.parse(op.not_after);
  if (!(notAfter > now.getTime())) return fail("operation-expired");
  if (stored.revoke !== null) return fail("operation-revoked");
  if (operationReleaseCount(db, stored.op) >= op.max_releases) return fail("operation-exhausted");
  const refs = signedRefs(op.refs, asked);
  if (!refs.ok) return refs;
  if (!op.requesters.includes(asked.grant)) return fail("requester-not-in-operation");
  if (!op.sinks.includes(asked.sink)) return fail("sink-not-in-operation");
  if (grantReleaseCount(db, asked.grant, now) >= HOST_CAP) return fail("cap");
  if (UNSERVED_SINKS.has(asked.sink)) return fail("sink-unserved");
  const state = entryState(db, refs.signed, asked);
  if (!state.ok) return state;
  return { ok: true, op: stored.op, n: state.n, notAfter };
}

/**
 * What may have changed between the outcome and the fetch of a `caller` value (decided by the orchestrator, 2026-11-17,
 * 4g-4 review): the operation revoked, the entry locked, its subject archived, merged away or gone. Any of them withdraws
 * the held value; deleted entries come with PR 8.
 */
export function withdrawnSince(db: Db, release: ReleaseView): ReleaseRefusal | undefined {
  const stored = readOperation(db, release.op);
  if (stored?.revoke !== null) return "operation-revoked";
  if (entryLocked(db, release.entryId)) return "sealed-locked";
  if (subjectArchived(db, release.entryId, release.n)) return "sealed-subject-archived";
  return undefined;
}

/** At most this many requests of one grant wait at once, request and status together (4g-2). */
export const WAITING_PER_GRANT = 4;
/** At most this many requests wait at once on the instance, whatever grant (4g-2 review). */
export const WAITING_PER_INSTANCE = 64;

/**
 * The places of waiting requests. They bound waiting, never storing: a request without a free place is stored and
 * answers `202` at once; only a status call that would wait answers `429 rate-limited` (decided by the orchestrator,
 * 2026-11-17).
 */
export class WaitPlaces {
  private readonly counts = new Map<string, number>();
  private total = 0;

  take(grant: string): boolean {
    const count = this.counts.get(grant) ?? 0;
    if (count >= WAITING_PER_GRANT || this.total >= WAITING_PER_INSTANCE) return false;
    this.counts.set(grant, count + 1);
    this.total += 1;
    return true;
  }

  release(grant: string): void {
    const count = this.counts.get(grant);
    if (count === undefined) return;
    this.total -= 1;
    if (count <= 1) this.counts.delete(grant);
    else this.counts.set(grant, count - 1);
  }
}

/**
 * Waits until the request has an outcome, `seconds` passed or the caller went away. Every writer of an outcome wakes it
 * at once (`releaseSignals`, 4g-3), so an outcome over the channel ends the wait without a poll interval.
 */
async function waitForOutcome(db: Db, id: string, grant: string, seconds: number, signal: AbortSignal): Promise<ReleaseView | undefined> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const release = releaseOfGrant(db, id, grant);
    const left = deadline - Date.now();
    if (release?.outcome !== null || left <= 0 || signal.aborted) return release;
    await releaseSignals.wait(outcomeKey(id), left, signal);
  }
}

/**
 * The wait of a request whose grant took a place of `places` before: the route and the MCP tools of 5e share one
 * `WaitPlaces`, so a grant's waits count together whatever surface asks. The place is given back at the end.
 */
export async function waitHeld(db: Db, places: WaitPlaces, release: ReleaseView, seconds: number, signal: AbortSignal): Promise<ReleaseView> {
  try {
    return (await waitForOutcome(db, release.id, release.requesterGrant, seconds, signal)) ?? release;
  } finally {
    places.release(release.requesterGrant);
  }
}

/** An open request past `expires_at` plus the grace is marked `expired` here, as far as a status call needs it (a6, b3). */
export function settled(db: Db, release: ReleaseView, now: Date): ReleaseView {
  if (release.outcome !== null || now.getTime() < Date.parse(release.expiresAt) + EXPIRY_GRACE_MS) return release;
  markExpired(db, release.id, now);
  return releaseOfGrant(db, release.id, release.requesterGrant) ?? release;
}
