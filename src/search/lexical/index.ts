import type Database from "better-sqlite3";
import { FIELD_NAMES, stemFieldText, stemTokensOfWord, trigramText, wordFieldText, type LexicalFields } from "./analyze.js";
import { specialTokens } from "./codes.js";
import { decompound } from "./decompound.js";
import { corrections } from "./fuzzy.js";
import { keyTerms } from "./keyterms.js";
import { resolveOptions, type LexicalOptions, type SubIndexName } from "./options.js";
import { ANALYZER_VERSION, RULE_TABLES, type LexicalTableSet } from "./schema.js";
import { stem, stems } from "./stem.js";
import { isStopword } from "./stopwords.js";
import { BASE_SYNONYMS } from "./synonyms-base.js";
import { SynonymTable } from "./synonyms.js";
import { fold, umlautTranscriptionVariant, words, type Word } from "./text.js";
import { Vocabulary } from "./vocabulary.js";

export type { LexicalFields } from "./analyze.js";

export interface LexicalDoc extends LexicalFields {
  seq: number;
  status: "proposed" | "confirmed" | "superseded";
  /** Calendar day YYYY-MM-DD. */
  validFrom: string;
  validUntil: string | null;
}

export interface LexicalQuery {
  text?: string;
  /** Given terms come first; multi-word terms stay phrases (contract section 7.1). */
  terms?: readonly string[];
  /** Calendar day in the configured zone; drives the validity weighting. */
  today: string;
  /** Proposals enter the pool only when asked for (contract section 7.4). */
  includeProposals?: boolean;
}

/** The index was built with other features or another analyzer version: call `rebuild`. */
export class LexicalIndexMismatchError extends Error {
  constructor(stored: string, wanted: string) {
    super(`lexical index built as ${stored}, options need ${wanted}; rebuild it`);
    this.name = "LexicalIndexMismatchError";
  }
}

export interface LexicalCandidate {
  seq: number;
  /** Fused score, higher is better. */
  score: number;
  /** Share of the query's term weight (IDF) this rule matches, 0–1. Computed for the first `explainTop`. */
  coverage: number | null;
  /** Query terms this rule's text matches (any variant). Computed for the first `explainTop`. */
  matchedTerms: number | null;
  /**
   * Contract `found_via`: query words (as the query spells them) whose word, stem or spelling
   * variants match the rule's text, compound parts as spelled in the query word, corrected words
   * and synonym phrases. No bare stems. Computed for the first `explainTop`.
   */
  foundVia: string[];
  /** 1-based rank in each sub-query that found the rule. */
  ranks: Partial<Record<SubIndexName, number>>;
}

/** Stage a's answer; `explain` gives other rules of the same query coverage and `found_via` (stage b hits). */
export class LexicalResult {
  readonly #explain: (cands: LexicalCandidate[]) => void;

  constructor(
    readonly terms: string[],
    readonly variants: Record<string, string[]>,
    readonly candidates: LexicalCandidate[],
    explain: (cands: LexicalCandidate[]) => void,
  ) {
    this.#explain = explain;
  }

  /** `coverage`, `matchedTerms` and `found_via` of these rules against this query; `score` 0, no ranks. */
  explain(seqs: readonly number[]): LexicalCandidate[] {
    const cands: LexicalCandidate[] = seqs.map((seq) => ({ seq, score: 0, coverage: null, matchedTerms: null, foundVia: [], ranks: {} }));
    this.#explain(cands);
    return cands;
  }
}

interface Term {
  /** Contract form: NFKC, lower case. */
  lower: string;
  folded: string;
  special: boolean;
  phrase: boolean;
}

interface Hit {
  seq: number;
  bm25: number;
  status: string;
  validFrom: string;
  validUntil: string | null;
}

interface SubQuery {
  name: SubIndexName;
  table: "word" | "stem" | "tri";
  match: string;
}

