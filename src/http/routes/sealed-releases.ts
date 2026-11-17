import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "hono";
import { z } from "zod";
import { checkAccess, logAccess, type Caller, type Operation } from "../../auth/scope-check.js";
import type { SealedConfig } from "../../config/sealed.js";
import { ScopeName } from "../../config/scope-name.js";
import type { Db } from "../../db/connection.js";
import { Instant } from "../../domain/schemas.js";
import { entryLocked, lastSignerConfirmedVersion, releasable, versionStatus } from "../../sealed/events.js";
import { readOperation } from "../../sealed/operations.js";
import { sealedRef, SEALED_REF } from "../../sealed/ref.js";
import {
  EXPIRY_GRACE_MS, grantReleaseCount, HOST_CAP, markExpired, openRelease, operationReleaseCount, releaseOfGrant, releasesBetween, REQUEST_TTL_MS, servedBy,
  type ReleaseView,
} from "../../sealed/releases.js";
import { N, OpId, Sid, Sink } from "../../sealed/statements.js";
import { currentSubject } from "../../sealed/subjects.js";
import { callerOf, type App, type AppEnv, type RouteDeps } from "../app.js";
import { ApiError, rateLimited } from "../errors.js";
import { jsonBody, parse, rightFirst } from "./sealed-operations.js";
import { SEALED_PATH } from "./sealed.js";

/** The status and audit routes; `channelOf` gives exactly this path, the audit, to `approval` (16.17 4g-2). */
export const RELEASES_PATH = `${SEALED_PATH}/releases`;
const REQUEST_PATH = /^\/v1\/sealed\/[^/]+\/[^/]+\/releases$/;

/** `POST /v1/sealed/:scope/:sid/releases` reads its body itself (`limitBodies` of app.ts), only after the right. */
export function isReleaseRequestPath(path: string): boolean {
  return REQUEST_PATH.test(path);
}

/** At most this many requests of one grant wait at once, `POST` and `GET` together (`429 rate-limited`, 4g-2). */
export const WAITING_PER_GRANT = 4;
/** How often a waiting request reads its row again; an outcome comes through `releases.ts`, never as an event. */
const POLL_MS = 200;
const MAX_WAIT_S = 30;

const ReleaseBody = z.object({ operation: OpId.optional(), sink: Sink, version: N.optional() }).strict();
const StatusQuery = z.object({ scope: ScopeName, wait: z.coerce.number().int().min(0).max(MAX_WAIT_S).optional() }).strict();
const AuditQuery = z.object({ scope: ScopeName, from: Instant, to: Instant }).strict();
const ReleaseId = z.string().regex(/^rel-[a-z0-9]{12}$/);

type EntryCode = "version-unknown" | "sealed-pending" | "sealed-unconfirmed" | "sealed-subject-archived" | "sealed-locked" | "sealed-epoch-voided";
type ReleaseRefusal =
  | "operation-required"
  | "operation-unsigned"
  | "operation-expired"
  | "operation-revoked"
  | "operation-exhausted"
  | "ref-not-in-operation"
  | "requester-not-in-operation"
  | "sink-not-in-operation"
  | "cap"
  | EntryCode
  | "holder-unavailable";

const RELEASE_STATUS: Readonly<Record<Exclude<ReleaseRefusal, "cap">, 403 | 404 | 409 | 423 | 503>> = {
  "operation-required": 403,
  "operation-unsigned": 403,
  "operation-expired": 403,
  "operation-revoked": 403,
  "operation-exhausted": 403,
  "ref-not-in-operation": 403,
  "requester-not-in-operation": 403,
  "sink-not-in-operation": 403,
  "version-unknown": 404,
  "sealed-pending": 409,
  "sealed-unconfirmed": 409,
  "sealed-subject-archived": 409,
  "sealed-locked": 423,
  "sealed-epoch-voided": 409,
  "holder-unavailable": 503,
};

/** 16.8: entry-level codes only to a grant with `read`; without it each is the same `403 release-denied`, without a reason. */
const ENTRY_LEVEL: ReadonlySet<ReleaseRefusal> = new Set<ReleaseRefusal>([
  "version-unknown", "sealed-pending", "sealed-unconfirmed", "sealed-subject-archived", "sealed-locked", "sealed-epoch-voided",
]);

