# Package `view`: read-only knowledge pages of the approval surface

Package 9 of the memory phase ([memory.md](../memory.md) §12, German contract decision 3 on intelligence of 2026-11-06).
Five server-rendered pages under `/approval/knowledge`, built only on the ports of package 0. They read and link; nothing
on them decides, so the pages hold no form that writes.

| Page | Path | Port | Access log |
|---|---|---|---|
| Find an entity, links to open items and gaps of the scope | `GET /approval/knowledge?scope=&q=` | – (D283) | `resolve_entity` |
| Knowledge page | `GET /approval/knowledge/entities/:id` | `KnowledgeReadPort.page` | `read_knowledge` |
| Timeline | `GET /approval/knowledge/entities/:id/timeline?from=&to=&limit=` | `KnowledgeReadPort.timeline` | `read_timeline` |
| What is open | `GET /approval/knowledge/open?scope=&entity=&person=&handoff=&limit=` | `KnowledgeReadPort.open` | `read_open` |
| Gap report, right `decide` | `GET /approval/knowledge/gaps?scope=&days=` | `KnowledgeReadPort.open`, `QualityGatePort` | `read_gaps` (D282) |

## For the integration

- `registerKnowledge(app, deps)` from `src/approval/knowledge/routes.ts`, with `KnowledgeDeps` = `RouteDeps` plus
  `knowledge: KnowledgeReadPort`, `quality: QualityGatePort`, `renderers: KindRenderers`. Register it before the first
  request; it relies on the authentication middleware and `onError` of `createApp` like every approval page.
- Navigation (package 7): one link per scope to `/approval/knowledge?scope=<s>` on `/approval`; the find page links on to
  open items and gaps. The pages link to rule pages (`/approval/rules/:id`) and to each other.
- Each page checks the scope of the entity in its path, and `entity`/`person` of a filter must lie in the scope of the
  query (400 otherwise), so no filter reads past the access check.

## Addenda this package depends on

- **Package `output`:** `search()` writes the purpose of a search into the `stages` JSON of its `search_log` row as
  `purpose: "lookup" | "message"`, without a migration (maintainers, 2026-11-07). Until it does, „asked, nothing found“
  shows nothing, by design. It writes the field only when the request names `purpose` itself: `SearchRequest.purpose`
  defaults to `lookup`, so a mail search by an agent that skips the prompt would otherwise be logged as a lookup and
  its mail words would reach this report (security review, 2026-11-07).
- **Package 0:** `read_gaps` in `src/auth/scope-check.ts` (D282).
- **Package 7:** navigation to these pages; no approval page links to them yet.

## Access log

Each page logs the entity of its path, the entity and person of a filter, the refs of every entry it lists and, on the
timeline, every source ref; the knowledge page and the timeline log their entity also on a 404. Entities named beside an
entry (debtor, creditor, asked by and of, path, merge target, live hints) are not logged, as on the rule pages.

## Autonomy rate

Not applicable: this package adopts nothing (`AutonomyMeasure.rate` null, `proposals` 0).

## Departures D281–D290

| Number | Contract | This package | Why |
|---|---|---|---|
| D281 | §9 and „Gaps for the maintainers“ name a gap report without defining it. | The gap report has four parts: (A) „asked, nothing found“: `search_log` rows with `operation = 'search'`, outcome 200, `refs = '[]'`, channel `mcp` or `api`, `cross_scope = 0`, `stages.purpose = 'lookup'`, not scrubbed, in the last `days` (default 30, at most 90), grouped by their distinct sorted terms, at most 50 groups with count and last time, the total of groups named; (B) channels not connected (`OpenItems.not_connected`); (C) red metrics and the two pauses of `QualityGatePort`; (D) open commitments without a due date among the first 200 open ones, saying when that list was cut. Schema `GapReport` lives in `src/approval/knowledge/gaps.ts`, with no port and no HTTP or MCP shape. Confirmed by the maintainers on 2026-11-07, who also set the right to `decide`. | Only one page reads it. `coverage` is not logged, so no ref at all stands in for `none`; a proactive search asks nothing, and a search across scopes that found nothing here says nothing about this scope. Only the terms are shown, never a question text, and a redaction empties the terms, which drops the row. A search for an incoming message (`purpose: "message"`, prompts `file_incoming_mail`, `prepare_reply`) runs over `mcp` with terms taken from the mail, so only a lookup counts; a row without a purpose (written before package `output` logs it) is left out. `decide` and `read` (rights do not include one another, and the page shows open commitments), not `read` alone: the page shows the search terms of other grants, and acting on it is care work. |
| D282 | `Operation` in `src/auth/scope-check.ts` is package 0's. | Adds `read_gaps` (right `decide`, D281) as an addendum to package 0, approved by the maintainers on 2026-11-07, in its own commits (the right was changed to `decide` afterwards). `ownership.json` stays unchanged, so the ownership check names this one file; the integration takes it over. | `read_open` would mix two pages in the access log. |
| D283 | §9 lists no way to reach a page from a name. | A find page per scope, using `findCandidates` of `src/graph/resolve.ts`; names of entities on the pages come from `loadEntity` of `src/graph/read.ts`, and an entity with a tombstone shows as „an entity no longer on record“, without a link. These phase 1 read functions sit outside the ports; the integration keeps their signatures or adapts these two calls. | Without it a person reaches a knowledge page only through an agent, which the assessment's measure 5 rules out. |
| D284 | `KnowledgeQuery` has `limit`. | The knowledge page takes no query parameter and refuses `limit` with 400. | `KnowledgeReadPort.page` takes no limit; accepting one and ignoring it would promise what the page does not do. The sections say „Showing n of m“. |
| D285 | The German contract speaks of „Wissensseite“, „Was ist offen“. | The pages are English, like every approval page; statements keep their language, marked `lang=""`. | One language per surface. |
| D286 | – | No stylesheet of its own: the pages use the classes of `src/approval/style.ts` only. | `style.ts` belongs to package `kinds`, and the CSP allows `'self'` styles only. |
| D287 | §9: open items as the port returns them. | The open page lists overdue commitments first, otherwise in the port's order. Empty sections of the knowledge page are named in one line instead of as empty headings. | Overdue is the costliest error (G §10); the order is a view, not stored. |
| D288 | The approval pages show statements in a reading column. | The knowledge pages use the reading column of the rule page (`.layout` with an empty right column), the timeline filter folds into „Choose a period“, and the gap report lists its terms instead of a table. | Designer review of 2026-11-07: a table cut the date at 390 px, and a filled button outweighed a page that only reads. Long words wrap through the existing `.path` class; an `overflow-wrap` on `.said` and `h1` would belong in `style.ts`. |
| D289 | §9: the timeline of an entity. | The timeline answers 404 for an entity that is not on record or is redacted, before asking the port, as the knowledge page does. | A page headed by a raw ref would show nothing a reader can use. |
