# Search stages b (local embeddings) and c (JEV reranker): module cut

> **Status: built** (cut drafted 2026-11-06, implemented on `feat/search-stages`). Sections 1 to
> 14 keep the design text; where the build differs, section 15 names the deviation and wins.
> Measurements are in section 16. Open points are in section 14. Contract sections: [architecture.md](../architecture.md) §6.5, §7, §15.4;
> providers and data location: [providers.md](../providers.md); purge: [redaction.md](../redaction.md)
> §2, §4; deviation: [abweichungen.md](../abweichungen.md) D101.

## 1. Summary

Stage a (lexical, synchronous) stays the recall floor. Stage b embeds the query with a local ONNX
model (`@huggingface/transformers`, optional dependency, model files only from disk) and scores it
brute force against the `vec_rule` table **in the scope file**; a and b are fused by RRF (k = 60).
Stage c sends the query and the statements of the top 50 heads of a scope in **one** call to JEV
(`jev-1.14.0`, TypeSafe AI, USA), keeps heads with a score ≥ 0.5 and orders by that score. Every
response names state and reason per stage; b or c not running is never an error. `search()`
becomes `async`.

## 2. Starting state (evidence, before the build)

| What | Where |
|---|---|
| `search()` is synchronous, stages b/c hard-wired to `STAGE_OFF` | `src/search/search.ts:162`, `:219` |
| `SearchStage` interface (no implementations), `Candidate`, `StageQuery` without the query text | `src/search/stage.ts:4-35` |
| Stage a returns up to 200 hits on current versions | `src/search/stage-a.ts:37` |
| `HeadHit` has only `rankA`; bundle writes `rank.b/rrf/reranker = null` | `src/search/bundle.ts:40-48`, `:234` |
| Response schema already carries `stages.{a,b,c}`, `rank.{a,b,rrf,reranker}`, `found_via` | `src/search/schemas.ts:30`, `:80-86`, `:130` |
| Config: `semantic: Off`, `reranker: Off` | `src/config/file.ts:20`, `:89-90` |
| Every rule write ends in `reindexRule` inside the write transaction | `src/db/fts.ts:84`; callers `src/domain/proposals.ts:160`, `src/decision/decide.ts:231-281` |
| Every committed write calls `ScopeStore.recordWrite` | `src/db/scope-store.ts:158`; 5 call sites (`rg "recordWrite\("`) |
| Scope migrations 0001–0003 exist; redaction.md reserves 0004/0005 on paper | `src/db/migrations/scope/index.ts`, redaction.md §3.1, §4 |
| Ops migrations 0001–0002 | `src/db/migrations/ops/index.ts` |
| Coverage is computed only for the first 50 stage-a candidates (private `explain`) | `src/search/lexical/index.ts:520` |
| JEV request form: `{model, state: {request}, questions: {id: {type: "noul", instructions: {question, rule}, criteria}}}`, answer `answers[id].noul`, `usage.input_tokens` | `git show origin/feat/jev-eval:eval/jev/run.ts` lines 10-170 |

Callers of `search()`: `src/http/routes/search.ts:16` (handler already `async`),
`src/mcp/tools/search-rules.ts:29` (inside the synchronous `runTool`, `src/mcp/result.ts:71`) and the
test helper `test/search/support.ts:4` (used by `test/search/*.test.ts`, `test/fuzz/search.test.ts`
and others). No other module imports the function; `src/approval/queries.ts`,
`src/decision/rejected-similar.ts`, `src/domain/proposals.ts`, `src/domain/provenance.ts` import
only types.

## 3. Module cut

| File | Responsibility | Single writer of |
|---|---|---|
| `src/search/stage.ts` | `SearchStage`, `StageRequest`, `StageOutcome`, `Candidate` (changed, section 4) | — |
| `src/search/fusion.ts` | `rrf()` over ranked lists | — |
| `src/search/search.ts` | `async search()`, flow and time budget (section 7), stage aggregation | `search_log` (as today) |
| `src/search/semantic/models.ts` | model table (section 5.1) | — |
| `src/search/semantic/model-files.ts` | `verifyModelFiles`, `fetchModel` (SHA-256 per file) | files under `model_dir` |
| `src/search/semantic/embedder.ts` | `Embedder` interface, `pool()` (CLS, L2 norm), priority queue | — |
| `src/search/semantic/transformers-embedder.ts` | **only** file importing `@huggingface/transformers` (dynamic `import()`) | — |
| `src/search/semantic/text.ts` | `embeddingText(version)`: statement, keywords, relations (no quote, no speaker) | — |
| `src/search/semantic/vector-store.ts` | **only** module with SQL on `vec_rule`; matrix cache; delete functions | `vec_rule` |
| `src/search/semantic/indexer.ts` | `VectorIndexer`: background catch-up, rebuild, progress | (via vector-store) |
| `src/search/semantic/stage-b.ts` | `SemanticStage implements SearchStage` | — |
| `src/search/rerank/jev-client.ts` | **only** module that calls `api.typesafe.ai`; request, retry, answer parsing, price table | — |
| `src/search/rerank/budget.ts` | `monthIn`, `spentThisMonthUsd`, `spentByGrantThisMonthUsd`, `spentPerGrantThisMonthUsd`, `spentByAgentsThisMonthUsd`, `recordUsage` | `ai_usage` (ops file) |
| `src/search/rerank/stage-c.ts` | `RerankStage implements SearchStage` | — |
| `src/search/lexical/index.ts` | new `LexicalResult.explain(seqs)` so b-only hits get `coverage`, `matched_terms`, `found_via` | — |
| `src/db/migrations/scope/0005-vectors.ts` | `vec_rule` (section 6.1) | — |
| `src/db/migrations/ops/0004-ai-usage.ts`, `0007-ai-usage-grant.ts` | `ai_usage` (section 6.2) | — |
| `src/config/file.ts` | `search.semantic`, `search.reranker`, `scopes[].reranker` (section 8) | config |
| `src/ops/app.ts`, `src/ops/cli-commands.ts` | `POST /ops/vector-index/:scope/rebuild`, `GET /ops/vector-index`, CLI (section 10) | — |
| `src/mcp/result.ts` | `runToolAsync` (same error mapping as `runTool`) | — |
| `src/main.ts` | builds stages, starts the indexer, passes `TYPESAFE_API_KEY` | — |

Architecture tests (same pattern as the existing import tests): `@huggingface/transformers` only in
`transformers-embedder.ts`; the string `vec_rule` only in `vector-store.ts` and the migration;
`api.typesafe.ai` only in `jev-client.ts`; `ai_usage` only in `budget.ts` and the migration.

## 4. Interfaces

```ts
// src/search/stage.ts
export interface Candidate { scope: string; ruleId: string; seq: number; version: number; score: number }

export interface StageQuery {
  text: string | undefined;              // request.text; stages b and c need it
  terms: readonly string[];              // as today
  variants: Readonly<Record<string, readonly string[]>>;
  includeProposals: boolean;
}

export type StageOutcome =
  | { state: "ran"; reason: string | null; candidates: Candidate[] }   // b: neighbours; c: scored heads
  | { state: "failed" | "budget"; reason: string };

/** Per request; b embeds the query once in `start`, `run` is per scope. */
export interface StageRequest {
  run(input: { scope: string; db: Db; candidates: readonly Candidate[] }): Promise<StageOutcome>;
}

export interface SearchStage {
  name: "b" | "c";
  /** Non-null = the stage does not run for this scope (off, not-allowed, failed before start). */
  availability(scope: string): StageState | null;
  readiness(scopes: readonly string[], grantId: string): StageReadiness;   // on while at least one scope could run it
  start(input: { query: StageQuery; grantId: string; deadline: number; signal: AbortSignal }): StageRequest;
}

// src/search/fusion.ts
export const RRF_K = 60;
/** Σ 1 / (k + rank) over the lists that contain the key; rank is 1-based. */
export function rrf<K>(lists: readonly (readonly K[])[], k = RRF_K): Map<K, number>;

// src/search/semantic/embedder.ts
export type EmbedKind = "query" | "document";
export interface Embedder {
  readonly model: ModelSpec;
  /** L2-normalized, length model.dims each. Queries jump the queue ahead of indexing batches. */
  embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]>;
}
export type EmbedderLoad =
  | { ok: true; embedder: Embedder }
  | { ok: false; reason: "package-missing" | "model-missing" | "checksum-mismatch" | ModelDirReason | "load-error"; detail: string };
// ModelDirReason: "model-dir-symlink" | "model-dir-owner" | "model-dir-writable" | "model-dir-parent" | "model-dir-unreadable"
export type EmbedderLoader = (spec: ModelSpec, modelDir: string) => Promise<EmbedderLoad>;
/** CLS pooling done here from token-level output and attention mask, independent of pipeline options. */
export function pool(tokens: Float32Array, dims: number, mask: readonly number[]): Float32Array;

// src/search/semantic/vector-store.ts (single writer of vec_rule)
export interface VectorRow { seq: number; version: number; model: string; dims: number; textSha256: string; vector: Float32Array }
export interface IndexStats { total: number; embedded: number; otherModel: number }
export function writeVectors(db: Db, rows: readonly VectorRow[], now: Date): { written: number; discarded: number };
export function missingVectors(db: Db, spec: ModelSpec, opts?: { force: boolean }): { seq: number; version: number; text: string }[];
export function indexStats(db: Db, spec: ModelSpec): IndexStats;
export function nearest(db: Db, spec: ModelSpec, query: Float32Array, k: number, includeProposals: boolean): { seq: number; version: number; ruleId: string; cosine: number }[];
export function deleteVersionVectors(db: Db, ruleId: string, version: number): number;   // rows removed
export function deleteRuleVectors(db: Db, ruleId: string): number;                      // all versions
export function invalidateVectors(db: Db): void;                                         // drop the matrix cache

// src/search/semantic/indexer.ts
export interface VectorIndexer {
  notify(scope: string): void;                     // after a committed write (debounced 500 ms)
  rebuild(scope: string): { queued: number };       // force: re-embed every current version
  status(scope: string): IndexStats & { running: boolean; lastError: string | null };
  stop(): Promise<void>;
}

// src/search/rerank/jev-client.ts
export const JEV_MODELS = { "jev-1.14.0": { nanoUsdPerInputToken: 42 }, "jev-1.16.0": { nanoUsdPerInputToken: 42 } } as const;   // 0.042 USD / 1M; 1.16 for eval/ only, the config refuses it
export type JevResult =
  | { ok: true; scores: number[]; inputTokens: number; outputTokens: number; attempts: number }
  | { ok: false; reason: "timeout" | "network" | "http"; status: number | null; inputTokens: number | null };
export interface JevClient {
  score(input: { query: string; statements: readonly string[]; deadline: number; signal: AbortSignal }): Promise<JevResult>;
}
export function jevClient(deps: { apiKey: string; model: keyof typeof JEV_MODELS; fetch: typeof fetch; now: () => number }): JevClient;

// src/search/rerank/budget.ts (single writer of ai_usage)
export function monthIn(zone: string, now: Date): string;                               // "YYYY-MM"
export function spentThisMonthUsd(ops: OpsStore, now: Date, zone: string): number;       // also read by `doctor`
export function recordUsage(ops: OpsStore, entry: { now: Date; zone: string; provider: "typesafe";
  model: string; scope: string; inputTokens: number | null; outputTokens: number | null }): void;
```

