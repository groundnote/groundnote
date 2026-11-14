import type { Context } from "hono";
import { parseBody, type BodyData } from "hono/utils/body";
import { z } from "zod";
import { authorizeScopes, checkAccess, logAccess, type Caller } from "../../auth/scope-check.js";
import { isSealedScope, type SealedConfig } from "../../config/sealed.js";
import { ScopeName } from "../../config/scope-name.js";
import { Day } from "../../domain/schemas.js";
import type { Db } from "../../db/connection.js";
import { agePayloadLength } from "../../sealed/blob-structure.js";
import { SpawnBudget } from "../../sealed/channel.js";
import { DOCUMENT_BUCKET, MediaType } from "../../sealed/envelope.js";
import { sealedDatesView, sealedMeta } from "../../sealed/meta.js";
import { SEALED_REF } from "../../sealed/ref.js";
import { verifySshSignature } from "../../sealed/ssh-signature.js";
import { N, SealedKind, SealedVersionRef, SignedText, Sid, Subject } from "../../sealed/statements.js";
import { bindDates, commitSeal, nextSealed, prepareClientSeal, prepareSeal, sealSerialized, type ClientSealInput, type Prepared, type SealCode, type SealContext, type SealInput } from "../../sealed/store.js";
import { BODY_LIMIT, callerOf, type App, type AppEnv, type RouteDeps, type SealedDatesGate } from "../app.js";
import { BodyReads } from "../body-reads.js";
import { ApiError } from "../errors.js";
import { bytesToReserve, readWithin } from "../event-reads.js";

export const SEALED_PATH = "/v1/sealed";
/** What a multipart document may add to `max_document_bytes`: boundaries, part headers and the other fields (16.13 3d). */
export const MULTIPART_OVERHEAD = 16 * 1024;
/** The time a body has to arrive; 20 MiB in it needs about 1.9 Mbit/s (16.13 3d, S2). */
export const BODY_READ_TIMEOUT_MS = 90_000;
/** Bodies at the full per-grant budget the instance reads and seals at once; each grant one (16.13 3d, S2). */
export const DOCUMENTS_PER_INSTANCE = 2;
/** Room for the age header of a client blob: about a hundred stanzas (16.13 3e). */
export const AGE_HEADER_ALLOWANCE = 16 * 1024;
/** `ssh-keygen -Y verify` answers in milliseconds and is cut at 10 s; a place frees within that (16.14 4e-1b). */
export const DATES_RETRY_AFTER_S = 10;

/**
 * The largest age file a client sends for a document of `maxDocument` bytes (16.13 3e): its base64 in the envelope, the
 * other fields of the envelope (well under one bucket), padded to the bucket, as age payload, and the header allowance.
 */
export function clientBlobLimit(maxDocument: number): number {
  const plain = Math.ceil((4 * Math.ceil(maxDocument / 3) + DOCUMENT_BUCKET) / DOCUMENT_BUCKET) * DOCUMENT_BUCKET;
  return AGE_HEADER_ALLOWANCE + agePayloadLength(plain);
}

/** The body is `multipart/form-data`, by the media type of its `content-type` alone. */
function isMultipart(contentType: string): boolean {
  return contentType.split(";")[0]?.trim().toLowerCase() === "multipart/form-data";
}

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

/** A blob the client sealed (16.13 3e) as JSON; the media type is checked on its own, as on the multipart path. */
const ClientJson = z
  .object({
    scope: ScopeName, kind: SealedKind, subject: Subject, sid: Sid, epoch: N, form: z.enum(["value", "document"]), media_type: z.string().optional(),
    blob: z.base64().min(1), valid_until: Day.optional(), document_date: Day.optional(), dates_statement: SignedText.optional(), dates_signature: SignedText.optional(),
  })
  .strict();

/**
 * The armored signature as a multipart text field: `multipart/form-data` turns every line break of a text field into
 * CR LF (HTML form encoding), so the armor's own LF lines are taken back; the armor holds base64 and markers only.
 */
const MultipartSignature = SignedText.transform((text) => text.replaceAll("\r\n", "\n"));

/** A client's document blob as multipart: the age file in exactly one part named `blob`, the epoch as a decimal. */
const ClientDocument = z
  .object({
    scope: ScopeName, kind: SealedKind, subject: SubjectField, sid: Sid, epoch: z.string().regex(/^[1-9]\d{0,8}$/).transform(Number), form: z.literal("document"),
    media_type: z.string(), valid_until: Day.optional(), document_date: Day.optional(), dates_statement: SignedText.optional(), dates_signature: MultipartSignature.optional(),
    blob: z.file().min(1),
  })
  .strict();

