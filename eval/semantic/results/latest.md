## Synthetic corpus: 300 rules, 180 queries, bge-m3, limit 10

Embedded 300 current versions in 10.8 s. RSS after model load 6593 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 16/16 | 0/0 | 5 | 8 |
| ab | 0.84 | 0.95 | 0.89 | 0.83 | 16/16 | 0/0 | 25 | 114 |
| abc | 0.90 | 0.99 | 0.98 | 0.94 | 5/16 | 0/0 | 241 | 309 |

RSS after each variant (MB): a 3803, ab 3827, abc 2516

Stage states per variant (queries):

- a: b {"off: disabled in config":180}; c {"off: disabled in config":180}
- ab: b {"ran":180}; c {"off: disabled in config":180}
- abc: b {"ran":180}; c {"ran":180}

JEV (variant abc): 180 calls, 0 queries where stage c did not run, 0 unmetered, 1441694 input tokens, 151172 output tokens, 0.0606 USD (cap 0.5 USD).

Per category (R@5 / MRR / no-answer with hit), a → ab → abc:

| Category | n | a R@5 | ab R@5 | abc R@5 | a MRR | ab MRR | abc MRR |
|---|---|---|---|---|---|---|---|
| code | 17 | 0.78 | 0.86 | 0.80 | 0.91 | 0.91 | 0.94 |
| compound | 17 | 0.73 | 0.80 | 0.85 | 0.88 | 0.92 | 1.00 |
| cross_lingual | 12 | 0.48 | 0.85 | 0.94 | 0.58 | 0.71 | 1.00 |
| direct | 17 | 0.93 | 0.95 | 0.91 | 1.00 | 1.00 | 1.00 |
| en | 16 | 0.92 | 0.98 | 0.95 | 1.00 | 1.00 | 1.00 |
| inflection | 17 | 0.80 | 0.88 | 0.90 | 1.00 | 1.00 | 1.00 |
| long_mail | 20 | 0.52 | 0.68 | 0.89 | 0.74 | 0.89 | 1.00 |
| no_answer | 16 | 16/16 with hit | 16/16 with hit | 5/16 with hit | – | – | – |
| paraphrase | 16 | 0.30 | 0.54 | 0.84 | 0.24 | 0.44 | 0.94 |
| typo | 16 | 0.91 | 0.91 | 1.00 | 0.92 | 0.94 | 0.97 |
| validity | 16 | 0.91 | 0.94 | 0.97 | 0.96 | 1.00 | 1.00 |

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.431 | 0.431 | 0.445 | 0.464 | 0.481 | 0.512 | 0.547 | 0.603 | 0.603 |
| best relevant rule, answerable queries | 0.336 | 0.509 | 0.541 | 0.598 | 0.651 | 0.714 | 0.762 | 0.782 | 0.845 |
| best b neighbour, answerable queries | 0.419 | 0.526 | 0.556 | 0.600 | 0.660 | 0.718 | 0.762 | 0.783 | 0.845 |

Answerable queries whose relevant rules have no searchable vector: 1.

| Minimum cosine t | no-answer queries with a b neighbour ≥ t | answerable queries with the relevant rule ≥ t | mean b neighbours ≥ t (no-answer) | mean b neighbours ≥ t (answerable) |
|---|---|---|---|---|
| 0.30 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.35 | 1.00 | 0.99 | 40.4 | 48.6 |
| 0.40 | 1.00 | 0.98 | 19.8 | 35.0 |
| 0.45 | 0.88 | 0.96 | 8.5 | 16.5 |
| 0.50 | 0.31 | 0.95 | 1.6 | 5.8 |
| 0.55 | 0.06 | 0.89 | 0.3 | 2.0 |
| 0.60 | 0.06 | 0.73 | 0.1 | 1.0 |
| 0.65 | 0.00 | 0.52 | 0.0 | 0.7 |
| 0.70 | 0.00 | 0.32 | 0.0 | 0.4 |

## Scale: nearest() top 50 over random unit vectors (1024 dims), 40 queries each

| Rules | first call incl. matrix build ms | p50 ms | p95 ms | max ms | matrix cache MB (ArrayBuffers growth) | of which vectors MB | heap MB | RSS MB |
|---|---|---|---|---|---|---|---|---|
| 20000 | 409 | 17.6 | 20.3 | 25.4 | 140 | 82 | 1 | 1817 |
| 50000 | 1004 | 42.8 | 47.9 | 48.4 | 388 | 205 | 3 | 4383 |

Linear from the slowest p95 per rule: nearest() passes 100 ms at about 98000 rules per scope.
