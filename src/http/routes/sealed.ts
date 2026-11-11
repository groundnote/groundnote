import type { Context } from "hono";
import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import type { SealedConfig } from "../../config/sealed.js";
import { ScopeName } from "../../config/scope-name.js";
import { Day } from "../../domain/schemas.js";
import { MediaType } from "../../sealed/envelope.js";
import { sealedMeta } from "../../sealed/meta.js";
import { SealedKind, Subject } from "../../sealed/statements.js";
import { commitSeal, prepareSeal, sealSerialized, type SealCode, type SealContext, type SealInput } from "../../sealed/store.js";
import { callerOf, isMultipart, type App, type AppEnv, type RouteDeps } from "../app.js";
import { ApiError, readForm, readJson } from "../errors.js";

const CreateValue = z
  .object({ scope: ScopeName, kind: SealedKind, subject: Subject, value: z.string().min(1).max(512), valid_until: Day.optional() })
  .strict();

/** The subject of a multipart request: a JSON text in its own field, read as the `Subject` of a value. */
const SubjectField = z
  .string()
  .transform((text, ctx): unknown => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "subject is not JSON" });
      return z.NEVER;
    }
  })
  .pipe(Subject);

/**
 * The fields of a document (16.13 3d): every one at most once, the file in exactly one part named `file`. Its file name and
 * any type a parser could sniff are never read; the part's own `content-type` is the media type.
 */
const CreateDocument = z
  .object({ scope: ScopeName, kind: SealedKind, subject: SubjectField, valid_until: Day.optional(), document_date: Day.optional(), file: z.file().min(1) })
  .strict();

/** What both forms of the request hand to the store. */
interface CreateRequest {
  scope: string;
  kind: string;
  subject: Subject;
  content: SealInput["content"];
  validUntil: string | undefined;
  documentDate: string | undefined;
}

const STATUS: Readonly<Record<SealCode, 400 | 404 | 409>> = {
  "sealed-kind-unknown": 400,
  "sealed-form-mismatch": 400,
  "sealed-valid-until-not-allowed": 400,
  "sealed-subject-type": 400,
  "sealed-subject-unresolved": 400,
  "sealed-subject-unknown": 404,
  "sealed-subject-archived": 409,
  redacted: 409,
  "sealed-no-sealing-head": 409,
  "sealed-kind-floor": 409,
  "sealed-head-moved": 409,
  "sealed-entry-moved": 409,
};

/**
 * What tells a grant without `read` that an entity exists, which type it has, or that it is archived or redacted
 * (security review of 3b, S2): such a grant gets `404 sealed-subject-unknown` for each of them.
 */
const HIDDEN_WITHOUT_READ: ReadonlySet<SealCode> = new Set<SealCode>(["sealed-subject-type", "sealed-subject-archived", "redacted"]);

/** Path and code of each issue, never its `input` or a message that could quote the value. */
function issuesOf(error: z.ZodError): { path: (string | number)[]; code: string }[] {
  return error.issues.map((issue) => ({ path: issue.path.filter((key) => typeof key !== "symbol"), code: issue.code }));
}

async function valueRequest(c: Context<AppEnv>): Promise<CreateRequest> {
  const parsed = CreateValue.safeParse(await readJson(c));
  if (!parsed.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(parsed.error) });
  const { scope, kind, subject, value, valid_until } = parsed.data;
  return { scope, kind, subject, content: { form: "value", value }, validUntil: valid_until, documentDate: undefined };
}

/**
 * The multipart of a document, parsed in memory from the body the body limit has already counted. That limit leaves room
 * for the other fields, so the file itself is held to `max_document_bytes` here.
 */
async function documentRequest(c: Context<AppEnv>, sealed: SealedConfig): Promise<CreateRequest> {
  const parsed = CreateDocument.safeParse(await readForm(c, { all: true }));
  if (!parsed.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(parsed.error) });
  const { scope, kind, subject, valid_until, document_date, file } = parsed.data;
  if (file.size > sealed.max_document_bytes) throw new ApiError(413, "payload-too-large");
  const mediaType = MediaType.safeParse(file.type);
  if (!mediaType.success) throw new ApiError(400, "sealed-media-type");
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { scope, kind, subject, content: { form: "document", mediaType: mediaType.data, bytes }, validUntil: valid_until, documentDate: document_date };
}

