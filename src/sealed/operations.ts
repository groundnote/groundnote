import { randomBytes } from "node:crypto";
import { z } from "zod";
import { PurposeCode, type SealedConfig } from "../config/sealed.js";
import type { Db } from "../db/connection.js";
import { findSecrets } from "../decision/policy/secrets.js";
import { Instant } from "../domain/schemas.js";
import { detectInjectionSignals } from "../security/injection-signals.js";
import type { Failure, SealedContext, SignedBytes } from "./chain.js";
import { canonicalJson, parseSignedStatement, verifyScopeStatement } from "./chain.js";
import { sealingHead } from "./chain-store.js";
import type { OperationCode } from "./operation.js";
import { lastConfirmedVersion } from "./events.js";
import { notInFuture, operationLifetime, verifyOperation } from "./operation.js";
import { SEALED_REF } from "./ref.js";
import type { SealedOperation, SshFingerprint } from "./statements.js";
import { GrantId, SealedRef, Sink } from "./statements.js";
import { labelNamed, currentSubject, sealedSubject, type SubjectRow } from "./subjects.js";

/**
 * Operations on the host (architecture.md §16.8, §16.14 4b, D434): the only writer of `sealed_operation`,
 * `sealed_operation_signature` and `sealed_operation_revoke`. The host drafts an operation from refs and sets kind,
 * subject and labels itself; a signer signs the stored bytes with `groundnote sealed op sign`. Signature and revocation
 * are checked only against the sealing head of the scope's strict chain, never against a chain the caller brings. No
 * function here returns or logs a note, a label or a value: refusals are codes only.
 */

/** What a caller asks for; kind, subject, labels, `op` and `created_at` come from the host (16.8). */
export const DraftRequest = z
  .object({
    purpose: z.object({ code: PurposeCode, note: z.string().max(200) }).strict(),
    refs: z.array(z.object({ ref: SealedRef }).strict()).min(1).max(50),
    requesters: z.array(GrantId).min(1).max(5),
    sinks: z.array(Sink).min(1).max(10),
    max_releases: z.number().int().min(1).max(50),
    not_after: Instant,
  })
  .strict();
export type DraftRequest = z.infer<typeof DraftRequest>;

export interface OperationsContext extends SealedContext {
  config: SealedConfig;
}

export type DraftCode =
  | "sealed-purpose-unknown"
  | "sealed-purpose-not-allowed"
  | "purpose-sensitive"
  | "sealed-operation-ref-scope"
  | "sealed-unknown"
  | "version-unknown"
  | "sealed-pending"
  | "sealed-subject-archived"
  | "sealed-operation-lifetime";

export type SubmitCode =
  | OperationCode
  | "sealed-operation-unknown"
  | "sealed-operation-signed"
  | "sealed-operation-revoke-exists"
  | "sealed-operation-revoke-target"
  | "sealed-no-sealing-head"
  | "sealed-statement-future"
  | "sealed-head-moved"
  | "sealed-operation-lifetime";

const OP_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** `op-` and 12 random characters of `[a-z0-9]`; 252 of 256 byte values map evenly, the rest are drawn again. */
function newOpId(): string {
  let id = "";
  while (id.length < 12) {
    for (const byte of randomBytes(16)) {
      if (byte < 252 && id.length < 12) id += OP_ALPHABET[byte % 36] ?? "";
    }
  }
  return `op-${id}`;
}

function failure<C>(code: C): Failure<C> {
  return { ok: false, code };
}

/** The purpose is configured and allowed in the scope, and its note holds nothing the secret or injection scanner finds. */
function checkPurpose(ctx: OperationsContext, purpose: DraftRequest["purpose"]): DraftCode | null {
  const configured = Object.hasOwn(ctx.config.purposes, purpose.code) ? ctx.config.purposes[purpose.code] : undefined;
  if (configured === undefined) return "sealed-purpose-unknown";
  if (configured.scopes !== undefined && !configured.scopes.includes(ctx.scope)) return "sealed-purpose-not-allowed";
  // 16.8 "note scanned": the sealed detectors join with PR 9; until then the scanners every proposal passes.
  if (findSecrets([purpose.note]).length > 0 || detectInjectionSignals(purpose.note).length > 0) return "purpose-sensitive";
  return null;
}

type RefEntry = SealedOperation["refs"][number];

/** The subject of a row as signed: an external subject's `system:key` split again, as `store.ts` joined it. */
function subjectOf(row: SubjectRow): RefEntry["subject"] {
  if (row.type === "unresolved" || row.ref === null) return { type: "unresolved" };
  if (row.type === "entity") return { type: "entity", ref: row.ref };
  const colon = row.ref.indexOf(":");
  return { type: "external", system: row.ref.slice(0, colon), key: row.ref.slice(colon + 1) };
}

