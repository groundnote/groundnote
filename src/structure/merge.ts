import { MergeRecord, SplitRecord } from "../contracts/identity.js";
import type { Db } from "../db/connection.js";
import { tombstoneOf } from "../domain/redacted.js";
import { dayInZone } from "../domain/time.js";
import { entityRef, linkId, linkRef, parseEndpoint } from "../graph/ids.js";
import { copyLinkRow, endLink } from "../graph/links.js";
import { blockingDescendantCount, loadEntity, type EntityRow } from "../graph/read.js";
import { openMergeOf, toMergeRecord } from "../identity/current.js";
import { activeOf, endIdentifier, insertIdentifier, rowById, type IdentifierRow } from "../identity/store.js";
import { identifierId } from "../identity/store.js";
import { copyAdoption } from "./policy/adopt.js";
import { checkNewPlace, insertApprovalVersion, stateOf, type StructureContext } from "./review.js";

/*
 * Merge and split of entities (docs/memory.md §4, D301): always a person's decision on the approval page,
 * also as a batch. A merge ends every identifier and open link of the given-up entity and writes it anew on
 * the target with the standing it had (a person's review and the policy's adoption are copied, nothing
 * rises), archives the given-up entity and records exactly what moved. A split reads that record
 * backwards. Both are append-only and run in one transaction.
 */

export type MergeErrorCode = "not-found" | "same-entity" | "type-mismatch" | "archived" | "redacted" | "has-children" | "not-merged" | "version-outdated" | "duplicate-candidate" | "reason-missing" | "link-conflict" | "dismissal-size";

export interface MergeError {
  status: 400 | 404 | 409;
  code: MergeErrorCode;
  remedy: string;
  current?: string;
}

const MERGE_ERRORS: Readonly<Record<MergeErrorCode, { status: MergeError["status"]; remedy: string }>> = {
  "not-found": { status: 404, remedy: "Reload the page; the entity or merge is not in this scope." },
  "same-entity": { status: 400, remedy: "Pick two different entities." },
  "type-mismatch": { status: 409, remedy: "Entities of two types are one only when you choose to merge across types; a person and a non-person never. Choose it, or link them instead." },
  archived: { status: 409, remedy: "One of the two is archived or already merged. Merge into what stands for it now." },
  redacted: { status: 409, remedy: "One of the two was deleted for good; nothing can change it any more." },
  "has-children": { status: 409, remedy: "Move the children of the entity you give up first, then merge." },
  "not-merged": { status: 409, remedy: "This entity has no merge to undo." },
  "version-outdated": { status: 409, remedy: "The entity changed after the merge. Reload the page and decide again." },
  "duplicate-candidate": { status: 409, remedy: "An entity of the same type and name now lives at the old place (see current). Rename or move one of them first." },
  "reason-missing": { status: 400, remedy: "Give a reason in one sentence." },
  "link-conflict": { status: 409, remedy: "Both hold the same link (see current) with a different decision. Decide that link first, then merge." },
  "dismissal-size": { status: 400, remedy: "Name 2 to 51 different entities of one scope." },
};

export type MergeResult<T> = { ok: true; value: T } | { ok: false; error: MergeError };

function failure(code: MergeErrorCode, current?: string): { ok: false; error: MergeError } {
  const known = MERGE_ERRORS[code];
  return { ok: false, error: { status: known.status, code, remedy: known.remedy, ...(current === undefined ? {} : { current }) } };
}

export interface MergeRequest {
  from: string;
  into: string;
  reason: string;
  /** A person chose to merge two types (D383): the target keeps its type; a person never merges with a non-person. */
  acrossTypes?: boolean;
}

export interface Merged {
  merge: string;
  record: MergeRecord;
  /** The archive version of the given-up entity, the target, every moved identifier and link. */
  refs: string[];
}

interface LinkRow {
  seq: number;
  id: string;
  from_ref: string;
  to_ref: string;
  type: string;
  origin: string;
  confidence: number | null;
  follows_proposal: 0 | 1;
  reason: string | null;
  evidence: string | null;
  valid_from: string;
  created_at: string;
  created_by: string;
}

const MOVE = ">";

function openLinksOf(db: Db, ref: string): LinkRow[] {
  const rows = db
    .prepare(
      `SELECT seq, id, from_ref, to_ref, type, origin, confidence, follows_proposal, reason, evidence, valid_from, created_at, created_by FROM link
        WHERE (from_ref = @ref OR to_ref = @ref) AND valid_to IS NULL ORDER BY seq`,
    )
    .all({ ref }) as LinkRow[];
  return rows.filter((link) => !erased(db, link));
}

