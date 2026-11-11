import { randomUUID } from "node:crypto";
import type { Db } from "../db/connection.js";
import type { Grant, OpsStore, Right } from "../db/ops-store.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { Logger } from "../log.js";
import { credentialKind, type Channel, type Credential } from "./identity.js";
import { hashesEqual } from "./service-bearer.js";

export type Operation =
  | "search"
  | "read_rule"
  | "list_rules"
  | "provenance"
  | "propose"
  | "list_proposals"
  | "list_rejected"
  | "decide"
  | "store_source"
  | "read_source"
  | "feedback"
  | "list_scopes"
  | "status"
  | "export"
  | "resolve_entity"
  | "read_entity"
  | "create_entity"
  | "move_entity"
  | "update_entity"
  | "propose_link"
  | "list_links"
  | "list_structure"
  | "review_structure"
  | "archive_entity"
  | "retract"
  | "list_exceptions"
  | "list_auto"
  | "preview_redaction"
  | "redact"
  | "claim_extraction"
  | "deliver_extraction"
  | "report_handoff"
  | "read_knowledge"
  | "read_timeline"
  | "read_open"
  | "read_gaps"
  | "seal"
  | "draft_operation"
  | "read_operation"
  | "sign_operation";

export const OPERATION_RIGHT: Readonly<Record<Operation, Right>> = {
  search: "read",
  read_rule: "read",
  list_rules: "read",
  provenance: "read",
  propose: "propose",
  list_proposals: "read",
  list_rejected: "read",
  decide: "decide",
  store_source: "propose",
  read_source: "propose",
  feedback: "read",
  list_scopes: "read",
  status: "read",
  export: "decide",
  resolve_entity: "read",
  read_entity: "read",
  create_entity: "propose",
  move_entity: "propose",
  update_entity: "propose",
  propose_link: "propose",
  list_links: "read",
  list_structure: "read",
  review_structure: "decide",
  archive_entity: "decide",
  retract: "propose",
  list_exceptions: "read",
  list_auto: "read",
  preview_redaction: "redact",
  redact: "redact",
  claim_extraction: "extract",
  deliver_extraction: "extract",
  report_handoff: "handoff",
  read_knowledge: "read",
  read_timeline: "read",
  read_open: "read",
  read_gaps: "decide",
  seal: "sealed-write",
  draft_operation: "sealed-release",
  read_operation: "read",
  sign_operation: "sealed-release",
};

export const CHANNEL_MAX_RIGHTS: Readonly<Record<Channel, readonly Right[]>> = {
  mcp: ["read", "propose", "sealed-write", "sealed-release"],
  approval: ["read", "decide", "redact", "sealed-write"],
  api: ["read", "propose", "extract", "handoff", "sealed-write", "sealed-release"],
};

const PERSON_ONLY: ReadonlySet<Channel> = new Set(["mcp", "approval"]);

export type AccessErrorCode =
  | "unauthorized"
  | "channel-not-allowed"
  | "scope-not-allowed"
  | "multiple-scopes-without-flag"
  | "validation-failed";

/** A denial in steps 1–4 of the scope check. */
export class AccessError extends Error {
  constructor(
    readonly status: 400 | 401 | 403,
    readonly code: AccessErrorCode,
  ) {
    super(code);
    this.name = "AccessError";
  }
}

export interface Caller {
  channel: Channel;
  grant: Grant;
  credential: Credential;
}

function deny(log: Logger, channel: Channel, grant: Grant | undefined, error: AccessError): never {
  log.warn("access-denied", { grant: grant?.id ?? null, channel, code: error.code });
  throw error;
}

function findGrant(ops: OpsStore, credential: Credential): Grant | undefined {
  const grant = ops.findActiveGrant(credential.auth, credential.identity);
  if (grant === undefined) return undefined;
  if (credential.auth === "bearer" && !hashesEqual(grant.identity, credential.identity)) return undefined;
  return grant;
}

/**
 * Step 1: a verified credential (or none) → the caller with its active grant. `agents` are the e-mails of
 * `access.agent_emails` (D431): an agent proposes on `mcp` but never decides on `approval`.
 */