/** What both forms of a host-sealed request hand to the store. */
interface HostRequest {
  origin: "host";
  scope: string;
  kind: string;
  subject: Subject;
  content: SealInput["content"];
  validUntil: string | undefined;
  documentDate: string | undefined;
}

/** A blob the client sealed: the host checks it against the head and the next sid, never sees its envelope. */
interface ClientRequest {
  origin: "client";
  scope: string;
  input: Omit<ClientSealInput, "createdBy">;
}

type CreateRequest = HostRequest | ClientRequest;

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
  "sealed-epoch-not-head": 409,
  "sealed-blob-padding": 400,
  "sealed-blob-header": 400,
  "sealed-blob-stanza-type": 400,
  "sealed-blob-stanza-shape": 400,
  "sealed-blob-stanza-count": 400,
  "sealed-blob-recipient-types": 400,
  "sealed-blob-unknown-tag": 400,
  "sealed-blob-tag-twice": 400,
  "sealed-dates-unsigned": 400,
  "sealed-dates-mismatch": 400,
  "sealed-dates-epoch": 409,
  "sealed-statement-not-canonical": 400,
  "sealed-statement-invalid": 400,
  "sealed-statement-future": 400,
  "sealed-not-a-signer": 400,
  "sealed-signature-invalid": 400,
  "sealed-signature-malformed": 400,
};

/**
 * What tells a grant without `read` that an entity exists, which type it has, or that it is archived or redacted
 * (security review of 3b, S2): such a grant gets `404 sealed-subject-unknown` for each of them.
 */
const HIDDEN_WITHOUT_READ: ReadonlySet<SealCode> = new Set<SealCode>(["sealed-subject-type", "sealed-subject-archived", "redacted"]);

/** Path and code of each issue, never its `input` or a message that could quote the value. */
export function issuesOf(error: z.ZodError): { path: (string | number)[]; code: string }[] {
  return error.issues.map((issue) => ({ path: issue.path.filter((key) => typeof key !== "symbol"), code: issue.code }));
}

/**
 * The signed days beside a client's blob (16.14 4e-1b): statement and signature together, a statement only with a day,
 * and a day only with a statement (`sealed-dates-unsigned`), so no day of a client seal is the host's word.
 */
function datesOf(fields: Pick<z.infer<typeof ClientJson>, "valid_until" | "document_date" | "dates_statement" | "dates_signature">): { statement: string; signature: string } | undefined {
  const { valid_until, document_date, dates_statement, dates_signature } = fields;
  const dated = valid_until !== undefined || document_date !== undefined;
  const wrong = dates_statement === undefined ? (dates_signature === undefined ? undefined : "dates_statement") : dates_signature === undefined ? "dates_signature" : dated ? undefined : "dates_statement";
  if (wrong !== undefined) throw new ApiError(400, "validation-failed", { issues: [{ path: [wrong], code: "custom" }] });
  if (dates_statement === undefined || dates_signature === undefined) {
    if (dated) throw new ApiError(400, "sealed-dates-unsigned");
    return undefined;
  }
  return { statement: dates_statement, signature: dates_signature };
}

/** The client's fields as `ClientSealInput`: a media type with a document only, a document date only with a document. */
function clientRequest(fields: Omit<z.infer<typeof ClientJson>, "blob">, blob: Buffer): ClientRequest {
  const { scope, kind, subject, sid, epoch, form, media_type, valid_until, document_date } = fields;
  const wrong = (form === "document") !== (media_type !== undefined) ? "media_type" : form === "value" && document_date !== undefined ? "document_date" : undefined;
  if (wrong !== undefined) throw new ApiError(400, "validation-failed", { issues: [{ path: [wrong], code: "custom" }] });
  const signed = datesOf(fields);
  let mediaType: string | null = null;
  if (media_type !== undefined) {
    const checked = MediaType.safeParse(media_type);
    if (!checked.success) throw new ApiError(400, "sealed-media-type");
    mediaType = checked.data;
  }
  const dates = { ...(valid_until === undefined ? {} : { validUntil: valid_until }), ...(document_date === undefined ? {} : { documentDate: document_date }) };
  return { origin: "client", scope, input: { kind, subject, form, mediaType, sid, epoch, blob, ...dates, ...(signed === undefined ? {} : { dates: signed }) } };
}

