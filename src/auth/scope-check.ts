import { randomUUID } from "node:crypto";
import type { Db } from "../db/connection.js";
import type { Grant, GrantKind, OpsStore, Right } from "../db/ops-store.js";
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
  | "sign_operation"
  | "read_sealed_dates"
  | "list_sealed"
  | "resolve_sealed"
  | "request_release"
  | "read_release"
  | "audit_releases"
  | "ask_operator"
  | "attest"
  | "trust_weekly"
  | "fetch_sample"
  | "deliver_sample"
  | "list_asks"
  | "answer_ask";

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
  read_sealed_dates: "read",
  list_sealed: "read",
  resolve_sealed: "read",
  request_release: "sealed-release",
  read_release: "sealed-release",
  audit_releases: "decide",
  ask_operator: "read",
  attest: "decide",
  trust_weekly: "read",
  fetch_sample: "judge",
  deliver_sample: "judge",
  list_asks: "decide",
  answer_ask: "decide",
};

export const CHANNEL_MAX_RIGHTS: Readonly<Record<Channel, readonly Right[]>> = {
  mcp: ["read", "propose", "sealed-write", "sealed-release", "sealed-release-mcp"],
  approval: ["read", "decide", "redact", "sealed-write"],
  api: ["read", "propose", "extract", "handoff", "sealed-write", "sealed-release", "judge"],
};

/**
 * The right a release operation needs on `mcp` beside its own (architecture.md §16.15 5e, decided by the coordinator,
 * 2026-11-18): `sealed-release` lets a person sign and request over `api`; only a grant that also holds
 * `sealed-release-mcp`, given to it by name, may release through the MCP tools, so a client acting for the person (Claude
 * Code, an agent application of D431) gets no value because the person may sign. No grant holds it by default, and an
 * agent grant can never hold it (its rights are exactly `read`, §5.4).
 */
const MCP_RELEASE_RIGHT: Readonly<Partial<Record<Operation, Right>>> = { request_release: "sealed-release-mcp", read_release: "sealed-release-mcp" };

/**
 * A right `mcp` admits beyond `CHANNEL_MAX_RIGHTS` for one operation only (§17.6, V3c): `decide` for `attest`, whose tool
 * writes only after the person's own answer in the client (elicitation); every other decision stays on `approval`.
 */
function admittedOnMcp(operation: Operation, right: Right): boolean {
  return operation === "attest" && right === "decide";
}

/**
 * All a front end may do for a person with a signed proof (`access.delegate`): read open asks and answer them. No other
 * channel runs these operations and `delegate` runs no other, whatever rights the grant holds.
 */
const DELEGATE_OPERATIONS: ReadonlySet<Operation> = new Set<Operation>(["list_asks", "answer_ask"]);

function channelAdmits(channel: ScopedCaller["channel"], operation: Operation, right: Right): boolean {
  if (channel === "delegate") return DELEGATE_OPERATIONS.has(operation);
  if (DELEGATE_OPERATIONS.has(operation)) return false;
  return CHANNEL_MAX_RIGHTS[channel].includes(right) || (channel === "mcp" && admittedOnMcp(operation, right));
}

/**
 * The grant kinds each channel admits (§5.1). The readers already keep a service off `mcp` and an agent off `approval`
 * and `api`; this is the guard behind them.
 */
const CHANNEL_KINDS: Readonly<Record<Channel, readonly GrantKind[]>> = {
  mcp: ["person", "agent"],
  approval: ["person"],
  api: ["person", "service"],
};

/**
 * The operations an agent grant may run (§5.4), an allow-list rather than a rule over the right, so a read operation
 * added later stays closed to agents until it is listed. `read_knowledge` is listed because `entity_knowledge` reads
 * the page for an agent with `cache: "read"` (slice G4).
 */
export const AGENT_OPERATIONS: ReadonlySet<Operation> = new Set<Operation>([
  "list_scopes",
  "search",
  "read_rule",
  "provenance",
  "list_proposals",
  "resolve_entity",
  "read_entity",
  "list_links",
  "read_knowledge",
  "read_timeline",
  "read_open",
  "ask_operator",
]);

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

/**
 * A person a signed proof names (`delegateGate`), not one who signed in here. A type of its own, no {@link Caller}, so the
 * compiler refuses it wherever a signed-in caller is asked for.
 */
export interface DelegateCaller {
  channel: "delegate";
  /** The person's grant, its scopes cut to those of `access.delegate.scopes`. */
  grant: Grant;
  credential: Credential;
}

export type ScopedCaller = Caller | DelegateCaller;

function deny(log: Logger, channel: ScopedCaller["channel"], grant: Grant | undefined, error: AccessError, reason?: string): never {
  log.warn("access-denied", { grant: grant?.id ?? null, channel, code: error.code, ...(reason === undefined ? {} : { reason }) });
  throw error;
}

