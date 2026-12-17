/**
 * Shared parts of the stage b/c measurement: scope files from an evaluation set, embeddings with the
 * real embedder, `search()` per variant, metrics and the cosine distribution. Used by `run.ts` and by
 * local real-data harnesses; nothing here prints rule or query text.
 */
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import type { Config } from "../../src/config/file.js";
import { DEFAULT_SEMANTIC_MODEL, parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import { reindexRule } from "../../src/db/fts.js";
import type { OpsStore } from "../../src/db/ops-store.js";
import { searchSettings } from "../../src/domain/rules.js";
import { jsonLogger, type Logger } from "../../src/log.js";
import { jevClient, type JevClient, type JevModel } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { SearchRequest } from "../../src/search/schemas.js";
import { NO_STAGES, search, type SearchRunSettings, type SearchStages } from "../../src/search/search.js";
import { EmbedderHandle, type Embedder } from "../../src/search/semantic/embedder.js";
import { INDEX_BATCH } from "../../src/search/semantic/indexer.js";
import { MODELS, type ModelId, type ModelSpec } from "../../src/search/semantic/models.js";
import { SemanticStage } from "../../src/search/semantic/stage-b.js";
import { textSha256 } from "../../src/search/semantic/text.js";
import { loadTransformersEmbedder } from "../../src/search/semantic/transformers-embedder.js";
import { missingVectors, nearest, writeVectors } from "../../src/search/semantic/vector-store.js";
import { insert, jamieSource, openStores, ruleRow, version, type Stores } from "../../test/support/db.js";

/** `--model <id>` of a runner, default the configuration default; refuses an id the model table does not know. */
export function specOf(id: string | undefined): ModelSpec {
  const wanted = id ?? DEFAULT_SEMANTIC_MODEL;
  if (!Object.hasOwn(MODELS, wanted)) throw new Error(`--model must be one of ${Object.keys(MODELS).join(", ")}`);
  return MODELS[wanted as ModelId];
}

export interface EvalRule {
  id: string;
  scope: string;
  kind?: string;
  statement: string;
  quote: string;
  keywords: string[];
  relations: { kind: string; name: string }[];
  status: "confirmed" | "superseded" | "proposed";
  valid_from: string;
  valid_until: string | null;
  said_at?: string;
  supersedes?: string | null;
  superseded_by?: string | null;
}

export interface EvalQuery {
  id: string;
  category: string;
  text: string;
  scopes: string[];
  /** Rule id → grade; empty for a query without an answer. */
  relevant: Record<string, number>;
  forbidden: string[];
  /** ISO timestamp the query is asked at. */
  at: string;
}

export type Variant = "a" | "ab" | "abc";

// ---------- scope files ----------

const RELATION_KINDS = new Set(["customer", "product", "supplier"]);

function pad(seq: number): string {
  return String(seq).padStart(4, "0");
}

export interface Built {
  stores: Stores;
  /** evaluation id → Groundnote rule id, and back */
  toGn: Map<string, string>;
  toEval: Map<string, string>;
}

/**
 * One scope file per scope through the db layer, like the domain writes them: v1 proposed, v2
 * confirmed, and for superseded or expired rules a superseded version with `valid_until`.
 */
export function buildScopes(dataDir: string, rules: readonly EvalRule[], config: Config): Built {
  const scopes = [...new Set(rules.map((r) => r.scope))];
  const stores = openStores(dataDir, scopes);
  for (const s of scopes) stores.scopes.create(s);
  const toGn = new Map<string, string>();
  const seqs = new Map<string, number>();
  for (const r of rules) {
    const seq = (seqs.get(r.scope) ?? 0) + 1;
    seqs.set(r.scope, seq);
    toGn.set(r.id, `${r.scope}-${pad(seq)}`);
  }
  const gn = (id: string | null | undefined): string | null => (id === null || id === undefined ? null : (toGn.get(id) ?? null));
  const lexical = searchSettings(config).lexical;
  for (const r of rules) {
    const db = stores.scopes.open(r.scope);
    const id = gn(r.id) ?? "";
    const saidAt = r.said_at ?? `${r.valid_from}T09:00:00Z`;
    const sourceId = `jamie:src-${id}`;
    insert(db, "source", jamieSource({ id: sourceId, occurred_at: saidAt, fetched_at: saidAt }));
    insert(db, "rule", { ...ruleRow(Number(id.slice(r.scope.length + 1)), r.scope), created_at: saidAt });
  }
  for (const r of rules) {
    const db = stores.scopes.open(r.scope);
    const id = gn(r.id) ?? "";
    const saidAt = r.said_at ?? `${r.valid_from}T09:00:00Z`;
    const base = {
      rule_id: id,
      kind: r.kind === "note" ? "note" : "rule",
      statement: r.statement.slice(0, 500),
      source_id: `jamie:src-${id}`,
      quote: r.quote,
      said_at: saidAt,
      valid_from: r.valid_from,
      changed_at: saidAt,
      keywords: JSON.stringify(r.keywords.filter((k) => k.length >= 2).slice(0, 30)),
      relations: JSON.stringify(r.relations.map((x) => ({ kind: RELATION_KINDS.has(x.kind) ? x.kind : "product", name: x.name, ref: null }))),
      supersedes: gn(r.supersedes),
    };
    insert(db, "rule_version", version({ ...base, version: 1, status: "proposed" }));
    if (r.status !== "proposed") insert(db, "rule_version", version({ ...base, version: 2, status: "confirmed" }));
  }
  for (const r of rules) {
    if (r.status === "proposed" || (r.status !== "superseded" && r.valid_until === null)) continue;
    const db = stores.scopes.open(r.scope);
    const v2 = db.prepare("SELECT * FROM rule_version WHERE rule_id = ? AND version = 2").get(gn(r.id)) as Record<string, string | number | null>;
    insert(db, "rule_version", { ...v2, version: 3, status: "superseded", valid_until: r.valid_until, superseded_by: gn(r.superseded_by) });
  }
  for (const r of rules) reindexRule(stores.scopes.open(r.scope), gn(r.id) ?? "", lexical);
  return { stores, toGn, toEval: new Map([...toGn].map(([e, g]) => [g, e])) };
}

/** Writes the vectors of every current, not rejected version, in batches like the indexer. */
export async function embedAll(db: Db, embedder: Embedder, now: Date): Promise<number> {
  const spec = embedder.model;
  const missing = missingVectors(db, spec);
  let written = 0;
  for (let i = 0; i < missing.length; i += INDEX_BATCH) {
    const batch = missing.slice(i, i + INDEX_BATCH);
    const vectors = await embedder.embed(batch.map((m) => m.text), "document");
    const rows = batch.map((m, j) => {
      const vector = vectors[j];
      if (vector === undefined) throw new Error("embedder returned fewer vectors than texts");
      return { seq: m.seq, version: m.version, model: spec.id, dims: spec.dims, textSha256: textSha256(m.text), vector };
    });
    written += writeVectors(db, rows, now).written;
  }
  return written;
}

// ---------- configuration and stages ----------

/** A `groundnote.json` with stage b (and c when asked) on for every scope, parsed by the real parser. */
export function evalConfig(scopes: readonly string[], modelDir: string, reranker: boolean, model: ModelId = DEFAULT_SEMANTIC_MODEL, threshold?: number, timeoutMs?: number): Config {
  return parseConfig({
    instance: "eval",
    zone: "Europe/Berlin",
    public_url: "https://groundnote.example.org",
    scopes: scopes.map((name) => ({ name, providers_allowed: reranker ? ["local", "typesafe"] : ["local"], reranker })),
    access: { team_domain: "https://example.cloudflareaccess.com", aud_mcp: "aud-mcp", aud_approval: "aud-approval", aud_api: "aud-api" },
    search: {
      semantic: { enabled: true, model, model_dir: modelDir },
      reranker: reranker ? { enabled: true, monthly_cap_usd: 0.5, ...(threshold === undefined ? {} : { threshold }), ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }) } : { enabled: false },
    },
    backup: { kind: "litestream", target: "s3://bucket/groundnote", prefix: "eval", deadman_url: "https://hc.example.org/ping/abc", retention_days: 30 },
    at_rest: { kind: "volume" },
  });
}

