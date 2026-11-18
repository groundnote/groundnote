import type { ServerResponse } from "node:http";
import type { Context } from "hono";
import { z } from "zod";
import { checkAccess, logAccess, type Caller, type Operation } from "../../auth/scope-check.js";
import { AUTO_WAIT_S_CEILING, type SealedConfig } from "../../config/sealed.js";
import { ScopeName } from "../../config/scope-name.js";
import type { Db } from "../../db/connection.js";
import { Instant } from "../../domain/schemas.js";
import { sealedRef } from "../../sealed/ref.js";
import { answeredReleaseCode } from "../../sealed/refusals.js";
import { API_CALLER_FORMS, checkRelease, settled, waitHeld, withdrawnSince, type ReleaseRefusal } from "../../sealed/release-requests.js";
import { REQUEST_TTL_MS } from "../../sealed/channel.js";
import { openRelease, releaseOfGrant, releasesBetween, takeCallerValue, type ReleaseView } from "../../sealed/releases.js";
import { N, OpId, Sid, Sink } from "../../sealed/statements.js";
import { callerOf } from "../route-context.js";
import type { App, AppEnv, RouteDeps } from "../app.js";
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

const ReleaseBody = z.object({ operation: OpId.optional(), sink: Sink, version: N.optional() }).strict();
const StatusQuery = z.object({ scope: ScopeName, wait: z.coerce.number().int().min(0).max(AUTO_WAIT_S_CEILING).optional() }).strict();
const AuditQuery = z.object({ scope: ScopeName, from: Instant, to: Instant }).strict();
const ReleaseId = z.string().regex(/^rel-[a-z0-9]{12}$/);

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
  const answer = answeredReleaseCode(code, canRead);
  // This route delivers both forms (`API_CALLER_FORMS`), so the MCP-only code never reaches it.
  if (answer.code === "sealed-document-not-mcp") throw new Error("sealed: the api route refused a form it delivers");
  return new ApiError(answer.status, answer.code, answer.reason === undefined ? {} : { reason: answer.reason });
}

/** The status of a request: 200 released, 403 denied with the holder's reason, 410 expired, 202 still open. */
function answerOf(release: ReleaseView): { status: 200 | 202; body: Record<string, unknown> } {
  const outcome = release.outcome;
  if (outcome?.outcome === "denied") throw new ApiError(403, "release-denied", outcome.reason === null ? {} : { reason: outcome.reason });
  if (outcome?.outcome === "expired") throw new ApiError(410, "release-expired");
  if (outcome?.outcome === "released") return { status: 200, body: { release_id: release.id, sink: release.sink, delivered: release.report !== null } };
  return { status: 202, body: { status: "release-pending", release_id: release.id, sink: release.sink, expires_at: release.expiresAt } };
}

/** This route hands out a value as bytes, whatever they are (4g-4). */
const anyBytes = (): boolean => true;

/**
 * The one answer that carries a `caller` value (16.14 4g, 16.17 4g-4): the raw bytes with `no-store` and
 * `do-not-store`, never JSON. Take, row and zeroing happen here. A `Response` may keep the very bytes it is given until
 * it is sent (the one of `@hono/node-server` does), so it gets a copy of its own and the store's buffer is zeroed at once;
 * that copy is the answer's until it is sent and collected (spike S6). `content-length` keeps `holdAnswers` from reading
 * the body into another copy.
 */