`HeadHit` (`src/search/bundle.ts:40`) gains `rankB`, `rankRrf`, `rankReranker` (each
`number | null`); `buildBundle` writes them into `rank` instead of the three `null`s.

## 5. Stage b

### 5.1 Model table (`semantic/models.ts`)

Every model of the table is covered; the measurements (section 14, items 8 and 9) decide which one the docs recommend.

```ts
export interface ModelFile { path: string; sha256: string; bytes: number }
export interface ModelSpec {
  id: "granite-embedding-311m-multilingual-r2" | "granite-embedding-97m-multilingual-r2"; // config value and vec_rule.model
  repo: string; revision: string;            // Hugging Face repo and pinned commit (40 hex)
  dtype: "q8" | "fp32" | "fp16";
  modelFileName?: string;                    // transformers.js model_file_name where the ONNX file is not model<dtype suffix>.onnx
  files: readonly ModelFile[];               // every file transformers.js reads, relative to <repo>/
  dims: number; maxTokens: number;              // every model pools the CLS token
  queryPrefix: string; documentPrefix: string;
}
```

| `id` | `repo` | dtype | pooling | dims | query prefix | document prefix |
|---|---|---|---|---|---|---|
| `granite-embedding-311m-multilingual-r2` | `ibm-granite/granite-embedding-311m-multilingual-r2` | IBM's quint8 file `onnx/model_quint8_avx2.onnx` (`modelFileName`, dtype `fp32` = no suffix) | `cls` | 768 | `""` | `""` |
| `granite-embedding-97m-multilingual-r2` | `ibm-granite/granite-embedding-97m-multilingual-r2` | as above | `cls` | 384 | `""` | `""` |

The granite models are ModernBERT; transformers.js 3.8.1 loads them with `AutoModel` (checked
2026-11-11). IBM ships no `model_quantized.onnx`; its `model_quint8_avx2.onnx` runs on x86 and on
Apple silicon (measured there; x86 is the platform the file was built for, not measured). Measurement: section 14, item 9.

`revision`, `files[].sha256` and `files[].bytes` are taken once from the pinned commit when the
model is added (download, hash, record); a unit test checks that every entry has a 40-hex revision
and 64-hex hashes. `bge-m3` (BAAI) and `qwen3-embedding-0.6b` (Alibaba) were removed without
transition (models of Chinese origin, [abweichungen.md](../abweichungen.md) D443).
`maxTokens` 512: a rule is short (statement ≤ 500 chars); a long query is truncated by the
tokenizer.

### 5.2 Loading without network

`transformers-embedder.ts` does `await import("@huggingface/transformers")`; `ERR_MODULE_NOT_FOUND`
→ `package-missing`. Before the import it checks the files with `verifyModelFiles` (size, then
SHA-256 streamed, once per start, in the background). Then: `env.allowRemoteModels = false`,
`env.allowLocalModels = true`, `env.localModelPath = model_dir`, `env.useFSCache = false` (names checked against the pinned version);
`AutoTokenizer` and `AutoModel.from_pretrained(repo, { dtype, local_files_only: true })`. Pooling
and normalisation in `pool()` from the token-level output and the attention mask (CLS = position 0,
which must be attended), so the result does not depend on which `pooling` options
the pinned version of the library knows. Package version exact in `optionalDependencies` (no `^`);
`onnxruntime-node` comes with it (check `pnpm` build-script allowance, section 14).

Queue: one inference at a time; queries go before indexing batches; at most 4 waiting queries,
more → `failed` "embedder busy". An inference cannot be cancelled: at the deadline the stage stops
waiting, the result is discarded.

### 5.3 What is embedded and when

`embeddingText` = `statement` + `\n` + keywords joined by `, ` + `\n` + relations as
`kind name`. **No quote, speaker or source link**: the quote is source text (often personal data),
JEV was measured on rule texts, and a source redaction then never touches vectors.

**Passages (D403) turn this premise around for Notion pages.** The current version of a Notion source a
connector fetched (`kind = 'notion'`, `feeder` `connector:…`; a copy from a foreign file gets none) is
cut into passages (one heading section each, split near 900 characters; `src/search/passages/build.ts`),
written to `passage` and `lex_passage_*` by `src/db/passages.ts` in the transaction that stored the
version, and embedded by the
same indexer after the rules (`vec_passage`, text = page title and heading path in front, then the
passage). A vector of an unchanged passage text is carried over to the new row. A source redaction now
removes vectors too: `DERIVED_PURGES` entry `passage-index` deletes the passages, their lexical rows and
vectors. The passage tables have their own vocabulary and document count, so passages never move the IDF
of the rule search. A file stored before D403, or with an older cut, is cut again when the index is
first asked for; the indexer asks for it before each pass (`IndexerDeps.prepare`).

Indexing cannot run in the write transaction (async). Proposal: **background catch-up**.

1. `ScopeStore` gets an optional `onWrite(scope)` listener; `recordWrite` calls it after the commit
   (the five existing call sites need no change). `main.ts` wires it to `indexer.notify`.
2. `reindexRule` (`src/db/fts.ts:84`) also calls `invalidateVectors(db)` (drops the matrix cache;
   no SQL on `vec_rule`).
3. The indexer, per scope with b available: `missingVectors` (current, not rejected, not redacted
   versions without a row of the configured model, dims and text hash) → batches of 8 →
   `embed(…, "document")` → `writeVectors`. Runs at start for every scope (catch-up after crash,
   restore, model change) and 500 ms after the last `notify`.
4. `writeVectors` writes in one short transaction and **discards** a row when, at write time, its
   `version` is no longer the current version, the rule is rejected or redacted, or the text hash
   differs from the current `embeddingText`. So an in-flight embedding can never bring back a
   redacted text. In the same transaction it deletes older-version rows of the same `seq`.
5. Search reports gaps (section 9): rows of another model or dimension count as missing.

### 5.4 Scoring

`nearest()` keeps one matrix per scope connection (`WeakMap<Db, …>` like `lexicalIndexes`,
`src/db/fts.ts:64`): `Float32Array` of n × dims plus `seq`, `version`, `rule_id`, status, built from
`vec_rule` joined with `current_version` (`v.version = c.version`, `v.model = spec.id`,
`v.dims = spec.dims`). Vectors are normalised, cosine = dot product. Proposals only with
`include_proposals`. Top `SEMANTIC_POOL = 50` by cosine, ties by `seq`. Memory ≈ 4 KB per rule
(10 000 rules ≈ 40 MB); 10 000 × 1024 multiply-adds ≈ a few ms.

## 6. Storage

### 6.1 Scope migration `0005-vectors.ts` (section 14.4)

```sql
CREATE TABLE vec_rule (                  -- derived; rebuilt from rule_version at any time
  seq INTEGER NOT NULL REFERENCES rule(seq),
  version INTEGER NOT NULL CHECK (version >= 1),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 64),     -- ModelSpec.id
  dims INTEGER NOT NULL CHECK (dims BETWEEN 1 AND 8192),
  text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),     -- of embeddingText()
  vector BLOB NOT NULL CHECK (length(vector) = dims * 4),         -- float32 little-endian (explicit), L2-normalized
  embedded_at TEXT NOT NULL CHECK (embedded_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (seq, version));
CREATE INDEX vec_rule_model ON vec_rule (model, dims);
```

No `WITHOUT ROWID` (rows of 4 KB). Not append-only (no trigger), so `backup verify`
(`not-ahead-of-live`, `export-hashes`) ignores it; not part of the export. The BLOB is written and read as explicit little-endian; the vector store
checks `os.endianness()`, and on a big-endian host stage b is `failed` (the service still starts, stage a runs).

