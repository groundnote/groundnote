## Synthetic corpus: 300 rules, 180 queries, embeddinggemma-300m, limit 10

Embedded 300 current versions in 8.9 s. RSS after model load 921 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 16/16 | 0/0 | 0/180 | 4 | 6 |
| ab | 0.83 | 0.95 | 0.92 | 0.87 | 16/16 | 0/0 | 0/180 | 46 | 105 |

RSS after each variant (MB): a 2397, ab 2083

Stage states per variant (queries):

- a: b {"off: disabled in config":180}; c {"off: disabled in config":180}
- ab: b {"ran":180}; c {"off: disabled in config":180}

Per category (R@5 / MRR / no-answer with hit), a → ab:

| Category | n | a R@5 | ab R@5 | a MRR | ab MRR |
|---|---|---|---|---|---|
| code | 17 | 0.78 | 0.84 | 0.91 | 0.94 |
| compound | 17 | 0.73 | 0.82 | 0.88 | 0.96 |
| cross_lingual | 12 | 0.48 | 0.88 | 0.58 | 0.85 |
| direct | 17 | 0.93 | 0.93 | 1.00 | 1.00 |
| en | 16 | 0.92 | 0.97 | 1.00 | 1.00 |
| inflection | 17 | 0.78 | 0.86 | 1.00 | 1.00 |
| long_mail | 20 | 0.52 | 0.74 | 0.76 | 0.92 |
| no_answer | 16 | 16/16 with hit | 16/16 with hit | – | – |
| paraphrase | 16 | 0.30 | 0.46 | 0.24 | 0.54 |
| typo | 16 | 0.91 | 0.97 | 0.95 | 1.00 |
| validity | 16 | 0.91 | 0.90 | 0.96 | 1.00 |

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.266 | 0.266 | 0.304 | 0.363 | 0.390 | 0.405 | 0.459 | 0.511 | 0.511 |
| best relevant rule, answerable queries | 0.200 | 0.404 | 0.472 | 0.527 | 0.592 | 0.639 | 0.699 | 0.723 | 0.755 |
| best b neighbour, answerable queries | 0.283 | 0.437 | 0.463 | 0.529 | 0.594 | 0.641 | 0.703 | 0.728 | 0.755 |

Answerable queries whose relevant rules have no searchable vector: 1.

| Minimum cosine t | no-answer queries with a b neighbour ≥ t | answerable queries with the relevant rule ≥ t | mean b neighbours ≥ t (no-answer) | mean b neighbours ≥ t (answerable) |
|---|---|---|---|---|
| 0.30 | 0.94 | 0.98 | 10.4 | 20.9 |
| 0.35 | 0.75 | 0.97 | 3.8 | 11.4 |
| 0.40 | 0.31 | 0.95 | 0.6 | 5.2 |
| 0.45 | 0.13 | 0.91 | 0.1 | 2.4 |
| 0.50 | 0.06 | 0.80 | 0.1 | 1.3 |
| 0.55 | 0.00 | 0.66 | 0.0 | 0.9 |
| 0.60 | 0.00 | 0.43 | 0.0 | 0.5 |
| 0.65 | 0.00 | 0.21 | 0.0 | 0.3 |
| 0.70 | 0.00 | 0.10 | 0.0 | 0.1 |

Stage b alone (nearest() over current vectors, answerable queries): R@5 0.86, Hit@5 0.98, MRR 0.92.