/** One ref as the host signs it: kind and subject from the store, labels from `subjects.ts` (16.8), never from the request. */
function refEntry(db: Db, scope: string, ref: string): { ok: true; entry: RefEntry } | Failure<DraftCode> {
  const match = SEALED_REF.exec(ref);
  if (match?.[1] !== scope || match[2] === undefined) return failure("sealed-operation-ref-scope");
  const entryId = `${scope}-${match[2]}`;
  const entry = db.prepare("SELECT kind FROM sealed_entry WHERE id = ?").get(entryId) as { kind: string } | undefined;
  if (entry === undefined) return failure("sealed-unknown");
  // Without `@n` the last confirmed version (16.6), never a newer pending one; an entry with none is `sealed-pending` (a9).
  const n = match[3] === undefined ? lastConfirmedVersion(db, entryId) : Number(match[3]);
  if (n === null) return failure("sealed-pending");
  const current = currentSubject(db, entryId, n);
  const sealed = sealedSubject(db, entryId, n);
  if (current === undefined || sealed === undefined) return failure("version-unknown");
  const subject = subjectOf(current);
  if (subject.type !== "entity" || current.label === null) return { ok: true, entry: { ref, kind: entry.kind, subject } };
  const entityId = subject.ref.slice("entity/".length);
  // A merge archives the given-up entity (16.4), so one status check refuses both (P12).
  const status = db.prepare("SELECT status FROM entity_current WHERE id = ?").get(entityId) as { status: string } | undefined;
  if (status === undefined || status.status === "archived") return failure("sealed-subject-archived");
  const named = labelNamed(db, entityId, current.label);
  return {
    ok: true,
    entry: {
      ref, kind: entry.kind, subject, subject_label: current.label,
      ...(sealed.label !== null && sealed.label !== current.label ? { sealed_label: sealed.label } : {}),
      ...(named === undefined ? {} : { named }),
    },
  };
}

/**
 * Builds and stores a draft (16.8): purpose, note scan, every ref in the scope with kind, subject and labels from the
 * store, and `not_after` within `release.operation_max_days` of now. The stored text is the canonical statement the
 * signer signs; a draft has no effect until it is signed.
 */
export function draftOperation(db: Db, ctx: OperationsContext, request: DraftRequest, draftedBy: string, now: Date): { ok: true; op: string; text: string; statement: SealedOperation } | Failure<DraftCode> {
  const purpose = checkPurpose(ctx, request.purpose);
  if (purpose !== null) return failure(purpose);
  const refs: RefEntry[] = [];
  for (const { ref } of request.refs) {
    const entry = refEntry(db, ctx.scope, ref);
    if (!entry.ok) return entry;
    refs.push(entry.entry);
  }
  const op = newOpId();
  const draft = { v: 1, instance: ctx.instance, scope: ctx.scope, op, purpose: request.purpose, refs, requesters: request.requesters, sinks: request.sinks, max_releases: request.max_releases, not_after: request.not_after, created_at: now.toISOString() };
  if (!operationLifetime(draft, now, ctx.config.release.operation_max_days).ok) return failure("sealed-operation-lifetime");
  const text = canonicalJson(draft);
  const parsed = parseSignedStatement("groundnote-sealed-op", Buffer.from(text, "utf8"));
  // The host built every field from checked parts; a statement that does not parse is a bug, never an answer.
  if (!parsed.ok) throw new Error(`sealed: the drafted operation does not parse (${parsed.code})`);
  db.prepare("INSERT INTO sealed_operation (op, statement, drafted_by, drafted_at) VALUES (?, ?, ?, ?)").run(op, text, draftedBy, now.toISOString());
  return { ok: true, op, text, statement: parsed.statement };
}

export interface StoredOperation {
  op: string;
  /** The canonical text as drafted: the bytes the signer signs. */
  text: string;
  statement: SealedOperation;
  signature: { fingerprint: string; at: string } | null;
  revoke: { fingerprint: string; at: string } | null;
}

/** One stored operation with its signature and revocation, or undefined. */
export function readOperation(db: Db, op: string): StoredOperation | undefined {
  const row = db.prepare("SELECT statement FROM sealed_operation WHERE op = ?").get(op) as { statement: string } | undefined;
  if (row === undefined) return undefined;
  const parsed = parseSignedStatement("groundnote-sealed-op", Buffer.from(row.statement, "utf8"));
  if (!parsed.ok) throw new Error(`sealed: stored operation no longer parses (${parsed.code})`);
  const signature = db.prepare("SELECT signer_fingerprint AS fingerprint, signed_at AS at FROM sealed_operation_signature WHERE op = ?").get(op) as StoredOperation["signature"] | undefined;
  const revoke = db.prepare("SELECT signer_fingerprint AS fingerprint, received_at AS at FROM sealed_operation_revoke WHERE op = ?").get(op) as StoredOperation["revoke"] | undefined;
  return { op, text: row.statement, statement: parsed.statement, signature: signature ?? null, revoke: revoke ?? null };
}

/** The pinned, current strict epoch of the scope: its sealing head, never an older or voided epoch (4a review). */
function strictHead(db: Db): ReturnType<typeof sealingHead>["strict"] {
  return sealingHead(db).strict;
}

