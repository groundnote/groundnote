# Optional AI providers and data location

> **Status.** Search stages b (local embeddings) and c (reranker, TypeSafe AI JEV) are **built**
> and **off by default**. Stage b runs only on your server; stage c sends the query, candidate
> rule statements and, in scopes with Notion pages, candidate passages of those pages (D405; none
> holding a secret, D406) to TypeSafe AI in the USA. The module cut is in
> [search/stages-b-c.md](search/stages-b-c.md); the configuration is at the end of this page.

## What runs where

| Stage | Default | Where texts are processed |
|---|---|---|
| a: full-text with variants | on | Fully local (SQLite FTS5 in your process). Nothing leaves your server. |
| b: embeddings | off | Fully local (`local`): an ONNX model on your disk embeds rule texts and queries in your process. API providers for b are not built. |
| c: reranker | off | Always an external provider (`typesafe`, TypeSafe AI, model JEV). Search query, **candidate rule texts and candidate passages of Notion pages** (page title, heading path, passage text; D405; a passage holding a secret is not, D406) are sent to it. |
| check before quoting | on (3 heads) | Notion API with the scope's connector token: `GET /v1/pages/<page-id>` for the first passage heads of an answer, to read the page's edit time. No query, passage or page text leaves; titles and properties in the answer are discarded (D408). `search.passage_check.heads: 0` switches it off. |
| extraction (not search) | off | `memory.extraction.runner: internal`: windows of the source text (mail, transcript, document) go to the Anthropic Messages API (`api.anthropic.com`) with the operator's own key. `runner: external`: they go to the Claude subscription CLI on the machine of the external runner, under the subscription's data terms. See [extraction](guide/extraction.md). |

If you do not want any text to leave your server, leave extraction and stages b and c off (or use a local model
for b). Stage a works fully on its own, and the response always reports stage states
(`ran`, `off`, `failed`, `budget`, `not-allowed`, `skipped`).

## Per-scope gate: `providers_allowed`

Each scope in `groundnote.json` lists the providers it may use:

```json
{ "scopes": [ { "name": "sales", "providers_allowed": ["local"] } ] }
```

Allowed values: `local`, `voyage`, `openai`, `jina`, `typesafe`. A stage whose provider is not in
the scope's list is not run for that scope and reports `not-allowed`. Put scopes with sensitive
content on `["local"]` or an empty list.

## Provider locations