const EXPLAIN_TOP = 50;
/** Substring queries: short substrings match half the index and cost most of the time. */
const TRI_MIN = 5;
const TRI_MAX_TERMS = 6;
/** Substring queries only for words in at most this share of rules (or this many). */
const TRI_RARE_SHARE = 0.005;
const TRI_RARE_MIN = 5;
/** Section 7.2: de -ern -en -er -es -n -e -s, en -ing -ed -es -s; longest first. */
const SUFFIXES = [...new Set(["ern", "ing", "en", "er", "es", "ed", "n", "e", "s"])];

/** FTS5 string literal: the whole text in double quotes, inner quotes doubled. Never bare user text. */
function literal(token: string, prefix = false): string {
  return `"${token.replace(/"/g, '""')}"${prefix ? "*" : ""}`;
}

/** Control characters (NUL ends an FTS5 string early) become spaces. */
function clean(text: string): string {
  return text.replace(/\p{Cc}/gu, " ");
}

/**
 * Each compound part of a word as the word spells it (umlauts and ß kept): parts come from the
 * folded word in order, and `fold` maps every character of `lower` to one or more folded ones.
 */
function partSpellings(lower: string, parts: readonly string[]): Map<string, string> {
  const chars = Array.from(lower);
  let folded = "";
  const origin: number[] = [];
  chars.forEach((c, i) => {
    const f = fold(c);
    folded += f;
    origin.push(...new Array<number>(f.length).fill(i));
  });
  const out = new Map<string, string>();
  let from = 0;
  for (const part of parts) {
    const at = folded.indexOf(part, from);
    const first = origin[at];
    const last = origin[at + part.length - 1];
    if (at < 0 || first === undefined || last === undefined) continue;
    out.set(part, chars.slice(first, last + 1).join(""));
    from = at + part.length;
  }
  return out;
}

/** What `found_via` names for a variant; a derived name (compound part, correction) only stands in for the term. */
interface Label {
  name: string;
  derived: boolean;
}

/** Tokens of a stored or variant text, split like the index splits. */
function tokens(text: string): string[] {
  return fold(text).split(/[^\p{L}\p{N}]+/u).filter((t) => t !== "");
}

export class LexicalIndex {
  readonly options: LexicalOptions;
  private readonly db: Database.Database;
  private readonly t: LexicalTableSet;
  private readonly synonyms: SynonymTable | null;
  private vocab: Vocabulary | null = null;
  private dataVersion = -1;
  /** Terms touched by writes of this connection since the vocabulary was last brought up to date. */
  private readonly pendingWords = new Set<string>();
  private readonly pendingStems = new Set<string>();
  private readonly statements = new Map<string, Database.Statement>();
  /** Status and validity of the rows of the last fusion (read with the hits, no second query). */
  private readonly meta = new Map<number, Hit>();

  /**
   * One instance per connection: the vocabulary cache only sees writes made through this instance
   * or by other connections (`data_version`). Throws `LexicalIndexMismatchError` if the stored
   * index was built with other content-relevant features; `rebuild` fixes that.
   */
  constructor(db: Database.Database, options?: Parameters<typeof resolveOptions>[0], tables: LexicalTableSet = RULE_TABLES) {
    this.db = db;
    this.t = tables;
    this.options = resolveOptions(options);
    this.synonyms = this.options.features.synonyms ? new SynonymTable([...BASE_SYNONYMS, ...this.options.synonyms]) : null;
    db.exec(tables.schema);
    const stored = this.stmt(`SELECT value FROM ${tables.meta} WHERE key = 'build'`).pluck().get() as string | undefined;
    const empty = this.stmt(`SELECT count(*) FROM ${tables.doc}`).pluck().get() === 0;
    if (stored === undefined || empty) this.writeFingerprint();
    else if (stored !== this.fingerprint()) throw new LexicalIndexMismatchError(stored, this.fingerprint());
  }

