import type Database from "better-sqlite3";
import { allowedEdits, bigrams } from "./fuzzy.js";
import type { LexicalTableSet } from "./schema.js";

/** Terms looked at for the document count of a prefix (the counts are a weight, not a filter). */
const PREFIX_SCAN_MAX = 256;

/** Document frequencies of the indexed terms, loaded from the fts5vocab tables and cached. */
export class Vocabulary {
  docs: number;
  private readonly wordMap: Map<string, number>;
  private readonly stemMap: Map<string, number>;
  /** Letter-only word terms by padded bigram, for edit-distance candidates (q-gram filter). */
  private readonly byBigram: Map<string, Set<string>>;
  /** Word terms sorted, for prefix lookups. */
  private readonly sorted: string[];

  constructor(db: Database.Database, tables: LexicalTableSet) {
    this.docs = countDocs((sql) => db.prepare(sql), tables);
    this.wordMap = load(db, tables.wordVocab);
    this.stemMap = load(db, tables.stemVocab);
    this.byBigram = new Map();
    for (const term of this.wordMap.keys()) this.addBigrams(term);
    this.sorted = [...this.wordMap.keys()].sort();
  }

  get words(): ReadonlyMap<string, number> {
    return this.wordMap;
  }

  get stems(): ReadonlyMap<string, number> {
    return this.stemMap;
  }

  /**
   * Word terms that may be within the allowed edit distance of `word`. A term within d edits
   * keeps all but at most 3d of the word's distinct padded bigrams (a swap of neighbours changes
   * three), so it contains at least one of any 3d + 1 of them: scanning the postings of the 3d + 1
   * rarest bigrams finds every such term. The caller checks the distance. Sorted, so stable.
   */
  fuzzyCandidates(word: string): string[] {
    const d = allowedEdits(word.length);
    if (d === 0) return [];
    const grams = [...new Set(bigrams(word))].sort((x, y) => (this.byBigram.get(x)?.size ?? 0) - (this.byBigram.get(y)?.size ?? 0) || (x < y ? -1 : 1));
    if (grams.length <= 3 * d) return [];
    const need = grams.length - 3 * d;
    const wanted = new Set(grams);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const g of grams.slice(0, 3 * d + 1)) {
      for (const term of this.byBigram.get(g) ?? []) {
        if (seen.has(term) || Math.abs(term.length - word.length) > d) continue;
        seen.add(term);
        // the full q-gram count filter, before the costly edit distance
        let shared = 0;
        for (const tg of new Set(bigrams(term))) if (wanted.has(tg)) shared++;
        if (shared >= need) out.push(term);
      }
    }
    return out.sort();
  }

  private addBigrams(term: string): void {
    if (!/^\p{L}+$/u.test(term)) return;
    for (const g of bigrams(term)) {
      const set = this.byBigram.get(g) ?? new Set<string>();
      set.add(term);
      this.byBigram.set(g, set);
    }
  }

  private removeBigrams(term: string): void {
    for (const g of bigrams(term)) this.byBigram.get(g)?.delete(term);
  }

  /**
   * Re-reads the document counts of the given terms from SQLite (after writes of this connection).
   * Reading instead of counting keeps the cache equal to the database, also after a rollback.
   * `prepare` is the index's statement cache: a dry run page searches hundreds of times (#576).
   */
  refresh(prepare: (sql: string) => Database.Statement, tables: LexicalTableSet, wordTerms: Iterable<string>, stemTerms: Iterable<string>): void {
    this.docs = countDocs(prepare, tables);
    const wordStmt = prepare(`SELECT doc FROM ${tables.wordVocab} WHERE term = ?`).pluck();
    for (const term of wordTerms) {
      const df = wordStmt.get(term) as number | undefined;
      const had = this.wordMap.has(term);
      if (df === undefined) {
        if (!had) continue;
        this.wordMap.delete(term);
        removeSorted(this.sorted, term);
        this.removeBigrams(term);
      } else {
        this.wordMap.set(term, df);
        if (had) continue;
        insertSorted(this.sorted, term);
        this.addBigrams(term);
      }
    }
    const stemStmt = prepare(`SELECT doc FROM ${tables.stemVocab} WHERE term = ?`).pluck();
    for (const term of stemTerms) {
      const df = stemStmt.get(term) as number | undefined;
      if (df === undefined) this.stemMap.delete(term);
      else this.stemMap.set(term, df);
    }
  }

  /** Inverse document frequency (BM25 form, always > 0). Unknown terms get the highest value. */
  idf(df: number): number {
    return Math.log(1 + (this.docs - df + 0.5) / (df + 0.5));
  }

  /** True if some indexed word starts with `prefix`. */
  hasWordPrefix(prefix: string): boolean {
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.sorted[mid] ?? "") < prefix) lo = mid + 1;
      else hi = mid;
    }
    return (this.sorted[lo] ?? "").startsWith(prefix);
  }

  /** Largest document count among the first 256 indexed words starting with `prefix`. */
  prefixDf(prefix: string): number {
    const exact = this.words.get(prefix);
    if (exact !== undefined) return exact;
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.sorted[mid] ?? "") < prefix) lo = mid + 1;
      else hi = mid;
    }
    let df = 0;
    // bounded: very short prefixes would scan a large part of the vocabulary
    for (let i = lo; i < Math.min(this.sorted.length, lo + PREFIX_SCAN_MAX) && (this.sorted[i] ?? "").startsWith(prefix); i++) {
      df = Math.max(df, this.words.get(this.sorted[i] ?? "") ?? 0);
    }
    return df;
  }
}

function countDocs(prepare: (sql: string) => Database.Statement, tables: LexicalTableSet): number {
  return (prepare(`SELECT count(*) AS n FROM ${tables.doc}`).get() as { n: number }).n;
}

function lowerBound(list: readonly string[], term: string): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((list[mid] ?? "") < term) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function insertSorted(list: string[], term: string): void {
  const i = lowerBound(list, term);
  if (list[i] !== term) list.splice(i, 0, term);
}

function removeSorted(list: string[], term: string): void {
  const i = lowerBound(list, term);
  if (list[i] === term) list.splice(i, 1);
}

function load(db: Database.Database, table: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of db.prepare(`SELECT term, doc FROM ${table}`).iterate() as IterableIterator<{ term: string; doc: number }>) {
    out.set(row.term, row.doc);
  }
  return out;
}
