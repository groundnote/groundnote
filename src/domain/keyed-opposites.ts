import type { Db } from "../db/connection.js";
import { RULE_NOT_REDACTED } from "./redacted.js";

/** The detail naming what a keyed kind is about (docs/memory.md §6); other kinds have no key to compare. */
const KEYED: Readonly<Partial<Record<string, string>>> = { fact: "subject", trait: "person" };

/**
 * For `FROM current_version c JOIN rule r`: a statement that may oppose another (architecture.md §17.2 "Open conflict"),
 * current, confirmed or an open proposal, not redacted.
 */
export const OPPOSABLE = `(c.status = 'confirmed' OR EXISTS (SELECT 1 FROM open_proposal o WHERE o.rule_id = c.rule_id)) AND ${RULE_NOT_REDACTED}`;

export interface KeyedOpposite {
  rule_id: string;
  supersedes: string | null;
}

/** What a head compares: the detail naming its subject, the subject and key as text, its value as text or null. */
interface Compared {
  holder: string;
  subject: string;
  key: string;
  value: string | null;
}

/** Without a text subject and key nothing is compared (docs/memory.md §3); a value that is no text compares as null. */
function compared(kind: string, details: unknown): Compared | null {
  const holder = KEYED[kind];
  if (holder === undefined || typeof details !== "object" || details === null) return null;
  const { key, value } = details as { key?: unknown; value?: unknown };
  const subject = (details as Record<string, unknown>)[holder];
  if (typeof key !== "string" || typeof subject !== "string") return null;
  return { holder, subject, key, value: typeof value === "string" ? value : null };
}

/** For `FROM current_version c JOIN rule r`: an opposable statement of `@kind` on `@subject` and `@key` with another value. */
function sameKeyOtherValue(holder: string): string {
  return `c.kind = @kind AND c.details IS NOT NULL AND json_extract(c.details, '$.${holder}') = @subject
          AND json_extract(c.details, '$.key') = @key AND json_extract(c.details, '$.value') IS NOT @value AND ${OPPOSABLE}`;
}

/**
 * contra-key (architecture.md §17.2 c2, docs/memory.md §6): the statements of `kind` on the same subject and key with
 * another value, confirmed ones and open proposals alike (V2), none of `exclude`, oldest first. The same comparison as
 * the reading of `conflictsOf` ({@link KeyedReader}), so what blocks adoption is what the reader calls a conflict.
 */
export function keyedOpposites(db: Db, kind: string, details: unknown, exclude: readonly string[]): KeyedOpposite[] {
  const head = compared(kind, details);
  if (head === null) return [];
  return db
    .prepare(
      `SELECT c.rule_id, c.supersedes FROM current_version c JOIN rule r ON r.id = c.rule_id
        WHERE ${sameKeyOtherValue(head.holder)} AND c.rule_id NOT IN (SELECT value FROM json_each(@exclude)) ORDER BY r.seq`,
    )
    .all({ kind, exclude: JSON.stringify(exclude), subject: head.subject, key: head.key, value: head.value }) as KeyedOpposite[];
}

/** A head whose contra-key opposites `conflictsOf` reads. */
export interface KeyedHead {
  ruleId: string;
  kind: string;
  details: unknown;
  supersedes: string | null;
}

/**
 * The contra-key opposites of a head for `conflictsOf`, confirmed ones first, then newest first, at most `limit`, so no
 * number of statements on one key makes a read unbounded (V2 S1) and no number of newer proposals pushes a confirmed
 * opposite out of it (R12). The head itself is never one; with `all` false neither supersedes the other
 * (c2), with `all` true (its classification named `contra-key`, c3) that pair counts too.
 */
export type KeyedReader = (head: KeyedHead, all: boolean, limit: number) => string[];

/** One query per head; for a search or a read, which read a few heads. */
export function keyedReader(db: Db): KeyedReader {
  return (head, all, limit) => {
    const c = compared(head.kind, head.details);
    if (c === null) return [];
    return db
      .prepare(
        `SELECT c.rule_id FROM current_version c JOIN rule r ON r.id = c.rule_id
          WHERE ${sameKeyOtherValue(c.holder)} AND c.rule_id IS NOT @id
            AND (@all = 1 OR (c.supersedes IS NOT @id AND c.rule_id IS NOT @supersedes))
          ORDER BY c.status = 'confirmed' DESC, r.seq DESC LIMIT @limit`,
      )
      .pluck()
      .all({ kind: head.kind, subject: c.subject, key: c.key, value: c.value, id: head.ruleId, all: all ? 1 : 0, supersedes: head.supersedes, limit }) as string[];
  };
}

interface KeyedRow {
  rule_id: string;
  kind: string;
  supersedes: string | null;
  subject: unknown;
  key: unknown;
  value: unknown;
}

/**
 * The keyed statements of the scope read once, then compared per head in memory: a list of proposals reads them
 * without a scan of every version per proposal and without a row per pair (V2 S1). The comparison is the one of
 * {@link keyedReader}: `json_extract` gives the same values here, text equals only text, `IS NOT` is strict inequality.
 */
export function scopeKeyedReader(db: Db): KeyedReader {
  const rows = db
    .prepare(
      `SELECT c.rule_id, c.kind, c.supersedes, json_extract(c.details, '$.' || h.value) AS subject,
              json_extract(c.details, '$.key') AS key, json_extract(c.details, '$.value') AS value
         FROM current_version c JOIN rule r ON r.id = c.rule_id JOIN json_each(@holders) h ON h.key = c.kind
        WHERE c.details IS NOT NULL AND ${OPPOSABLE} ORDER BY c.status = 'confirmed' DESC, r.seq DESC`,
    )
    .all({ holders: JSON.stringify(KEYED) }) as KeyedRow[];
  const groups = new Map<string, KeyedRow[]>();
  for (const row of rows) {
    if (typeof row.subject !== "string" || typeof row.key !== "string") continue;
    const group = JSON.stringify([row.kind, row.subject, row.key]);
    const members = groups.get(group);
    if (members === undefined) groups.set(group, [row]);
    else members.push(row);
  }
  const skips = new Map<KeyedRow[], number[]>();
  for (const members of groups.values()) skips.set(members, nextOtherValue(members));
  return (head, all, limit) => {
    const c = compared(head.kind, head.details);
    if (c === null) return [];
    const members = groups.get(JSON.stringify([head.kind, c.subject, c.key])) ?? [];
    const next = skips.get(members) ?? [];
    const out: string[] = [];
    for (let i = 0; i < members.length && out.length < limit; ) {
      const x = members[i];
      if (x === undefined) break;
      if (x.value === c.value) {
        i = next[i] ?? members.length;
        continue;
      }
      i += 1;
      if (x.rule_id === head.ruleId) continue;
      if (!all && (x.supersedes === head.ruleId || x.rule_id === head.supersedes)) continue;
      out.push(x.rule_id);
    }
    return out;
  };
}

/**
 * For each member, the index of the next one with another value: a head skips the members of its own value one run at
 * a time, so a key with K equal values costs a walk of the other values, not K steps per head (V2 S4). Each other
 * skipped member (the head itself, a supersede pair) is one step; a member supersedes at most one head, so across a
 * list these steps are at most one per member.
 */
function nextOtherValue(members: readonly KeyedRow[]): number[] {
  const next = new Array<number>(members.length);
  for (let i = members.length - 1; i >= 0; i--) {
    next[i] = i + 1 < members.length && members[i + 1]?.value === members[i]?.value ? (next[i + 1] ?? members.length) : i + 1;
  }
  return next;
}
