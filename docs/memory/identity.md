# Package 2 `identity`

Identifiers per channel, deterministic matching, merge and split with history (docs/memory.md §4, "Edges").
Branch `feat/memory-identity`, scope migration 0014, departures D301–D310.

## What it builds

| Part | Where |
|---|---|
| Identifiers, merges, splits, `ensure` memory, held judged links | scope migration `0014-identity.ts`: `entity_identifier`, `entity_merge`, `entity_split`, `identity_ensure`, `relation_hold` |
| `IdentityPort` (stages identifier → domain → name → none, `ensure` idempotent) | `src/identity/service.ts`, `store.ts`, `current.ts` |
| Merge, batch merge (all or none), split, history | `src/structure/merge.ts` |
| `LinkSettlePort`: judged links are held at intake, judged after the commit and settled anew | `src/structure/policy/relation.ts`, `intake.ts`, `adopt.ts` |
| `end-unconfirmed`: a link waits until both ends stand | `src/structure/policy/classify.ts`, `adopt.ts`, `pending.ts` |
| Ends of the memory links (`MEMORY_LINK_ENDS`), look-alike speakers stay proposed, source kind `notion` | `src/graph/links.ts` |
| Identifiers and `merged_into` on `entity_path` and `GET /v1/entities/:id` | `src/graph/read.ts` |
| Approval page "Same entity": candidates, batch merge, split, history | `src/approval/identity.ts` (`/approval/identity`) |

## Departures

- **D301 Merge record beside an archive version.** The contract writes `merged_into` into a new version of
  the given-up entity. Here the merge writes an `archive` version and an append-only `entity_merge` row that
  names `from`, `into`, both versions and exactly what moved; `currentEntity` follows open merges (and the
  older confirmed `same_as`). Why: `entity_version` has no column for it, and a merge needs its own record
  anyway so a split can read it backwards; a second place for the same fact would drift. 0014 only replaces
  the version trigger so a split's `revert` may revive an archived entity. A merge is refused while the
  given-up entity has live children, and the standing of every moved link (review, adoption, else its latest
  classification) is copied, never raised. When the target already holds the same link with another decision, the
  merge is refused (`link-conflict`) so a person decides that link first; one of the two would be lost otherwise.
- **D302 A name twin is created and flagged.** `ensure` with the name of an existing entity of the same type
  creates a new entity and classifies it `duplicate`, instead of refusing. It goes through `intakeCreate` with
  the option `twins`, which only the identity service passes. Why: a name alone never links (§4), and refusing
  would block intake; the twin goes to a person as a merge candidate. For the same reason a repeated `ensure`
  found by its name key alone answers the same entity but attaches no new identifier to it, and an archived
  holder no merge leads on from answers `pending`.
- **D303 What came after the merge stays with the target.** The contract lets code assign later additions over
  deterministic identifiers on split. Here they stay with the target and are listed in
  `SplitRecord.undecided` for a person. Why: after a merge both entities' identifiers sat on one entity, so a
  later sighting cannot be told apart by code without guessing.
- **D304 A conflict proposes nothing.** Two deterministic identifiers of one sighting set held by two
  entities answer `conflict` with both refs; no `same_as` link is proposed. Why: a merge is a person's
  decision, and the approval page already shows them as candidates when one is new.
- **D305 No free text in versions.** The archive and revert versions carry `merged into <id> (<merge>)` and
  `split from <id> (<split>)`; the person's reason stays in `entity_merge.reason`/`entity_split.reason`, which
  redaction marks. Why: a version is copied and read widely, a reason may quote erased content.
- **D306 `relation_hold` with its own clock.** A judged link is held in `relation_hold`; `clock_from` starts
  anew while an end still waits for its own verdict, so `linkRelationEffect` measures only the link's own
  wait. Without a verdict (use switched off, redacted end, no text) a person gets it (`relation-support`).
- **D307 Persons without an organisation sit at the top level.** Stage none for a person whose domain names
  no organisation creates the person at the top level, which the structure policy then asks about
  (`scope-question`). Why: guessing an organisation from a freemail address would file it wrong.
