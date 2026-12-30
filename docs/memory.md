# Groundnote — memory: every channel, one checked memory (phase 2)

**Status: specified 2026-11-06, binding for the code, not built.** This file extends [architecture.md](architecture.md)
the way [graph.md](graph.md) and [approval-modes.md](approval-modes.md) do; what they say holds unless a section here says
otherwise. Source of the contract: the German `gedaechtnis.md`,
its twelve decisions, the maintainers' answers and the decisions on intelligence of 2026-11-06, worked in below as the current state. Names and shapes are in code (`src/contracts/*.ts`, `src/config/memory/*.ts`); this
file gives only the rules a type cannot carry. §1–§12 keep the numbering of the German decisions, and code comments cite
them. Departures are in the last section. Vendor facts were read in the vendors' documentation on 2026-11-06.

The phase measures every decision against three demands: **complete** (every source is evaluated, not only the one an
agent asks about), **linked** (one person is one entity in every channel) and **reliable** (every statement carries its
evidence, gaps are named instead of filled, quality is measured every night).

## Terms

| German | Identifier | Notes |
|---|---|---|
| Eintrag | entry: a row of `rule` / `rule_version` | umbrella for all kinds; the table names stay, they are a contract |
| Fakt, Zusage, offene Frage, Personenmerkmal | `fact`, `commitment`, `question`, `trait` | new kinds, beside `rule` and `note` |
| Entscheidung | `resolution` | not `decision`: that is the table of approval verdicts |
| Ereignis | `event` | not the webhook paths `/v1/events/*` of the feeders |
| Einarbeiter, Läufer, Kontextpaket | extractor, runner, context pack | module `src/extraction/` |
| Auftrag, Fenster | job, window | `extraction_job`; one window per part of a long source |
| Kennung einer Entität in einem Kanal | identifier | table `entity_identifier` |
| Wissensseite, Zeitleiste, „Was ist offen“ | knowledge page, timeline, open items | derived, never a truth |
| Connector: einlesen, verknüpfen, übergeben | `ingest`, `link`, `handoff` | |
| Zusammenführen, Trennen, Mehrfachbeleg, Nachprüfung | merge, split, link type `corroborates`, recheck | |
| Qualitätssperre, Prüfsatz | mandatory exception `quality-gate`, eval set | the eval set stays with the operator |
| Abdeckung | `coverage` of an answer | an enum; the number `coverage` of a bundle head stays what it was |

## 1. Boundary: what was said, not what foreign systems hold

Groundnote is the memory of what was **said, decided, promised and learned**, each with its evidence: who, when, in which
source, in which words. Foreign systems stay the truth for what they hold. Of that Groundnote keeps only the identifier and
a display name with its date, never a value maintained there. "The deal is at 40,000 now" in a meeting makes a dated fact
with its quote; the current amount comes from the CRM at answer time (§7).

| Holding | Truth | Groundnote keeps |
|---|---|---|
| deals, contacts, companies | CRM (HubSpot) | identifier; what was said, decided, promised about it |
| tasks and their status | ClickUp | commitment, handoff ref, dated events from ClickUp |
| pages and databases | Notion | the page as a source with versions, its passages as a derived search index (D403), and the entries it proves (only with `extract: "all"`, D407) |
| documents, researched reference knowledge | where they are maintained | a reference, or nothing |
| said, decided, promised, learned | **Groundnote** | all of it, with evidence |

- **Acceptance.** An architecture test finds no migration column with a foreign value, except `entity_identifier.value` and
  `display_name` with `display_as_of`. Every answer about an entity with a foreign identifier carries its live hint (§9).
