/**
 * Measures the lexical stage (stage a) per measure: Recall@10, MRR, nDCG@5, false alarms, latency,
 * index size. Offline, deterministic, no network. Usage:
 *   pnpm eval:lexical                 # all configurations on the evaluation sets
 *   pnpm eval:lexical -- --scale 20000 # plus latency and size at 20,000 rules
 *   pnpm eval:lexical -- --real <dir>  # also a local real-data set (never commit it)
 */
import Database from "better-sqlite3";
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LexicalIndex, type LexicalDoc } from "../../src/search/lexical/index.js";
import { CONTRACT_FEATURES, DEFAULT_FEATURES, type LexicalFeatures } from "../../src/search/lexical/options.js";
import { GERMAN_LEXICON } from "../../src/search/lexical/lexicon-de.js";

const here = dirname(fileURLToPath(import.meta.url));
const TODAY = "2026-11-05";
const COVERAGE_GATE = 0.5;

// ---------- data ----------

interface Query {
  id: string;
  lang: string;
  category: string;
  text: string;
  relevant: Record<string, number>;
  scope?: string;
  /** Rules that must not be among the first five. */
  forbidden?: string[];
}
interface Doc {
  id: string;
  lang: string;
  keywords: string[];
  statement: string;
  relations: { kind: string; name: string }[];
  quote: string;
  status: "confirmed" | "superseded" | "proposed";
  valid_from: string;
  valid_until: string | null;
  /** Scope of the rule; queries then search only their scope (real data has several). */
  scope?: string;
}
interface Dataset {
  name: string;
  docs: Doc[];
  queries: Query[];
}

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function jevDoc(id: string, text: string, lang: string): Doc {
  return { id, lang, keywords: [], statement: text, relations: [], quote: "", status: "confirmed", valid_from: "2026-01-01", valid_until: null };
}

function loadJevRerank(): Dataset {
  const d = json(join(here, "data/jev/rerank.json")) as { regeln: { id: string; text: string }[]; anfragen: { id: string; lang: string; text: string; relevanz: Record<string, number> }[] };
  return {
    name: "jev-rerank",
    docs: d.regeln.map((r) => jevDoc(r.id, r.text, "de")),
    queries: d.anfragen.map((q) => ({ id: q.id, lang: q.lang, category: "rerank", text: q.text, relevant: q.relevanz })),
  };
}

interface Pair { id: string; lang: string; kategorie: string; art?: string; erwartet: boolean; anfrage: string; regel: string }

function loadJevPairs(): { dataset: Dataset; pairs: Pair[] } {
  const pairs = json(join(here, "data/jev/pairs.json")) as Pair[];
  const docs = pairs.map((p) => jevDoc(`rule-${p.id}`, p.regel, p.lang));
  const queries = pairs.map((p) => ({
    id: p.id,
    lang: p.lang,
    category: `${p.lang} ${p.kategorie}${p.art !== undefined ? `/${p.art}` : ""}`,
    text: p.anfrage,
    relevant: p.erwartet ? { [`rule-${p.id}`]: 2 } : {},
  }));
  return { dataset: { name: "jev-pairs", docs, queries }, pairs };
}

interface RealSet {
  rules: { id: string; scope: string; statement: string; quote: string; keywords: string[]; relations: { kind: string; name: string }[]; status: Doc["status"]; valid_from: string; valid_until: string | null }[];
  queries: { id: string; scopes: string[]; text: string; relevant: { id: string; grade: number }[]; forbidden: (string | { id: string })[] }[];
}

/** A local real-data set (hardening format). Only numbers leave this function's caller. */
function loadReal(path: string): Dataset {
  const d = json(path) as RealSet;
  return {
    name: "real (local, not in the repo)",
    docs: d.rules.map((r) => ({ id: r.id, lang: "de", keywords: r.keywords, statement: r.statement, relations: r.relations, quote: r.quote, status: r.status, valid_from: r.valid_from, valid_until: r.valid_until, scope: r.scope })),
    queries: d.queries.map((q) => ({
      id: q.id,
      lang: "de",
      category: q.relevant.length === 0 ? "no_answer" : "real",
      text: q.text,
      relevant: Object.fromEntries(q.relevant.map((r) => [r.id, r.grade])),
      ...(q.scopes[0] !== undefined ? { scope: q.scopes[0] } : {}),
      forbidden: q.forbidden.map((f) => (typeof f === "string" ? f : f.id)),
    })),
  };
}