/** The link or an end was deleted for good; an attachment counts as its source (docs/redaction.md 3.4). */
function erased(db: Db, link: { id: string; from_ref: string; to_ref: string }): boolean {
  const target = (ref: string): string => {
    const end = parseEndpoint(ref);
    return end?.kind === "attachment" ? `source/${end.sourceId}` : ref;
  };
  return [linkRef(link.id), target(link.from_ref), target(link.to_ref)].some((t) => tombstoneOf(db, t) !== undefined);
}

function linkById(db: Db, id: string): (LinkRow & { valid_to: string | null }) | undefined {
  return db.prepare("SELECT * FROM link WHERE id = ?").get(id) as (LinkRow & { valid_to: string | null }) | undefined;
}

/** A copy of `row` between other ends, with the review and the adoption it stood on. */
function copyLink(db: Db, scope: string, row: LinkRow, ends: { from: string; to: string }, standingOf: string): string {
  const id = copyLinkRow(db, scope, row, ends);
  copyStanding(db, scope, linkRef(standingOf), linkRef(id));
  return id;
}

/**
 * A person's review, else the policy's adoption, written again for the copy: the standing moves, never rises. The copy
 * has `via = 'copy'`, which never confirms a name (architecture.md §16.4, B1).
 */
function copyStanding(db: Db, scope: string, from: string, to: string): void {
  const review = db.prepare("SELECT verdict, decided_by, decided_by_identity, decided_at, reason FROM review WHERE target = ?").get(from) as
    | { verdict: string; decided_by: string; decided_by_identity: string; decided_at: string; reason: string | null }
    | undefined;
  if (review === undefined) {
    copyAdoption(db, from, to);
    return;
  }
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM review").get() as { seq: number };
  db.prepare(
    `INSERT INTO review (seq, id, target, verdict, decided_by, decided_by_identity, decided_at, reason, new_version, via)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'copy')`,
  ).run(seq, `${scope}-r${String(seq).padStart(4, "0")}`, to, review.verdict, review.decided_by, review.decided_by_identity, review.decided_at, review.reason);
}

/** A person's verdict, else the policy's adoption, else nothing: what a link stands on. */
function standingOf(db: Db, id: string): string | null {
  const review = db.prepare("SELECT verdict FROM review WHERE target = ?").get(linkRef(id)) as { verdict: string } | undefined;
  if (review !== undefined) return review.verdict;
  return db.prepare("SELECT 1 FROM structure_adoption WHERE target = ?").get(linkRef(id)) === undefined ? null : "adopted";
}

/** The same link would land on a twin the target holds with another decision: one would be lost, so a person decides. */
function conflictingTwin(db: Db, fromId: string, intoId: string): string | undefined {
  const fromRef = entityRef(fromId);
  const intoRef = entityRef(intoId);
  for (const row of openLinksOf(db, fromRef)) {
    const ends = { from: row.from_ref === fromRef ? intoRef : row.from_ref, to: row.to_ref === fromRef ? intoRef : row.to_ref };
    if (ends.from === ends.to) continue;
    const twin = openLink(db, ends.from, row.type, ends.to);
    if (twin !== undefined && standingOf(db, twin) !== standingOf(db, row.id)) return twin;
  }
  return undefined;
}

function openLink(db: Db, from: string, type: string, to: string): string | undefined {
  const row = db.prepare("SELECT id FROM link WHERE from_ref = ? AND type = ? AND to_ref = ? AND valid_to IS NULL").get(from, type, to) as { id: string } | undefined;
  return row?.id;
}

function copyIdentifier(db: Db, context: StructureContext, row: IdentifierRow & { value: string }, entityId: string): string {
  return insertIdentifier(db, context.scope, context.now, {
    entityId,
    kind: row.kind,
    system: row.system,
    value: row.value,
    roleAddress: row.role_address === 1,
    origin: row.origin,
    evidence: row.evidence ?? "moved",
    displayName: row.display_name,
    createdBy: row.created_by,
  });
}

function nextId(db: Db, table: "entity_merge" | "entity_split", scope: string, letter: "m" | "s"): { seq: number; id: string } {
  const { seq } = db.prepare(`SELECT coalesce(max(seq), 0) + 1 AS seq FROM ${table}`).get() as { seq: number };
  return { seq, id: `${scope}-${letter}${String(seq).padStart(4, "0")}` };
}

