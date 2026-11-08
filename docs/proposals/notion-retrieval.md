# Notion in search: the page as the source, not a copy of its sentences (proposal, not built)

Goal: an answer that rests on maintained Notion documentation finds the page, quotes the passage as it reads
**now**, names page, heading and edit time, and never comes from a foreign scope. Groundnote keeps what was
said, decided and promised **about** that documentation, not its sentences a second time.

Recommendation in one line: **route C**. Notion pages become searchable passages of their source (stage a and
b over passages in their own tables, next to the entries), an answer checks the page's edit time before it
quotes and marks it stale when Notion is newer, and the extractor stops turning maintained documentation into
entries. Price and order: section 7 and 8.

The recommendation stands under open decision O3 (Notion's terms on indexing content): A and C store and
index page text, B does not.

Measured on 2026-11-08 with 20 everyday questions whose answer is in the wiki of the practice workspace
(section 4):

| Route | Recall@5 | Fresh at answer |
|---|---|---|
| Today, default search (proposals hidden; every Notion entry is still a proposal) | 0/20 | as of the last ingest |
| Today, with `include_proposals` (8 pages ingested) | 6/20 (6 of the 7 questions whose page was ingested) | as of the last ingest |
| A: pages as passages, stage a only | 14/20 | as of the last ingest |
| A: pages as passages, stage a + b (RRF), mixed with all 805 entries | **19/20** | as of the last ingest |
| B: live `notion-search` (Notion MCP), question as typed | 5/20 | live |
| B: live `notion-search`, keywords as an agent writes them | 13/20 | live |
| C: find with A, check the page before answering | 19/20 (finding = A) | checked at answer, one request per page |

## 1. Today

**What is stored.** The ingest connector reads every page under its roots and stores it as a source
`notion:<page-id>` with versions; blocks become segments (`src/connectors/runtime/ingest.ts:38-44`). A new
version is written only when the text changes (`fulltext_sha256`, `ingest.ts:119`). Each version goes to
the extractor unless a Notion connector of the scope has `extract: false`; the switch acts on the whole
scope, not on its connector (`src/config/memory/connectors.ts:26`, `src/extraction/jobs.ts:192-201`,
`mayExtract`).

**What search finds.** Stage a indexes entries only: `lex_word` and `lex_stem` hold `keywords`,
`statement`, `relations`, `quote`, `reading` of a rule version, `lex_tri` their trigram `body`
(`src/search/lexical/schema.ts:5-20`); stage b embeds the same versions, without quote or source text, into
`vec_rule` (`docs/search/stages-b-c.md` §5.3). There is no index over `source_segment`. A Notion page appears in an answer only as the `source` group of an entry it proves
(`src/search/bundle.ts:154-160`, `:351`). **A page from which no entry was extracted cannot be found**, and
an entry still proposed is found only with `include_proposals`, which defaults to false
(`src/search/schemas.ts:17`, `src/search/filter.ts:26-35`).

**Freshness.** `changes()` over `last_edited_time` per root is the truth, webhooks only speed it up
(`docs/memory.md` §7; D322, D323 in `docs/memory/sources.md`); the default poll is 60 minutes
(`connectors.ts:27`). Notion delivers webhook events "within 5 minutes", most within one minute, at most once
([webhooks](https://developers.notion.com/reference/webhooks-events-delivery), retrieved 2026-11-08). When a
page changes and an entry's quote is gone, `source-refresh` moves the entry back to `proposed`
(`src/decision/policy/source-refresh.ts`, `docs/memory.md` §7 acceptance); nothing is superseded on its own.

**What the answer says about state and origin.** A source in the bundle carries `date = occurred_at ??
fetched_at` (`bundle.ts:158`); for Notion `occurred_at` is the page's `edited_at` (`ingest.ts:42`). The answer
shows when the page was last edited **as far as Groundnote knows**, not when it was last checked. There is no
`read_at` and no "checked live" mark. `as_of` in the request is a query date, not a freshness mark
(`src/search/schemas.ts:16`).

**Cost of the copy, measured.** In practice test 3 eight Notion pages produced 126 of the 805 entries of
the practice scope (16 %; between 5 and 32 per page) for eight extractor runs that cost about 0.35 $
together (operator report of the test). Every one is still a proposal: a Notion page is always an external
sender (`src/decision/policy/sender.ts:256`, guests can edit pages), so none is adopted without a person.
In the Q17 sample 58 of 263 entries (22 %) come from those pages. Of the first 31 labelled, 10 came from
Notion: 8 were labelled "lasting", 2 "unclear", one with the note that the statement is in Notion and
storing it again copies a source of truth. The median label took 17 s; for the 126 entries that is about
35 minutes of review for 8 pages, again for every entry whose quote a later edit removes.

**The contract already draws the line.** `docs/memory.md` §1: "documents, researched reference knowledge"
belong where they are maintained, Groundnote keeps "a reference, or nothing". The Notion row of the same
table says "the page as a source with versions, and the entries it proves". The extractor does not know the
difference: its prompt has no rule for maintained documentation; it only has `nothing_found`
(`src/extraction/prompt.ts:13`).

## 2. Binding to the scope today

| What | State | Evidence |
|---|---|---|
| One connector, one scope | each Notion connector names exactly one `scope`, its `roots` (`workspace`, `data_source:<id>`, `page:<id>`) and its own `token_env` | `connectors.ts:15`, `:19-33` |
| Storage | every read lands in the connector's scope file; scope files are separate SQLite files, a file opens only under its own name | `ingest.ts:130`, `:249` (`openScope`), `docs/architecture.md` invariant 6 |
| Request | every scope a request names, including the scope inside each ref, passes the grant check | `src/auth/scope-check.ts:149` |
| Roots | a webhook page is read only when its parents lead to a configured root, otherwise it counts as gone | D323 (`docs/memory/sources.md`) |
| **Gap 1** | nothing stops two connectors of different scopes from naming the same `token_env` or overlapping roots; for duplicates the config check knows ids, links and handoffs only | `connectors.ts:98-124` |
| **Gap 2** | the root `workspace` takes everything the integration was shared with; in a shared workspace that is a scope boundary drawn in Notion's share dialog, not in Groundnote | `connectors.ts:14-15` |
| **Gap 3** | the `mcp` hint (`server`, `tool`, `ref_arg`) tells an agent where to read live state; the agent then reads with **its own** Notion login, which sees every teamspace of that person, not the scope's integration | `connectors.ts:17`, `:31` |

## 3. What Notion's API can do (retrieved 2026-11-08)

- **`POST /v1/search` matches titles only** ("Find pages and data sources by title"), has no content or
  semantic match, its index lags ("The index takes time to reflect changes"), results "can change as you
  paginate", and it "can't provide a complete inventory"
  ([post-search](https://developers.notion.com/reference/post-search),
  [search limitations](https://developers.notion.com/reference/search-optimizations-and-limitations)).
- **Data source query** filters by every property type, sorts by property or timestamp, takes
  `filter_properties`, and stops at 10,000 results per query
  ([query a data source](https://developers.notion.com/reference/query-a-data-source)). Good for structured
  rows (field descriptions, product tables), not for prose.
- **Blocks**: `GET /v1/blocks/{id}/children` returns one level; nested blocks need one request per parent
  with `has_children` ([block children](https://developers.notion.com/reference/get-block-children)). A page
  with toggles costs several requests.
- **Content search exists only in Notion's hosted MCP** (`notion-search`, result type `workspace_search`; with
  Notion AI on a workspace-owned connection also `ai_search`). Filters by editor, date, several teamspaces,
  title only, and non-relevance sorts need Business or Enterprise; elsewhere they are dropped with a notice.
  Headless use needs an MCP token, available on Business or Enterprise; integration tokens work only with
  the unmaintained open-source server
  ([search tool](https://developers.notion.com/guides/mcp/tools-search-reference),
  [get started](https://developers.notion.com/guides/mcp/get-started-with-mcp)). Measured: the practice
  workspace answered `entitlement_required` for SQL mode, and our search calls ran as `workspace_search`.
- **Rates**: 180 requests a minute per connection (600 on Business/Enterprise), data source queries about 3
  a second, plus a workspace limit; MCP calls count against the same limits
  ([request limits](https://developers.notion.com/reference/request-limits),
  [MCP rate limits](https://developers.notion.com/guides/mcp/rate-limits)).
- **Tokens**: an internal connection sees only pages shared with it, sharing a parent shares its children;
  only workspace owners create connections
  ([internal connections](https://developers.notion.com/guides/connections-and-tokens/internal-connections)).
  Whether a workspace may hold several internal connections is not stated on the pages read; the developer
  portal lists "all internal connections" in plural. Not verified.
- **Not verified**: Notion's Developer Terms on storing, caching and indexing content in a third-party store.
  The page did not render for the reader; summaries found on the web are not evidence. Open decision O3.

## 4. Measurement

**Set.** 46 pages of the practice workspace's wiki (all six areas plus the 8 pages of practice test 3),
364 KB, read on 2026-11-08 through the Notion MCP. 20 questions as a colleague would type them in chat, each with the page
that answers it (three with two pages), spread over 20 pages. Questions and pages stay outside the
repository. **Bias:** the questions were written by an agent that had read the pages; they avoid title words
but are easier than real questions. Read the numbers as an order, not as a promise.

**Runs.**

- *Today*: Groundnote's own `LexicalIndex` and the stored `bge-m3` vectors over all 805 entries of the practice
  scope of test 3 (read only), RRF k = 60 as in stage b, **with proposals included** (without them nothing is
  found, see the table); a hit counts when one of the first five entries rests on the answering page. For 7
  of the 20 questions the answering page was among the 8 ingested.
- *A*: the same `LexicalIndex` and `bge-m3` over 472 passages (paragraphs merged up to about 900 characters,
  heading in front, page title as keywords); "mixed" adds the 805 entries to the same index so passages
  compete with entries as they would in a scope file. Stage c (JEV) was not run.
- *B*: `notion-search` of the hosted Notion MCP with the measuring person's login (whole workspace, more
  pages than the 46 and therefore harder), `page_size` 5, once with the question as typed and once with 3 to
  5 keywords as an agent writes them (two keyword sets reuse one word the measuring agent had seen in the
  page; both questions also hit with the full sentence).

**Results.** Table at the top. Further observations:

- Stage b carries route A: lexical alone 14/20, vectors alone 20/20, fused 18/20, mixed with entries 19/20.
  Fusion costs two questions that vectors alone found (lexical noise from neighbour pages); mixed with the
  entries both come back and one other question is lost.
- Route B is dominated by one long, recently edited, verified page: it is in the top five for 13 of the 20
  questions as typed. Keyword queries help (5 → 13) but need a model to write them, and every hit is a
  whole page: the longest page in the set is about 21 KB, which the answering agent has to read in full.
- Query time of stage a + b over passages on this Mac: median 21 to 28 ms. Embedding 472 passages with
  `bge-m3` on the CPU: 70 to 164 s, about 0.15 to 0.35 s per passage.
- **Freshness.** None of the 8 pages ingested on 2026-11-07 had changed a day later. Of the 46 pages, 12
  (26 %) were edited in the last seven days and 22 in one bulk edit on 2026-10-10. A copy older than a week
  would answer from an outdated page at most about one time in four (an upper bound: not every edit touches
  the passage asked for); a copy kept by webhook and poll is behind by
  minutes, and route C closes even that gap at answer time.
- B latency was not measurable cleanly: no REST token for the workspace, and MCP calls carry the agent's own
  turn. The documented ceiling is 3 requests a second.

## 5. Three routes

| | A: copy, pages searchable | B: live at question time | C: own index to find, fresh fetch to answer |
|---|---|---|---|
| Quality | 19/20; passages, not pages; works with stage b | 5/20 as typed, 13/20 with keywords; whole pages; title-only REST is no option | as A |
| Freshness | minutes behind (webhook) to 60 min (poll); `edited_at` shown, not checked | live | checked at answer: one `pages.retrieve` per page compares the edit time; a newer page is marked stale and queued for the connector |
| Latency | ~25 ms local | one search plus one to three page reads, each with block recursion; bounded by 3 requests/s | ~25 ms + one request per checked page (parallel, first k heads) |
| Cost | ingest: one read per edit; embedding locally; no extraction cost with `extract: off` | Notion requests and model tokens per answer (whole pages in context); a headless MCP token needs Business | as A plus one request per answer page |
| Notion down | answers from the copy, honestly dated | no answer | answers from the copy with "not checked: Notion unreachable" |
| Scope binding | by connector and scope file, as today | only with a headless token per scope (Business) or an integration and the title-only REST search; a person's MCP login is not scope-bound (gap 3) | as A; the check uses the scope's own token |
| Privacy | page text in the scope file (as today), plus vectors; purge follows the source | nothing stored; queries go to Notion | as A |

B fails on two counts that do not depend on tuning: the public REST API has no content search, and the
content search of the hosted MCP is bound to a person or, headless, to a Business plan. C costs little more
than A and closes A's freshness gap at the moment of the answer.

## 6. Design of route C

1. **Passages in their own derived tables.** Not in the rule index: `lex_doc` allows only rule states and
   needs `valid_from` (`src/search/lexical/schema.ts:14-18`), `vec_rule.seq` references `rule(seq)`
   (`docs/search/stages-b-c.md` §5), and a shared vocabulary would shift IDF, key terms and coverage of the
   rule search (`docs/architecture.md` §7). New tables `lex_passage_*` and `vec_passage`, keyed by
   `(source_id, version, passage_no)` with `text_sha256`, own vocabulary; one passage per heading section,
   split near 900 characters, page title and heading path as keywords; only passages whose hash changed are
   embedded again. `search.ts` fuses the rule list and the passage list by RRF.
2. **Redaction, export, backup.** This turns around a premise of stage b: no source text is embedded, so a
   source redaction never touches vectors (`stages-b-c.md` §5.3). Passages need a `DERIVED_PURGES` entry
   with `purgeSource` (`src/redaction/derived.ts:125-135`), residue checks (`src/redaction/residue.ts:53-58`),
   an entry in `NOT_EXPORTED_TABLES` (`src/export/export.ts:26`), and the indexer skips redacted sources.
3. **Heading path.** D329 drops it today because a segment has no field for it (`docs/memory/sources.md`).
   Keeping it needs a column in `source_segment` and `source_version_segment`, both append-only and
   exported: a migration, a new export format version, and a one-off re-read of every Notion page, because
   unchanged text makes no new version (`ingest.ts:119`, D322).
4. **Passage heads in the answer (breaking).** `Head` requires `status`, `valid_from`, `source.quote` and
   `last_reviewed_at` (`src/search/schemas.ts:110-124`) and feedback takes only rule refs (`:281-283`).
   Sketch: `Bundle = RuleBundle | PassageBundle` with `head.kind` as discriminator; a passage head carries
   page link, heading path, `edited_at`, `checked` and the passage text, framed as foreign text
   (invariant 11). Entries that rest on the same page group under it; an entry that is its own head is not
   repeated as a group member. Consumers to change: compact head, `line.ts`, `search_log.refs`, feedback,
   eval.
5. **Check before quoting, read only.** Writing a version inside a search would break invariant 13 ("a
   source changes only by a new version from its own feeder", `docs/architecture.md:62`) and would start the
   whole refresh path from a read grant (`src/decision/policy/source-refresh.ts`), next to the connector's
   own writer. The check therefore only reads: `GET /v1/pages/{id}` through an injected port, as
   `SearchOutput.live` does (`src/search/search.ts:67`), compared with `memory_item.edited_at` under D322's
   two-minute rule (Notion keeps the edit time to the minute). Same → `checked: true` with the time; newer →
   the ref goes to the connector's queue with `addPending` (`src/connectors/runtime/state.ts:60`), as a
   webhook does (one write to `ops.sqlite`), and the passage is shown with `stale: true` and the link;
   failure → `checked: false` and the reason. Budget per token, shared with poll and reconciliation, and only
   for the first k heads; the check is its own stage state in `stages`. Today Groundnote never calls a
   foreign system while answering (`docs/memory.md` §7, link connectors); this is a departure and needs a
   D number (O5).
6. **Stage c.** Stage c sends head texts to JEV in the USA (`docs/architecture.md` §7). Passages are source
   text with personal data, a new category for that provider. Passages are not reranked by stage c unless
   `docs/providers.md` decides otherwise (O6).
7. **Extraction, "source instead of copy" (Q17).** `extract` becomes `z.enum(["all", "decisions", "off"])`,
   bound to the connector that fed the source, not to the scope: today one `false` turns extraction off for
   every Notion source of the scope (`src/extraction/jobs.ts:196-201`). Breaking for existing configs, with
   a validator message. With `decisions` the extractor gets the changed passages against the previous
   version and keeps only decisions with a date and owner and deviations, never restatements; this extends
   the extractor contract (`docs/memory.md` §2). A new prompt version changes the profile hash and would
   queue a job for every stored version (`src/extraction/profile.ts:4-17`, `jobs.ts:206`): the backfill is
   limited to the newest version per page. A proposal from a conversation whose statement matches a passage
   (stage a + b above a measured threshold) gets the mark `covered-by-source` with the page link, stored
   append-only next to the proposal and shown on the approval page, so a reviewer rejects it in one click
   or keeps it as the decision the page records.
8. **Contract.** `docs/memory.md` §1 gives Notion "the page as a source with versions, and the entries it
   proves"; indexing its passages and stopping restatements is a change of that row and needs a D number.
9. **Scope binding.** Config check: no two Notion connectors of different scopes with the same `token_env`
   or the same roots, `workspace` only when it is the token's only connector; overlapping roots cannot be
   checked statically and stay with D323 at run time. Depends on several internal connections per
   workspace (not verified, section 3). The `mcp` live hint for Notion is documented as person-bound and not
   used by route C.

## 7. Price

| Item | Build | Run |
|---|---|---|
| Config check for scope binding | 0.5 day | none |
| Heading path: migration, export version, re-read | 2 days | one read per Notion page, once |
| Passage index: tables, indexer, rebuild endpoint, purge and residue | 5 to 6 days | embedding locally, 0.15 to 0.35 s per changed passage; a bulk edit of about 200 passages holds the single embedding worker for about a minute |
| Passage heads (breaking schema, compact form, framing, feedback, eval) | 3 to 4 days | none |
| Check before quoting (port, queue, stage state, budget per token) | 3 days | one Notion request per checked page |
| `extract` enum, `decisions` prompt, `covered-by-source` | 5 days plus a Q17 measurement | `off` saves the extractor runs (about 0.04 $ per Notion version in practice test 3, section 1); `decisions` keeps the runs and saves review: most of the 16 entries per page that a person reads for about 17 s each |
| Eval with real questions, threshold for `covered-by-source` | 1 day | none |

About 3.5 to 4 weeks of build, plus the Q17 measurement. No new provider and no new Notion plan, as long as
passages stay out of stage c.

## 8. Order

1. Config check for scope binding; first hold the practice scope's config against it, since it can refuse a
   config at start.
2. Heading path: migration, export version, re-read.
3. Passages and passage heads (6.1 to 6.4), with this measurement repeated on real questions.
4. `extract: off` for Notion and review of the 126 open Notion proposals (reject the restatements, keep
   decisions with a date). Only after step 3, so the pages stay findable.
5. Check before quoting (6.5), after O5.
6. `extract: decisions` and `covered-by-source` (6.7), measured on the Q17 set.
7. Structured rows of data sources (field descriptions, product tables) as passages of their properties, when
   a question needs a property filter.

## 9. Open decisions

Decided on 2026-11-08 (route C is being built in the order of section 8): O1 stop extraction from Notion now; O2 one
internal connection per scope, roots per operator config (D391); O3 the Developer Terms cover integrations "for use by third
parties", so every operator creates their own internal connection in their own workspace; O4 quote an unchecked passage,
marked unchecked with `edited_at` and link; O5 the server may read Notion while answering, with the scope's token; O6 passages
may go to JEV like any source of the scope; O7 the breaking changes are accepted before the release, with a migration note in
the CHANGELOG.

- **O1** Stop extraction from Notion now, or after step 3 as ordered? Stopping now loses nothing in a default
  search (Notion entries are all proposals and hidden there); it loses the 6 hits found with
  `include_proposals`, and pages added as roots later get no entries until step 3. Keeping it keeps the
  review load of about 4 minutes per page and version.
- **O2** Roots of the scope: which teamspaces and databases, and one integration per scope (needs several
  internal connections in one workspace, not verified)?
- **O3** Notion's Developer Terms on storing and indexing workspace content: read and decide, or ask counsel.
- **O4** Should an answer that Notion could not confirm still quote the passage, marked unchecked, or only
  link the page?
- **O5** May the server call Notion while answering (6.5)? Without it, route C is route A plus the answer's
  honest `edited_at`.
- **O6** May passages go to JEV (stage c)?
- **O7** Are the breaking changes acceptable: export format (heading path), config (`extract` enum), search
  answer (passage heads)?
