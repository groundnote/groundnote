# Groundnote — structure adoption by approval mode (slice O)

**Status: built, binding (2026-11-06).** This file extends [graph.md](graph.md) and
[approval-modes.md](approval-modes.md) the way those extend [architecture.md](architecture.md). It
replaces D83 and answers practice finding P3 ([practice-findings.md](practice-findings.md)): about 45
sources in three weeks produced about 550 single reviews of entities and links. Departures are in
[abweichungen.md](abweichungen.md) D141–D150.

## 1. Decisions

| # | Question | Decision | Rejected alternative |
|---|---|---|---|
| O1 | Who adopts? | Code only: `src/structure/policy/**`, after a deterministic classification (`s3`). No model, no tool input, no route sets it. | A model or an agent flag: it can be steered by the text it judges. |
| O2 | Where is an adoption stored? | Two new append-only tables, `structure_classification` and `structure_adoption`. The policy writes no `entity_version`, `review` or `link` row. | Rebuilding `review` and `entity_version` with a policy origin (the hint of D83): weakens the person-only CHECKs and drops other slices' triggers on those tables (D141). |
| O3 | Do modes A and B differ? | No. Both adopt unless a mandatory exception applies; sensitive classes are about rule text (D142). Mode C (`manual`) never adopts. | Treating every `person` entity as `personal-data` in B: B would keep the whole P3 load. |
| O4 | What does the status say? | `entity.status` stays what a person decided: `unconfirmed` until a person confirms. `pending: false` and `auto_adopted_at` carry the adoption (D143). | Mapping to `active`: "active" would no longer mean "a person confirmed". |
| O5 | How is an adoption taken back? | A person, as a new version or review: `revert` on an entity, `reject` on a link, from `/approval/auto`. No MCP tool (D145). | A `structure_retract` tool: not needed, the MCP surface stays an intake. |
| O6 | Large moves | A move of more than `subtree_max_nodes` entities is not applied: it becomes a `move_request`, answered with `approval_required: true`, in every mode. | Applying it and listing it (D83), or refusing it with an error. |
| O7 | Mode C | Bulk confirm per source on `/approval/structure`: every proposal of a source in one form, each with its own checkbox. | Bulk per scope: a person cannot judge 500 items as one. |

## 2. What happens to a write

Every structure write of an agent or feeder (`entity_create`, `entity_move`, `entity_update`,
`link_propose`, `POST /v1/entities`, `POST /v1/entities/:id/move`, `POST /v1/links`) goes through
`src/structure/policy/intake.ts`, in the transaction that logs the access:

1. the graph function writes as today (graph.md §4: effective at once, K6);
2. `classify` lists the mandatory exceptions (§3) for this version or link;
3. `resolve`, first match wins: an exception → `review`, basis `exception:<first>`; mode `manual` →
   `review`, basis `mode-manual`; daily limit reached → `review`, basis `daily-limit`; else `auto`,
   basis `mode-autonomous` or `mode-classified`;
4. one `structure_classification` row, and for `auto` one `structure_adoption` row;
5. waiting items are retried (§6).

An idempotent answer (`moved: false`, `updated: false`, `created: false`) writes nothing and has no
classification. The answer gains `adoption: "auto" | "review"`, `reasons: Reason[]` and
`marking: string | null` (`auto-adopted on <YYYY-MM-DD>` in `config.zone`, iff `auto`).

## 3. Mandatory exceptions (`STRUCTURE_EXCEPTIONS`, never configurable; ruleset `s3`)