/** Builds one index per scope and runs every query in its own scope (contract section 7.7). */
function evaluate(set: Dataset, config: Config): QueryResult[] {
  const scopes = [...new Set(set.docs.map((d) => d.scope ?? ""))];
  const out = new Map<string, QueryResult>();
  for (const scope of scopes) {
    const docs = set.docs.filter((d) => (d.scope ?? "") === scope);
    const queries = set.queries.filter((q) => scopes.length === 1 || (q.scope ?? "") === scope);
    const { index, db, ids } = build(docs, config);
    for (const r of runQueries(index, ids, queries)) out.set(r.q.id, r);
    db.close();
  }
  return set.queries.map((q) => out.get(q.id)).filter((r): r is QueryResult => r !== undefined);
}

function loadOwn(dir: string, name: string): Dataset | null {
  const c = join(dir, "corpus.json");
  const q = join(dir, "queries.json");
  if (!existsSync(c) || !existsSync(q)) return null;
  return { name, docs: json(c) as Doc[], queries: json(q) as Query[] };
}

// ---------- index ----------

function toLexical(d: Doc, seq: number): LexicalDoc {
  return {
    seq,
    keywords: d.keywords.join(" "),
    statement: d.statement,
    relations: d.relations.map((r) => `${r.kind} ${r.name}`).join(" "),
    quote: d.quote,
    status: d.status,
    validFrom: d.valid_from,
    validUntil: d.valid_until,
  };
}

interface Config {
  name: string;
  features: LexicalFeatures;
  fusion?: "rrf" | "score";
  fieldWeights?: readonly [number, number, number, number];
  subWeights?: Partial<Record<"word" | "stem" | "tri" | "fuzzy" | "syn" | "prf", number>>;
  maxKeyTerms?: number;
}

function build(docs: readonly Doc[], config: Config, file?: string): { index: LexicalIndex; db: Database.Database; ids: string[] } {
  const db = new Database(file ?? ":memory:");
  if (file !== undefined) {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
  }
  const index = new LexicalIndex(db, {
    features: config.features,
    ...(config.fusion !== undefined ? { fusion: config.fusion } : {}),
    ...(config.fieldWeights !== undefined ? { fieldWeights: config.fieldWeights } : {}),
    ...(config.subWeights !== undefined ? { subWeights: config.subWeights } : {}),
    ...(config.maxKeyTerms !== undefined ? { maxKeyTerms: config.maxKeyTerms } : {}),
  });
  db.transaction(() => {
    docs.forEach((d, i) => {
      index.upsert(toLexical(d, i + 1));
    });
  })();
  return { index, db, ids: docs.map((d) => d.id) };
}

// ---------- metrics ----------

interface QueryResult {
  q: Query;
  ranked: string[];
  top1Coverage: number | null;
  top1Matched: number;
  ms: number;
  /** CPU time of this process for the search (user + system); robust against other load. */
  cpuMs: number;
}

function dcg(gains: number[]): number {
  return gains.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
}

function metrics(results: readonly QueryResult[], docs: readonly Doc[]) {
  const pos = results.filter((r) => Object.keys(r.q.relevant).length > 0);
  const neg = results.filter((r) => Object.keys(r.q.relevant).length === 0);
  const avg = (xs: number[]): number => (xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length);
  const superseded = new Set(docs.filter((d) => d.status === "superseded").map((d) => d.id));
  const current = (r: QueryResult): string[] => (r.q.forbidden ?? []).filter((id) => !superseded.has(id));
  const recall = (k: number) =>
    avg(pos.map((r) => {
      const rel = Object.keys(r.q.relevant);
      return rel.filter((id) => r.ranked.slice(0, k).includes(id)).length / rel.length;
    }));
  return {
    n: results.length,
    recall5: recall(5),
    recall10: recall(10),
    recall50: recall(50),
    mrr: avg(pos.map((r) => {
      const i = r.ranked.findIndex((id) => (r.q.relevant[id] ?? 0) > 0);
      return i < 0 ? 0 : 1 / (i + 1);
    })),
    ndcg5: avg(pos.map((r) => {
      const gains = r.ranked.slice(0, 5).map((id) => r.q.relevant[id] ?? 0);
      const ideal = Object.values(r.q.relevant).sort((a, b) => b - a).slice(0, 5);
      return dcg(ideal) === 0 ? 0 : dcg(gains) / dcg(ideal);
    })),
    falseAlarm: avg(neg.map((r) => ((r.top1Coverage ?? 0) >= COVERAGE_GATE ? 1 : 0))),
    /** queries without an answer that return anything at all (no abstention) */
    anyHit: avg(neg.map((r) => (r.ranked.length > 0 ? 1 : 0))),
    /** forbidden rules that are still current; a superseded one counts in `superseded5` (docs/memory.md §10) */
    forbidden5: avg(results.filter((r) => current(r).length > 0).map((r) => (r.ranked.slice(0, 5).some((id) => current(r).includes(id)) ? 1 : 0))),
    /** queries with any superseded rule in the top 5: the hard limit, counted apart from forbidden ones */
    superseded5: avg(results.map((r) => (r.ranked.slice(0, 5).some((id) => superseded.has(id)) ? 1 : 0))),
    /** queries where a superseded rule ranks above the best relevant rule */
    staleFirst: avg(pos.filter((r) => r.q.category === "validity").map((r) => {
      const best = r.ranked.findIndex((id) => (r.q.relevant[id] ?? 0) > 0);
      const stale = r.ranked.findIndex((id) => superseded.has(id));
      return stale >= 0 && (best < 0 || stale < best) ? 1 : 0;
    })),
    p50: percentile(results.map((r) => r.ms), 0.5),
    p95: percentile(results.map((r) => r.ms), 0.95),
  };
}