export function identifyCaller(
  credential: Credential | undefined,
  channel: Channel,
  deps: { ops: OpsStore; log: Logger; agents: ReadonlySet<string> },
): Caller {
  const grant = credential === undefined ? undefined : findGrant(deps.ops, credential);
  if (credential === undefined || grant === undefined) {
    return deny(deps.log, channel, undefined, new AccessError(401, "unauthorized"));
  }
  if (PERSON_ONLY.has(channel) && credentialKind(credential) !== "person") {
    return deny(deps.log, channel, grant, new AccessError(403, "channel-not-allowed"));
  }
  if (channel === "approval" && credential.auth === "email" && deps.agents.has(credential.identity)) {
    return deny(deps.log, channel, grant, new AccessError(403, "channel-not-allowed"));
  }
  return { channel, grant, credential };
}

export interface ScopedRequest {
  operation: Operation;
  /**
   * Every scope the request names, including the scope of every ref it carries
   * (`rule/<scope>-0001` → `<scope>`). `"grant"` for the grant-wide listings that name none.
   */
  scopes: readonly string[] | "grant";
  crossScope: boolean;
}

export interface Access {
  scopes: string[];
  dbs: Map<string, Db>;
}

/** Steps 2–4: scopes in the grant, one scope unless `cross_scope`, right fits channel and grant. */
export function authorizeScopes(caller: Caller, request: ScopedRequest, log: Logger): string[] {
  const fail = (status: 400 | 403, code: AccessErrorCode): never =>
    deny(log, caller.channel, caller.grant, new AccessError(status, code));
  const scopes = request.scopes === "grant" ? [...caller.grant.scopes] : [...new Set(request.scopes)].sort();
  if (scopes.length === 0) fail(400, "validation-failed");
  if (!scopes.every((s) => caller.grant.scopes.includes(s))) fail(403, "scope-not-allowed");
  if (request.scopes !== "grant" && scopes.length > 1 && !request.crossScope) {
    fail(400, "multiple-scopes-without-flag");
  }
  const right = OPERATION_RIGHT[request.operation];
  if (!CHANNEL_MAX_RIGHTS[caller.channel].includes(right) || !caller.grant.rights.includes(right)) {
    fail(403, "channel-not-allowed");
  }
  return scopes;
}

/**
 * Steps 2–5 of the scope-check pipeline (section 5.2) for one operation. Throws `AccessError`
 * for denials and `ScopeLockedError` when a touched scope cannot be opened.
 */
export function checkAccess(
  caller: Caller,
  request: ScopedRequest,
  deps: { scopes: ScopeStore; log: Logger },
): Access {
  const scopes = authorizeScopes(caller, request, deps.log);
  const dbs = new Map<string, Db>();
  for (const scope of scopes) dbs.set(scope, deps.scopes.open(scope));
  return { scopes, dbs };
}

export interface AccessLogEntry {
  caller: Caller;
  operation: Operation;
  outcome: number;
  crossScope: boolean;
  refs: readonly string[];
  at: Date;
  search?: { terms: unknown; variants: unknown; stages: unknown; inputSha256: string | null };
}

/** Step 6: one `search_log` row with the same id in every touched scope. Returns that id. */
export function logAccess(dbs: Iterable<Db>, entry: AccessLogEntry, id: string = randomUUID()): string {
  for (const db of dbs) {
    db.prepare(
      `INSERT INTO search_log (id, at, grant_id, channel, operation, outcome, cross_scope, refs,
         terms, variants, stages, input_sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      entry.at.toISOString(),
      entry.caller.grant.id,
      entry.caller.channel,
      entry.operation,
      entry.outcome,
      entry.crossScope ? 1 : 0,
      JSON.stringify(entry.refs),
      entry.search === undefined ? null : JSON.stringify(entry.search.terms),
      entry.search === undefined ? null : JSON.stringify(entry.search.variants),
      entry.search === undefined ? null : JSON.stringify(entry.search.stages),
      entry.search?.inputSha256 ?? null,
    );
  }
  return id;
}
