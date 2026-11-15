import type { StructureException } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import { findSecrets } from "../../decision/policy/secrets.js";
import { parseEndpoint } from "../../graph/ids.js";
import { normalize, tokensOf, uniqueKey } from "../../graph/normalize.js";
import { aliasesOf, isClear, loadEntity, pendingVersions, type EntityRow, type EntityStatus } from "../../graph/read.js";
import { findCandidates, MIN_SCORE } from "../../graph/resolve.js";
import { isSealedSubject } from "../../sealed/subjects.js";
import { detectInjectionSignals } from "../../security/injection-signals.js";
import { hasUnusualCharacter, hasMixedScript } from "../../text/skeleton.js";

/*
 * Mandatory exceptions of structure adoption (docs/structure-adoption.md §3, ruleset `s3`).
 * Deterministic and read-only: no model, no tool input decides, and nothing here writes.
 */

export const STRUCTURE_RULESET = "s3";

/** Same type, a name or new alias at least this alike: a person looks (contract constant, §3). */
export const REVIEW_SCORE = 0.7;
/** A link its own author is unsure of is not adopted. */
export const MIN_ADOPT_CONFIDENCE = 0.5;

/**
 * An end of a link is not settled: a proposed (or waiting) entry, or an entity no person confirmed and
 * the policy did not adopt. `src/config/approval.ts` of package `kinds` names it `LINK_END_EXCEPTIONS`;
 * until that lands the literal stands here, and the union stays valid once it does.
 */
export type LinkEndException = "end-unconfirmed";
export type PolicyException = StructureException | LinkEndException;

export interface StructureClassification {
  exceptions: PolicyException[];
  /** Signal ids, never text. */
  detector: string[];
}

function scan(found: Set<PolicyException>, detector: Set<string>, texts: readonly string[]): void {
  const present = texts.filter((t) => t.length > 0);
  if (findSecrets(present).length > 0) found.add("secret");
  for (const text of present) {
    for (const signal of detectInjectionSignals(text)) {
      found.add("injection");
      detector.add(signal.id);
    }
  }
}

/** Only what is known to read as Latin adopts on its own: anything else may imitate a name no search would find, so a person looks. */
function checkScripts(found: Set<PolicyException>, detector: Set<string>, names: readonly string[]): void {
  const signal = names.some((name) => hasMixedScript(name)) ? "mixed-script" : names.some((name) => hasUnusualCharacter(name)) ? "unusual-character" : null;
  if (signal === null) return;
  found.add("uncertain");
  detector.add(signal);
}

function result(found: ReadonlySet<PolicyException>, detector: ReadonlySet<string>): StructureClassification {
  return { exceptions: [...found], detector: [...detector] };
}

function tokensSubset(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0 || a.length === b.length) return false;
  const [small, large] = a.length < b.length ? [a, b] : [b, a];
  const bigger = new Set(large);
  return small.every((token) => bigger.has(token));
}

/**
 * Another live entity of the type that looks the same: alike names, or for a person a name inside the other's.
 * Across types only the same skeleton counts: `Асmе` as a person beside the organisation `Acme` reads as one name
 * to the eye, and a type is no proof of difference.
 */
function looksDuplicate(db: Db, id: string, type: string, names: readonly string[]): boolean {
  const exclude = new Set([id]);
  for (const name of names) {
    const key = normalize(name);
    if (key === "") continue;
    const candidates = findCandidates(db, key, { type, exclude, minScore: MIN_SCORE });
    if (candidates.some((c) => c.score >= REVIEW_SCORE)) return true;
    if (type === "person" && personSubset(db, id, key)) return true;
    if (sameSkeletonElsewhere(db, exclude, type, name, key)) return true;
  }
  return false;
}

/** A live entity of another type whose name or alias has the same skeleton as `name`. */
function sameSkeletonElsewhere(db: Db, exclude: ReadonlySet<string>, type: string, name: string, key: string): boolean {
  const wanted = uniqueKey(name);
  return findCandidates(db, key, { exclude, minScore: 1 }).some(
    (c) => c.type !== type && [c.name, ...c.aliases].some((other) => uniqueKey(other) === wanted),
  );
}