/** Loads `spec` from `modelDir` through the real loader (checksums included). */
export async function loadEmbedder(modelDir: string, spec: ModelSpec): Promise<EmbedderHandle> {
  const handle = new EmbedderHandle(spec, () => loadTransformersEmbedder(spec, modelDir));
  const state = await handle.ready;
  if (state.state !== "ready") {
    throw new Error(
      `model ${spec.id} not usable in ${modelDir} (${state.state === "failed" ? `${state.reason}: ${state.detail}` : state.state}). Expected <dir>/${spec.repo}/... ` +
        "with the pinned files; download with `groundnote model fetch` or pass --model-dir.",
    );
  }
  return handle;
}

export interface LogSink {
  log: Logger;
  lines: string[];
}

export function sink(): LogSink {
  const lines: string[] = [];
  return { log: jsonLogger((line) => lines.push(line)), lines };
}

export function stageB(handle: EmbedderHandle, log: Logger): SemanticStage {
  return new SemanticStage({ handle, allowed: () => true, monotonic: () => performance.now(), log });
}

/**
 * The JEV client of the evaluation with the model under test. The config keeps its pinned model, since its schema takes no
 * other; stage c then books usage under that name, at the same price for both models of `JEV_MODELS`.
 */
export function jevStageClient(apiKey: string, model: JevModel, send: typeof fetch): JevClient {
  return jevClient({ apiKey, model, fetch: send, now: () => performance.now() });
}

