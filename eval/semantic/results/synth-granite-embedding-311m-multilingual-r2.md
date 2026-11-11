## Synthetic corpus: 300 rules, 180 queries, granite-embedding-311m-multilingual-r2, limit 10

Embedded 300 current versions in 2.9 s. RSS after model load 1702 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 16/16 | 0/0 | 0/180 | 4 | 6 |
| ab | 0.84 | 0.96 | 0.90 | 0.85 | 16/16 | 0/0 | 0/180 | 11 | 38 |

RSS after each variant (MB): a 1761, ab 1448

Stage states per variant (queries):

- a: b {"off: disabled in config":180}; c {"off: disabled in config":180}
- ab: b {"ran":180}; c {"off: disabled in config":180}

Per category (R@5 / MRR / no-answer with hit), a → ab:

| Category | n | a R@5 | ab R@5 | a MRR | ab MRR |
|---|---|---|---|---|---|
| code | 17 | 0.78 | 0.84 | 0.91 | 0.94 |
| compound | 17 | 0.73 | 0.82 | 0.88 | 0.92 |
| cross_lingual | 12 | 0.48 | 0.83 | 0.58 | 0.67 |
| direct | 17 | 0.93 | 0.93 | 1.00 | 1.00 |
| en | 16 | 0.92 | 0.95 | 1.00 | 1.00 |
| inflection | 17 | 0.78 | 0.89 | 1.00 | 1.00 |
| long_mail | 20 | 0.52 | 0.73 | 0.76 | 0.87 |
| no_answer | 16 | 16/16 with hit | 16/16 with hit | – | – |
| paraphrase | 16 | 0.30 | 0.57 | 0.24 | 0.50 |
| typo | 16 | 0.91 | 0.91 | 0.95 | 1.00 |
| validity | 16 | 0.91 | 0.92 | 0.96 | 1.00 |

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.820 | 0.820 | 0.830 | 0.842 | 0.855 | 0.869 | 0.877 | 0.891 | 0.891 |
| best relevant rule, answerable queries | 0.742 | 0.840 | 0.861 | 0.881 | 0.911 | 0.933 | 0.951 | 0.959 | 0.973 |
| best b neighbour, answerable queries | 0.792 | 0.852 | 0.862 | 0.883 | 0.911 | 0.937 | 0.952 | 0.959 | 0.973 |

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
| 0.70 | 1.00 | 0.99 | 50.0 | 50.0 |

Stage b alone (nearest() over current vectors, answerable queries): R@5 0.84, Hit@5 0.96, MRR 0.89.