function valueRequest(raw: Buffer): CreateRequest {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, "validation-failed", { message: "body is not valid JSON" });
    throw error;
  }
  if (body !== null && typeof body === "object" && Object.hasOwn(body, "blob")) {
    const client = ClientJson.safeParse(body);
    if (!client.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(client.error) });
    const { blob, ...fields } = client.data;
    return clientRequest(fields, Buffer.from(blob, "base64"));
  }
  const parsed = CreateValue.safeParse(body);
  if (!parsed.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(parsed.error) });
  const { scope, kind, subject, value, valid_until } = parsed.data;
  return { origin: "host", scope, kind, subject, content: { form: "value", value }, validUntil: valid_until, documentDate: undefined };
}

/**
 * The parts of a form, a name given twice as a list, so the strict schema refuses it. Parsed by Hono's `parseBody` on a
 * request over the route's own buffer, so no `bodyCache` of the route's request holds the plaintext.
 */
async function formOf(raw: Buffer, contentType: string): Promise<BodyData<{ all: true }>> {
  try {
    return await parseBody(new Request("http://localhost/", { method: "POST", headers: { "content-type": contentType }, body: raw }), { all: true });
  } catch (error) {
    // The Fetch standard rejects `formData()` with a `TypeError` exactly for a body its content type cannot parse.
    if (error instanceof TypeError) throw new ApiError(400, "validation-failed", { message: "body is not a valid form" });
    throw error;
  }
}

/**
 * The multipart of a document, parsed in memory from the body the route has read within its limit. That limit leaves
 * room for the other fields, so the file itself is held to `max_document_bytes` here.
 */
async function documentRequest(raw: Buffer, contentType: string, sealed: SealedConfig): Promise<CreateRequest> {
  const form = await formOf(raw, contentType);
  if (Object.hasOwn(form, "blob")) {
    const client = ClientDocument.safeParse(form);
    if (!client.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(client.error) });
    const { blob, ...fields } = client.data;
    if (blob.size > clientBlobLimit(sealed.max_document_bytes)) throw new ApiError(413, "payload-too-large");
    return clientRequest(fields, Buffer.from(await blob.arrayBuffer()));
  }
  const parsed = CreateDocument.safeParse(form);
  if (!parsed.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(parsed.error) });
  const { scope, kind, subject, valid_until, document_date, file } = parsed.data;
  if (file.size > sealed.max_document_bytes) throw new ApiError(413, "payload-too-large");
  const mediaType = MediaType.safeParse(file.type);
  if (!mediaType.success) throw new ApiError(400, "sealed-media-type");
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { origin: "host", scope, kind, subject, content: { form: "document", mediaType: mediaType.data, bytes }, validUntil: valid_until, documentDate: document_date };
}

/**
 * Checks the grant and the scope's sealed state, then prepares and commits the seal through the scope's queue. Every
 * refusal is logged without a ref; the request's content reaches neither the log nor an answer.
 */
/**
 * A client's seal: every cheap check, then, for signed days only, the signature within the spawn budget (16.14 4e-1b,
 * one place per grant, `CHANNEL_SPAWN_LIMIT` per instance); without a place `503 sealed-busy`, logged with outcome 503, nothing written.
 */
async function prepareClient(db: Db, ctx: SealContext, deps: RouteDeps, gate: SealedDatesGate, request: ClientRequest, caller: Caller): Promise<{ ok: true; prepared: Prepared } | { ok: false; code: SealCode }> {
  const grant = caller.grant.id;
  const prepared = prepareClientSeal(db, ctx, { ...request.input, createdBy: grant }, { instance: deps.config.instance, now: deps.now() });
  if (!prepared.ok || prepared.prepared.dates === null) return prepared;
  const keygen = deps.sshKeygen;
  if (keygen === null) throw new Error("sealed: signed days without a checked ssh-keygen");
  const release = gate.budget.acquire(grant);
  if (release === null) {
    // Logged like every other refusal of the route, without a ref; nothing was written.
    db.transaction(() => {
      logAccess([db], { caller, operation: "seal", outcome: 503, crossScope: false, refs: [], at: deps.now() });
    })();
    throw sealedBusy("Other signed days are being checked.", DATES_RETRY_AFTER_S);
  }
  try {
    return await bindDates(prepared.prepared, (input) => gate.verify({ keygen, ...input }));
  } finally {
    release();
  }
}

