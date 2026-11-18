## Synthetic corpus: 300 rules, 206 queries, granite-embedding-311m-multilingual-r2, limit 10

Embedded 300 current versions in 9.4 s. RSS after model load 1763 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| abc t=0.3 | 0.92 | 0.99 | 0.99 | 0.95 | 20/42 | 0/0 | 0/206 | 248 | 303 |
| abc t=0.4 | 0.91 | 0.99 | 0.99 | 0.95 | 18/42 | 0/0 | 0/206 | 248 | 303 |
| abc t=0.5 | 0.90 | 0.99 | 0.99 | 0.94 | 14/42 | 0/0 | 0/206 | 248 | 303 |
| abc t=0.6 | 0.90 | 0.99 | 0.99 | 0.94 | 13/42 | 0/0 | 0/206 | 248 | 303 |
| abc t=0.7 | 0.88 | 0.98 | 0.98 | 0.93 | 12/42 | 0/0 | 0/206 | 248 | 303 |

RSS after each variant (MB): 

Stage states per variant (queries):

- abc t=0.3: b {"ran":206}; c {"ran":206}
- abc t=0.4: b {"ran":206}; c {"ran":206}
- abc t=0.5: b {"ran":206}; c {"ran":206}
- abc t=0.6: b {"ran":206}; c {"ran":206}
- abc t=0.7: b {"ran":206}; c {"ran":206}

JEV (variant abc): 206 calls, 0 queries where stage c did not run, 0 unmetered, 1638838 input tokens, 172742 output tokens, 0.0688 USD (cap 0.5 USD).

Per category (R@5 / MRR / no-answer with hit), abc t=0.3 → abc t=0.4 → abc t=0.5 → abc t=0.6 → abc t=0.7:

| Category | n | abc t=0.3 R@5 | abc t=0.4 R@5 | abc t=0.5 R@5 | abc t=0.6 R@5 | abc t=0.7 R@5 | abc t=0.3 MRR | abc t=0.4 MRR | abc t=0.5 MRR | abc t=0.6 MRR | abc t=0.7 MRR |
|---|---|---|---|---|---|---|---|---|---|---|---|

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.808 | 0.815 | 0.819 | 0.832 | 0.849 | 0.858 | 0.869 | 0.877 | 0.891 |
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