- **Price.** A complete answer needs a second way at answer time (the foreign system's MCP); without it Groundnote says what
  was said, not what is.

## 2. Extractor: every source, no tools, idempotent, measured

Shapes: `src/contracts/extraction.ts`; config `memory.extraction`, off until an operator sets `enabled`.

- **Trigger.** A feeder, a connector or `POST /v1/sources` that stores a source or source version creates the
  `extraction_job` in the same write. A changed `profileHash()` means a new job for every source version it covers,
  except where the new prompt version names the old one as superseded without re-extraction (`p4` supersedes `p3`,
  D436; `p5` supersedes `p4` and `p3`, D476; `p6` supersedes all three, D501): a result of the superseded
  hash stays the result of its version, an open job moves to the new hash, a failed one, and a secret rejection of another ruleset, waits for the operator's `extraction backfill` (D476),
  whose answer counts those secret rejections in `secret_requeued` (D485).
- **What it leaves out.** Prompt `p5` (D476) leaves out advertising and what is worthless within days (balance, test
  message, a link valid for hours, boilerplate), by the content, never by the sender or the list. A commitment, an
  appointment, a decision, a rule, an offer to someone, an invoice amount with its due date, an order and a change of an
  own contract stay, also in a newsletter or a message to all, and so does a lasting fact worded as current.
- **Context pack.** Built by code: the framed source (invariant 11), participants with their resolved entities (§4), up to
  `MAX_CANDIDATES` entries from search a+b over the source text, from version 2 the entries of this source and the changed
  segments, and the scope's `trait_keys`. The prompt also names `graph.relation_kinds`, which is no field of the pack
  (D501). A long source is cut into overlapping windows; a quote is checked inside its window.
  A mail's attachments with wording (`text-layer`, `ocr`) follow its paragraphs as segments without speaker, each read
  whole (D414, D436). The windows of a mail are cut per part, mail text and each attachment apart, and an attachment
  window carries the sender and the start of the mail text as `mail_context`, not to be cited.
- **Output.** `ExtractionModel` has no parameter for tools. A model returns `ExtractionResult`, with `nothing_found: true`
  when there is nothing; silence is no result. `supersedes`, `corroborates` and `answers` come only from the pack; `said_at`,
  the timestamp and the speaker from the cited segment. A new entity is a `new:<n>` handle declared in `new_entities`; `ensure` keys it
  on source, type and normalized name, so a window, a retry or a new profile finds the same one, and `conflict` goes to a person. It carries
  no identifier: text of a source never decides who someone is. `participant` names a participant of the pack, and only the
  sightings code read for that participant reach `IdentityPort.ensure`.
- **Trigger.** The writer of a source version calls `SourceVersionListener.stored` in its own transaction, so version and job
  exist together: around `storeAndRefresh` in `src/feeders/ingest.ts` and `src/http/routes/sources.ts`. `ExtractionProbe` runs one pack without proposing, for capture cases.
- **Checks in code.** The quote check (invariant 3, `422 quote-not-found`), the schema per kind, refs only from the pack,
  relations only of a kind in `graph.relation_kinds` (another falls away alone, counted as `relations_dropped`, D501; a person then decides the statement, D502),
  duplicates over `(source_id, normalized quote, kind)`. Above `MAX_ENTRIES_PER_SOURCE` the mandatory exception `volume`
  applies; above `MAX_ENTRIES_HARD` the output is refused. What passes goes through `ProposalPort` on `intake()` and the scope's mode.
- **Runners.** One job interface, two runners, checked alike. `external` (the default) runs outside the service with the new
  right `extract` over `POST /v1/extraction/jobs/claim` and `POST /v1/extraction/jobs/:id/result`, and may use a subscription; the
  reference deployment runs every scope that way. `internal` calls the model from the service with a key from the environment and
  stays an option of the project. A claim holds server-rendered prompts, so both runners send the same frame; one output per window.
- **Provider.** `memory.extraction.provider` must be in `providers_allowed`, else the job ends as `skipped(provider-not-allowed)`.
- **Cost.** A monthly cap per scope (`extraction_usd_month`, default in `memory.budgets`, per scope in
  `memory.scopes.<s>.budgets`) and `max_tokens_per_job`. At the cap a job waits in `budget` and is released later, never
  dropped. A claim grants its job the tokens of its measured need with one retry, at most `max_tokens_per_job`, and
  reserves exactly these at the dearest rate of the price (D436); the runner may spend no more (`max_tokens`, the need
  but at most the limit less what earlier attempts of the current pass booked; a job queued again in place starts a new
  pass, D438). A job whose need is over its limit or over 200 windows
  waits as `job-limit` from its measuring and reserves nothing. The need
  is estimated from the text before the claim and measured on the rendered prompts in `prepare`; a larger measured need
  that no longer fits sends the job back to `budget`. A claim is refused while booked cost, the reservations of the
  jobs claimed now and its own would pass the cap; a reservation goes with the lease (delivered, failed, retry, lease
  run out), and each job waits in `budget` on its own once booked cost and open batches leave no room for its own reservation;
  `extraction status` names the largest reservation of an open job per kind (`reserve_usd_job`), and the `doctor`
  line `extraction-cap` fails while it is above a scope's cap other than 0, since no job would start. An open Message Batch (D415, switch per scope, docs/memory/extraction.md) holds half of its jobs' reservations until collected. `cost_usd: null` on a subscription is booked at `memory.extraction.price`, else at the model's list price
  (`src/config/memory/prices.ts`), cache reads and writes in the usage at their own rates, the rest of the input at the
  input price; an enabled extraction whose model has neither
  is refused (`extraction-needs-price`, practice test 3, Q15). `max_tokens_per_job` counts input and output of every call of a job as charged, cache reads and
  writes at their price over the input price (D449), per kind of source (`source.kind`): `jamie` 400 000 (Q14), `mail` 1 000 000
  (D436), `chat` and `notion` 400 000; a number holds for every kind. A job whose measured need passes it makes no call
  and waits in `budget` as `job-limit` until the limit allows it (`doctor` line `extraction-job-limit`). A job that
  reaches its limit, or whose grant the rest of the limit cut, ends as `failed(token-limit:<limit>)` (`extraction status`
  `source_kinds.<kind>.token_limit`, `doctor` line `extraction-token-limit`); one granted its whole estimated need that
  ran out of it below the limit ends as `failed(token-estimate-exhausted:<mark>)` (`source_kinds.<kind>.estimate_exhausted`
  beside `estimate_mark`, `doctor` line `extraction-estimate-exhausted`, D451). The subscription runner's input is
  estimated by `EXTERNAL_INPUT_FACTOR` 2.4 on the live lane; the batch lane keeps 1 (D450).
- **Retry.** Transient failures follow `RETRY_DELAYS_S`, then `failed`. An invalid output gets `INVALID_OUTPUT_RETRIES`
  further attempt with the remedy of the check (P5), then `rejected_output`.
- **Completeness.** Every stored source version has exactly one result per profile (`RESULT_STATES`). A source version without
  a result after `RESULT_DEADLINE_HOURS` turns `doctor` red.
- **Acceptance.** The same source version reported twice gives one set of proposals; an aborted runner leaves no double entry;
  a reached cap stops jobs and releases them afterwards; the injection fixtures arrive as a mandatory exception with a person;
  the dry run (package 8) reaches the targets of §10.
- **Price.** What is not in the pack cannot be linked (a predecessor beyond the candidates stays unlinked until §6 finds it),
  the external runner is a second place where source text reaches a model, and every source costs, even a trivial one.

## 3. Eight kinds in one table, each with its own required fields

Shapes: `src/contracts/kinds.ts`. All kinds share the head of a phase 1 entry and with it quote check, approval, superseding,
redaction and export. What a kind adds is `rule_version.details`, JSON checked by Zod and by a `CHECK` with `json_extract` over
`REQUIRED_DETAILS`, in three shapes: stored, proposed, extracted.

| Kind | Holds | Goes stale | Superseded by |
|---|---|---|---|
| `rule` | until `valid_until` or superseded | recheck after `recheck_after_days` (180) | new rule with `supersedes` |
| `note` | until `valid_until` or superseded | recheck after 90 days (P13) | new note with `supersedes` |
| `fact` | from `said_at` | recheck after 365 days; with `key` at once when a younger fact on `(subject, key)` has another value | new fact with `supersedes` |
| `resolution` | until lifted | never by time | new resolution with `supersedes`, always by a person |
| `commitment` | while `state = open` | overdue from `due`, computed only; without a due date recheck after 30 days | new commitment with `supersedes` (due date moved); `state` through events |
| `question` | while `state = open` | recheck after 30 days ("still open?") | answered through the link `answers` of a confirmed entry |
| `trait` | from `said_at` | recheck after 365 days | new trait with `supersedes` |
| `event` | always | never | only a correction by a person |

- The periods are defaults of `memory.kinds.<kind>.recheck_days`. `resolution` and `event` have no setting.
- A proposal has no `state`; the writer starts a commitment and a question as `open`. `state` changes only on the decision
  path and only from a proven occasion: a confirmed source with a quote, a dated event for a handed-off commitment (§7), or a
  person. `handoff` is written only by the handoff path.
- "Overdue" is computed for an answer and stored nowhere. `PERSON_ONLY_SUPERSEDE` holds for `resolution` and `event`.
- State changes go through `EntryStatePort`, reads of `details` and its derived fields through `EntryReadPort`; both belong to
  package 1, because the columns are its migration.
- Free text in `details` (`DETAIL_TEXT_FIELDS`) passes the same detectors as a statement. Redaction sets the column to `NULL`, the
  `CHECK` allows that on a redacted row, and every reader answers the `Redacted` shape.
- Without a stated reason `rationale_state` says `not-stated`, never an invented one; `rationale_quote` is checked like a quote.
- A `key` comes from the scope's vocabulary `memory.scopes.<s>.trait_keys`; without one a fact or trait takes no part in the
  contradiction check of §6. `trait.person` names only entities of type `person`, which the writer checks.
- **Acceptance.** Per kind one fixture that is accepted and one per missing required field that gives `422`; a resolution with
  `rationale_state: "stated"` without a checked rationale quote is refused; superseding, `as_of` and redaction behave for every
  kind as for rules (the same tests, parametrized over `kind`); "overdue" is in no table.
- **Price.** `details` is weaker than columns, the table is still called `rule`, readers that exhaust `kind` must follow, and
  every moved due date is a supersede that goes to a person as the exception `contradiction`.

## 4. Identity across channels: identifiers first, names only as a proposal

Shapes: `src/contracts/identity.ts`; config `memory.identity` in `src/config/memory/identity.ts`. Matching runs in a fixed
order (`IdentityMatch`), and only the first stage links without a person:
1. **`identifier`.** An address the channel vouches for (a header whose sender was checked, a participant list of Jamie, a Teams
   member), an Azure AD object id, a Notion or ClickUp user id. One address is one key in every channel, so a Jamie participant
   with an address arrives as kind `email`. `isDeterministic()` decides; a claimed `From:` never counts, and a row of origin
   `proposed` is never read. `resolve` takes everything a channel shows of one person, attaches the other proven identifiers on
   a hit, answers `conflict` when they point at two entities, and
   `pending` when only a `proposed` row holds the identifier: a person decides, nothing new is created.
2. **`domain`.** Assigns only an organisation holding the domain, never for a freemail domain (`FREEMAIL_DOMAINS`; config only
   adds). This stage does not end the search: `IdentityMatch.organisation` stands beside what `person` found, so a new colleague
   of a known organisation still gets an entity.
3. **`name`.** Alias, token subset ("A B" against "A", P10) and spelling variants give only a proposal.
4. **`none`.** A new `unconfirmed` entity with the identifiers the source proves.

- A role address (`ROLE_LOCAL_PARTS`, extended by config) identifies only the organisation: `Sighting.role_address` keeps it out
  of stage 1, authenticated or not. A phone number or a foreign record id never links by itself either.
- A `(kind, system, value)` belongs to at most one active entity: a partial unique index on `valid_until IS NULL` and a
  trigger. `src/identity/**` writes deterministic identifiers, `src/structure/**` confirmed and human ones.
- A **merge** is always decided by a person, on the approval page also as a batch. One transaction writes a `MergeRecord` and
  a new version of the given-up entity with `merged_into`, and moves identifiers and links. Refs to the given-up entity keep
  resolving, with a pointer to the target.
- A **split** reads the record backwards. What came after the merge the code assigns over deterministic identifiers, the rest
  goes to a person (`SplitRecord.undecided`). Merge and split are append-only and visible in the entity's history.
- **Acceptance.** One person seen as Jamie participant, Outlook sender, Teams member and Gmail sender lands in one entity
  without a person deciding; a name alone never links; a merge followed by a split leaves the same state, checked over bundle
  and knowledge page; an identifier can never belong to two active entities (trigger).
- **Price.** A person without a shared identifier in two channels stays two entities until someone decides, role addresses
  need upkeep, and a domain without enforced DMARC leaves an address only as strong as the sender check.

## 5. Knowledge page: all about X, derived and disposable

`GET /v1/entities/:id/knowledge` and the MCP tool `entity_knowledge`; shape `KnowledgePage` in `src/contracts/output.ts`.
- Sections follow `KNOWLEDGE_SECTIONS`, each capped by `memory.knowledge_page.section_limit`. Entries on descendants count
  (closure) and show their path (`EntryLine.via`).
- `memory.knowledge_page.summary` (default off) adds at most eight sentences written by a model, each ending with refs from
  the page's confirmed lines, the only lines the model reads (architecture.md §17.2). Code strikes every sentence without a
  valid ref and drops the summary when more than a fifth was struck.
- The cache is `knowledge_page (entity, input_hash, built_at, body)`; `input_hash` covers the confirmed lines. Every new
  confirmed version, merge and new identifier invalidates it. The deterministic part is built on read, the summary after the first read, in the background. The cache is never backed
  up, never exported, never read as a source, and redaction empties it.
- **Acceptance.** Every line and summary sentence leads to an existing entry; dropping the cache leaves the answer the same; after
  a redaction the plaintext is in neither cache nor page; the page of a person with entries from three channels shows all three.
- **Price.** The page is only as good as the entries below it, a summary costs a model call per change and entity, and a large
  organisation needs the section limit.

## 6. Care: duplicates, contradictions, rechecks, compaction

| Task | Automatic | A person |
|---|---|---|
| same source, same quote, same kind | not created (§2) | – |
| same statement from another source | link `corroborates` as a proposal; the bundle shows "2 sources"; a corroboration resets the recheck clock | confirms the links as a batch |
| contradiction with `key` (fact, trait) | detected, proposal with `supersedes` | decides (mandatory exception `contradiction`) |
| contradiction without `key` | candidate "may supersede" on the approval page ([roadmap.md](roadmap.md) §3) | decides |
| recheck due | `recheck` in the head; only then "still valid?" (P7) | confirms or lifts it |
| commitment overdue | computed, appears in open items | – |
| question answered | `state = answered` once the `answers` link is confirmed or deterministic | otherwise |
| entity duplicate | proposal with its reason (shared identifier, token subset) | merges or splits |
| compaction | only on the knowledge page; nothing in the store is folded | – |

- **Acceptance.** One eval case per row; a contradiction with `key` appears as an exception within one extractor run; no entry
  moves from `confirmed` to `superseded` without a person, except through the existing retract of auto-adopted entries.
- **Price.** Contradictions stay work for a person, and without a `key` the code finds one only as well as search finds the
  candidate (MRR 0.83 with a, 1.00 with a+b).

## 7. Foreign sources as connectors: ingest, link, hand off

Shapes: `src/contracts/connector.ts`, `src/config/memory/connectors.ts`. A connector is a package under `src/connectors/<system>/`
with an injected `fetch` and clock and no database; only the service runtime writes. A config names a secret by a `GROUNDNOTE_CONNECTOR_` variable, so no secret of the
service itself can reach a foreign system; the API runner's key has its own prefix `GROUNDNOTE_EXTRACTION_`.

```jsonc
// groundnote.json, key "connectors"
[
  { "id": "acme-notion", "kind": "ingest", "system": "notion", "scope": "acme", "roots": ["data_source:<id>", "page:<id>"],
    "token_env": "GROUNDNOTE_CONNECTOR_NOTION_ACME", "webhook_secret_env": "GROUNDNOTE_CONNECTOR_NOTION_ACME_HOOK" },
  { "id": "acme-hubspot", "kind": "link", "system": "hubspot", "scope": "acme", "portal": "<id>" },
  { "id": "acme-tasks", "kind": "handoff", "system": "clickup", "scope": "acme", "list": "<id>",
    "space": "<id>", "list_name": "Tasks", "key_field": "<custom-field-id>", "token_env": "GROUNDNOTE_CONNECTOR_CLICKUP_ACME", "fields": { "debtor": "<custom-field-id>" },
    "assignees": { "entity/acme-e0001": "<user-id>" }, "status_map": { "complete": "done" },
    "webhook_secret_env": "GROUNDNOTE_CONNECTOR_CLICKUP_ACME_HOOK" }
]
```

**Ingest (Notion).**
- Every page and every data source row under the roots becomes a source `notion:<page-id>` with versions (F4 in
  `docs/feeders.md`). Segments are blocks; a row adds one segment per property. All one connector reads lands in its one scope.
- **Scope binding (D401).** Groundnote ships no Notion integration. Each operator creates, in their own workspace, one
  internal connection per scope and shares with it only that scope's roots. A token (`token_env`), a webhook secret and a root
  belong to exactly one connector: the config check refuses a token or webhook secret named twice where a Notion connector is
  involved (`connector-token-shared`, `connector-webhook-secret-shared`), a root named by two connectors in any spelling
  (`connector-root-shared`) or twice in one (`connector-root-duplicate`), and `workspace` beside other roots
  (`connector-workspace-not-alone`); the start refuses two variables holding the same token value. So `workspace` takes
  everything that one connection was shared with, and no other connector reads with it. Nested roots (a page under a shared
  page of another connector) cannot be seen in the config and stay with D323 at run time. Two connectors may each name
  `workspace`, each with its own connection.
- **Extraction (D407).** `extract` is `"off"` by default: a page is found and quoted from its passages (D403, D404), and
  an extractor run would only restate it. `"all"` sends every new version to the extractor. The switch is read from the
  connector that fed the page (`source.feeder`), at the backfill and at every claim; a page whose connector is gone follows
  the default.
- The `mcp` hint of a Notion connector tells an agent where to read live; the agent reads with its own Notion login, which
  is bound to a person and sees every teamspace that person sees, not to the scope's connection.
- A new version exists only when `fulltext_sha256` changed. `source-refresh` then checks the quotes of the source's entries
  (F7, F8): a quote that is gone sends the entry back to `proposed`.
- `changes()` over `last_edited_time` per root is the truth; webhooks only speed it up, because Notion delivers at most once,
  retries up to eight times over about 24 hours and keeps no order. An event yields ids only (`verifyEvent`); reads are fresh.
- A deleted or moved page gives a note on the source, and nothing is removed. Groundnote never writes back: the connection has
  the capability "read content" only.
- When answering, the server asks Notion for the edit time of the first passage heads only (the check before quoting, D408):
  `GET /v1/pages/<id>` with the connector's token and rate budget, no content. A page changed since is marked `stale` and queued
  for the runner; the search itself writes no version.

**Link (ClickUp, HubSpot, databases).** An entity carries the foreign id as an identifier of kind `external`. Groundnote does not
call a link system when answering (only the Notion ingest connector is asked, for edit times, D408): an answer touching such an entity carries `live[]`, and the agent fetches the current state
over that system's MCP with its own rights, never the server. A scope has at most one link connector per system.

**Handoff, in three layers.** A task system of Groundnote's own is no part of this phase.
1. **Core, for everyone.** Commitments with a due date as a kind (§3) and open items over MCP and API (§9). No connector needed.
2. **Optional adapter.** The narrow `HandoffConnector`, with ClickUp as the first adapter, adapted through config only: list per
   scope, field map, assignees, status feedback. A scope has at most one handoff target, and a target serves only its scope.
3. **A deployment with its own task writer.** A foreign task writer stays the only writer of its list: it
   reads `GET /v1/open?handoff=pending` and reports what it created with `POST /v1/handoff/report` (`HandoffReport`, the
   service-only right `handoff`, `HandoffPort.report`), after which the commitment leaves that list.

- A handoff takes only a confirmed commitment with `state = open`, never directly from an extractor run. It carries `HandoffItem`
  and nothing else: no quote, no other entry. `due: none` goes out as `null`.
- ClickUp's task creation has no idempotency key, so the service writes `outbound_log` first (`handoffKey()`), asks `findByKey`
  before every attempt and only then calls `create`. A person creates the custom field once in the UI: the API cannot.
- After the handoff the foreign system is the truth for the status. `taskStatusUpdated` and `taskDueDateUpdated` arrive as
  `HandoffStatusEvent`, and the decision path sets `state`. A status missing from `status_map` changes nothing.
- **Acceptance.** A changed Notion page gives exactly one new version, and an entry whose quote went with it is then `proposed`;
  a lost webhook is caught by the reconciliation; an architecture test finds no database access in `src/connectors/**` and no
  writing HTTP call for `ingest` and `link`; a handoff whose answer was lost creates no second task on retry; a scope with a
  Notion connector and one without run in the same instance.
- **Price.** With `extract: "all"` every Notion version costs an extractor run; reconciliation uses up requests (180 a minute per connection, 600 on
  Business and Enterprise, data source queries about 3 a second, plus a limit "shared across all of the workspace's
  connections"), a webhook needs a public path with its own check (`X-Notion-Signature`,
  HMAC-SHA256 over the body), and an agent without access to the foreign system sees only what was said.

## 8. New feeders: Gmail, Proton, Notion, ClickUp

| Feeder | Way | Change detection | Source kind | Sender internal? |
|---|---|---|---|---|
| **Gmail** | Gmail API, `users.watch` on Pub/Sub, then `history.list` from `historyId` | renew `watch` at least every 7 days (Google recommends daily); a `historyId` out of range gives `404`, then a full sync from the cursor date | `mail`, Message-ID from the header | only with a checked `Authentication-Results`, else external |
| **Proton** (`src/feeders/imap/`) | IMAP over Proton Mail Bridge on `127.0.0.1:1143`, only `EXAMINE` and `BODY.PEEK`, on the machine running the Bridge | `UIDVALIDITY` and highest `UID` per folder as cursor | `mail` | external, until a recording proves the Bridge's headers |
| **Notion** | ingest connector (§7) | webhook plus reconciliation | `notion`, new | never: guests can edit pages |
| **ClickUp** | webhooks for handed-off tasks, `X-Signature` (HMAC-SHA256 over the body), daily reconciliation | `taskStatusUpdated`, `taskDueDateUpdated` | none: `HandoffStatusEvent` for the commitment | external |

- Gmail, Proton and Graph deliver the same Message-ID: one mail from two mailboxes stays one source.
- One reader per mailbox: a program that already reads one reports to Groundnote through the interface package `sources`
  provides, instead of a second reader next to it. ClickUp comments as a source: see "Gaps for the maintainers".
- **Acceptance.** Per feeder the set of tests Graph has (`docs/feeders.md` §20): first sync, lost notification, double delivery,
  deleted message, wrong scope (`unrouted`, P9); a mail arriving in Gmail and Outlook is one source.
- **Price.** Proton depends on a running machine, Gmail on a Pub/Sub topic and a daily renewal, and every feeder is one more set
  of keys (§11).

## 9. Output: proven, short, honest

| Need | MCP | HTTP | Content |
|---|---|---|---|
| answer to a question | `search_rules`, new filter `kinds` | `POST /v1/search` | bundles as before, head with the kind |
| all about X | `entity_knowledge` | `GET /v1/entities/:id/knowledge` | knowledge page (§5) |
| what happened when | `timeline` | `GET /v1/timeline?entity=&from=&to=` | sources and entries with a date, by time; events with their precision |
| what is open | `open_items` | `GET /v1/open?scope=&entity=&person=` | open and overdue commitments, open questions, due rechecks, proposals in approval |
| preparing a reply | prompt `prepare_reply` | – | starts with `search_rules` and `entity_knowledge` of the sender (P8) |

- **Origin is mandatory.** No schema in `src/contracts/output.ts` offers a statement without `EntryLine`. Foreign text stays framed (invariant 11).
- **Compact is the MCP default.** Head, line and refs; related entries once per answer, not per bundle; every answer within
  `MCP_ANSWER_MAX_CHARS` (P2). HTTP keeps the full form as its default.
- **An honest "don't know".** Every answer carries `coverage`, `not_connected` and `live`; `SearchResponse`, owned by package
  `output`, gains them too. `coverage` comes from `stages` and the relevance threshold (`memory.output`: 0.3 in conversation, 0.5
  proactive). The server instructions say: at `none`, say that nothing is on record and add nothing from your own knowledge.
- **Live hints** always carry the note that the state is fetched there (`LiveEntry.note`).
- **Acceptance.** No MCP answer exceeds the budget (test with the largest scope of the eval set); every statement of every answer
  leads to an entry; the negative eval cases give `coverage: "none"`; an agent in the practice setup answers "what did Z promise"
  and "what is open" with refs.
- **Price.** Four new tools in every MCP list, a compact form that breaks MCP clients (HTTP stays), and a threshold measured on
  52 queries that will move with more data.

## 10. Quality measured every night, with consequences

The eval set lives with the operator (outside any repository, mode 700). Beside the search set it gains four kinds: **capture**
(source → expected entries per kind), **resolution** (identifier or name → entity), **page** (entity → statements its page must
hold) and **open** (date → expected open commitments and questions). It runs every night against a copy of the scope files;
`quality_run` holds numbers only. The ids are `QUALITY_METRICS` in `src/contracts/ports.ts`; `resolution_*` means identity
matching, not the kind `resolution`. The operator confirmed the targets on 2026-11-06, with two hard limits.

| Metric | Target | Why |
|---|---|---|
| `capture_recall_commitments` | ≥ 0.90, **hard** | a lost commitment is a broken promise, the costliest error |
| `capture_recall_other` | ≥ 0.80 | a memory that loses one statement in five does not carry |
| `capture_precision` | ≥ 0.90 | not rejected, not retracted; below that approval turns into clean-up |
| `quote_rejection_rate` | ≤ 20 % | the existing warning threshold |
| `hit_at_5_conversation` | ≥ 0.85 | today's level as a floor |
| `false_alarms_proactive` | ≤ 3 of 12 | measured at threshold 0.5 |
| `superseded_in_top_5` | 0, **hard** | the core promise of the service |
| `resolution_deterministic` | 1.00 | every miss is a bug in code |
| `resolution_proposed_precision` | ≥ 0.90 | proposals that are mostly wrong get ignored (P4) |
| `person_duplicates` | ≤ 2 % of persons | the practice test found one pair in about 120 entities |
| `statements_with_ref`, `summary_sentences_with_ref` | 100 % | enforced by code |
| `auto_adoption_retract_rate` | ≤ 5 % | the measure of mode `autonomous` |

Below a target, in code and with no switch to turn it off:
1. `/v1/status` and `doctor` report the metric red, and the daily overview names it.
2. The mandatory exception `quality-gate` stops auto-adoption of that kind in that scope until a run is green again. A green run lifts it only for proposals classified after it: a proposal that once carried `quality-gate` keeps it on every re-classification (D455) and goes to a person.
3. If it concerns hit rate or false alarms, the scope's proactive hints pause.
4. A change to extractor, prompt, model, ruleset or search goes live only with a green run.
5. If it is a hard limit (`HARD_QUALITY_METRICS`), `QualityGatePort.adoptionPaused` is true: the scope falls back to approval by a
   person for every kind, the status names it, and nothing is aborted. The exception is `quality-gate`.

- **Acceptance.** A deliberately worsened extractor (fixture) turns the run red and sets `quality-gate`; a green run lifts it with
  no other step; no case of the eval set is in the repository (a test searches for its ids).
- **Price.** The eval set needs a person's judgement (about two hours for the new kinds), every night costs model calls for stage c
  and the capture cases, and small case counts swing (one case can move a scenario by 0.2 to 0.33).

## 11. Security and data economy of the new parts

- **Prompt injection at the extractor.** No tool, strict output schema, framed source text, refs only from the pack, checked
  quotes. The detector applies to every source kind. This phase adds the mandatory exceptions `volume`, `quality-gate` and `quote-support`.
- **Traits** have no restriction to business matters and no exception of their own for special categories of personal data; the
  classes and exceptions of [approval-modes.md](approval-modes.md) §5 apply as to every kind. The operator is responsible for
  personal data of third parties.
- **Model provider.** The extractor sends full text to a model provider, so `providers_allowed` now also governs capture. A
  subscription runner has other data terms than an API with zero data retention; settle them before switching a scope on.
  **Since D414 this includes the wording of mail attachments, OCR of scanned documents too** (an identity card or a
  contract in an attachment goes out like the mail text). Until the vault (sealed vault, detection at intake) exists,
  `providers_allowed` per scope is the only bound: leave `memory.extraction.provider` out of a scope whose mail carries
  such documents. A proposal quoting an attachment always goes to a person.
- **Redaction** covers identifiers, `rule_version.details`, knowledge pages, `outbound_log` and context packs (`RedactionTargets`:
  `tables()` joins the registry, `derived()` the purge). Groundnote cannot delete
  what is already in a foreign system, so the confirmation names handed-off tasks for manual removal.

| System | Right, as few as possible | Limit |
|---|---|---|
| Notion | one internal connection per scope, created by the operator in their own workspace, "read content" only; user data with address only for identity matching | only the shared roots |
| ClickUp | token with a list lock: check name, space and list before every write | a personal token sees the whole workspace |
| Gmail | `gmail.readonly` | one feeder per mailbox |
| Proton | Bridge local only, `EXAMINE` and `BODY.PEEK` | one machine |
| Graph | `Mail.Read` as an application permission, limited to the mailboxes concerned | without the limit the app reads every mailbox of the tenant |

- **Acceptance.** The injection fixtures of all source kinds (mail, chat, Notion, ClickUp comment) go to a person; a connector with more rights than
  needed turns `doctor` yellow, as far as the system can tell; after a redaction the plaintext is in no new table; a scope without
  an allowed provider starts no extractor run.
- **Price.** More exceptions with a person, and a legal question on processing company content at a model provider that an operator
  must answer before switching such a scope on.

## 12. Packages for parallel sessions

A small package 0 fixes the contracts; seven sessions then build at the same time; one package wires them up; a measurement on real
data accepts the result. The working rules for the sessions are in [memory/README.md](memory/README.md).

- **Ownership is exclusive.** A package changes only what `docs/memory/ownership.json` gives it, and `scripts/check-ownership.mjs`
  checks its branch against that map. The map decides over any list in prose. A contract change goes to package 0 as an addendum
  through the maintainers, and all branches follow.
- **Against contracts, not against each other.** The seams are the ports in `src/contracts/ports.ts`, with fakes in
  `src/contracts/fakes/` and fixtures in `test/fixtures/contracts/`. Only the integration connects real implementations. Package 5
  reaches package 1 through `EntryStatePort` and `EntryReadPort`, package 6 reaches packages 3 and 5 through `ExtractionProbe` and
  `KnowledgeReadPort`, and a source writer reaches package 3 through `SourceVersionListener`.
- **Registration files belong to the integration:** migration indexes, `src/http/app.ts`, `src/mcp/server.ts` and the rest of its
  paths in the map. Packages test their migrations and tools through `test/helpers/{migrate-with,mcp-with}.ts`.
- **Number blocks.** Scope migrations from 0012 (package 0 took 0011), ops from 0008, departures from D271, in table order and equal size. Unused numbers
  are allowed. The integration takes branches in number order before any surviving instance migrates.
- **Done per package:** green lint, typecheck, tests and ownership check, its own `docs/memory/<package>.md` with the departures of
  its block, one commit per checkable step, on `feat/memory-<package>` from `integrate/phase1` after package 0.
- **Prerequisite V** (no package of this phase): `integrate/phase1` holds feeders, redaction, agent-ux and structure-adoption (scope
  0006–0009, ops 0005–0006) and the security fixes (scope 0010, ops 0007, D241–D270), and finding P1 (rate limit in the MCP
  handshake) is fixed. R1, R2 and R3 are merged to `integrate/phase1` before any package starts, and package 0 rebases once onto
  that. As a guard: no real store opens a build without scope 0010 and ops 0007, because a file at 0011 or later without 0010 ends
  in `MigrationGapError`.

| Package (id in the map) | Goal | Scope | Ops | Departures | Needs |
|---|---|---|---|---|---|
| 0 `contracts` | Contracts as types and Zod schemas, with fixtures, ports and fakes | – | – | D271–D280 | V |
| 1 `kinds` | Store, classify, supersede, render and care for the six new kinds | 0012–0013 | 0008–0010 | D291–D300 | 0 |
| 2 `identity` | Identifiers per channel, deterministic matching, merge and split with history | 0014–0016 | 0011–0013 | D301–D310 | 0 |
| 3 `extraction` | Every source version as an idempotent job with context pack, internal or external, with cap, retry and one result | 0017–0019 | 0014–0016 | D311–D320 | 0 |
| 4 `sources` | Connector runtime `ingest` with Notion, feeders Gmail and Proton (IMAP) | 0020–0022 | 0017–0019 | D321–D330 | 0, V |
| 5 `output` | Knowledge page, timeline, open items, coverage, compact MCP form, live hints, ClickUp handoff with status feedback | 0023–0025 | 0020–0022 | D331–D340 | 0 |
| 6 `quality` | Eval format of the four new kinds, nightly run on copies, `QualityGatePort` | 0026–0028 | 0023–0025 | D341–D350 | 0 |
| 7 `integration` | Merge all packages in number order, wire them, test end to end | – | – | D351–D360 | 1–6, 9 |
| 8 `measurement` | Dry run per scope on 10 meetings, 20 mails, 10 Notion pages; eval set of the new kinds; first nightly run against §10 | – | – | D361–D370 | 7 |
| 9 `view` | Read-only pages of the approval surface: knowledge page, open items, timeline, gap report | – | – | D281–D290 | 0 |

Order: package 0; then packages 1–6 at the same time; then 7; then 8, which changes no file of this repository and has no branch.

- **Acceptance.** The ownership check is green on all seven branches; after package 7 all tests pass together, including the new
  architecture tests (connectors without a database, no foreign values, rendering only through `model-output.ts`); package 8 delivers §10.
- **The access log has no list of operations** (scope migration 0011, shipped by package 0, so package `kinds` starts at 0012). The
  `Operation` type is the list: parallel rebuilds of `search_log` with a full list would drop each other's operations silently.
- **Price.** Package 0 must get the contracts right before anyone uses them and every addendum stops seven branches, fakes can differ
  from real behaviour until the integration shows it, and the integration is a bottleneck with a lot of reading.

## Before building

Not read yet; the package that needs the answer checks it before building on it.

| Open point | Package |
|---|---|
| Registering a Pub/Sub push delivery for Gmail on a path without Access, or whether pull is enough | `sources` |
| Headers of Proton Mail Bridge (`Authentication-Results`), and the port `127.0.0.1:1143` on the machine | `sources` |
| Application access restriction in Exchange Online, for the limit on `Mail.Read` (§11) | `sources` |
| Visibility of private ClickUp spaces for workspace admins | `output` |
| HubSpot and ClickUp MCP: tool names for `liveHint` | `output` |
| Data terms of a subscription runner | `extraction` |

## Addendum of 2026-11-06: reading fields, quote support, edges

From the operator's evaluation of how Groundnote gets smarter and the decisions on it. Later work stays out of this phase and gets
its own line in `docs/roadmap.md`: an own task system, OCR for attachments, further handoff adapters.

**Reading fields.** Every entry carries `context` (one sentence, as in contextual retrieval), `questions` (how someone will ask, in
German and English) and `applies_when`. They are a mandatory output of the extractor (`Reading` in `ExtractedEntry`), `applies_when`
may be null except for `rule` and `note`, and an agent may propose without them. Stored per version as `StoredReading`, each field
with its origin (`extractor`, `person`, `deterministic`). Package 1 indexes them in search stages a and b, and they pass the same
detectors as a statement. The deterministic part of a context (entity paths, source kind, month) is built at indexing time and
never stored.

**Quote support.** `QuoteSupportPort` judges whether the quote carries the statement, never the reading fields: `supported`, `partial` or
`unsupported` with a confidence, or `not-judged`. It runs for every proposal, from an extraction or an agent, where `jev_uses` holds `support`. Package 3 builds the judge;
`ProposalPort.settle` of package 1 calls it after the commit and acts on the
verdict through `quoteSupportEffect`: nothing, the state `waiting`, or the new mandatory exception `quote-support`. Without a verdict
nothing is adopted autonomously, so attachment text, which never goes to JEV, goes to a person where the use is on. Where it is off,
a proposal whose quote or, for a resolution, `rationale_quote` stands in a mail attachment waits for `settle` as well and goes to a
person (D414). `propose` only runs
`intake()` and answers `waiting` where the use is on, so no reply and no reply time depends on a verdict (D133) and nothing leaves the
server before the secret scan. `settle` builds the window from the stored source, so a caller cannot name what is judged: a header with
sender, title and date, then the quote marked with `>> ` inside its context, two segments on each side with each segment's speaker,
or for a source without segments the two paragraphs on each side of the one that holds the quote; in a scope that trusts
a ground (`operator-self` or `two-sources`), for a quote in the mail's own text (before the first reply or forward marker,
architecture.md §17.3) only the paragraphs of the own text and no title, and for a quote outside it the whole mail's window
as in a scope without a ground, whose `supported` frees the proposal from `quote-support` but never carries a ground (D467).
The paragraphs are read as `checkQuote` reads (`readings`: without mail markers, a hyphen at a line end joined; a paragraph of
markers alone is empty) and the quote found by its linear search on its budget (`endOfMatch`). The window holds at most
`SUPPORT_WINDOW_CHARS` (4000); context gives way from the outside in, and when the quote's own segment or paragraph does not fit,
the window is the header and the quote alone. Every line carries its mark, so a `>` from a quoted mail never passes for the quote.
The paragraph way needs the whole quote in the mail text; a quote that stands whole in one attachment with wording
(`attachmentHolding`, the rule of `checkQuote`, D414) goes to a person as before. The secret scan runs over the
whole window, and a secret anywhere in it sends the quote alone. The question asks whether the quote, read in its context, proves the
statement; in practice test 3 the quote alone carried 13 of 112 real proposals, with speaker and sender 31, with the context 71. A hand
check of the 40 the context added found no wrong pick and two only partly backed. An agent
without `read` gets the quote alone judged, because retract shows whether a proposal was adopted and a verdict on hidden text would
reach it that way.

