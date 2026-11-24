import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError } from "../db/scope-store.js";
import { Instant } from "../domain/schemas.js";
import type { Logger } from "../log.js";
import { nextVerifyTask, submitAttestation } from "../sealed/attestations.js";
import { CALLER_PART_MAX_BYTES, callerKey, type CallerStore } from "../sealed/caller-store.js";
import { listEpochs, type EpochOut } from "../sealed/chain-store.js";
import type { HolderJournals } from "../sealed/holder-journal.js";
import { JournalHead } from "../sealed/statements.js";
import type { ReportRead } from "../sealed/integrity-report.js";
import { RELAY_PAGE, RELAY_PATH, type RelayAnswer } from "../sealed/direct.js";
import type { StoredManifest } from "../sealed/manifest-store.js";
import { revocationsSince, type StoredRevocation } from "../sealed/operations.js";
import { parseSignedStatement } from "../sealed/chain.js";
import { OPENED, OUTCOME_NAMESPACE, REPORT_NAMESPACE, openReleases, releaseSignals, releaseTask, servesTo, submitOutcome, submitReport, type OutcomeCode, type ReleaseContext, type ReportCode } from "../sealed/releases.js";
import { MAX_DOCUMENT_BYTES } from "../config/sealed.js";
import { clientBlobLimit } from "../sealed/blob-structure.js";
import { takeSkip, resealAnswer, ResealSkips, submitEnd, submitMap, submitStart, type ResealCode, type ResealContext } from "../sealed/reseal.js";
import type { SshSignatureCode } from "../sealed/ssh-signature.js";
import {
  AttestationBody,
  authenticateChannel,
  CHANNEL_MESSAGE_HEADER,
  CHANNEL_SIGNATURE_HEADER,
  ChannelHello,
  EXPIRY_GRACE_MS,
  REPORTS_PATH,
  OUTCOMES_PATH,
  parseVerifySkip,
  REQUEST_WAIT_CEILING_S,
  REQUESTS_PATH,
  RESEAL_BLOB_PATH,
  RESEAL_END,
  RESEAL_END_PATH,
  RESEAL_MAP,
  RESEAL_START,
  RESEAL_START_PATH,
  ResealSkip,
  sha256Hex,
  SignedBody,
  skipRefText,
  type ReleaseTask,
  VERIFY_REF_HEADER,
  type ChannelGate,
  type ChannelHolder,
  type ChannelPresence,
  type ChannelStatus,
  type HostFacts,
  type VerifyTask,
} from "../sealed/channel.js";
import { IDLE_TIMEOUT_MS, listen, type Listener } from "./listen.js";

/**
 * The key-holder channel's routes `/keyholder/v1/*` (docs/architecture.md §16.9, §16.14 4d-1), apart from the public and
 * the ops listener. Every request is authenticated by `authenticateChannel` before a route sees it; nothing is served to
 * a holder no stored epoch names (16.5).
 */

/** A channel body is a hello or, from 4e on, an attestation; none comes near this. */
export const CHANNEL_BODY_LIMIT = 64 * 1024;
/**
 * A re-seal `blob` post (16.19 4j-1): the head and the new age file as raw bytes. The holder's file holds the same
 * plaintext as a stored blob, so it stays within the largest client blob of the ceiling of `max_document_bytes`. Read
 * only after the channel check, so before it no request is read beyond `CHANNEL_BODY_LIMIT` (S1 of the 4j-1 review).
 */
export const RESEAL_BLOB_BODY_LIMIT = clientBlobLimit(MAX_DOCUMENT_BYTES) + CHANNEL_BODY_LIMIT;

