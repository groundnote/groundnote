## Synthetic corpus: 300 rules, 206 queries, bge-m3, limit 10

Embedded 300 current versions in 5.2 s. RSS after model load 2602 MB.

| Variant | R@5 | Hit@5 | MRR | nDCG@5 | no-answer with hit | forbidden in top 5 | superseded in top 5 | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| abc t=0.3 | 0.77 | 0.93 | 0.93 | 0.85 | 2/42 | 0/0 | 0/206 | 549 | 1260 |
| abc t=0.4 | 0.73 | 0.90 | 0.90 | 0.83 | 1/42 | 0/0 | 0/206 | 549 | 1260 |
| abc t=0.5 | 0.68 | 0.85 | 0.84 | 0.78 | 1/42 | 0/0 | 0/206 | 549 | 1260 |
| abc t=0.6 | 0.65 | 0.80 | 0.80 | 0.74 | 1/42 | 0/0 | 0/206 | 549 | 1260 |
| abc t=0.7 | 0.59 | 0.74 | 0.74 | 0.68 | 1/42 | 0/0 | 0/206 | 549 | 1260 |
| abc t=0.8 | 0.53 | 0.67 | 0.67 | 0.61 | 1/42 | 0/0 | 0/206 | 549 | 1260 |
| abc t=0.9 | 0.43 | 0.56 | 0.56 | 0.50 | 0/42 | 0/0 | 0/206 | 549 | 1260 |

RSS after each variant (MB): 

Stage states per variant (queries):

- abc t=0.3: b {"ran":206}; c {"ran":204,"failed: provider answered 429":2}
- abc t=0.4: b {"ran":206}; c {"ran":204,"failed: provider answered 429":2}
- abc t=0.5: b {"ran":206}; c {"ran":204,"failed: provider answered 429":2}
- abc t=0.6: b {"ran":206}; c {"ran":204,"failed: provider answered 429":2}
- abc t=0.7: b {"ran":206}; c {"ran":204,"failed: provider answered 429":2}
- abc t=0.8: b {"ran":206}; c {"ran":204,"failed: provider answered 429":2}
- abc t=0.9: b {"ran":206}; c {"ran":204,"failed: provider answered 429":2}

gemini-answers (variant abc, timeout 5000 ms): 204 calls, 2 queries where stage c did not run, 2 unmetered, HTTP errors {"429":2}, 1061914 input tokens, 0.1062 USD at list price (free tier: 0).

Per category (R@5 / MRR / no-answer with hit), abc t=0.3 → abc t=0.4 → abc t=0.5 → abc t=0.6 → abc t=0.7 → abc t=0.8 → abc t=0.9:

| Category | n | abc t=0.3 R@5 | abc t=0.4 R@5 | abc t=0.5 R@5 | abc t=0.6 R@5 | abc t=0.7 R@5 | abc t=0.8 R@5 | abc t=0.9 R@5 | abc t=0.3 MRR | abc t=0.4 MRR | abc t=0.5 MRR | abc t=0.6 MRR | abc t=0.7 MRR | abc t=0.8 MRR | abc t=0.9 MRR |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|

## Cosine distribution (stage b, for a minimum cosine)

| Cosine | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |
|---|---|---|---|---|---|---|---|---|---|
| best b neighbour, no-answer queries | 0.397 | 0.409 | 0.427 | 0.451 | 0.484 | 0.506 | 0.549 | 0.570 | 0.617 |
| best relevant rule, answerable queries | 0.334 | 0.504 | 0.543 | 0.602 | 0.656 | 0.713 | 0.755 | 0.774 | 0.844 |
| best b neighbour, answerable queries | 0.433 | 0.522 | 0.556 | 0.603 | 0.663 | 0.716 | 0.755 | 0.774 | 0.844 |

Answerable queries whose relevant rules have no searchable vector: 1.

| Minimum cosine t | no-answer queries with a b neighbour ≥ t | answerable queries with the relevant rule ≥ t | mean b neighbours ≥ t (no-answer) | mean b neighbours ≥ t (answerable) |
|---|---|---|---|---|
| 0.30 | 1.00 | 0.99 | 50.0 | 50.0 |
| 0.35 | 1.00 | 0.99 | 42.9 | 48.9 |
| 0.40 | 0.95 | 0.98 | 20.5 | 36.3 |
| 0.45 | 0.76 | 0.96 | 6.3 | 17.6 |
| 0.50 | 0.31 | 0.95 | 1.1 | 6.4 |
| 0.55 | 0.10 | 0.88 | 0.2 | 2.1 |
| 0.60 | 0.05 | 0.75 | 0.1 | 1.1 |
| 0.65 | 0.00 | 0.51 | 0.0 | 0.7 |
| 0.70 | 0.00 | 0.29 | 0.0 | 0.4 |

Stage b alone (nearest() over current vectors, answerable queries): R@5 0.85, Hit@5 0.96, MRR 0.88.
