import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import { AccessError } from "../auth/scope-check.js";
import { bearerChallenge } from "../auth/challenge.js";
import { ScopeLockedError, ScopeNotCreatedError } from "../db/scope-store.js";
import type { QuoteDiagnosis } from "../domain/quote-check.js";
import { capIssues } from "../domain/schemas.js";
import type { Logger } from "../log.js";
import type { ExtractionError } from "../contracts/extraction.js";
import type { SampleJudgementError } from "../contracts/sample-judge.js";
import type { ReleaseReason } from "../sealed/statements.js";
import type { SealCode } from "../sealed/store.js";

/** Stable error codes of the public API (section 6.6). */
export type ErrorCode =
  | "validation-failed"
  | "source-immutable"
  | "reason-missing"
  | "multiple-scopes-without-flag"
  | "unauthorized"
  | "scope-not-allowed"
  | "channel-not-allowed"
  | "csrf-failed"
  | "not-found"
  | "method-not-allowed"
  | "version-outdated"
  | "not-auto-adopted"
  | "already-decided"
  | "not-expired"
  | "proposed-again"
  | "corroborated"
  | "source-version-replaced"
  | "mandatory-exception"
  | "hold-mismatch"
  | "commitment-due"
  | "other-scope"
  // The discard policy (approval-modes.md §17, D465), on the approval page.
  | "not-a-person"
  | "already-attested"
  | "policy-changed"
  | "dry-run-mismatch"
  | "not-attested"
  | "already-revoked"
  | "too-many-candidates"
  | "match-changed"
  | "withdrawn"
  | "too-many-drafts"
  // The standing discard policy (approval-modes.md §17.8, D480), on the approval page.
  | "no-hits"
  | "hits-conflict"
  | "not-a-decider"
  | "scope-mismatch"
  | "already-active"
  | "predecessor-not-confirmed"
  // An answer to an ask from a front end (architecture.md §17.6a).
  | "ask-closed"
  | "superseded"
  | "approval-page-only"
  | "source-conflict"
  | "source-control-char"
  | "source-too-large"
  | "source-busy"
  | "answers-open"
  | "answers-busy"
  | "export-running"
  | "mail-no-text"
  | "source-rule-limit"
  | "payload-too-large"
  | "read-timeout"
  | "request-aborted"
  | "rate-limited"
  | "quote-not-found"
  | "source-unknown"
  | "reference-unknown"
  | "secret-detected"
  | "scope-locked"
  | "redacted"
  | "category-unknown"
  | "preview-invalid"
  | "preview-expired"
  | "preview-outdated"
  | "confirmation-mismatch"
  | "already-redacted"
  | "backup-running"
  | "key-missing"
  | "backup-too-large"
  | "sealed-off"
  | "sealed-scope-off"
  | "sealed-media-type"
  | "sealed-busy"
  | "sealed-purpose-unknown"
  | "sealed-purpose-not-allowed"
  | "purpose-sensitive"
  | "sealed-operation-ref-scope"
  | "sealed-unknown"
  | "version-unknown"
  | "sealed-pending"
  | "ref-invalid"
  | "sealed-operation-lifetime"
  | "sealed-operation-unknown"
  | "sealed-operation-signed"
  | "sealed-operation-revoke-exists"
  | "sealed-operation-revoke-target"
  | "sealed-statement-future"
  | "sealed-statement-not-canonical"
  | "sealed-statement-invalid"
  | "sealed-wrong-instance"
  | "sealed-wrong-scope"
  | "sealed-signature-malformed"
  | "sealed-signature-invalid"
  | "sealed-operation-signer"
  | "sealed-unconfirmed"
  | "sealed-locked"
  | "sealed-epoch-voided"
  | "operation-required"
  | "operation-unsigned"
  | "operation-expired"
  | "operation-exhausted"
  | "operation-revoked"
  | "ref-not-in-operation"
  | "requester-not-in-operation"
  | "sink-not-in-operation"
  | "release-denied"
  | "release-unknown"
  | "release-expired"
  | "release-consumed"
  | "holder-unavailable"
  | SealCode
  | ExtractionError
  | SampleJudgementError
  | "internal";

/**
 * The next step on every 401 of the public listener. One text for every reason (no credential, a
 * wrong token, a valid identity without an active grant), so the answer never tells which it was.
 */
export const UNAUTHORIZED_REMEDY =
  "ask the operator for a grant: groundnote grants add --kind person --email <your email> --scope <scope> --rights read,propose";