| Exception | Applies to | Raised when | Outward reason |
|---|---|---|---|
| `large-subtree` | update | a rename of an entity with more than `subtree_max_nodes` entities in its subtree (a move becomes a request, §5) | `large-subtree` |
| `duplicate` | create, update | `force` overrode a similar entity; or a live entity of the same type, the entity itself excluded, scores ≥ 0.70 on a name or new alias (recall of §5 graph.md, contract constant `REVIEW_SCORE`); or, for type `person`, the tokens of one name are a subset of the other's (P10) | `duplicate` |
| `duplicate` | link | type `same_as` | `duplicate` |
| `scope-question` | create, move, update | a new top-level entity, a move to the top level or from it, or any update of a top-level entity (rename, aliases): this decides what the scope is about, which a person answers (D146, D252) | `scope-question` |
| `parent-unconfirmed` | create, move | the parent is neither `active` nor adopted, or a version of it still waits for a person (§6) | `parent-unconfirmed` |
| `earlier-pending` | move, update | an earlier version of the entity still waits for a person | `earlier-pending` |
| `reverted-before` | create, move, update, link | a person said no to the same thing. Create, update (normalized, across entities of the type, name and alias alike): a new name or alias equals one a reverted version brought in (name and aliases count apart: an alias that became the name is a new name), or any an entity a person reverted or archived ever had. Update: a reverted version of this entity removed this alias. Move: a reverted move of this entity went to this place or above it; or a person declined a request with a member in the moved subtree, to this place or above it (§5). Link: a person rejected a link between these two ends, in either direction and of any type | `reverted-before` |
| `uncertain` | link | `confidence` < 0.5, or the classification failed (fail closed; process log `structure-classify-error`, name only). A failure that cost the write its transaction ends the write (D482). | `uncertain` |
| `uncertain` | create, update | a name or new alias holds a letter outside the Latin script, any character the skeleton leaves outside ASCII, or a mark other than one everyday Latin diacritic on a letter: an allow-list, not a list of look-alikes (detector id `mixed-script` for two look-alike scripts, else `unusual-character`, D251). The page warns, nothing adopts it | `uncertain` |
| `contradiction` | link | type `contradicts` | `contradiction` |
| `injection` | all | `detectInjectionSignals` over name, aliases, reason, evidence | `review` |
| `secret` | all | the §5.2 secret scan over the same fields. Not a refusal: structure stays effective as today (D144b), it only never adopts | `review` |
| `sealed-subject` | update, link | an update that renames an entity that is the current subject of a sealed version, or a `same_as` link with such an end (architecture.md §16.4, PR 3b). Only the host raises it; no model output can name it | `review` |

Outward, `injection` and `secret` read `review`, so nothing about a detector reaches an agent
(approval-modes.md §5.5). Mode `manual` adds `mode`; the daily limit is `daily-limit`. `config.approval`
cannot name any of these: `classes.<exception>` is refused with `mandatory-exception-not-configurable`.

## 4. Schema: migration `src/db/migrations/scope/0007-structure-adoption.ts`

```sql
CREATE TABLE structure_classification (          -- append-only; several rows per target (§6), the newest counts
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL CHECK (target GLOB 'entity/*@*' OR target GLOB 'link/*'),
  ruleset TEXT NOT NULL CHECK (ruleset GLOB 's[1-9]*'),
  mode TEXT NOT NULL CHECK (mode IN ('autonomous','classified','manual')),
  exceptions TEXT NOT NULL CHECK (json_valid(exceptions) AND json_type(exceptions) = 'array'),
  detector TEXT NOT NULL CHECK (json_valid(detector) AND json_type(detector) = 'array'),  -- ids, never text
  outcome TEXT NOT NULL CHECK (outcome IN ('auto','review')),
  reasons TEXT NOT NULL CHECK (json_valid(reasons) AND json_type(reasons) = 'array'),
  basis TEXT NOT NULL,
  classified_at TEXT NOT NULL CHECK (classified_at GLOB '????-??-??T??:??:??*Z'),
  CHECK (outcome = 'review' OR (json_array_length(exceptions) = 0 AND json_array_length(reasons) = 0 AND mode <> 'manual')),
  CHECK (outcome = 'auto' OR json_array_length(reasons) >= 1));
CREATE TABLE structure_adoption (                -- append-only; at most one per target
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL UNIQUE,
  classification_id INTEGER NOT NULL UNIQUE REFERENCES structure_classification(id),
  mode TEXT NOT NULL CHECK (mode IN ('autonomous','classified')),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'policy@s[1-9]*'),
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'));
CREATE TABLE move_request (                      -- written once, decided once (trigger, as link_end_once)
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,                       -- <scope>-q<nnnn>
  entity_id TEXT NOT NULL REFERENCES entity(id),
  base_version INTEGER NOT NULL CHECK (base_version >= 1),
  from_parent TEXT REFERENCES entity(id), to_parent TEXT REFERENCES entity(id),
  subtree_size INTEGER NOT NULL CHECK (subtree_size >= 1),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  channel TEXT NOT NULL CHECK (channel IN ('mcp','api')),
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL CHECK (requested_at GLOB '????-??-??T??:??:??*Z'),
  status TEXT NOT NULL CHECK (status IN ('open','applied','declined')),
  decided_by TEXT CHECK (decided_by IS NULL OR decided_by GLOB 'person:*'),
  decided_by_identity TEXT, decided_at TEXT, decision_reason TEXT, new_version INTEGER,
  CHECK ((status = 'open') = (decided_by IS NULL)),
  CHECK ((decided_by IS NULL) = (decided_by_identity IS NULL) AND (decided_by IS NULL) = (decided_at IS NULL)),
  CHECK ((status = 'applied') = (new_version IS NOT NULL)),
  CHECK (status <> 'declined' OR length(trim(coalesce(decision_reason, ''))) > 0));
```

