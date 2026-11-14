import { createHash } from "node:crypto";
import { z } from "zod";
import type { SealedConfig } from "../config/sealed.js";
import { ScopeName } from "../config/scope-name.js";
import { Day } from "../domain/schemas.js";
import type { Db } from "../db/connection.js";
import { confirmedName } from "../graph/confirmed-name.js";
import { agePlaintextLength, checkBlobStructure, type BlobStructureCode } from "./blob-structure.js";
import { blobTierAllowed, chainFor, encryptionRecipients, parseSignedStatement, type Failure, type PinnedChains, type PinnedEpoch, type Tier } from "./chain.js";
import { countingStrictEpoch, sealingHead } from "./chain-store.js";
import { blobStrictEpoch, DATES_NAMESPACE, datesEpochCovers, datesMatch } from "./dates.js";
import { DOCUMENT_BUCKET, sealEnvelope, VALUE_BUCKET, type EnvelopeContent } from "./envelope.js";
import { notInFuture } from "./operation.js";
import { sealedRef } from "./ref.js";
import type { SshSignatureCode, SshSignatureResult } from "./ssh-signature.js";
import { SealedKind, Subject, type RecipientSet, type SshFingerprint, type SshPublicKey } from "./statements.js";
import { versionsOfEntity } from "./subjects.js";

/**
 * The only writer of `sealed_entry`, `sealed_version`, `sealed_version_subject` and generation 1 of `sealed_blob`
 * (architecture.md §16.2, §16.4, §16.13 3b). A value is sealed only to `encryptionRecipients` of the sealing head of its
 * chain (`max(scope tier, kind min_tier)`); a chain without one seals nothing. `prepareSeal` builds the envelope and the
 * age file outside a transaction, `commitSeal` reads head and seq again inside the caller's and refuses when either moved:
 * a fail-closed exception, never a retry. The encryption comes in as `deps.encrypt`, so no file here imports `src/keys`
 * (D422). No hash over the value is computed: `blob_sha256` covers the age file only.
 */

export type SealCode =
  | "sealed-kind-unknown"
  | "sealed-form-mismatch"
  | "sealed-valid-until-not-allowed"
  | "sealed-subject-type"
  | "sealed-subject-unresolved"
  | "sealed-subject-unknown"
  | "sealed-subject-archived"
  | "redacted"
  | "sealed-no-sealing-head"
  | "sealed-kind-floor"
  | "sealed-head-moved"
  | "sealed-entry-moved"
  | "sealed-epoch-not-head"
  | "sealed-blob-padding"
  | "sealed-dates-unsigned"
  | "sealed-dates-mismatch"
  | "sealed-dates-epoch"
  | "sealed-statement-not-canonical"
  | "sealed-statement-invalid"
  | "sealed-statement-future"
  | SshSignatureCode
  | BlobStructureCode;

export type Origin = "person" | "agent" | "service" | "client";

/** A value sealed on the host, as `POST /v1/sealed` and `sealed_create` take it: one schema for route and tool (16.15 5d). */
export const SealValueRequest = z
  .object({ scope: ScopeName, kind: SealedKind, subject: Subject, value: z.string().min(1).max(512), valid_until: Day.optional() })
  .strict();

export interface SealInput {
  kind: string;
  subject: Subject;
  content: { form: "value"; value: string } | { form: "document"; mediaType: string; bytes: Uint8Array };
  validUntil?: string;
  documentDate?: string;
  origin: Origin;
  createdBy: string;
}

export interface SealContext {
  scope: string;
  /** The tier of the scope under `sealed.scopes`. */
  scopeTier: Tier;
  config: Pick<SealedConfig, "kinds" | "subject_types">;
}

export interface SealDeps {
  /** `encryptToRecipients` of `src/keys/age.ts`, passed by the composition root. */
  encrypt: (content: Uint8Array, recipients: readonly string[]) => Promise<Uint8Array>;
}

export interface Prepared {
  readonly scope: string;
  readonly seq: number;
  readonly sid: string;
  readonly tier: Tier;
  readonly epoch: number;
  readonly headSha256: string;
  readonly kind: string;
  readonly form: "value" | "document";
  readonly subject: Subject;
  readonly mediaType: string | null;
  readonly validUntil: string | null;
  readonly documentDate: string | null;
  readonly sizeBucket: number;
  readonly blob: Buffer;
  readonly blobSha256: string;
  readonly origin: Origin;
  readonly createdBy: string;
  /** A client's signed days (16.14 4e-1b); null for every other seal and for an undated one. */
  readonly dates: PreparedDates | null;
}

