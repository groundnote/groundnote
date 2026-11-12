# Gemini Decision 1 against JEV (synthetic, 2026-11-11/12)

Google released `gemini-decision-1` with the Decisions API on 2026-11-11. `decisions.ts` is an
adapter with the interface of the JEV client (`JevClient`/`JevAsker`), so stage c runs through the
real `search()` and `RerankStage`, and the pre-filter uses the question and loader of
`eval/prefilter/items.ts` and the metrics of `eval/prefilter/metrics.ts`, as `jev.ts` does. API form
from https://aistudio.google.com/docs/decisions-api (fetched 2026-11-11): `POST /v1beta/decisions`,
header `x-goog-api-key`, one shared `input`, up to 1,000 `questions`, `noul` in 0.01–0.99, only
input tokens are billed (0.10 USD per million).

```sh
# run 1, full sweep (also with --judge gemini-answers and gemini-score)
pnpm eval:semantic -- --judge gemini-relevance --sweep 0.3,0.4,0.5,0.6,0.7,0.8,0.9 --no-answer-extra --out gemini-relevance-sweep
pnpm eval:semantic -- --judge jev --sweep 0.3,0.4,0.5,0.6,0.7,0.8,0.9 --no-answer-extra --out jev-sweep
# runs 2 and 3 (-run3 alike)
pnpm eval:semantic -- --judge gemini-relevance --sweep 0.5,0.6,0.7 --no-answer-extra --out gemini-relevance-sweep-run2
pnpm eval:semantic -- --judge jev --sweep 0.5,0.6,0.7 --no-answer-extra --out jev-sweep-run2
pnpm eval:prefilter-gemini        # and pnpm eval:prefilter for JEV
```

- **Synthetic data only**: corpus `eval/lexical/data` plus `eval/semantic/no-answer-extra.json`
  (300 rules, 206 queries, 42 of them without an answer, 164 answerable) and
  `eval/prefilter/mails.json` (40 mails). The key is a free-tier key, and the free tier may train on
  its input; so the Gemini pre-filter takes no `--input`, and `run.ts` reads fixed paths only.
- **Key** from `~/.config/groundnote/gemini-test.key` only (one descriptor, `O_NOFOLLOW`, mode 0600
  required), never printed; redirects are refused so the header cannot follow to another host.
  Without the file the run stops before the model, the temp directory and any network.
- **Pacing** (`Pacer`) below 90 % of the free tier (200 RPM, 50k TPM, 10,000 RPD), outside the timed
  part. Gemini runs with `timeout_ms` 5000 (JEV: the default 1000), so slow calls show in the latency
  instead of as failures.
- **Stage-c variants**: `relevance` = the JEV question and criteria word for word, one `noul`
  question per candidate, the request as shared input; `answers` = the stricter question "does the
  rule answer the request?"; `score` = four ordered levels, expected level / 3.
- **Threshold sweep** as for JEV: one run at threshold 0 and limit 50, each threshold filters that
  list (`atThreshold`). Latency = `search()` as a whole (a+b+c) in that run.

## Stage c over three runs: JEV against Gemini `relevance`

Three runs per judge on 2026-11-11/12 (Gemini run 1 on the evening of the 11th, the rest on the 12th), same corpus, same code path; run 1 is the full sweep of
`*-sweep.md`, runs 2 and 3 are `*-sweep-run2.md` and `*-sweep-run3.md`. Mean and range (min–max)
over the three runs.