function percentile(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN;
}

function runQueries(index: LexicalIndex, ids: readonly string[], queries: readonly Query[]): QueryResult[] {
  return queries.map((q) => {
    const c0 = process.cpuUsage();
    const t0 = performance.now();
    const res = index.search({ text: q.text, today: TODAY });
    const ms = performance.now() - t0;
    const c1 = process.cpuUsage(c0);
    return { q, ranked: res.candidates.map((c) => ids[c.seq - 1] ?? "?"), top1Coverage: res.candidates[0]?.coverage ?? null, top1Matched: res.candidates[0]?.matchedTerms ?? 0, ms, cpuMs: (c1.user + c1.system) / 1000 };
  });
}

// ---------- configurations ----------

const MEASURES = ["normalize", "stem", "decompound", "trigram", "fuzzy", "synonyms", "validity", "keyterms", "prf"] as const;

function configs(): Config[] {
  const out: Config[] = [{ name: "contract (baseline)", features: CONTRACT_FEATURES }];
  for (const m of MEASURES) out.push({ name: `+${m}`, features: { ...CONTRACT_FEATURES, [m]: true } });
  out.push({ name: "default", features: DEFAULT_FEATURES });
  for (const m of MEASURES) out.push({ name: DEFAULT_FEATURES[m] ? `default −${m}` : `default +${m}`, features: { ...DEFAULT_FEATURES, [m]: !DEFAULT_FEATURES[m] } });
  out.push({ name: "default, RRF fusion", features: DEFAULT_FEATURES, fusion: "rrf" });
  out.push({ name: "default, equal field weights", features: DEFAULT_FEATURES, fieldWeights: [1, 1, 1, 1] });
  out.push({ name: "default, statement first 2/4/1/1", features: DEFAULT_FEATURES, fieldWeights: [2, 4, 1, 1] });
  out.push({ name: "default, synonym weight 0.3", features: DEFAULT_FEATURES, subWeights: { syn: 0.3 } });
  for (const k of [10]) out.push({ name: `default, ${String(k)} key terms`, features: DEFAULT_FEATURES, maxKeyTerms: k });
  return out;
}

// ---------- scale ----------

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthetic rules from the real ones: halves of two statements plus new words, so the vocabulary
 * grows like a real one (invented compounds of lexicon words, invented names, numbers, codes).
 */
