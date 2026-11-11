## Synthetic corpus: 300 rules, 180 queries, qwen3-embedding-0.6b, limit 10

Embedded 300 current versions in 12.7 s. RSS after model load 2423 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 16/16 | 0/0 | 0/180 | 5 | 7 |
| ab | 0.78 | 0.93 | 0.86 | 0.80 | 16/16 | 0/0 | 0/180 | 37 | 137 |

RSS after each variant (MB): a 2013, ab 1857

Stage states per variant (queries):

- a: b {"off: disabled in config":180}; c {"off: disabled in config":180}
- ab: b {"ran":180}; c {"off: disabled in config":180}

Per category (R@5 / MRR / no-answer with hit), a → ab:

| Category | n | a R@5 | ab R@5 | a MRR | ab MRR |
|---|---|---|---|---|---|
| code | 17 | 0.78 | 0.84 | 0.91 | 0.94 |
| compound | 17 | 0.73 | 0.70 | 0.88 | 0.87 |
| cross_lingual | 12 | 0.48 | 0.63 | 0.58 | 0.69 |
| direct | 17 | 0.93 | 0.93 | 1.00 | 1.00 |
| en | 16 | 0.92 | 0.92 | 1.00 | 1.00 |
| inflection | 17 | 0.78 | 0.85 | 1.00 | 1.00 |
| long_mail | 20 | 0.52 | 0.66 | 0.76 | 0.78 |
| no_answer | 16 | 16/16 with hit | 16/16 with hit | – | – |
| paraphrase | 16 | 0.30 | 0.43 | 0.24 | 0.34 |
| typo | 16 | 0.91 | 0.94 | 0.95 | 0.97 |
| validity | 16 | 0.91 | 0.89 | 0.96 | 0.97 |

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.368 | 0.368 | 0.419 | 0.469 | 0.497 | 0.539 | 0.589 | 0.593 | 0.593 |
| best relevant rule, answerable queries | 0.276 | 0.433 | 0.459 | 0.520 | 0.602 | 0.681 | 0.739 | 0.762 | 0.834 |
| best b neighbour, answerable queries | 0.414 | 0.469 | 0.493 | 0.542 | 0.608 | 0.682 | 0.740 | 0.764 | 0.834 |

Answerable queries whose relevant rules have no searchable vector: 1.

| Minimum cosine t | no-answer queries with a b neighbour ≥ t | answerable queries with the relevant rule ≥ t | mean b neighbours ≥ t (no-answer) | mean b neighbours ≥ t (answerable) |
|---|---|---|---|---|
| 0.30 | 1.00 | 0.99 | 45.6 | 49.0 |
| 0.35 | 1.00 | 0.98 | 36.3 | 42.7 |
| 0.40 | 0.94 | 0.97 | 18.6 | 26.9 |
| 0.45 | 0.81 | 0.91 | 5.1 | 10.2 |
| 0.50 | 0.38 | 0.82 | 1.0 | 3.1 |
| 0.55 | 0.13 | 0.68 | 0.3 | 1.3 |
| 0.60 | 0.00 | 0.51 | 0.0 | 0.7 |
| 0.65 | 0.00 | 0.33 | 0.0 | 0.4 |
| 0.70 | 0.00 | 0.18 | 0.0 | 0.2 |

Stage b alone (nearest() over current vectors, answerable queries): R@5 0.72, Hit@5 0.90, MRR 0.78.