**Rule for every use of JEV.** A JEV verdict may only order or send to a person. It never confirms, deletes, excludes a source or
merges, because it reads foreign text that can push it; the worst an attacker gets is work for a person. `quoteSupportEffect` has
no other value; the single exception is the relation verdict under "Edges". A judge that was on and gave no answer (`failed`, `budget`) puts the proposal in `waiting`, written and not adopted;
package 1 retries for up to `JUDGE_RETRY_WINDOW_HOURS` (24) through `ProposalPort.settle`, which decides anew against mode, exceptions
and gates as they stand then; only after the window does a person get it. So
an empty budget neither switches the check off nor sends everything to a person.
Each use is switched per scope in `memory.scopes.<s>.jev_uses` (`support`, `relation`), off by default, and needs the scope's
`reranker` and `typesafe` in its `providers_allowed`. Attachments never go to JEV.

**Maintainer answers of 2026-11-06.** `jev_uses` is its own switch per scope beside the reranker, so widening what leaves the server
is always a separate step; the operator turns it on per scope. `partial` marks the statement only and holds a proposal, as `unsupported`
does; the decision named only `unsupported`.

**Autonomy has priority.** The aim is to adopt as much as possible without a person, and autonomy comes from the approval modes, not
from JEV. In mode `autonomous` a proposal that passes every deterministic check and quote support is adopted without a person. A
person sees reading fields collapsed and may change them but need not check them. Every package names its autonomy rate
(`AutonomyMeasure`: adopted without a person, at unchanged precision) in `docs/memory/<package>.md`, and package 8 sets the target
(`autonomy_rate`). That metric is reported and never a gate (`REPORTED_METRICS`), because a low rate that stopped auto-adoption
would keep itself low.