function synthesize(base: readonly Doc[], n: number): Doc[] {
  const rnd = mulberry32(42);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  const lexicon = [...GERMAN_LEXICON].filter((w) => w.length >= 4);
  const syllables = ["ka", "ro", "mel", "ten", "bur", "lin", "sa", "dor", "fe", "ris", "gan", "to", "wel", "mi", "har", "nu"];
  const name = (): string => {
    const k = 2 + Math.floor(rnd() * 3);
    const w = Array.from({ length: k }, () => pick(syllables)).join("");
    return w.charAt(0).toUpperCase() + w.slice(1);
  };
  const compound = (): string => {
    const w = `${pick(lexicon)}${pick(lexicon)}`;
    return w.charAt(0).toUpperCase() + w.slice(1);
  };
  const out: Doc[] = [...base];
  while (out.length < n) {
    const a = pick(base);
    const b = pick(base);
    const wa = a.statement.split(" ");
    const wb = b.statement.split(" ");
    const extra = [compound(), compound(), name(), `ART-${String(Math.floor(rnd() * 90000) + 10000)}`];
    const statement = [...wa.slice(0, Math.ceil(wa.length / 2)), ...wb.slice(Math.floor(wb.length / 2)), ...extra].join(" ").slice(0, 500);
    out.push({ ...a, id: `syn-${String(out.length)}`, statement, keywords: [...a.keywords.slice(0, 2), ...b.keywords.slice(0, 2)], relations: [{ kind: "customer", name: `${name()} GmbH` }], quote: `${b.quote} ${name()}`, status: "confirmed", valid_until: null });
  }
  return out;
}

function scale(docs: readonly Doc[], queries: readonly Query[], n: number, features: LexicalFeatures, name: string) {
  const all = synthesize(docs, n);
  const gc = (globalThis as { gc?: () => void }).gc;
  gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const dir = mkdtempSync(join(tmpdir(), "groundnote-lexical-"));
  const file = join(dir, "scope.sqlite");
  const t0 = performance.now();
  const { index, db, ids } = build(all, { name, features }, file);
  const buildMs = performance.now() - t0;
  const vocabTerms = (db.prepare("SELECT count(*) FROM lex_word_vocab").pluck().get() as number);
  runQueries(index, ids, queries.slice(0, 5)); // warm-up: vocabulary load
  gc?.();
  const heapWarm = process.memoryUsage().heapUsed;
  // each query three times, the fastest run counts: removes interference from other processes
  const runs = [runQueries(index, ids, queries), runQueries(index, ids, queries), runQueries(index, ids, queries)];
  const res = runs[0]?.map((r, i) => ({ ...r, ms: Math.min(...runs.map((x) => x[i]?.ms ?? Infinity)), cpuMs: Math.min(...runs.map((x) => x[i]?.cpuMs ?? Infinity)) })) ?? [];
  // first search after a write re-reads the vocabulary
  const first = all[0];
  if (first === undefined) throw new Error("empty corpus");
  index.upsert(toLexical({ ...first, statement: "Neue Regel nach einem Schreibzugriff." }, 1));
  const t1 = performance.now();
  index.search({ text: queries[0]?.text ?? "Wallbox", today: TODAY });
  const afterWriteMs = performance.now() - t1;
  const size = db.prepare("SELECT name, sum(pgsize) AS bytes FROM dbstat WHERE name LIKE 'lex_%' OR name LIKE 'sqlite_autoindex_lex%' GROUP BY name").all() as { name: string; bytes: number }[];
  const total = size.reduce((s, r) => s + r.bytes, 0);
  const ms = res.map((r) => r.ms);
  const mails = res.filter((r) => r.q.category === "long_mail").map((r) => r.ms);
  const cpu = res.map((r) => r.cpuMs);
  const cpuMails = res.filter((r) => r.q.category === "long_mail").map((r) => r.cpuMs);
  const short = res.filter((r) => r.q.category !== "long_mail").map((r) => r.ms);
  db.close();
  const fileMB = statSync(file).size / 1e6;
  rmSync(dir, { recursive: true, force: true });
  return { name, docs: n, buildMs: Math.round(buildMs), p50: percentile(ms, 0.5), p95: percentile(ms, 0.95), max: Math.max(...ms), indexMB: total / 1e6, heapMB: gc === undefined ? NaN : (heapWarm - heap0) / 1e6, afterWriteMs, vocabTerms, fileMB, mailP95: percentile(mails, 0.95), cpuP50: percentile(cpu, 0.5), cpuP95: percentile(cpu, 0.95), cpuMailP95: percentile(cpuMails, 0.95), shortP95: percentile(short, 0.95), size };
}

// ---------- output ----------

function f2(x: number): string {
  return Number.isNaN(x) ? "–" : x.toFixed(2);
}
function ms1(x: number): string {
  return Number.isNaN(x) ? "–" : x.toFixed(1);
}

