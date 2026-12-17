/**
 * Measures stages b (granite-embedding-311m-multilingual-r2, local) and c (JEV reranker) through the real `search()` on the
 * synthetic corpus of eval/lexical: variants a, ab, abc with limit 10. Usage:
 *   pnpm eval:semantic                              # a, ab, abc (abc calls JEV with a 0.5 USD cap)
 *   pnpm eval:semantic -- --variants a,ab            # without stage c
 *   pnpm eval:semantic -- --scale 20000,50000        # plus nearest() latency over random vectors
 *   pnpm eval:semantic -- --model-dir <dir>          # default ~/.groundnote-eval/models
 *   pnpm eval:semantic -- --model <id>               # an id of src/search/semantic/models.ts, default granite-embedding-311m-multilingual-r2
 *   pnpm eval:semantic -- --jev-model jev-1.16.0     # the JEV model of stage c, default jev-1.14.0
 *   pnpm eval:semantic -- --out <name>               # results/<name>.md and .json, default latest (latest-<jev model> for another JEV model)
 *   pnpm eval:semantic -- --no-answer-extra          # plus the no-answer queries of no-answer-extra.json
 *   pnpm eval:semantic -- --sweep 0.3,0.4,0.5        # abc once at threshold 0 and limit 50, then each threshold
 *   pnpm eval:semantic -- --judge gemini-relevance   # stage c with Gemini Decision 1 (eval/gemini), paced to its free tier
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { searchSettings } from "../../src/domain/rules.js";
import { textSha256 } from "../../src/search/semantic/text.js";
import { missingVectors, nearest, writeVectors } from "../../src/search/semantic/vector-store.js";
import type { EmbedderHandle } from "../../src/search/semantic/embedder.js";
import type { ModelSpec } from "../../src/search/semantic/models.js";
import type { JevClient } from "../../src/search/rerank/jev-client.js";
import { geminiClient, geminiKey, JUDGES, Pacer, usdOf, type Judge } from "../gemini/decisions.js";
import { insert, jamieSource, openStores, ruleRow, version } from "../../test/support/db.js";
import {
  buildScopes,
  cosineReport,
  cosineTables,
  embedAll,
  evalConfig,
  f2,
  loadEmbedder,
  metrics,
  ms0,
  percentile,
  rssMb,
  runVariant,
  sink,
  specOf,
  stageB,
  stageC,
  jevStageClient,
  atThreshold,
  stagesFor,
  typesafeKey,
  usage,
  variantTable,
  type EvalQuery,
  type EvalRule,
  type Metrics,
  type Usage,
  type Variant,
} from "./harness.js";
import { AnsweredModels, DEFAULT_JEV_MODEL, jevModelArg, jevUsd } from "./jev-model.js";

const here = dirname(fileURLToPath(import.meta.url));
const SCOPE = "eval";
const AT = "2026-11-05T12:00:00Z";

interface CorpusDoc {
  id: string;
  keywords: string[];
  statement: string;
  relations: { kind: string; name: string }[];
  quote: string;
  status: "confirmed" | "superseded" | "proposed";
  valid_from: string;
  valid_until: string | null;
  superseded_by?: string | null;
}

interface CorpusQuery {
  id: string;
  category: string;
  text: string;
  relevant: Record<string, number>;
  forbidden?: string[];
}

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function loadSynthetic(extraNoAnswer: boolean): { rules: EvalRule[]; queries: EvalQuery[] } {
  const docs = json(join(here, "../lexical/data/corpus.json")) as CorpusDoc[];
  const base = json(join(here, "../lexical/data/queries.json")) as CorpusQuery[];
  const queries = extraNoAnswer ? [...base, ...(json(join(here, "no-answer-extra.json")) as CorpusQuery[])] : base;
  const successors = new Map(docs.flatMap((d) => (d.superseded_by === undefined || d.superseded_by === null ? [] : [[d.superseded_by, d.id] as const])));
  return {
    rules: docs.map((d) => ({ ...d, scope: SCOPE, supersedes: successors.get(d.id) ?? null, superseded_by: d.superseded_by ?? null })),
    queries: queries.map((q) => ({ id: q.id, category: q.category, text: q.text, scopes: [SCOPE], relevant: q.relevant, forbidden: q.forbidden ?? [], at: AT })),
  };
}

/**
 * What a run reaches outside its own code: JEV, the key, the model files, the output. The tests script them, so a test
 * imports this file without a run, a key or a network.
 */