Guards, each a trigger that aborts:

- `structure_adoption_guard` (`BEFORE INSERT`): `auto-without-classification` unless the named
  classification has this target, outcome `auto`, the same mode and `policy@<ruleset>`;
  `auto-already-reviewed` if a `review` row names the target; `auto-target-invalid` unless the target
  is an open `proposed` link or an `entity_version` with `change` in `create`, `move`, `update`;
  `auto-link-type` for a link of type `same_as` or `contradicts`.
- `structure_classification_guard` (`BEFORE INSERT WHEN outcome = 'auto'`): `auto-scope-question` for a
  version with `change = 'create'` and `parent_id` NULL.
- append-only pairs on `structure_classification` and `structure_adoption`; `move_request` allows only
  the one update from `open` to a decision, every other column unchanged, and no delete.

**Redaction (docs/redaction.md §3.6, merged before this slice):** `move_request.reason` and
`decision_reason` are content. When `src/db/redaction-columns.ts` exists, this migration adds the
`REDACTION_COLUMNS` entry and the triggers named in that section's table.

`search_log` is not rebuilt (D149): requests use the operations `move_entity`, `list_structure` and
`review_structure`. All three tables join `EXPORTED_TABLES`. `meta.schema_version` = 7.

## 5. Move requests

`entity_move` and `POST /v1/entities/:id/move` run the checks of graph.md §4 (a cycle, depth or literal
duplicate stays a refusal). Then, if the subtree has more than `subtree_max_nodes` entities
(`approval.subtree_max_nodes`, without an `approval` block the same default of 25), nothing moves:

```jsonc
{ "moved": false, "approval_required": true, "adoption": "review", "reasons": ["large-subtree"], "marking": null,
  "request": { "id": "acme-q0001", "status": "open", "subtree_size": 40,
               "to_path": [ /* PathItem[] */ ], "approval_url": "https://…/approval/structure?scope=acme#acme-q0001" },
  "entity": { /* unchanged */ }, "previous_path": [ /* … */ ], "subtree_size": 40, "path": [ /* … */ ], "next": [ /* … */ ] }
```

HTTP 202. An entity has **at most one open request**: any large move of it answers with the open one (the answer names its
target), so a machine cannot pile up what a person must work through. On the same `base_version` the same move also answers
a declined one, with `approval_required: false`. Once the entity has changed, it may be asked again: asking
is no bypass, a person decides. A declined move is never adopted (`reverted-before`, §3), so shrinking the
subtree does not undo a no: `move_request_member` fixes the subtree when the request is made, and a declined request holds for
every move of a subtree with one of these members in it, to the target or a place below it; if the entity was already below the
target when asked (`holds_below = 0`), to the target only: a no to moving up says nothing about the tree in between. A stop on the way changes nothing.
While a request is open, such a move, to anywhere, is `large-subtree`: the split waits for the same answer. What this cannot see
stays as the threat model says: a move rebuilt from new entities.

