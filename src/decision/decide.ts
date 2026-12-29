import { z } from "zod";
import type { Db } from "../db/connection.js";
import { ftsRow, reindexRule } from "../db/fts.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { tombstoneOf } from "../domain/redacted.js";
import { successorOf } from "../domain/replaced.js";
import { Day, Instant, Keywords, Relation, RuleIdInput } from "../domain/schemas.js";
import { todayIn } from "../domain/time.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { Reading } from "../contracts/kinds.js";
import { personReading } from "../domain/kinds/reading.js";
import { releaseLinksAt, type PolicyContext } from "../structure/policy/adopt.js";
import { closeAsks } from "../trust/asks.js";

export const Change = z
  .object({
    statement: z.string().min(10).max(500),
    kind: z.enum(["rule", "note"]),
    keywords: Keywords,
    relations: z.array(Relation).max(20),
    valid_from: Day,
    expires_on: Day.nullable(),
    said_at: Instant,
    speaker: z.string().min(1).max(200).nullable(),
    supersedes: RuleIdInput.nullable(),
    /** A person's reading fields replace the stored ones, each with origin `person`. */
    reading: Reading,
  })
  .partial()
  .strict();

const Version = z.number().int().positive();
/** `attest:` marks a confirmation on use (architecture.md §17.6); only `attest()` (V3b) writes it, never a form or API reason. */
export const notAttest = (reason: string): boolean => !reason.startsWith("attest:");
/** `answer:ask-<id>:<yes|no>` marks a person's answer to an ask in a front end (§17.6a); only `answerAsk()` writes it. */
export const ANSWER_REASON = "answer:";
export const notAnswer = (reason: string): boolean => !reason.trimStart().startsWith(ANSWER_REASON);
/** `discard-policy:<id>` marks a rejection by an attested discard policy (D465); only `discard-apply.ts` writes it (#432 R1). */
export const DISCARD_REASON = "discard-policy:";
/** `discard-policy:standing-<id>:<hit>` marks a rejection by the standing policy (D480); only `standing-discard.ts` writes it. */
export const STANDING_DISCARD_REASON = `${DISCARD_REASON}standing-`;
export const notDiscard = (reason: string): boolean => !reason.trimStart().startsWith(DISCARD_REASON);
const Reason = z
  .string()
  .min(1)
  .max(1000)
  .refine(notAttest, { error: "reason must not start with attest:" })
  .refine(notAnswer, { error: "reason must not start with answer:" })
  .refine(notDiscard, { error: "reason must not start with discard-policy:" });

export const DecisionRequest = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("confirm"), version: Version, change: Change.optional(), reason: Reason.optional() }).strict(),
  z.object({ decision: z.literal("reject"), version: Version, reason: Reason }).strict(),
  z.object({ decision: z.literal("revoke"), version: Version, reason: Reason, valid_until: Day }).strict(),
  z
    .object({
      decision: z.literal("review"),
      version: Version,
      change: z.object({ keywords: Keywords }).strict().optional(),
      reason: Reason.optional(),
    })
    .strict(),
]);
export type DecisionRequest = z.infer<typeof DecisionRequest>;

/** Fields of the evidence; a `change` naming any of them is `400 source-immutable`. */
export const IMMUTABLE_FIELDS = ["source", "quote", "timestamp_s", "source_link", "link"] as const;

export type DecisionErrorCode =
  | "validation-failed"
  | "source-immutable"
  | "reason-missing"
  | "not-found"
  | "version-outdated"
  | "already-decided"
  | "proposed-again"
  | "corroborated"
  | "source-version-replaced"
  | "redacted"
  | "predecessor-not-confirmed"
  | "reference-unknown";

export interface DecisionError {
  status: 400 | 404 | 409 | 422;
  code: DecisionErrorCode;
  /** `rule/<id>@<n>` for every 409. */
  current?: string;
  message?: string;
  issues?: readonly unknown[];
}