### 6.2 Ops migration `0004-ai-usage.ts`

```sql
CREATE TABLE ai_usage (
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),   -- in config.zone
  provider TEXT NOT NULL CHECK (provider IN ('typesafe')),
  model TEXT NOT NULL,
  scope TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  unmetered_calls INTEGER NOT NULL DEFAULT 0 CHECK (unmetered_calls >= 0),   -- timeout/network: tokens unknown
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_nusd INTEGER NOT NULL DEFAULT 0 CHECK (cost_nusd >= 0),               -- nano-USD, exact integer
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (month, provider, model, scope));
CREATE TRIGGER ai_usage_grows BEFORE UPDATE ON ai_usage
WHEN NEW.calls < OLD.calls OR NEW.unmetered_calls < OLD.unmetered_calls OR NEW.input_tokens < OLD.input_tokens
  OR NEW.output_tokens < OLD.output_tokens OR NEW.cost_nusd < OLD.cost_nusd
BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER ai_usage_no_delete BEFORE DELETE ON ai_usage BEGIN SELECT RAISE(ABORT, 'append-only'); END;
```

Ops migration `0007-ai-usage-grant.ts` rebuilds the table with `grant_id TEXT NOT NULL DEFAULT ''` in the primary key.
Rows from before it keep `''`: they count for `monthly_cap_usd` and for no grant.

`recordUsage` upserts (`ON CONFLICT … DO UPDATE SET calls = calls + excluded.calls, …`); cost =
`input_tokens × 42` nano-USD (`JEV_MODELS`). `spentThisMonthUsd` = `SUM(cost_nusd) / 1e9` for
`monthIn(zone, now)`, `spentByGrantThisMonthUsd` the same for one `grant_id`. The month is the calendar month in `config.zone` (2026-12-31T23:30Z is
`2027-01` in Europe/Berlin). A call runs only in one of `RERANK_CALLS_PER_GRANT` (2) places per grant and
`RERANK_CALLS_PER_INSTANCE` (8) per instance; a search waits for a place until its deadline, else `failed`
(`reranker-busy` in the log). In its place it checks both caps again and reserves its estimated cost
(`MAX_REQUESTS_PER_SCORE` × the estimate of its body) until its usage is recorded; reservations count
against both caps like booked usage (D267). Parallel searches therefore overshoot a cap by at most one call,
as long as the provider reports no more tokens than the estimate; if it reports more, by at most the eight
calls in flight. An unmetered call (timeout) is booked with an estimate of its input tokens
like every call without `usage` (section 15.11). A usage write that fails (SQLITE_BUSY) is kept in
memory per `ai_usage` row, counts against both caps and is written before the next budget check, with
the next usage, and once more when the service stops (`RerankStage.flush`, after the last search, before
`ops.close()`).

**Known limit:** what that last write cannot store is lost, with the error `reranker-usage-lost
{unbooked_rows}`, and so is everything unbooked when the process is killed. The bill at TypeSafe is then
higher than `ai_usage` by those calls, and a cap counts them no more after the restart. It takes a failed
write and then a stop or a crash; each such row is at most what ran since the last write that worked.

## 7. Flow of `search()` and time budget

```text
async search(deps, caller, request)
  t0 = monotonic()
  b = stages.b.start({query, deadline: t0 + SEMANTIC_DEADLINE_MS, signal})   // starts the query embedding (ORT threads)
  per scope: a-hits = runStageA(...)                                        // synchronous, runs while b embeds
  per scope (parallel): b-outcome = availability(scope) ?? await b.run({scope, db, candidates: a-hits})
  per scope: pool = a-hits ∪ b-hits                                         // every a-hit stays (recall floor)
             order = (b ran ? rrf([a order, b order]) : a value) × date weight (architecture.md §7.4, D483)
             b-only hits: coverage, matched_terms, found_via via LexicalResult.explain(seqs); found_via += "semantic"
             heads = resolve → relation → entity → dedupe (as scopeHeads today)
  any scope with availability(scope) ≠ null, not all of them → no c at all, no request to TypeSafe: those scopes keep their state, the others `skipped`
  c = stages.c.start({query, grantId, deadline: now + reranker.timeout_ms, signal})
  per scope (parallel): c-outcome = await c.run({scope, db, candidates: heads[0..50)})
             c ran: keep heads with score ≥ threshold of the use (`threshold`, or `threshold_proactive` for purpose message and the proactive channel), order by score desc (ties rrf, then seq); heads past 50 drop
             c ran and search_order "pool": the same kept heads in pool order (inPoolOrder, §17.3); coverage reads the score order
             c not ran: min_coverage as today
  top `limit` per scope → interleave → bundles → search_log per scope → abstention
```

- `SEMANTIC_DEADLINE_MS = 1000` (code constant, see section 14), c: `reranker.timeout_ms`. Worst
  case ≈ a + 1000 ms + 1000 ms; usual (measured JEV p50 171 ms) a + embedding + ~200 ms.
- `rank.b` = cosine, 4 decimals, null if b did not find the head; `rank.rrf` = RRF sum, 6 decimals,
  null if b did not run; `rank.reranker` = JEV `noul`, 3 decimals, null if not sent or c did not run.
- c sends per scope one request: `state.request` = `request.text` (or the terms joined by spaces),
  questions keyed `"0"…"49"` (positions, **no rule ids or scope names**), `instructions.rule` = the
  head's `statement` only, with the `criteria` of the measurement (fixed text in `jev-client.ts`).
  Retry once on 429/529 if `Retry-After` (or 200 ms) still fits before the deadline; no retry on
  timeout, network or other status. Any missing or out-of-range answer → `failed`.
- **All scopes or none.** The query says what it is about, whichever scope's heads travel with it, so a
  cross-scope search must not reach TypeSafe because of one allowed scope when it concerns one that is not. A
  scope with `reranker: false` blocks like one without `typesafe`. `search_order` changes none of
  this: a `"pool"` scope sends, blocks and is judged like a `"reranker"` scope (§17).