function handedOut(c: Context<AppEnv>, s: Scoped, release: ReleaseView, deps: RouteDeps): Response {
  // Hono runs a GET route for HEAD too, which would take the value and send no byte (S1 of the 4g-4 review).
  if (c.req.method !== "GET" && c.req.method !== "POST") throw new ApiError(405, "method-not-allowed");
  // A caller that went away gets nothing and takes nothing: the value stays for its next fetch (S2).
  if (c.req.raw.signal.aborted) return c.json(answerOf(release).body, 200);
  const taken = takeCallerValue(s.db, deps.callerStore, s.scope, release, deps.now(), withdrawnSince, anyBytes);
  if (!taken.ok) {
    if (taken.code === "release-consumed" || taken.code === "release-expired") throw new ApiError(410, taken.code);
    if (taken.code === "sealed-value-not-text") throw new Error("sealed: the api route refused bytes it carries");
    throw refusal(taken.code, s.caller.grant.rights.includes("read"));
  }
  try {
    const sent = deps.callerStore.answerCopy(taken.value);
    zeroWhenSent(c.env, sent);
    return new Response(sent, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(sent.byteLength),
        "cache-control": "no-store",
        "groundnote-handling": "do-not-store",
        "groundnote-release-id": release.id,
      },
    });
  } finally {
    taken.value.fill(0);
  }
}

/**
 * Zeroes the answer's own copy once Node has handed it to the socket or the connection closed (S3 of the 4g-4 review).
 * Without a server response (a test's `app.request`) the copy stays until it is collected: residual of spike S6.
 */
export function zeroWhenSent(env: unknown, bytes: Uint8Array): void {
  const outgoing = (env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  if (outgoing === undefined) return;
  const zero = (): void => {
    bytes.fill(0);
  };
  // A connection already gone sends nothing more.
  if (outgoing.destroyed || outgoing.writableFinished) {
    zero();
    return;
  }
  outgoing.once("finish", zero);
  outgoing.once("close", zero);
}

/** The answer of a request or status call: the value itself for a request released to `caller`, JSON otherwise. */
function answered(c: Context<AppEnv>, s: Scoped, release: ReleaseView, deps: RouteDeps): Response {
  if (release.sink === "caller" && release.outcome?.outcome === "released") return handedOut(c, s, release, deps);
  const answer = answerOf(release);
  return c.json(answer.body, answer.status);
}

function statusOf(error: unknown): number {
  return error instanceof ApiError ? error.status : 500;
}

/**
 * The release routes of the host (architecture.md §16.10, §16.14 4g, §16.17 4g-2): a request under a signed operation
 * (`sealed-release`), its status for the same grant (`sealed-release`), and the audit of a scope (`decide` on `approval`).
 * Off without the `sealed` block, `sealed-scope-off` outside `sealed.scopes`, both before any row is read. The always-on
 * holder fetches a request over the channel (4g-3); no holder runs before 4i. A value released to `caller` goes out once,
 * in the first of these answers after the outcome (4g-4).
 */
export function registerSealedReleases(app: App, deps: RouteDeps): void {
  const waiting = deps.releaseWaits;
  const waited = (s: Scoped, release: ReleaseView, seconds: number, signal: AbortSignal): Promise<ReleaseView> => waitHeld(s.db, waiting, release, seconds, signal);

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
        const checked = checkRelease(s.db, { scope, sid, operation: asked.operation, sink: asked.sink, version: asked.version, grant, callerForms: API_CALLER_FORMS }, now);
        if (!checked.ok) throw refusal(checked.code, s.caller.grant.rights.includes("read"));
        const ref = asked.version === undefined ? `groundnote:sealed/${scope}/${sid}` : sealedRef(scope, sid, checked.n);
        const expiresAt = new Date(Math.min(checked.notAfter, now.getTime() + REQUEST_TTL_MS));
        return openRelease(s.db, { op: checked.op, ref, entryId: `${scope}-${sid}`, n: checked.n, sink: asked.sink, requesterGrant: grant, now, expiresAt });
      }).immediate();
      // The places bound waiting, never storing: without a free one the stored request answers 202 at once.
      const release = wait > 0 && waiting.take(grant) ? await waited(s, opened, wait, c.req.raw.signal) : opened;
      const answer = answered(c, s, release, deps);
      logged(s, "request_release", answer.status, deps);
      return answer;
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
      const answer = answered(c, s, release, deps);
      logged(s, "read_release", answer.status, deps);
      return answer;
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
