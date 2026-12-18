# Package `output`: knowledge page, coverage, handoff

What this package built against [docs/memory.md](../memory.md) §5, §7, §8 and §9, and where it departs. The
contract, `src/contracts/**` and [ownership.json](ownership.json) decide where this page is silent.

## What exists

| Part | Where | Note |
|---|---|---|
| Knowledge page, timeline, open items (`KnowledgeReadPort`) | `src/knowledge/service.ts` | built on read; the page is cached in `knowledge_page` (scope 0023) and dropped by the redaction purge |
| Coverage, not connected, live | `src/knowledge/coverage.ts`, `connected.ts`, `live.ts` | every page, timeline, open list and search answer carries them |
| Optional page summary | `src/knowledge/summary.ts` | only sentences with page refs survive; more than 20 % struck drops the summary |
| Access, logging, budget | `src/knowledge/read.ts` | one `search_log` row per read, refs at most 200; `fitAnswer` halves the lists until the answer fits |
| MCP tools | `src/mcp/tools/entity-knowledge.ts`, `timeline.ts`, `open-items.ts` | compact budget `MCP_ANSWER_MAX_CHARS` |
| HTTP | `src/http/routes/knowledge.ts`, `handoff.ts`, `events-clickup.ts` | full form; `POST /v1/handoff/report` only for a confirmed commitment |
| Handoff (`HandoffPort`) | `src/handoff/service.ts`, `run.ts` | ledger `outbound_log` (scope 0024) before every attempt, `findByKey` before `create` |
| ClickUp, HubSpot | `src/connectors/clickup/**`, `src/connectors/hubspot/**` | handoff, status webhook, live links |
| Search output | `src/search/bundle.ts`, `line.ts`, `compact.ts`, `schemas.ts`, `search.ts` | filter `kinds`, `evidence`, `why_found`, answer `coverage`, source kind `notion` |
| JEV | `src/search/rerank/jev-client.ts`, `stage-c.ts` | coverage verdict and the general `ask` |

## The general JEV question (`ask`)

`jevClient(...)` returns `JevClient & JevAsker`. `ask({question, criteria, state, items, deadline, signal})` sends the same
request body as the relevance call and answers the same `JevResult`; the relevance call is `ask` with the relevance question,
byte for byte as before. `RerankStage.ask(scope, grantId, question)` runs it through the same cap, slot, reservation and
usage booking as stage c, and answers `stopped` when the scope has no JEV or no asker. Package `extraction`
(`QuoteSupportPort`) and package `kinds` (`RelationJudgePort`) use it with their own question; the network boundary stays
the one of stage c. Real content goes only to JEV, never into a log, a test or the repository.

## `stages.purpose`

`search_log.stages` holds `purpose` only when the request names one (`lookup` or `message`), or the channel is proactive.
`SearchRequest.purpose` has no default, so nothing the schema invented reaches the log; without it the field is absent
(`test/search/output.test.ts`).

## Departures

| # | Contract | Here | Why |
|---|---|---|---|
| D331 | §9: coverage comes from `stages` and the relevance threshold. | `covered` only when stage c scored a delivered head at or above the threshold of `memory.output`; without stage c the best is `partial`, and no hit is `none`. Delivered means what the agent receives: after `limit`, redactions and the MCP size cap, in every `search_order` ([search/stages-b-c.md](../search/stages-b-c.md) §17.10); a first bundle alone over the cap claims `partial` (§17.11). | Only stage c measures relevance against the threshold; a lexical score alone would claim more than it knows. |
| D332 | §9: the JEV verdict decides coverage. | A second JEV call after stage c judges the scored rule heads the agent receives, in delivered order and at most ten, against the query (no call without one); if a judged head is not delivered in the end (erased meanwhile, cut by the MCP cap), the verdict allows at most `partial` and still lowers below it (fewer heads never answer more; a failed call counts as not given); below 0.2 the answer is `none`, below 0.5 at most `partial`. It only lowers, never raises. Price: one more serial call per search with its own deadline of `reranker.timeout_ms`, so a search can take that much longer, booked on the same cap. | Maintainer rule: JEV may hold up, never confirm. |
| D333 | Measure 6: evidence strength on every head. | Full form always; compact only when more than one source carries the rule, and compact `why_found` without the quote piece. | Ten 300-character bundles with evidence and quote did not fit `SEARCH_COMPACT_MAX_CHARS`. |
| D334 | Measure 6 names it "why". | The field is `why_found`. | `why` is a server-text field of the graph answers in `src/security/model-output.ts`; reusing it would mark foreign text as trusted. |
| D335 | §8: a status event sets state. | Only `field: "status"` with a value the target maps; a moved due date changes nothing, and only tasks the scope's own connector created count. | Moving a due date is a supersede a person decides (§3); a reported task belongs to its own writer. |
| D336 | §9: open proposals "since". | `OpenItems.proposals[].since` is the entry's `said_at`; there is no `since` filter, and timeline days (`from`, `to`) are calendar days in the instance's zone. | A proposal has no other date the person knows; a day the person names is a day of their zone. |
| D337 | §5: page summary. | Optional writer; without one `summary` is null. Built in the background and checked again against redaction before it is stored. | No summary model is wired yet; the page must not wait for it. |
| D338 | §12: migration index and redaction targets belong to the integration. | Scope 0023 and 0024 are registered in `src/db/migrations/scope/index.ts`; `knowledge_page` and its refs are in `src/redaction/derived.ts` and `test/db/redaction-schema.test.ts`. | Maintainers' addenda (migration index, deletion register); without it the redaction schema test refuses the new tables. Version-pinned tests that count migrations are red for that reason only (below). |
| D339 | §9: four tools in every MCP list. | The tools and routes are built as registrars; `src/mcp/server.ts`, `src/http/app.ts` and the credential-less event path (`CLICKUP_EVENT_PATH`) are left to the integration. The `search_rules` description keeps its five verbatim sentences; coverage is told in the server instructions. | Registration files are not this package's; `test/mcp/mcp.test.ts` pins the description. |
| D340 | Source kinds of §2. | `notion` is a source kind and a channel of `evidence`. Gmail and Proton show as `not_connected` until package `sources` connects them. | Maintainers' addendum; only connectors with `ingest` count as connected. |