A person decides on `/approval/structure` (and sees it on `/approval/exceptions`):
`POST /v1/move-requests/:id/decision`, approval channel, right `decide`, CSRF as for reviews, body
`{verdict: "apply" | "decline", reason?, subtree_size?}`; `decline` without a reason → `reason-missing`.
The form sends the size it showed, counted when the page was built.

- `apply`, one transaction: a decided request → 409 `already-decided`; the entity left `from_parent`, or
  `subtree_size` was sent and differs from today's → 409 `version-outdated` (the page shows a stale request
  with only `decline`); it has pending versions → 409 `entity-pending` (decide them first; a confirm or
  a rename does not make the request stale); from PR 3, in a scope under `sealed.scopes` only, it has a confirmed
  name its name or aliases differ from, or it is listed under `sealed-subject` (below §9, the listing on the
  structure page) → 409 `name-unconfirmed` (confirm the entity on its own first; the apply's `review` has `via = 'move'` in every scope and never sets a confirmed
  name, architecture.md §16.4); then the checks a revert makes for a new place (`parent-archived`, `cycle`, `depth-limit`,
  `duplicate-candidate`). It writes the next version as the agent's move (`change = 'move'`, the
  request's `channel`, `changed_by` = `requested_by`, its `reason`), the closure, and a person's
  `review` `confirm` on that version: the history says who asked and who decided. If the entity was
  `unconfirmed` and the target is `active` or adopted, a version `confirm` follows: a yes owns what it stands on (§8). Under a
  target that still waits it stays `unconfirmed`, since an active entity needs a settled parent (graph.md §12), and a confirm after the target is decided makes it active.
- `decline`: only the request row changes; nothing moved.

## 6. Daily limit and waiting items

`approval.max_auto_structure_per_day` (int 0–100 000, default 200): the `structure_adoption` rows of
today in `config.zone`. It is separate from `max_auto_per_day`, which bounds rules; one rule brings
several links. `approval.max_auto_structure_per_grant_per_day` (int 0–100 000, default 50) bounds the same rows
per grant in this scope, so one grant cannot spend the day of the others (D254). The grant of an adoption is who
wrote the item: `entity_version.changed_by`, `link.created_by`. At either limit the outcome is `review`, reason
`daily-limit`, and the first such item of a scope and day writes the process log line `structure-daily-limit`
(scope, count, `limit`: `scope` or `grant`, no grant id).

Two kinds of items wait without a person's attention being needed: basis `daily-limit`, and exceptions
exactly `["parent-unconfirmed"]`. A waiting item is **judged again before it is adopted**: the exceptions of §3 are
computed anew from the stored version or link, so what a person decided after it was written counts (`duplicate` is
not asked again: whatever came after the item carried it itself when it was written). A new exception
is a new `review` row and the item stays with the person; an item that is gone (archived, ended) gets a `review` row
with basis `target-gone`.

The cost of a write must not depend on how much waits (a write is synchronous and blocks the process, R10):

- A machine's write pays for at most 25 judgements (`JUDGEMENTS_PER_WRITE`). A judgement does not run the `duplicate`
  search. Each one takes its item out of the queue it was in, so what is left takes the next writes.
- **Children** are looked at only when their parent's state changes: the policy adopts a version of it, or a person
  confirms, reverts or applies a move on it. A parent that is then `active` or adopted with nothing waiting and a child waiting goes on the work list
  `structure_release` (derived, not exported). Writes and a person's decision take from that list, oldest first, as far as they
  have room; a child with no room stays as it is. A parent no longer clear leaves the list, and its next change puts it back.
  For a person's decision only the limit of the day bounds this: a machine cannot trigger it, and the person sees the result at once.
- **The queue** (basis `daily-limit`): every intake in modes A and B takes the oldest items, as far as the day and the write
  have room. A backfill larger than the limit drains over the following days.