export interface KeyholderChannelDeps {
  gate: ChannelGate;
  presence: ChannelPresence;
  /** Scopes under `sealed.scopes`. */
  scopes: readonly string[];
  /** Every stored epoch of a scope with its pin confirmations (`listEpochs`). */
  epochs(scope: string): EpochOut[];
  /** The scope file of a scope; undefined without one; it may throw for a locked scope. Asked only for a scope of `scopes`. */
  scopeDb(scope: string): Db | undefined;
  /** The host's integrity report read at this call, and the newest stored manifest (16.16, 4f-1c). */
  integrity: { report(): ReportRead; manifest(): StoredManifest | null };
  log: Logger;
  /** The peer address of the connection from the server's bindings (`c.env`), or null where none is known. */
  peer(bindings: unknown): string | null;
  /** The values released to `caller`, shared with the release routes of the public app (4g-4). */
  callers: CallerStore;
  /** The journal heads of the holders, in the ops file (16.18 4i-4a). */
  journals: HolderJournals;
  /** Test seam: sees each request body once it is read, so a test can check that it is zeroed after the answer. */
  observeBody?: (body: Uint8Array) => void;
}

export interface KeyholderChannelEnv {
  Variables: { holder: string; body: Uint8Array };
}

const Since = z.object({ since: Instant.optional() }).strict();
/** A count in a query: digits without a leading zero, so one number has one spelling. */
const QueryLines = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})$/)
  .transform(Number)
  .pipe(JournalHead.shape.journal_lines);
/** The poll's query: the wait and the journal's head, required (16.18 4i-4a, S7, c2). */
const Wait = z
  .object({
    wait: z.coerce.number().int().min(0).max(REQUEST_WAIT_CEILING_S).optional(),
    state_id: JournalHead.shape.state_id,
    journal_lines: QueryLines,
    journal_sha256: JournalHead.shape.journal_sha256,
    journal_prev: JournalHead.shape.journal_prev,
  })
  .strict();

const RESEAL_PATHS: readonly string[] = [RESEAL_START_PATH, RESEAL_BLOB_PATH, RESEAL_END_PATH];

/** The posts whose own `ssh-keygen` keeps the spawn place the channel check took (4g-3, 4j-1). */
function keepsPlace(method: string, path: string): boolean {
  return method === "POST" && [OUTCOMES_PATH, REPORTS_PATH, ...RESEAL_PATHS].includes(path);
}

/** The codes of the signature check, answered as they are; every other refusal of an attestation is `sealed-attest-invalid`. */
const SIGNATURE_CODES: ReadonlySet<string> = new Set(["sealed-signature-malformed", "sealed-not-a-signer", "sealed-signature-invalid"] satisfies SshSignatureCode[]);

/** The scope file, or `scope-locked` for one that cannot be served until restart (as `openForExpiry` in main.ts). */
function openScope(deps: KeyholderChannelDeps, scope: string): Db | "scope-locked" | undefined {
  try {
    return deps.scopeDb(scope);
  } catch (error) {
    if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return "scope-locked";
    throw error;
  }
}

/** The row of `key_holder` a message names, looked up by id only (D425 S3). */
export function channelHolderOf(ops: Db): (id: string) => ChannelHolder | undefined {
  const statement = ops.prepare("SELECT auth_key, revoked_at FROM key_holder WHERE id = ?");
  return (id) => {
    const row = statement.get(id) as { auth_key: string; revoked_at: string | null } | undefined;
    return row === undefined ? undefined : { auth_key: row.auth_key, revoked: row.revoked_at !== null };
  };
}