export interface ErrorExtra {
  message?: string;
  current?: string;
  /** Server text: what the caller can do instead (`409 not-auto-adopted`; on a 401 always `UNAUTHORIZED_REMEDY`). */
  remedy?: string;
  /** How the ask was closed, only with `ask-closed` (architecture.md §17.6a). */
  outcome?: "confirmed" | "rejected" | "dismissed" | "adopted";
  /** The page that decides instead, only with `approval-page-only` (architecture.md §17.6a). */
  approval_url?: string;
  /** At most `MAX_ISSUES` of them (architecture.md 6.6, D429). */
  issues?: readonly unknown[];
  /** How many issues there were, only when `issues` holds the first `MAX_ISSUES` of more. */
  issues_total?: number;
  truncated?: true;
  /** Whole seconds until the next try; the `Retry-After` header of the same 429. */
  retry_after_s?: number;
  /** Why a release was denied (16.10): a code of the closed list, never a value. */
  reason?: z.infer<typeof ReleaseReason>;
  /** Why a quote was not found (D133): enums and numbers. */
  diagnosis?: QuoteDiagnosis;
}

/** An expected failure with a stable code; never logged as an internal error. */
export class ApiError extends Error {
  readonly extra: ErrorExtra;

  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    extra: ErrorExtra = {},
    /** Response headers besides the body, such as `Retry-After` on a 429. */
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(code);
    this.name = "ApiError";
    this.extra = capIssues(extra);
  }
}

/** A `401` of the event routes: a grant does not help the sender, so no remedy and no challenge (D128). */
export class EventUnauthorized extends ApiError {
  constructor() {
    super(401, "unauthorized");
    this.name = "EventUnauthorized";
  }
}

const RATE_REMEDY = "Wait for retry_after_s seconds, then repeat this call once. Do not retry in a loop.";

/** Every 429 of the service (D131): the header, and a body an agent can act on. */
export function rateLimited(retryAfterS: number, advice?: string): ApiError {
  const seconds = String(retryAfterS);
  return new ApiError(
    429,
    "rate-limited",
    {
      message: `Too many requests. Try again in ${seconds} s.`,
      remedy: advice === undefined ? RATE_REMEDY : `${RATE_REMEDY} ${advice}`,
      retry_after_s: retryAfterS,
    },
    { "retry-after": seconds },
  );
}

export function validationFailed(error: z.ZodError): ApiError {
  return new ApiError(400, "validation-failed", { issues: error.issues });
}

export interface ErrorContext {
  publicUrl: string;
  log: Logger;
}

export function errorResponse(
  status: ContentfulStatusCode,
  code: ErrorCode,
  extra: ErrorExtra,
  context: ErrorContext,
): Response {
  const headers = new Headers({ "content-type": "application/json" });
  if (status !== 401) return new Response(JSON.stringify({ error: code, ...extra }), { status, headers });
  headers.set("www-authenticate", bearerChallenge(context.publicUrl));
  return new Response(JSON.stringify({ error: code, ...extra, remedy: UNAUTHORIZED_REMEDY }), { status, headers });
}

/** Maps every error to an `ErrorBody` response; unexpected ones become 500 with a request id. */
export function toErrorResponse(error: unknown, context: ErrorContext): Response {
  if (error instanceof EventUnauthorized) {
    return new Response(JSON.stringify({ error: error.code }), { status: 401, headers: { "content-type": "application/json" } });
  }
  if (error instanceof ApiError) {
    const response = errorResponse(error.status, error.code, error.extra, context);
    for (const [name, value] of Object.entries(error.headers)) response.headers.set(name, value);
    return response;
  }
  if (error instanceof AccessError) return errorResponse(error.status, error.code, {}, context);
  if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) {
    return errorResponse(503, "scope-locked", {}, context);
  }
  // The insert guards of docs/redaction.md 3.4: a write that reached a redacted target.
  if (error instanceof Database.SqliteError && error.message === "redacted") return errorResponse(409, "redacted", {}, context);
  const requestId = randomUUID();
  context.log.error("internal", {
    request_id: requestId,
    name: error instanceof Error ? error.name : typeof error,
  });
  return errorResponse(500, "internal", { message: `request ${requestId}` }, context);
}

/** Reads a JSON body; malformed JSON is `400 validation-failed`. */
export async function readJson(c: Context): Promise<unknown> {
  return parseJson(await c.req.text());
}

/** Parses a JSON text a route has read itself; malformed JSON is `400 validation-failed`. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ApiError(400, "validation-failed", { message: "body is not valid JSON" });
    }
    throw error;
  }
}

type FormValue = string | File;

/**
 * Reads a form body; one its content type cannot parse (broken multipart) is `400 validation-failed`.
 * The Fetch standard rejects `formData()` with a `TypeError` exactly for such a body.
 */
export async function readForm(c: Context): Promise<Record<string, FormValue>>;
export async function readForm(c: Context, options: { all: true }): Promise<Record<string, FormValue | FormValue[]>>;
export async function readForm(c: Context, options: { all?: true } = {}): Promise<Record<string, FormValue | FormValue[]>> {
  try {
    return await c.req.parseBody(options);
  } catch (error) {
    if (error instanceof TypeError) {
      throw new ApiError(400, "validation-failed", { message: "body is not a valid form" });
    }
    throw error;
  }
}
