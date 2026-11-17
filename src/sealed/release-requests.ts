import type { Db } from "../db/connection.js";
import { entryLocked, lastSignerConfirmedVersion, releasable, versionStatus } from "./events.js";
import { readOperation } from "./operations.js";
import { SEALED_REF } from "./ref.js";
import { grantReleaseCount, HOST_CAP, operationReleaseCount, servedBy } from "./releases.js";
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
  | "holder-unavailable";

export interface ReleaseAsked {
  scope: string;
  sid: string;
  operation: string | undefined;
  sink: string;
  version: number | undefined;
  grant: string;
}

export type ReleaseCheck = { ok: true; op: string; n: number; notAfter: number } | { ok: false; code: ReleaseRefusal };

/** The sinks no holder of PR 4 serves: `display` and `restore` need the interactive holder of PR 6 and 10, `caller` comes with 4g-4. */
const UNSERVED_SINKS: ReadonlySet<string> = new Set(["display", "restore", "caller"]);

/**
 * S4: the version asked (the body's, or the entry's last signer-confirmed one) against the signed ref entries of this sid.
 * A signed `@n` admits only that `n`, an unversioned ref only the last signer-confirmed version (a2); the request alone
 * never decides it. A refusal that read the last signer confirmation, because no version was asked or an unversioned
 * entry was compared, is `ref-not-signer-confirmed`, so a grant without `read` cannot probe for that version (S1).
 */
function admittedVersion(db: Db, refs: readonly { ref: string }[], asked: ReleaseAsked): { ok: true; n: number } | { ok: false; code: ReleaseRefusal } {
  const signed = refs.map((entry) => SEALED_REF.exec(entry.ref)).filter((match) => match?.[1] === asked.scope && match[2] === asked.sid);
  if (signed.length === 0) return { ok: false, code: "ref-not-in-operation" };
  const lastSigner = lastSignerConfirmedVersion(db, `${asked.scope}-${asked.sid}`);
  const n = asked.version ?? lastSigner;
  const admits = n !== null && signed.some((match) => (match?.[3] === undefined ? n === lastSigner : n === Number(match[3])));
  if (admits) return { ok: true, n };
  const readSigner = asked.version === undefined || signed.some((match) => match?.[3] === undefined);
  return { ok: false, code: readSigner ? "ref-not-signer-confirmed" : "ref-not-in-operation" };
}

/** P12: the version's current subject is an archived or merged-away entity. */
function subjectArchived(db: Db, entryId: string, n: number): boolean {
  const subject = currentSubject(db, entryId, n);
  return subject?.type === "entity" && subject.ref !== null && entityArchived(db, subject.ref.slice("entity/".length));
}

/**
 * Entry and version state: the version, its confirmation (for `display` any, otherwise a matching signer one,
 * `releasable`), P12, the conditions of the 4g-1 reviews (`locked`, a blob of a voided epoch), then whether the blob's
 * epoch names an always-on holder (a4).
 */
function entryState(db: Db, entryId: string, n: number, sink: string): ReleaseRefusal | null {
  if (db.prepare("SELECT 1 FROM sealed_version WHERE entry_id = ? AND n = ?").get(entryId, n) === undefined) return "version-unknown";
  if (sink === "display") {
    if (versionStatus(db, entryId, n).status === "pending") return "sealed-pending";
  } else {
    const state = releasable(db, entryId, n);
    if (!state.ok) return state.code;
  }
  if (subjectArchived(db, entryId, n)) return "sealed-subject-archived";
  if (entryLocked(db, entryId)) return "sealed-locked";
  const served = servedBy(db, entryId, n);
  if (served === undefined) return "version-unknown";
  if (served.voided) return "sealed-epoch-voided";
  return served.alwaysOn ? null : "holder-unavailable";
}

/**
 * The order after right and body; the first failure answers: operation (a1: missing, unknown and another scope's alike),
 * signed, open, not revoked, not exhausted (a3) → ref (S4) → requester → sink → host cap (b1) → a sink no holder serves
 * (S2 of the 4g-2 review: before the entry state, so it tells nothing about the entry) → entry state → epoch holder.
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
  const version = admittedVersion(db, op.refs, asked);
  if (!version.ok) return version;
  if (!op.requesters.includes(asked.grant)) return fail("requester-not-in-operation");
  if (!op.sinks.includes(asked.sink)) return fail("sink-not-in-operation");
  if (grantReleaseCount(db, asked.grant, now) >= HOST_CAP) return fail("cap");
  if (UNSERVED_SINKS.has(asked.sink)) return fail("sink-unserved");
  const state = entryState(db, `${asked.scope}-${asked.sid}`, version.n, asked.sink);
  if (state !== null) return fail(state);
  return { ok: true, op: stored.op, n: version.n, notAfter };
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