/** The signed body as JSON; undefined for one that does not parse, which the schema then refuses. */
function jsonOf(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function names(epoch: EpochOut, holder: string): boolean {
  return epoch.recipients.after.some((recipient) => recipient.holder === holder);
}

function newer(epoch: EpochOut, since: string | undefined): boolean {
  if (since === undefined) return true;
  const after = Date.parse(since);
  return Date.parse(epoch.received_at) > after || epoch.confirmations.some((confirm) => Date.parse(confirm.received_at) > after);
}

/** The stored sets and pin confirmations as signed, of the scopes whose chains name the holder. */
function chainsFor(deps: KeyholderChannelDeps, holder: string, since: string | undefined): { scope: string; epochs: object[] }[] {
  const out: { scope: string; epochs: object[] }[] = [];
  for (const scope of deps.scopes) {
    const epochs = deps.epochs(scope);
    if (!epochs.some((epoch) => names(epoch, holder))) continue;
    out.push({
      scope,
      epochs: epochs
        .filter((epoch) => newer(epoch, since))
        .map((epoch) => ({ tier: epoch.tier, epoch: epoch.epoch, statement: epoch.statement, signature: epoch.signature, received_at: epoch.received_at, voided_by: epoch.voided_by, confirmations: epoch.confirmations })),
    });
  }
  return out;
}

/**
 * The revocations of the scopes whose chains name the holder, verbatim, received at `since` or later, ordered by
 * `received_at`, scope and op, at most `RELAY_PAGE` (16.14 4h, R14). A locked scope is passed over, as in `verify`.
 */
function relayFor(deps: KeyholderChannelDeps, holder: string, since: string | undefined): RelayAnswer {
  const rows: (StoredRevocation & { scope: string })[] = [];
  for (const scope of deps.scopes) {
    if (!deps.epochs(scope).some((epoch) => names(epoch, holder))) continue;
    const db = openScope(deps, scope);
    if (db === undefined || db === "scope-locked") continue;
    for (const row of revocationsSince(db, since, RELAY_PAGE)) rows.push({ ...row, scope });
  }
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  rows.sort((a, b) => order(a.received_at, b.received_at) || order(a.scope, b.scope) || order(a.op, b.op));
  return { revocations: rows.slice(0, RELAY_PAGE).map((row) => ({ scope: row.scope, statement: row.statement, signature: row.signature, received_at: row.received_at })) };
}

/**
 * The scope file of a scope of `sealed.scopes` whose chains name the holder, read from that file; undefined for any other
 * scope, so a holder learns nothing of a scope it is not in (as `chains` and `verify`, 4e); `scope-locked` for a locked one.
 */
function namingScope(deps: KeyholderChannelDeps, scope: string, holder: string): Db | "scope-locked" | undefined {
  const db = deps.scopes.includes(scope) ? openScope(deps, scope) : undefined;
  if (db === undefined || db === "scope-locked") return db;
  return listEpochs(db).some((epoch) => names(epoch, holder)) ? db : undefined;
}

/** The holder each request was handed to, by `<scope>/<release id>`, kept in memory until its grace has passed. */
type Handovers = Map<string, { holder: string; until: number }>;

/** The oldest open request over every scope that `holder` may be handed and nobody was handed yet; it is handed here. */
function handOver(deps: KeyholderChannelDeps, handovers: Handovers, holder: string): ReleaseTask | undefined {
  const now = deps.gate.now();
  for (const [key, handed] of handovers) if (handed.until < now.getTime()) handovers.delete(key);
  let next: { scope: string; db: Db; release: ReturnType<typeof openReleases>[number] } | undefined;
  for (const scope of deps.scopes) {
    // A locked scope is passed over, so it holds up no other scope; its epochs are read only from an open scope file.
    const db = namingScope(deps, scope, holder);
    if (db === undefined || db === "scope-locked") continue;
    const found = openReleases(db, now).find((release) => !handovers.has(callerKey(scope, release.id)) && servesTo(db, release, holder));
    if (found !== undefined && (next === undefined || found.requestedAt < next.release.requestedAt)) next = { scope, db, release: found };
  }
  if (next === undefined) return undefined;
  handovers.set(callerKey(next.scope, next.release.id), { holder, until: Date.parse(next.release.expiresAt) + EXPIRY_GRACE_MS });
  return releaseTask(next.db, next.scope, next.release);
}

/**
 * A signed body as one frame (16.17 4g-4, a7): the JSON head up to the first newline and, after it, the raw bytes of a
 * `caller` value. A compact JSON head holds no raw newline, so a body without one is the head alone. The part stays bytes
 * and is never decoded.
 */
function frameOf(body: Uint8Array): { head: Uint8Array; part: Uint8Array | undefined } {
  const cut = body.indexOf(0x0a);
  return cut === -1 ? { head: body, part: undefined } : { head: body.subarray(0, cut), part: body.subarray(cut + 1) };
}

/**
 * The answer to a refused outcome or report: `exists` and a journal that stepped back as 409, a full store as 503, every
 * other code as the reason of one 400.
 */
function refusedSigned(kind: "outcome" | "report", code: OutcomeCode | ReportCode): Response {
  if (code === `sealed-${kind}-exists` || code === "sealed-outcome-journal-behind") return Response.json({ error: code }, { status: 409 });
  if (code === "caller-store-full") return Response.json({ error: code }, { status: 503 });
  return Response.json({ error: `sealed-${kind}-invalid`, reason: code }, { status: 400 });
}

/**
 * The release paths of the channel (16.14 4g, 16.17 4g-3): a long poll hands one request at a time to the always-on
 * holder of the served blob's epoch, one open poll per holder; outcomes and reports go through `releases.ts`, only from
 * the holder the request was handed to, under the spawn place the channel check took.
 */
function registerReleasePaths(app: Hono<KeyholderChannelEnv>, deps: KeyholderChannelDeps): void {
  const handovers: Handovers = new Map();
  const polling = new Set<string>();

  app.get(REQUESTS_PATH, async (c) => {
    const parsed = Wait.safeParse(c.req.query());
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    const holder = c.get("holder");
    // A journal that stepped back under this `state_id` is handed nothing until a new one comes (d5).
    if (deps.journals.check(holder, parsed.data, "channel", deps.gate.now()) === "behind") return Response.json({ error: "sealed-holder-journal-behind" }, { status: 409 });
    if (polling.has(holder)) {
      // Counted apart (#417, D462): a second open poll of an authenticated holder is a second process, never the window.
      deps.presence.busy(holder, deps.gate.now(), "second-poll");
      return Response.json({ error: "keyholder-busy" }, { status: 503 });
    }
    polling.add(holder);
    try {
      const deadline = Date.now() + (parsed.data.wait ?? 0) * 1000;
      const signal = c.req.raw.signal;
      for (;;) {
        // A holder that went away is handed nothing: the request would be lost with the answer (R5 of the 4g-3 review).
        if (signal.aborted) return c.body(null, 204);
        const task = handOver(deps, handovers, holder);
        if (task !== undefined) return c.json(task, 200);
        const left = deadline - Date.now();
        if (left <= 0) return c.body(null, 204);
        await releaseSignals.wait(OPENED, left, signal);
      }
    } finally {
      polling.delete(holder);
    }
  });

  const signedPost = (kind: "outcome" | "report") => (c: Context<KeyholderChannelEnv>): Promise<Response> => signedAnswer(c, kind, frameOf(c.get("body")));

  async function signedAnswer(c: Context<KeyholderChannelEnv>, kind: "outcome" | "report", frame: { head: Uint8Array; part: Uint8Array | undefined }): Promise<Response> {
    const { head, part } = frame;
    // Only an outcome carries a part, of 1 to `CALLER_PART_MAX_BYTES` bytes; `releases.ts` decides whether it belongs.
    if (part !== undefined && (kind === "report" || part.length === 0)) return Response.json({ error: "validation-failed" }, { status: 400 });
    if (part !== undefined && part.length > CALLER_PART_MAX_BYTES) return Response.json({ error: "payload-too-large" }, { status: 413 });
    const parsed = SignedBody.safeParse(jsonOf(head));
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    // Parsed here only to pick the scope file; `releases.ts` parses the same bytes again and checks the rest.
    const named = parseSignedStatement(kind === "outcome" ? OUTCOME_NAMESPACE : REPORT_NAMESPACE, Buffer.from(parsed.data.statement, "utf8"));
    if (!named.ok) return refusedSigned(kind, named.code);
    const scope = named.statement.scope;
    // A scope outside `sealed.scopes` or one whose chains do not name the holder answers like an unknown request (S4).
    const db = namingScope(deps, scope, c.get("holder"));
    if (db === undefined) return refusedSigned(kind, kind === "outcome" ? "sealed-outcome-unknown" : "sealed-report-unknown");
    if (db === "scope-locked") return Response.json({ error: "scope-locked" }, { status: 503 });
    const ctx: ReleaseContext = {
      instance: deps.gate.instance, scope, keygen: deps.gate.keygen, verify: deps.gate.verify,
      handedTo: (id) => handovers.get(callerKey(scope, id))?.holder,
      callers: deps.callers,
      journals: deps.journals,
    };
    const signed = { bytes: Buffer.from(parsed.data.statement, "utf8"), signature: parsed.data.signature };
    const now = deps.gate.now();
    const result = kind === "outcome" ? await submitOutcome(db, ctx, c.get("holder"), signed, now, part) : await submitReport(db, ctx, c.get("holder"), signed, now);
    if (!result.ok) return refusedSigned(kind, result.code);
    return c.json({ stored: result.stored }, result.stored ? 201 : 200);
  }
  app.post(OUTCOMES_PATH, signedPost("outcome"));
  app.post(REPORTS_PATH, signedPost("report"));
}

/** The signature codes are answered as they are, as for attestations; every other refusal of a re-seal path names its code. */
function refusedReseal(code: ResealCode | "scope-locked"): Response {
  if (code === "scope-locked") return Response.json({ error: code }, { status: 503 });
  if (code === "sealed-reseal-run-ended" || code === "sealed-reseal-not-pinned" || code === "sealed-reseal-exists") return Response.json({ error: code }, { status: 409 });
  if (SIGNATURE_CODES.has(code)) return Response.json({ error: code }, { status: 400 });
  return Response.json({ error: "sealed-reseal-invalid", reason: code }, { status: 400 });
}

type ResealNamespace = typeof RESEAL_START | typeof RESEAL_MAP | typeof RESEAL_END;

/**
 * The re-seal paths of the channel (16.14 4j, 16.19 4j-1): start, one `blob` post per item, end, each under the spawn
 * place the channel check took, the statements through `reseal.ts`. The answer of `start` and of every `blob` post carries
 * the run's next item (j4). A scope outside `sealed.scopes` or one whose chains do not name the holder is not pinned for it.
 */
function registerResealPaths(app: Hono<KeyholderChannelEnv>, deps: KeyholderChannelDeps): void {
  const skips = new ResealSkips();
  const ctx = (): ResealContext => ({ instance: deps.gate.instance, keygen: deps.gate.keygen, verify: deps.gate.verify });

  /** The signed head, the statement's scope and its file; a `Response` for every refusal before `reseal.ts`. */
  function signedHead(head: Uint8Array, namespace: ResealNamespace, holder: string): { db: Db; scope: string; signed: { bytes: Buffer; signature: string } } | Response {
    const parsed = SignedBody.safeParse(jsonOf(head));
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    const signed = { bytes: Buffer.from(parsed.data.statement, "utf8"), signature: parsed.data.signature };
    // Parsed here only to pick the scope file; `reseal.ts` parses the same bytes again and checks the rest.
    const named = parseSignedStatement(namespace, signed.bytes);
    if (!named.ok) return refusedReseal(named.code);
    const db = namingScope(deps, named.statement.scope, holder);
    if (db === undefined) return refusedReseal("sealed-reseal-not-pinned");
    if (db === "scope-locked") return refusedReseal("scope-locked");
    return { db, scope: named.statement.scope, signed };
  }

  app.post(RESEAL_START_PATH, async (c) => {
    const holder = c.get("holder");
    const head = signedHead(c.get("body"), RESEAL_START, holder);
    if (head instanceof Response) return head;
    const result = await submitStart(head.db, ctx(), holder, head.signed, deps.gate.now());
    if (!result.ok) return refusedReseal(result.code);
    return c.json(resealAnswer(head.db, head.scope, result.run, result.stored, skips), result.stored ? 201 : 200);
  });

  app.post(RESEAL_BLOB_PATH, async (c) => {
    const holder = c.get("holder");
    const { head, part } = frameOf(c.get("body"));
    if (part === undefined) {
      const skip = ResealSkip.safeParse(jsonOf(head));
      if (!skip.success) return Response.json({ error: "validation-failed" }, { status: 400 });
      const db = namingScope(deps, skip.data.scope, holder);
      if (db === undefined) return refusedReseal("sealed-reseal-run-unknown");
      if (db === "scope-locked") return refusedReseal("scope-locked");
      const taken = takeSkip(db, holder, skip.data, skips);
      if (!taken.ok) return refusedReseal(taken.code);
      return c.json(resealAnswer(db, skip.data.scope, skip.data.run, false, skips), 200);
    }
    if (part.length === 0) return Response.json({ error: "validation-failed" }, { status: 400 });
    const signed = signedHead(head, RESEAL_MAP, holder);
    if (signed instanceof Response) return signed;
    const result = await submitMap(signed.db, ctx(), holder, signed.signed, part, deps.gate.now());
    if (!result.ok) return refusedReseal(result.code);
    return c.json(resealAnswer(signed.db, signed.scope, result.run, result.stored, skips), result.stored ? 201 : 200);
  });

  app.post(RESEAL_END_PATH, async (c) => {
    const holder = c.get("holder");
    const head = signedHead(c.get("body"), RESEAL_END, holder);
    if (head instanceof Response) return head;
    const result = await submitEnd(head.db, ctx(), holder, head.signed, deps.gate.now());
    if (!result.ok) return refusedReseal(result.code);
    skips.drop(head.scope, result.run);
    return c.json({ run: result.run, stored: result.stored }, result.stored ? 201 : 200);
  });
}

/**
 * The body of a request, read until `max` bytes; null beyond it, the stream cancelled. A `Content-Length` above `max`
 * is refused before a byte is read. The chunks are zeroed once copied.
 */
async function readBounded(request: Request, max: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? "0") > max) return null;
  if (request.body === null) return new Uint8Array();
  const reader: ReadableStreamDefaultReader<Uint8Array> = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      chunks.push(value);
      if (size > max) {
        await reader.cancel();
        return null;
      }
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