/** The trigram recall misses a short first name against a long full name, so persons are read directly. */
function personSubset(db: Db, id: string, key: string): boolean {
  const tokens = tokensOf(key);
  const rows = db.prepare("SELECT id, name, aliases FROM entity_current WHERE type = 'person' AND status <> 'archived' AND id <> ?").all(id) as {
    id: string;
    name: string;
    aliases: string;
  }[];
  return rows.some((row) => [row.name, ...aliasesOf(row)].some((other) => tokensSubset(tokens, tokensOf(normalize(other)))));
}

interface NameRow {
  name: string;
  aliases: string;
}

const namesOf = (row: NameRow): string[] => [row.name, ...aliasesOf(row)].map(normalize);
const aliasKeys = (aliases: string | null): string[] => (aliases === null ? [] : aliasesOf({ aliases }).map(normalize));

/**
 * What a person said no to among the names of a type (§3): what a reverted version brought in, not what
 * it merely kept, and every name an entity a person archived ever had. Name and aliases count apart: an
 * alias that became the name is a new name. What a version brought in is read literally, since a look-alike
 * folds to the key of the name it imitates; the set holds keys, so that it also stops the next spelling.
 */
function takenBackNames(db: Db, type: string): Set<string> {
  const keys = new Set<string>();
  const reverted = db
    .prepare(
      `SELECT v.name, v.aliases, p.name AS before_name, p.aliases AS before_aliases
         FROM review r JOIN entity_version v ON r.target = 'entity/' || v.id || '@' || v.version
         LEFT JOIN entity_version p ON p.id = v.id AND p.version = v.version - 1
        WHERE r.verdict = 'revert' AND v.type = ?`,
    )
    .all(type) as (NameRow & { before_name: string | null; before_aliases: string | null })[];
  for (const row of reverted) {
    if (row.before_name !== row.name) keys.add(normalize(row.name));
    const kept = new Set(row.before_aliases === null ? [] : aliasesOf({ aliases: row.before_aliases }));
    for (const alias of aliasesOf(row)) if (!kept.has(alias)) keys.add(normalize(alias));
  }
  const archived = db
    .prepare(
      `SELECT v.name, v.aliases FROM entity_current c JOIN entity_version v ON v.id = c.id
        WHERE c.status = 'archived' AND c.change IN ('revert', 'archive') AND v.type = ?`,
    )
    .all(type) as NameRow[];
  for (const row of archived) for (const key of namesOf(row)) keys.add(key);
  return keys;
}

function nameWasTakenBack(db: Db, type: string, names: readonly string[]): boolean {
  if (names.length === 0) return false;
  const keys = takenBackNames(db, type);
  return names.some((name) => keys.has(normalize(name)));
}

/** A reverted version of this entity removed this alias: the same removal is the same change. */
function removalWasReverted(db: Db, id: string, removed: readonly string[]): boolean {
  if (removed.length === 0) return false;
  const wanted = new Set(removed.map(normalize));
  const rows = db
    .prepare(
      `SELECT v.aliases, p.aliases AS before_aliases FROM entity_version v JOIN review r ON r.target = 'entity/' || v.id || '@' || v.version
         JOIN entity_version p ON p.id = v.id AND p.version = v.version - 1
        WHERE v.id = ? AND r.verdict = 'revert'`,
    )
    .all(id) as { aliases: string; before_aliases: string }[];
  return rows.some((row) => {
    const left = new Set(aliasKeys(row.aliases));
    return aliasKeys(row.before_aliases).some((key) => !left.has(key) && wanted.has(key));
  });
}

/** At or below a place. */
const AT_OR_BELOW = (place: string): string => `(${place} IS @to OR EXISTS (SELECT 1 FROM entity_closure t WHERE t.ancestor_id = ${place} AND t.descendant_id = @to))`;

