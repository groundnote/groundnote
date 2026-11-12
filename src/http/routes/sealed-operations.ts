import type { Context } from "hono";
import { z } from "zod";
import { authorizeScopes, checkAccess, logAccess, type Caller, type Operation } from "../../auth/scope-check.js";
import type { SealedConfig } from "../../config/sealed.js";
import { ScopeName } from "../../config/scope-name.js";
import type { Db } from "../../db/connection.js";
import { DraftRequest, draftOperation, readOperation, submitRevoke, submitSignature, type DraftCode, type OperationsContext, type SubmitCode } from "../../sealed/operations.js";
import type { SealedOperation } from "../../sealed/statements.js";
import { OpId } from "../../sealed/statements.js";
import { BODY_LIMIT, callerOf, type App, type AppEnv, type RouteDeps } from "../app.js";
import { ApiError } from "../errors.js";
import { readWithin } from "../event-reads.js";
import { BODY_READ_TIMEOUT_MS, issuesOf, SEALED_PATH } from "./sealed.js";

export const OPERATIONS_PATH = `${SEALED_PATH}/operations`;

type Code = DraftCode | SubmitCode;

const STATUS: Readonly<Record<Code, 400 | 403 | 404 | 409 | 422>> = {
  "sealed-purpose-unknown": 400,
  "sealed-purpose-not-allowed": 409,
  "purpose-sensitive": 422,
  "sealed-operation-ref-scope": 400,
  "sealed-unknown": 404,
  "version-unknown": 404,
  "sealed-subject-archived": 409,
  "sealed-operation-lifetime": 422,
  "sealed-operation-unknown": 404,
  "sealed-operation-signed": 409,
  "sealed-operation-revoke-exists": 409,
  "sealed-operation-revoke-target": 422,
  "sealed-no-sealing-head": 409,
  "sealed-head-moved": 409,
  "sealed-statement-future": 422,
  "sealed-statement-not-canonical": 400,
  "sealed-statement-invalid": 400,
  "sealed-wrong-instance": 422,
  "sealed-wrong-scope": 422,
  "sealed-signature-malformed": 400,
  "sealed-signature-invalid": 422,
  "sealed-operation-signer": 403,
};

/**
 * What tells a grant without `read` whether an entry, a version or its subject's state exists (16.8: entry-level codes
 * only with `read`); such a grant gets `404 sealed-unknown` for each of them.
 */
const HIDDEN_WITHOUT_READ: ReadonlySet<Code> = new Set<Code>(["version-unknown", "sealed-subject-archived"]);

const Draft = DraftRequest.extend({ scope: ScopeName }).strict();
const ScopeQuery = z.object({ scope: ScopeName }).strict();
const Signature = z.object({ signature: z.string().min(1).max(4096) }).strict();
const Revoke = z.object({ statement: z.string().min(1).max(4096), signature: z.string().min(1).max(4096) }).strict();

/** The operation routes read their body themselves (`limitBodies` of app.ts), only after `rightFirst` (16.13, S2 of 4b). */
export function isOperationsPath(path: string): boolean {
  return path === OPERATIONS_PATH || path.startsWith(`${OPERATIONS_PATH}/`);
}

/** Read within `BODY_LIMIT` and `BODY_READ_TIMEOUT_MS`, as `POST /v1/sealed` reads a JSON value. */
async function jsonBody(c: Context<AppEnv>): Promise<unknown> {
  const raw = await readWithin(c.req.raw, BODY_LIMIT, BODY_READ_TIMEOUT_MS);
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, "validation-failed", { message: "body is not valid JSON" });
    throw error;
  }
}

/** Scope-independent and before a query, a param or a byte of the body is read: the 403 depends on rights and channel alone (R8, S2). */
function rightFirst(c: Context<AppEnv>, operation: Operation, deps: RouteDeps): void {
  authorizeScopes(callerOf(c), { operation, scopes: "grant", crossScope: true }, deps.log);
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(parsed.error) });
  return parsed.data;
}

interface Scoped {
  caller: Caller;
  db: Db;
  ctx: OperationsContext;
}

/** The order of 3d (16.14 4b): the right and the grant's scope, then the scope's sealed state; existence comes after. */
function scoped(c: Context<AppEnv>, deps: RouteDeps, sealed: SealedConfig, keygen: string, operation: Operation, scope: string): Scoped {
  const caller = callerOf(c);
  const access = checkAccess(caller, { operation, scopes: [scope], crossScope: false }, deps);
  const db = access.dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  if (!Object.hasOwn(sealed.scopes, scope)) throw new ApiError(409, "sealed-scope-off");
  return { caller, db, ctx: { keygen, instance: deps.config.instance, scope, config: sealed } };
}

/** An access line with the outcome and no ref: neither a note, a label nor a subject belongs in it. */
function logged(s: Scoped, operation: Operation, outcome: number, deps: RouteDeps): void {
  logAccess([s.db], { caller: s.caller, operation, outcome, crossScope: false, refs: [], at: deps.now() });
}