/** The sinks no holder of PR 4 serves: `display` and `restore` need the interactive holder of PR 6 and 10, `caller` comes with 4g-4. */
const UNSERVED_SINKS: ReadonlySet<string> = new Set(["display", "restore", "caller"]);

/** The places of waiting requests per grant. */
class Waiting {
  private readonly counts = new Map<string, number>();

  take(grant: string): boolean {
    const count = this.counts.get(grant) ?? 0;
    if (count >= WAITING_PER_GRANT) return false;
    this.counts.set(grant, count + 1);
    return true;
  }

  release(grant: string): void {
    const count = (this.counts.get(grant) ?? 1) - 1;
    if (count <= 0) this.counts.delete(grant);
    else this.counts.set(grant, count);
  }
}

interface Scoped {
  caller: Caller;
  db: Db;
  scope: string;
}

function sealedOf(deps: RouteDeps): SealedConfig {
  const sealed = deps.config.sealed;
  if (sealed === undefined) throw new ApiError(409, "sealed-off");
  return sealed;
}

/** The grant's scope, then the scope's sealed state; existence comes after (the order of 3d, 16.14 4b). */
function scoped(c: Context<AppEnv>, deps: RouteDeps, sealed: SealedConfig, operation: Operation, scope: string): Scoped {
  const caller = callerOf(c);
  const db = checkAccess(caller, { operation, scopes: [scope], crossScope: false }, deps).dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  if (!Object.hasOwn(sealed.scopes, scope)) throw new ApiError(409, "sealed-scope-off");
  return { caller, db, scope };
}

/** An access line with the outcome only: neither the ref, the sink nor a byte of the body belongs in it. */
function logged(s: Scoped, operation: Operation, outcome: number, deps: RouteDeps): void {
  logAccess([s.db], { caller: s.caller, operation, outcome, crossScope: false, refs: [], at: deps.now() });
}

function refusal(code: ReleaseRefusal, canRead: boolean): ApiError {
  if (code === "cap") return new ApiError(403, "release-denied", { reason: "cap" });
  if (!canRead && ENTRY_LEVEL.has(code)) return new ApiError(403, "release-denied");
  return new ApiError(RELEASE_STATUS[code], code);
}

/**
 * S4: the version asked (the body's, or the entry's last signer-confirmed one) against the signed ref entries of this sid.
 * A signed `@n` admits only that `n`, an unversioned ref only the last signer-confirmed version (a2); the request alone
 * never decides it. Undefined when no entry admits it.
 */
function admittedVersion(db: Db, refs: readonly { ref: string }[], scope: string, sid: string, version: number | undefined): number | undefined {
  const signed = refs.map((entry) => SEALED_REF.exec(entry.ref)).filter((match) => match?.[1] === scope && match[2] === sid);
  if (signed.length === 0) return undefined;
  const lastSigner = lastSignerConfirmedVersion(db, `${scope}-${sid}`);
  const asked = version ?? lastSigner;
  if (asked === null) return undefined;
  const admits = signed.some((match) => (match?.[3] === undefined ? asked === lastSigner : asked === Number(match[3])));
  return admits ? asked : undefined;
}

/** P12: the version's current subject is an entity that is archived, by a person or by a merge (16.4). */
function subjectArchived(db: Db, entryId: string, n: number): boolean {
  const subject = currentSubject(db, entryId, n);
  if (subject?.type !== "entity" || subject.ref === null) return false;
  const row = db.prepare("SELECT status FROM entity_current WHERE id = ?").get(subject.ref.slice("entity/".length)) as { status: string } | undefined;
  return row === undefined || row.status === "archived";
}

/**
 * Entry and version state (16.17 4g-2, steps 8 to 10): the version, its confirmation (outside `display` a matching signer
 * one, `releasable`), P12, then the conditions of the 4g-1 reviews (`locked`, a blob of a voided epoch), then whether any
 * holder could serve the blob, from sink and epoch alone (a4).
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
  if (UNSERVED_SINKS.has(sink) || !served.alwaysOn) return "holder-unavailable";
  return null;
}

type Asked = z.infer<typeof ReleaseBody>;

/**
 * The host order of 16.8 and 16.17 4g-2 after right and body; the first failure answers. Run in one write transaction with
 * the insert, so neither `max_releases` nor the host cap can be passed by requests at once.
 */