- **The grant limit holds for everything that adopts**: the queue leaves out grants at their limit before it picks the oldest
  items, so they hold up no other grant, and a child released for a grant at its limit goes to the queue. The price is the
  one exception to the rule above: finding the first item walks the rows of the grants left out, about 3 ms per 1 000
  (10 000 rows of one grant: 32 ms a write, 1.4 ms with an empty queue, 2026-11-06). It grows with what one grant queued (D254).

Measured: a write with 0, 500 and 2 000 children waiting elsewhere costs 1.1, 2.0 and 3.0 ms; a write that judges 25 about
20–45 ms (2026-11-06, machine under load). The earlier scan cost 2.9 s at 1 000.

Mode `manual` adopts nothing; a person's decision is only noted in `structure_release`, so the children get their turn if the
scope changes back. Every other exception stays with the person.

## 7. Marking and reads

| Where | What |
|---|---|
| `EntityOut` | `auto_adopted_at: Instant \| null`: the newest adoption still open, what the current state stands on. `pending` is false for an adopted version. `status` stays `unconfirmed` for an adopted create (D143) |
| `LinkOut` | `auto_adopted_at: Instant \| null`; `status: "confirmed"` while adopted and no person rejected it, so it counts in bundles (G5) |
| bundle | an entry or head entity reached over an adopted link has `auto_adopted: true`; compact groups list them in `auto_adopted_refs` |
| version history | `VersionOut.auto_adopted: boolean` |
| `GET /approval/auto` | a second list, "Adopted structure", since the same day: path or both link ends, mode, basis, state (`auto` · `person-confirmed` · `reverted` · `rejected`) and, while `auto`, the form to take it back; no `confirm` form (§8) |
| `GET /approval/structure` | waiting reasons per item; requests first; bulk confirm per source (§9) |
| `GET /approval/exceptions` | open move requests in the `large-subtree` section, with the older pending large moves |
| `GET /approval` | "exceptions" counts open requests; next to "auto-adopted today" (rules) the count of structure |

The answer never says which pattern fired. Server instructions (graph.md §9.1) and tool descriptions
say: adopted structure is marked, say "auto-adopted"; a request waits for a person.

## 8. Taking an adoption back

`POST /v1/reviews` (person, CSRF) accepts an adopted version or link while no person reviewed it:

- `link/<id>`, `reject`: a `review` row; the link stays in the history and never counts. `confirm`
  makes it person-confirmed.
- `entity/<id>@<v>`, `revert`, with no pending version: `<v>` an adopted version takes back it and every version adopted
  after it, as one new version (`change = 'revert'`, channel `approval`): state before `<v>`; a create is
  archived (409 `has-children` while live children remain). `<current>` that is not adopted itself (after an earlier
  revert) takes back the newest adopted version. So an adoption followed by another stays reachable, and a revert leaves
  older adoptions open. Any other old version → 409 `version-outdated`.
- With a pending version the revert acts on the pending versions, as graph.md §12 says, and older adoptions stay open.
- A person's confirm owns what it stands on: adoptions older than a version a person confirmed (also an applied move) are no
  longer open, so a take-back never overwrites a yes (→ 409 `version-outdated`, `Archive` remains). The review form and the
  request say so before the yes, with the number of adoptions it takes over.
- `/approval/auto` shows each adopted entity version with its number and change, and the form that works: `revert` on that
  version, saying how many later adoptions go with it; with something pending, or once a person's yes owns it, `Archive` on the
  live entity; never a `confirm` form. The state comes from the row of `review` or from the entity's archive: `person-confirmed`, `reverted`, `rejected`,
  `archived`, `auto`.
- `entity/<id>@<current>`, `confirm`, with no pending version: `review` rows on the adopted versions and,
  if `unconfirmed`, the version `confirm`, `active`. This also works after a revert while earlier adoptions are open.
  From PR 3 this `confirm` writes `via = 'single'` and sets the confirmed name (architecture.md §16.4), so every page
  that offers it shows the name, the aliases and the `changed_by` of each version it confirms. In a scope under
  `sealed.scopes` only, it is accepted also when nothing is pending or the current version has a `confirm` with `via`
  `bulk`, `move` or null (from before PR 3): it then writes one `single` row on the current version and changes no
  status. Every other second review of the same target is 409 `already-decided`.