- **D308 Merge and split under `/approval/identity`, not under `/v1`.** The `api` channel cannot hold
  `decide`, and `STRUCTURE_PATH` belongs to another package. Everything under `/approval/` is the approval
  channel (persons only), and the routes check `decide`, the CSRF token and the origin themselves. They are
  registered beside the structure routes; the link in the approval navigation is left to `integration`.
- **D309 Links wait for their ends.** `end-unconfirmed` holds a link whose end is proposed, waiting or an
  unconfirmed entity; bulk forms tick it only with its ends. The practice load
  (`eval/structure/load.ts`) therefore decides links after their ends: people decide 29 of 550 items before and
  after (94.7 % without a person), but release takes 14 decision days instead of 4, because of the daily limit
  per grant. A confirmed rule releases the links that waited only for it (`releaseLinksAt`, called by `decide`,
  whose context now must name the structure policy); a rejected one releases nothing. A judged link released this
  way is held for its verdict, never adopted without one.
- **D310 Identifiers on the path, not in `EntityOut`.** `identifiers` and `merged_into` are added to the
  `entity_path` answer only, so every other answer that embeds `EntityOut` keeps its shape. A redacted
  identifier is left out.

## Handovers (agreed with the coordinator)

- `src/approval/structure-views.ts` (reason text), `src/db/migrations/scope/index.ts` (m0014),
  `src/db/redaction-columns.ts`, `src/redaction/derived.ts`, `test/db/redaction-schema.test.ts`,
  `test/support/canary.ts` (three seed lines), `eval/structure/load.ts` (links after their ends).
- `test/fixtures/contracts/conformance.ts`: merge case as `toMatchObject` plus `MergeRecord.parse`, and `moved`
  names the identifier that really moved.
- `test/arch/architecture.test.ts`: `src/identity/service.ts` and `src/decision/decide.ts` in the AT2e list.
- `test/support/redaction.ts` (seeds of the five 0014 tables) and `test/db/redaction-triggers.test.ts` (P1
  allows ending an identifier once and an open hold's clock and settle; a second end or settle is refused).
- `src/export/export.ts`: `entity_identifier`, `entity_merge`, `entity_split` exported; `identity_ensure`,
  `relation_hold` not.
- `test/e2e/structure-adoption.test.ts`: mode C numbers (a link with an unconfirmed end is not preselected).
- `src/decision/decide.ts` (one call of `releaseLinksAt`, `structure` required in `DecideContext`) and
  `src/http/routes/decision.ts` (passes it). The other callers pass it too: `test/approval/source-events.test.ts`,
  `test/decision/decide-readopt.test.ts`, `test/decision/policy/{refresh-fixture.ts,retract.test.ts,source-refresh.test.ts}`,
  `test/mcp/framing.test.ts`, `test/search/bundle-adoption.test.ts`.

## Open, outside this package

**Status after the integration ([integration.md](integration.md)):** adoptions without a person release
waiting links (D352), `askHeld` runs in the memory pass, `model-output.ts` knows the four reasons, and
`end-unconfirmed` is the refusal of a link confirmed ahead of its end (D356). The split test and the version
pins stay as described.

- A rule the decision policy adopts on its own (`src/decision/policy/adopt.ts`, `source-refresh.ts`, later
  `ProposalPort.settle`) releases no waiting link yet: only `decide` calls `releaseLinksAt`. The same one call
  belongs after each of them.
- `askHeld` has no caller in `src`: until `integration` runs it after each commit, every judged link in a
  non-manual mode stays on `relation-pending` for a person.
- A `same_as` between the two does not come back on split (it is the merge proposal itself); the split test
  compares links, verdicts and identifiers, not bundles and knowledge pages, which do not exist yet.

- `src/security/model-output.ts` (`kinds`): the `reasons` pattern does not know `end-unconfirmed`,
  `relation-pending`, `relation-support`, `quality-gate`.
- A refusal code for confirming a link whose end is unconfirmed needs `src/structure/request.ts`.
- Version pins turn red with 0014 as expected and are left alone: `test/backup/forged-copy.test.ts`,
  `test/db/scope-store.test.ts`, `test/db/migrations-0008.test.ts`.
