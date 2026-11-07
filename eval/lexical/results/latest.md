## jev-rerank: 50 rules, 5 queries

| Configuration | R@10 | R@50 | MRR | nDCG@5 | False alarms | Stale first | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| contract (baseline) | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.3 | 2.1 |
| +normalize | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.2 | 0.9 |
| +stem | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.3 | 1.2 |
| +decompound | 0.33 | 0.33 | 0.44 | 0.24 | – | – | 0.3 | 1.0 |
| +trigram | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.2 | 0.9 |
| +fuzzy | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.3 | 1.3 |
| +synonyms | 0.77 | 0.80 | 0.55 | 0.54 | – | – | 0.4 | 1.0 |
| +validity | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.1 | 0.6 |
| +keyterms | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.1 | 0.7 |
| +prf | 0.23 | 0.23 | 0.40 | 0.19 | – | – | 0.3 | 1.1 |
| default | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.9 | 1.7 |
| default −normalize | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.8 | 1.4 |
| default −stem | 0.70 | 0.70 | 0.49 | 0.45 | – | – | 0.5 | 1.2 |
| default −decompound | 0.77 | 0.80 | 0.55 | 0.53 | – | – | 0.7 | 1.7 |
| default +trigram | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.8 | 1.5 |
| default −fuzzy | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.6 | 1.3 |
| default −synonyms | 0.33 | 0.33 | 0.44 | 0.24 | – | – | 0.4 | 1.3 |
| default −validity | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.7 | 1.4 |
| default −keyterms | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.8 | 1.6 |
| default +prf | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 1.0 | 1.7 |
| default, RRF fusion | 0.77 | 0.80 | 0.55 | 0.50 | – | – | 0.7 | 1.6 |
| default, equal field weights | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.7 | 1.5 |
| default, statement first 2/4/1/1 | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.7 | 1.6 |
| default, synonym weight 0.3 | 0.67 | 0.80 | 0.55 | 0.46 | – | – | 0.8 | 1.4 |
| default, 10 key terms | 0.77 | 0.80 | 0.55 | 0.48 | – | – | 0.7 | 1.4 |

Per category (R@10 / MRR), baseline → default:

| Category | n | baseline R@10 | default R@10 | baseline MRR | default MRR |
|---|---|---|---|---|---|
| rerank | 5 | 0.23 | 0.77 | 0.40 | 0.55 |

## jev-pairs: 72 rules, 72 queries

| Configuration | R@10 | R@50 | MRR | nDCG@5 | False alarms | Stale first | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| contract (baseline) | 0.64 | 0.64 | 0.58 | 0.60 | 0.10 | – | 0.1 | 0.2 |
| +normalize | 0.64 | 0.64 | 0.60 | 0.61 | 0.10 | – | 0.1 | 0.1 |
| +stem | 0.64 | 0.64 | 0.61 | 0.62 | 0.10 | – | 0.2 | 0.3 |
| +decompound | 0.64 | 0.64 | 0.61 | 0.61 | 0.10 | – | 0.1 | 0.3 |
| +trigram | 0.67 | 0.67 | 0.64 | 0.65 | 0.10 | – | 0.1 | 0.2 |
| +fuzzy | 0.64 | 0.64 | 0.60 | 0.61 | 0.13 | – | 0.1 | 0.2 |
| +synonyms | 0.82 | 0.82 | 0.64 | 0.65 | 0.13 | – | 0.2 | 0.4 |
| +validity | 0.64 | 0.64 | 0.58 | 0.60 | 0.10 | – | 0.1 | 0.2 |
| +keyterms | 0.64 | 0.64 | 0.58 | 0.60 | 0.10 | – | 0.1 | 0.2 |
| +prf | 0.64 | 0.64 | 0.58 | 0.59 | 0.10 | – | 0.2 | 0.3 |
| default | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.6 |
| default −normalize | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.6 |
| default −stem | 0.76 | 0.76 | 0.66 | 0.67 | 0.13 | – | 0.3 | 0.5 |
| default −decompound | 0.79 | 0.79 | 0.64 | 0.64 | 0.13 | – | 0.4 | 0.6 |
| default +trigram | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.5 | 0.7 |
| default −fuzzy | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.6 |
| default −synonyms | 0.64 | 0.64 | 0.60 | 0.61 | 0.10 | – | 0.2 | 0.4 |
| default −validity | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.7 |
| default −keyterms | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.7 |
| default +prf | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.6 | 0.9 |
| default, RRF fusion | 0.82 | 0.82 | 0.62 | 0.64 | 0.13 | – | 0.4 | 0.7 |
| default, equal field weights | 0.82 | 0.82 | 0.65 | 0.67 | 0.13 | – | 0.4 | 0.7 |
| default, statement first 2/4/1/1 | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.6 |
| default, synonym weight 0.3 | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.6 |
| default, 10 key terms | 0.82 | 0.82 | 0.67 | 0.69 | 0.13 | – | 0.4 | 0.6 |