/**
 * Checks the grant and the scope's sealed state, then prepares and commits the seal through the scope's queue. Every
 * refusal is logged without a ref; the request's content reaches neither the log nor an answer.
 */
async function seal(c: Context<AppEnv>, deps: RouteDeps, sealed: SealedConfig, request: CreateRequest): Promise<Response> {
  const caller = callerOf(c);
  const access = checkAccess(caller, { operation: "seal", scopes: [request.scope], crossScope: false }, deps);
  const db = access.dbs.get(request.scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const scopeTier = Object.hasOwn(sealed.scopes, request.scope) ? sealed.scopes[request.scope]?.tier : undefined;
  if (scopeTier === undefined) throw new ApiError(409, "sealed-scope-off");

  const ctx: SealContext = { scope: request.scope, scopeTier, config: sealed };
  const input: SealInput = {
    kind: request.kind,
    subject: request.subject,
    content: request.content,
    ...(request.validUntil === undefined ? {} : { validUntil: request.validUntil }),
    ...(request.documentDate === undefined ? {} : { documentDate: request.documentDate }),
    origin: caller.grant.kind === "person" ? "person" : "service",
    createdBy: caller.grant.id,
  };
  const canRead = caller.grant.rights.includes("read");
  // A refusal is logged without a ref: the request holds no ref yet, and neither the value nor a name belongs there.
  const refused = (code: SealCode, at: Date): { ok: false; code: SealCode } => {
    const answered = canRead || !HIDDEN_WITHOUT_READ.has(code) ? code : "sealed-subject-unknown";
    logAccess([db], { caller, operation: "seal", outcome: STATUS[answered], crossScope: false, refs: [], at });
    return { ok: false, code: answered };
  };
  const outcome = await sealSerialized(request.scope, async () => {
    const prepared = await prepareSeal(db, ctx, input, { encrypt: deps.sealEncrypt });
    if (!prepared.ok) return db.transaction(() => refused(prepared.code, deps.now()))();
    const at = deps.now();
    return db.transaction(() => {
      const committed = commitSeal(db, ctx, prepared.prepared, at);
      if (!committed.ok) return refused(committed.code, at);
      logAccess([db], { caller, operation: "seal", outcome: 201, crossScope: false, refs: [committed.sealed.ref.slice("groundnote:".length)], at });
      const meta = sealedMeta(db, request.scope, committed.sealed.entryId, 1);
      if (meta === undefined) throw new Error("sealed version without meta after its commit");
      return { ok: true as const, meta };
    })();
  });
  if (!outcome.ok) throw new ApiError(STATUS[outcome.code], outcome.code);
  deps.scopes.recordWrite(request.scope);
  return c.json(outcome.meta, 201);
}

/**
 * `POST /v1/sealed` (architecture.md §16.10, §16.13 3b, 3d; api, right `sealed-write`): a value as JSON or a document as
 * multipart, sealed to the sealing head of its chain, answered 201 with `SealedMeta`. Off without the `sealed` block, before
 * any body is read; the grant's scope is checked before the scope's sealed state. No answer and no log line holds the
 * content, and the bytes of a document are zeroed once the seal is done.
 */
export function registerSealedRoutes(app: App, deps: RouteDeps): void {
  app.post("/v1/sealed", async (c) => {
    const sealed = deps.config.sealed;
    if (sealed === undefined) throw new ApiError(409, "sealed-off");
    const request = isMultipart(c.req.header("content-type")) ? await documentRequest(c, sealed) : await valueRequest(c);
    try {
      return await seal(c, deps, sealed, request);
    } finally {
      if (request.content.form === "document") request.content.bytes.fill(0);
    }
  });
}
