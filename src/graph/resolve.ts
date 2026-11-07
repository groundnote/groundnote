import type { Db } from "../db/connection.js";
import { tombstoneOf } from "../domain/redacted.js";
import { type GraphDeps, validationError } from "./deps.js";
import type { Candidate, Next } from "./errors.js";
import { ALIAS_SEPARATOR } from "./fts.js";
import { dice, initialsOf, normalize, osaDistance, paddedTrigrams, rawTrigrams, tokensOf } from "./normalize.js";
import { entityRef } from "./ids.js";
import { mergesOf, survivorOf } from "./merge.js";
import { aliasesOf, levelOf, loadEntity, pathNames, pathOf, type EntityRow, type Guidance } from "./read.js";

/** Contract constants (§5.3, §7): not configurable. */
export const MIN_SCORE = 0.5;
export const DUPLICATE_SCORE = 0.85;
export const MAX_CANDIDATES = 5;
const RECALL_LIMIT = 50;

type Match = Candidate["match"];

function digitsOf(s: string): string {
  return (s.match(/\p{N}+/gu) ?? []).join(" ");
}

/** Largest distance that can count as a typo (§5.3); bounds the distance computation. */
const MAX_TYPO_DISTANCE = 2;

/** d = 1 with both ≥ 4 characters, or d ≤ 2 with both ≥ 9 (§5.3). */
function withinTypoDistance(a: string, b: string): boolean {
  const la = Array.from(a).length;
  const lb = Array.from(b).length;
  const d = osaDistance(a, b, MAX_TYPO_DISTANCE);
  return (d === 1 && la >= 4 && lb >= 4) || (d <= 2 && la >= 9 && lb >= 9);
}

/**
 * The edits stay inside tokens: with as many tokens, every differing pair is itself a typo
 * (`Division North` / `Division South` and `Team A` / `Team B` differ in a whole token); with a
 * different count, only spacing differs, up to one edit (`Vertriebnord` / `Vertrieb Nord`).
 */
function typoInsideTokens(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return osaDistance(a.join(""), b.join(""), 1) <= 1;
  return a.every((token, i) => {
    const other = b[i] ?? "";
    return token === other || withinTypoDistance(token, other);
  });
}

/** Score of one normalized string against the key (§5.3). */
export function scoreString(key: string, s: string, isAlias: boolean): { score: number; match: Match } {
  if (s === key) return { score: 1, match: isAlias ? "alias" : "exact" };
  const a = tokensOf(key);
  const b = tokensOf(s);
  const set = (tokens: string[]): string => [...new Set(tokens)].sort().join(" ");
  if (a.length > 1 && set(a) === set(b)) return { score: 0.95, match: "tokens" };
  // Numbers identify (Filiale 1 / Filiale 2, plot 12 / 13): differing digits are never a typo.
  const sameNumbers = digitsOf(key) === digitsOf(s);
  if (sameNumbers && withinTypoDistance(key, s) && typoInsideTokens(a, b)) return { score: 0.9, match: "typo" };
  if (b.length >= 2 && initialsOf(s) === key) return { score: 0.85, match: "initials" };
  return { score: 0.85 * dice(paddedTrigrams(key), paddedTrigrams(s)), match: "similar" };
}

const MIN_SUBSET_TOKEN = 2;

/** `Anna Beispiel` and `Anna`: one name's tokens all occur in the other (§15.4a), for people only. */
function isNameSubset(key: string, s: string): boolean {
  const a = tokensOf(key);
  const b = tokensOf(s);
  if (a.length === b.length) return false;
  const [small, large] = a.length < b.length ? [a, new Set(b)] : [b, new Set(a)];
  return small.length > 0 && small.every((t) => Array.from(t).length >= MIN_SUBSET_TOKEN && large.has(t));
}

function scoreFor(key: string, s: string, isAlias: boolean, type: string): { score: number; match: Match } {
  const scored = scoreString(key, s, isAlias);
  return type === "person" && scored.score < DUPLICATE_SCORE && isNameSubset(key, s) ? { score: DUPLICATE_SCORE, match: "subset" } : scored;
}

interface Scored {
  candidate: Candidate;
  level: number;
}

interface FtsRow {
  seq: number;
  name: string;
  aliases: string;
}

