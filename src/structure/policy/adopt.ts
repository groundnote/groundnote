import { DEFAULT_SUBTREE_MAX_NODES, effectivePolicy, type ApprovalConfig, type Mode, type StructureException } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import { dayBoundsInZone, dayInZone, todayIn } from "../../domain/time.js";
import { isClear, type EntityStatus } from "../../graph/read.js";
import type { Logger } from "../../log.js";
import { reclassify, STRUCTURE_RULESET, type StructureClassification } from "./classify.js";

/*
 * The only writer of `structure_classification` and `structure_adoption`
 * (docs/structure-adoption.md §2, §6). It writes no `entity_version`, `review` or `link` row (AT6b).
 * Runs inside the caller's transaction.
 */

export type StructureReason =
  | Exclude<StructureException, "injection" | "secret">
  | "review"
  | "mode"
  | "daily-limit";

const OUTWARD: Readonly<Record<StructureException, StructureReason>> = {
  "large-subtree": "large-subtree",
  duplicate: "duplicate",
  "scope-question": "scope-question",
  "parent-unconfirmed": "parent-unconfirmed",
  "earlier-pending": "earlier-pending",
  "reverted-before": "reverted-before",
  uncertain: "uncertain",
  contradiction: "contradiction",
  injection: "review",
  secret: "review",
};

export interface PolicyContext {
  approval: ApprovalConfig | undefined;
  scope: string;
  now: Date;
  zone: string;
  log: Logger;
}

/** What every structure answer gains (§2). */
export interface StructureOutcome {
  adoption: "auto" | "review";
  reasons: StructureReason[];
  marking: string | null;
}

interface Resolution {
  outcome: "auto" | "review";
  reasons: StructureReason[];
  basis: string;
}

function resolve(c: StructureClassification, mode: Mode, limitReached: boolean): Resolution {
  const first = c.exceptions[0];
  if (first !== undefined) {
    const reasons = new Set(c.exceptions.map((e) => OUTWARD[e]));
    if (mode === "manual") reasons.add("mode");
    return { outcome: "review", reasons: [...reasons], basis: `exception:${first}` };
  }
  if (mode === "manual") return { outcome: "review", reasons: ["mode"], basis: "mode-manual" };
  if (limitReached) return { outcome: "review", reasons: ["daily-limit"], basis: "daily-limit" };
  return { outcome: "auto", reasons: [], basis: `mode-${mode}` };
}

function adoptedToday(db: Db, context: PolicyContext): number {
  const { start, end } = dayBoundsInZone(todayIn(context.zone, context.now), context.zone);
  const row = db
    .prepare("SELECT count(*) AS n FROM structure_adoption WHERE decided_at >= ? AND decided_at < ?")
    .get(start.toISOString(), end.toISOString()) as { n: number };
  return row.n;
}

function limitOf(context: PolicyContext): number {
  return context.approval?.max_auto_structure_per_day ?? 0;
}

function grantLimitOf(context: PolicyContext): number {
  return context.approval?.max_auto_structure_per_grant_per_day ?? 0;
}

/** What a target stands for, by primary key: its author is who wrote the version or the link. */
const authorJoin = (target: string): string =>
  `LEFT JOIN entity_version v ON ${target} GLOB 'entity/*' AND v.id = substr(${target}, 8, instr(${target}, '@') - 8)
     AND v.version = CAST(substr(${target}, instr(${target}, '@') + 1) AS INTEGER)
   LEFT JOIN link l ON ${target} GLOB 'link/*' AND l.id = substr(${target}, 6)`;

/** Today's adoptions per author. A scope is one database, so this is per grant and scope. */
function adoptedByGrant(db: Db, context: PolicyContext): Map<string, number> {
  const { start, end } = dayBoundsInZone(todayIn(context.zone, context.now), context.zone);
  const rows = db
    .prepare(`SELECT coalesce(v.changed_by, l.created_by) AS author, count(*) AS n FROM structure_adoption a ${authorJoin("a.target")} WHERE a.decided_at >= ? AND a.decided_at < ? GROUP BY author`)
    .all(start.toISOString(), end.toISOString()) as { author: string; n: number }[];
  return new Map(rows.map((row) => [row.author, row.n]));
}

function authorOf(db: Db, target: string): string {
  const row = db.prepare(`SELECT coalesce(v.changed_by, l.created_by) AS author FROM (SELECT ? AS target) t ${authorJoin("t.target")}`).get(target) as { author: string };
  return row.author;
}

