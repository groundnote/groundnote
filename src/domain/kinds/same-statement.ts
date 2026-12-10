import type { EntryKind } from "../../contracts/kinds.js";

/**
 * "Same statement" of docs/proposals/same-statement-corroboration.md: a deterministic key of kind, normalised wording
 * and the key fields of the kind. Amounts, dates and numbers stay part of it, so any difference is a new statement.
 * `null` where a part of the key is missing: when in doubt, a new entry (D437).
 */

export interface StatementBody {
  statement: string;
  /** Parsed `relations` of the version, compared as a set. */
  relations: unknown;
  /** Parsed `details` of the version, proposed or stored form; state fields never enter the key. */
  details?: unknown;
  /** `valid_until` of a rule or note; `valid_from` stays out, its default is the day of the mail. */
  expires_on?: string | null | undefined;
}

const QUOTES = /[„“”«»‟″]/gu;
const APOSTROPHES = /[‚‘’‹›′]/gu;
const DASHES = /[‐‑‒–—―−]/gu;
const TRAILING = /[\s.!?;:,…]+$/u;

/** NFKC, lower case (`de`), typographic quotes and dashes unified, whitespace collapsed, trailing punctuation dropped. */
export function normaliseWording(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase("de")
    .replace(QUOTES, '"')
    .replace(APOSTROPHES, "'")
    .replace(DASHES, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(TRAILING, "");
}

type Fields = Readonly<Record<string, unknown>>;

function fieldsOf(details: unknown): Fields | null {
  return details !== null && typeof details === "object" && !Array.isArray(details) ? (details as Fields) : null;
}

/** A field as it enters the key; an array is a set. */
function part(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => JSON.stringify(item)).sort();
  if (typeof value === "string") return value;
  return value ?? null;
}

function keyParts(kind: EntryKind, wording: string, body: StatementBody): unknown[] | null {
  if (kind === "rule" || kind === "note") return [wording, part(body.relations), body.expires_on ?? null];
  const d = fieldsOf(body.details);
  if (d === null) return null;
  switch (kind) {
    case "fact":
      return d.key === null || d.key === undefined ? [d.subject, wording] : [d.subject, d.key, d.value];
    case "trait":
      return d.key === null || d.key === undefined ? [d.person, wording] : [d.person, d.key, d.value];
    case "commitment":
      return [wording, d.debtor, d.creditor, d.due];
    case "question":
      return [wording, d.asked_by, d.asked_of];
    case "event":
      return [wording, d.occurred, d.precision, part(d.participants)];
    case "resolution":
      return [wording, part(d.subjects), part(d.decided_by), typeof d.rationale === "string" ? normaliseWording(d.rationale) : null];
  }
}

/**
 * The version of {@link statementKey} and {@link normaliseWording}: raised with any change to what they return, so the
 * stored hashes of scope 0075 (`statement-keys.ts`) are computed anew and a call misses no partner the rerun sees.
 */
export const STATEMENT_KEY_VERSION = 1;

export function statementKey(kind: EntryKind, body: StatementBody): string | null {
  const wording = normaliseWording(body.statement);
  if (wording === "") return null;
  const parts = keyParts(kind, wording, body);
  if (parts === null || parts.some((p) => p === undefined)) return null;
  return JSON.stringify([kind, ...parts.map(part)]);
}

/** A commitment or question is a head for a repeat only while open: a settled duty must not swallow the next one. */
export function isOpenWhereStated(row: { kind: string; details: string | null }): boolean {
  if (row.kind !== "commitment" && row.kind !== "question") return true;
  const details = row.details === null ? null : (JSON.parse(row.details) as { state?: unknown });
  return details?.state === "open";
}

/** A statement with the one reading field that narrows it, whether or not the others are stored. */
export interface ReadStatement extends StatementBody {
  applies_when: string | null;
}

/**
 * Stricter than the key of D437, which it contains and does not change, for a measurement of what a discard would lose
 * nothing of (D481): also the wording, the relations, the expiry, `applies_when` and every proposed field of `details`,
 * whatever the key of the kind leaves out. `null` where the key of D437 is.
 */
export function sameStatementKey(kind: EntryKind, body: ReadStatement): string | null {
  const key = statementKey(kind, body);
  if (key === null) return null;
  const details = Object.entries(fieldsOf(body.details) ?? {})
    .map(([field, value]) => [field, part(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([key, normaliseWording(body.statement), part(body.relations), body.expires_on ?? null, normaliseWording(body.applies_when ?? ""), details]);
}