export function createKeyholderChannelApp(deps: KeyholderChannelDeps): Hono<KeyholderChannelEnv> {
  const app = new Hono<KeyholderChannelEnv>();
  const tooLarge = (): Response => Response.json({ error: "payload-too-large" }, { status: 413 });
  const channelLimit: MiddlewareHandler<KeyholderChannelEnv> = bodyLimit({ maxSize: CHANNEL_BODY_LIMIT, onError: tooLarge });
  /** A re-seal upload, whose body is read only after the channel check (16.19 4j-1, S1 of its review). */
  const late = (method: string, url: string): boolean => method === "POST" && new URL(url).pathname === RESEAL_BLOB_PATH;
  // Every other path, also one spelled otherwise, reads at most 64 KiB before the check.
  const limit: MiddlewareHandler<KeyholderChannelEnv> = (c, next) => (late(c.req.method, c.req.url) ? next() : channelLimit(c, next));
  app.use("*", limit);
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    // Only the canonical form of a path: the router matches the decoded path, the signature and `keepsPlace` the raw one,
    // so `/keyholder/v1/%6Futcomes` would reach the outcomes without keeping its spawn place (S1 of the 4g-3 review).
    if (url.pathname !== c.req.path) return Response.json({ error: "validation-failed" }, { status: 400 });
    let body: Uint8Array | null = late(c.req.method, c.req.url) ? null : new Uint8Array(await c.req.arrayBuffer());
    // The body may carry a `caller` value (4g-4): its bytes go once the request is answered or refused (S4 of the 4g-4 review).
    try {
      if (body !== null) deps.observeBody?.(body);
      const peer = deps.peer(c.env);
      const auth = await authenticateChannel(
        deps.gate,
        {
          method: c.req.method,
          path: `${url.pathname}${url.search}`,
          body,
          message: c.req.header(CHANNEL_MESSAGE_HEADER),
          signature: c.req.header(CHANNEL_SIGNATURE_HEADER),
          peer,
          atKnownPeer: (holder) => deps.presence.atKnownPeer(holder, peer),
        },
        keepsPlace(c.req.method, url.pathname),
      );
      if (!auth.ok) {
        // Counted for doctor `sealed-holder-busy` (#417, D462): the long poll's window. Only the holder's own refusals, so
        // a stranger who copies its id at another address cannot add to it (#424).
        if (auth.code === "keyholder-busy" && auth.counted) deps.presence.busy(auth.holder, deps.gate.now(), "window");
        return Response.json({ error: auth.code }, { status: auth.status });
      }
      // Everything after the check gives a kept place back, also when it throws (R6 of the 4g-3 review).
      try {
        if (body === null) {
          // An authenticated holder's upload, bounded while it is read; the signed `body_sha256` must name these bytes.
          body = await readBounded(c.req.raw, RESEAL_BLOB_BODY_LIMIT);
          if (body === null) return tooLarge();
          deps.observeBody?.(body);
          if (sha256Hex(body) !== auth.message.body_sha256) return Response.json({ error: "keyholder-auth" }, { status: 401 });
        }
        c.set("holder", auth.message.holder);
        c.set("body", body);
        deps.presence.contact(auth.message.holder, peer, deps.gate.now());
        // A re-seal meets the long poll's window at nearly every poll start; doctor counts its hours apart (#417).
        if (c.req.method === "POST" && RESEAL_PATHS.includes(url.pathname)) deps.presence.resealing(auth.message.holder, deps.gate.now());
        await next();
      } finally {
        auth.place?.();
      }
      return undefined;
    } finally {
      body?.fill(0);
    }
  });

  app.post("/keyholder/v1/hello", (c) => {
    const parsed = ChannelHello.safeParse(jsonOf(c.get("body")));
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    const now = deps.gate.now();
    deps.presence.hello(c.get("holder"), parsed.data, deps.peer(c.env), now);
    // A step back is taken here and only raises the alarm (d5): presence and doctor need the hello; the poll refuses.
    deps.journals.check(c.get("holder"), parsed.data, "channel", now);
    return c.body(null, 204);
  });

  app.get("/keyholder/v1/chains", (c) => {
    const parsed = Since.safeParse(c.req.query());
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    return c.json({ scopes: chainsFor(deps, c.get("holder"), parsed.data.since) });
  });

  // `since` as the holder remembered it, written again as `toISOString` writes `received_at`, so text order holds.
  app.get(RELAY_PATH, (c) => {
    const parsed = Since.safeParse(c.req.query());
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    const since = parsed.data.since === undefined ? undefined : new Date(parsed.data.since).toISOString();
    return c.json(relayFor(deps, c.get("holder"), since));
  });

  // The report read in this request and the newest manifest of the store (16.16, 4f-1c); a holder no stored epoch names
  // gets nothing, as `chains` gives it nothing, and reads no report.
  app.get("/keyholder/v1/integrity", (c) => {
    if (new URL(c.req.url).search !== "") return Response.json({ error: "validation-failed" }, { status: 400 });
    const holder = c.get("holder");
    const instance = deps.gate.instance;
    if (!deps.scopes.some((scope) => deps.epochs(scope).some((epoch) => names(epoch, holder)))) return c.json({ instance, report: null, manifest: null });
    const read = deps.integrity.report();
    if (!read.ok) return Response.json({ error: read.code, reason: read.reason }, { status: 503 });
    const stored = deps.integrity.manifest();
    return c.json({ instance, report: read.report, manifest: stored === null ? null : { statement: stored.statement, signatures: stored.signatures } });
  });

  // One blob of the holder's chains without its `full` attestation, the oldest over every scope first (16.14 4e-1),
  // passing over the refs the holder deferred (`skip`, 4e-2); a ref of another scope finds nothing to pass over.
  app.get("/keyholder/v1/verify", (c) => {
    const skip = parseVerifySkip(new URL(c.req.url).search);
    if (!skip.ok) return Response.json({ error: "validation-failed" }, { status: 400 });
    let next: { task: VerifyTask; createdAt: string } | undefined;
    for (const scope of deps.scopes) {
      // A locked scope is passed over, so it holds up no other scope.
      const db = openScope(deps, scope);
      const own = skip.refs.filter((ref) => ref.scope === scope);
      const found = db === undefined || db === "scope-locked" ? undefined : nextVerifyTask(db, scope, c.get("holder"), own);
      if (found !== undefined && (next === undefined || found.createdAt < next.createdAt)) next = found;
    }
    if (next === undefined) return c.body(null, 204);
    // Before the body: a holder that cannot take the blob names this ref in `skip`, so it holds no blob behind it (5g).
    c.header(VERIFY_REF_HEADER, skipRefText(next.task));
    return c.json(next.task, 200);
  });

  app.post("/keyholder/v1/attestations", async (c) => {
    const parsed = AttestationBody.safeParse(jsonOf(c.get("body")));
    if (!parsed.success) return Response.json({ error: "validation-failed" }, { status: 400 });
    const holder = c.get("holder");
    const release = deps.gate.budget.acquire(holder);
    if (release === null) {
      deps.presence.busy(holder, deps.gate.now(), "window");
      return Response.json({ error: "keyholder-busy" }, { status: 503 });
    }
    try {
      const ctx = { instance: deps.gate.instance, keygen: deps.gate.keygen, verify: deps.gate.verify, scopeDb: (scope: string) => (deps.scopes.includes(scope) ? openScope(deps, scope) : undefined) };
      const signed = { bytes: Buffer.from(parsed.data.statement, "utf8"), signature: parsed.data.signature };
      const result = await submitAttestation(ctx, holder, signed, deps.gate.now());
      if (result.ok) return c.json(result.answer, result.answer.stored ? 201 : 200);
      if (result.code === "sealed-attest-exists") return Response.json({ error: result.code }, { status: 409 });
      if (SIGNATURE_CODES.has(result.code)) return Response.json({ error: result.code }, { status: 400 });
      return Response.json({ error: "sealed-attest-invalid", reason: result.code }, { status: 400 });
    } finally {
      release();
    }
  });

  registerReleasePaths(app, deps);
  registerResealPaths(app, deps);

  app.notFound(() => Response.json({ error: "not-found" }, { status: 404 }));
  // As the ops app: the log names the error's class and a request id, never its message, which may hold a path or a value.
  app.onError((error) => {
    const requestId = randomUUID();
    deps.log.error("keyholder-channel-internal", { request_id: requestId, name: error.name });
    return Response.json({ error: "internal", message: `request ${requestId}` }, { status: 500 });
  });
  return app;
}