  /**
   * The index of a scope file, ready to search: built from `docs` when the file has never been
   * indexed (fresh migration) or was built with other content-relevant features or another analyzer
   * version. Runs `docs` only in those cases.
   */
  static open(
    db: Database.Database,
    options: Parameters<typeof resolveOptions>[0],
    docs: () => Iterable<LexicalDoc>,
    tables: LexicalTableSet = RULE_TABLES,
  ): LexicalIndex {
    db.exec(tables.schema);
    const built = db.prepare(`SELECT 1 FROM ${tables.meta} WHERE key = 'build'`).get() !== undefined;
    let index: LexicalIndex;
    try {
      index = new LexicalIndex(db, options, tables);
    } catch (error) {
      if (!(error instanceof LexicalIndexMismatchError)) throw error;
      db.prepare(`DELETE FROM ${tables.meta} WHERE key = 'build'`).run();
      index = new LexicalIndex(db, options, tables);
      index.rebuild(docs());
      return index;
    }
    if (!built) index.rebuild(docs());
    return index;
  }

  /** What the stored rows depend on: analyzer version and the features that change index content. */
  private fingerprint(): string {
    const f = this.options.features;
    return JSON.stringify({ v: ANALYZER_VERSION, stem: f.stem, decompound: f.decompound, normalize: f.normalize, trigram: f.trigram });
  }