function checkRequest(db: Db, scope: string, sid: string, asked: Asked, grant: string, now: Date): { ok: true; op: string; n: number; notAfter: number } | { ok: false; code: ReleaseRefusal } {
  const fail = (code: ReleaseRefusal): { ok: false; code: ReleaseRefusal } => ({ ok: false, code });
  const stored = asked.operation === undefined ? undefined : readOperation(db, asked.operation);
  // a1: missing, unknown and another scope's operation alike, since this scope's file holds only its own.
  if (stored === undefined) return fail("operation-required");
  if (stored.signature === null) return fail("operation-unsigned");
  const op = stored.statement;
  const notAfter = Date.parse(op.not_after);
  if (!(notAfter > now.getTime())) return fail("operation-expired");
  if (stored.revoke !== null) return fail("operation-revoked");
  if (operationReleaseCount(db, stored.op) >= op.max_releases) return fail("operation-exhausted");
  const n = admittedVersion(db, op.refs, scope, sid, asked.version);
  if (n === undefined) return fail("ref-not-in-operation");
  if (!op.requesters.includes(grant)) return fail("requester-not-in-operation");
  if (!op.sinks.includes(asked.sink)) return fail("sink-not-in-operation");
  if (grantReleaseCount(db, grant, now) >= HOST_CAP) return fail("cap");
  const state = entryState(db, `${scope}-${sid}`, n, asked.sink);
  if (state !== null) return fail(state);
  return { ok: true, op: stored.op, n, notAfter };
}

/** Reads the row again until it has an outcome, `seconds` passed or the caller went away. */
async function waitForOutcome(db: Db, id: string, grant: string, seconds: number, signal: AbortSignal): Promise<ReleaseView | undefined> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const release = releaseOfGrant(db, id, grant);
    const left = deadline - Date.now();
    if (release?.outcome !== null || left <= 0 || signal.aborted) return release;
    await sleep(Math.min(POLL_MS, left));
  }
}

/** An open request past `expires_at` plus the grace is marked `expired` here, as far as the status route needs it (a6, b3). */
function settled(db: Db, release: ReleaseView, now: Date): ReleaseView {
  if (release.outcome !== null || now.getTime() < Date.parse(release.expiresAt) + EXPIRY_GRACE_MS) return release;
  markExpired(db, release.id, now);
  return releaseOfGrant(db, release.id, release.requesterGrant) ?? release;
}

/** The status of a request: 200 released, 403 denied with the holder's reason, 410 expired, 202 still open. */
function answerOf(release: ReleaseView): { status: 200 | 202; body: Record<string, unknown> } {
  const outcome = release.outcome;
  if (outcome?.outcome === "denied") throw new ApiError(403, "release-denied", outcome.reason === null ? {} : { reason: outcome.reason });
  if (outcome?.outcome === "expired") throw new ApiError(410, "release-expired");
  if (outcome?.outcome === "released") return { status: 200, body: { release_id: release.id, sink: release.sink, delivered: release.report !== null } };
  return { status: 202, body: { status: "release-pending", release_id: release.id, sink: release.sink, expires_at: release.expiresAt } };
}

function statusOf(error: unknown): number {
  return error instanceof ApiError ? error.status : 500;
}

/**
 * The release routes of the host (architecture.md §16.10, §16.14 4g, §16.17 4g-2): a request under a signed operation
 * (`sealed-release`), its status for the same grant (`sealed-release`), and the audit of a scope (`decide` on `approval`).
 * Off without the `sealed` block, `sealed-scope-off` outside `sealed.scopes`, both before any row is read. No holder fetches
 * a request before 4g-3, so every request ends `expired`; `caller` stops before the row until 4g-4.
 */