/** Node's server bindings carry the incoming request; its socket names the peer. */
export function nodePeer(bindings: unknown): string | null {
  if (typeof bindings !== "object" || bindings === null || !("incoming" in bindings) || !(bindings.incoming instanceof IncomingMessage)) return null;
  return bindings.incoming.socket.remoteAddress ?? null;
}

/** The host's own addresses and its machine id (`/etc/machine-id`, null where there is none) for `sealed-holder-same-machine`. */
export function hostFacts(machineIdFile = "/etc/machine-id"): HostFacts {
  const addresses = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address));
  let machine: string | null = null;
  try {
    machine = readFileSync(machineIdFile, "utf8").trim();
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
  }
  return { addresses, machine: machine === "" ? null : machine };
}

export type ChannelTlsLoad = { ok: true; tls: { keyPem: string; certPem: string; spki_sha256: string; not_after: string } } | { ok: false; code: string; detail: string };

export interface OpenChannelInput {
  /** `sealed.channel.listen`; undefined without it, and then nothing opens. */
  listen: { host: string; port: number } | undefined;
  /** Reads the TLS key the CLI wrote; asked only when `listen` is set. */
  tls(): ChannelTlsLoad;
  deps: Omit<KeyholderChannelDeps, "peer">;
}

/** Opens the channel listener when `sealed.channel` is set and its TLS key is readable; otherwise it stays closed (D439). */
export async function openKeyholderChannel(input: OpenChannelInput): Promise<{ status: ChannelStatus; listener: Listener | null; detail: string | null }> {
  if (input.listen === undefined) return { status: { state: "off" }, listener: null, detail: null };
  const loaded = input.tls();
  if (!loaded.ok) return { status: { state: "closed", code: loaded.code }, listener: null, detail: loaded.detail };
  const app = createKeyholderChannelApp({ ...input.deps, peer: nodePeer });
  const { host, port } = input.listen;
  const listener = await listen(app.fetch, host, port, IDLE_TIMEOUT_MS, { key: loaded.tls.keyPem, cert: loaded.tls.certPem });
  const address = host.includes(":") ? `[${host}]:${String(listener.port)}` : `${host}:${String(listener.port)}`;
  return { status: { state: "open", listen: address, spki_sha256: loaded.tls.spki_sha256, not_after: loaded.tls.not_after }, listener, detail: null };
}
