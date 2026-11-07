# Measurement of stages b and c

`run.ts` measures the semantic stage (b, bge-m3, local) and the reranker (c, JEV) through the real
`search()` of `src/search/search.ts`, on the synthetic corpus of `eval/lexical/data` (300 rules,
180 queries, 11 categories). Design: `docs/search/stages-b-c.md`.

```sh
pnpm eval:semantic                          # variants a, ab, abc
pnpm eval:semantic -- --variants a,ab       # without stage c (no network)
pnpm eval:semantic -- --scale 20000,50000   # plus nearest() latency over random vectors
pnpm eval:semantic -- --model-dir <dir>     # default ~/.groundnote-eval/models
```

- **Model:** `<model dir>/Xenova/bge-m3/…` with the pinned files of `src/search/semantic/models.ts`
  (`groundnote model fetch`). Without them the run stops with a message.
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
