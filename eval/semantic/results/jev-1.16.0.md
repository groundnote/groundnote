## Synthetic corpus: 300 rules, 206 queries, granite-embedding-311m-multilingual-r2, limit 10

Embedded 300 current versions in 76.4 s. RSS after model load 1648 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| a | 0.73 | 0.88 | 0.83 | 0.75 | 40/42 | 0/0 | 0/206 | 17 | 128 |
| ab | 0.84 | 0.96 | 0.90 | 0.85 | 42/42 | 0/0 | 0/206 | 98 | 318 |
| abc | 0.91 | 0.99 | 0.98 | 0.94 | 14/42 | 0/0 | 0/206 | 251 | 756 |

RSS after each variant (MB): a 1148, ab 987, abc 1259

Stage states per variant (queries):

- a: b {"off: disabled in config":206}; c {"off: disabled in config":206}
- ab: b {"ran":206}; c {"off: disabled in config":206}
- abc: b {"ran":206}; c {"ran":206}

JEV model: requested jev-1.16.0, answers by model {"jev-1.16.0":206}.

JEV (variant abc): 206 calls, 0 queries where stage c did not run, 0 unmetered, 1628736 input tokens, 171637 output tokens, 0.0684 USD (cap 0.5 USD).

Per category (R@5 / MRR / no-answer with hit), a → ab → abc:

| Category | n | a R@5 | ab R@5 | abc R@5 | a MRR | ab MRR | abc MRR |
|---|---|---|---|---|---|---|---|
| code | 17 | 0.78 | 0.84 | 0.83 | 0.91 | 0.94 | 0.94 |
| compound | 17 | 0.73 | 0.82 | 0.85 | 0.88 | 0.92 | 1.00 |
| cross_lingual | 12 | 0.48 | 0.83 | 0.92 | 0.58 | 0.67 | 1.00 |
| direct | 17 | 0.93 | 0.93 | 0.98 | 1.00 | 1.00 | 1.00 |
| en | 16 | 0.92 | 0.95 | 0.98 | 1.00 | 1.00 | 1.00 |
| inflection | 17 | 0.78 | 0.89 | 0.84 | 1.00 | 1.00 | 1.00 |
| long_mail | 20 | 0.52 | 0.73 | 0.90 | 0.76 | 0.87 | 1.00 |
| no_answer | 42 | 40/42 with hit | 42/42 with hit | 14/42 with hit | – | – | – |
| paraphrase | 16 | 0.30 | 0.60 | 0.86 | 0.24 | 0.50 | 0.86 |
| typo | 16 | 0.91 | 0.91 | 1.00 | 0.95 | 1.00 | 1.00 |
| validity | 16 | 0.91 | 0.92 | 0.97 | 0.96 | 1.00 | 1.00 |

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
