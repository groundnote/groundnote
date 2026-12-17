# Measurement of stages b and c

`run.ts` measures the semantic stage (b, granite-embedding-311m-multilingual-r2, local) and the reranker (c, JEV) through the real
`search()` of `src/search/search.ts`, on the synthetic corpus of `eval/lexical/data` (300 rules,
180 queries, 11 categories). Design: `docs/search/stages-b-c.md`.

```sh
pnpm eval:semantic                          # variants a, ab, abc
pnpm eval:semantic -- --variants a,ab       # without stage c (no network)
pnpm eval:semantic -- --scale 20000,50000   # plus nearest() latency over random vectors
pnpm eval:semantic -- --model-dir <dir>     # default ~/.groundnote-eval/models
pnpm eval:semantic -- --model <id>          # any id of src/search/semantic/models.ts, default granite-embedding-311m-multilingual-r2
pnpm eval:semantic -- --jev-model jev-1.16.0   # JEV model of stage c, default jev-1.14.0
pnpm eval:semantic -- --out <name>          # results/<name>.md and .json, default latest
pnpm eval:semantic -- --no-answer-extra     # plus the 26 no-answer queries of no-answer-extra.json
pnpm eval:semantic -- --sweep 0.3,0.4,0.5,0.6,0.7 --no-answer-extra   # stage c threshold sweep (JEV)
pnpm eval:semantic -- --judge gemini-relevance --sweep 0.3,0.4,0.5,0.6,0.7,0.8,0.9 --no-answer-extra   # the same with Gemini Decision 1
```

- **Judge:** `--judge jev` (default) or `gemini-relevance`, `gemini-answers`, `gemini-score`
  (`eval/gemini/decisions.ts`, same `JevClient` interface, so stage c is the real `RerankStage`).
  Gemini runs with `timeout_ms` 5000 and a pacer below its free tier that waits outside the timed
  part; the stage books tokens at the JEV price, the runner reports them at Gemini's list price.
  Key from `~/.config/groundnote/gemini-test.key` only; without it the run stops before any model
  or network work. Results and recommendation: `eval/gemini/README.md`.

- **JEV model:** `--jev-model jev-1.14.0` (default) or `jev-1.16.0` (`jev-model.ts`); any other value stops the run
  before the model, the key and the network. Everything else of the run stays the same, so two runs with the same
  `--model` differ in the JEV model only. The result names the requested model and counts the model each answer
  names (`unreported` where it names none). Without `--out`, another model than the default writes
  `results/latest-<jev model>.*`. Only the measurements can choose: `search.reranker.model` of a server takes
  jev-1.14.0 alone. Cost is booked at 0.042 USD per million input tokens for both; jev-1.16.0 costs half until
  2026-12-31 (<https://docs.typesafe.ai/models>).

- **Sweep:** one abc run at reranker threshold 0 and limit 50 with the c score of every head; each
  threshold then filters that list (`atThreshold`), which is what a run at that threshold returns
  for one scope per query on the `api` channel (a `message` keeps one weak head when c drops all;
  several scopes are interleaved, so `atThreshold` refuses them). Scores are rounded to three
  places in the bundle, so heads within 0.0005 below a threshold count as kept. One JEV call per query
  instead of one per threshold. Expected cost for 206 queries about 0.07 USD; the cap of 0.5 USD
  of the run's ops file stops it.
- **No-answer extra:** invented questions checked by topic words against `corpus.json`; kept apart
  from `eval/lexical/data/queries.json` so the lexical results do not move.

- **Model:** `<model dir>/<repo>/…` with the pinned files of `src/search/semantic/models.ts`
  (`groundnote model fetch --model <id>`). Without them the run stops with a message. Model
  comparison of 2026-11-11: `results/model-comparison.md`.
- **Scope file:** built in a temp directory through the db layer (v1 proposed, v2 confirmed,
  superseded or expired rules get a superseded version with `valid_until`), lexical index via
  `reindexRule`, vectors via `missingVectors` and `writeVectors` in batches like the indexer.
- **Settings:** a `groundnote.json` parsed by `parseConfig`, defaults of `search.*`; `limit` 10,
  queries asked on 2026-11-05.
- **Stage c:** calls JEV for real (synthetic data only). Key from `TYPESAFE_API_KEY`, else the
  macOS keychain item `typesafe-api-key`; never printed. Budget through the real ops file of the
  run with `monthly_cap_usd` 0.5. Without a key, variant abc is skipped.
- **Metrics:** R@5 (share of relevant rules in the top 5), Hit@5 (any relevant rule in the top 5),
  MRR, nDCG@5, no-answer queries with any hit in the top 5, forbidden rules in the top 5, latency
  p50/p95 of `search()` per variant, RSS. Per category as well.
- **Cosine distribution:** each query embedded once like stage b; the best neighbour of no-answer
  queries against the best relevant rule of answerable queries, with a threshold table, to choose a
  minimum cosine for stage b.
- **Scale:** `nearest()` (top 50, brute-force cosine, 1024 dims) over n random unit vectors in one
  scope file: first call with matrix build, p50/p95 of 40 queries, memory of the matrix cache, and
  the rule count where p95 passes 100 ms (the point to move to sqlite-vec).

Results: `results/latest.md` and `results/latest.json` (numbers only). Real data are measured with a
local harness outside the repo and never committed.