function table(rows: { name: string; m: ReturnType<typeof metrics> }[]): string {
  const head = "| Configuration | R@10 | R@50 | MRR | nDCG@5 | False alarms | Stale first | p50 ms | p95 ms |\n|---|---|---|---|---|---|---|---|---|";
  return [head, ...rows.map(({ name, m }) => `| ${name} | ${f2(m.recall10)} | ${f2(m.recall50)} | ${f2(m.mrr)} | ${f2(m.ndcg5)} | ${f2(m.falseAlarm)} | ${f2(m.staleFirst)} | ${ms1(m.p50)} | ${ms1(m.p95)} |`)].join("\n");
}

function main(): void {
  const args = process.argv.slice(2);
  const scaleN = args.includes("--scale") ? Number(args[args.indexOf("--scale") + 1]) : 0;
  const realDir = args.includes("--real") ? args[args.indexOf("--real") + 1] : undefined;
  const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;

  const own = loadOwn(join(here, "data"), "own");
  const { dataset: pairs, pairs: pairList } = loadJevPairs();
  const heldoutPath = join(here, "data/heldout/queries.json");
  const heldout: Dataset | null =
    own !== null && existsSync(heldoutPath) ? { name: "held-out (written after tuning, not used for it)", docs: own.docs, queries: json(heldoutPath) as Query[] } : null;
  const sets: Dataset[] = [loadJevRerank(), pairs, ...(own !== null ? [{ ...own, name: "own (used for tuning)" }] : []), ...(heldout !== null ? [heldout] : [])];
  if (realDir !== undefined) {
    sets.push(loadReal(realDir));
  }
  const report: Record<string, unknown> = { today: TODAY, coverageGate: COVERAGE_GATE };
  const lines: string[] = [];

  for (const set of sets) {
    lines.push(`\n## ${set.name}: ${String(set.docs.length)} rules, ${String(set.queries.length)} queries\n`);
    const rows: { name: string; m: ReturnType<typeof metrics> }[] = [];
    const perCategory: Record<string, Record<string, ReturnType<typeof metrics>>> = {};
    const abstention: Record<string, QueryResult[]> = {};
    for (const config of configs()) {
      if (only !== undefined && !config.name.includes(only) && config.name !== "contract (baseline)") continue;
      const res = evaluate(set, config);
      if (config.name === "contract (baseline)" || config.name === "default") abstention[config.name] = res;
      rows.push({ name: config.name, m: metrics(res, set.docs) });
      const cats = [...new Set(set.queries.map((q) => q.category))].sort();
      perCategory[config.name] = Object.fromEntries(cats.map((c) => [c, metrics(res.filter((r) => r.q.category === c), set.docs)]));
      if (set.name === "jev-pairs") {
        // JEV-style pair verdict: "matching" = the paired rule is among the first 10 of the 72
        const correct = pairList.map((p) => {
          const r = res.find((x) => x.q.id === p.id);
          const inTop = r?.ranked.slice(0, 10).includes(`rule-${p.id}`) ?? false;
          return { group: `${p.lang} ${p.kategorie}`, ok: inTop === p.erwartet };
        });
        const groups = [...new Set(correct.map((c) => c.group))].sort();
        (report[`pairs:${config.name}`] = Object.fromEntries(groups.map((g) => {
          const xs = correct.filter((c) => c.group === g);
          return [g, xs.filter((c) => c.ok).length / xs.length];
        })));
      }
    }
    lines.push(table(rows));
    report[set.name] = { rows, perCategory };
    if (rows[0]?.m.forbidden5 !== undefined && !Number.isNaN(rows[0].m.forbidden5)) {
      lines.push(`\nRecall@5, current forbidden rules and superseded rules in the top 5:\n`);
      lines.push("| Configuration | R@5 | forbidden in top 5 | superseded in top 5 |\n|---|---|---|---|");
      for (const { name, m } of rows) lines.push(`| ${name} | ${f2(m.recall5)} | ${f2(m.forbidden5)} | ${f2(m.superseded5)} |`);
    }
    if (set.queries.some((q) => Object.keys(q.relevant).length === 0) && set.name !== "jev-pairs") {
      lines.push(`\nAbstention: stage a returns nothing when the first hit covers less than θ of the query (IDF share):\n`);
      lines.push("| Configuration | θ | no-answer queries with a hit (false alarms) | answerable queries that abstain | answerable with a relevant first hit kept |\n|---|---|---|---|---|");
      for (const [name, res] of Object.entries(abstention)) {
        const pos = res.filter((r) => Object.keys(r.q.relevant).length > 0);
        const neg = res.filter((r) => Object.keys(r.q.relevant).length === 0);
        for (const th of [0, 0.3, 0.4, 0.5, 0.6, 0.7]) {
          const passes = (r: QueryResult): boolean => r.ranked.length > 0 && (r.top1Coverage ?? 0) >= th;
          const fa = neg.filter(passes).length / neg.length;
          const lost = pos.filter((r) => !passes(r)).length / pos.length;
          const kept = pos.filter((r) => passes(r) && (r.q.relevant[r.ranked[0] ?? ""] ?? 0) > 0).length / pos.length;
          lines.push(`| ${name} | ${th.toFixed(1)} | ${f2(fa)} | ${f2(lost)} | ${f2(kept)} |`);
        }
        for (const k of [2, 3]) {
          const passes = (r: QueryResult): boolean => r.ranked.length > 0 && r.top1Matched >= k;
          const fa = neg.filter(passes).length / neg.length;
          const lost = pos.filter((r) => !passes(r)).length / pos.length;
          const kept = pos.filter((r) => passes(r) && (r.q.relevant[r.ranked[0] ?? ""] ?? 0) > 0).length / pos.length;
          lines.push(`| ${name} | ≥ ${String(k)} terms | ${f2(fa)} | ${f2(lost)} | ${f2(kept)} |`);
        }
      }
    }
    if (set.name !== "jev-pairs") {
      const cats = Object.keys(perCategory["contract (baseline)"] ?? {});
      const pickNames = ["contract (baseline)", "default"];
      lines.push(`\nPer category (R@10 / MRR), baseline → default:\n`);
      lines.push("| Category | n | baseline R@10 | default R@10 | baseline MRR | default MRR |\n|---|---|---|---|---|---|");
      for (const c of cats) {
        const [b, d] = pickNames.map((n) => perCategory[n]?.[c]);
        if (b === undefined || d === undefined) continue;
        lines.push(`| ${c} | ${String(b.n)} | ${f2(b.recall10)} | ${f2(d.recall10)} | ${f2(b.mrr)} | ${f2(d.mrr)} |`);
      }
    } else {
      lines.push("\nJEV pair verdict (paired rule in top 10 of 72), share correct:\n");
      const groups = Object.keys(report["pairs:contract (baseline)"] as Record<string, number>);
      lines.push(`| Configuration | ${groups.join(" | ")} |\n|---|${groups.map(() => "---").join("|")}|`);
      for (const config of configs()) {
        const g = report[`pairs:${config.name}`] as Record<string, number> | undefined;
        if (g === undefined) continue;
        lines.push(`| ${config.name} | ${groups.map((x) => f2(g[x] ?? NaN)).join(" | ")} |`);
      }
    }
  }

  if (scaleN > 0 && own !== null) {
    lines.push(`\n## Scale: ${String(scaleN)} rules (synthetic, from the own corpus), ${String(own.queries.length)} queries, fastest of 3 runs per query\n`);
    lines.push("| Configuration | build s | p50 ms | p95 ms | p95 without long mails ms | p95 long mails ms | CPU p50 / p95 / p95 mails ms | max ms | first search after a write ms | word vocabulary | lex_* tables MB | JS heap MB |\n|---|---|---|---|---|---|---|---|---|---|---|---|");
    const scaleConfigs = [
      ["contract (baseline)", CONTRACT_FEATURES],
      ["default", DEFAULT_FEATURES],
      ["default +trigram", { ...DEFAULT_FEATURES, trigram: true }],
    ] as const;
    for (const [name, features] of scaleConfigs) {
      const s = scale(own.docs, own.queries, scaleN, features, name);
      lines.push(`| ${name} | ${(s.buildMs / 1000).toFixed(1)} | ${ms1(s.p50)} | ${ms1(s.p95)} | ${ms1(s.shortP95)} | ${ms1(s.mailP95)} | ${ms1(s.cpuP50)} / ${ms1(s.cpuP95)} / ${ms1(s.cpuMailP95)} | ${ms1(s.max)} | ${ms1(s.afterWriteMs)} | ${String(s.vocabTerms)} | ${s.indexMB.toFixed(1)} | ${ms1(s.heapMB)} |`);
      report[`scale:${name}`] = s;
    }
  }

  const out = lines.join("\n");
  console.log(out);
  mkdirSync(join(here, "results"), { recursive: true });
  if (realDir === undefined) {
    writeFileSync(join(here, "results/latest.json"), JSON.stringify(report, null, 1));
    writeFileSync(join(here, "results/latest.md"), out.trimStart() + "\n");
  }
}

main();