- Before the call: `spentThisMonthUsd(…) ≥ monthly_cap_usd`, for a grant id other than `person:…` and `service:…` (`cappedAsAgent`, also an id without a colon or an empty one) `spentByAgentsThisMonthUsd(…) ≥ monthly_cap_usd_agents` (all agent grants together, D435), or `spentByGrantThisMonthUsd(…) ≥ monthly_cap_usd_per_grant` (only this grant's search), → `budget`, no call. After it:
  `recordUsage` (also for a failed call: `unmetered_calls + 1` when tokens are unknown).
- **Cross-scope aggregation**: `stages.x.state` = `ran` if the stage
  ran in at least one scope, else `skipped` if a scope has it, else the state of the first scope; `duration_ms` = the longest;
  `reason` = null when all scopes agree on a null reason, else `"<scope>: <reason>; …"` in request
  order. `search_log.stages` of each scope holds **that scope's** states.
- Reasons carry counts and limits only, never query or rule text (they land in `search_log`).

Async callers: `src/http/routes/search.ts:16` → `await search(…)`;
`src/mcp/tools/search-rules.ts:29` → `runToolAsync(…, async () => …)` (new in `src/mcp/result.ts`,
the error mapping of `runTool` moves into a shared function); `test/search/support.ts:4` and every
test using it → `await`. `SearchDeps` gains `stages: { b: SearchStage | null; c: SearchStage | null }`,
`ops: OpsStore`, `monotonic?: () => number`.

## 8. Configuration

```ts
const SemanticModel = z.enum(["granite-embedding-311m-multilingual-r2", "granite-embedding-97m-multilingual-r2"]);
// "bge-m3" and "qwen3-embedding-0.6b" are refused with: "<id>" is no longer supported (model of Chinese origin);
// use "granite-embedding-311m-multilingual-r2" (D443)
const Semantic = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({
    enabled: z.literal(true),
    model: SemanticModel.default("granite-embedding-311m-multilingual-r2"), // stored in every vec_rule row
    model_dir: z.string().min(1).optional(),               // absolute or relative to GROUNDNOTE_DATA_DIR; default <data_dir>/models
  }).strict(),
]);
const Reranker = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({
    enabled: z.literal(true),
    provider: z.literal("typesafe").default("typesafe"),
    model: z.enum(["jev-1.14.0"]).default("jev-1.14.0"),   // pinned; a new model is a code change with a re-measure
    monthly_cap_usd: z.number().min(0).max(1000).default(5),
    monthly_cap_usd_per_grant: z.number().min(0).max(1000).default(1),
    monthly_cap_usd_agents: z.number().min(0).max(1000).default(1),   // all agent grants together (D435)
    timeout_ms: z.number().int().min(100).max(5000).default(1000),
    threshold: z.number().min(0).max(1).default(0.3),
    threshold_proactive: z.number().min(0).max(1).default(0.5),
  }).strict(),
]);
// search: { …, semantic: Semantic.prefault({ enabled: false }), reranker: Reranker.prefault({ enabled: false }) }
// scopes[]: { name, providers_allowed, reranker: z.boolean().default(false), search_order: z.enum(["reranker", "pool"]).default("reranker") }
```

| Owner | Rule |
|---|---|
| `search.semantic` | b runs in a scope only with `enabled: true` **and** `local` in its `providers_allowed`. |
| `search.reranker` + `scopes[].reranker` | c runs in a scope only with `enabled: true`, `scopes[].reranker: true` **and** `typesafe` in `providers_allowed`; default off everywhere. |
| `scopes[].search_order` | `"reranker"` (default): the heads c keeps by score, before the proposals. `"pool"`: c runs, filters and judges as with `"reranker"`; the kept heads keep the a+b order (§17). Without `reranker: true`, or where c did not run, the order is the pool order anyway: no error, redundant. |
| `TYPESAFE_API_KEY` (env, never config) | Required (start refused, `reranker-key-missing`) when at least one scope can run c; must differ from every other secret; never logged. |
| start warnings | `scopes[].reranker: true` without `typesafe` allowed (`reranker-not-allowed`); semantic enabled but package or model missing or the model directory unsafe (`semantic-unavailable`). Neither refuses the start. |
| `model_dir` | Not inside `scopes/` (start refused, `config-invalid`); files are checked by hash. Outside the data directory it gets the permission check of threat model F2 (`modelDirPermissionProblem`): resolved to its real path, it and every entry below it are owned by this user, not group- or world-writable and no symlinks; every parent is owned by root or this user and not writable by others unless sticky. A problem, or a path the check cannot read (EACCES), is no refusal: the load fails with a `ModelDirReason`, b stays `failed` and the log names the path. |

Docs: providers.md "Configuration" gets this shape; next to `scopes[].reranker` it repeats that
query and candidate statements are processed by TypeSafe AI **in the USA**.

## 9. States and reasons

| Stage | state | reason (exact text pattern) |
|---|---|---|
| b | `off` | `disabled in config` |
| b | `not-allowed` | `provider local not allowed for this scope` |
| b | `failed` | `package @huggingface/transformers not installed` |
| b | `failed` | `model <id> not downloaded (groundnote model fetch)` |
| b | `failed` | `model <id> files do not match their checksums` |
| b | `failed` | `model <id> is loading` |
| b | `failed` | `model directory contains a symlink` · `model directory is not owned by this user` · `model directory is group- or world-writable` · `a parent of the model directory is not owned by root or this user, or writable by others` · `model directory cannot be checked` (path only in the log) |
| b | `failed` | `vector store needs a little-endian host` (the vector matrix is float32 little-endian) |
| b | `failed` | `index empty: 0 of <n> rules embedded, indexing in background` |
| b | `failed` | `deadline of <ms> ms exceeded` · `embedder busy` · `embedding error` (detail only in the log) |
| b | `ran` | null, or `index incomplete: <m> of <n> rules (<p> %) not embedded yet` |
| c | `off` | `disabled in config` · `disabled for this scope` |
| c | `not-allowed` | `provider typesafe not allowed for this scope` |
| c | `budget` | `monthly cap of <cap> USD reached (<YYYY-MM>, <zone>)` · `monthly cap of <cap> USD per grant reached (<YYYY-MM>, <zone>)` |
| c | `skipped` | `another scope of this search does not allow the reranker` |
| c | `failed` | `timeout after <ms> ms` · `provider answered <status>` · `network error` · `invalid answer` · `no free reranker place within <ms> ms` · `withdrawn before sending` (a head or a passage's page was erased while the call waited for its place or its retry; D472) |
| c | `ran` | null; `nothing to rerank` when no head reached c (no call, no cost) |
| b, c | `failed` | `internal error` when the stage throws (section 15.13; class and code only in the log) |

## 10. Commands

- `groundnote model fetch [--model <id>] [--json]` (local, no ops socket; model and `model_dir` from
  `groundnote.json`): downloads `https://huggingface.co/<repo>/resolve/<revision>/<path>` (https
  only, also after redirects) into `<model_dir>/<repo>/<path>.part`, hashes while streaming, renames
  only on a SHA-256 match; directories `0700`, files `0600`; a present file with the right hash is
  skipped. Mismatch → `.part` deleted, exit 3. `groundnote model verify [--model <id>]` → exit 3 on
  any mismatch. The service never downloads.
- Rebuild (route name from architecture §12 kept): `POST /ops/vector-index/:scope/rebuild` → 202
  `{scope, model, queued}`; unknown scope 400 `scope-unknown`; b unavailable 409 `semantic-unavailable`.
  Re-embeds every current version in place (search keeps serving the old rows until each is
  replaced). `GET /ops/vector-index` → `[{scope, model, total, embedded, other_model, running, last_error}]`.
  CLI: `groundnote vector-index rebuild --scope <s>`, `groundnote vector-index status [--json]`.
- `groundnote doctor` (15.3) shows b readiness per scope and `spentThisMonthUsd` against the cap.

## 11. Redaction

`src/redaction/purge.ts` calls, inside the purge transaction, `deleteRuleVectors(db, ruleId)` for
every redacted rule (all versions) and `invalidateVectors(db)`; the following `VACUUM` of the scope
file (redaction.md §4) covers the freed pages, `secure_delete` overwrites them already. Source,
entity and link targets leave `vec_rule` untouched (no quote, speaker or source link is embedded).
`missingVectors` and `writeVectors` skip redacted rules, so the indexer never re-embeds them.
`deleteVersionVectors(db, ruleId, version)` exists for a single-version redaction (D113: not in
Phase 1) and for tests.

## 12. Test plan (no network in tests)

A vitest setup file (new, in `vitest.config.ts`) replaces `globalThis.fetch` with a function that fails the test for any non-loopback
URL. The embedder is a `FakeEmbedder` (deterministic vectors from a word-hash, controllable delay);
JEV is a `fetch` fake returning scripted responses.

| Area | Cases |
|---|---|
| models | every entry: 40-hex revision, 64-hex hashes, dims > 0; only the IBM models are offered |
| `pool()` | CLS picks position 0 and refuses an unattended position 0; output L2-normalized |
| vector-store | BLOB round trip (LE); `missingVectors` for new rule, new version, other model, other dims, changed text hash, rejected, redacted; `writeVectors` discards a stale in-flight row; older-version rows deleted; delete functions return counts and clear the cache |
| `nearest()` | ties by seq, k bound, proposals only on request, only current versions |
| `rrf()` | k = 60 formula; a-only, b-only, both; rounding of `rank.rrf` |
| stage b | every state of section 9 with the fake loader and fake clock; query embedded once for several scopes; queue priority and the busy limit |
| indexer | catch-up at start, notify debounce, model change re-embeds, rebuild in place, stop |
| jev-client | request body snapshot (model, `state.request`, positional ids, `criteria`, no ids or scope names); 429→200; 529→200; 429 twice → failed; Retry-After too long → no retry; 500 no retry; timeout; invalid JSON; missing answer |
| budget | `monthIn` at year end and DST change in Europe/Berlin; upsert sums; nano-USD exact; cap reached → `budget` and no fetch; trigger refuses lower counters and deletes |
| stage c | off (global, scope), not-allowed, budget, each failure → result equals a+b exactly; threshold filter and order; `rank.reranker` |
| `search()` | b and c off: responses identical to today (existing tests unchanged apart from `await`); a+b: b-only head with `found_via` `semantic` and coverage; every a candidate stays in the pool; cross-scope aggregation; per-scope `search_log.stages`; property test: random query text never appears in `stages` |
| config | each new key, defaults, strict unknown keys, key missing/equal → start refused, warnings |
| `model fetch` | fake fetch: `.part`, rename, modes, mismatch exit 3, skip present, https-only redirect |
| architecture | import and SQL boundaries of section 3 |

A manual eval `pnpm eval:semantic` with the real model runs only when package and model are present
(skipped otherwise, never in CI).

## 13. Follow-ups for the documentation (done 2026-11-06)

architecture.md §3, §6.5, §7.8, §11, §12, §15.4; abweichungen.md D2, D3, D101; providers.md;
glossary.md (`<scope>.vector.sqlite` is gone, `timeout_ms`); threat-model.md (external judge,
supply chain); redaction.md §4.

## 14. Decisions on the open questions (2026-11-06)

1. **Key name:** `timeout_ms`, as confirmed by the maintainers (the CLI `doctor` reads it);
   glossary.md line 130 follows. `candidates` (50) stays a code constant.
2. **Empty result after c:** `abstained.reason` gains `below-reranker-threshold` (additive).
3. **`min_coverage` with b/c:** where c ran in a scope, its threshold replaces `min_coverage` there;
   without c, `min_coverage` applies to all heads as today.
4. **Migration numbers:** scope `0005-vectors.ts` (feat/approval-modes holds `0004-approval.ts` and
   merges first), ops `0004-ai-usage.ts`. The redaction worker counts from `0006`.
5. **`SEMANTIC_DEADLINE_MS`:** code constant, 1000 ms.
6. **Docker image:** carries `@huggingface/transformers` and `onnxruntime-node` on a glibc base
   (the native binaries of onnxruntime-node load only against glibc). The model is not in the
   image: `groundnote model fetch` puts it into the data volume (`<data dir>/models`); stage b runs
   once `search.semantic.enabled` is `true`. Documented in providers.md. (Until 2026-11-17 the
   Alpine image stayed lexical-only.)
7. **Channels:** c runs on every channel of a scope where it is switched on; providers.md recommends
   it for proactive mail matching.
8. **Default model:** `granite-embedding-311m-multilingual-r2` (`model` defaults to it when
   `enabled: true`) since 2026-11-17 (item 9, D443). Until then the default was `bge-m3`, measured on
   the synthetic set (300 rules, 180 queries, stage b alone, q8): bge-m3 Recall@5 0.97, MRR 0.89,
   query p50 12 ms, +1.3 GB RSS, 587 MB on disk; qwen3-embedding-0.6b (with query instruction)
   Recall@5 0.92, MRR 0.79, p50 39 ms, +1.5 GB RSS, 625 MB. Both are removed.
9. **Models of non-Chinese origin (2026-11-11).** bge-m3 (BAAI) and qwen3-embedding (Alibaba) were
   compared with IBM's granite-embedding r2 (Apache-2.0) and Google's EmbeddingGemma-300m through
   `search()` (`pnpm eval:semantic -- --variants a,ab --model <id>`, results in
   `eval/semantic/results/synth-<id>.md`, summary in `eval/semantic/results/model-comparison.md`).
   granite-311m equals or beats bge-m3 on the synthetic set and on the real data at about 60 % of
   its memory (process RSS after loading) and about two thirds of its p95 latency; granite-97m comes close at a third of the memory. Both are
   options of `search.semantic.model`. On 2026-11-17 the operator decided: granite-311m is the
   default, bge-m3 and qwen3-embedding are removed without transition (models of Chinese origin,
   D443); a configuration that names one of them fails at start with the replacement named. The
   stored 1024-dimension vectors count as another model, and the indexer re-embeds every scope in
   the background at start (768 dimensions, `vec_rule.model` changes). EmbeddingGemma is not in
   the table: weights in an external-data file that onnxruntime-node 1.21 loads only by path, the
   Gemma terms of use instead of an OSI licence, and no gain on the real data.

## 15. Deviations of the build from the cut

1. **`ops` belongs to the stage, not to `SearchDeps`.** `RerankStage` receives the ops store in its
   constructor; `SearchDeps` gains only `stages: { b, c }` and `monotonic?`.
2. **`RerankSearchStage` carries `timeoutMs`** (`search.reranker.timeout_ms`), so `search()` sets the
   deadline of stage c from the stage, not from a constant.
3. **`JevResult` has a fourth failure reason `invalid`** (answer parsed but unusable: missing or
   out-of-range score, wrong shape); it maps to `failed` with `invalid answer`.
4. **Stage c is always built** (not `null` when off). It answers `availability()` with `off` or
   `not-allowed` itself, so the aggregation in `search()` has one path.
5. **Equal score, pool order.** Where two heads have the same c score (or b cosine), the order of
   the pool decides, not `seq`.
6. **Package import before `verifyModelFiles`.** `transformers-embedder.ts` first imports the
   package (`package-missing` is cheap to detect), then hashes the model files.
7. **One reason without a `scope:` prefix when all scopes agree.** The prefix form of section 7
   applies only if the scopes differ in state or reason.

Added during the build (built; the code is authoritative):

8. **Minimum cosine 0.45 for b neighbours.** A neighbour below 0.45 does not enter the pool. The
   threshold comes from the cosine distribution in section 16 (at 0.45, 88 % of no-answer queries
   still have a neighbour, 96 % of answerable ones keep the relevant rule).
9. **The request to c is cut to 4000 characters** of query text.
10. **Response body of JEV at most 1 MiB**; larger → `failed`.
11. **Calls without `usage` are booked with an estimate** (characters / 4 as input tokens), and
    every HTTP attempt counts, also a retry, so the cap cannot be undercut by a provider that omits
    the field.
12. **Proposals never go to c.** Heads with status `proposed` are appended after the c-ranked heads
    in a+b order; their `rank.reranker` is `null`. Foreign text from a proposal thus never reaches
    the external judge. The one exception is the measurement's probe of §18, which no configuration,
    request or tool reaches: only `eval:nutzen run --variant` sets it, on a run copy.
13. **Two thresholds, one per use.** `threshold` 0.3 for a lookup, `threshold_proactive` 0.5 for a
    search that serves a message: the new request field `purpose: "message"` (set by the prompts
    `prepare_reply` and `file_incoming_mail`) or the `proactive` channel. The cut had one value of
    0.5; the real data re-measured on 2026-11-06 (providers.md) showed that it costs lookups too
    many hits. A prompt can only ask for the field, so an agent that omits it searches at 0.3.
14. **A stage that throws is `failed` with `internal error`.** The search answers with the result
    of a (or a+b); no exception reaches the caller.

## 16. Measurement (`pnpm eval:semantic`, `eval/semantic/results/latest.md`)

Synthetic set: 300 rules, 180 queries, bge-m3 (q8), limit 10, through the real `search()`; the
variants are `a`, `ab` (a + b, RRF) and `abc` (+ JEV).

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer queries with a hit | p50 / p95 ms |
|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 16/16 | 5 / 8 |
| ab | 0.84 | 0.95 | 0.89 | 0.83 | 16/16 | 25 / 114 |
| abc | 0.90 | 0.99 | 0.98 | 0.94 | 5/16 | 241 / 309 |

The largest gains from b are in `paraphrase` (R@5 0.30 → 0.54) and `cross_lingual` (0.48 → 0.85);
c lifts `paraphrase` to 0.84 and `long_mail` to 0.89. JEV: 180 calls, 1 441 694 input tokens,
0.0606 USD for the run. Peak memory with the model loaded was 6.6 GB RSS in the eval process.

**Real data** (74 rules, 52 queries): a Hit@5 0.82, Recall@5 0.75, MRR 0.66, false alarms 11/12;
ab Hit@5 0.88, Recall@5 0.82, MRR 0.77, false alarms 12/12. Re-measured on 2026-11-06: a Hit@5 0.83,
ab 0.88, abc at threshold 0.3 0.85; false alarms 11, 11 and 5 of 12.

**False alarms** (a no-answer query that still returns a head) come from stage a already when
`min_coverage` is 0; b adds no filter, and only stage c lowers them (synthetic: 16/16 → 5/16).
For b alone the minimum cosine of section 15.8 is the lever.

**Scale of `nearest()`** (random unit vectors, 1024 dims, top 50, 40 queries):

| Rules in one scope | first call with matrix build | p50 | p95 | matrix cache |
|---|---|---|---|---|
| 20 000 | 409 ms | 17.6 ms | 20.3 ms | 140 MB |
| 50 000 | 1004 ms | 42.8 ms | 47.9 ms | 388 MB |

Linear extrapolation: `nearest()` passes 100 ms at about 98 000 rules per scope. From there,
consider an index extension (sqlite-vec) instead of the JS brute force.

**Known limit: matrix rebuild after every write.** Each write to a rule or a vector of a scope drops its
matrix cache, and the next search rebuilds it synchronously on the event loop: 409 ms at 20 000
and about 1 s at 50 000 rules (table above). In that time the process answers no other request.
An incremental update of the cached matrix is not built.

**Model comparison** bge-m3 against qwen3-embedding-0.6b: see section 14.8 (both removed since 2026-11-17, D443; the default is granite-embedding-311m-multilingual-r2).

## 17. Order apart from scoring (built 2026-12-18, V-29)

Status: **built** on groundnote#592 (2026-12-18), the run of §17.8 open. Replaces `scopes[].rerank_search` of that PR before it is released.

### 17.1 Context

- Measurement on 78 real cases (hq V-29, case C, 18.12.2026): in scope `privat` rank 1 is wrong in 5/28 positive cases
  with stages a+b, in 14/28 with stage c (jev-1.14.0) and 12/28 (jev-1.16.0); top 5 stays 26/28. `sylvester-ug` is
  unchanged (no confirmed rule, c never asks).
- Cause: c scores only confirmed and superseded heads (`rerankable`, `search.ts:260`); `scopeHeads` (`search.ts:283`)
  puts them in score order before every proposal, and `mergeHeads(…, true)` (`search.ts:341`) sorts passages among them.
- `rerank_search: false` (#592) takes c out of the scope's searches altogether. Two effects follow that the operator has
  not released: `coverageOf` claims at most `partial` (D331: `reached` needs `reranked`, and `cover` gives no verdict),
  and a proactive search keeps its a+b heads without `threshold_proactive`. Operator, 18.12.2026: first check the
  technical separation of order, coverage assessment and the existing thresholds.

### 17.2 What stage c does today

Where c `ran` with reason null on a scope:

| # | Effect | Kind | Where | Read by |
|---|---|---|---|---|
| 1 | score per sent head (`rank.reranker`) | assessment | `stage-c.ts` `run`, `kept` | `coverageOf` `scores` |
| 2 | heads below `threshold`, or `threshold_proactive` for purpose message and channel proactive, drop (rules and passages) | filter | `stage-c.ts` `kept` | answer set, proactive empty or not, abstention |
| 3 | confirmed and superseded heads past `RERANK_CANDIDATES` (50) drop | filter | `scopeHeads` (neither reranked nor proposal) | answer set |
| 4 | the threshold replaces `min_coverage` for scored heads (§14.3) | filter | `scopeHeads` | answer set; nothing at `min_coverage` 0, the default |
| 5 | kept heads by score, descending | order | `kept`, `scopeHeads` | display |
| 6 | scored heads before proposals and before unscored passages | order | `scopeHeads`, `mergeHeads(…, true)` | display |
| 7 | Q10: nothing kept and purpose message → the best a+b head stays, `weak`, first | filter and order | `search.ts:754`, `scopeHeads` | display, coverage `partial` |
| 8 | abstention `below-reranker-threshold` | assessment | `belowThreshold`, `search.ts:854` | `abstained` |
| 9 | `reranked: true` in the coverage facts | assessment | `search.ts:860` | `coverageOf` |
| 10 | coverage verdict over the first 10 kept heads **by score** (`c.candidates.slice(0, 10)`) | assessment | `search.ts:785`, `cover` | ceiling of `coverageOf` |
| 11 | stage state `ran`, `search_log.stages` | assessment | `cStates` | `stages`, log |

Everything that coverage, abstention and the proactive decision read comes from the stage-c outcome or from the set of
heads, with one exception: `coverageOf` takes `scores` from the **shown** bundles after `limit` (`search.ts:857`). A
different order moves other heads inside `limit`, so a naive reorder changes `coverage` (a proposal first at `limit` 1
hides the head that reached `relevance_conversation`).

### 17.3 Decision (proposed): same heads, pool order

For a scope with `search_order: "pool"` stage c runs exactly as today: same request, same filters (2, 3, 4, 7), same
assessment (1, 8–11). Only the order of that scope's heads changes (5, 6 go): they keep the order stages a and b gave
them, rules by their position in `result.candidates`, passages by their position in the passage pool, the two
interleaved by position as in an answer without c (`mergeHeads(…, false)`). The weak head of Q10 keeps its flag at its
pool position.

~~`coverageOf` reads `scores` from a reference list in c's order.~~ Replaced by §17.10 (operator, 18.12.2026):
coverage and the JEV verdict read the bundles the agent receives, in every order.

Consequences:

- **Coverage** comes from the delivered bundles (§17.10), so at a small `limit` a `"pool"` answer that delivers a
  proposal first claims less than c's order would: deliberately, it says what the agent gets.
- **Proactive** decision equals today's: the set before `limit` is today's set, so an empty answer stays empty and
  `threshold_proactive` holds. Abstention, its reason and `best_coverage` stay as well, except where every shown head of
  a `"pool"` scope up to `limit` is erased between the stages (TR2, T10 in §17.7): that answer is empty and abstains.
- **Rank 1 is not certainly the measured a+b rank 1.** It differs where the a+b first head is a confirmed or superseded
  head that c drops (2 or 3), or, with `min_coverage` above 0, where a scored head below it stays (4). `privat` holds 34
  confirmed of 877 rules, so the filter touches few heads; whether one of the 23 right rank-1 heads is among them only the
  run of §17.8 shows.
- Inside `limit` an answer may now hold proposals in front of scored heads: that is the intent of the separation.
- **Data flow and cost as today:** a `privat` search still sends the query and up to 50 rule statements and its passage
  texts to TypeSafe AI in the USA, plus the verdict call over at most 10 delivered statements (§17.10), booked on the same caps. This is the
  existing release of `privat` for stage c (`reranker: true`, `typesafe` allowed); nothing new leaves, nothing less.
- Scopes without the key (default `"reranker"`) run today's code path unchanged.
- The two effects of #592 that blocked the rollout (hq `rollout-0.5.4.md`, „Sperre“) disappear; that note and the
  template of hq#2081 change with the key (§17.5).

### 17.4 Alternatives

| Option | Why not |
|---|---|
| #592: `rerank_search: false`, c off for the scope's searches | coverage at most `partial`, proactive without `threshold_proactive`; not released by the operator. |
| B: pool order without the filter, c only scores and judges | rank 1 is exactly the measured a+b, but proactive searches show confirmed heads JEV put below `threshold_proactive`, and `below-reranker-threshold` never comes. |
| B′: filter only for purpose message and proactive | proactive stays, but conversation answers show heads c drops today and their abstention changes; a mixed rule with no measurement behind it. |
| C: c orders inside the a+b order (scored heads keep the a+b slots of scored heads, or the score joins the RRF) | the optimization the measurement names; a ranking change that needs its own run and a threshold chosen on the optimization half. A later step, not this separation. |
| D: a per-scope threshold | changes the set, not the order; leaves the cause. |

### 17.5 Configuration contract

```ts
// scopes[]: { name, providers_allowed, reranker: z.boolean().default(false),
//             search_order: z.enum(["reranker", "pool"]).default("reranker"),
//             accept_mcp_sources, connected_externally }   // entry stays .strict()
```

| Owner | Rule |
|---|---|
| `scopes[].search_order` (operator, `groundnote.json`; single writer; read by `RerankStage` through its scope list, applied by `search()`) | `"reranker"` (default): as today. `"pool"`: c runs, filters and judges as today; the scope's heads keep the a+b order. Without `reranker: true`, or where c did not `run`, the order is the pool order anyway: no error, redundant. |

- **Replaces `rerank_search`.** The key never shipped (`CHANGELOG.md` `[Unreleased]`; 0.5.3 has none), so no released
  configuration breaks. Breaking for the unreleased hq#2081 template (`rerank_search: false`): it changes to
  `search_order: "pool"` together with this key. An image with `search_order` refuses `rerank_search` (strict) and does
  not start; g8's template fallback (exit 7) would catch it, but the rollout would fail.
- **Why not keep `rerank_search`:** in the new mode c still runs in the search, filters and judges, so „rerank search:
  false“ would be half true, and a boolean cannot take option C later without another key. Why not `stage_c_order`: it
  names the stage instead of what it governs; `search_order` uses the existing term „pool order“ (§7.6a).
- **Old images** (0.5.2, 0.5.3) refuse the key: roll out the image before the configuration, as for #592.
- `jev_uses` keeps needing `reranker: true` (`memory-jev-needs-reranker`, `src/config/memory/index.ts:201`), independent
  of `search_order`. No new stage reason: c is `ran` as today; the answer gains no field.

### 17.6 Where the cut sits

| File, function | Change |
|---|---|
| `src/config/file.ts`, scope entry | `rerank_search` → `search_order` (enum above) |
| `src/search/rerank/stage-c.ts` | `RerankScope.search_order?`; `orderOf(scope)`, absent = `"reranker"`. `readiness`, `run`, `cover`, `ask` as on `main`: the search switch of #592 is gone. |
| `src/search/search.ts`, `RerankSearchStage` | `orderOf?(scope)` |
| `src/search/search.ts`, `runStageC` | as on `main` |
| `src/search/search.ts`, assembly (`perScope`, ~750) | per scope `heads = mergeHeads(scopeHeads(…), passageHeads(…), reranked !== null)` as today; `inPoolOrder(heads, …)` when `orderOf(scope) === "pool"` and c ran; then per-scope `limit` and `interleave`; `coverageOf.scores` from the delivered bundles (§17.10) |
| new pure `inPoolOrder(heads, candidates, pool)` in `search.ts` | rules by index in `candidates`, passages by index in `pool.heads`, interleaved by position; same heads in, same heads out |
| docs | §7, §8, §9 of this file (drop `search disabled for this scope`), `docs/configuration.md`, `docs/guide/configuration-reference.md`, `CHANGELOG.md` |

Alternative wiring: the order per scope in `SearchSettings` instead of the stage port. Cleaner ownership (ordering is the
search's job), but a new per-scope settings path; the stage port already carries the scope list. Proposed: the port.

### 17.7 Tests, red before green

Written against the head of #592 first (red there: unknown key, or c off), then green after the cut. Fixture: a+b order
`P1` (proposal), `C1`, `C2`, `C3` (confirmed), c scores `C1` 0.2, `C2` 0.6, `C3` 0.9, `threshold` 0.3,
`threshold_proactive` 0.5; today's answer `C3, C2, P1`, pool order `P1, C2, C3`.

| # | Proves | Where |
|---|---|---|
| T1 | `"pool"` answers `P1, C2, C3` with the same `rank.reranker` per head as `"reranker"` | `test/search/rerank/stage-c.test.ts`, replaces #592's block at `:552`–`:598` |
| T2 | replaced by T2′ of §17.10: coverage from the delivered bundles, not equal across the orders | same |
| T3 | proactive: all below `threshold_proactive` → empty, `below-reranker-threshold` in both; one above → the same non-empty set | same |
| T4 | Q10: purpose message, nothing kept → same heads, `weak`, `partial` in both | same |
| T5 | without the key and with `"reranker"`: answer, `abstained`, `stages` and the `search_log` row equal to `main`; the existing suites green unchanged | `stage-c.test.ts`; the suites `search.test.ts`, `stages-bc.test.ts` unchanged |
| T6 | a search over a `"pool"` and a `"reranker"` scope: c runs for both in one pass, one request per scope (§7), each scope in its own order, interleaved by position; coverage from the delivered bundles at `limit` 1 and 2 (T2x of §17.10) | `stage-c.test.ts` |
| T7 | passages in a `"pool"` scope: the heads of today, interleaved by position as without c | `test/search/passage-answer.test.ts` |
| T8 | config: default `"reranker"`, refuses another value and `rerank_search`, accepts `jev_uses` with `reranker: true` and `"pool"` | `test/config/file.test.ts` |
| T9 | a `"pool"` scope sends the same JEV request body as a `"reranker"` scope (recording fake client); its verdict call holds the delivered scored heads in delivered order (TV1 of §17.10) | `stage-c.test.ts` |
| T10 | a head erased between the stages: a `"pool"` answer emptied by it claims `none` (TR2); with heads left, coverage and abstention equal in both orders; an erased scored head adds no score (S3) | `stage-c.test.ts` |

### 17.8 Proof on the real cases (`eval:nutzen`)

- Until the inventory list of hq#2080 and the stage-c runner (`--stages abc`, branch `feat/eval-nutzen-stage-c`; this
  branch knows only `a|ab`, `eval/nutzen/run.ts:37`) are merged: tests only (§17.7), `pnpm lint`, `typecheck`, `test`.
- Then the same frozen copies and the same 78 cases, jev-1.14.0, two passes, the cost cap of 0.20 USD per run. Each pass
  runs both orders from **one** set of JEV answers (a replay cache in the runner, keyed by request body), so the passes
  differ only in order; JEV's own variance (4/72 and 3/72 ranks in `privat`) would otherwise blur the comparison.
- Numbers per scope: rank 1 wrong per positive case, top 5, mail cases with a wrong rank-1 head, negative cases with a
  head; per case model-free: `coverage` and proactive empty or not equal between the orders (expected: all 78), and the
  count of cases whose a+b rank-1 head c dropped. That count answers whether the filter costs any of the 23 right ranks.
- Acceptance (to be confirmed by the operator, §17.9): `privat` rank 1 wrong at most 5/28, top 5 26/28, coverage and
  proactive decision equal in every case; `sylvester-ug` unchanged.

### 17.9 Open question for the operator

1. If the run shows that c's filter drops right a+b rank-1 heads (rank 1 worse than 5/28 in `privat`): accept that
   gap and keep the proactive behaviour of today (§17.3), or show every a+b head (option B), which changes the proactive
   decision and abstention? Proposed: decide on the numbers; until then §17.3, because it changes nothing but order.

### 17.10 Coverage from what is delivered (built 2026-12-18, operator decision option A, hq#2090)

Operator, 18.12.2026: coverage is assessed on the information actually delivered to the agent, for every hit limit and
for searches over several scopes; this includes R2 and the separate JEV verdict. An unconfirmed proposal may still be
shown and used as such, with its status clearly visible. This replaces the reference list of §17.3.

**Findings on head 4d566109:**

| # | Where | What reaches coverage without reaching the agent |
|---|---|---|
| F1 | `search.ts:785`–`:790`, `:805`, `:876` | in a `"pool"` scope `scores` come from the reference list in c's order, not from the bundles; at `limit` 1 a proposal is delivered and `covered` comes from a head the agent never gets |
| F2 | `search.ts:794`–`:798` | the verdict judges `c.candidates.slice(0, COVERAGE_CANDIDATES)`: up to 10 kept rule heads by score, however few of them `limit` (default 10, minimum 1, `schemas.ts:26`), the per-scope cut, `interleave` across scopes, the pool order or passages in front let through |
| F3 | `search.ts:800` against `:803` | the verdict runs during the check wait, before `chosen = picked.filter(stands)`: a head erased meanwhile was judged and is not delivered |
| F4 | `compact.ts:143`, `:191`; `mcp/tools/search-rules.ts:50` | the MCP cap (`SEARCH_COMPACT_MAX_CHARS`) drops bundles from the end and passes `full.coverage` on unchanged; in pool order the dropped end can hold the only head at the threshold, and with `detail: "full"` a first bundle alone over the cap leaves none (`compact.ts:188`) while coverage still says `covered` |

The verdict sees no proposal and no passage (`stage-c.ts:292`, rule heads only): it is blind to part of what is
delivered, not fed by what is not, and it only lowers.

**Decision (built):**

1. **Scores, for every order.** `coverageOf.scores` = `rank.reranker` of the delivered bundles, after `limit`,
   `interleave`, `stands` and the delivery cut (4). In c's order this is today's code (`bundles.map(…)`); in `"pool"` the
   reference list goes (`reference`, `referenced`, `referenceScores`), and with it R4 (the same `stands` moment for the
   reference) and the guard of R2 (`bundles.length === 0 ? []`): an empty answer has no scores, and `coverageOf` answers
   `none` by its first line. R2's test stays as a regression test. `inPoolOrder` stays.
2. **Verdict over delivered heads.** Candidates per scope: the scored rule heads of `picked` in delivered order, at most
   `COVERAGE_CANDIDATES`; no call when a scope delivers none. Same question and request form to TypeSafe
   (`coverageAsk(query, statements)`), only the list differs; the statements are a subset of what stage c of the same
   search already sent, so nothing new leaves. Still in parallel with `runCheck` (latency as today). After the bundles
   and the cut: if a judged head is not delivered (F3, F4), the verdict is capped (S4, R7, 19.12.2026): it judged more
   than the agent gets, and fewer heads never answer more, so it still lowers, but allows at most the lower of its own
   ceiling and `partial` (0.1 → `none`, 0.3 and 0.9 → `partial`), with the log line `coverage-verdict-capped` without
   content. A failed call stays not given, as in D332. Several scopes: the verdict that allows the most, as today. Cost: never more calls than
   today, fewer statements when `limit` or the cut keeps fewer heads, no call where no scored rule head is delivered.
   Passages stay out of the verdict: J1's bounds (`COVERAGE_NONE_BELOW`, `COVERAGE_PARTIAL_BELOW`) were measured on rule
   statements, and adding passages is a re-measure.
3. **Status.** Unchanged and sufficient: every rule head carries `status` in the full form (`schemas.ts:128`) and the
   compact one (`schemas.ts:310`); the line opens with „Unconfirmed“ and says „proposed … ago, not confirmed“
   (`line.ts:43`–`:51`, `:69`–`:70`). A proposal never has `rank.reranker`, so alone it claims at most `partial` (D331).
   In pool order a proposal can be rank 1; the test pins its status there.
4. **Delivery cut in `search()`.** New optional port `SearchDeps.delivered?: (bundles: readonly Bundle[]) => number`
   (bundles the caller delivers; absent = all, as for HTTP). The MCP tool passes the count `compactResponse` or
   `cappedFull` would keep for `answerChars`, and passes the same count to the renderer, so coverage and verdict are
   assessed on the bundles the agent receives. `SearchResponse` keeps its schema; no wire change.
   Built with the port taking the whole provisional answer (`(answer: SearchResponse) => number`) instead of the
   bundles alone: the size cap measures the whole answer (stages, query, `live`), so the bundles alone cannot give the
   count. The provisional answer carries `coverage: "partial"`, the longest word, so the final answer never fits fewer
   bundles than counted; the tool counts and renders with one function, `cappedAnswer` in `compact.ts`.
   Deliberate exception to „stricter than `main`“ (R12): where only passages are delivered, as in c's order at `limit` 1
   with a passage at 0.9 before a rule at 0.7, no scored rule head is delivered, so there is no verdict call, and
   coverage comes from the passage's score alone (`covered`), even where a verdict over the rule would have said 0.1.
   The agent receives the passage, and the verdict never judges passages (point 2).

**Consequences for scopes in c's order** (deliberate, „grundsätzlich“; not byte-equal in every case):

- Equal to `main` when one scope is searched, `limit` ≥ 10, no passage stands among the first ten heads and the MCP cap
  drops nothing: then the delivered scored rule heads are c's first ten.
- Different, on purpose: the verdict judges fewer heads when `limit` < 10, passages take places, several scopes share
  `limit` or a head is erased during the wait; MCP answers whose cap drops bundles assess the kept ones only.
- Proactive decision and abstention stay as in §17.3: they depend on the set, not on coverage; no consumer decides on
  `coverage` (only `approval/knowledge/parts.ts:186` shows it).

**Tests (red on 4d566109, then green; all in `test/search/rerank/stage-c.test.ts`):**

| # | Proves |
|---|---|
| T2′ | fixture §17.7, `"pool"`: `limit` 1 delivers `P1` → `partial`; `limit` 3 (`P1, C2, C3`) → `covered`; proactive `limit` 2 (`P1, C2` at 0.6) → `covered`; c's order `limit` 1 (`C3`) → `covered` as today |
| T2x | scope A `"pool"` (`P1` first), scope B c's order (`C` 0.9 first): `limit` 1 delivers `A.P1` → `partial`; `limit` 2 → `covered` |
| TR2 | a `"pool"` answer emptied by erasure → `none` without the guard (R2 test kept) |
| TV1 | recording asker: c's order, 5 kept, `limit` 2 → the verdict request holds 2 statements; `"pool"`, `limit` 3 → `C2, C3` in delivered order, never `P1` |
| TV2 | `"pool"`, `limit` 1 (`P1` only) → no verdict call, no usage booked |
| TV3 | a judged head erased during the check wait → verdict not given, coverage from scores alone, log line without content |
| TV4 | two scopes: one verdict per scope over its delivered heads, the best counts |
| TM1 | MCP compact cap dropping the only head at the threshold → coverage from the kept bundles; a dropped judged head → verdict not given; first bundle alone over the cap → the answer of question 2 in §17.11 |
| TS1 | `"pool"` with a proposal at rank 1: full and compact head `status: "proposed"`, line starts with „Unconfirmed“ |
| T5′ | c's order, one scope, `limit` 10, no passages, no cap: answer and `search_log` row equal to `main` |

**Files:** `src/search/search.ts` (assembly, `kept`, verdict check after the cut, port), `src/search/compact.ts`
(count function shared by the port and the renderer), `src/mcp/tools/search-rules.ts` (passes the port),
`src/knowledge/coverage.ts` (comment of `CoverageFacts.scores`: delivered bundles), tests above; docs §17.3, §17.7,
`docs/memory/output.md` D331 and D332 (verdict over delivered heads), `CHANGELOG.md`. `stage-c.ts` unchanged.

### 17.11 Questions for the operator (addendum)

2. An MCP answer with `detail: "full"` whose first bundle alone exceeds the cap delivers no head, only `truncated.omitted` and the hint to
   `read_rule`. Assessed on that, coverage is `none`, and agents are told to say that nothing is on record, which is
   false. Proposed: `partial` there, as the delivered truncation note says something is on record (precedent:
   `knowledge/read.ts:98` lowers a truncated page to `partial`).
   **Decided (operator, 18.12.2026): `partial`** when the MCP cap already cuts the first bundle, after the precedent of
   `knowledge/read.ts:98`. Built in `search()`: no bundle delivered while the answer holds one → `partial`.

## 18. The stage c probe of the measurement (V-29, built 2026-12-18)

Operator order F1, Ruben 18.12.2026: „Ja, für die kontrollierte Messung mit echten Vorschlagssätzen aus privat und
sylvester-ug … Noch keine produktive Erweiterung“. The cut and its alternatives: eval/nutzen/SCHNITT.md §7.12.

### 18.1 What it is

`StageCProbe` (`src/search/rerank/probe.ts`) is an optional field of `RerankStageDeps`. It is no configuration key, no
request field and no tool argument; `src/main.ts` never passes it. Only `useStageC` of `eval/nutzen/jev.ts` sets it,
for the variant `jev-only`. Without it stage c runs byte for byte as before (test F0); the boundary is test F1
(`test/search/rerank/probe-boundary.test.ts`, `test/config/file.test.ts`).

| Field | Meaning |
|---|---|
| `admit` | `decided`: rule 12. `visible`: every head the pool holds, proposals too, the first `RERANK_CANDIDATES` |
| `features` | the candidate text, `statement` first and required; `["statement"]` is today's text |
| `request` | stage c's request for score and verdict from the search text and purpose; absent: today's |

### 18.2 Admission

`search()` asks one function, `admitted()`, at the three places rule 12 applied: the heads `runStageC` sends, the weak
head of Q10 and the heads appended unscored. It reads `RerankSearchStage.admission?()`, absent = `decided`. Under
`visible` no head is appended unscored: a head below the threshold drops, heads past 50 drop whatever their status.
`search_order: "pool"` with `visible` lets c filter every head and keeps the a+b order (F3).

### 18.3 Candidate text

`src/search/rerank/candidate-text.ts`: the statement, then one `label: value` line per feature, in the order asked.

| Feature | Read from | Line |
|---|---|---|
| `source_type` | `source.kind` | `source: …` |
| `date_validity` | `said_at`, `valid_from`, `valid_until`, `expires_on` | `date: said …; valid from …` |
| `speaker_sender` | `rule_version.speaker`, `source.sender`, speaker of the quote's segment | `people: …` |
| `subject_title` | `source.title` | `title: …` |
| `quote` | `rule_version.quote` | `quote: …` |
| `details` | leaf values of `rule_version.details`, refs left out | `details: …` |
| `context` | the segment at the quote's second, else `source.excerpt` | `context: …` |
| `status` | `rule_version.status` | `status: …` |
| `superseded` | `supersedes`, `superseded_by` | `history: supersedes an earlier entry` (never an id) |

Each feature is cut at `FEATURE_MAX_CHARS` (400), each item at `ITEM_MAX_CHARS` (2000), the request in the body at
`MAX_REQUEST_CHARS` as before. `findSecrets` (D406) reads each feature's whole value and the whole item with it before
any cut, so a secret across the cut is never sent in part: a feature with a hit is left out, an item whose statement hits
is withheld from c, and the text as sent is scanned once more (a hit withholds the head); all counted in
`reranker-probe-withheld` without text. `FEATURE_COLUMNS` names the columns each feature reads; a feature that reads the
source, or a version column a source's tombstone clears (`SOURCE_REDACTION_CLEARS`: `quote`, `source_link`, `speaker`,
`details`, checked against `rule_version_redaction_only`), is tied to the source. A head whose text read such a feature
adds `source/<id>` to the D472 targets, so an erasure between read and send withdraws the request; a head whose source is
redacted reads none of them. `source.thread` is not read: it is a message id.

### 18.4 Request

`probe.request(text, purpose)` reaches the score and the verdict only; stages a and b read the search as before (F5).
`purpose` is `message` where stage c holds `threshold_proactive`, else `lookup`.


### 18.5 Variant D: more fields under pseudonyms (Ruben 18.12.2026, about 20:45)

Released only for the measurement in `privat` and `sylvester-ug` (hq
`docs/konzepte/2026-12-17-jev-schattenbetrieb/entscheidungen/2026-12-18-2045-messung-zusatzfelder-und-abdeckung.md`);
`RELEASED_FEATURES` in `eval/nutzen/variants.ts` names the file and, since variant A (below), holds six features:
`statement`, `source_type`, `date_validity`, `status`, `superseded`, `speaker_sender`; the free text features are locked.

- **Current version.** Title, sender, excerpt and sections come from the source's newest version (`source_version`,
  `source_version_segment`; version 1 in `source`, `source_segment`).
- **Context, never a whole document.** A transcript gives the quote's section and `CONTEXT_NEIGHBOURS` (1) on each side,
  each with its speaker; a mail a window of `MAIL_WINDOW_CHARS` (300) before and after its quote, none when the quote is
  not in the current text; at most `CONTEXT_MAX_CHARS` (900). The secret scan reads the whole mail or the sections.
- **Pseudonyms per case** (`src/search/rerank/pseudonyms.ts`). Any feature beyond the statement needs
  `probe.pseudonyms`, the table of the measured case: the runner starts one per case (its text at its moment, both of
  its searches) and never one per text. Before any text is written, stage c fills it with the persons of the scope's
  graph (`entity_version`, `type = 'person'`, name and aliases) and `peopleOf` every head, whatever the features: the
  rule's speaker and, from the source's current version, its sender, its participants (`source_participant`, name and
  address) and every section's speaker. Then request, every candidate, quote, context and passage go through it: the
  full name, every name part of three letters or more (middle names, a double surname whole and each half), with a
  genitive or apostrophe ending kept behind the pseudonym, in any case, and a mail address of the person (added with
  it, or a local part with last name and first name or initial) become `Person-A`, `Person-B`, …; a name part two
  people share becomes `[Person]`. Names compare in NFC with ä, ö, ü, ß and ae, oe, ue, ss as one spelling, „Nachname,
  Vorname“ is turned, a bare address names its person by its local part (`anna.becker`), a name added later to a known
  address gives its parts, an erased person (`entity/<id>` tombstone) is no name. The passages' sources give their
  people too (seam review S1, S5).
- **Third parties** (lead's decision after variant D, 19.12.2026). Names no sender, participant or graph entry gives are
  read from the request, every field of every head uncut and every passage before the first text is written, so all
  texts of the case name them alike: a name after a title (`Herr`, `Frau`, `Hr.`, `Fr.`, `Dr.`, `Prof.`), a first name
  of `src/search/rerank/first-names.ts` with the capitalised words after it, the name under a closing formula and the
  entries of a quoted mail header (`Von:`, `An:`, `Cc:`, `From:`, `To:`). Company and authority names and nouns at the
  start of a sentence stay. A name read this way that a known person already holds is that person.
- **Personal data out.** After the pseudonyms, `maskPersonal` masks birth dates, IBANs (any case, with spaces, dots or
  hyphens), the number after a keyword (account, `Kontoverbindung`, tax id, tax number, social insurance number), phone
  numbers (`+49`, `0049`, `(0)`, brackets, `/`, `-`, `.`), any other run of six digits or more with separators, street
  addresses (one word or apart, any case, a known street ending, or any words with a house number before a postcode and
  town), postcode with town and any mail address left. Dates, year spans, amounts, quantities and paragraphs are set
  aside before the number masks and stay (seam review S2).
- **Mail window.** The whole mail goes through pseudonyms and masks first; the window around the quote is cut after, at
  word edges, so no part of a number or name across its edge passes (S3).
- **Open: free text locked (variant A, lead 19.12.2026).** `RELEASED_FEATURES` holds only the structured features:
  `source_type`, `date_validity`, `status`, `superseded` and `speaker_sender` (as pseudonyms, read only from
  `rule_version.speaker`, the source's sender and the quote's section speaker). `LOCKED_FEATURES` (`quote`, `details`,
  `context`, `subject_title`) end with 64 before any copy or call, the dry run too. Locked until a robust way, for example
  names from the person register instead of a heuristic; state: three review rounds, residual findings B1/B2 of the
  third. The third-party rules and the masks stay in the code as an extra layer.
- **No clear text beside.** A run with features beyond the statement holds no variant in clear text (production, pool,
  jev-only with the statement alone); the runner refuses the mix with 64 before any copy or call (S4).
- **Shield, then cut.** Pseudonyms and masks run on a feature's whole value, the cut follows, and a word the cut halves
  is dropped whole, so no fragment of a name passes.
- **Roles and responsibilities.** No column holds them: entities carry a type and a name, links no role. Not derivable;
  no feature.
- **Bestand list.** The list (`eval/nutzen/bestand.ts`) withholds a source without its pair or without the pair of a
  version the copy holds, and a blocked source with every section. It also carries the server's highest version per
  rule and source (`bestand.hoechste.<sha256 of rule/<id>@<created_at> or source/<id>@<fetched_at>>=<n>`, the pair of `vorhanden`, a source without `source_version` is 1,
  with `bestand.anzahl.hoechste`): a rule or source the copy holds in a lower version, or one the server names no version
  for, is withheld whole before the first read, a source with its rules, and the cases expecting it are left out
  (`veraltet_aussagen`, `veraltet_quellen`). So every section, title, sender and excerpt sent is the current version's.
  The hq verb `groundnote-lesen bestand` has to print these lines; a list without them is refused.