| Judge | Threshold | False alarms without answer (of 42) | Hit@5 | R@5 |
|---|---|---|---|---|
| JEV 1.14.0 | 0.5 | 12.7 (12–13) | 0.982 (0.982–0.982) | 0.898 (0.895–0.901) |
| JEV 1.14.0 | 0.6 | 10.0 (10–10) | 0.982 (0.982–0.982) | 0.893 (0.886–0.898) |
| JEV 1.14.0 | 0.7 | 8.7 (8–9) | 0.978 (0.976–0.982) | 0.873 (0.869–0.876) |
| Gemini `relevance` | 0.5 | 5.0 (5–5) | 0.976 (0.976–0.976) | 0.869 (0.868–0.871) |
| Gemini `relevance` | 0.6 | 5.0 (5–5) | 0.976 (0.976–0.976) | 0.852 (0.851–0.854) |
| Gemini `relevance` | 0.7 | 3.0 (3–3) | 0.976 (0.976–0.976) | 0.840 (0.839–0.842) |

p95 of `search()` per run: JEV 410, 493, 486 ms; Gemini 1192, 957, 947 ms. Gemini run 3 got three
429s (3 of 206 queries without stage c); its false alarms and Hit@5 equal those of runs 1 and 2.
Gemini runs 1 and 2 are identical to the last digit; the R@5 range of Gemini comes only from the three
queries without stage c in run 3, not from the judge.

- **False alarms**: Gemini keeps 5 to 8 fewer no-answer queries with a hit at the same threshold (7.7 at 0.5, 5.0 at 0.6, 5.7 at 0.7),
  and the gap is far outside the spread of either judge (JEV moves by at most one query between
  runs, Gemini not at all). On this set the advantage is reproducible, not run-to-run noise; whether
  it holds beyond these 42 queries is a question of the sample, not of the runs.
- **Hits**: Hit@5 is 0.976 for Gemini against 0.978–0.982 for JEV, one answerable query of 164. R@5
  is lower with Gemini at every threshold (0.84–0.87 against 0.87–0.90): it drops some second
  relevant rules from the top 5. At about equal R@5 the gap in false alarms stays: Gemini 0.5
  (R@5 0.869, 5 false alarms) against JEV 0.7 (R@5 0.873, 8.7).
- **Earlier figure**: the brief quoted 12/42 for JEV at 0.7 from an earlier run that is not stored in
  the repo; none of the three runs here comes near it at 0.7 (8–9), they reach 12–13 only at 0.5.

## Stage c, all variants (first run, 206 queries)

| Judge | Threshold | R@5 | Hit@5 | False alarms without answer | p50 ms | p95 ms | Tokens | USD per query (list) |
|---|---|---|---|---|---|---|---|---|
| JEV 1.14.0 | 0.5 | 0.90 | 0.98 | 13/42 | 291 | 410 | 1.02 M | 0.00021 |
| JEV 1.14.0 | 0.7 | 0.87 | 0.98 | 9/42 | 291 | 410 | | |
| JEV 1.14.0 | 0.8 | 0.84 | 0.97 | 6/42 | 291 | 410 | | |
| JEV 1.14.0 | 0.9 | 0.78 | 0.93 | 1/42 | 291 | 410 | | |
| Gemini `relevance` | 0.5 | 0.87 | 0.98 | 5/42 | 550 | 1192 | 1.11 M | 0.00054 |
| Gemini `relevance` | 0.7 | 0.84 | 0.98 | 3/42 | 550 | 1192 | | |
| Gemini `relevance` | 0.9 | 0.79 | 0.95 | 1/42 | 550 | 1192 | | |
| Gemini `score` | 0.5 | 0.85 | 0.98 | 4/42 | 545 | 973 | 1.04 M | 0.00051 |
| Gemini `score` | 0.6 | 0.81 | 0.96 | 2/42 | 545 | 973 | | |
| Gemini `answers` | 0.3 | 0.77 | 0.93 | 2/42 | 549 | 1260 | 1.06 M | 0.00052 |
| Gemini `answers` | 0.7 | 0.59 | 0.74 | 1/42 | 549 | 1260 | | |

All thresholds 0.3–0.9 per judge: `eval/semantic/results/{jev,gemini-relevance,gemini-answers,gemini-score}-sweep.md`. They were written before #156, so their "Per category" table and RSS line are empty; the JSON beside each (`sweep`) holds the per-category numbers.