While a machine keeps writing, each write can answer a person's step (a new pending version, a new child): the person then
revokes the grant, which is the answer to a machine working against them (threat model).

A retraction does not refill the daily limit. The same change proposed again is `reverted-before`.

## 9. Bulk confirm in mode C

`/approval/structure` shows a section per source, oldest first, with a `<form>` of one checkbox per
waiting item (no client JavaScript, D34). A link belongs to the source it names, or the source of the
rule it names. An entity belongs to the source its `evidence` names, else to the source of its earliest
link. Everything else is grouped under "No source named". An item is **not** preselected when it has an
exception other than `parent-unconfirmed` (it shows its reason, the form is the look), unusual characters in a name,
an injection signal or a similar entity, or when its parent is neither settled nor preselected
in this or an earlier form, or, in a scope under `sealed.scopes`, when it would be refused with `name-unconfirmed`
(below); so the forms as shown, sent from the top, are never refused. An entity listed under sealed subjects has a
disabled box and the link "Confirm its name above first"; one whose name differs from its confirmed name says
"Confirm its name on its own first". When the subjects of sealed entries cannot be read, no entity is preselected,
each says "Not preselected: sealed subjects could not be read", and the page says so (fail-closed, architecture.md
§16.13 3c). `scope-question` is never
preselected (D253): what a scope is about is answered one by one, and what is below a new top-level entity follows
once it is confirmed. The single forms below stay.

**Names of sealed subjects** (architecture.md §16.4, §16.13 3c). In a scope under `sealed.scopes` the page lists,
above the move requests, every entity listed under `sealed-subject`: it is the current subject of a sealed version
and has no confirmed name, or its name or aliases differ from the confirmed ones, or a current label differs from
the confirmed name. Archived and redacted entities are not listed. The listing is computed on read from the subject
rows, `entity_version` and `review`, and shows the name now, the aliases, the confirmed name (or none), who gave the
name and when (`changed_by`, `changed_at`), the sealed entries by kind and ref, never a value, and the forms `confirm`
("Confirm this name", `POST /v1/reviews` on the current version, approval channel, `decide`, CSRF) and, where a
pending or adopted version can be taken back, `revert`. Letters that look alike read the same (homoglyphs), so a
block "Check this name" names, for the confirmed name, a differing label and every differing alias, the letter that
differs, its script and its code point ("letter 1 is Cyrillic А (U+0410), the confirmed name has Latin A (U+0041)"),
and "Name now" and "Also called" mark the differing letters. Names, aliases and labels stand in `<bdi>`. The intro of the page and the
section on `GET /approval` count the names that wait. Outside `sealed.scopes` nothing of this reads a sealed table.

`POST /v1/reviews/bulk`, approval channel, right `decide`, CSRF as for reviews, form fields `target`
(repeated) and `csrf`, or JSON `{targets: string[]}` with the `csrf` header. 1–500 targets of one scope,
else 400 `validation-failed`. Only `confirm`. From PR 3 each row has `via = 'bulk'`, which never sets a
confirmed name, and in a scope under `sealed.scopes` an item whose entity has a confirmed name its name or aliases
differ from, or which is listed under `sealed-subject`, is refused with 409 `name-unconfirmed` (architecture.md §16.4). One transaction, parents first; any refusal rolls all back
and is answered as `POST /v1/reviews` answers it (`current` names the item). One `search_log` row
`review_structure`; it counts once against `decisions_per_minute` (D148). A form is answered by a
redirect to `/approval/structure?scope=…&done=bulk&n=<count>`.

## 10. Module cut and architecture tests

