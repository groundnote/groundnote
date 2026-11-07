import { fold, words } from "./text.js";

const ENDINGS = ["es", "en", "e", "n", "s"];

/**
 * Match key of a word: folded, one plural/inflection ending removed if 4 letters remain. Not a
 * Snowball stem: stems merge too much here ("zahlen" and "Zähler" both stem to "zahl").
 * A phrase matches if every word matches.
 */
function wordKeys(lower: string): string[] {
  const f = fold(lower);
  const end = ENDINGS.find((e) => f.endsWith(e) && f.length - e.length >= 4);
  return [end === undefined ? f : f.slice(0, -end.length)];
}

interface Member {
  /** Display form as written in the group. */
  text: string;
  /** Per word: the accepted keys. */
  keys: string[][];
}

export interface SynonymHit {
  /** The words of the query that matched, as written in the group. */
  matched: string;
  /** All other members of the group(s), lower case. */
  expansions: string[];
  /** Positions of the matched words in the query word sequence. */
  positions: number[];
}

/** Synonym groups prepared for matching query words (case-insensitive, tolerant of plural endings). */
export class SynonymTable {
  private readonly groups: Member[][];
  private readonly maxWords: number;
  /** Members by every key of their first word. */
  private readonly byFirstKey = new Map<string, { group: number; member: Member }[]>();

  constructor(groups: readonly (readonly string[])[]) {
    this.groups = groups.map((g) =>
      g.map((text) => ({ text: text.toLowerCase(), keys: words(text).map((w) => wordKeys(w.lower)) })).filter((m) => m.keys.length > 0),
    );
    this.maxWords = Math.max(1, ...this.groups.flat().map((m) => m.keys.length));
    this.groups.forEach((g, group) => {
      for (const member of g) {
        for (const key of member.keys[0] ?? []) {
          const list = this.byFirstKey.get(key) ?? [];
          list.push({ group, member });
          this.byFirstKey.set(key, list);
        }
      }
    });
  }

  /**
   * Finds group members in the query word sequence (longest n-gram first, each word used once)
   * and returns the other members of every matching group.
   */
  expand(queryLower: readonly string[]): SynonymHit[] {
    const queryKeys = queryLower.map((w) => new Set(wordKeys(w)));
    const used = new Set<number>();
    const hits: SynonymHit[] = [];
    for (let n = Math.min(this.maxWords, queryLower.length); n >= 1; n--) {
      for (let i = 0; i + n <= queryLower.length; i++) {
        if (range(i, n).some((k) => used.has(k))) continue;
        const expansions = new Set<string>();
        let matchedText: string | null = null;
        const seen = new Set<number>();
        const candidates = [...(queryKeys[i] ?? [])].flatMap((key) => this.byFirstKey.get(key) ?? []);
        candidates.sort((a, b) => a.group - b.group);
        for (const { group, member } of candidates) {
          if (seen.has(group) || member.keys.length !== n) continue;
          if (!member.keys.every((alts, k) => alts.some((a) => queryKeys[i + k]?.has(a) ?? false))) continue;
          seen.add(group);
          matchedText ??= member.text;
          for (const other of this.groups[group] ?? []) if (other !== member && fold(other.text) !== fold(member.text)) expansions.add(other.text);
        }
        if (matchedText === null) continue;
        for (const k of range(i, n)) used.add(k);
        hits.push({ matched: matchedText, expansions: [...expansions].sort(), positions: range(i, n) });
      }
    }
    return hits;
  }
}

function range(start: number, n: number): number[] {
  return Array.from({ length: n }, (_, k) => start + k);
}