- **`answers`** is too strict: few false alarms, but Hit@5 drops to 0.85 at 0.5 already.
- **`score`** matches `relevance` at 0.5 but falls steeply from 0.7 (Hit@5 0.84); its threshold
  would be fragile.
- **Cross-lingual** queries the same for both (Hit@5 1.00); paraphrases slightly better with JEV
  (Hit@5 0.88 against 0.81 at 0.5).
- **Latency** (`search()` as a whole, a+b+c, free tier): p50 504–550 against 291–302 ms over
  the three runs (1.7× to 1.9×); p95 of Gemini 947–1260 ms over all runs and variants
  against 410–493 ms for JEV (about 2× to 3×). This is
  not stage c alone and not with `timeout_ms` 1000; whether stage c would fail under the default is
  not counted. The p95 of the whole search close to or past 1000 ms suggests failures under the
  default. Whether the paid tier is faster is not measured.
- **Cost**: Gemini needs about as many tokens but costs 0.10 instead of 0.042 USD per million: about
  2.5× per query. Measured on the free tier (0 USD); the column gives the list price.
- **Stability**: two runs got 429s despite the pacer (`answers` 2, `relevance` run 3 three of 206
  queries without stage c); the others had no errors.

## Pre-filter (40 mails, 20 useful, 20 empty)

| Judge | AUC | Saving at ≥ 98 % useful mails kept | Threshold | p50 ms | Tokens | USD (list) |
|---|---|---|---|---|---|---|
| JEV 1.14.0 | 1.000 | 50 % (20 of 20 empty caught) | 0.95 | 224 | 17,485 | 0.00073 |
| Gemini Decision 1 | 1.000 | 50 % (20 of 20 empty caught) | 0.73 | 263 | 9,836 | 0.00098 |

Both separate the synthetic set completely; it is easier than real mail and says nothing about the
saving in practice. Gemini separates fully from 0.5 on, JEV only near 0.95.
Numbers: `eval/prefilter/results/{jev,gemini}-synthetic.json`.

## Cost of the measurements

Gemini: 5.45 M tokens, 0.55 USD at list price, 0 USD paid (free tier). JEV: 0.13 USD.

## Recommendation: do not switch now; Gemini `relevance` is the candidate for stage c

- **Quality**: on the synthetic set Gemini `relevance` reproducibly keeps fewer false alarms (3–5
  against 8–13 of 42 at the same thresholds) at practically the same Hit@5, at the price of a lower
  R@5. That is the better trade for stage c, whose job is to drop what does not belong.
- **Why not switch now**: the free tier may train on its input and is out of the question for real
  scopes; the paid tier needs a provider decision of its own (a provider entry beside `typesafe`,
  data processing agreement, data location). A query costs about 2.5× as much, and the latency (p95
  of the search 947–1192 ms for `relevance` against 410–493 ms) fits the `timeout_ms` default of 1000 badly.
- **Next step**: measure Gemini `relevance` with a paid key (latency, no training) and with stage c
  alone under `timeout_ms` 1000, then decide on the provider. If latency holds, switching stage c is
  the better choice on this evidence; a run on a larger set of real-like no-answer queries should
  confirm the false-alarm gap first, since 42 synthetic queries are a small set.
- **Pre-filter**: no reason to add Gemini; both are equal on the synthetic set.

## Limits

- `RerankStage` knows the provider `typesafe` only and books at the JEV price; the runner converts the
  tokens to Gemini's list price. The cost cap (0.5 USD at the JEV price ≈ 1.2 USD at Gemini's) holds
  per run, not across runs.
- That only synthetic data goes to Gemini is ensured by the two runners, not by the module: a future
  harness that hands `geminiClient` to `stageC` would pass the provider check. Real data need a
  provider name of their own for Gemini in `stage-c.ts`.
- The 429s despite pacing are not explained; Google probably counts tokens differently from the
  reported input tokens the `Pacer` books.