/**
 * The checked text of a `SealedDates`, its signature, the strict epoch it names and that epoch's signer keys; `signer`
 * stays null until `bindDates` checked the signature, and `commitSeal` refuses to write it before.
 */
export interface PreparedDates {
  readonly text: string;
  readonly signature: string;
  readonly strictEpoch: number;
  readonly signers: readonly SshPublicKey[];
  readonly signer: SshFingerprint | null;
}

export interface Sealed {
  entryId: string;
  sid: string;
  n: 1;
  ref: string;
}

type Result<T> = ({ ok: true } & T) | Failure<SealCode>;

const ENTITY_SUBJECT = /^entity\/([a-z][a-z0-9-]{1,39}-e\d{4,})$/;
const queues = new Map<string, Promise<unknown>>();

function failure(code: SealCode): Failure<SealCode> {
  return { ok: false, code };
}

const sidOf = (seq: number): string => `s${String(seq).padStart(4, "0")}`;
const nextSeq = (db: Db): number => 1 + (db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM sealed_entry").get() as { seq: number }).seq;

/** The subject's entity, checked as of now: same scope, a configured type, neither archived nor redacted. */
function checkEntity(db: Db, ctx: SealContext, ref: string): Result<{ id: string; name: string }> {
  const id = ENTITY_SUBJECT.exec(ref)?.[1];
  if (!id?.startsWith(`${ctx.scope}-e`)) return failure("sealed-subject-unknown");
  const row = db.prepare("SELECT type, name, status FROM entity_current WHERE id = ?").get(id) as { type: string; name: string; status: string } | undefined;
  if (row === undefined) return failure("sealed-subject-unknown");
  if (db.prepare("SELECT 1 AS hit FROM redaction WHERE target = ?").get(ref) !== undefined) return failure("redacted");
  if (!ctx.config.subject_types.includes(row.type)) return failure("sealed-subject-type");
  if (row.status === "archived") return failure("sealed-subject-archived");
  return { ok: true, id, name: row.name };
}

function checkSubject(db: Db, ctx: SealContext, subject: Subject): Result<object> {
  if (subject.type === "unresolved") return failure("sealed-subject-unresolved");
  if (subject.type === "external") return { ok: true };
  return checkEntity(db, ctx, subject.ref);
}

/** The holder's own floor check, done by the writer too: a kind the pinned strict head floors never goes to standard. */
function floored(heads: PinnedChains, tier: Tier, kind: string): boolean {
  return heads.strict !== undefined && !blobTierAllowed(heads.strict.set, kind, tier).ok;
}

function envelopeOf(input: SealInput, scope: string, sid: string): EnvelopeContent {
  const common = { v: 1 as const, scope, sid, version: 1, kind: input.kind, subject: input.subject };
  if (input.content.form === "value") return { ...common, form: "value", value: input.content.value };
  return { ...common, form: "document", media_type: input.content.mediaType, content_b64: Buffer.from(input.content.bytes).toString("base64") };
}

type KindConfig = SealContext["config"]["kinds"][string];

function kindOf(ctx: SealContext, key: string): KindConfig | undefined {
  return Object.hasOwn(ctx.config.kinds, key) ? ctx.config.kinds[key] : undefined;
}

/** The chain of `kind` and its sealing head; refused without one and when the pinned strict head floors the kind. */
function headFor(db: Db, ctx: SealContext, key: string, kind: KindConfig): Result<{ tier: Tier; head: PinnedEpoch }> {
  const tier = chainFor(ctx.scopeTier, kind.min_tier);
  const heads = sealingHead(db);
  const head = heads[tier];
  if (head === undefined) return failure("sealed-no-sealing-head");
  if (floored(heads, tier, key)) return failure("sealed-kind-floor");
  return { ok: true, tier, head };
}

/** Kind, form, `valid_until` and subject as of now, then the chain's sealing head. */
function checkRequest(db: Db, ctx: SealContext, input: { kind: string; form: "value" | "document"; validUntil?: string; subject: Subject }): Result<{ tier: Tier; head: PinnedEpoch }> {
  const kind = kindOf(ctx, input.kind);
  if (kind === undefined) return failure("sealed-kind-unknown");
  if (kind.form !== input.form) return failure("sealed-form-mismatch");
  if (input.validUntil !== undefined && kind.valid_until !== true) return failure("sealed-valid-until-not-allowed");
  const subject = checkSubject(db, ctx, input.subject);
  if (!subject.ok) return subject;
  return headFor(db, ctx, input.kind, kind);
}

/** What a client seals to (16.13 3e, `GET /v1/sealed/:scope/next`): the next sid and the sealing head of the kind's chain. */
export function nextSealed(db: Db, ctx: SealContext, key: string): Result<{ sid: string; tier: Tier; epoch: number; sha256: string }> {
  const kind = kindOf(ctx, key);
  if (kind === undefined) return failure("sealed-kind-unknown");
  const target = headFor(db, ctx, key, kind);
  if (!target.ok) return target;
  return { ok: true, sid: sidOf(nextSeq(db)), tier: target.tier, epoch: target.head.set.epoch, sha256: target.head.sha256 };
}

/** A blob the client sealed itself (16.13 3e): the host sees its header and its length, never the envelope. */
export interface ClientSealInput {
  kind: string;
  subject: Subject;
  form: "value" | "document";
  mediaType: string | null;
  sid: string;
  epoch: number;
  blob: Buffer;
  validUntil?: string;
  documentDate?: string;
  /** A signer's `SealedDates` as signed text and its signature; the route sends one exactly when a day is given. */
  dates?: { statement: string; signature: string };
  createdBy: string;
}

/** What the date checks read besides the request: the instance the statement must name and the clock for its `at`. */
export interface DatesContext {
  instance: string;
  now: Date;
}

/**
 * Every check of a client's `SealedDates` that needs no process (16.14 4e-1b): canonical bytes, the version, blob and
 * days of this request (`sealed-dates-mismatch`), `at` by `notInFuture`, `strict_epoch` a stored strict epoch no rebase
 * voided (`sealed-dates-epoch`) and not below the blob's (S5, `sealed-dates-mismatch`). The signature comes after.
 */
function checkDates(db: Db, ctx: SealContext, env: DatesContext, signed: { statement: string; signature: string }, version: { sid: string; blobSha256: string; validUntil: string | null; documentDate: string | null; set: RecipientSet }): Result<{ dates: PreparedDates }> {
  const parsed = parseSignedStatement(DATES_NAMESPACE, Buffer.from(signed.statement, "utf8"));
  if (!parsed.ok) return failure(parsed.code);
  const statement = parsed.statement;
  if (!datesMatch(statement, { instance: env.instance, scope: ctx.scope, sid: version.sid, n: 1, blobSha256: version.blobSha256, validUntil: version.validUntil, documentDate: version.documentDate })) {
    return failure("sealed-dates-mismatch");
  }
  const future = notInFuture(statement.at, env.now);
  if (!future.ok) return failure(future.code);
  const strict = countingStrictEpoch(db, statement.strict_epoch);
  if (strict === undefined) return failure("sealed-dates-epoch");
  if (!datesEpochCovers(statement, blobStrictEpoch(version.set))) return failure("sealed-dates-mismatch");
  return { ok: true, dates: { text: parsed.text, signature: signed.signature, strictEpoch: statement.strict_epoch, signers: strict.signers.map((signer) => signer.key), signer: null } };
}

/**
 * Outside a transaction, like `prepareSeal`, for a blob sealed by the client: the request against the config and the
 * subject, `sid` the next one, `epoch` the sealing head, the age header against the head's set and the plaintext length
 * from the payload a multiple of the form's bucket, then the cheap checks of signed days. Whether the envelope inside
 * names this scope, sid, kind and subject only a holder can check (`envelope-mismatch`, PR 4).
 */
export function prepareClientSeal(db: Db, ctx: SealContext, input: ClientSealInput, env: DatesContext): Result<{ prepared: Prepared }> {
  const target = checkRequest(db, ctx, input);
  if (!target.ok) return target;
  const { tier, head } = target;
  const seq = nextSeq(db);
  if (input.sid !== sidOf(seq)) return failure("sealed-entry-moved");
  if (input.epoch !== head.set.epoch) return failure("sealed-epoch-not-head");
  const structure = checkBlobStructure(input.blob, head.set);
  if (!structure.ok) return failure(structure.code);
  const bucket = input.form === "value" ? VALUE_BUCKET : DOCUMENT_BUCKET;
  const plain = agePlaintextLength(structure.structure.payload);
  if (plain === undefined || plain % bucket !== 0) return failure("sealed-blob-padding");
  const blobSha256 = createHash("sha256").update(input.blob).digest("hex");
  const validUntil = input.validUntil ?? null;
  const documentDate = input.documentDate ?? null;
  // A day of a client seal is never the host's word (16.14 4e-1b): the store holds the rule, whatever path calls it.
  if ((validUntil !== null || documentDate !== null) && input.dates === undefined) return failure("sealed-dates-unsigned");
  let dates: PreparedDates | null = null;
  if (input.dates !== undefined) {
    const checked = checkDates(db, ctx, env, input.dates, { sid: input.sid, blobSha256, validUntil, documentDate, set: head.set });
    if (!checked.ok) return checked;
    dates = checked.dates;
  }
  return {
    ok: true,
    prepared: {
      scope: ctx.scope, seq, sid: input.sid, tier, epoch: head.set.epoch, headSha256: head.sha256, kind: input.kind, form: input.form,
      subject: input.subject, mediaType: input.mediaType, validUntil, documentDate,
      sizeBucket: plain, blob: input.blob, blobSha256, origin: "client", createdBy: input.createdBy, dates,
    },
  };
}

/** `verifySshSignature` with the host's `ssh-keygen` already bound; the route passes it, a test may count it. */
export type DatesVerify = (input: { namespace: typeof DATES_NAMESPACE; message: Uint8Array; signature: string; signers: readonly SshPublicKey[] }) => Promise<SshSignatureResult>;

/**
 * The signature of a prepared `SealedDates` by a signer of the strict epoch it names; the only step of a client seal that
 * spawns `ssh-keygen`, so the caller runs it after `prepareClientSeal` and within its spawn budget. A seal without days
 * passes unchanged.
 */
export async function bindDates(prepared: Prepared, verify: DatesVerify): Promise<Result<{ prepared: Prepared }>> {
  const dates = prepared.dates;
  if (dates === null) return { ok: true, prepared };
  const verified = await verify({ namespace: DATES_NAMESPACE, message: Buffer.from(dates.text, "utf8"), signature: dates.signature, signers: dates.signers });
  if (!verified.ok) return failure(verified.code);
  return { ok: true, prepared: { ...prepared, dates: { ...dates, signer: verified.fingerprint } } };
}

/** Outside a transaction: checks kind, form and subject, picks the chain's sealing head and seals the envelope to it. */
export async function prepareSeal(db: Db, ctx: SealContext, input: SealInput, deps: SealDeps): Promise<Result<{ prepared: Prepared }>> {
  const target = checkRequest(db, ctx, { kind: input.kind, form: input.content.form, subject: input.subject, ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }) });
  if (!target.ok) return target;
  const { tier, head } = target;

  const seq = nextSeq(db);
  const sid = sidOf(seq);
  const plain = sealEnvelope(envelopeOf(input, ctx.scope, sid));
  const sizeBucket = plain.length;
  let blob: Buffer;
  try {
    blob = Buffer.from(await deps.encrypt(plain, encryptionRecipients(head)));
  } finally {
    plain.fill(0);
  }
  // The writer's own file must pass the check every holder makes; anything else is a bug of the encryption.
  if (!checkBlobStructure(blob, head.set).ok) throw new Error("sealed-blob-structure: the age file does not match the sealing head");
  return {
    ok: true,
    prepared: {
      scope: ctx.scope, seq, sid, tier, epoch: head.set.epoch, headSha256: head.sha256, kind: input.kind, form: input.content.form,
      subject: input.subject, mediaType: input.content.form === "document" ? input.content.mediaType : null,
      validUntil: input.validUntil ?? null, documentDate: input.documentDate ?? null, sizeBucket, blob,
      blobSha256: createHash("sha256").update(blob).digest("hex"), origin: input.origin, createdBy: input.createdBy, dates: null,
    },
  };
}

