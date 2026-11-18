import type { DraftCode, SubmitCode } from "./operations.js";
import type { ReleaseRefusal } from "./release-requests.js";
import type { SealCode } from "./store.js";

/**
 * The status and the answered code of every refusal of the store (16.13 3b, 16.14 4e-1b) and of the operations (16.14
 * 4b), shared by the api routes and the MCP tools (16.15 5d), so both answer and log a refusal alike.
 */

export const SEAL_STATUS: Readonly<Record<SealCode, 400 | 404 | 409>> = {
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
const SEAL_HIDDEN_WITHOUT_READ: ReadonlySet<SealCode> = new Set<SealCode>(["sealed-subject-type", "sealed-subject-archived", "redacted"]);

/** The code a seal refusal answers to a grant with or without `read`. */
export function answeredSealCode(code: SealCode, canRead: boolean): SealCode {
  return canRead || !SEAL_HIDDEN_WITHOUT_READ.has(code) ? code : "sealed-subject-unknown";
}

export type OperationRefusal = DraftCode | SubmitCode;

export const OPERATION_STATUS: Readonly<Record<OperationRefusal, 400 | 403 | 404 | 409 | 422>> = {
  "sealed-purpose-unknown": 400,
  "sealed-purpose-not-allowed": 409,
  "purpose-sensitive": 422,
  "sealed-operation-ref-scope": 400,
  "sealed-unknown": 404,
  "version-unknown": 404,
  "sealed-pending": 409,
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
const OPERATION_HIDDEN_WITHOUT_READ: ReadonlySet<OperationRefusal> = new Set<OperationRefusal>(["version-unknown", "sealed-pending", "sealed-subject-archived"]);

/** The code an operation refusal answers to a grant with or without `read`. */
export function answeredOperationCode<C extends OperationRefusal>(code: C, canRead: boolean): C | "sealed-unknown" {
  return canRead || !OPERATION_HIDDEN_WITHOUT_READ.has(code) ? code : "sealed-unknown";
}

export interface ReleaseAnswer {
  status: 403 | 404 | 409 | 423 | 503;
  code:
    | Exclude<ReleaseRefusal, "ref-not-signer-confirmed" | "cap" | "sink-unserved" | "holder-unavailable-signer">
    | "release-denied";
  reason?: "cap";
}

const RELEASE_ANSWER: Readonly<Record<ReleaseRefusal, ReleaseAnswer>> = {
  "operation-required": { status: 403, code: "operation-required" },
  "operation-unsigned": { status: 403, code: "operation-unsigned" },
  "operation-expired": { status: 403, code: "operation-expired" },
  "operation-revoked": { status: 403, code: "operation-revoked" },
  "operation-exhausted": { status: 403, code: "operation-exhausted" },
  "ref-not-in-operation": { status: 403, code: "ref-not-in-operation" },
  "ref-not-signer-confirmed": { status: 403, code: "ref-not-in-operation" },
  "requester-not-in-operation": { status: 403, code: "requester-not-in-operation" },
  "sink-not-in-operation": { status: 403, code: "sink-not-in-operation" },
  cap: { status: 403, code: "release-denied", reason: "cap" },
  "sink-unserved": { status: 503, code: "holder-unavailable" },
  "version-unknown": { status: 404, code: "version-unknown" },
  "sealed-pending": { status: 409, code: "sealed-pending" },
  "sealed-unconfirmed": { status: 409, code: "sealed-unconfirmed" },
  "sealed-subject-archived": { status: 409, code: "sealed-subject-archived" },
  "sealed-locked": { status: 423, code: "sealed-locked" },
  "sealed-epoch-voided": { status: 409, code: "sealed-epoch-voided" },
  "holder-unavailable": { status: 503, code: "holder-unavailable" },
  "holder-unavailable-signer": { status: 503, code: "holder-unavailable" },
  // MCP only: the api route delivers both forms and never reaches it; the status is the outcome of the tool's access line.
  "sealed-document-not-mcp": { status: 409, code: "sealed-document-not-mcp" },
};

/**
 * What tells a grant without `read` the state of an entry or a version, including which version a signer confirmed last
 * (16.8: entry-level codes only with `read`; S1 of the 4g-2 review); such a grant gets one `403 release-denied` without a
 * reason for each of them, byte-equal.
 */
const RELEASE_HIDDEN_WITHOUT_READ: ReadonlySet<ReleaseRefusal> = new Set<ReleaseRefusal>([
  "ref-not-signer-confirmed", "holder-unavailable-signer", "version-unknown", "sealed-pending", "sealed-unconfirmed", "sealed-subject-archived", "sealed-locked", "sealed-epoch-voided",
  "sealed-document-not-mcp",
]);

/** The status, code and reason a release refusal answers to a grant with or without `read`, for the route and the tool alike. */
export function answeredReleaseCode(code: ReleaseRefusal, canRead: boolean): ReleaseAnswer {
  return canRead || !RELEASE_HIDDEN_WITHOUT_READ.has(code) ? RELEASE_ANSWER[code] : { status: 403, code: "release-denied" };
}