export function registerSealedReleases(app: App, deps: RouteDeps): void {
  const waiting = new Waiting();

  async function waited(s: Scoped, release: ReleaseView, seconds: number, signal: AbortSignal): Promise<ReleaseView> {
    try {
      return (await waitForOutcome(s.db, release.id, s.caller.grant.id, seconds, signal)) ?? release;
    } finally {
      waiting.release(s.caller.grant.id);
    }
  }

  app.post(`${SEALED_PATH}/:scope/:sid/releases`, async (c) => {
    const sealed = sealedOf(deps);
    rightFirst(c, "request_release", deps);
    const scope = parse(ScopeName, c.req.param("scope"));
    const sid = parse(Sid, c.req.param("sid"));
    const asked = parse(ReleaseBody, await jsonBody(c));
    const s = scoped(c, deps, sealed, "request_release", scope);
    const grant = s.caller.grant.id;
    const wait = sealed.release.auto_wait_s;
    const now = deps.now();
    try {
      const opened = s.db.transaction((): ReleaseView => {
        const checked = checkRequest(s.db, scope, sid, asked, grant, now);
        if (!checked.ok) throw refusal(checked.code, s.caller.grant.rights.includes("read"));
        // A request that may not wait stores nothing, so a refused one counts neither against the cap nor `max_releases`.
        if (wait > 0 && !waiting.take(grant)) throw rateLimited(1, "Fetch the status of the open requests first.");
        const ref = asked.version === undefined ? `groundnote:sealed/${scope}/${sid}` : sealedRef(scope, sid, checked.n);
        const expiresAt = new Date(Math.min(checked.notAfter, now.getTime() + REQUEST_TTL_MS));
        try {
          return openRelease(s.db, { op: checked.op, ref, entryId: `${scope}-${sid}`, n: checked.n, sink: asked.sink, requesterGrant: grant, now, expiresAt });
        } catch (error) {
          // The place was taken for a wait that never starts.
          if (wait > 0) waiting.release(grant);
          throw error;
        }
      }).immediate();
      const release = wait > 0 ? await waited(s, opened, wait, c.req.raw.signal) : opened;
      const answer = answerOf(release);
      logged(s, "request_release", answer.status, deps);
      return c.json(answer.body, answer.status);
    } catch (error) {
      logged(s, "request_release", statusOf(error), deps);
      throw error;
    }
  });

  app.get(`${RELEASES_PATH}/:rid`, async (c) => {
    const sealed = sealedOf(deps);
    rightFirst(c, "read_release", deps);
    const query = parse(StatusQuery, c.req.query());
    const s = scoped(c, deps, sealed, "read_release", query.scope);
    const grant = s.caller.grant.id;
    try {
      // b2: unknown, another grant's and another scope's request answer alike, before any wait.
      const rid = ReleaseId.safeParse(c.req.param("rid"));
      const found = rid.success ? releaseOfGrant(s.db, rid.data, grant) : undefined;
      if (found === undefined) throw new ApiError(404, "release-unknown");
      let release = settled(s.db, found, deps.now());
      const wait = query.wait ?? 0;
      if (release.outcome === null && wait > 0) {
        if (!waiting.take(grant)) throw rateLimited(1, "Fetch the status of the open requests first.");
        release = settled(s.db, await waited(s, release, wait, c.req.raw.signal), deps.now());
      }
      const answer = answerOf(release);
      logged(s, "read_release", answer.status, deps);
      return c.json(answer.body, answer.status);
    } catch (error) {
      logged(s, "read_release", statusOf(error), deps);
      throw error;
    }
  });

  app.get(RELEASES_PATH, (c) => {
    const sealed = sealedOf(deps);
    rightFirst(c, "audit_releases", deps);
    const query = parse(AuditQuery, c.req.query());
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (!(to.getTime() > from.getTime())) throw new ApiError(400, "validation-failed", { message: "`to` must lie after `from`" });
    const s = scoped(c, deps, sealed, "audit_releases", query.scope);
    const releases = releasesBetween(s.db, from, to).map((release) => ({
      release_id: release.id, op: release.op, ref: release.ref, version: release.n, sink: release.sink, requester: release.requesterGrant,
      requested_at: release.requestedAt, expires_at: release.expiresAt, blob_sha256: release.blobSha256, epoch: release.epoch,
      outcome: release.outcome, report: release.report,
    }));
    logged(s, "audit_releases", 200, deps);
    return c.json({ scope: query.scope, from: query.from, to: query.to, releases });
  });
}