| Path | Owns | May import |
|---|---|---|
| `src/structure/policy/classify.ts` | §3, reads only | config, db, graph (read, resolve, normalize, ids), security (injection), `decision/policy/secrets.ts` |
| `src/structure/policy/adopt.ts` | `structure_classification`, `structure_adoption`, §6 | classify, config, db, domain/time, graph (read), log |
| `src/structure/policy/intake.ts` | §2, the only caller of `createEntity`, `moveEntity`, `updateEntity`, `proposeLink` | the above, graph (entities, links) |
| `src/structure/policy/requests.ts` | `INSERT INTO move_request` | db, graph (ids, read) |
| `src/structure/move-requests.ts`, `bulk.ts`, `review.ts` | the person path | as today, plus `policy/adopt.ts` |

- **AT1** the import closure of `src/mcp/**` holds `src/structure/policy/**` and no other file of
  `src/structure/**`.
- **AT1c** the closure of `src/structure/policy/**` holds no file of `src/structure/**` outside it, of
  `src/decision/**` outside `src/decision/policy/secrets.ts` and `ruleset.ts`, of `src/approval/**`,
  `src/http/**`, `src/mcp/**`.
- **AT2b** `src/structure/**` outside `policy/` is imported only by `src/http/routes/structure.ts` and
  `src/approval/**`. **AT2e** `src/structure/policy/**` is imported from outside only by
  `src/mcp/tools/entity-write.ts`, `src/mcp/tools/link-tools.ts`, `src/http/routes/entities.ts`,
  `src/http/routes/links.ts`, `src/http/routes/structure.ts`, `src/approval/**` and the person path of
  `src/structure/**`. **AT2f** the named imports `createEntity`, `moveEntity`, `updateEntity`,
  `proposeLink` occur only in `src/structure/policy/intake.ts`.
- **AT3** `structure_classification`, `structure_adoption` are written only in
  `src/structure/policy/adopt.ts`; `move_request` and `move_request_member` only in `policy/requests.ts` (`INSERT`) and
  `src/structure/move-requests.ts` (`UPDATE`).
- **AT6b** `src/structure/policy/**` contains no `INSERT INTO entity_version`, `review` or `link`.
- **AT8** no MCP tool or prompt name and no tool input schema key names `adopt`, `adoption` or `mode`.

## 11. Measurement

`pnpm eval:structure` (`eval/structure/run.ts`, generator `eval/structure/load.ts`, asserted by
`test/structure/practice-load.test.ts`) rebuilds the practice load synthetically: 45 sources, 120
entities, 430 links, through the same intake on a real scope file, once spread over 21 days and once as a
backfill on one day. The exception rates in the generator are assumptions, stated in the file; the
practice test did not record them, so these numbers show the mechanism, not a forecast.

## 12. Result (synthetic load, 2026-11-06)

| Mode | Load | Waiting right after the load | Single decisions in total | With bulk confirm |
|---|---|---|---|---|
| Before this slice | 550 items | 550 | 550 | not available |
| A `autonomous` | spread over 21 days | 141 (120 entities, 21 links) | **29**, over 4 days | |
| B `classified` | spread over 21 days | 141 (120 entities, 21 links) | **29**, over 4 days | |
| C `manual` | spread over 21 days | 550 | 550 | **45** forms (one per source); 141 items not preselected, to look at one by one |
| A, B | backfill on one day, one grant | 458, 416, 374, 332, 290, 248, 206, 164, 141 after the following days: the limit of 50 a grant holds the rest back | **29**, over 4 days | |

Why 141 become 29: 112 of the 141 wait only for their parent. The three new top-level entities are
`scope-question`; a person confirms them, and the policy releases everything below (§6). The 29 are the 3
top-level entities, 8 duplicates, 14 unsure links, 3 contradictions and 1 injection text.

In the backfill rows, each following day has eight ordinary writes, so 42 leave the queue a day. A and B give the same numbers by design (D142). Sending the 45 forms as shown confirms 409 items, refuses
none and leaves the 141: the flagged items and what waits below the three top-level entities, which the next page preselects once a person confirmed those. For C the backfill adds only the 24 writes of those days (574 waiting,
46 forms, 433 confirmed). The 29 count decisions of a person; what a confirm releases over the limit of a grant follows on later days without one (load generator, one grant, defaults).