function checkPair(db: Db, request: MergeRequest): MergeResult<{ from: EntityRow; into: EntityRow }> {
  if (request.reason.trim() === "") return failure("reason-missing");
  if (request.from === request.into) return failure("same-entity");
  const from = loadEntity(db, request.from);
  const into = loadEntity(db, request.into);
  if (from === undefined || into === undefined) return failure("not-found");
  for (const row of [from, into]) {
    if (tombstoneOf(db, entityRef(row.id)) !== undefined) return failure("redacted", entityRef(row.id));
    if (row.status === "archived") return failure("archived", entityRef(row.id));
  }
  const acrossAllowed = request.acrossTypes === true && (from.type === "person") === (into.type === "person");
  if (from.type !== into.type && !acrossAllowed) return failure("type-mismatch");
  if (blockingDescendantCount(db, from.id) > 0) return failure("has-children", entityRef(from.id, from.version));
  const conflict = conflictingTwin(db, from.id, into.id);
  if (conflict !== undefined) return failure("link-conflict", linkRef(conflict));
  return { ok: true, value: { from, into } };
}

function mergeOne(db: Db, request: MergeRequest, context: StructureContext): MergeResult<Merged> {
  const checked = checkPair(db, request);
  if (!checked.ok) return checked;
  const { from, into } = checked.value;
  const { seq, id } = nextId(db, "entity_merge", context.scope, "m");
  const cause = `merge:${id}`;
  const fromRef = entityRef(from.id);
  const intoRef = entityRef(into.id);

  const identifiers = activeOf(db, from.id).flatMap((row) => {
    if (row.value === null) return [];
    endIdentifier(db, row.id, context.now, cause);
    return [`${row.id}${MOVE}${copyIdentifier(db, context, { ...row, value: row.value }, into.id)}`];
  });

  const links = openLinksOf(db, fromRef).map((row) => {
    endLink(db, row.id, context.now);
    const ends = { from: row.from_ref === fromRef ? intoRef : row.from_ref, to: row.to_ref === fromRef ? intoRef : row.to_ref };
    // A link between the two ends with the merge, and one the target already has stays where it is.
    if (ends.from === ends.to || openLink(db, ends.from, row.type, ends.to) !== undefined) return `${row.id}${MOVE}`;
    return `${row.id}${MOVE}${copyLink(db, context.scope, row, ends, row.id)}`;
  });

  const reason = request.reason.trim();
  // The person's words stay in the merge record, which a tombstone of either entity reaches; the version only points there.
  const version = insertApprovalVersion(db, context, from, { ...stateOf(from), status: "archived", valid_to: dayInZone(context.now, context.zone) }, "archive", `merged into ${into.id} (${id})`);
  const moved = { identifiers, links };
  db.prepare(
    `INSERT INTO entity_merge (seq, id, from_id, into_id, from_version, decided_by, decided_by_identity, decided_at, reason, moved)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(seq, id, from.id, into.id, version, context.grantId, context.identity, context.now.toISOString(), reason, JSON.stringify(moved));
  const record = MergeRecord.parse({ from: fromRef, into: intoRef, by: context.grantId, at: context.now.toISOString(), reason, moved });
  const written = [...identifiers, ...links].flatMap((pair) => pair.split(MOVE).filter((part) => part !== ""));
  return { ok: true, value: { merge: id, record, refs: [entityRef(from.id, version), intoRef, ...written] } };
}

/** One merge decided by a person. */
export function mergeEntities(db: Db, request: MergeRequest, context: StructureContext): MergeResult<Merged> {
  return db.transaction(() => mergeOne(db, request, context))();
}

/** A batch from the approval page: all or none, in the order given; the first refusal names its pair. */
export function mergeBatch(db: Db, requests: readonly MergeRequest[], context: StructureContext): MergeResult<Merged[]> {
  const run = db.transaction((): MergeResult<Merged[]> => {
    const done: Merged[] = [];
    for (const request of requests) {
      const one = mergeOne(db, request, context);
      if (!one.ok) throw new BatchRefused(one.error);
      done.push(one.value);
    }
    return { ok: true, value: done };
  });
  try {
    return run();
  } catch (error) {
    if (error instanceof BatchRefused) return { ok: false, error: error.refusal };
    throw error;
  }
}

class BatchRefused extends Error {
  constructor(readonly refusal: MergeError) {
    super(refusal.code);
  }
}

export interface Split {
  split: string;
  record: SplitRecord;
  refs: string[];
}

/** One step of a split: the id its copy will get, known before anything is written, and the write itself. */
interface Step {
  pair: string;
  apply: () => string;
}

interface SplitPlan {
  identifiers: { steps: Step[]; undecided: string[] };
  links: { steps: Step[]; undecided: string[] };
}

/**
 * What a split moves back: a moved item whose copy is still open, and only that; the rest a person decides.
 * The ids of the copies follow the sequences, so the record can be written first, as the revive needs.
 */
function planSplit(db: Db, context: StructureContext, record: MergeRecord, fromId: string, splitId: string): SplitPlan {
  const cause = `split:${splitId}`;
  const plan: SplitPlan = { identifiers: { steps: [], undecided: [] }, links: { steps: [], undecided: [] } };
  let identifierSeq = (db.prepare("SELECT coalesce(max(seq), 0) AS n FROM entity_identifier").get() as { n: number }).n;
  let linkSeq = (db.prepare("SELECT coalesce(max(seq), 0) AS n FROM link").get() as { n: number }).n;
  for (const pair of record.moved.identifiers) {
    const [oldId = "", newId = ""] = pair.split(MOVE);
    const copy = rowById(db, newId);
    const old = rowById(db, oldId);
    if (copy?.valid_until !== null || copy.value === null || old?.value === undefined || old.value === null) {
      plan.identifiers.undecided.push(oldId);
      continue;
    }
    const value = old.value;
    identifierSeq += 1;
    plan.identifiers.steps.push({
      pair: `${copy.id}${MOVE}${identifierId(context.scope, identifierSeq)}`,
      apply: () => {
        endIdentifier(db, copy.id, context.now, cause);
        return copyIdentifier(db, context, { ...old, value }, fromId);
      },
    });
  }
  const fromRef = entityRef(fromId);
  for (const pair of record.moved.links) {
    const [oldId = "", newId = ""] = pair.split(MOVE);
    const old = linkById(db, oldId);
    if (old === undefined) continue;
    // Deleted for good on either side: nothing of it is written again, a person sees only its id.
    const copied = newId === "" ? undefined : linkById(db, newId);
    if (erased(db, old) || (copied !== undefined && erased(db, copied))) {
      plan.links.undecided.push(oldId);
      continue;
    }
    if (newId === "") {
      // Ended by the merge without a copy: a `same_as` between the two was the merge itself and stays ended.
      if (old.type === "same_as" && [old.from_ref, old.to_ref].includes(record.into)) continue;
      linkSeq += 1;
      plan.links.steps.push({ pair: `${oldId}${MOVE}${linkId(context.scope, linkSeq)}`, apply: () => copyLink(db, context.scope, old, { from: old.from_ref, to: old.to_ref }, old.id) });
      continue;
    }
    const copy = linkById(db, newId);
    if (copy?.valid_to !== null) {
      plan.links.undecided.push(oldId);
      continue;
    }
    const ends = { from: old.from_ref === fromRef ? fromRef : copy.from_ref, to: old.to_ref === fromRef ? fromRef : copy.to_ref };
    linkSeq += 1;
    plan.links.steps.push({
      pair: `${copy.id}${MOVE}${linkId(context.scope, linkSeq)}`,
      apply: () => {
        endLink(db, copy.id, context.now);
        return copyLink(db, context.scope, copy, ends, copy.id);
      },
    });
  }
  // What reached the target after the merge cannot be told apart by code here: a person decides it (D303).
  const into = record.into.slice("entity/".length);
  plan.identifiers.undecided.push(
    ...(db.prepare("SELECT id FROM entity_identifier WHERE entity_id = ? AND valid_until IS NULL AND valid_from > ? ORDER BY seq").pluck().all(into, record.at) as string[]),
  );
  plan.links.undecided.push(
    ...(db
      .prepare("SELECT id FROM link WHERE (from_ref = @ref OR to_ref = @ref) AND valid_to IS NULL AND created_at > @at ORDER BY seq")
      .pluck()
      .all({ ref: record.into, at: record.at }) as string[]),
  );
  return plan;
}

/** Undoes the open merge of `fromId`; what came after it stays with the target and is named for a person. */
export function splitEntity(db: Db, request: { from: string; reason: string }, context: StructureContext): MergeResult<Split> {
  return db.transaction((): MergeResult<Split> => {
    if (request.reason.trim() === "") return failure("reason-missing");
    const merge = openMergeOf(db, request.from);
    const from = loadEntity(db, request.from);
    if (from === undefined) return failure("not-found");
    if (merge === undefined) return failure("not-merged", entityRef(from.id, from.version));
    if (tombstoneOf(db, entityRef(from.id)) !== undefined || tombstoneOf(db, entityRef(merge.into_id)) !== undefined) return failure("redacted");
    const at = db.prepare("SELECT from_version FROM entity_merge WHERE id = ?").get(merge.id) as { from_version: number };
    if (from.version !== at.from_version) return failure("version-outdated", entityRef(from.id, from.version));
    const before = db.prepare("SELECT * FROM entity_version WHERE id = ? AND version = ?").get(from.id, at.from_version - 1) as EntityRow | undefined;
    if (before === undefined) return failure("not-found");
    // A twin that existed when the merge was decided stood beside it then (D302, D386): the split restores that.
    const existedAt = db.prepare("SELECT created_at <= ? FROM entity WHERE id = ?").pluck();
    const stoodBeside = (id: string): boolean => existedAt.get(merge.decided_at, id) === 1;
    const place = checkNewPlace(db, context, { ...from, name: before.name, type: before.type }, before.parent_id, stoodBeside);
    if (place !== null) return failure(place.code === "duplicate-candidate" ? "duplicate-candidate" : "archived", place.current);

    const record = toMergeRecord(merge);
    const { seq, id } = nextId(db, "entity_split", context.scope, "s");
    const plan = planSplit(db, context, record, from.id, id);
    const movedBack = { identifiers: plan.identifiers.steps.map((s) => s.pair), links: plan.links.steps.map((s) => s.pair) };
    const undecided = { identifiers: plan.identifiers.undecided, links: plan.links.undecided };
    const revived = at.from_version + 1;
    const reason = request.reason.trim();
    // The split row comes first: it is what lets the revert version revive an archived entity.
    db.prepare(
      `INSERT INTO entity_split (seq, id, merge_id, revived_version, decided_by, decided_by_identity, decided_at, reason, moved_back, undecided)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(seq, id, merge.id, revived, context.grantId, context.identity, context.now.toISOString(), reason, JSON.stringify(movedBack), JSON.stringify(undecided));
    insertApprovalVersion(db, context, from, stateOf(before), "revert", `split from ${merge.into_id} (${id})`);
    const written = [...plan.identifiers.steps, ...plan.links.steps].map((step) => {
      const made = step.apply();
      if (!step.pair.endsWith(`${MOVE}${made}`)) throw new Error(`split ${id}: wrote ${made}, recorded ${step.pair}`);
      return made;
    });
    const split = SplitRecord.parse({ merge: { from: record.from, into: record.into, at: record.at }, by: context.grantId, at: context.now.toISOString(), reason, moved_back: movedBack, undecided });
    return { ok: true, value: { split: id, record: split, refs: [entityRef(from.id, revived), record.into, ...written] } };
  })();
}