function refuse(s: Scoped, operation: Operation, code: Code, deps: RouteDeps): never {
  const answered = s.caller.grant.rights.includes("read") || !HIDDEN_WITHOUT_READ.has(code) ? code : "sealed-unknown";
  logged(s, operation, STATUS[answered], deps);
  throw new ApiError(STATUS[answered], answered);
}

/** The refs of an answer: kind, subject and labels only for a grant with `read` (16.10); the signer tool reads the signed bytes. */
function refsFor(caller: Caller, statement: SealedOperation): unknown[] {
  return caller.grant.rights.includes("read") ? statement.refs : statement.refs.map((entry) => ({ ref: entry.ref }));
}

/**
 * The routes of an operation (architecture.md §16.10, §16.14 4b): draft (`sealed-release`), read (`read`), signature and
 * `revoke-op` (`sealed-release`, decided by the signed statement alone). Off without the `sealed` block, `sealed-scope-off`
 * outside `sealed.scopes`, both before any body or row is read. MCP gets no tool before PR 5.
 */
export function registerSealedOperations(app: App, deps: RouteDeps): void {
  const sealedOff = (): { sealed: SealedConfig; keygen: string } => {
    const sealed = deps.config.sealed;
    if (sealed === undefined || deps.sshKeygen === null) throw new ApiError(409, "sealed-off");
    return { sealed, keygen: deps.sshKeygen };
  };
  const opParam = (c: Context<AppEnv>): string => parse(OpId, c.req.param("op"));

  app.post(OPERATIONS_PATH, async (c) => {
    const { sealed, keygen } = sealedOff();
    rightFirst(c, "draft_operation", deps);
    const { scope, ...request } = parse(Draft, await jsonBody(c));
    const s = scoped(c, deps, sealed, keygen, "draft_operation", scope);
    const drafted = s.db.transaction(() => draftOperation(s.db, s.ctx, request, s.caller.grant.id, deps.now()))();
    if (!drafted.ok) refuse(s, "draft_operation", drafted.code, deps);
    logged(s, "draft_operation", 201, deps);
    const { statement } = drafted;
    return c.json({ op: drafted.op, scope, refs: refsFor(s.caller, statement), not_after: statement.not_after, created_at: statement.created_at }, 201);
  });

  app.get(`${OPERATIONS_PATH}/:op`, (c) => {
    const { sealed, keygen } = sealedOff();
    rightFirst(c, "read_operation", deps);
    const { scope } = parse(ScopeQuery, c.req.query());
    const op = opParam(c);
    const s = scoped(c, deps, sealed, keygen, "read_operation", scope);
    const stored = readOperation(s.db, op);
    if (stored === undefined) refuse(s, "read_operation", "sealed-operation-unknown", deps);
    logged(s, "read_operation", 200, deps);
    // Releases come with 4g; until then an operation has every release it names left.
    return c.json({
      op, scope, statement: stored.text, remaining_releases: stored.statement.max_releases,
      signed: stored.signature === null ? null : { signer_fingerprint: stored.signature.fingerprint, at: stored.signature.at },
      revoked: stored.revoke === null ? null : { signer_fingerprint: stored.revoke.fingerprint, at: stored.revoke.at },
    });
  });

  app.post(`${OPERATIONS_PATH}/:op/signature`, async (c) => {
    const { sealed, keygen } = sealedOff();
    rightFirst(c, "sign_operation", deps);
    const { scope } = parse(ScopeQuery, c.req.query());
    const op = opParam(c);
    const s = scoped(c, deps, sealed, keygen, "sign_operation", scope);
    const { signature } = parse(Signature, await jsonBody(c));
    const stored = await submitSignature({ db: s.db, ctx: s.ctx, op, signature, now: deps.now() });
    if (!stored.ok) refuse(s, "sign_operation", stored.code, deps);
    logged(s, "sign_operation", 200, deps);
    return c.json({ op, signer_fingerprint: stored.fingerprint });
  });

  app.post(`${OPERATIONS_PATH}/:op/revoke`, async (c) => {
    const { sealed, keygen } = sealedOff();
    rightFirst(c, "sign_operation", deps);
    const { scope } = parse(ScopeQuery, c.req.query());
    const op = opParam(c);
    const s = scoped(c, deps, sealed, keygen, "sign_operation", scope);
    const body = parse(Revoke, await jsonBody(c));
    const stored = await submitRevoke({ db: s.db, ctx: s.ctx, op, signed: { bytes: Buffer.from(body.statement, "utf8"), signature: body.signature }, now: deps.now() });
    if (!stored.ok) refuse(s, "sign_operation", stored.code, deps);
    logged(s, "sign_operation", 200, deps);
    return c.json({ op, signer_fingerprint: stored.fingerprint });
  });
}