JEV pair verdict (paired rule in top 10 of 72), share correct:

| Configuration | de knifflig | de passend | de unpassend | de zusatz | en knifflig | en passend | en unpassend | en zusatz |
|---|---|---|---|---|---|---|---|---|
| contract (baseline) | 0.14 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +normalize | 0.14 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +stem | 0.21 | 1.00 | 0.93 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +decompound | 0.07 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +trigram | 0.14 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +fuzzy | 0.14 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +synonyms | 0.36 | 1.00 | 1.00 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| +validity | 0.14 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +keyterms | 0.14 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| +prf | 0.14 | 1.00 | 1.00 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| default | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default −normalize | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default −stem | 0.14 | 1.00 | 1.00 | 0.25 | 0.17 | 1.00 | 0.83 | 0.25 |
| default −decompound | 0.36 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default +trigram | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default −fuzzy | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default −synonyms | 0.07 | 1.00 | 0.93 | 0.00 | 0.00 | 1.00 | 0.83 | 0.00 |
| default −validity | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default −keyterms | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default +prf | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default, RRF fusion | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default, equal field weights | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default, statement first 2/4/1/1 | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default, synonym weight 0.3 | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |
| default, 10 key terms | 0.29 | 1.00 | 0.93 | 0.25 | 0.00 | 1.00 | 0.83 | 0.25 |

## own (used for tuning): 300 rules, 180 queries