  private writeFingerprint(): void {
    this.stmt(`INSERT INTO ${this.t.meta} (key, value) VALUES ('build', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(this.fingerprint());
  }

  /** Drops all rows and indexes `docs` again with the current options (one transaction). */
  rebuild(docs: Iterable<LexicalDoc>): void {
    this.db.transaction(() => {
      for (const t of [this.t.word, this.t.stem, this.t.tri, this.t.doc]) this.db.exec(`DELETE FROM ${t}`);
      this.writeFingerprint();
      for (const d of docs) this.upsert(d);
    })();
    this.vocab = null;
  }

  private stmt(sql: string): Database.Statement {
    let s = this.statements.get(sql);
    if (s === undefined) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  /** Replaces the rows of one rule. Call in the transaction that wrote the rule, next to `reindexRule`. */
  upsert(doc: LexicalDoc): void {
    const f = this.options.features;
    this.remove(doc.seq);
    const fields = FIELD_NAMES.map((n) => clean(doc[n] ?? ""));
    const wordTexts = fields.map((t) => wordFieldText(t, f));
    const stemTexts = f.stem || f.decompound ? fields.map((t) => stemFieldText(t, f)) : [];
    this.touch(wordTexts.join(" "), stemTexts.join(" "));
    this
      .stmt(`INSERT INTO ${this.t.word} (rowid, keywords, statement, relations, quote, reading) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(doc.seq, ...wordTexts);
    if (f.stem || f.decompound) {
      this
        .stmt(`INSERT INTO ${this.t.stem} (rowid, keywords, statement, relations, quote, reading) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(doc.seq, ...stemTexts);
    }
    if (f.trigram) this.stmt(`INSERT INTO ${this.t.tri} (rowid, body) VALUES (?, ?)`).run(doc.seq, trigramText({ keywords: fields[0] ?? "", statement: fields[1] ?? "", relations: fields[2] ?? "", quote: fields[3] ?? "", reading: fields[4] ?? "" }));
    this
      .stmt(`INSERT INTO ${this.t.doc} (seq, status, valid_from, valid_until) VALUES (?, ?, ?, ?)`)
      .run(doc.seq, doc.status, doc.validFrom, doc.validUntil);
  }

  /** Removes a rule (rejected rules must not be in the index). */
  remove(seq: number): void {
    const all = "keywords || ' ' || statement || ' ' || relations || ' ' || quote || ' ' || reading";
    const word = this.stmt(`SELECT ${all} FROM ${this.t.word} WHERE rowid = ?`).pluck().get(seq) as string | undefined;
    const stemmed = this.stmt(`SELECT ${all} FROM ${this.t.stem} WHERE rowid = ?`).pluck().get(seq) as string | undefined;
    this.touch(word ?? "", stemmed ?? "");
    for (const t of [this.t.word, this.t.stem, this.t.tri]) this.stmt(`DELETE FROM ${t} WHERE rowid = ?`).run(seq);
    this.stmt(`DELETE FROM ${this.t.doc} WHERE seq = ?`).run(seq);
  }

  /** Remembers the terms of a written text; the vocabulary re-reads their counts before the next search. */
  private touch(wordText: string, stemText: string): void {
    for (const raw of wordText.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (raw === "") continue;
      this.pendingWords.add(fold(raw));
      this.pendingWords.add(raw.normalize("NFD").replace(/\p{M}+/gu, "")); // unicode61 keeps ß
    }
    for (const tok of stemText.split(/[^\p{L}\p{N}]+/u)) if (tok !== "") this.pendingStems.add(tok);
  }

  /**
   * The cached vocabulary: fully reloaded when another connection changed the file
   * (`data_version`), otherwise brought up to date for the terms this connection wrote. Inside
   * an open transaction the touched terms stay pending, so a rollback is read back afterwards.
   */
  private vocabulary(): Vocabulary {
    const version = this.db.pragma("data_version", { simple: true }) as number;
    if (this.vocab === null || version !== this.dataVersion) {
      this.vocab = new Vocabulary(this.db, this.t);
      this.dataVersion = version;
    } else if (this.pendingWords.size > 0 || this.pendingStems.size > 0) {
      this.vocab.refresh((sql) => this.stmt(sql), this.t, this.pendingWords, this.pendingStems);
    }
    if (!this.db.inTransaction) {
      this.pendingWords.clear();
      this.pendingStems.clear();
    }
    return this.vocab;
  }

  /** Stage a: candidates for a query, best first, at most `poolSize`. Deterministic. */
  search(query: LexicalQuery): LexicalResult {
    const o = this.options;
    const f = o.features;
    const vocab = this.vocabulary();
    const terms = this.terms(query, vocab);
    const variants: Record<string, string[]> = {};
    // per term: what `found_via` names for a variant that is not the term's own word or spelling
    const labels = new Map<string, Map<string, Label>>();
    const labelsOf = (t: Term): Map<string, Label> => {
      let m = labels.get(t.lower);
      if (m === undefined) {
        m = new Map();
        labels.set(t.lower, m);
      }
      return m;
    };
    const subs: SubQuery[] = [];

    // word: the contract query (prefix variants), plus canonical code/unit tokens when normalizing
    const wordParts: string[] = [];
    for (const t of terms) {
      const v = this.contractVariants(t, labelsOf(t));
      variants[t.lower] = v;
      // the index folds diacritics, so "zählerschränke" and "zahlerschranke" are one query term
      const distinct = f.normalize ? [...new Map(v.map((x) => [fold(x), x])).values()] : v;
      wordParts.push(...distinct.map((x) => literal(x, !t.special)));
    }
    if (wordParts.length > 0) subs.push({ name: "word", table: "word", match: wordParts.join(" OR ") });

    // stem: stems and compound parts
    const stemTokens = new Map<string, Set<string>>();
    if (f.stem || f.decompound) {
      const parts: string[] = [];
      for (const t of terms) {
        const toks = new Set<string>();
        const prefixes = new Set<string>();
        const label = labelsOf(t);
        for (const lw of this.lowerForms(t)) {
          for (const w of words(lw)) {
            const own = stemTokensOfWord(w.lower, w.folded, { ...f, decompound: false });
            for (const tok of own) toks.add(tok);
            if (f.decompound) {
              const parts = decompound(w.folded, vocab.words);
              const spelled = parts.length > 0 ? partSpellings(w.lower, parts) : new Map<string, string>();
              for (const part of parts) {
                for (const s of f.stem ? stems(part) : [part]) {
                  (s.length >= 4 ? prefixes : toks).add(s);
                  if (!own.includes(s) && !label.has(s)) label.set(s, { name: spelled.get(part) ?? part, derived: true });
                }
              }
            }
          }
        }
        if (t.special) toks.add(t.folded);
        stemTokens.set(t.lower, new Set([...toks, ...prefixes]));
        if (t.phrase) {
          const ws = words(t.lower).map((w) => `(${stemTokensOfWord(w.lower, w.folded, f).map((s) => literal(s)).join(" OR ")})`);
          if (ws.length > 0) parts.push(`(${ws.join(" AND ")})`);
          continue;
        }
        parts.push(...[...toks].map((x) => literal(x)), ...[...prefixes].map((x) => literal(x, true)));
        variants[t.lower] = [...new Set([...(variants[t.lower] ?? []), ...toks, ...prefixes])];
      }
      if (parts.length > 0) subs.push({ name: "stem", table: "stem", match: parts.join(" OR ") });
    }

    // trigram: substrings of stems, and edit-distance corrections against the vocabulary
    const triSubs = new Map<string, string>();
    const fixes = new Map<string, string[]>();
    if (f.trigram || f.fuzzy) {
      const tri: string[] = [];
      const fuzzy: string[] = [];
      let checks = 0;
      for (const t of terms) {
        if (t.special || t.phrase) continue;
        const s = stem(t.lower, "de");
        const sub = s.length >= TRI_MIN ? s : t.folded;
        // frequent words are found by the word and stem queries, and their substrings are costly
        const rare = vocab.prefixDf(t.folded) <= Math.max(TRI_RARE_MIN, vocab.docs * TRI_RARE_SHARE);
        if (f.trigram && sub.length >= TRI_MIN && tri.length < TRI_MAX_TERMS && rare) {
          triSubs.set(t.lower, sub);
          tri.push(literal(sub));
        }
        if (f.fuzzy && checks < o.maxFuzzyTerms && /^\p{L}+$/u.test(t.folded) && !vocab.hasWordPrefix(t.folded)) {
          checks++;
          const fix = corrections(t.folded, vocab.fuzzyCandidates(t.folded), (x) => vocab.words.get(x) ?? 0).map((c) => c.term);
          if (fix.length > 0) {
            fixes.set(t.lower, fix);
            const label = labelsOf(t);
            for (const x of fix) if (!label.has(x)) label.set(x, { name: x, derived: true });
            fuzzy.push(...fix.map((x) => literal(x)));
            variants[t.lower] = [...new Set([...(variants[t.lower] ?? []), ...fix])];
          }
        }
      }
      if (tri.length > 0) subs.push({ name: "tri", table: "tri", match: tri.join(" OR ") });
      if (fuzzy.length > 0) subs.push({ name: "fuzzy", table: "word", match: fuzzy.join(" OR ") });
    }

    // synonyms: other members of every matching group
    const synExp: string[] = [];
    if (this.synonyms !== null) {
      const source = clean([...(query.terms ?? []), query.text ?? ""].join(" \n "));
      const seq = words(source);
      // only groups anchored on a selected term: a long mail must not expand its small talk
      const termWords = new Set(terms.flatMap((t) => words(t.lower).map((w) => w.folded)));
      const hits = this.synonyms
        .expand(seq.map((w) => w.lower))
        .filter((h) => h.positions.some((p) => termWords.has(seq[p]?.folded ?? "")));
      const parts: string[] = [];
      for (const h of hits) {
        for (const e of h.expansions) {
          const ws = words(e);
          if (ws.length === 0) continue;
          synExp.push(e);
          if (f.stem || f.decompound) {
            parts.push(`(${ws.map((w) => `(${stemTokensOfWord(w.lower, w.folded, { ...f, decompound: false }).map((s) => literal(s)).join(" OR ")})`).join(" AND ")})`);
          } else {
            parts.push(`(${ws.map((w) => literal(w.folded, true)).join(" AND ")})`);
          }
        }
        variants[`~${h.matched}`] = h.expansions;
      }
      if (parts.length > 0) subs.push({ name: "syn", table: f.stem || f.decompound ? "stem" : "word", match: parts.join(" OR ") });
    }

    const statuses = query.includeProposals === true ? ["confirmed", "superseded", "proposed"] : ["confirmed", "superseded"];
    let fused = this.fuse(subs, statuses);
    if (f.prf && fused.length > 0) {
      const prf = this.feedbackQuery(fused.slice(0, 3).map((c) => c.seq), terms, vocab);
      if (prf !== null) fused = this.fuse([...subs, prf], statuses);
    }
    if (f.validity) this.weightValidity(fused, query.today);
    fused.sort((a, b) => b.score - a.score || a.seq - b.seq);
    const candidates = fused.slice(0, o.poolSize);
    this.explain(candidates.slice(0, EXPLAIN_TOP), terms, variants, labels, stemTokens, triSubs, fixes, synExp, vocab);
    return new LexicalResult(terms.map((t) => t.lower), variants, candidates, (cands) => {
      this.explain(cands, terms, variants, labels, stemTokens, triSubs, fixes, synExp, vocab);
    });
  }

  /** Terms of section 7.1, with key-term selection for long texts and code tokens when enabled. */
  private terms(query: LexicalQuery, vocab: Vocabulary): Term[] {
    const o = this.options;
    const langs = o.languages;
    const out: Term[] = [];
    const seen = new Set<string>();
    const push = (lower: string, special: boolean): void => {
      const folded = fold(lower);
      const key = o.features.normalize ? folded : lower;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ lower, folded, special, phrase: /\s/u.test(lower.trim()) });
    };
    for (const t of query.terms ?? []) {
      // contract section 7.1: a given term is the phrase of its letter/digit tokens
      const lower = clean(t).normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x !== "").join(" ");
      if (lower !== "") push(lower, false);
    }
    if (query.text === undefined) return out.slice(0, 20);

    const text = clean(query.text);
    const content: Word[] = words(text).filter((w) => !isStopword(w.folded, langs));
    const special = o.features.normalize ? specialTokens(text) : [];
    const long = content.length > o.longTextTokens;
    if (o.features.keyterms && long) {
      for (const k of keyTerms(content, special, vocab, o.maxKeyTerms)) push(k, special.includes(k));
    } else {
      for (const s of special) push(s, true);
      const before = out.length;
      for (const w of content) {
        if (out.length - before >= o.maxTerms) break;
        push(w.lower, false);
      }
    }
    return out.slice(0, 20);
  }

  /** Lower-case forms of a term to analyze: the term and, when normalizing, its ae/oe/ue spelling as umlaut. */
  private lowerForms(t: Term): string[] {
    const forms = [t.lower];
    if (this.options.features.normalize) {
      const v = umlautTranscriptionVariant(t.lower);
      if (v !== null) forms.push(v);
    }
    return forms;
  }

  /**
   * Section 7.2: term, configured synonyms, ä↔ae spelling, one inflection strip; at most 6.
   * Configured synonyms are their own label in `found_via`; the other variants name the term.
   */
  private contractVariants(t: Term, label: Map<string, Label>): string[] {
    if (t.special) return [t.folded];
    const out = [t.lower];
    const add = (v: string): void => {
      if (v.length > 0 && !out.includes(v)) out.push(v);
    };
    if (!this.options.features.synonyms) {
      for (const g of this.options.synonyms) {
        if (!g.some((m) => m.toLowerCase() === t.lower)) continue;
        for (const m of g) {
          const lm = m.toLowerCase();
          add(lm);
          if (!label.has(lm)) label.set(lm, { name: lm, derived: false });
        }
      }
    }
    add(t.lower.replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss"));
    add(t.lower.replace(/ae/g, "ä").replace(/oe/g, "ö").replace(/ue/g, "ü"));
    add(t.lower.replace(/ss/g, "ß"));
    if (this.options.features.normalize) {
      add(t.folded);
      const v = umlautTranscriptionVariant(t.folded);
      if (v !== null) add(v);
    }
    // one inflection strip (of the last word for a phrase), the stem keeps at least 3 chars
    const last = t.lower.split(" ").at(-1) ?? t.lower;
    const suffix = SUFFIXES.find((s) => last.endsWith(s) && last.length - s.length >= 3);
    if (suffix !== undefined) add(t.lower.slice(0, -suffix.length));
    return out.slice(0, 6);
  }

  private run(sub: SubQuery, statuses: readonly string[]): Hit[] {
    const w = [...this.options.fieldWeights, this.options.readingWeight];
    const t = this.t[sub.table];
    const rank = sub.table === "tri" ? `bm25(${t})` : `bm25(${t}, ${w.map(String).join(", ")})`;
    const sql =
      `SELECT ${t}.rowid AS seq, ${rank} AS bm25, status, valid_from AS validFrom, valid_until AS validUntil ` +
      `FROM ${t} JOIN ${this.t.doc} ON ${this.t.doc}.seq = ${t}.rowid ` +
      `WHERE ${t} MATCH ? AND ${this.t.doc}.status IN (${statuses.map(() => "?").join(", ")}) ORDER BY bm25, seq LIMIT ?`;
    return this.stmt(sql).all(sub.match, ...statuses, this.options.poolSize) as Hit[];
  }

  private fuse(subs: readonly SubQuery[], statuses: readonly string[]): LexicalCandidate[] {
    const o = this.options;
    const byseq = new Map<number, LexicalCandidate>();
    this.meta.clear();
    for (const sub of subs) {
      const rows = this.run(sub, statuses);
      const best = rows.length > 0 ? -(rows[0]?.bm25 ?? 0) : 0;
      rows.forEach((row, i) => {
        this.meta.set(row.seq, row);
        const c = byseq.get(row.seq) ?? { seq: row.seq, score: 0, coverage: null, matchedTerms: null, foundVia: [], ranks: {} };
        c.ranks[sub.name] = i + 1;
        const weight = o.subWeights[sub.name];
        if (subs.length === 1) c.score = Math.round(-row.bm25 * 10_000) / 10_000;
        else if (o.fusion === "rrf") c.score += weight / (o.rrfK + i + 1);
        else c.score += best > 0 ? (weight * -row.bm25) / best : 0;
        byseq.set(row.seq, c);
      });
    }
    return [...byseq.values()].sort((a, b) => b.score - a.score || a.seq - b.seq);
  }

  /** Pseudo-relevance feedback: the most characteristic stems of the first hits as one more sub-query. */
  private feedbackQuery(seqs: readonly number[], terms: readonly Term[], vocab: Vocabulary): SubQuery | null {
    const table = this.options.features.stem ? "stem" : "word";
    const known = vocab.stems.size > 0 && table === "stem" ? vocab.stems : vocab.words;
    const own = new Set(terms.flatMap((t) => [t.folded, ...stems(t.lower)]));
    const tf = new Map<string, number>();
    const rows = this.db
      .prepare(`SELECT keywords, statement FROM ${this.t[table]} WHERE rowid IN (${seqs.map(() => "?").join(",")})`)
      .all(...seqs) as { keywords: string; statement: string }[];
    for (const r of rows) {
      for (const tok of fold(`${r.keywords} ${r.statement}`).split(/[^\p{L}\p{N}]+/u)) {
        if (tok.length < 4 || /\d/u.test(tok) || own.has(tok) || isStopword(tok, ["de", "en"])) continue;
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
    }
    const scored = [...tf].map(([tok, n]) => ({ tok, s: n * vocab.idf(known.get(tok) ?? 0) })).sort((a, b) => b.s - a.s || (a.tok < b.tok ? -1 : 1));
    const pick = scored.slice(0, 5).map((x) => literal(x.tok));
    return pick.length === 0 ? null : { name: "prf", table, match: pick.join(" OR ") };
  }

  /** Validity: current versions keep their score, newer ones gain a little, superseded and not-yet-valid lose. */
  private weightValidity(cands: LexicalCandidate[], today: string): void {
    const todayMs = Date.parse(`${today}T00:00:00Z`);
    for (const c of cands) {
      const m = this.meta.get(c.seq);
      if (m === undefined) continue;
      let factor = 1;
      if (m.status === "superseded" || (m.validUntil !== null && m.validUntil <= today)) factor = 0.5;
      else if (m.validFrom > today) factor = 0.8;
      else if (m.status === "proposed") factor = 0.95;
      const ageYears = Math.max(0, (todayMs - Date.parse(`${m.validFrom}T00:00:00Z`)) / (365.25 * 86_400_000));
      factor *= 1 + 0.05 * Math.exp(-ageYears);
      c.score *= factor;
    }
  }

  /**
   * found_via and coverage for the first candidates (text check, same normalization as the index).
   * found_via names the query word for a match on its word, stem, spelling or substring, so a reader
   * sees "frame" and not the stem "fram"; a compound part, a correction or a synonym is named itself.
   */
  private explain(
    cands: LexicalCandidate[],
    terms: readonly Term[],
    variants: Record<string, string[]>,
    labels: ReadonlyMap<string, ReadonlyMap<string, Label>>,
    stemTokens: ReadonlyMap<string, ReadonlySet<string>>,
    triSubs: ReadonlyMap<string, string>,
    fixes: ReadonlyMap<string, string[]>,
    synExp: readonly string[],
    vocab: Vocabulary,
  ): void {
    if (cands.length === 0 || terms.length === 0) return;
    const ids = cands.map((c) => c.seq);
    // Cached per length of the list, at most `poolSize` variants (#576).
    const marks = ids.map(() => "?").join(",");
    const wordRows = new Map(
      (this.stmt(`SELECT rowid AS seq, keywords || ' ' || statement || ' ' || relations || ' ' || quote || ' ' || reading AS t FROM ${this.t.word} WHERE rowid IN (${marks})`).all(...ids) as { seq: number; t: string }[]).map((r) => [r.seq, r.t]),
    );
    const stemRows = new Map(
      (this.stmt(`SELECT rowid AS seq, keywords || ' ' || statement || ' ' || relations || ' ' || quote || ' ' || reading AS t FROM ${this.t.stem} WHERE rowid IN (${marks})`).all(...ids) as { seq: number; t: string }[]).map((r) => [r.seq, r.t]),
    );
    // a phrase weighs as its rarest word
    const termDf = (t: Term): number => (t.special ? (vocab.words.get(t.folded) ?? 0) : Math.min(...tokens(t.lower).map((x) => vocab.prefixDf(x))));
    const weights = new Map(terms.map((t) => [t.lower, vocab.idf(termDf(t))]));
    const total = terms.reduce((s, t) => s + (weights.get(t.lower) ?? 0), 0);
    // per term, the variant checks prepared once (not per candidate)
    const checks = terms.map((t) => ({
      t,
      weight: weights.get(t.lower) ?? 0,
      variants: (variants[t.lower] ?? []).map((v) => ({
        label: labels.get(t.lower)?.get(v) ?? { name: t.lower, derived: false },
        fv: fold(v),
        parts: tokens(v),
        prefix: (stemTokens.get(t.lower)?.has(fold(v)) ?? false) && v.length >= 4,
      })),
      sub: triSubs.get(t.lower),
      fixes: fixes.get(t.lower) ?? [],
    }));
    const synNeeds = synExp.map((e) => ({ e, need: words(e).map((w) => stem(w.lower, "de")) }));
    for (const c of cands) {
      const raw = wordRows.get(c.seq) ?? "";
      const body = fold(raw);
      const wordToks = tokens(raw);
      const wordSet = new Set(wordToks);
      const stemArr = tokens(stemRows.get(c.seq) ?? "");
      const stemToks = new Set(stemArr);
      const found = new Set<string>();
      let covered = 0;
      let matched = 0;
      for (const { t, weight, variants: vs, sub, fixes: fx } of checks) {
        const hits = new Map<string, boolean>();
        for (const { label, fv, parts, prefix } of vs) {
          const ok =
            (parts.length > 0 && parts.every((p) => (t.special ? wordSet.has(p) : wordToks.some((w) => w.startsWith(p))))) ||
            stemToks.has(fv) ||
            (prefix && stemArr.some((x) => x.startsWith(fv)));
          if (ok) hits.set(label.name, label.derived && hits.get(label.name) !== false);
        }
        if (sub !== undefined && body.includes(sub)) hits.set(t.lower, false);
        for (const x of fx) if (wordSet.has(x) && !hits.has(x)) hits.set(x, true);
        // a part or correction only explains a match the query word does not explain by itself
        // ("zählerschränke" is no typo of "zahlerschrank", "kupferrohr" needs no "rohr" when it matches)
        const whole = hits.has(t.lower);
        for (const [name, derived] of hits) if (!whole || !derived) found.add(name);
        if (hits.size > 0) {
          covered += weight;
          matched++;
        }
      }
      for (const { e, need } of synNeeds) {
        if (need.length > 0 && need.every((x) => stemToks.has(x) || wordSet.has(x))) found.add(e);
      }
      c.foundVia = [...found].sort();
      c.coverage = total > 0 ? Math.round((covered / total) * 1000) / 1000 : 0;
      c.matchedTerms = matched;
    }
  }
}