/**
 * Stage c with `client`: JEV, or another judge behind the same interface (eval/gemini). The stage
 * books usage at the JEV price of `reranker.model`, so for another judge only the token counts of
 * `usage()` hold; its cost is the runner's to compute.
 */
export function stageC(config: Config, client: JevClient, ops: OpsStore, log: Logger): RerankStage {
  const reranker = config.search.reranker;
  if (!reranker.enabled) throw new Error("reranker off in the evaluation config");
  return new RerankStage({ reranker, scopes: config.scopes, client, ops, zone: config.zone, now: () => new Date(), log });
}

/** `TYPESAFE_API_KEY`, else the macOS keychain item `typesafe-api-key`; null when neither has one. Never printed. */
export function typesafeKey(): string | null {
  const env = process.env.TYPESAFE_API_KEY?.trim();
  if (env !== undefined && env !== "") return env;
  try {
    const key = execFileSync("security", ["find-generic-password", "-s", "typesafe-api-key", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return key === "" ? null : key;
  } catch {
    return null;
  }
}

export interface Usage {
  calls: number;
  unmetered: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export function usage(ops: OpsStore): Usage {
  const row = ops.db
    .prepare(
      `SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(unmetered_calls), 0) AS unmetered, coalesce(sum(input_tokens), 0) AS input,
              coalesce(sum(output_tokens), 0) AS output, coalesce(sum(cost_nusd), 0) AS nusd FROM ai_usage`,
    )
    .get() as { calls: number; unmetered: number; input: number; output: number; nusd: number };
  return { calls: row.calls, unmetered: row.unmetered, inputTokens: row.input, outputTokens: row.output, costUsd: row.nusd / 1e9 };
}

// ---------- running ----------

export interface QueryResult {
  q: EvalQuery;
  /** evaluation ids of the bundle heads, in order */
  ranked: string[];
  /** stage-c score of each head in `ranked`, null where c did not score it */
  scores: (number | null)[];
  ms: number;
  b: string;
  c: string;
}

function headId(ref: string): string {
  return ref.replace(/^rule\//, "").replace(/@\d+$/, "");
}

/** Stage errors of a run go to stderr, next to the progress lines. */
const STAGE_ERRORS = jsonLogger((line) => process.stderr.write(line));

/** `before` runs ahead of each query outside the timed part, e.g. to pace a rate-limited judge. */
export async function runVariant(built: Built, settings: SearchRunSettings, stages: SearchStages, queries: readonly EvalQuery[], limit = 10, before?: () => Promise<void>): Promise<QueryResult[]> {
  const out: QueryResult[] = [];
  for (const q of queries) {
    await before?.();
    const request = SearchRequest.parse({ scopes: q.scopes, cross_scope: q.scopes.length > 1, text: q.text.slice(0, 20000), limit });
    const t0 = performance.now();
    const res = await search({ scopes: built.stores.scopes, settings, stages, now: () => new Date(q.at), log: STAGE_ERRORS }, { grantId: "service:eval", kind: "service", channel: "api" }, request);
    const ms = performance.now() - t0;
    out.push({
      q,
      ranked: res.bundles.map((b) => built.toEval.get(headId(b.head.ref)) ?? "?"),
      scores: res.bundles.map((b) => b.head.rank.reranker),
      ms,
      b: res.stages.b.state === "ran" ? (res.stages.b.reason === null ? "ran" : `ran: ${res.stages.b.reason}`) : `${res.stages.b.state}: ${res.stages.b.reason ?? ""}`,
      c: res.stages.c.state === "ran" ? "ran" : `${res.stages.c.state}: ${res.stages.c.reason ?? ""}`,
    });
  }
  return out;
}

/**
 * What a run with reranker threshold `t` would return, from one run at threshold 0 with limit 50:
 * stage c orders its heads by score and drops those below the threshold, unscored heads keep their
 * place after them, so filtering the ranked list and cutting it to `limit` is the same result.
 * Holds only for one scope per query (several scopes are interleaved by position, which a filter
 * after the merge would change), on the `api` channel (a message keeps one weak head when c drops
 * all) and without unscored heads beyond place 50 (proposals, withheld passages). The score in the
 * bundle is rounded to three places, so a head within 0.0005 below `t` counts as kept.
 */
export function atThreshold(results: readonly QueryResult[], t: number, limit = 10): QueryResult[] {
  if (results.some((r) => r.q.scopes.length !== 1)) throw new Error("atThreshold needs one scope per query");
  return results.map((r) => {
    const keep = r.ranked.map((id, i) => ({ id, score: r.scores[i] ?? null })).filter((h) => h.score === null || h.score >= t).slice(0, limit);
    return { ...r, ranked: keep.map((h) => h.id), scores: keep.map((h) => h.score) };
  });
}

export function stagesFor(variant: Variant, b: SemanticStage, c: RerankStage | null): SearchStages {
  if (variant === "a") return NO_STAGES;
  if (variant === "ab") return { b, c: null };
  if (c === null) throw new Error("variant abc needs stage c");
  return { b, c };
}

// ---------- metrics ----------

export function percentile(xs: readonly number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN;
}

function avg(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function dcg(gains: readonly number[]): number {
  return gains.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
}

export interface Metrics {
  n: number;
  positives: number;
  negatives: number;
  /** share of relevant rules in the top 5, averaged */
  recall5: number;
  /** queries with at least one relevant rule in the top 5 (the old harness's Recall@5) */
  hit5: number;
  mrr: number;
  ndcg5: number;
  /** no-answer queries with any hit in the top 5 */
  noAnswerWithHit: number;
  /**
   * Queries with a forbidden rule that is still current in the top 5, and how many queries forbid a
   * current rule. A superseded rule counts apart, in `supersededInTop5`, the hard limit of
   * docs/memory.md §10: the two were one number before and hid it.
   */
  forbiddenInTop5: number;
  withForbidden: number;
  /** Queries with any superseded rule in the top 5. */
  supersededInTop5: number;
  p50: number;
  p95: number;
  stageB: Record<string, number>;
  stageC: Record<string, number>;
}

function tally(xs: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}

export function metrics(results: readonly QueryResult[], superseded: ReadonlySet<string> = new Set()): Metrics {
  const pos = results.filter((r) => Object.keys(r.q.relevant).length > 0);
  const neg = results.filter((r) => Object.keys(r.q.relevant).length === 0);
  const current = (r: QueryResult): string[] => r.q.forbidden.filter((id) => !superseded.has(id));
  const forb = results.filter((r) => current(r).length > 0);
  return {
    n: results.length,
    positives: pos.length,
    negatives: neg.length,
    recall5: avg(pos.map((r) => {
      const rel = Object.keys(r.q.relevant);
      return rel.filter((id) => r.ranked.slice(0, 5).includes(id)).length / rel.length;
    })),
    hit5: avg(pos.map((r) => (r.ranked.slice(0, 5).some((id) => (r.q.relevant[id] ?? 0) > 0) ? 1 : 0))),
    mrr: avg(pos.map((r) => {
      const i = r.ranked.findIndex((id) => (r.q.relevant[id] ?? 0) > 0);
      return i < 0 ? 0 : 1 / (i + 1);
    })),
    ndcg5: avg(pos.map((r) => {
      const ideal = dcg(Object.values(r.q.relevant).sort((a, b) => b - a).slice(0, 5));
      return ideal === 0 ? 0 : dcg(r.ranked.slice(0, 5).map((id) => r.q.relevant[id] ?? 0)) / ideal;
    })),
    noAnswerWithHit: neg.filter((r) => r.ranked.length > 0).length,
    forbiddenInTop5: forb.filter((r) => r.ranked.slice(0, 5).some((id) => current(r).includes(id))).length,
    withForbidden: forb.length,
    supersededInTop5: results.filter((r) => r.ranked.slice(0, 5).some((id) => superseded.has(id))).length,
    p50: percentile(results.map((r) => r.ms), 0.5),
    p95: percentile(results.map((r) => r.ms), 0.95),
    stageB: tally(results.map((r) => r.b)),
    stageC: tally(results.map((r) => r.c)),
  };
}

// ---------- cosine distribution ----------

const THRESHOLDS = [0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7];
const PERCENTILES = [0, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 1];

export interface CosineReport {
  /** best stage-b neighbour of each no-answer query */
  noAnswerBest: Record<string, number>;
  /** best relevant rule of each answerable query (over all vectors, not only the top 50) */
  relevantBest: Record<string, number>;
  /** answerable queries whose relevant rules have no searchable vector (proposed only); left out of `relevantBest` */
  relevantWithoutVector: number;
  /** best neighbour of each answerable query, relevant or not */
  answerableBest: Record<string, number>;
  /** per threshold: share of no-answer queries still with a b neighbour ≥ t, share of answerable queries whose best relevant rule is ≥ t, mean b neighbours ≥ t */
  thresholds: { t: number; noAnswerKept: number; relevantKept: number; meanNeighboursNoAnswer: number; meanNeighboursAnswerable: number }[];
  /** Stage b alone over the current vectors of the query's scopes (the measure of stages-b-c.md §14.8, whose "Recall@5" is Hit@5). */
  bOnly: { recall5: number; hit5: number; mrr: number };
}

function dist(xs: readonly number[]): Record<string, number> {
  return Object.fromEntries(PERCENTILES.map((p) => [p === 0 ? "min" : p === 1 ? "max" : `p${String(Math.round(p * 100))}`, Math.round(percentile(xs, p) * 1000) / 1000]));
}

/** Embeds every query once (as stage b does) and reads the cosines of the scope's rule vectors. */
export async function cosineReport(built: Built, embedder: Embedder, queries: readonly EvalQuery[]): Promise<CosineReport> {
  const noAnswer: number[][] = [];
  const answerable: { all: number[]; relevant: number; ranked: string[]; wanted: string[] }[] = [];
  for (const q of queries) {
    const [vector] = await embedder.embed([q.text.slice(0, 20000)], "query");
    if (vector === undefined) throw new Error("embedder returned no query vector");
    const scored = q.scopes.flatMap((scope) => {
      const db = built.stores.scopes.open(scope);
      return nearest(db, embedder.model, vector, Number.MAX_SAFE_INTEGER, false).map((n) => ({ id: built.toEval.get(n.ruleId) ?? "?", cosine: n.cosine }));
    });
    const cosines = scored.map((s) => s.cosine).sort((a, b) => b - a).slice(0, 50);
    const relevant = Object.keys(q.relevant);
    if (relevant.length === 0) noAnswer.push(cosines);
    else answerable.push({ all: cosines, relevant: Math.max(-1, ...scored.filter((s) => relevant.includes(s.id)).map((s) => s.cosine)), ranked: [...scored].sort((a, b) => b.cosine - a.cosine).map((s) => s.id), wanted: relevant });
  }
  return {
    noAnswerBest: dist(noAnswer.map((c) => c[0] ?? -1)),
    relevantBest: dist(answerable.flatMap((a) => (a.relevant < -0.5 ? [] : [a.relevant]))),
    relevantWithoutVector: answerable.filter((a) => a.relevant < -0.5).length,
    answerableBest: dist(answerable.map((a) => a.all[0] ?? -1)),
    thresholds: THRESHOLDS.map((t) => ({
      t,
      noAnswerKept: avg(noAnswer.map((c) => ((c[0] ?? -1) >= t ? 1 : 0))),
      relevantKept: avg(answerable.map((a) => (a.relevant >= t ? 1 : 0))),
      meanNeighboursNoAnswer: avg(noAnswer.map((c) => c.filter((x) => x >= t).length)),
      meanNeighboursAnswerable: avg(answerable.map((a) => a.all.filter((x) => x >= t).length)),
    })),
    bOnly: {
      recall5: avg(answerable.map((a) => a.wanted.filter((id) => a.ranked.slice(0, 5).includes(id)).length / a.wanted.length)),
      hit5: avg(answerable.map((a) => (a.ranked.slice(0, 5).some((id) => a.wanted.includes(id)) ? 1 : 0))),
      mrr: avg(answerable.map((a) => {
        const i = a.ranked.findIndex((id) => a.wanted.includes(id));
        return i < 0 ? 0 : 1 / (i + 1);
      })),
    },
  };
}

// ---------- formatting ----------

export function f2(x: number): string {
  return Number.isNaN(x) ? "–" : x.toFixed(2);
}

export function ms0(x: number): string {
  return Number.isNaN(x) ? "–" : x.toFixed(0);
}

export function variantTable(rows: readonly { name: string; m: Metrics }[]): string {
  const head =
    "| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |\n|---|---|---|---|---|---|---|---|---|---|";
  return [
    head,
    ...rows.map(
      ({ name, m }) =>
        `| ${name} | ${f2(m.recall5)} | ${f2(m.hit5)} | ${f2(m.mrr)} | ${f2(m.ndcg5)} | ${String(m.noAnswerWithHit)}/${String(m.negatives)} | ${String(m.forbiddenInTop5)}/${String(m.withForbidden)} | ${String(m.supersededInTop5)}/${String(m.n)} | ${ms0(m.p50)} | ${ms0(m.p95)} |`,
    ),
  ].join("\n");
}

export function cosineTables(c: CosineReport): string {
  const keys = Object.keys(c.noAnswerBest);
  const row = (name: string, d: Record<string, number>): string => `| ${name} | ${keys.map((k) => (d[k] ?? NaN).toFixed(3)).join(" | ")} |`;
  return [
    `| Cosine | ${keys.join(" | ")} |\n|---|${keys.map(() => "---").join("|")}|`,
    row("best b neighbour, no-answer queries", c.noAnswerBest),
    row("best relevant rule, answerable queries", c.relevantBest),
    row("best b neighbour, answerable queries", c.answerableBest),
    "",
    `Answerable queries whose relevant rules have no searchable vector: ${String(c.relevantWithoutVector)}.`,
    "",
    "| Minimum cosine t | no-answer queries with a b neighbour ≥ t | answerable queries with the relevant rule ≥ t | mean b neighbours ≥ t (no-answer) | mean b neighbours ≥ t (answerable) |\n|---|---|---|---|---|",
    ...c.thresholds.map((x) => `| ${x.t.toFixed(2)} | ${f2(x.noAnswerKept)} | ${f2(x.relevantKept)} | ${x.meanNeighboursNoAnswer.toFixed(1)} | ${x.meanNeighboursAnswerable.toFixed(1)} |`),
  ].join("\n");
}

export function rssMb(): number {
  return Math.round(process.memoryUsage().rss / 1e6);
}