async function seal(c: Context<AppEnv>, deps: RouteDeps, sealed: SealedConfig, gate: SealedDatesGate, request: CreateRequest): Promise<Response> {
  const caller = callerOf(c);
  const access = checkAccess(caller, { operation: "seal", scopes: [request.scope], crossScope: false }, deps);
  const db = access.dbs.get(request.scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const scopeTier = Object.hasOwn(sealed.scopes, request.scope) ? sealed.scopes[request.scope]?.tier : undefined;
  if (scopeTier === undefined) throw new ApiError(409, "sealed-scope-off");

  const ctx: SealContext = { scope: request.scope, scopeTier, config: sealed };
  const prepare = (): Promise<{ ok: true; prepared: Prepared } | { ok: false; code: SealCode }> => {
    if (request.origin === "client") return prepareClient(db, ctx, deps, gate, request, caller);
    const input: SealInput = {
      kind: request.kind,
      subject: request.subject,
      content: request.content,
      ...(request.validUntil === undefined ? {} : { validUntil: request.validUntil }),
      ...(request.documentDate === undefined ? {} : { documentDate: request.documentDate }),
      origin: caller.grant.kind,
      createdBy: caller.grant.id,
    };
    return prepareSeal(db, ctx, input, { encrypt: deps.sealEncrypt });
  };
  const canRead = caller.grant.rights.includes("read");
  // A refusal is logged without a ref: the request holds no ref yet, and neither the value nor a name belongs there.
  const refused = (code: SealCode, at: Date): { ok: false; code: SealCode } => {
    const answered = canRead || !HIDDEN_WITHOUT_READ.has(code) ? code : "sealed-subject-unknown";
    logAccess([db], { caller, operation: "seal", outcome: STATUS[answered], crossScope: false, refs: [], at });
    return { ok: false, code: answered };
  };
  const outcome = await sealSerialized(request.scope, async () => {
    const prepared = await prepare();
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

function sealedBusy(message: string, seconds: number): ApiError {
  return new ApiError(503, "sealed-busy", { message: `${message} Try again in ${String(seconds)} s.`, retry_after_s: seconds }, { "retry-after": String(seconds) });
}

/**
 * Whether this caller's body gets the document limit and a place in the budget, decided before a byte is read: only a
 * multipart from a grant with `sealed-write` (checked before) and at least one scope under `sealed.scopes`; JSON,
 * another type or none get 256 KiB.
 */
function documentLimitApplies(caller: Caller, sealed: SealedConfig, multipart: boolean): boolean {
  return multipart && caller.grant.scopes.some((scope) => isSealedScope(sealed, scope));
}

/**
 * `POST /v1/sealed` (architecture.md §16.10, §16.13 3b, 3d; api, right `sealed-write`): a value as JSON or a document as
 * multipart, sealed to the sealing head of its chain, answered 201 with `SealedMeta`. Before a byte is read: off without
 * the `sealed` block (409), the right for the grant (403), the limit, and for a document a place in the budget (503). The route reads its
 * body itself within the limit and `BODY_READ_TIMEOUT_MS`, zeroes it and the document's bytes once the seal is done, and
 * gives the place back. The grant's scope is checked before the scope's sealed state; no answer and no log line holds the
 * content.
 */
export function registerSealedRoutes(app: App, deps: RouteDeps): void {
  const sealed = deps.config.sealed;
  const gate: SealedDatesGate = deps.sealedDates ?? { budget: new SpawnBudget(), verify: verifySshSignature };
  // One limit for every multipart, decided before a byte is read: the larger of a document and a client's blob of one.
  const documentLimit = sealed === undefined ? MULTIPART_OVERHEAD : clientBlobLimit(sealed.max_document_bytes) + MULTIPART_OVERHEAD;
  const reads = new BodyReads(documentLimit, DOCUMENTS_PER_INSTANCE * documentLimit);
  registerNext(app, deps);
  registerDates(app, deps);
  app.post(SEALED_PATH, async (c) => {
    if (sealed === undefined) throw new ApiError(409, "sealed-off");
    const caller = callerOf(c);
    // Scope-independent: the 403 depends on the grant's rights and the channel alone, never on a scope or an entity.
    authorizeScopes(caller, { operation: "seal", scopes: "grant", crossScope: true }, deps.log);
    const contentType = c.req.header("content-type") ?? "";
    const multipart = isMultipart(contentType);
    const document = documentLimitApplies(caller, sealed, multipart);
    const limit = document ? documentLimit : BODY_LIMIT;
    const reserve = bytesToReserve(c.req.raw, limit);
    // Only a document reserves from the budget; a body of up to 256 KiB runs without it, as on every other route (S5).
    const reservation = document ? reads.admit(caller.grant.id, reserve) : null;
    if (reservation === undefined) throw sealedBusy("Other documents are being sealed.", Math.ceil(BODY_READ_TIMEOUT_MS / 1000));
    let raw: Buffer | undefined;
    let request: CreateRequest | undefined;
    try {
      raw = await readWithin(c.req.raw, limit, BODY_READ_TIMEOUT_MS);
      request = multipart ? await documentRequest(raw, contentType, sealed) : valueRequest(raw);
      return await seal(c, deps, sealed, gate, request);
    } finally {
      raw?.fill(0);
      if (request?.origin === "host" && request.content.form === "document") request.content.bytes.fill(0);
      reservation?.release();
    }
  });
}

const NextQuery = z.object({ kind: SealedKind }).strict();

/**
 * `GET /v1/sealed/:scope/next?kind=` (16.13 3e; api, right `sealed-write`): the next sid and the sealing head of the
 * kind's chain, `{sid, tier, epoch, set_sha256}`, for a client that seals itself. The sid tells a grant with
 * `sealed-write` how many entries the scope holds. Off without the `sealed` block, `sealed-scope-off` outside
 * `sealed.scopes`, after the grant's scope.
 */
function registerNext(app: App, deps: RouteDeps): void {
  app.get(`${SEALED_PATH}/:scope/next`, (c) => {
    const sealed = deps.config.sealed;
    if (sealed === undefined) throw new ApiError(409, "sealed-off");
    const scope = ScopeName.safeParse(c.req.param("scope"));
    const query = NextQuery.safeParse(c.req.query());
    if (!scope.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(scope.error) });
    if (!query.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(query.error) });
    const caller = callerOf(c);
    const access = checkAccess(caller, { operation: "seal", scopes: [scope.data], crossScope: false }, deps);
    const db = access.dbs.get(scope.data);
    if (db === undefined) throw new Error("checked scope has no handle");
    const scopeTier = Object.hasOwn(sealed.scopes, scope.data) ? sealed.scopes[scope.data]?.tier : undefined;
    if (scopeTier === undefined) throw new ApiError(409, "sealed-scope-off");
    const next = nextSealed(db, { scope: scope.data, scopeTier, config: sealed }, query.data.kind);
    // As the POST logs: the outcome without a ref, since the answer names none and holds no value.
    logAccess([db], { caller, operation: "seal", outcome: next.ok ? 200 : STATUS[next.code], crossScope: false, refs: [], at: deps.now() });
    if (!next.ok) throw new ApiError(STATUS[next.code], next.code);
    return c.json({ sid: next.sid, tier: next.tier, epoch: next.epoch, set_sha256: next.sha256 });
  });
}

/** The ref asked, given exactly once with its version; anything else is `ref-invalid`. */
function versionRef(c: Context<AppEnv>): { ref: string; scope: string; sid: string; n: number } {
  const keys = Object.keys(c.req.queries());
  const given = c.req.queries("ref") ?? [];
  const ref = SealedVersionRef.safeParse(given.length === 1 && keys.length === 1 ? given[0] : undefined);
  const match = ref.success ? SEALED_REF.exec(ref.data) : null;
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) throw new ApiError(400, "ref-invalid");
  return { ref: match[0], scope: match[1], sid: match[2], n: Number(match[3]) };
}

/**
 * `GET /v1/sealed/dates?ref=` (architecture.md §16.10, §16.14 4e-4; api, right `read`): the two days of one version with
 * `origin`, the blob of generation 1 and the stored `SealedDates` or null, for `groundnote sealed dates`, which checks
 * them against its own pin. In the order of `GET /v1/sealed/operations/:op` (4b): `sealed-off`, the right before the
 * query is read, the ref, the grant's scope and `scope-locked`, `sealed-scope-off`, only then existence. No spawn; the
 * access line carries the outcome and no ref.
 */
function registerDates(app: App, deps: RouteDeps): void {
  app.get(`${SEALED_PATH}/dates`, (c) => {
    const sealed = deps.config.sealed;
    if (sealed === undefined) throw new ApiError(409, "sealed-off");
    const caller = callerOf(c);
    authorizeScopes(caller, { operation: "read_sealed_dates", scopes: "grant", crossScope: true }, deps.log);
    const { ref, scope, sid, n } = versionRef(c);
    const access = checkAccess(caller, { operation: "read_sealed_dates", scopes: [scope], crossScope: false }, deps);
    const db = access.dbs.get(scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    if (!Object.hasOwn(sealed.scopes, scope)) throw new ApiError(409, "sealed-scope-off");
    const view = sealedDatesView(db, scope, sid, n);
    logAccess([db], { caller, operation: "read_sealed_dates", outcome: typeof view === "string" ? 404 : 200, crossScope: false, refs: [], at: deps.now() });
    if (typeof view === "string") throw new ApiError(404, view);
    if (view.ref !== ref) throw new Error("sealed: the dates view names another ref than the one asked");
    return c.json(view);
  });
}