/** A reverted move of this entity went to this place or above it. A revert of something else on the way says nothing about the place. */
function moveWasReverted(db: Db, id: string, to: string | null): boolean {
  const hit = db
    .prepare(
      `SELECT 1 AS hit FROM entity_version v JOIN review r ON r.target = 'entity/' || v.id || '@' || v.version
        WHERE v.id = @id AND v.change = 'move' AND r.verdict = 'revert' AND ${AT_OR_BELOW("v.parent_id")} LIMIT 1`,
    )
    .get({ id, to });
  return hit !== undefined;
}

/** Requests the moved subtree has a part of, part as of the request: from the moved side, so a small move stays cheap. */
const REQUESTS_OF_MOVED = `entity_closure c JOIN move_request_member b ON b.entity_id = c.descendant_id JOIN move_request m ON m.id = b.request_id
  WHERE c.ancestor_id = @id`;

/** A person declined moving a part of this to this place or above it: neither a split nor a stop on the way undoes a no (§5). */
function moveWasDeclined(db: Db, id: string, to: string | null): boolean {
  return db.prepare(`SELECT 1 AS hit FROM ${REQUESTS_OF_MOVED} AND m.status = 'declined' AND (m.to_parent IS @to OR (m.holds_below = 1 AND ${AT_OR_BELOW("m.to_parent")})) LIMIT 1`).get({ id, to }) !== undefined;
}

/**
 * A person is being asked about a large move with a part of this in it: this move waits for that answer. A request on a
 * redacted entity leaves the list and is never decided (docs/redaction.md §2), so no answer comes and it asks nothing.
 */
function moveIsAsked(db: Db, id: string): boolean {
  const open = `m.status = 'open' AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || m.entity_id)`;
  return db.prepare(`SELECT 1 AS hit FROM ${REQUESTS_OF_MOVED} AND ${open} LIMIT 1`).get({ id }) !== undefined;
}

function parentUnsettled(db: Db, parentId: string): boolean {
  const row = db.prepare("SELECT status FROM entity_version WHERE id = ? ORDER BY version DESC LIMIT 1").get(parentId) as { status: EntityStatus } | undefined;
  return row === undefined || !isClear(db, { id: parentId, status: row.status });
}

export interface CreateFacts {
  id: string;
  type: string;
  name: string;
  aliases: readonly string[];
  parentId: string | null;
  reason: string | null;
  evidence: string | null;
  /** `force` overrode similar entities. */
  overridden: boolean;
}

export function classifyCreate(db: Db, facts: CreateFacts): StructureClassification {
  const found = new Set<StructureException>();
  const detector = new Set<string>();
  if (facts.overridden || looksDuplicate(db, facts.id, facts.type, [facts.name, ...facts.aliases])) found.add("duplicate");
  if (facts.parentId === null) found.add("scope-question");
  else if (parentUnsettled(db, facts.parentId)) found.add("parent-unconfirmed");
  if (nameWasTakenBack(db, facts.type, [facts.name, ...facts.aliases])) found.add("reverted-before");
  checkScripts(found, detector, [facts.name, ...facts.aliases]);
  scan(found, detector, [facts.name, ...facts.aliases, facts.reason ?? "", facts.evidence ?? ""]);
  return result(found, detector);
}

export interface MoveFacts {
  row: EntityRow;
  /** The version the move wrote; the earlier ones may wait. */
  version: number;
  fromParent: string | null;
  toParent: string | null;
  reason: string;
}

export function classifyMove(db: Db, facts: MoveFacts): StructureClassification {
  const found = new Set<StructureException>();
  const detector = new Set<string>();
  if (facts.toParent === null || facts.fromParent === null) found.add("scope-question");
  if (facts.toParent !== null && parentUnsettled(db, facts.toParent)) found.add("parent-unconfirmed");
  if (pendingVersions(db, facts.row.id).some((v) => v < facts.version)) found.add("earlier-pending");
  if (moveIsAsked(db, facts.row.id)) found.add("large-subtree");
  if (moveWasReverted(db, facts.row.id, facts.toParent) || moveWasDeclined(db, facts.row.id, facts.toParent)) found.add("reverted-before");
  scan(found, detector, [facts.reason]);
  return result(found, detector);
}

