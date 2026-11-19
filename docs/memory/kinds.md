# Package 1 `kinds`: the eight kinds, their proposals and their care

Contract: [docs/memory.md](../memory.md) §3, §6 and the addendum of 2026-11-06; ownership:
[ownership.json](ownership.json). This page names what the package built, where it departs from the
contract (D291–D299), what the maintainers approved beyond the map, and what is left for the integration.

## What is built

| Part | Where | Contract |
|---|---|---|
| Eight kinds in `rule_version`: `kind` widened, `details` and `reading` as checked JSON, the required fields of the six new kinds by trigger | scope migration 0012 | §3 |
| Writer and schemas: `details` in its proposed shape, entities that exist and are not archived, `trait.person` a person; a commitment and a question start `open` | `src/domain/proposals.ts`, `src/domain/kinds/details.ts`, `src/domain/proposal-schemas.ts` | §3 |
| Reading fields stored per field with their origin, and indexed in stage a (weight 2) and stage b (with source kind and month, built at indexing time) | `src/domain/kinds/reading.ts`, scope migration 0013, `src/db/fts.ts`, `src/search/lexical/**`, `src/search/semantic/text.ts` | addendum |
| Mandatory exceptions `volume` (more than 30 entries of one source, never manual), `quality-gate` and `quote-support` | `src/config/approval.ts`, `src/decision/policy/classify.ts`, `resolve.ts` | §2, §10, addendum |
| `ProposalPort`: `propose` runs `intake()` and answers `waiting` where `jev_uses` holds `support`; `settle` builds the window from the stored source, asks the judge after the commit and decides anew; `settleWaiting(scope)` retries every waiting proposal with the hours since it first waited; duplicates by source, quote and kind, looked up only after the screen of intake; for an extraction proposal also by `statementKey` against the heads of the same source, answered `duplicate` with `match: "statement"` and kept as a further `proposal_key` row (D437); then against the heads of other sources, answered `corroborated` with a code-written `source/<new> corroborates rule/<head>` link and a `proposal_key` row of the new source for the head (D452, architecture.md §17.4 V8) | `src/domain/kinds/proposal-port.ts`, `support-window.ts`, `same-statement.ts` | addendum, D133, D437, D452 |
| `RelationJudgePort` against the narrow `ask()` of the JEV client | `src/domain/kinds/relation-judge.ts` | addendum, "Edges" |
| `EntryStatePort`: state and handoff only from a proven cause (a source cause's quote must stand in the stored source; a handoff only for an open commitment), as a new confirmed version that changes only the owner fields of `details` | `src/domain/kinds/state-port.ts`, `writeEntryState` in `src/decision/decide.ts` | §3 |
| `EntryReadPort` with filters, `via`, `recheck` and `corroborated_by` | `src/domain/kinds/read-port.ts` | §3, §9 |
| `KindRenderer` per kind; a due date says whether it was stated or derived, never "overdue" | `src/domain/kinds/render.ts` | §3, §9 |
| Care: overdue computed on read, one recheck clock, answered questions closed through `EntryStatePort` | `src/care/care.ts`, `src/domain/kinds/recheck.ts` | §6 |
| Superseding only within the kind (rule and note trade places), every reader copies `details` and `reading` | `src/decision/**` | §3 |
| Redaction empties `details` and `reading`; the proposal hold tables are derived data | `src/db/redaction-columns.ts`, `src/redaction/derived.ts`, `src/domain/kinds/redaction.ts` | §3, §11 |
| Approval pages show the fields of the kind and the reading fields collapsed, each with its origin; the export carries both | `src/approval/views.ts`, `queries.ts`, `src/export/export.ts` | §3, addendum |
| Proposals on Notion pages are read like a chat day: the scan covers every block, no speaker, never internal | `src/decision/policy/classify.ts` and the readers | §8 |

**The duplicate check answers from the store**, so it runs after `screenProposal`, the part of intake that
completes the request, answers a source the caller may not see like an unknown one, and scans for secrets.
A grant without `read` therefore gets `source-unknown` for a foreign source, as from intake, and a secret in
the proposal leaves its `secret_finding` even when the quote is a duplicate.

**A person's decision ends the wait.** Every decision of a grant deletes the `proposal_wait` row of its entry,
so `isWaiting` turns false and a later `settle` answers `not-waiting`.

**Details emptied by a source tombstone** read as that tombstone's `Redacted` shape, and the renderer says
"details redacted" instead of guessing a state. No new version can follow anyway: phase 1 refuses every
proposed or confirmed version on a redacted source. Such a commitment matches no `states` filter, because
its state is no longer known.

**The recheck clock** counts from the last `confirm` or `review` decision or from the latest confirmed
`corroborates` link, whichever is younger. A state change writes a new confirmed version too, but it proves the
state and not the statement, so it does not reset the clock. A younger confirmed fact or trait on the same
subject and key with another value makes a recheck due at once. A commitment or question that is no longer
`open` asks nothing, and a commitment with a due date goes overdue instead of asking again (§3).

**A state change writes no `decision` row.** No person decided on the wording, and that table holds only grant
decisions and adoptions. `writeEntryState` refuses with `not-owner-field` any `details` that differ outside
`state`, `handoff` and `answered_by`, so the path cannot move a status, a statement, a quote or a source.

## Practice test 2: classification (ruleset r10)

Practice test 2 (`docs/practice-findings.md` on `test/praxis-2`) adopted only 13.9 % in mode A, mostly through
classification. Two of its findings lie in this package, each with a test that was red before and is green after
(`test/memory/kinds/practice-2.test.ts`):

- **Q1, `external-sensitive`** reads the proposal and the source only around the quote: the segments the quote
  touches plus one on each side (chat, Notion), the lines plus two on each side (mail), the two-minute window
  (jamie, when the quote stands in its core), always with the source's title and sender, which head every quote. Where the quote is not located,
  such as in an attachment, or stands more than once, the whole source counts as before. The quote is located
  in the stored reading forms, so no proposal normalizes the whole source again; the same search looks for a
  second place from the end of the first, in the same form and on the same budget, so a copy with other
  punctuation or in another NFKC form counts too, and a budget spent on looking counts as a second place. The injection scan and the doubts still read
  the whole source. Ruleset r12 (practice test 3, D391) narrows this: a meeting reads the segments around the
  quote too, a quote that stands more than once or only in an attachment reads the windows of its places, and
  title and sender count only for a mail.
- **Q2, `pd-phone`** reads a run as a date when every digit of it lies in a valid date or time (`12.10.2026`,
  `2026-10-14`, `01.10.2026 14:30`); any other run of eight digits counts with a phone word just before it
  (`Tel.`, `Handynummer`, `Fax`, `Hotline` …) or from a prefix on (`+`, a `0` after no digit). So
  `(089) 12.03.45`, `030.12.10.2026` and `12.10.2026 0171 1234567` are numbers with any number of separators,
  and a bare `12345678` is none. An ISO date needs a year 19xx or 20xx. The check is linear, tested on hostile
  text of up to 160k characters.

The ruleset tables changed, so the ruleset is `r10` (`r9` is taken by `fix/final`); the integration recomputes
`RULESET_SHA256` after joining both. Q3 (`encoded-payload`) lies in `src/security/injection-signals.ts`, which is
not this package's, and goes to the integration.

## Autonomy rate

`test/memory/kinds/autonomy.test.ts` runs the contract's valid proposal of each of the eight kinds through
the real port, in mode `autonomous`, on an internal authenticated mail, with quote support on:

| Verdict of the judge | Proposals | Adopted without a person | Rate |
|---|---|---|---|
| `supported` | 8 | 8 | 1.0 |
| `partial` | 8 | 0 | 0.0 |

Precision is `null`: the fixtures are invented and have no gold labels, so this measures what the
deterministic checks let through, not whether it was right. Package 8 measures precision on its corpus.

## Departures D291–D299

| Number | Contract | This package | Why |
|---|---|---|---|
| D291 | A proposal with a missing required field of its kind gives `422` (§3, acceptance). | It gives `400 validation-failed` with the issue under `details`. | The fields are checked by the request schema, like every other field; `422` stays for checks against the store (quote, secrets). |
| D292 | Reading fields carry the origin `extractor`, `person` or `deterministic`. | Reading fields an agent proposes also carry `extractor`. | `READING_ORIGINS` has no agent value, and both are model text that nobody checked. |
| D293 | `ProposalResult.ref` names the written entry. | A proposal adopted at once answers `rule/<id>@2`, not `@1`. | Version 1 is always the proposal (trigger `rule_version_transition`); the adoption writes version 2. |
| D294 | `settle` builds the window from the stored source. | It takes the newest stored version of the source. | The judge sees the text the source holds today, the same text a reader is shown; the quote's own version is not looked up again. |
| D295 | Readers that exhaust `kind` follow (§3, price). | `VersionRow.kind` in `src/search/rows.ts` stays `rule \| note`. | Widening it breaks `bundle.ts` of package `output`, which widens both together. |
| D296 | Every intake path checks the quality gate. | `classifyAfterSourceChange` (source refresh) runs without the gate and without `volume`. | It re-classifies an entry the policy already adopted after its source changed (docs/feeders.md §13.1); the gate and the volume hold new proposals, not that follow-up. |
| D297 | – | An unknown or archived entity in `details` refuses with `reference-unknown`, also for a grant without `read`. | The writer must refuse; the answer says only that an id is unknown in a scope the grant may propose to. |
| D298 | `DETAILS.commitment.state` holds `handed-off`, which needs `handoff`. | A handed-off commitment stays `open` with `handoff` set; nothing writes `handed-off`. | The read suite treats "handed off" as open with a handoff, and pending handoffs as open without one. Removing the dead value is a contract change (addenda). |
| D299 | Package 1 indexes the reading fields in stages a and b. | Stage a gets weight 2, as relations and below the statement; the month in stage b is the UTC month of `said_at`; entity names from `details` are not indexed. | The fields are unchecked paraphrase; the embedding path knows no instance zone; indexing entity names would make every entity redaction re-index the entries that name it, which needs its own decision. |

## Addenda approved by the maintainers

- **Files given to `kinds`:** `src/db/fts.ts` and `src/search/stage-a.ts` (the second needed no change).
- **Migrations:** each package appends its own migrations to `src/db/migrations/scope/index.ts` (variant A, no
  carried columns); 0012 and 0013 are registered there.
- **Lines in files of other packages:** three labels in `src/approval/policy-views.ts` and three entries in
  `src/approval/policy-queries.ts`; the rows of `details` and `reading` in `src/db/redaction-columns.ts`;
  the derived entry `proposal-hold` in `src/redaction/derived.ts`.
- **`LINK_END_EXCEPTIONS = ["end-unconfirmed"]`** in `src/config/approval.ts`, the counterpart of
  `parent-unconfirmed`, which package `identity` raises in `classifyLink` and shows.
- **Notion:** commit a60a4d0 is 900062f of `feat/memory-sources`, cherry-picked unchanged (`-x`), and the
  package depends on it; sources rewrites it no more. On it, the Notion branch in classify, the readers, the
  approval views and the model output check, with a test that an injection phrase in another block of the page
  raises `injection`.
- **Tests of other packages, adapted to the wider schema:** `test/backup/forged-copy.test.ts`,
  `test/db/scope-store.test.ts`, `test/db/migrations-0008.test.ts` and `test/db/redaction-schema.test.ts` (derived from
  `scopeMigrations`, only this package's lines); `test/arch/architecture.test.ts` (AT3: 0012 rebuilds
  `rule_version`; AT2c: the proposal port and its window; AT2: the state port, with the owner field test as the
  condition; the classify rule may import `src/contracts`).
- **Test helpers:** `test/support/canary.ts` (the canary carries a fact with `details` and `reading`, so the
  mandatory proof of the final delete covers the new columns; `seedVectors` reads the new embedding inputs),
  `test/redaction/support.ts` (marker hash) and `test/db/storage-hygiene.test.ts` (lexical rows of a file before 0013).
- **Ruleset r10:** `r8` replaced by `r10` in `test/approval/exceptions.test.ts` and `test/search/bundle-adoption.test.ts`.
- **ProposalPort suite and fake of package 0, as a handover:** "another source" is another proposer's manual source,
  and a new case checks that a blind grant naming another's manual source learns nothing of that proposal;
  `FakeProposalPort` keys a manual source by its proposer, as the store does.
- **`src/domain/quote-check.ts`, as a handover:** `locatedSpans` is `spanSearch` with `again`, read from the
  form the quote was found in (`spanIn` searches on from the first match's end; `endOfMatch` takes a start).
  `spanSearch` and `quoteSpan` keep their shape and their cost, so their callers and tests stay as they are.
  `locatedSpans` takes the probe budget as an optional argument, for the test of the budget edge.
- **Read suite of package 0, as a handover:** `entryReadPortContract` seeds confirmed entries at `@2` with a
  source title, because the store allows neither `@1` confirmed nor a mail without a title.

## Open for the integration

**Status after the integration ([integration.md](integration.md)):** integrated are the agent surfaces through
the proposal port with hold and gate (D354, without the duplicate key, D351), `settleWaiting` in the memory pass,
the relation judge and settler, the quality gate on HTTP and MCP, `handed-off` (D298), `VersionRow.kind` (D295),
ruleset r10 in approval-modes §5 (now `r11`, D358) and Q3 (D360, by decoding instead of base64 traits). Still
open: the person of a `StateCause` from the caller's grant, D299 (entity names in the index), and the
re-embedding after the deploy (an operator step).

- **Route the agent surfaces through `KindsProposalPort`.** `propose_rule` (MCP) and `POST /v1/proposals` still
  call `intake()` directly: no hold, no duplicate key, no gate. Until they do, a scope with `jev_uses: [support]`
  adopts agent proposals in modes `autonomous` and `classified` without a verdict, against "without a verdict
  nothing is adopted autonomously". The port needs the real judge of package 3 and a schedule for
  `settleWaiting`, which only the integration connects.
- Run `settleWaiting` on a schedule per scope, so a judge that never answered hands its proposals to a person
  after `JUDGE_RETRY_WINDOW_HOURS`.
- Take the person of a `StateCause` from the caller's grant, not from the argument: the port cannot know who
  calls it.

- Wire `RelationJudgePort` to the `ask()` of the JEV client of package `output`, and `LinkSettlePort` of package
  `identity` to it.
- Pass the `QualityGatePort` of package `quality` to intake on the HTTP and MCP paths; today only the proposal port
  takes it.
- Remove `handed-off` from `DETAILS.commitment.state` in `src/contracts/kinds.ts` (D298).
- Widen `VersionRow.kind` together with `bundle.ts` (D295).
- Decide on entity names in the search index and their redaction path (D299).
- After the deploy the vector indexer embeds every rule anew, because every text hash changed (0013).
- Ruleset r10: name it in `docs/approval-modes.md` §5 with its changes (Q1 window, Q2 phone), and in
  `docs/architecture.md` and `docs/abweichungen.md` where they say `r8`; recompute `RULESET_SHA256` after `r9`.
- Q3 of practice test 2: `encoded-payload` skips URL- and path-shaped runs and asks for base64 traits.

## Questions for the operator

- **An attachment quote of a blind agent.** For a caller without `read` the judge sees the quote alone, also
  when it stands in an attachment, which "attachments never go to JEV" forbids. Telling the attachment apart
  would show the blind caller, through adoption and retract, that its quote lies in an attachment. The two
  sentences of the addendum conflict; the code follows the one about blind callers.
- **A relation verdict that closes a question.** `applyAnswers` closes a question once its `answers` link is
  confirmed, also when the relation judge adopted that link. That follows "Edges", but it is the one path where
  a verdict changes a `state` without a person.
- **A proposal key held by a rejected proposal** keeps the same source, quote and kind from being proposed
  again, by any proposer. That is the idempotency of §2; a key taken by a wrong proposal is freed only by
  redaction.
- **`volume` counts every first version of a source**, ever. A Notion page extracted often may stay above 30.