| Provider | Used for | Processing location |
|---|---|---|
| `local` | b | Your server (the only provider built for b). |
| `typesafe` (TypeSafe AI, JEV) | c | **USA** (details below). |
| `voyage` (Voyage AI) | b (not built) | Verify before use: not confirmed from the provider's documentation (checked 2026-11-05). |
| `openai` (OpenAI) | b (not built) | Verify before use: its data-controls page describes retention of up to 30 days and optional Zero Data Retention approval, but no processing location was confirmed ([source](https://platform.openai.com/docs/guides/your-data), retrieved 2026-11-05). |
| `jina` (Jina AI) | b (not built) | Verify before use: its legal page mentions EU-U.S. Data Privacy Framework certification, which suggests transfers to the USA ([source](https://jina.ai/legal), retrieved 2026-11-05). |

Each API provider needs **your own API key**, supplied through the environment, never the config
file. Groundnote does not ship a shared key.

## Semantic stage b (local embeddings)

Stage b embeds the query with a local model and compares it with the stored rule vectors of each
scope; its hits are fused with stage a (RRF). Every stage-a hit stays in the result.

- **Model:** `granite-embedding-311m-multilingual-r2` (IBM, Apache-2.0) is the default. In the
  measurement of 2026-11-11 (stage a+b, synthetic set of 300 rules and 180 queries Recall@5 0.84;
  52 real queries Hit@5 0.88) it matched or beat the former default bge-m3 with about 1.6 GB
  process memory after loading the model, and it needs 348 MB on disk.
  `granite-embedding-97m-multilingual-r2` is the small option: about 0.85 GB process memory, 124 MB
  on disk, slightly lower on the synthetic set (Recall@5 0.82). Details:
  `eval/semantic/results/model-comparison.md`.
- **Removed models:** `bge-m3` (BAAI) and `qwen3-embedding-0.6b` (Alibaba) are no longer supported
  (models of Chinese origin, [abweichungen.md](abweichungen.md) D443). A configuration that names
  one of them fails at start: `search.semantic.model: "bge-m3" is no longer supported (model of
  Chinese origin); use "granite-embedding-311m-multilingual-r2"`. Set the new model, fetch it with
  `groundnote model fetch` and restart; the old files under `model_dir` can be deleted.
  Switching the model re-embeds every scope in the background (the stored vectors of another
  model or dimension count as missing; until then stage b finds only the rules already re-embedded).
- **Install:** the optional package `@huggingface/transformers` and the model files. The service
  never downloads; fetch the files once with `groundnote model fetch` (checked by SHA-256,
  `groundnote model verify` checks again). The Docker image carries the package (glibc base, for
  the native binaries of onnxruntime-node) but no model: `groundnote model fetch` in the container
  puts the files into the data volume (`<data dir>/models`).
- **Without the package or the model only stage a runs**; the start logs `semantic-unavailable`
  and every response reports `stages.b` as `failed` with the reason (for example
  `model granite-embedding-311m-multilingual-r2 not downloaded (groundnote model fetch)`).
- Rule vectors are built in the background after each write and at start;
  `groundnote vector-index status` shows progress, `groundnote vector-index rebuild --scope <s>`
  re-embeds a scope.
- Only statement, keywords and relations are embedded, never the quote, speaker or source link.
- Without the downloaded model, stage b does not run: stage a answers alone and the response says
  so in `stages.b` (`state: "failed"` with the reason), never as an error.

## Reranker stage c with TypeSafe AI (JEV): what you should know

Stage c is **off by default** (global, optional) but **recommended for proactive mail matching**, where it cuts false alarms (see Measurement below). Facts as of **2026-11-05**, from the provider's
terms (Master Customer Agreement of 2026-09-23, Data Processing Addendum of 2026-04-24, Privacy
Policy of 2025-11-19, <https://docs.typesafe.ai/legal.md>). **Verify them yourself before
production use**; terms change.

- Search query and candidate texts are **transmitted to TypeSafe AI in the USA and processed
  there**.
- For EU data the provider relies on **Standard Contractual Clauses** (per the DPA).
- The terms allow the provider to derive and use **telemetry** (logs, hashes, statistics,
  classifications) from your data, and the usage right is **broadly worded** and not time limited.
  Customer data is not used for training without consent.
- Retention is "as long as necessary", with no fixed period. **Zero Data Retention is offered only
  on the Enterprise plan.**
- **Proposals never go to stage c.** Unconfirmed rule text stays on your server; proposals are
  appended after the reranked heads in the a+b order, with `rank.reranker: null`.
- **Beyond stage c**, `memory.scopes.<s>.jev_uses` lets more go to the same service, per scope and off by
  default, and only where the scope's reranker is on: `support` sends a quote window of each proposal
  (a header with sender, title and date, the quote and up to two segments or paragraphs on each side, at
  most 4000 characters) so JEV can judge whether the quote carries the statement; `relation` sends
  unconfirmed proposals. Attachments never go ([docs/memory.md](memory.md), "Quote support").
- Whether the DPA applies automatically to self-service accounts, and the list of
  sub-processors, were **not verified**.
- The service is proprietary and in early access; there is no price guarantee.
- Do not put personal data into rules that are sent for reranking. If you are subject to the GDPR,
  conclude the DPA yourself.

If you do not accept this, **leave stage c off**.

### Measurement

Real data, 52 queries, 12 of them without an answer (no content published), model `jev-1.14.0`,
fan-out of 50 candidates in one request, re-measured on 2026-11-06:

| | a | a + b | a + b + c at 0.3 |
|---|---|---|---|
| Hit@5 | 0.83 | 0.88 | 0.85 |
| False alarms of 12 | 11 | 11 | 5 |

At 0.5 the first measurement left 3 false alarms of 12 at a recall of 0.83. So the threshold depends
on the use: `threshold` (0.3) serves `search_rules`, where someone asks and a missed rule costs more
than one extra hit; `threshold_proactive` (0.5) serves `prepare_reply`, `file_incoming_mail` and the
`proactive` channel, where nobody asked and a false alarm costs more.

### Failure, cost and cap

If the provider fails, times out (1000 ms) or the monthly cap is reached, the search returns the
result of a + b and `stages.c` reports `failed` or `budget`; nothing else changes.

Measured cost with 50 short candidates (one or two sentences): about **0.00016 USD per search**,
computed from the API's reported token usage, not from an invoice. Longer texts cost
proportionally more.

| Searches per day | Approx. cost per month |
|---|---|
| 30 | 0.14 USD |
| 150 | 0.72 USD |
| 700 | 3.36 USD |

The **monthly cap** (default **5 USD**, enforced in code, about 31,000 searches with 50 short
candidates) ends stage c for the rest of the month when reached. Measured latency was about 170 ms
median and 230 ms p95 from Germany.

## Configuration

Both stages are off unless you switch them on in `groundnote.json`. Shown with every default:

```jsonc
{
  "scopes": [
    // b needs "local"; c needs "typesafe" and "reranker": true for the scope
    // "reranker": true sends query, rule statements and Notion passages to TypeSafe AI in the USA
    { "name": "support", "providers_allowed": ["local", "typesafe"], "reranker": true },
    { "name": "hr", "providers_allowed": ["local"] }   // "reranker" defaults to false
  ],
  "search": {
    "semantic": {
      "enabled": true,
      "model": "granite-embedding-311m-multilingual-r2", // or "granite-embedding-97m-multilingual-r2"
      "model_dir": "models"         // optional; absolute or relative to GROUNDNOTE_DATA_DIR
    },
    "reranker": {
      "enabled": true,
      "provider": "typesafe",
      "model": "jev-1.14.0",        // pinned; a new model is a code change with a new measurement
      "monthly_cap_usd": 5,         // 0 to 1000, the whole instance
      "monthly_cap_usd_per_grant": 1, // 0 to 1000, each grant
      "monthly_cap_usd_agents": 1,  // 0 to 1000, all agent grants together
      "timeout_ms": 1000,           // 100 to 5000
      "threshold": 0.3,             // heads below it are dropped where c ran
      "threshold_proactive": 0.5    // the same for a search that serves a message
    }
  }
}
```

> **Stage c: the search query, the statements of up to 50 candidate rules and up to 20 candidate
> passages of Notion pages (page title, heading path, passage text; a passage holding a secret is
> never sent, D406) are processed by TypeSafe AI in the USA.** No rule ids or scope names are sent. Switch
> `scopes[].reranker` on only for scopes whose rule texts and Notion pages may leave your server
> (see the terms above).

| Key | Rule |
|---|---|
| `search.semantic` | b runs in a scope only with `enabled: true` **and** `local` in its `providers_allowed`. |
| `search.reranker` + `scopes[].reranker` | c runs in a scope only with `enabled: true`, `scopes[].reranker: true` **and** `typesafe` in its `providers_allowed`; otherwise `stages.c` is `off` (`disabled in config`, `disabled for this scope`) or `not-allowed`. |
| `TYPESAFE_API_KEY` | Environment only, never the config file. Required when at least one scope can run c (the start is refused with `reranker-key-missing`); must differ from every other secret; never logged. |
| `threshold`, `threshold_proactive` | Where c ran in a scope, it replaces `search.min_coverage` there. An empty result then says `abstained.reason: "below-reranker-threshold"`. `threshold_proactive` applies to a request with `purpose: "message"`, which the prompts `prepare_reply` and `file_incoming_mail` ask for, and to the `proactive` channel; `threshold` to everything else. |
| `monthly_cap_usd` | Counted per calendar month in the instance `zone`; once reached, `stages.c` is `budget` until the month ends. |
| `monthly_cap_usd_per_grant` | The same per grant, default 1. Over it only that grant falls back to a+b with `stages.c: budget`; other grants still rerank, up to `monthly_cap_usd`. |
| `monthly_cap_usd_agents` | All agent grants together, default 1. Over it every agent falls back to a+b with `stages.c: budget`; persons and services still rerank. Agents' spending counts for the two caps above as well. |
| Several scopes in one search | c runs only when every scope of the search may run it. Otherwise nothing goes to TypeSafe, because the query can be about the scope that forbids it; a scope that would have run it says `skipped`, and so does `stages.c`. |

**Recommendation:** switch stage c on for the scope that serves proactive mail matching (the
`proactive` channel), where false alarms cost the most; it runs on every channel of a scope where
it is on. A scope with sensitive content stays on `["local"]`.