function recall(db: Db, key: string): Map<number, FtsRow> {
  const found = new Map<number, FtsRow>();
  const add = (rows: FtsRow[]): void => {
    for (const row of rows) found.set(row.seq, row);
  };
  add(
    db
      .prepare(
        `SELECT rowid AS seq, name, aliases FROM entity_fts
          WHERE name = @key OR instr(@sep || aliases || @sep, @sep || @key || @sep) > 0`,
      )
      .all({ key, sep: ALIAS_SEPARATOR }) as FtsRow[],
  );
  const grams = rawTrigrams(key);
  if (grams.length > 0) {
    // Every trigram is a quoted phrase; normalized text holds no double quotes, so user text never reaches MATCH raw.
    const match = grams.map((g) => `"${g}"`).join(" OR ");
    add(
      db
        .prepare(`SELECT rowid AS seq, name, aliases FROM entity_fts WHERE entity_fts MATCH ? ORDER BY rank LIMIT ?`)
        .all(match, RECALL_LIMIT) as FtsRow[],
    );
  }
  // A short first name has too few trigrams to rank against a long list, so whole tokens are looked up directly.
  const tokens = tokensOf(key).filter((t) => Array.from(t).length >= MIN_SUBSET_TOKEN);
  const byToken = db.prepare(
    `SELECT rowid AS seq, name, aliases FROM entity_fts
      WHERE instr(' ' || name || ' ', ' ' || @token || ' ') > 0 OR name = @token OR instr(@sep || aliases || @sep, @sep || @token || @sep) > 0
      LIMIT ${String(RECALL_LIMIT)}`,
  );
  for (const token of tokens) add(byToken.all({ token, sep: ALIAS_SEPARATOR }) as FtsRow[]);
  if (/^\p{L}{2,6}$/u.test(key)) {
    const first = Array.from(key)[0] ?? "";
    const rows = db
      .prepare(`SELECT rowid AS seq, name, aliases FROM entity_fts WHERE substr(name, 1, 1) = ?`)
      .all(first) as FtsRow[];
    add(rows.filter((row) => tokensOf(row.name).length >= 2 && initialsOf(row.name) === key));
  }
  return found;
}

export interface FindOptions {
  type?: string | undefined;
  exclude?: ReadonlySet<string>;
  minScore?: number;
}

/** Scored, ordered candidates for a key (archived excluded), at most five. */
export function findCandidates(db: Db, key: string, options: FindOptions = {}): Candidate[] {
  const minScore = options.minScore ?? MIN_SCORE;
  const best = new Map<string, Scored>();
  const merges = mergesOf(db);
  const load = db.prepare(
    `SELECT e.seq, e.scope, e.created_by, k.* FROM entity e JOIN entity_current k ON k.id = e.id WHERE e.seq = ?`,
  );
  for (const fts of recall(db, key).values()) {
    const row = load.get(fts.seq) as EntityRow | undefined;
    // A merged entity is archived, and its names still find what stands for it now (docs/memory.md §4).
    if (row === undefined || (row.status === "archived" && !merges.has(row.id))) continue;
    if (options.type !== undefined && row.type !== options.type) continue;
    let top = scoreFor(key, fts.name, false, row.type);
    for (const alias of fts.aliases === "" ? [] : fts.aliases.split(ALIAS_SEPARATOR)) {
      const s = scoreFor(key, alias, true, row.type);
      if (s.score > top.score) top = s;
    }
    if (top.score < minScore) continue;
    const survivorId = survivorOf(merges, row.id);
    const survivor = survivorId === row.id ? row : (loadEntity(db, survivorId) ?? row);
    const standsIn = survivor.status !== "archived" && survivor.id !== row.id && tombstoneOf(db, entityRef(survivor.id)) === undefined;
    const shown = standsIn ? survivor : row;
    if (options.exclude?.has(row.id) === true || options.exclude?.has(shown.id) === true) continue;
    const known = best.get(shown.id);
    if (known !== undefined && known.candidate.score >= top.score) continue;
    best.set(shown.id, {
      level: levelOf(db, shown.id),
      candidate: {
        id: shown.id,
        name: shown.name,
        type: shown.type,
        status: shown.status,
        aliases: aliasesOf(shown),
        path: pathNames(db, shown.id),
        score: Math.round(top.score * 1000) / 1000,
        match: top.match,
        ...(standsIn ? { merged_from: [row.name] } : {}),
      },
    });
  }
  const scored = [...best.values()];
  scored.sort(
    (a, b) =>
      b.candidate.score - a.candidate.score ||
      Number(a.candidate.status !== "active") - Number(b.candidate.status !== "active") ||
      a.level - b.level ||
      (a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0),
  );
  return scored.slice(0, MAX_CANDIDATES).map((s) => s.candidate);
}

export interface ResolveInput {
  q: string;
  type?: string | undefined;
}

export interface ResolveResult extends Guidance {
  query: { q: string; normalized: string };
  candidates: Candidate[];
}

/** `entity_resolve` (§5): aliases, typos, initials, token order; `path` of the best candidate. */
export function resolveEntity(deps: GraphDeps, input: ResolveInput): ResolveResult {
  const key = normalize(input.q);
  if (key === "") throw validationError("q has no letters or digits");
  const candidates = findCandidates(deps.db, key, { type: input.type });
  const best = candidates[0];
  const path = best === undefined ? [] : pathOf(deps.db, best.id);
  let next: Next[];
  if (best?.match === "subset") {
    next = [
      { tool: "entity_path", why: `check the best candidate ${best.id}` },
      { tool: "link_propose", why: "merge them with same_as if the person says they are one" },
    ];
  } else if (best !== undefined && (best.match === "exact" || best.match === "alias")) {
    next = [
      { tool: "entity_path", why: "check the place" },
      { tool: "link_propose", why: "file the item there" },
    ];
  } else if (best !== undefined) {
    next = [
      { tool: "entity_path", why: `check the best candidate ${best.id}` },
      { tool: "entity_create", why: "only if the person says none is meant" },
    ];
  } else {
    next = [
      { tool: "entity_tree", why: "find the parent" },
      { tool: "entity_create", why: "create it under that parent" },
    ];
  }
  return { path, next, query: { q: input.q, normalized: key }, candidates };
}
