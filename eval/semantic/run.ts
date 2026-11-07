/**
 * Measures stages b (bge-m3, local) and c (JEV reranker) through the real `search()` on the
 * synthetic corpus of eval/lexical: variants a, ab, abc with limit 10. Usage:
 *   pnpm eval:semantic                              # a, ab, abc (abc calls JEV with a 0.5 USD cap)
 *   pnpm eval:semantic -- --variants a,ab            # without stage c
 *   pnpm eval:semantic -- --scale 20000,50000        # plus nearest() latency over random vectors
 *   pnpm eval:semantic -- --model-dir <dir>          # default ~/.groundnote-eval/models
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { searchSettings } from "../../src/domain/rules.js";
import { textSha256 } from "../../src/search/semantic/text.js";
import { missingVectors, nearest, writeVectors } from "../../src/search/semantic/vector-store.js";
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
  SPEC,
  stageB,
  stageC,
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

function loadSynthetic(): { rules: EvalRule[]; queries: EvalQuery[] } {
  const docs = json(join(here, "../lexical/data/corpus.json")) as CorpusDoc[];
  const queries = json(join(here, "../lexical/data/queries.json")) as CorpusQuery[];
  const successors = new Map(docs.flatMap((d) => (d.superseded_by === undefined || d.superseded_by === null ? [] : [[d.superseded_by, d.id] as const])));
  return {
    rules: docs.map((d) => ({ ...d, scope: SCOPE, supersedes: successors.get(d.id) ?? null, superseded_by: d.superseded_by ?? null })),
    queries: queries.map((q) => ({ id: q.id, category: q.category, text: q.text, scopes: [SCOPE], relevant: q.relevant, forbidden: q.forbidden ?? [], at: AT })),
  };
}

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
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
function scale(n: number, queries = 40): ScaleRow {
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
    const missing = missingVectors(db, SPEC);
    const now = new Date(AT);
    for (let i = 0; i < missing.length; i += 2000) {
      const rows = missing.slice(i, i + 2000).map((m) => ({ seq: m.seq, version: m.version, model: SPEC.id, dims: SPEC.dims, textSha256: textSha256(m.text), vector: randomUnit(rnd, SPEC.dims) }));
      writeVectors(db, rows, now);
    }
    const gc = (globalThis as { gc?: () => void }).gc;
    gc?.();
    const before = process.memoryUsage();
    const t0 = performance.now();
    nearest(db, SPEC, randomUnit(rnd, SPEC.dims), 50, false);
    const coldMs = performance.now() - t0;
    gc?.();
    const after = process.memoryUsage();
    const times: number[] = [];
    for (let i = 0; i < queries; i += 1) {
      const q = randomUnit(rnd, SPEC.dims);
      const t = performance.now();
      nearest(db, SPEC, q, 50, false);
      times.push(performance.now() - t);
    }
    const row: ScaleRow = {
      rules: n,
      coldMs,
      p50: percentile(times, 0.5),
      p95: percentile(times, 0.95),
      max: Math.max(...times),
      matrixMb: (after.arrayBuffers - before.arrayBuffers) / 1e6,
      vectorsMb: (n * SPEC.dims * 4) / 1e6,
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

// ---------- main ----------

async function main(): Promise<void> {
  const modelDir = arg("--model-dir") ?? join(homedir(), ".groundnote-eval", "models");
  const variants = (arg("--variants") ?? "a,ab,abc").split(",") as Variant[];
  const scaleList = (arg("--scale") ?? "").split(",").filter((s) => s !== "").map(Number);
  const report: Record<string, unknown> = { at: AT, model: SPEC.id, limit: 10 };
  const lines: string[] = [];

  // scale first: it needs no model and no network, so a failure there costs no JEV call
  const scaleRows = scaleList.map((n) => scale(n));
  const { rules, queries } = loadSynthetic();
  let handle;
  try {
    handle = await loadEmbedder(modelDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (handle.state.state !== "ready") throw new Error("embedder not ready");
  const embedder = handle.state.embedder;
  const rssModel = rssMb();

  const dir = mkdtempSync(join(tmpdir(), "groundnote-semantic-"));
  try {
    const key = variants.includes("abc") ? typesafeKey() : null;
    const config = evalConfig([SCOPE], modelDir, key !== null);
    const settings = searchSettings(config);
    const built = buildScopes(dir, rules, config);
    const db = built.stores.scopes.open(SCOPE);
    await embedder.embed(["Aufwärmen"], "query");
    const t0 = performance.now();
    const embedded = await embedAll(db, embedder, new Date(AT));
    const embedSeconds = (performance.now() - t0) / 1000;
    const logs = sink();
    const b = stageB(handle, logs.log);
    const c = key === null ? null : stageC(config, key, built.stores.ops, logs.log);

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
      const res = await runVariant(built, settings, stagesFor(variant, b, c), queries);
      const superseded = new Set(rules.filter((r) => r.status === "superseded").map((r) => r.id));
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
    if (jev !== null) {
      lines.push(`\nJEV (variant abc): ${String(jev.calls)} calls, ${String(jev.failed)} queries where stage c did not run, ${String(jev.unmetered)} unmetered, ${String(jev.inputTokens)} input tokens, ${String(jev.outputTokens)} output tokens, ${jev.costUsd.toFixed(4)} USD (cap 0.5 USD).`);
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

  const out = lines.join("\n");
  console.log(out);
  mkdirSync(join(here, "results"), { recursive: true });
  writeFileSync(join(here, "results/latest.json"), JSON.stringify(report, null, 1) + "\n");
  writeFileSync(join(here, "results/latest.md"), out + "\n");
}

await main();