**Edges.** `motivated_by` (resolution to fact, event or question) and `fulfils` (source or event to commitment) join the proposable
link types. `MEMORY_LINK_ENDS` says what each link type of this phase connects, and package 2 enforces it in `link_propose` and the
structure policy. `RELATION_JUDGED_LINKS` (`corroborates`, `answers`, `motivated_by`, `fulfils`) follow the approval modes like every
link: modes `autonomous` and `classified` adopt one when the deterministic checks pass and `RelationJudgePort` agrees, mode `manual`
never does. This is the operator's decision and the one place a verdict lifts a person's check, so foreign text can trigger an adoption
here. It therefore asks a clear yes (`RELATION_MIN_CONFIDENCE`, 0.8) and applies only to links whose ends are confirmed and which pass
every deterministic check; `LinkSettlePort` checks both again at every settle, and any other link goes to a person. A link with an
end still `waiting` waits too, without a verdict, and its clock starts when that end is settled. `linkRelationEffect` lets a verdict only allow what the mode would do: a
disagreement, a weak yes, or no verdict because `relation` is off, is the exception `relation-support`; `failed` and `budget` wait as
above. Package 1 builds `RelationJudgePort`; package 2 writes the link as `proposed`, asks after the commit and decides in
`LinkSettlePort`, because intake is synchronous. A `fulfils` link is a
proposal; only the decision path changes `state`. Participation stays computed on read and is no link type.