/** Once a day per scope: the newest item over a limit is from today. `limit` says which one, `count` is its own. */
function logLimit(db: Db, context: PolicyContext, count: number, limit: "scope" | "grant"): void {
  const { start } = dayBoundsInZone(todayIn(context.zone, context.now), context.zone);
  const newest = db.prepare("SELECT classified_at FROM structure_classification WHERE basis = 'daily-limit' ORDER BY id DESC LIMIT 1").get() as { classified_at: string } | undefined;
  if (newest !== undefined && newest.classified_at >= start.toISOString()) return;
  context.log.info("structure-daily-limit", { scope: context.scope, count, limit });
}

function record(db: Db, target: string, c: StructureClassification, r: Resolution, mode: Mode, context: PolicyContext): void {
  const at = context.now.toISOString();
  const classified = db
    .prepare(
      `INSERT INTO structure_classification (target, ruleset, mode, exceptions, detector, outcome, reasons, basis, classified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(target, STRUCTURE_RULESET, mode, JSON.stringify(c.exceptions), JSON.stringify(c.detector), r.outcome, JSON.stringify(r.reasons), r.basis, at);
  if (r.outcome !== "auto") return;
  db.prepare("INSERT INTO structure_adoption (target, classification_id, mode, decided_by, decided_at) VALUES (?, ?, ?, ?, ?)").run(
    target,
    Number(classified.lastInsertRowid),
    mode,
    `policy@${STRUCTURE_RULESET}`,
    at,
  );
}

export function autoMarking(context: Pick<PolicyContext, "now" | "zone">): string {
  return `auto-adopted on ${dayInZone(context.now, context.zone)}`;
}

/** §2 steps 3–5 for one written version or link; then what waits gets its turn (§6). */
export function settle(db: Db, target: string, classification: StructureClassification, context: PolicyContext): StructureOutcome {
  const { mode } = effectivePolicy({ approval: context.approval }, context.scope);
  const count = adoptedToday(db, context);
  const grants = adoptedByGrant(db, context);
  const author = authorOf(db, target);
  const spent = grants.get(author) ?? 0;
  const scopeReached = count >= limitOf(context);
  const resolution = resolve(classification, mode, scopeReached || spent >= grantLimitOf(context));
  if (resolution.basis === "daily-limit") logLimit(db, context, scopeReached ? count : spent, scopeReached ? "scope" : "grant");
  record(db, target, classification, resolution, mode, context);
  if (mode !== "manual") {
    const room = { left: limitOf(context) - adoptedToday(db, context), judgements: JUDGEMENTS_PER_WRITE, grants };
    if (resolution.outcome === "auto") {
      grants.set(author, spent + 1);
      markCleared(db, entityOf(target));
    }
    releaseCleared(db, room, mode, context);
    drain(db, room, mode, context);
  }
  return {
    adoption: resolution.outcome,
    reasons: resolution.reasons,
    marking: resolution.outcome === "auto" ? autoMarking(context) : null,
  };
}

const NOT_LATER_OR_REVIEWED = `NOT EXISTS (SELECT 1 FROM structure_classification n WHERE n.target = c.target AND n.id > c.id)
          AND NOT EXISTS (SELECT 1 FROM review r WHERE r.target = c.target)`;

const PARENT_ONLY = '["parent-unconfirmed"]';

function entityOf(target: string): string | null {
  return /^entity\/(.+)@\d+$/.exec(target)?.[1] ?? null;
}

/**
 * A machine's write pays for at most this many judgements, whatever waits (§6). Each one takes its item out of
 * the queue it was in, so what is left simply takes the next writes.
 */
const JUDGEMENTS_PER_WRITE = 25;

/** What one call may still do: adoptions the day has room for, judgements, and what each grant adopted today. */
interface Room {
  left: number;
  judgements: number;
  grants: Map<string, number>;
}

function judged(db: Db, target: string, context: PolicyContext): StructureClassification | null {
  try {
    return reclassify(db, target, context.approval?.subtree_max_nodes ?? DEFAULT_SUBTREE_MAX_NODES);
  } catch (error) {
    // As at intake: a failed classification adopts nothing, and neither this write nor a person's is held up (§3).
    context.log.error("structure-classify-error", { name: error instanceof Error ? error.name : "unknown" });
    return { exceptions: ["uncertain"], detector: [] };
  }
}

/**
 * One waiting item's turn: it is judged again, since what a person decided after it was written counts (§6).
 * Every outcome leaves the set it came from, so nothing can hide behind an item that stays: a child whose
 * author has reached its limit moves to the queue.
 */
function retry(db: Db, target: string, room: Room, mode: Mode, context: PolicyContext): void {
  room.judgements -= 1;
  const now = judged(db, target, context);
  if (now === null) {
    record(db, target, { exceptions: [], detector: [] }, { outcome: "review", reasons: ["review"], basis: "target-gone" }, mode, context);
    return;
  }
  const author = authorOf(db, target);
  const spent = room.grants.get(author) ?? 0;
  const resolution = resolve(now, mode, spent >= grantLimitOf(context));
  if (resolution.basis === "daily-limit") logLimit(db, context, spent, "grant");
  record(db, target, now, resolution, mode, context);
  if (resolution.outcome !== "auto") return;
  room.left -= 1;
  room.grants.set(author, spent + 1);
  markCleared(db, entityOf(target));
}

function statusOf(db: Db, id: string): EntityStatus | undefined {
  const row = db.prepare("SELECT status FROM entity_version WHERE id = ? ORDER BY version DESC LIMIT 1").get(id) as { status: EntityStatus } | undefined;
  return row?.status;
}

function childrenWaiting(db: Db, id: string, limit: number): { target: string }[] {
  return db
    .prepare(
      `SELECT c.target FROM entity_version v JOIN structure_classification c ON c.target = 'entity/' || v.id || '@' || v.version
        WHERE v.parent_id = ? AND c.exceptions = '${PARENT_ONLY}' AND ${NOT_LATER_OR_REVIEWED}
        ORDER BY c.id LIMIT ?`,
    )
    .all(id, limit) as { target: string }[];
}

/** This entity's state changed in a way that may clear the way for its children: they get their turn when there is room (§6). */
function markCleared(db: Db, id: string | null): void {
  if (id === null) return;
  const status = statusOf(db, id);
  if (status === undefined || !isClear(db, { id, status })) return;
  if (childrenWaiting(db, id, 1).length === 0) return;
  db.prepare("INSERT OR IGNORE INTO structure_release (parent_id) VALUES (?)").run(id);
}

/** Children of cleared parents, oldest parent first, as far as this call has room. A parent no longer clear leaves: its next change marks it again. */
function releaseCleared(db: Db, room: Room, mode: Mode, context: PolicyContext): void {
  while (room.left > 0 && room.judgements > 0) {
    const next = db.prepare("SELECT parent_id FROM structure_release ORDER BY seq LIMIT 1").get() as { parent_id: string } | undefined;
    if (next === undefined) return;
    const status = statusOf(db, next.parent_id);
    const take = Math.min(room.left, room.judgements);
    const children = status === undefined || !isClear(db, { id: next.parent_id, status }) ? [] : childrenWaiting(db, next.parent_id, take);
    if (children.length < take) db.prepare("DELETE FROM structure_release WHERE parent_id = ?").run(next.parent_id);
    for (const { target } of children) retry(db, target, room, mode, context);
  }
}

/**
 * The oldest items over the limit, as far as this write has room (§6). A grant at its limit is left out of the query, so
 * its backlog is neither judged, nor turned over under another grant's writes, nor in the way of what stands behind it.
 * A grant can still reach its limit during the loop, which is what the check inside it is for.
 */
function drain(db: Db, room: Room, mode: Mode, context: PolicyContext): void {
  const take = Math.min(room.left, room.judgements);
  if (take <= 0) return;
  const saturated = [...room.grants].filter(([, spent]) => spent >= grantLimitOf(context)).map(([grant]) => grant);
  const queued = db
    .prepare(
      `SELECT c.target, coalesce(v.changed_by, l.created_by) AS author FROM structure_classification c ${authorJoin("c.target")}
        WHERE c.basis = 'daily-limit' AND ${NOT_LATER_OR_REVIEWED}
          AND coalesce(v.changed_by, l.created_by) NOT IN (SELECT value FROM json_each(?)) ORDER BY c.id LIMIT ?`,
    )
    .all(JSON.stringify(saturated), take) as { target: string; author: string }[];
  for (const { target, author } of queued) {
    if (room.left <= 0 || room.judgements <= 0) return;
    if ((room.grants.get(author) ?? 0) < grantLimitOf(context)) retry(db, target, room, mode, context);
  }
}

/**
 * A person's decision on this entity may clear the way for its children (§6). Only the limit of the day bounds what
 * follows: a machine cannot trigger a person's decision, and the person sees the result at once. In mode `manual` it is
 * only noted, so the children get their turn if the scope changes back.
 */
export function releaseChildren(db: Db, context: PolicyContext, id: string): void {
  markCleared(db, id);
  const { mode } = effectivePolicy({ approval: context.approval }, context.scope);
  if (mode === "manual") return;
  const count = adoptedToday(db, context);
  const left = limitOf(context) - count;
  const room = { left, judgements: left, grants: adoptedByGrant(db, context) };
  releaseCleared(db, room, mode, context);
  // This decision is what reached the limit, with children left: once a day, like a write over the limit.
  if (left > 0 && room.left <= 0 && db.prepare("SELECT 1 AS hit FROM structure_release LIMIT 1").get() !== undefined) logLimit(db, context, count + left, "scope");
}