const MAX_DISMISSED = 51;

/**
 * A person's "these are not one" (D381): the members are never offered as one again. Live or archived
 * entities of this file; a redacted one is refused, as for a merge.
 */
export function dismissCluster(db: Db, members: readonly string[], context: StructureContext): MergeResult<{ id: string; refs: string[] }> {
  return db.transaction((): MergeResult<{ id: string; refs: string[] }> => {
    const ids = [...new Set(members)];
    if (ids.length !== members.length || ids.length < 2 || ids.length > MAX_DISMISSED) return failure("dismissal-size");
    for (const id of ids) {
      if (loadEntity(db, id) === undefined) return failure("not-found");
      if (tombstoneOf(db, entityRef(id)) !== undefined) return failure("redacted", entityRef(id));
    }
    const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM entity_merge_dismissal").get() as { seq: number };
    const id = `${context.scope}-d${String(seq).padStart(4, "0")}`;
    db.prepare("INSERT INTO entity_merge_dismissal (seq, id, members, decided_by, decided_by_identity, decided_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      seq,
      id,
      JSON.stringify([...ids].sort()),
      context.grantId,
      context.identity,
      context.now.toISOString(),
    );
    return { ok: true, value: { id, refs: ids.map((member) => entityRef(member)) } };
  })();
}

/** Merges and splits an entity took part in, oldest first: its history beside the versions. */
export function mergeHistory(db: Db, id: string): { merges: MergeRecord[]; splits: { merge: string; at: string; by: string }[] } {
  const rows = db
    .prepare("SELECT id, from_id, into_id, decided_by, decided_at, reason, moved FROM entity_merge WHERE from_id = ? OR into_id = ? ORDER BY seq")
    .all(id, id) as Parameters<typeof toMergeRecord>[0][];
  const splits = db
    .prepare(
      `SELECT s.merge_id AS merge, s.decided_at AS at, s.decided_by AS by FROM entity_split s JOIN entity_merge m ON m.id = s.merge_id
        WHERE m.from_id = ? OR m.into_id = ? ORDER BY s.seq`,
    )
    .all(id, id) as { merge: string; at: string; by: string }[];
  return { merges: rows.map(toMergeRecord), splits };
}