export interface UpdateFacts {
  row: EntityRow;
  version: number;
  renamed: boolean;
  name: string;
  added: readonly string[];
  removed: readonly string[];
  reason: string;
  overridden: boolean;
  subtreeSize: number;
  subtreeMaxNodes: number;
}

export function classifyUpdate(db: Db, facts: UpdateFacts): StructureClassification {
  const found = new Set<StructureException>();
  const detector = new Set<string>();
  const names = [...(facts.renamed ? [facts.name] : []), ...facts.added];
  if (facts.row.parent_id === null) found.add("scope-question");
  if (facts.overridden || looksDuplicate(db, facts.row.id, facts.row.type, names)) found.add("duplicate");
  if (facts.renamed && facts.subtreeSize > facts.subtreeMaxNodes) found.add("large-subtree");
  if (facts.renamed && isSealedSubject(db, facts.row.id)) found.add("sealed-subject");
  if (pendingVersions(db, facts.row.id).some((v) => v < facts.version)) found.add("earlier-pending");
  if (nameWasTakenBack(db, facts.row.type, names) || removalWasReverted(db, facts.row.id, facts.removed)) found.add("reverted-before");
  checkScripts(found, detector, names);
  scan(found, detector, [...names, facts.reason]);
  return result(found, detector);
}

export interface LinkFacts {
  from: string;
  to: string;
  type: string;
  /** Null for a link that follows a proposal (D416): no number, so nothing below the minimum. */
  confidence: number | null;
  reason: string;
  evidence: string | null;
}