| Configuration | R@10 | R@50 | MRR | nDCG@5 | False alarms | Stale first | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| contract (baseline) | 0.69 | 0.75 | 0.69 | 0.64 | 0.00 | 0.81 | 0.3 | 0.9 |
| +normalize | 0.70 | 0.76 | 0.72 | 0.66 | 0.00 | 0.81 | 0.2 | 0.7 |
| +stem | 0.68 | 0.75 | 0.68 | 0.62 | 0.00 | 0.81 | 0.5 | 1.5 |
| +decompound | 0.69 | 0.76 | 0.69 | 0.63 | 0.06 | 0.81 | 0.4 | 1.3 |
| +trigram | 0.70 | 0.76 | 0.70 | 0.65 | 0.00 | 0.81 | 0.4 | 1.1 |
| +fuzzy | 0.71 | 0.76 | 0.71 | 0.65 | 0.00 | 0.88 | 0.4 | 1.4 |
| +synonyms | 0.76 | 0.86 | 0.71 | 0.67 | 0.00 | 0.81 | 0.5 | 1.2 |
| +validity | 0.69 | 0.75 | 0.75 | 0.68 | 0.00 | 0.00 | 0.3 | 0.9 |
| +keyterms | 0.71 | 0.77 | 0.72 | 0.65 | 0.00 | 0.81 | 0.3 | 0.8 |
| +prf | 0.69 | 0.76 | 0.70 | 0.65 | 0.00 | 0.50 | 0.5 | 1.2 |
| default | 0.81 | 0.91 | 0.84 | 0.75 | 0.06 | 0.00 | 0.8 | 1.7 |
| default −normalize | 0.81 | 0.91 | 0.82 | 0.74 | 0.06 | 0.00 | 1.0 | 1.8 |
| default −stem | 0.78 | 0.90 | 0.82 | 0.74 | 0.06 | 0.00 | 0.7 | 1.3 |
| default −decompound | 0.79 | 0.89 | 0.81 | 0.73 | 0.00 | 0.00 | 0.8 | 1.7 |
| default +trigram | 0.81 | 0.91 | 0.84 | 0.75 | 0.06 | 0.00 | 1.0 | 1.8 |
| default −fuzzy | 0.81 | 0.91 | 0.82 | 0.74 | 0.06 | 0.00 | 0.7 | 1.5 |
| default −synonyms | 0.75 | 0.80 | 0.83 | 0.73 | 0.06 | 0.00 | 0.6 | 1.3 |
| default −validity | 0.81 | 0.91 | 0.77 | 0.71 | 0.06 | 0.81 | 0.9 | 1.7 |
| default −keyterms | 0.78 | 0.89 | 0.81 | 0.74 | 0.06 | 0.00 | 0.8 | 2.2 |
| default +prf | 0.81 | 0.92 | 0.84 | 0.75 | 0.06 | 0.00 | 1.2 | 2.1 |
| default, RRF fusion | 0.79 | 0.91 | 0.77 | 0.71 | 0.06 | 0.00 | 0.9 | 1.8 |
| default, equal field weights | 0.80 | 0.91 | 0.83 | 0.74 | 0.06 | 0.00 | 1.0 | 1.9 |
| default, statement first 2/4/1/1 | 0.81 | 0.91 | 0.84 | 0.75 | 0.06 | 0.00 | 0.9 | 1.6 |
| default, synonym weight 0.3 | 0.80 | 0.91 | 0.84 | 0.75 | 0.06 | 0.00 | 0.8 | 1.7 |
| default, 10 key terms | 0.82 | 0.91 | 0.84 | 0.76 | 0.06 | 0.00 | 0.9 | 2.4 |

Abstention: stage a returns nothing when the first hit covers less than θ of the query (IDF share):

| Configuration | θ | no-answer queries with a hit (false alarms) | answerable queries that abstain | answerable with a relevant first hit kept |
|---|---|---|---|---|
| contract (baseline) | 0.0 | 0.94 | 0.01 | 0.59 |
| contract (baseline) | 0.3 | 0.38 | 0.25 | 0.52 |
| contract (baseline) | 0.4 | 0.13 | 0.33 | 0.50 |
| contract (baseline) | 0.5 | 0.00 | 0.41 | 0.46 |
| contract (baseline) | 0.6 | 0.00 | 0.49 | 0.40 |
| contract (baseline) | 0.7 | 0.00 | 0.60 | 0.33 |
| contract (baseline) | ≥ 2 terms | 0.25 | 0.24 | 0.54 |
| contract (baseline) | ≥ 3 terms | 0.06 | 0.55 | 0.36 |
| default | 0.0 | 1.00 | 0.00 | 0.80 |
| default | 0.3 | 0.50 | 0.12 | 0.76 |
| default | 0.4 | 0.19 | 0.24 | 0.71 |
| default | 0.5 | 0.06 | 0.32 | 0.66 |
| default | 0.6 | 0.06 | 0.37 | 0.62 |
| default | 0.7 | 0.00 | 0.49 | 0.51 |
| default | ≥ 2 terms | 0.38 | 0.16 | 0.75 |
| default | ≥ 3 terms | 0.06 | 0.48 | 0.50 |

Per category (R@10 / MRR), baseline → default:

| Category | n | baseline R@10 | default R@10 | baseline MRR | default MRR |
|---|---|---|---|---|---|
| code | 17 | 0.75 | 0.81 | 0.78 | 0.91 |
| compound | 17 | 0.76 | 0.84 | 0.81 | 0.89 |
| cross_lingual | 12 | 0.35 | 0.69 | 0.49 | 0.59 |
| direct | 17 | 0.85 | 0.95 | 1.00 | 1.00 |
| en | 16 | 0.90 | 0.95 | 0.97 | 1.00 |
| inflection | 17 | 0.83 | 0.88 | 0.94 | 1.00 |
| long_mail | 20 | 0.30 | 0.67 | 0.42 | 0.76 |
| no_answer | 16 | – | – | – | – |
| paraphrase | 16 | 0.41 | 0.49 | 0.24 | 0.25 |
| typo | 16 | 0.78 | 0.94 | 0.68 | 0.95 |
| validity | 16 | 0.91 | 0.91 | 0.57 | 0.96 |

## held-out (written after tuning, not used for it): 300 rules, 137 queries

| Configuration | R@10 | R@50 | MRR | nDCG@5 | False alarms | Stale first | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| contract (baseline) | 0.67 | 0.73 | 0.66 | 0.62 | 0.17 | 0.86 | 0.4 | 1.2 |
| +normalize | 0.66 | 0.73 | 0.66 | 0.62 | 0.17 | 0.86 | 0.3 | 0.6 |
| +stem | 0.67 | 0.73 | 0.66 | 0.61 | 0.25 | 0.86 | 0.7 | 1.5 |
| +decompound | 0.68 | 0.74 | 0.69 | 0.63 | 0.25 | 0.86 | 0.6 | 1.5 |
| +trigram | 0.68 | 0.74 | 0.69 | 0.64 | 0.17 | 0.79 | 0.6 | 1.2 |
| +fuzzy | 0.68 | 0.74 | 0.69 | 0.64 | 0.17 | 0.86 | 0.6 | 1.6 |
| +synonyms | 0.74 | 0.85 | 0.70 | 0.64 | 0.17 | 0.79 | 0.8 | 1.3 |
| +validity | 0.67 | 0.73 | 0.71 | 0.65 | 0.17 | 0.14 | 0.5 | 1.0 |
| +keyterms | 0.69 | 0.75 | 0.70 | 0.64 | 0.17 | 0.86 | 0.4 | 0.9 |
| +prf | 0.67 | 0.74 | 0.64 | 0.61 | 0.17 | 0.86 | 0.7 | 1.3 |
| default | 0.75 | 0.88 | 0.80 | 0.74 | 0.25 | 0.07 | 1.0 | 1.7 |
| default −normalize | 0.74 | 0.88 | 0.80 | 0.74 | 0.25 | 0.07 | 1.2 | 2.0 |
| default −stem | 0.75 | 0.87 | 0.81 | 0.74 | 0.25 | 0.07 | 0.8 | 1.5 |
| default −decompound | 0.73 | 0.87 | 0.77 | 0.69 | 0.17 | 0.14 | 0.9 | 1.5 |
| default +trigram | 0.75 | 0.89 | 0.80 | 0.74 | 0.25 | 0.07 | 1.2 | 2.5 |
| default −fuzzy | 0.74 | 0.87 | 0.79 | 0.73 | 0.25 | 0.07 | 0.9 | 1.6 |
| default −synonyms | 0.73 | 0.78 | 0.77 | 0.71 | 0.25 | 0.21 | 0.8 | 1.5 |
| default −validity | 0.75 | 0.88 | 0.74 | 0.70 | 0.25 | 0.86 | 1.2 | 2.0 |
| default −keyterms | 0.71 | 0.86 | 0.77 | 0.70 | 0.25 | 0.07 | 1.1 | 2.4 |
| default +prf | 0.75 | 0.89 | 0.81 | 0.74 | 0.25 | 0.00 | 1.4 | 2.4 |
| default, RRF fusion | 0.73 | 0.86 | 0.72 | 0.68 | 0.17 | 0.00 | 1.1 | 2.0 |
| default, equal field weights | 0.76 | 0.88 | 0.80 | 0.74 | 0.25 | 0.07 | 1.1 | 2.1 |
| default, statement first 2/4/1/1 | 0.75 | 0.88 | 0.79 | 0.73 | 0.25 | 0.07 | 1.1 | 2.4 |
| default, synonym weight 0.3 | 0.74 | 0.86 | 0.79 | 0.73 | 0.25 | 0.07 | 1.1 | 1.9 |
| default, 10 key terms | 0.74 | 0.89 | 0.81 | 0.73 | 0.25 | 0.07 | 1.1 | 2.1 |