/**
 * Inserts once in one write transaction, after the `ssh-keygen` check that ran outside it: refused when a row was stored
 * meanwhile, or when the strict sealing head is no longer the epoch the signature was checked against (`sealed-head-moved`),
 * so a signer that an epoch pinned meanwhile removed never lands (review R4 of 4b).
 */
function storeOnce(db: Db, checkedSha256: string, exists: () => boolean, existsCode: SubmitCode, insert: () => void): SubmitCode | null {
  return db
    .transaction((): SubmitCode | null => {
      if (exists()) return existsCode;
      if (strictHead(db)?.sha256 !== checkedSha256) return "sealed-head-moved";
      insert();
      return null;
    })
    .immediate();
}

/**
 * Stores a signer's signature over the stored bytes (16.10: the signed statement alone decides): checked with
 * `verifyOperation` against the sealing head of the strict chain and with the lifetime under `operation_max_days`.
 */
export async function submitSignature(input: { db: Db; ctx: OperationsContext; op: string; signature: string; now: Date }): Promise<{ ok: true; fingerprint: SshFingerprint } | Failure<SubmitCode>> {
  const { db, ctx, op, now } = input;
  const row = db.prepare("SELECT statement FROM sealed_operation WHERE op = ?").get(op) as { statement: string } | undefined;
  if (row === undefined) return failure("sealed-operation-unknown");
  const signed = (): boolean => db.prepare("SELECT 1 FROM sealed_operation_signature WHERE op = ?").get(op) !== undefined;
  if (signed()) return failure("sealed-operation-signed");
  const strict = strictHead(db);
  if (strict === undefined) return failure("sealed-no-sealing-head");
  const verified = await verifyOperation(ctx, strict.set, { bytes: Buffer.from(row.statement, "utf8"), signature: input.signature });
  if (!verified.ok) return verified;
  if (!operationLifetime(verified.statement, now, ctx.config.release.operation_max_days).ok) return failure("sealed-operation-lifetime");
  const refused = storeOnce(db, strict.sha256, signed, "sealed-operation-signed", () => {
    db.prepare("INSERT INTO sealed_operation_signature (op, signature, signer_fingerprint, signed_at) VALUES (?, ?, ?, ?)").run(op, input.signature, verified.signer.fingerprint, now.toISOString());
  });
  return refused === null ? { ok: true, fingerprint: verified.signer.fingerprint } : failure(refused);
}

/** A revocation as the host stored it, verbatim, for the holder's relay (R14). */
export interface StoredRevocation {
  op: string;
  statement: string;
  signature: string;
  received_at: string;
}

/**
 * The stored revocations of the scope received at `since` or later (inclusive; every `received_at` is written by
 * `toISOString`, so text order is time order), oldest first by `received_at` and `op`, at most `limit` (16.14 4h, R14).
 * `lock`, `unlock` and `delete` join with PR 8.
 */
export function revocationsSince(db: Db, since: string | undefined, limit: number): StoredRevocation[] {
  return db.prepare("SELECT op, statement, signature, received_at FROM sealed_operation_revoke WHERE received_at >= ? ORDER BY received_at, op LIMIT ?").all(since ?? "", limit) as StoredRevocation[];
}

/**
 * Stores a `revoke-op` for the operation (16.8), signed by a signer of the sealing head of the strict chain, dated no
 * later than the clock plus 5 minutes, at most once per operation.
 */
export async function submitRevoke(input: { db: Db; ctx: OperationsContext; op: string; signed: SignedBytes; now: Date }): Promise<{ ok: true; fingerprint: SshFingerprint } | Failure<SubmitCode>> {
  const { db, ctx, op, signed, now } = input;
  if (db.prepare("SELECT 1 FROM sealed_operation WHERE op = ?").get(op) === undefined) return failure("sealed-operation-unknown");
  const revoked = (): boolean => db.prepare("SELECT 1 FROM sealed_operation_revoke WHERE op = ?").get(op) !== undefined;
  if (revoked()) return failure("sealed-operation-revoke-exists");
  const strict = strictHead(db);
  if (strict === undefined) return failure("sealed-no-sealing-head");
  const target = (statement: { action: string; target: string }): "sealed-operation-revoke-target" | null => (statement.action === "revoke-op" && statement.target === op ? null : "sealed-operation-revoke-target");
  const verified = await verifyScopeStatement(ctx, strict.set, "groundnote-sealed-revoke", signed, target);
  if (!verified.ok) return { ok: false, code: verified.code === "sealed-not-a-signer" ? "sealed-operation-signer" : verified.code };
  const future = notInFuture(verified.statement.at, now);
  if (!future.ok) return future;
  const text = Buffer.from(signed.bytes).toString("utf8");
  const refused = storeOnce(db, strict.sha256, revoked, "sealed-operation-revoke-exists", () => {
    db.prepare("INSERT INTO sealed_operation_revoke (op, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, ?, ?, ?)").run(op, text, signed.signature, verified.signer.fingerprint, now.toISOString());
  });
  return refused === null ? { ok: true, fingerprint: verified.signer.fingerprint } : failure(refused);
}