export function findGrant(ops: OpsStore, credential: Credential): Grant | undefined {
  const grant = ops.findActiveGrant(credential.auth, credential.identity);
  if (grant === undefined) return undefined;
  const hashed = credential.auth === "bearer" || credential.auth === "agent-bearer";
  if (hashed && !hashesEqual(grant.identity, credential.identity)) return undefined;
  return grant;
}

/** An agent grant whose `expires_at` is not after now, or cannot be read as an instant, has expired (§5.2 step 1). */
export function grantExpired(grant: Grant, now: Date): boolean {
  if (grant.kind !== "agent" && grant.expiresAt === null) return false;
  const expiresAt = Date.parse(grant.expiresAt ?? "");
  return !(expiresAt > now.getTime());
}

/**
 * Whether the person grant `grant` (id and e-mail as stored at an attestation) is still an active person grant with
 * `decide` in `scope`, never an agent application's e-mail (D431): what an attested discard policy runs on (D465).
 */
export function personStillDecides(grants: readonly Grant[], grant: { id: string; identity: string }, scope: string, now: Date, agentEmails: ReadonlySet<string>): boolean {
  const held = grants.find((g) => g.id === grant.id);
  if (held?.kind !== "person" || !held.active || held.identity !== grant.identity) return false;
  return !grantExpired(held, now) && held.rights.includes("decide") && held.scopes.includes(scope) && !agentEmails.has(held.identity.toLowerCase());
}

/**
 * Step 1: a verified credential (or none) → the caller with its active grant. `agentApplicationEmails` are the
 * e-mails of `access.agent_emails` (D431): such a person proposes on `mcp` but never decides on `approval`.
 */
export function identifyCaller(
  credential: Credential | undefined,
  channel: Channel,
  deps: { ops: OpsStore; log: Logger; agentApplicationEmails: ReadonlySet<string>; now: () => Date },
): Caller {
  const grant = credential === undefined ? undefined : findGrant(deps.ops, credential);
  if (credential === undefined || grant === undefined) {
    return deny(deps.log, channel, undefined, new AccessError(401, "unauthorized"));
  }
  if (grantExpired(grant, deps.now())) {
    return deny(deps.log, channel, grant, new AccessError(401, "unauthorized"), "grant-expired");
  }
  if (!CHANNEL_KINDS[channel].includes(credentialKind(credential))) {
    return deny(deps.log, channel, grant, new AccessError(403, "channel-not-allowed"));
  }
  if (channel === "approval" && credential.auth === "email" && deps.agentApplicationEmails.has(credential.identity)) {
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

/** Steps 2–4: scopes in the grant, one scope unless `cross_scope`, right fits channel and grant, an agent's operation listed. */
export function authorizeScopes(caller: ScopedCaller, request: ScopedRequest, log: Logger): string[] {
  const fail = (status: 400 | 403, code: AccessErrorCode): never =>
    deny(log, caller.channel, caller.grant, new AccessError(status, code));
  const scopes = request.scopes === "grant" ? [...caller.grant.scopes] : [...new Set(request.scopes)].sort();
  if (scopes.length === 0) fail(400, "validation-failed");
  if (!scopes.every((s) => caller.grant.scopes.includes(s))) fail(403, "scope-not-allowed");
  if (request.scopes !== "grant" && scopes.length > 1 && !request.crossScope) {
    fail(400, "multiple-scopes-without-flag");
  }
  const right = OPERATION_RIGHT[request.operation];
  if (!channelAdmits(caller.channel, request.operation, right) || !caller.grant.rights.includes(right)) {
    fail(403, "channel-not-allowed");
  }
  const mcpRight = caller.channel === "mcp" ? MCP_RELEASE_RIGHT[request.operation] : undefined;
  if (mcpRight !== undefined && !caller.grant.rights.includes(mcpRight)) fail(403, "channel-not-allowed");
  if (caller.grant.kind === "agent" && !AGENT_OPERATIONS.has(request.operation)) fail(403, "channel-not-allowed");
  return scopes;
}

/**
 * Steps 2–5 of the scope-check pipeline (section 5.2) for one operation. Throws `AccessError`
 * for denials and `ScopeLockedError` when a touched scope cannot be opened.
 */
export function checkAccess(
  caller: ScopedCaller,
  request: ScopedRequest,
  deps: { scopes: ScopeStore; log: Logger },
): Access {
  const scopes = authorizeScopes(caller, request, deps.log);
  const dbs = new Map<string, Db>();
  for (const scope of scopes) dbs.set(scope, deps.scopes.open(scope));
  return { scopes, dbs };
}

export interface AccessLogEntry {
  caller: ScopedCaller;
  operation: Operation;
  outcome: number;
  crossScope: boolean;
  refs: readonly string[];
  at: Date;
  search?: { terms: unknown; variants: unknown; stages: unknown; inputSha256: string | null };
}

/**
 * Step 6: one `search_log` row with the same id in every touched scope. Returns that id. The table admits no channel
 * `delegate`, so such a row is stored as `approval`, a person's decision; its operation, which no other channel runs,
 * tells it apart.
 */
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
      entry.caller.channel === "delegate" ? "approval" : entry.caller.channel,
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