/** A person rejected a link between these two, in either direction and of any type (§3). */
function linkWasRejected(db: Db, from: string, to: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS hit FROM link l JOIN review r ON r.target = 'link/' || l.id
          WHERE r.verdict = 'reject' AND ((l.from_ref = @from AND l.to_ref = @to) OR (l.from_ref = @to AND l.to_ref = @from)) LIMIT 1`,
      )
      .get({ from, to }) !== undefined
  );
}

/** A rule end still proposed, or an entity end not settled: the link waits for it like a child for its parent. */
function endUnconfirmed(db: Db, ref: string): boolean {
  const end = parseEndpoint(ref);
  if (end?.kind === "rule") {
    const row = db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(end.id) as { status: string } | undefined;
    return row === undefined || row.status === "proposed";
  }
  if (end?.kind === "entity") return parentUnsettled(db, end.id);
  return false;
}

/** Rule ends a person rejected: a link to one never stands, so it cannot be confirmed (it falls away from the queue). */
export function rejectedEnds(db: Db, from: string, to: string): string[] {
  return [from, to].filter((ref) => {
    const end = parseEndpoint(ref);
    if (end?.kind !== "rule") return false;
    const row = db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(end.id) as { status: string } | undefined;
    return row?.status === "rejected";
  });
}

/** The ends that do not stand yet: what a person settles before a link alone can be judged, like a child's parent. */
export function unsettledEnds(db: Db, from: string, to: string): string[] {
  return [from, to].filter((end) => endUnconfirmed(db, end));
}

/** An entity end that is the current subject of a sealed version (architecture.md §16.4). */
function sealedEnd(db: Db, ref: string): boolean {
  const end = parseEndpoint(ref);
  return end?.kind === "entity" && isSealedSubject(db, end.id);
}

export function classifyLink(db: Db, facts: LinkFacts): StructureClassification {
  const found = new Set<PolicyException>();
  const detector = new Set<string>();
  if (facts.type === "same_as") found.add("duplicate");
  if (facts.type === "same_as" && [facts.from, facts.to].some((ref) => sealedEnd(db, ref))) found.add("sealed-subject");
  if (facts.type === "contradicts") found.add("contradiction");
  if (facts.confidence !== null && facts.confidence < MIN_ADOPT_CONFIDENCE) found.add("uncertain");
  if (linkWasRejected(db, facts.from, facts.to)) found.add("reverted-before");
  if (endUnconfirmed(db, facts.from) || endUnconfirmed(db, facts.to)) found.add("end-unconfirmed");
  scan(found, detector, [facts.reason, facts.evidence ?? ""]);
  return result(found, detector);
}

interface StoredVersion {
  name: string;
  aliases: string;
  parent_id: string | null;
  evidence: string | null;
  change: string;
  reason: string | null;
}

function reclassifyVersion(db: Db, id: string, version: number, subtreeMaxNodes: number): StructureClassification | null {
  const select = "SELECT name, aliases, parent_id, evidence, change, reason FROM entity_version WHERE id = ? AND version = ?";
  const stored = db.prepare(select).get(id, version) as StoredVersion | undefined;
  const row = loadEntity(db, id);
  if (stored === undefined || row === undefined || row.status === "archived") return null;
  const reason = stored.reason ?? "";
  if (stored.change === "create") {
    return classifyCreate(db, { id, type: row.type, name: stored.name, aliases: aliasesOf(stored), parentId: stored.parent_id, reason: stored.reason, evidence: stored.evidence, overridden: true });
  }
  const before = db.prepare(select).get(id, version - 1) as StoredVersion | undefined;
  if (before === undefined) return null;
  if (stored.change === "move") {
    return classifyMove(db, { row, version, fromParent: before.parent_id, toParent: stored.parent_id, reason });
  }
  const kept = new Set(aliasesOf(before));
  const left = new Set(aliasesOf(stored));
  const { size } = db.prepare("SELECT count(*) AS size FROM entity_closure WHERE ancestor_id = ?").get(id) as { size: number };
  return classifyUpdate(db, {
    row,
    version,
    renamed: stored.name !== before.name,
    name: stored.name,
    added: aliasesOf(stored).filter((alias) => !kept.has(alias)),
    removed: [...kept].filter((alias) => !left.has(alias)),
    reason,
    overridden: true,
    subtreeSize: size,
    subtreeMaxNodes,
  });
}

/**
 * §6: what holds for a waiting item now, from what is stored; null when it is gone (archived, ended).
 * `duplicate` is not asked again: whatever came after this item carried it itself when it was written.
 * So the facts say `overridden`, which skips that search, the dear part of a judgement, and the result is dropped.
 */
export function reclassify(db: Db, target: string, subtreeMaxNodes: number): StructureClassification | null {
  const now = classifyStored(db, target, subtreeMaxNodes);
  return now === null ? null : { ...now, exceptions: now.exceptions.filter((e) => e !== "duplicate") };
}

function endArchived(db: Db, ref: string): boolean {
  if (!ref.startsWith("entity/")) return false;
  const row = db.prepare("SELECT status FROM entity_version WHERE id = ? ORDER BY version DESC LIMIT 1").get(ref.slice("entity/".length)) as { status: EntityStatus } | undefined;
  return row?.status === "archived";
}

function classifyStored(db: Db, target: string, subtreeMaxNodes: number): StructureClassification | null {
  // What a tombstone took holds no text to judge and is never adopted (docs/redaction.md 3.6).
  if (db.prepare("SELECT 1 AS hit FROM redaction WHERE target = ?").get(target.replace(/@\d+$/, "")) !== undefined) return null;
  const version = /^entity\/(.+)@(\d+)$/.exec(target);
  if (version !== null) return reclassifyVersion(db, version[1] ?? "", Number(version[2]), subtreeMaxNodes);
  const link = db
    .prepare("SELECT from_ref, to_ref, type, confidence, reason, evidence FROM link WHERE 'link/' || id = ? AND valid_to IS NULL")
    .get(target) as { from_ref: string; to_ref: string; type: string; confidence: number | null; reason: string | null; evidence: string | null } | undefined;
  if (link === undefined || endArchived(db, link.from_ref) || endArchived(db, link.to_ref)) return null;
  return classifyLink(db, { from: link.from_ref, to: link.to_ref, type: link.type, confidence: link.confidence, reason: link.reason ?? "", evidence: link.evidence });
}