Abstention: stage a returns nothing when the first hit covers less than θ of the query (IDF share):

| Configuration | θ | no-answer queries with a hit (false alarms) | answerable queries that abstain | answerable with a relevant first hit kept |
|---|---|---|---|---|
| contract (baseline) | 0.0 | 1.00 | 0.01 | 0.54 |
| contract (baseline) | 0.3 | 0.67 | 0.30 | 0.46 |
| contract (baseline) | 0.4 | 0.42 | 0.45 | 0.39 |
| contract (baseline) | 0.5 | 0.17 | 0.53 | 0.34 |
| contract (baseline) | 0.6 | 0.08 | 0.62 | 0.29 |
| contract (baseline) | 0.7 | 0.00 | 0.78 | 0.15 |
| contract (baseline) | ≥ 2 terms | 0.33 | 0.20 | 0.47 |
| contract (baseline) | ≥ 3 terms | 0.08 | 0.62 | 0.26 |
| default | 0.0 | 1.00 | 0.00 | 0.74 |
| default | 0.3 | 0.75 | 0.16 | 0.68 |
| default | 0.4 | 0.50 | 0.33 | 0.61 |
| default | 0.5 | 0.25 | 0.41 | 0.55 |
| default | 0.6 | 0.17 | 0.46 | 0.51 |
| default | 0.7 | 0.00 | 0.66 | 0.34 |
| default | ≥ 2 terms | 0.42 | 0.12 | 0.69 |
| default | ≥ 3 terms | 0.08 | 0.51 | 0.48 |

Per category (R@10 / MRR), baseline → default:

| Category | n | baseline R@10 | default R@10 | baseline MRR | default MRR |
|---|---|---|---|---|---|
| code | 14 | 0.93 | 0.96 | 0.94 | 0.94 |
| compound | 10 | 0.87 | 0.87 | 0.86 | 1.00 |
| cross_lingual | 15 | 0.29 | 0.36 | 0.21 | 0.31 |
| direct | 12 | 0.79 | 0.83 | 0.96 | 0.96 |
| en | 13 | 0.85 | 0.92 | 0.88 | 1.00 |
| inflection | 10 | 0.75 | 0.80 | 0.81 | 0.76 |
| long_mail | 13 | 0.19 | 0.56 | 0.40 | 0.76 |
| no_answer | 12 | – | – | – | – |
| paraphrase | 14 | 0.50 | 0.54 | 0.42 | 0.61 |
| typo | 10 | 0.77 | 0.90 | 0.72 | 0.88 |
| validity | 14 | 0.88 | 0.88 | 0.56 | 0.93 |

## Scale: 20000 rules (synthetic, from the own corpus), 180 queries, fastest of 3 runs per query

| Configuration | build s | p50 ms | p95 ms | p95 without long mails ms | p95 long mails ms | CPU p50 / p95 / p95 mails ms | max ms | first search after a write ms | word vocabulary | lex_* tables MB | JS heap MB |
|---|---|---|---|---|---|---|---|---|---|---|---|
| contract (baseline) | 0.7 | 2.2 | 6.6 | 4.5 | 9.7 | 2.2 / 6.6 / 9.7 | 9.7 | 3.8 | 79642 | 13.8 | 27.8 |
| default | 10.6 | 5.9 | 16.7 | 16.3 | 21.7 | 5.9 / 16.7 / 22.0 | 24.4 | 7.7 | 97595 | 33.2 | 36.7 |
| default +trigram | 12.7 | 7.2 | 19.6 | 18.4 | 25.4 | 7.2 / 19.6 / 25.3 | 28.5 | 7.5 | 97595 | 63.4 | 36.2 |
