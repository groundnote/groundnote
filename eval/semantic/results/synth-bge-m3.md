## Synthetic corpus: 300 rules, 180 queries, bge-m3, limit 10

Embedded 300 current versions in 5.3 s. RSS after model load 2576 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 16/16 | 0/0 | 0/180 | 5 | 8 |
| ab | 0.83 | 0.95 | 0.90 | 0.84 | 16/16 | 0/0 | 0/180 | 14 | 62 |

RSS after each variant (MB): a 2554, ab 1990

Stage states per variant (queries):

- a: b {"off: disabled in config":180}; c {"off: disabled in config":180}
- ab: b {"ran":180}; c {"off: disabled in config":180}

Per category (R@5 / MRR / no-answer with hit), a → ab:

| Category | n | a R@5 | ab R@5 | a MRR | ab MRR |
|---|---|---|---|---|---|
| code | 17 | 0.78 | 0.83 | 0.91 | 0.94 |
| compound | 17 | 0.73 | 0.77 | 0.88 | 0.92 |
| cross_lingual | 12 | 0.48 | 0.85 | 0.58 | 0.75 |
| direct | 17 | 0.93 | 0.95 | 1.00 | 1.00 |
| en | 16 | 0.92 | 0.95 | 1.00 | 1.00 |
| inflection | 17 | 0.78 | 0.86 | 1.00 | 1.00 |
| long_mail | 20 | 0.52 | 0.67 | 0.76 | 0.89 |
| no_answer | 16 | 16/16 with hit | 16/16 with hit | – | – |
| paraphrase | 16 | 0.30 | 0.57 | 0.24 | 0.44 |
| typo | 16 | 0.91 | 0.94 | 0.95 | 1.00 |
| validity | 16 | 0.91 | 0.94 | 0.96 | 1.00 |

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.427 | 0.427 | 0.439 | 0.468 | 0.483 | 0.505 | 0.549 | 0.617 | 0.617 |
| best relevant rule, answerable queries | 0.334 | 0.504 | 0.543 | 0.602 | 0.656 | 0.713 | 0.755 | 0.774 | 0.844 |
| best b neighbour, answerable queries | 0.433 | 0.522 | 0.556 | 0.603 | 0.663 | 0.716 | 0.755 | 0.774 | 0.844 |

Answerable queries whose relevant rules have no searchable vector: 1.

| Minimum cosine t | no-answer queries with a b neighbour ≥ t | answerable queries with the relevant rule ≥ t | mean b neighbours ≥ t (no-answer) | mean b neighbours ≥ t (answerable) |
|---|---|---|---|---|
| 0.30 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.35 | 1.00 | 0.99 | 42.7 | 48.9 |
| 0.40 | 1.00 | 0.98 | 21.1 | 36.3 |
| 0.45 | 0.88 | 0.96 | 9.2 | 17.6 |
| 0.50 | 0.31 | 0.95 | 2.3 | 6.4 |
| 0.55 | 0.06 | 0.88 | 0.3 | 2.1 |
| 0.60 | 0.06 | 0.75 | 0.1 | 1.1 |
| 0.65 | 0.00 | 0.51 | 0.0 | 0.7 |
| 0.70 | 0.00 | 0.29 | 0.0 | 0.4 |

Stage b alone (nearest() over current vectors, answerable queries): R@5 0.85, Hit@5 0.96, MRR 0.88.
