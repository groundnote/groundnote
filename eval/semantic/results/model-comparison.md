# Stage b: model comparison (2026-11-11)

Question: can stage b run on an embedding model of non-Chinese origin without losing quality?
bge-m3 (BAAI) and qwen3-embedding-0.6b (Alibaba) against IBM's granite-embedding r2 (Apache-2.0)
and Google's EmbeddingGemma-300m (Gemma terms of use). All runs go through the real `search()` with
limit 10, stage c off, on one Apple-silicon Mac; numbers only.

Reproduce: `groundnote model fetch --model <id>`, then
`pnpm eval:semantic -- --variants a,ab --model <id> --out synth-<id>`. Real data: local harness
outside the repo, same `eval/semantic/harness.ts`, 74 rules in three scopes, 52 queries (12 without
an answer); no content is published. EmbeddingGemma was measured with a table entry that is not
committed (repo `onnx-community/embeddinggemma-300m-ONNX` at `5090578d9565bb06545b4552f76e6bc2c93e4a66`,
q8, pooling from the graph output `sentence_embedding`), so `--model embeddinggemma-300m` is refused
on this branch.

## Models

| id | origin, licence | file | dims | disk |
|---|---|---|---|---|
| `bge-m3` | BAAI, MIT | `Xenova/bge-m3` q8 | 1024 | 587 MB |
| `qwen3-embedding-0.6b` | Alibaba, Apache-2.0 | `onnx-community/Qwen3-Embedding-0.6B-ONNX` q8 | 1024 | 625 MB |
| `granite-embedding-311m-multilingual-r2` | IBM, Apache-2.0 | `onnx/model_quint8_avx2.onnx` | 768 | 348 MB |
| `granite-embedding-97m-multilingual-r2` | IBM, Apache-2.0 | `onnx/model_quint8_avx2.onnx` | 384 | 124 MB |
| EmbeddingGemma-300m (not in the table) | Google, Gemma terms | `onnx-community/embeddinggemma-300m-ONNX` q8 + external data | 768 | 330 MB |

transformers.js 3.8.1 loads the granite models (ModernBERT) with `AutoModel`, no code from the
model repository. EmbeddingGemma keeps its weights in `model_quantized.onnx_data`; onnxruntime-node
1.21 ignores the `externalData` session option and looks for that file relative to the working
directory, so it was measured from the model directory only (not a production path). Its prompts
were the ones of the model card (`task: search result | query: `, `title: none | text: `).

## Synthetic set (300 rules, 180 queries, 16 without an answer)

| model | ab R@5 | ab Hit@5 | ab MRR | ab nDCG@5 | b alone Hit@5 | b alone R@5 | ab p50 / p95 ms | RSS after load MB |
|---|---|---|---|---|---|---|---|---|
| bge-m3 | 0.83 | 0.95 | 0.90 | 0.84 | 0.96 | 0.85 | 14 / 62 | 2576 |
| qwen3-embedding-0.6b | 0.78 | 0.93 | 0.86 | 0.80 | 0.90 | 0.72 | 37 / 137 | 2423 |
| **granite-311m** | **0.84** | **0.96** | 0.90 | **0.85** | 0.96 | 0.84 | 11 / 38 | 1702 |
| granite-97m | 0.82 | 0.95 | 0.87 | 0.82 | 0.93 | 0.77 | 8 / 18 | 840 |
| EmbeddingGemma-300m | 0.83 | 0.95 | 0.92 | 0.87 | 0.98 | 0.86 | 46 / 105 | 921 |

Stage a alone: R@5 0.73, Hit@5 0.88, MRR 0.83. "b alone" is `nearest()` over the current vectors,
the measure behind "Recall@5 0.97 / 0.92" of docs/search/stages-b-c.md §14 item 8 (that harness
called Hit@5 Recall@5; today's harness gives bge-m3 0.96 and qwen 0.90 on it).

Categories where b matters (ab R@5):

| model | cross_lingual | paraphrase | long_mail |
|---|---|---|---|
| bge-m3 | 0.85 | 0.57 | 0.67 |
| qwen3-embedding-0.6b | 0.63 | 0.43 | 0.66 |
| granite-311m | 0.83 | 0.57 | 0.73 |
| granite-97m | 0.75 | 0.59 | 0.67 |
| EmbeddingGemma-300m | 0.88 | 0.46 | 0.74 |

## Real data (74 rules, 52 queries, 40 with an answer)

| model | ab R@5 | ab Hit@5 | ab MRR | ab nDCG@5 | no-answer with hit | forbidden in top 5 | ab p50 / p95 ms | RSS after load MB |
|---|---|---|---|---|---|---|---|---|
| a alone | 0.75 | 0.83 | 0.66 | 0.66 | 11/12 | 4/20 | 3 / 6 | – |
| bge-m3 | 0.83 | 0.85 | 0.76 | 0.75 | 11/12 | 4/20 | 48 / 151 | 2504 |
| qwen3-embedding-0.6b | 0.82 | 0.85 | 0.70 | 0.72 | 11/12 | 4/20 | 93 / 393 | 2510 |
| **granite-311m** | **0.84** | **0.88** | **0.78** | **0.76** | 12/12 | 5/20 | 30 / 96 | 1539 |
| granite-97m | 0.83 | 0.88 | 0.76 | 0.75 | 12/12 | 4/20 | 17 / 32 | 859 |
| EmbeddingGemma-300m | 0.79 | 0.83 | 0.70 | 0.70 | 11/12 | 4/20 | 130 / 438 | 892 |

Hit@5 0.88 is 35 of 40 answerable queries, 0.85 is 34: one query apart. The bge-m3 value of
2026-11-06 was 0.875; the run of today gives 0.85 on the same data and code path, which is the
noise floor of a 40-query set.

## Result

- **granite-embedding-311m-multilingual-r2 meets the bar**: on both sets at least as good as bge-m3
  (synthetic ab R@5 0.84 vs 0.83, real Hit@5 0.88 vs 0.85, MRR 0.78 vs 0.76), p95 under 100 ms,
  about 60 % of the memory and 59 % of the disk. Weak spot: one more no-answer query and one more
  forbidden rule in the top 5 on the real data; stage c (JEV) is what removes those.
- **granite-embedding-97m-multilingual-r2** is the choice for small machines (a third of the
  memory, p95 32 ms on real data) at a small cost on the synthetic set (cross-lingual 0.75).
- **EmbeddingGemma** is best on the synthetic set alone but adds nothing on the real data, is the
  slowest, needs a loader change for its external-data file and comes under the Gemma terms.
- Recommendation: make `granite-embedding-311m-multilingual-r2` the default of
  `search.semantic.model` in a separate change (it re-embeds every scope; instances that pin
  `"model": "bge-m3"` keep it).