**Ownership.** `src/search/semantic/**` and `src/search/lexical/**` belong to package 1, which indexes the fields.
`src/search/rerank/**` belongs to package 5, now that R3 is finished on `fix/rerank-ops`. Package `view` holds
the read-only HTML pages of the approval surface (knowledge page, open items, timeline, gap report); package 7 wires its navigation.
Package 4 reads PDFs with a text layer and takes scanned text from a document store; package 5 holds the coverage verdict, evidence
strength and the `why` line.

## Gaps for the maintainers

**ClickUp comments as a source.** Decision 8 of the German contract lists comments of configured lists as a source, off by default,
but no package row owns them. `clickup` is reserved as a source kind (`SOURCE_KINDS`) and nothing more exists: no feeder, no config
key, no route. It is built only after the maintainers assign it to a package.

**Gap report.** Package `view` lists a gap report, but neither contract defines it, so it has no schema or port yet. Package `view`
proposes the definition.

## Departures D271–D280

| Number | German contract | This contract | Why |
|---|---|---|---|
| D271 | Mandatory exception `special-category`; traits limited to business matters. | No such exception, no such limit. The exceptions of this phase are `volume`, `quality-gate` and, by the addendum, `quote-support`. | Operator's decision 4 of 2026-11-06. |
| D272 | Own patterns for `EntryRef`, `Day` and `Instant` in `kinds.ts`; search as `POST /v1/abruf`. | `EntryRef`, `Day` and `Instant` are the repository's schemas: no `@0`, calendar day checked, no special `offset` path. Search stays `POST /v1/search`. | One shape has one definition, and the route exists under that name. |
| D273 | `Identifier` has no display fields, although the acceptance of decision 1 names them. | `Identifier` also has `display_name` and `display_as_of`; the knowledge page also has a section `notes`; `POST /v1/handoff/report` with `HandoffReport` and the right `handoff`. | The acceptance needs fields the schema did not have, "sections per kind" left out one kind, and a foreign task writer needs a way to say what it created, or `handoff=pending` never empties. |
| D274 | One shape of `details` per kind. | Three shapes: stored, proposed, extracted. The owner fields `state`, `handoff`, `answered_by` are absent from a proposal. Extracted entries may name declared `new:<n>` handles; a new entity carries no identifiers, only a `participant` of the pack, against "new entities with type, name and identifiers". `said_at`, timestamps and the speaker come from the cited segment. `corroborates`, `answers` and `supersedes` come only from the context pack. | A proposer cannot set what it does not own, and a model cannot state what the code can prove. |
| D275 | Conditions only on fact `key`/`value` and on the rationale. | Stricter: trait `key` and `value` go together; `handed-off` needs `handoff`; `due: none` needs `due_basis: stated`; `answered` holds exactly with `answered_by`; `occurred` fits `precision`; `system` is set exactly for kind `external`; `role_address` holds only for `email`. | Each closes a state the wider shape allowed and no reader could use. |
| D276 | A runner claims a job, calls a model and delivers its result; a monthly cap in USD. | A claim gives windows with a server-rendered prompt, a lease and a JSON schema; one result per window; both runners send the same frame. A cost of `null` on a subscription did not count against the cap, the token limit holds (superseded by practice finding Q15, [practice-findings.md](practice-findings.md): it is booked at the configured or list price, `src/extraction/service.ts` `costed`, §2 above). Above `MAX_ENTRIES_HARD` (200) an output is refused, beside the exception `volume` above 30. | Long sources are cut into windows, the frame around foreign text must not depend on the runner, and a subscription has no price per call. |
| D277 | `EntryKind` is defined in `src/contracts/kinds.ts`. | `ENTRY_KINDS` is a leaf in `src/config/memory/kinds.ts`. | `domain/schemas.ts` imports `config/file.ts`, so an import the other way would be a cycle. |
| D278 | The package table lists each package's files. | Ownership adds `src/graph/ids.ts`, `src/config/feeders.ts` (package `sources`), `src/domain/proposal-schemas.ts`, `src/config/approval.ts` (`kinds`), `src/search/{compact,schemas}.ts` (`output`), `src/db/redaction-columns.ts`, `src/approval/routes.ts`, `README.de.md`, `CHANGELOG.md` (integration), `src/http/routes/handoff.ts` (`output`), `src/auth/scope-check.ts`, `src/db/ops-store.ts`, `eslint.config.js` (package 0). `entity-*.ts` is named file by file. Beyond these, the map gives each package the existing files and tests it has to change, read against the integrated tree, and `package.json` to `sources`. Tests belong by those entries, `test/memory/<package>/**` and the mirror rule. The map of the base decides, so no branch grants itself a path. | Those files must change with the packages; the glob `entity-*.ts` would have taken `entity-knowledge.ts` too. |
| D279 | `recheck_days` per kind with defaults, 180 for rules. | A rule's recheck keeps following `recheck_after_days` while `memory.kinds.rule.recheck_days` is unset; `resolution` and `event` have no setting. | A phase 1 config keeps its meaning, and time never makes those two stale. |
| D280 | A model id from the config; five results: `done`, `empty`, `skipped`, `failed`, `budget`; `GROUNDNOTE_<SYSTEM>_<SCOPE>` as secret names. | Secret names start with `GROUNDNOTE_CONNECTOR_` or `GROUNDNOTE_EXTRACTION_`. `memory.extraction.provider`, default `anthropic`, must be in `providers_allowed`, else `skipped(provider-not-allowed)`; step 2 of package 0 adds `anthropic` to the provider list of `src/config/file.ts`. `rejected_output` counts as a result beside the five. | A wider prefix would let a config send a service secret to a foreign system, `providers_allowed` can only govern a named provider, and an output refused twice has no other result. |
