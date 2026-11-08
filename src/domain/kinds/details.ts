import { z } from "zod";
import { DETAIL_ENTITY_FIELDS, DETAIL_TEXT_FIELDS, DETAILS, PROPOSED_DETAILS, type EntryKind } from "../../contracts/kinds.js";
import type { Db } from "../../db/connection.js";
import { detailsRefusal } from "./details-help.js";

export { DETAILS_EXAMPLES, DETAILS_FIELDS } from "./details-help.js";

/**
 * `details` of a kind (docs/memory.md §3): parsed in the proposed shape, stored with the owner fields
 * a proposer never sets, and checked against the scope's entities. Pure except `unknownEntities`.
 */

export type DetailsCheck = { ok: true; details: unknown } | { ok: false; message: string };

/** The proposed shape of `kind`; `rule` and `note` hold none. */
export function parseProposedDetails(kind: EntryKind, value: unknown): DetailsCheck {
  const parsed = PROPOSED_DETAILS[kind].safeParse(value ?? null);
  if (parsed.success) return { ok: true, details: parsed.data };
  return { ok: false, message: detailsRefusal(kind, value ?? null, parsed.error.issues[0]) };
}

/** The writer starts a commitment and a question as `open`; nothing else adds a field. */
export function storedDetails(kind: EntryKind, proposed: unknown): unknown {
  if (proposed === null) return null;
  const base = proposed as Record<string, unknown>;
  if (kind === "commitment") return DETAILS.commitment.parse({ ...base, state: "open", handoff: null });
  if (kind === "question") return DETAILS.question.parse({ ...base, state: "open", answered_by: null });
  return DETAILS[kind].parse(base);
}

/** What a proposer stated of stored details: the owner fields left out again. */
export function proposedOf(kind: EntryKind, stored: unknown): unknown {
  if (stored === null || typeof stored !== "object") return stored;
  const copy: Record<string, unknown> = { ...(stored as Record<string, unknown>) };
  if (kind === "commitment") {
    delete copy.state;
    delete copy.handoff;
  }
  if (kind === "question") {
    delete copy.state;
    delete copy.answered_by;
  }
  return copy;
}

const Strings = z.array(z.string());

function valuesAt(details: unknown, field: string): string[] {
  if (details === null || typeof details !== "object") return [];
  const value = (details as Record<string, unknown>)[field];
  if (typeof value === "string") return [value];
  const many = Strings.safeParse(value);
  return many.success ? many.data : [];
}

/** Free text of `details` for the detectors (secrets, payment, injection) under its own field name. */
export function detailTexts(kind: EntryKind, details: unknown): { field: string; text: string }[] {
  return DETAIL_TEXT_FIELDS[kind].flatMap((field) => valuesAt(details, field).map((text) => ({ field: `details.${field}`, text })));
}

/** Every entity a version of `kind` names. */
export function detailEntities(kind: EntryKind, details: unknown): string[] {
  return DETAIL_ENTITY_FIELDS[kind].flatMap((field) => valuesAt(details, field));
}

/**
 * Entity refs of `details` that are not a live entity of this file, and a `trait.person` that is not
 * of type `person` (§3: the schema cannot see the type, the writer checks it).
 */
export function unknownEntities(db: Db, kind: EntryKind, details: unknown): string[] {
  const read = db.prepare(
    `SELECT v.type, v.status FROM entity e JOIN entity_version v ON v.id = e.id
      WHERE e.id = ? AND v.version = (SELECT max(version) FROM entity_version WHERE id = e.id)`,
  );
  const live = (ref: string): { type: string } | undefined => {
    const row = read.get(ref.slice("entity/".length)) as { type: string; status: string } | undefined;
    return row === undefined || row.status === "archived" ? undefined : row;
  };
  const missing = detailEntities(kind, details).filter((ref) => live(ref) === undefined);
  if (kind === "trait") {
    for (const person of valuesAt(details, "person")) if (live(person)?.type !== undefined && live(person)?.type !== "person") missing.push(person);
  }
  return [...new Set(missing)];
}
