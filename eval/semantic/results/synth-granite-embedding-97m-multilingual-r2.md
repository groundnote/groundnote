## Synthetic corpus: 300 rules, 180 queries, granite-embedding-97m-multilingual-r2, limit 10

Embedded 300 current versions in 1.0 s. RSS after model load 840 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 16/16 | 0/0 | 0/180 | 4 | 6 |
| ab | 0.82 | 0.95 | 0.87 | 0.82 | 16/16 | 0/0 | 0/180 | 8 | 18 |

RSS after each variant (MB): a 1012, ab 924

Stage states per variant (queries):

- a: b {"off: disabled in config":180}; c {"off: disabled in config":180}
- ab: b {"ran":180}; c {"off: disabled in config":180}

Per category (R@5 / MRR / no-answer with hit), a → ab:

| Category | n | a R@5 | ab R@5 | a MRR | ab MRR |
|---|---|---|---|---|---|
| code | 17 | 0.78 | 0.86 | 0.91 | 0.91 |
| compound | 17 | 0.73 | 0.83 | 0.88 | 0.93 |
| cross_lingual | 12 | 0.48 | 0.75 | 0.58 | 0.65 |
| direct | 17 | 0.93 | 0.93 | 1.00 | 1.00 |
| en | 16 | 0.92 | 0.92 | 1.00 | 1.00 |
| inflection | 17 | 0.78 | 0.89 | 1.00 | 1.00 |
| long_mail | 20 | 0.52 | 0.67 | 0.76 | 0.72 |
| no_answer | 16 | 16/16 with hit | 16/16 with hit | – | – |
| paraphrase | 16 | 0.30 | 0.59 | 0.24 | 0.52 |
| typo | 16 | 0.91 | 0.88 | 0.95 | 0.97 |
| validity | 16 | 0.91 | 0.89 | 0.96 | 0.97 |

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.760 | 0.760 | 0.767 | 0.785 | 0.800 | 0.817 | 0.830 | 0.872 | 0.872 |
| best relevant rule, answerable queries | 0.701 | 0.761 | 0.785 | 0.820 | 0.856 | 0.892 | 0.912 | 0.929 | 0.948 |
| best b neighbour, answerable queries | 0.751 | 0.785 | 0.806 | 0.826 | 0.859 | 0.893 | 0.915 | 0.932 | 0.948 |

Answerable queries whose relevant rules have no searchable vector: 1.

| Minimum cosine t | no-answer queries with a b neighbour ≥ t | answerable queries with the relevant rule ≥ t | mean b neighbours ≥ t (no-answer) | mean b neighbours ≥ t (answerable) |
|---|---|---|---|---|
| 0.30 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.35 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.40 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.45 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.50 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.55 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.60 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.65 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.70 | 1.00 | 0.99 | 47.6 | 49.0 |

Stage b alone (nearest() over current vectors, answerable queries): R@5 0.77, Hit@5 0.93, MRR 0.82.