export interface SemanticDeps {
  fetch: typeof fetch;
  typesafeKey: () => string | null;
  loadEmbedder: (modelDir: string, spec: ModelSpec) => Promise<EmbedderHandle>;
  out: (text: string) => void;
  resultsDir: string;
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

function randomUnit(rnd: () => number, dims: number): Float32Array {
  const v = new Float32Array(dims);
  let sum = 0;
  for (let i = 0; i < dims; i += 1) {
    const x = Math.sqrt(-2 * Math.log(rnd() || 1e-12)) * Math.cos(2 * Math.PI * rnd());
    v[i] = x;
    sum += x * x;
  }
  const norm = Math.sqrt(sum);
  for (let i = 0; i < dims; i += 1) v[i] = (v[i] ?? 0) / norm;
  return v;
}

interface ScaleRow {
  rules: number;
  coldMs: number;
  p50: number;
  p95: number;
  max: number;
  matrixMb: number;
  /** n × dims × 4 bytes: the Float32Array of the cache alone */
  vectorsMb: number;
  heapMb: number;
  rssMb: number;
}

/** `nearest()` (top 50, brute-force cosine) over `n` random unit vectors in one scope file. */
function scale(spec: ModelSpec, n: number, queries = 40): ScaleRow {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-semantic-scale-"));
  try {
    const stores = openStores(dir, ["scale"]);
    stores.scopes.create("scale");
    const db = stores.scopes.open("scale");
    const rnd = mulberry32(n);
    db.transaction(() => {
      insert(db, "source", jamieSource());
      for (let seq = 1; seq <= n; seq += 1) {
        const row = ruleRow(seq, "scale");
        insert(db, "rule", row);
        const base = { rule_id: String(row.id), statement: `Synthetische Regel Nummer ${String(seq)}`, keywords: "[]", relations: "[]" };
        insert(db, "rule_version", version({ ...base, version: 1, status: "proposed" }));
        insert(db, "rule_version", version({ ...base, version: 2, status: "confirmed" }));
      }
    })();
    const missing = missingVectors(db, spec);
    const now = new Date(AT);
    for (let i = 0; i < missing.length; i += 2000) {
      const rows = missing.slice(i, i + 2000).map((m) => ({ seq: m.seq, version: m.version, model: spec.id, dims: spec.dims, textSha256: textSha256(m.text), vector: randomUnit(rnd, spec.dims) }));
      writeVectors(db, rows, now);
    }
    const gc = (globalThis as { gc?: () => void }).gc;
    gc?.();
    const before = process.memoryUsage();
    const t0 = performance.now();
    nearest(db, spec, randomUnit(rnd, spec.dims), 50, false);
    const coldMs = performance.now() - t0;
    gc?.();
    const after = process.memoryUsage();
    const times: number[] = [];
    for (let i = 0; i < queries; i += 1) {
      const q = randomUnit(rnd, spec.dims);
      const t = performance.now();
      nearest(db, spec, q, 50, false);
      times.push(performance.now() - t);
    }
    const row: ScaleRow = {
      rules: n,
      coldMs,
      p50: percentile(times, 0.5),
      p95: percentile(times, 0.95),
      max: Math.max(...times),
      matrixMb: (after.arrayBuffers - before.arrayBuffers) / 1e6,
      vectorsMb: (n * spec.dims * 4) / 1e6,
      heapMb: (after.heapUsed - before.heapUsed) / 1e6,
      rssMb: rssMb(),
    };
    stores.scopes.close();
    stores.ops.close();
    return row;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- judge of stage c ----------

/** Stage-c time limit for Gemini: the most the config allows, so slow calls show in the latency, not as failures. */
const GEMINI_TIMEOUT_MS = 5000;

/** Tokens a Gemini request of 50 heads is expected to take before the first one reports its own. */
const GEMINI_FIRST_ALLOWANCE = 12_000;

type JudgeName = "jev" | `gemini-${Judge}`;

function judgeOf(name: string | undefined): JudgeName {
  const wanted = name ?? "jev";
  const known: string[] = ["jev", ...JUDGES.map((j) => `gemini-${j}`)];
  if (!known.includes(wanted)) throw new Error(`--judge takes one of ${known.join(", ")}`);
  return wanted as JudgeName;
}

interface StageJudge {
  client: JevClient;
  before?: () => Promise<void>;
  statuses: Record<string, number>;
}

/** Gemini behind the JEV interface; the pacer waits before each query for the largest request seen so far. */
function geminiJudge(judge: Judge): StageJudge {
  const pacer = new Pacer();
  const statuses: Record<string, number> = {};
  let allowance = GEMINI_FIRST_ALLOWANCE;
  const client = geminiClient({
    apiKey: geminiKey(),
    judge,
    fetch: (input, init) => fetch(input, init),
    now: () => performance.now(),
    onRequest: (tokens) => {
      pacer.record(tokens);
      allowance = Math.max(allowance, tokens);
    },
    onStatus: (status) => {
      statuses[String(status)] = (statuses[String(status)] ?? 0) + 1;
    },
  });
  return { client, before: () => pacer.before(allowance), statuses };
}

// ---------- main ----------

export async function semantic(argv: readonly string[], deps: SemanticDeps): Promise<void> {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const modelDir = arg("--model-dir") ?? join(homedir(), ".groundnote-eval", "models");
  const SPEC = specOf(arg("--model"));
  const jevModel = jevModelArg(argv);
  const out = arg("--out") ?? (jevModel === DEFAULT_JEV_MODEL ? "latest" : `latest-${jevModel}`);
  if (!/^[\w.-]+$/.test(out)) throw new Error("--out must be a plain file name");
  const sweep = (arg("--sweep") ?? "").split(",").filter((s) => s !== "").map(Number);
  if (sweep.some((t) => !(t >= 0 && t <= 1))) throw new Error("--sweep takes thresholds between 0 and 1");
  const variants = sweep.length > 0 ? (["abc"] as Variant[]) : ((arg("--variants") ?? "a,ab,abc").split(",") as Variant[]);
  const scaleList = (arg("--scale") ?? "").split(",").filter((s) => s !== "").map(Number);
  const judge = judgeOf(arg("--judge"));
  if (judge !== "jev" && jevModel !== DEFAULT_JEV_MODEL) throw new Error("--jev-model needs --judge jev");
  const answered = new AnsweredModels(deps.fetch);
  const report: Record<string, unknown> = { at: AT, model: SPEC.id, limit: 10, judge };
  const lines: string[] = [];

  // before the model, the temp directory and any network: a missing or open key file stops here
  const gemini = judge === "jev" ? null : judge.slice("gemini-".length) as Judge;
  // a missing or open key file throws a message that names the file, never a key
  const stageJudge: StageJudge | null = variants.includes("abc") && gemini !== null ? geminiJudge(gemini) : null;

  // scale first: it needs no model and no network, so a failure there costs no JEV call
  const scaleRows = scaleList.map((n) => scale(SPEC, n));
  const { rules, queries } = loadSynthetic(argv.includes("--no-answer-extra"));
  const handle = await deps.loadEmbedder(modelDir, SPEC);
  if (handle.state.state !== "ready") throw new Error("embedder not ready");
  const embedder = handle.state.embedder;
  const rssModel = rssMb();

  const dir = mkdtempSync(join(tmpdir(), "groundnote-semantic-"));
  try {
    const key = variants.includes("abc") && gemini === null ? deps.typesafeKey() : null;
    const reranked = key !== null || stageJudge !== null;
    const config = evalConfig([SCOPE], modelDir, reranked, SPEC.id, sweep.length > 0 ? 0 : undefined, stageJudge === null ? undefined : GEMINI_TIMEOUT_MS);
    const settings = searchSettings(config);
    const built = buildScopes(dir, rules, config);
    const db = built.stores.scopes.open(SCOPE);
    await embedder.embed(["Aufwärmen"], "query");
    const t0 = performance.now();
    const embedded = await embedAll(db, embedder, new Date(AT));
    const embedSeconds = (performance.now() - t0) / 1000;
    const logs = sink();
    const b = stageB(handle, logs.log);
    const client = stageJudge?.client ?? (key === null ? null : jevStageClient(key, jevModel, answered.fetch));
    const c = client === null ? null : stageC(config, client, built.stores.ops, logs.log);
    const before = stageJudge?.before;

    lines.push(`## Synthetic corpus: ${String(rules.length)} rules, ${String(queries.length)} queries, ${SPEC.id}, limit 10\n`);
    lines.push(`Embedded ${String(embedded)} current versions in ${embedSeconds.toFixed(1)} s. RSS after model load ${String(rssModel)} MB.\n`);
    const rows: { name: string; m: Metrics }[] = [];
    const perCategory: Record<string, Record<string, Metrics>> = {};
    const rss: Record<string, number> = {};
    let jev: (Usage & { failed: number }) | null = null;
    for (const variant of variants) {
      if (variant === "abc" && c === null) {
        lines.push("Variant abc skipped: no TYPESAFE_API_KEY and no keychain item typesafe-api-key.\n");
        continue;
      }
      const superseded = new Set(rules.filter((r) => r.status === "superseded").map((r) => r.id));
      if (sweep.length > 0) {
        const all = await runVariant(built, settings, stagesFor(variant, b, c), queries, 50, before);
        rss[variant] = rssMb();
        const cats = [...new Set(queries.map((q) => q.category))].sort();
        for (const t of sweep) {
          const name = `abc t=${String(t)}`;
          rows.push({ name, m: metrics(atThreshold(all, t), superseded) });
          perCategory[name] = Object.fromEntries(cats.map((cat) => [cat, metrics(atThreshold(all.filter((r) => r.q.category === cat), t), superseded)]));
        }
        jev = { ...usage(built.stores.ops), failed: all.filter((r) => r.c !== "ran").length };
        report.sweep = Object.fromEntries(sweep.map((t) => [String(t), perCategory[`abc t=${String(t)}`]]));
        continue;
      }
      const res = await runVariant(built, settings, stagesFor(variant, b, c), queries, 10, variant === "abc" ? before : undefined);
      const m = metrics(res, superseded);
      rows.push({ name: variant, m });
      rss[variant] = rssMb();
      const cats = [...new Set(queries.map((q) => q.category))].sort();
      perCategory[variant] = Object.fromEntries(cats.map((cat) => [cat, metrics(res.filter((r) => r.q.category === cat), superseded)]));
      if (variant === "abc") jev = { ...usage(built.stores.ops), failed: res.filter((r) => r.c !== "ran").length };
    }
    lines.push(variantTable(rows));
    lines.push(`\nRSS after each variant (MB): ${Object.entries(rss).map(([k, v]) => `${k} ${String(v)}`).join(", ")}\n`);
    lines.push("Stage states per variant (queries):\n");
    for (const { name, m } of rows) lines.push(`- ${name}: b ${JSON.stringify(m.stageB)}; c ${JSON.stringify(m.stageC)}`);
    if (jev !== null && stageJudge === null) {
      jev.costUsd = jevUsd(jevModel, jev.inputTokens);
      report.jevModel = { requested: jevModel, answered: answered.counts };
      lines.push(`\nJEV model: requested ${jevModel}, answers by model ${JSON.stringify(answered.counts)}.`);
      lines.push(`\nJEV (variant abc): ${String(jev.calls)} calls, ${String(jev.failed)} queries where stage c did not run, ${String(jev.unmetered)} unmetered, ${String(jev.inputTokens)} input tokens, ${String(jev.outputTokens)} output tokens, ${jev.costUsd.toFixed(4)} USD (cap 0.5 USD).`);
    }
    if (jev !== null && stageJudge !== null) {
      // the stage booked these tokens at the JEV price; Gemini's list price applies instead
      jev.costUsd = usdOf(jev.inputTokens);
      report.geminiStatuses = stageJudge.statuses;
      lines.push(`\n${judge} (variant abc, timeout ${String(GEMINI_TIMEOUT_MS)} ms): ${String(jev.calls)} calls, ${String(jev.failed)} queries where stage c did not run, ${String(jev.unmetered)} unmetered, HTTP errors ${JSON.stringify(stageJudge.statuses)}, ${String(jev.inputTokens)} input tokens, ${jev.costUsd.toFixed(4)} USD at list price (free tier: 0).`);
    }
    const names = rows.map((r) => r.name);
    lines.push(`\nPer category (R@5 / MRR / no-answer with hit), ${names.join(" → ")}:\n`);
    lines.push(`| Category | n | ${names.map((n) => `${n} R@5`).join(" | ")} | ${names.map((n) => `${n} MRR`).join(" | ")} |\n|---|---|${names.map(() => "---|---").join("|")}|`);
    for (const cat of Object.keys(perCategory[names[0] ?? "a"] ?? {})) {
      const ms = names.map((n) => perCategory[n]?.[cat]);
      const first = ms[0];
      if (first === undefined) continue;
      if (cat === "no_answer") {
        lines.push(`| ${cat} | ${String(first.n)} | ${ms.map((m) => `${String(m?.noAnswerWithHit ?? NaN)}/${String(m?.negatives ?? NaN)} with hit`).join(" | ")} | ${ms.map(() => "–").join(" | ")} |`);
        continue;
      }
      lines.push(`| ${cat} | ${String(first.n)} | ${ms.map((m) => f2(m?.recall5 ?? NaN)).join(" | ")} | ${ms.map((m) => f2(m?.mrr ?? NaN)).join(" | ")} |`);
    }

    const cosines = await cosineReport(built, embedder, queries);
    lines.push("\n## Cosine distribution (stage b, for a minimum cosine)\n");
    lines.push(cosineTables(cosines));
    lines.push(`\nStage b alone (nearest() over current vectors, answerable queries): R@5 ${f2(cosines.bOnly.recall5)}, Hit@5 ${f2(cosines.bOnly.hit5)}, MRR ${f2(cosines.bOnly.mrr)}.`);
    report.synthetic = { rules: rules.length, queries: queries.length, embedded, embedSeconds, rssModelMb: rssModel, rss, rows, perCategory, jev, cosines };
    built.stores.scopes.close();
    built.stores.ops.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  if (scaleRows.length > 0) {
    lines.push(`\n## Scale: nearest() top 50 over random unit vectors (${String(SPEC.dims)} dims), 40 queries each\n`);
    lines.push("| Rules | first call incl. matrix build ms | p50 ms | p95 ms | max ms | matrix cache MB (ArrayBuffers growth) | of which vectors MB | heap MB | RSS MB |\n|---|---|---|---|---|---|---|---|---|");
    for (const s of scaleRows) lines.push(`| ${String(s.rules)} | ${ms0(s.coldMs)} | ${s.p50.toFixed(1)} | ${s.p95.toFixed(1)} | ${s.max.toFixed(1)} | ${s.matrixMb.toFixed(0)} | ${s.vectorsMb.toFixed(0)} | ${s.heapMb.toFixed(0)} | ${String(s.rssMb)} |`);
    const perRule = Math.max(...scaleRows.map((s) => s.p95 / s.rules));
    const limit = Math.floor(100 / perRule / 1000) * 1000;
    lines.push(`\nLinear from the slowest p95 per rule: nearest() passes 100 ms at about ${String(limit)} rules per scope.`);
    report.scale = { rows: scaleRows, rulesAt100ms: limit };
  }

  const text = lines.join("\n");
  deps.out(text);
  mkdirSync(deps.resultsDir, { recursive: true });
  writeFileSync(join(deps.resultsDir, `${out}.json`), JSON.stringify(report, null, 1) + "\n");
  writeFileSync(join(deps.resultsDir, `${out}.md`), text + "\n");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deps: SemanticDeps = {
    fetch: (input, init) => fetch(input, init),
    typesafeKey,
    loadEmbedder,
    out: (text) => {
      console.log(text);
    },
    resultsDir: join(here, "results"),
  };
  try {
    await semantic(process.argv.slice(2), deps);
  } catch (error) {
    // our checks name a flag, a missing model or key file names the file; never a key
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