/** The values of subject row 1, read in the commit's transaction. */
function subjectRow(db: Db, ctx: SealContext, subject: Subject): Result<{ ref: string | null; label: string | null }> {
  if (subject.type === "unresolved") return failure("sealed-subject-unresolved");
  if (subject.type === "external") return { ok: true, ref: `${subject.system}:${subject.key}`, label: null };
  const entity = checkEntity(db, ctx, subject.ref);
  if (!entity.ok) return entity;
  // Row seq 1 takes the confirmed name; without one the current name, whose version stays locked until a person confirms it.
  return { ok: true, ref: subject.ref, label: confirmedName(db, entity.id)?.name ?? entity.name };
}

/**
 * Synchronous, inside the caller's transaction: reads the sealing heads, the kind floor, the next seq and the subject again
 * and writes entry, version 1, subject row 1, blob generation 1 and the signed days. A moved head or seq refuses without a
 * write, as do a floor pinned and a subject archived or redacted meanwhile, and a strict epoch of the days that a rebase
 * voided while their signature was checked (`sealed-dates-epoch`), as `submitPinConfirm` rereads what it checked against.
 */
export function commitSeal(db: Db, ctx: SealContext, prepared: Prepared, now: Date): Result<{ sealed: Sealed }> {
  const heads = sealingHead(db);
  const head = heads[prepared.tier];
  if (head?.set.epoch !== prepared.epoch || head.sha256 !== prepared.headSha256) return failure("sealed-head-moved");
  // A strict epoch pinned since the prepare may floor the kind; its standard head need not have moved for that.
  if (floored(heads, prepared.tier, prepared.kind)) return failure("sealed-kind-floor");
  if (nextSeq(db) !== prepared.seq) return failure("sealed-entry-moved");
  const { dates } = prepared;
  if (dates !== null) {
    if (dates.signer === null) throw new Error("sealed: signed days reached commitSeal before their signature was checked");
    if (countingStrictEpoch(db, dates.strictEpoch) === undefined || dates.strictEpoch < blobStrictEpoch(head.set)) return failure("sealed-dates-epoch");
  }
  const subject = subjectRow(db, ctx, prepared.subject);
  if (!subject.ok) return subject;
  const at = now.toISOString();
  const entryId = `${prepared.scope}-${prepared.sid}`;
  db.prepare("INSERT INTO sealed_entry (id, seq, kind, form, origin, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    entryId, prepared.seq, prepared.kind, prepared.form, prepared.origin, at, prepared.createdBy,
  );
  db.prepare(
    "INSERT INTO sealed_version (entry_id, n, valid_until, document_date, media_type, size_bucket, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)",
  ).run(entryId, prepared.validUntil, prepared.documentDate, prepared.mediaType, prepared.sizeBucket, at, prepared.createdBy);
  db.prepare("INSERT INTO sealed_version_subject (entry_id, n, seq, subject_type, subject_ref, subject_label, by, at) VALUES (?, 1, 1, ?, ?, ?, ?, ?)").run(
    entryId, prepared.subject.type, subject.ref, subject.label, prepared.createdBy, at,
  );
  db.prepare("INSERT INTO sealed_blob (entry_id, n, gen, tier, epoch, blob, blob_sha256) VALUES (?, 1, 1, ?, ?, ?, ?)").run(
    entryId, prepared.tier, prepared.epoch, prepared.blob, prepared.blobSha256,
  );
  if (dates !== null && dates.signer !== null) {
    db.prepare("INSERT INTO sealed_version_dates (entry_id, n, statement, signature, signer_fingerprint, received_at) VALUES (?, 1, ?, ?, ?, ?)").run(
      entryId, dates.text, dates.signature, dates.signer, at,
    );
  }
  return { ok: true, sealed: { entryId, sid: prepared.sid, n: 1, ref: sealedRef(prepared.scope, prepared.sid, 1) } };
}

/**
 * Prepare and commit one after another per scope (the service is the only writer, section 4), so that a moved head or
 * seq stays an exception and never a race that a retry would cover.
 */
export function sealSerialized<T>(scope: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(scope) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  queues.set(scope, settled);
  void settled.then(() => {
    if (queues.get(scope) === settled) queues.delete(scope);
  });
  return next;
}

/**
 * In a person's single confirm (`review.ts`, same transaction): one row with the confirmed name for every version whose
 * current subject is the entity and whose current label differs (16.4, R3). The unchanged name and a revert append none.
 */
export function appendConfirmedLabel(db: Db, entityId: string, by: string, now: Date): number {
  const name = confirmedName(db, entityId)?.name;
  if (name === undefined) return 0;
  const insert = db.prepare("INSERT INTO sealed_version_subject (entry_id, n, seq, subject_type, subject_ref, subject_label, by, at) VALUES (?, ?, ?, 'entity', ?, ?, ?, ?)");
  let appended = 0;
  for (const row of versionsOfEntity(db, entityId)) {
    if (row.label === name) continue;
    insert.run(row.entryId, row.n, row.seq + 1, row.ref, name, by, now.toISOString());
    appended += 1;
  }
  return appended;
}