export type ParsedDecision = { ok: true; request: DecisionRequest } | { ok: false; error: DecisionError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Body checks of section 6.4 in contract order: `source-immutable`, then `reason-missing`, then
 * the schema (`validation-failed`).
 */
export function parseDecision(body: unknown): ParsedDecision {
  if (isRecord(body)) {
    const change = body.change;
    if (isRecord(change) && IMMUTABLE_FIELDS.some((field) => field in change)) {
      return { ok: false, error: { status: 400, code: "source-immutable" } };
    }
    const needsReason = body.decision === "reject" || body.decision === "revoke";
    if (needsReason && (typeof body.reason !== "string" || body.reason.trim().length === 0)) {
      return { ok: false, error: { status: 400, code: "reason-missing" } };
    }
  }
  const parsed = DecisionRequest.safeParse(body);
  if (!parsed.success) return { ok: false, error: { status: 400, code: "validation-failed", issues: parsed.error.issues } };
  return { ok: true, request: parsed.data };
}

/** The scopes a decision touches besides the rule's own: the scope of `change.supersedes`. */
export function referencedRuleIds(request: DecisionRequest): string[] {
  if (request.decision !== "confirm") return [];
  const supersedes = request.change?.supersedes;
  return supersedes === undefined || supersedes === null ? [] : [supersedes];
}

interface StoredVersion {
  seq: number;
  rule_id: string;
  version: number;
  kind: string;
  statement: string;
  source_id: string;
  quote: string;
  timestamp_s: number | null;
  source_link: string | null;
  said_at: string;
  speaker: string | null;
  relations: string;
  keywords: string;
  valid_from: string;
  valid_until: string | null;
  expires_on: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  status: "proposed" | "confirmed" | "superseded" | "rejected";
  reason: string;
  changed_by: string;
  changed_at: string;
  /** JSON of the kind's stored shape; a person's decision carries both over (docs/memory.md §3). */
  details: string | null;
  reading: string | null;
}

type VersionRow = Omit<StoredVersion, "seq">;

export interface DecideContext {
  /** Grant id of the person (`person:<n>`). */
  grantId: string;
  /** Email from the verified credential. */
  identity: string;
  now: Date;
  /** `search.lexical`: the options the `lex_*` tables are maintained with. */
  lexical: LexicalOptions;
  /** The structure policy of the scope: a confirmed rule releases the links that waited only for it (D309). */
  structure: Pick<PolicyContext, "approval" | "scope" | "zone" | "log">;
}

export interface Decided {
  ref: string;
  status: "confirmed" | "rejected" | "superseded";
  /** Every written or reviewed version as `rule/<id>@<n>` (for the access log). */
  refs: string[];
  /** Whether any `rule_version` row was written. */
  wroteVersions: boolean;
}

export type DecideResult = { ok: true; decided: Decided } | { ok: false; error: DecisionError };

function current(db: Db, id: string): StoredVersion | undefined {
  return db
    .prepare("SELECT r.seq, c.* FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?")
    .get(id) as StoredVersion | undefined;
}

function conflict(code: DecisionErrorCode, row: StoredVersion): DecideResult {
  return { ok: false, error: { status: 409, code, current: ruleRef(row.rule_id, row.version) } };
}

function invalid(message: string): DecideResult {
  return { ok: false, error: { status: 400, code: "validation-failed", message } };
}

function insertVersion(db: Db, row: VersionRow): void {
  db.prepare(
    `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
       said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
       changed_by, changed_at, details, reading)
     VALUES (@rule_id, @version, @kind, @statement, @source_id, @quote, @timestamp_s, @source_link, @said_at,
       @speaker, @relations, @keywords, @valid_from, @valid_until, @expires_on, @supersedes, @superseded_by, @status, @reason,
       @changed_by, @changed_at, @details, @reading)`,
  ).run(row);
}

function insertDecision(
  db: Db,
  row: { rule_id: string; version: number; kind: DecisionRequest["decision"]; reason: string | null; new_version: number | null },
  context: DecideContext,
): void {
  db.prepare(
    `INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version)
     VALUES (?, ?, ?, 'grant', ?, ?, ?, ?, ?)`,
  ).run(row.rule_id, row.version, row.kind, context.grantId, context.identity, context.now.toISOString(), row.reason, row.new_version);
  // A person decided, so a proposal waiting for the quote judge waits no longer (ProposalPort.isWaiting).
  db.prepare("DELETE FROM proposal_wait WHERE rule_id = ?").run(row.rule_id);
}

function nextVersion(base: StoredVersion, context: Pick<DecideContext, "grantId" | "now">, fields: Partial<VersionRow>): VersionRow {
  return {
    rule_id: base.rule_id,
    kind: base.kind,
    statement: base.statement,
    source_id: base.source_id,
    quote: base.quote,
    timestamp_s: base.timestamp_s,
    source_link: base.source_link,
    said_at: base.said_at,
    speaker: base.speaker,
    relations: base.relations,
    keywords: base.keywords,
    valid_from: base.valid_from,
    expires_on: base.expires_on,
    supersedes: base.supersedes,
    status: base.status,
    reason: base.reason,
    details: base.details,
    reading: base.reading,
    valid_until: null,
    superseded_by: null,
    ...fields,
    version: base.version + 1,
    changed_by: context.grantId,
    changed_at: context.now.toISOString(),
  };
}

function withChange(change: z.infer<typeof Change>): Partial<VersionRow> {
  const fields: Partial<VersionRow> = {};
  if (change.statement !== undefined) fields.statement = change.statement;
  if (change.kind !== undefined) fields.kind = change.kind;
  if (change.reading !== undefined) fields.reading = JSON.stringify(personReading(change.reading));
  if (change.keywords !== undefined) fields.keywords = JSON.stringify(change.keywords);
  if (change.relations !== undefined) fields.relations = JSON.stringify(change.relations);
  if (change.valid_from !== undefined) fields.valid_from = change.valid_from;
  if (change.expires_on !== undefined) fields.expires_on = change.expires_on;
  if (change.said_at !== undefined) fields.said_at = change.said_at;
  if (change.speaker !== undefined) fields.speaker = change.speaker;
  if (change.supersedes !== undefined) fields.supersedes = change.supersedes;
  return fields;
}

function confirm(db: Db, row: StoredVersion, request: Extract<DecisionRequest, { decision: "confirm" }>, context: DecideContext): DecideResult {
  // Only a rule and a note trade places: every other kind holds `details` the other could not.
  const kind = request.change?.kind;
  if (kind !== undefined && kind !== row.kind && row.kind !== "rule" && row.kind !== "note") return invalid(`a ${row.kind} cannot become a ${kind}`);
  const next = nextVersion(row, context, { ...withChange(request.change ?? {}), status: "confirmed", reason: request.reason ?? "confirmed" });
  if (next.expires_on !== null && next.expires_on < next.valid_from) return invalid("expires_on is before valid_from");
  const predecessorId = next.supersedes;
  let predecessor: StoredVersion | undefined;
  if (predecessorId !== null) {
    if (predecessorId === row.rule_id) return invalid("a rule cannot supersede itself");
    predecessor = current(db, predecessorId);
    if (predecessor === undefined) return { ok: false, error: { status: 422, code: "reference-unknown" } };
    // docs/feeders.md §13.4: a demoted rule keeps `supersedes`, and its predecessor stays replaced by it.
    const already = predecessor.status === "superseded" && predecessor.superseded_by === row.rule_id;
    if (already) {
      predecessor = undefined;
    } else {
      if (predecessor.status !== "confirmed") return conflict("predecessor-not-confirmed", predecessor);
      if (predecessor.valid_from > next.valid_from) return invalid("valid_from is before the predecessor's valid_from");
    }
  }

  insertVersion(db, next);
  insertDecision(db, { rule_id: row.rule_id, version: request.version, kind: "confirm", reason: request.reason ?? null, new_version: next.version }, context);
  reindexRule(db, row.rule_id, context.lexical);
  const refs = [ruleRef(row.rule_id, next.version)];
  if (predecessor !== undefined) {
    insertVersion(db, nextVersion(predecessor, context, {
      status: "superseded",
      valid_until: next.valid_from,
      superseded_by: row.rule_id,
      reason: `superseded by ${ruleRef(row.rule_id, next.version)}`,
    }));
    reindexRule(db, predecessor.rule_id, context.lexical);
    refs.push(ruleRef(predecessor.rule_id, predecessor.version + 1));
  }
  return { ok: true, decided: { ref: ruleRef(row.rule_id, next.version), status: "confirmed", refs, wroteVersions: true } };
}

function reject(db: Db, row: StoredVersion, request: Extract<DecisionRequest, { decision: "reject" }>, context: DecideContext): DecideResult {
  const next = nextVersion(row, context, { status: "rejected", reason: request.reason });
  insertVersion(db, next);
  insertDecision(db, { rule_id: row.rule_id, version: request.version, kind: "reject", reason: request.reason, new_version: next.version }, context);
  reindexRule(db, row.rule_id, context.lexical);
  const fts = ftsRow(next);
  db.prepare("INSERT INTO rejected_fts (rowid, keywords, statement, relations, quote) VALUES (?, ?, ?, ?, ?)").run(
    row.seq,
    fts.keywords,
    fts.statement,
    fts.relations,
    fts.quote,
  );
  return { ok: true, decided: { ref: ruleRef(row.rule_id, next.version), status: "rejected", refs: [ruleRef(row.rule_id, next.version)], wroteVersions: true } };
}

/** `valid_until` of a revoke nobody gave a day for: the later of today in the zone and the rule's `valid_from`, as on retract (D85). */
export function revokedFrom(validFrom: string | undefined, context: { now: Date; structure: { zone: string } }): string {
  const today = todayIn(context.structure.zone, context.now);
  return validFrom === undefined || today >= validFrom ? today : validFrom;
}

function revoke(db: Db, row: StoredVersion, request: Extract<DecisionRequest, { decision: "revoke" }>, context: DecideContext): DecideResult {
  if (request.valid_until < row.valid_from) return invalid("valid_until is before valid_from");
  const next = nextVersion(row, context, { status: "superseded", valid_until: request.valid_until, reason: request.reason });
  insertVersion(db, next);
  insertDecision(db, { rule_id: row.rule_id, version: request.version, kind: "revoke", reason: request.reason, new_version: next.version }, context);
  reindexRule(db, row.rule_id, context.lexical);
  return { ok: true, decided: { ref: ruleRef(row.rule_id, next.version), status: "superseded", refs: [ruleRef(row.rule_id, next.version)], wroteVersions: true } };
}

function review(db: Db, row: StoredVersion, request: Extract<DecisionRequest, { decision: "review" }>, context: DecideContext): DecideResult {
  const keywords = request.change?.keywords;
  const changed = keywords !== undefined && JSON.stringify(keywords) !== row.keywords;
  if (!changed) {
    insertDecision(db, { rule_id: row.rule_id, version: request.version, kind: "review", reason: request.reason ?? null, new_version: null }, context);
    return { ok: true, decided: { ref: ruleRef(row.rule_id, row.version), status: "confirmed", refs: [ruleRef(row.rule_id, row.version)], wroteVersions: false } };
  }
  const next = nextVersion(row, context, { status: "confirmed", keywords: JSON.stringify(keywords), reason: request.reason ?? "reviewed" });
  insertVersion(db, next);
  insertDecision(db, { rule_id: row.rule_id, version: request.version, kind: "review", reason: request.reason ?? null, new_version: next.version }, context);
  reindexRule(db, row.rule_id, context.lexical);
  return { ok: true, decided: { ref: ruleRef(row.rule_id, next.version), status: "confirmed", refs: [ruleRef(row.rule_id, next.version)], wroteVersions: true } };
}

/** How a person's decision closes an open ask: `review` confirms an adopted rule, `revoke` ends a confirmed one. */
const ASK_OUTCOME: Readonly<Record<DecisionRequest["decision"], "confirmed" | "rejected">> = {
  confirm: "confirmed",
  review: "confirmed",
  reject: "rejected",
  revoke: "rejected",
};

/**
 * Section 6.4 for a rule in an admitted scope: state checks in contract order, then the new
 * version(s), the `decision` row and the FTS rows. The only writer of `confirmed`, `rejected` and
 * `superseded`. Runs in one transaction; callers log the access inside an enclosing transaction.
 */
export function decide(db: Db, ruleId: string, request: DecisionRequest, context: DecideContext): DecideResult {
  return db.transaction((): DecideResult => {
    const result = decideRule(db, ruleId, request, context);
    if (!result.ok) return result;
    releaseLinksAt(db, { ...context.structure, now: context.now }, ruleRef(ruleId));
    // The open ask of the rule ends with this person's decision, the one just written (§17.6), also from bulk.
    const decisionId = db.prepare("SELECT max(id) FROM decision WHERE rule_id = ?").pluck().get(ruleId) as number;
    closeAsks(db, ruleId, { outcome: ASK_OUTCOME[request.decision], decisionId, closedBy: context.grantId, at: context.now.toISOString() });
    return result;
  })();
}

function decideRule(db: Db, ruleId: string, request: DecisionRequest, context: DecideContext): DecideResult {
  return db.transaction((): DecideResult => {
    const row = current(db, ruleId);
    if (row === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
    if (tombstoneOf(db, ruleRef(ruleId)) !== undefined) return { ok: false, error: { status: 409, code: "redacted" } };
    if (row.status === "rejected" || row.status === "superseded") return conflict("already-decided", row);
    if (request.version !== row.version) return conflict("version-outdated", row);
    // Replaced (D393, D410): the decision goes to the successor, or nothing is left to decide without one.
    const successor = successorOf(db, ruleId);
    if (successor !== undefined) {
      if (successor.id === null || successor.version === null) return { ok: false, error: { status: 409, code: "source-version-replaced" } };
      // Absorbed as evidence (V9): the statement it corroborates is confirmed, nothing is left to decide here.
      const code = successor.cause === "corroborated" ? "corroborated" : "proposed-again";
      return { ok: false, error: { status: 409, code, current: ruleRef(successor.id, successor.version) } };
    }
    switch (request.decision) {
      case "confirm":
        if (row.status === "confirmed") return conflict("already-decided", row);
        // The evidence or the replaced rule is gone; reject stays possible (docs/redaction.md 3.4).
        if (tombstoneOf(db, sourceRef(row.source_id)) !== undefined) return { ok: false, error: { status: 409, code: "redacted" } };
        if (row.supersedes !== null && tombstoneOf(db, ruleRef(row.supersedes)) !== undefined) return { ok: false, error: { status: 409, code: "redacted" } };
        return confirm(db, row, request, context);
      case "reject":
        return row.status === "confirmed" ? conflict("already-decided", row) : reject(db, row, request, context);
      case "revoke":
        return row.status === "proposed" ? invalid("a proposal cannot be revoked") : revoke(db, row, request, context);
      case "review":
        return row.status === "proposed" ? invalid("a proposal cannot be reviewed") : review(db, row, request, context);
    }
  })();
}

export interface EntryStateWrite {
  /** The full stored `details` of the new version, as JSON. */
  details: string;
  /** Names the state and its cause. */
  reason: string;
  /** Who caused it: a person's grant, a source ref, an event or the handoff path. */
  changedBy: string;
}

export type EntryStateWritten = { ok: true; ref: string } | { ok: false; code: "not-found" | "redacted" | "not-confirmed" | "not-owner-field" };

/** The fields of `details` only their owner path writes (docs/memory.md §3); a state change may touch nothing else. */
const OWNER_FIELDS: ReadonlySet<string> = new Set(["state", "handoff", "answered_by"]);

function onlyOwnerFields(before: string | null, after: string): boolean {
  if (before === null) return false;
  const old = JSON.parse(before) as Record<string, unknown>;
  const next = JSON.parse(after) as unknown;
  if (next === null || typeof next !== "object" || Array.isArray(next)) return false;
  const changed = next as Record<string, unknown>;
  const keys = new Set([...Object.keys(old), ...Object.keys(changed)]);
  return [...keys].every((key) => OWNER_FIELDS.has(key) ? key in old && key in changed : JSON.stringify(old[key]) === JSON.stringify(changed[key]));
}

/**
 * A state or handoff change of a commitment or question (docs/memory.md §3): the current confirmed version
 * again, only `details` changed. No `decision` row: no person decided on the wording, and that table only
 * holds grant decisions and adoptions. The caller (`EntryStatePort`) proves the cause before it writes.
 */
export function writeEntryState(db: Db, ruleId: string, write: EntryStateWrite, context: { now: Date; lexical: LexicalOptions }): EntryStateWritten {
  return db.transaction((): EntryStateWritten => {
    const row = current(db, ruleId);
    if (row === undefined) return { ok: false, code: "not-found" };
    if (tombstoneOf(db, ruleRef(ruleId)) !== undefined) return { ok: false, code: "redacted" };
    if (row.status !== "confirmed") return { ok: false, code: "not-confirmed" };
    if (!onlyOwnerFields(row.details, write.details)) return { ok: false, code: "not-owner-field" };
    const next = nextVersion(row, { grantId: write.changedBy, now: context.now }, { status: "confirmed", details: write.details, reason: write.reason });
    insertVersion(db, next);
    reindexRule(db, ruleId, context.lexical);
    return { ok: true, ref: ruleRef(ruleId, next.version) };
  })();
}