## Practice test 2 (2026-11-07)

| # | Here |
|---|---|
| Q4 | `search_rules` with `detail: "full"` keeps the cap of the compact form (`cappedFull` in `src/search/compact.ts`): whole bundles from the end, `truncated.omitted`; a first bundle over the cap alone leaves none. The tool description names `read_rule` for one full bundle, still in five sentences. HTTP keeps the uncapped full form. |
| Q7 | Not built here: dropping semantic-only heads below a floor for `purpose: "message"` needs a measured floor. By the maintainers' decision of 2026-11-07 package 8 (measurement) measures it on real data and builds it then. |
| Q8 | `prepare_reply` asks for the ref (`rule/…`) beside date and source. |
| Q10 | For an explicit `purpose: "message"`, when stage c ran on a scope and put every head below its threshold, the best a+b head of that scope stays with `weak: true` and `rank.reranker: null`; coverage is then `partial`, never `covered`. A proactive search without a named purpose stays empty, because nobody asked and a false alarm costs more there. |

## For the integration

- Register `entityKnowledgeTool`, `timelineTool`, `openItemsTool` with the real `KnowledgeService`; `knowledgeRoutes`,
  `handoffRoutes`, `registerClickupEvents`; add `CLICKUP_EVENT_PATH` to the credential-less event paths.
- Search answers take thresholds and `not_connected` from the config (`searchOutputOf`); `live` in a search needs the
  identity and link ports, so pass `searchOutputOf(config, (scope, entities) => liveFor(deps, scope, entities), check)` there, `check` the port of the
  check before quoting (D408) as `src/memory/runtime.ts` wires it.
  Until then a search claims no live hint. `clickupHandoff` takes the instance's zone: a due day ends at midnight there.
- `docs/architecture.md` quotes the `search_rules` description verbatim; its last sentence now names `read_rule` for one full
  bundle and the size cap of `detail: "full"`.
- `src/security/model-output.ts` should name `evidence`, `why_found`, `weak`, `coverage`, `not_connected` and `live` as server
  fields; until then they render as untrusted blocks, which is safe but noisy.
- `test/backup/forged-copy.test.ts`, `test/db/migrations-0008.test.ts` and `test/db/scope-store.test.ts` pin the number of
  scope migrations and are red only because 0023 and 0024 are registered. `test/export/export.test.ts` wants the three new
  tables in `src/export/**`: `knowledge_page` and `knowledge_page_ref` are a derived cache (not exported), `outbound_log` is
  the integration's call.

## ClickUp private Spaces

Admins do not see a private Space automatically; an owner can make the Space private and transfer ownership, and the
workspace setting "Allow admins to manage private Spaces" decides whether admins may manage it
([ClickUp help: private Spaces](https://help.clickup.com/hc/articles/7255448709655-Make-Spaces-Folders-Lists-and-tasks-private),
[ownership transfer](https://help.clickup.com/hc/en-us/articles/6309213140375), read 2026-11-07). The connector therefore
checks list and Space by id and name before every write (`list-lock`) and reads tasks with `include_closed=true` and the
key field filter ([GET tasks](https://developer.clickup.com/reference/gettasks)); webhook signatures are HMAC-SHA256 of the
raw body ([webhook signature](https://developer.clickup.com/docs/webhooksignature)).

## Autonomy rate

This package adopts nothing itself, so its autonomy rate is not measurable (`null`).
