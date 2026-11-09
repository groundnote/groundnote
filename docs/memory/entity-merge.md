# Follow-up `entity-merge`: merge proposals, reads across merges, topic over speaker

Follow-up after the integration for practice finding Q13 ([practice-findings.md](../practice-findings.md)), on top of
[identity.md](identity.md). Branch `feat/entity-merge`, scope migration 0029, departures D381–D390.

## Why

Practice test 3: one scope, 364 entities, all `unconfirmed`. One person 28 times under one type, a company 7 times under
`partner` and `organisation` with case and alias variants, a system 10 times; `entity_merge` empty. Twins come from
extraction: only speakers arrive as PARTICIPANTS, every other entity is declared anew in `new_entities`, and `ensure`
keeps a name twin on purpose (D302). The page offered pairs only for pending entities of one type, so nobody merged.
Three gaps made a merge pay off less than it should, or not be undone:

- **The target's page lost the given-up entity's statements.** Entries name entities almost only in `details`
  (`subject`, `debtor`, `asked_of`, `participants` …). A merge moves links and leaves `details` as written
  (append-only), but `entityHit` compared the stored refs with the target's subtree. That broke §4 ("Refs to the
  given-up entity keep resolving"). `open` with `person` compared roles raw, and the search filter `entity` read links
  only, never `details`, merged or not.
- **A merge of name twins could not be split.** The split checks the old place for a literal duplicate, and the target
  is exactly that: `duplicate-candidate`, always.
- **Statements landed on the speaker.** The prompt said what an entity field may hold, not what it is for; with
  `subject` required, the model took the speaker. About 9 of 190 confirmed facts named the speaker as subject while
  they were about a system or topic.

## What it builds

| Part | Where |
|---|---|
| Merge clusters, computed on read | `src/identity/candidates.ts` `mergeCandidates(db)` |
| "Not one" | scope migration `0029-merge-dismissal.ts` `entity_merge_dismissal`; writer `dismissCluster` in `src/structure/merge.ts` |
| Merge across types on request | `MergeRequest.acrossTypes` in `src/structure/merge.ts` |
| Clusters with evidence, target choice, "not one" | `src/approval/identity.ts`: `POST /approval/identity/cluster` (`into`, `member`…, `reason`, `across_types=yes`), `POST /approval/identity/dismiss` (`into`, `member`…) |
| Refs read through open merges | `currentResolver(db)` in `src/identity/current.ts`; `entityHit` in `src/domain/kinds/read-port.ts`; `open` in `src/knowledge/service.ts` (through `IdentityPort.currentOf`); the `entity` filter in `src/search/search.ts` |
| Split of name twins | `checkNewPlace(…, alongside)` in `src/structure/review.ts`, called by `splitEntity` with the target |
| Entity fields name the topic | `SYSTEM` in `src/extraction/prompt.ts`, `DETAILS_GUIDE` in `src/extraction/api-form.ts` |

## Departures

- **D381 Proposals are computed on read; only "not one" is stored.** §6 asks for a proposal with its reason. Here
  `mergeCandidates` builds the clusters on each view from `entity_current`, `entity_identifier`, the current entries and
  open links; nothing is stored for a proposal. A person's "they are not one" is an append-only row of
  `entity_merge_dismissal`: `id` `<scope>-d0001`, `members` (2 to 51 distinct ids, each in `entity` of this file), the
  decider and the time. No free text: "not one" needs no reason, so the table holds ids only and stays outside the
  redaction registry (classified with ids and enums). It is exported. Why: a stored proposal goes stale with every new
  twin, rename or merge and needs its own lifecycle; the dismissal is the only fact a person adds.
- **D382 Clusters from strong signals, target preselected.** An edge joins two live, unredacted entities when
  - `name`: `normalize(name)` is equal (`src/graph/normalize.ts`, the key `entity_resolve` uses) under the same parent,
    and their legal forms do not contradict: `Acme` and `Acme GmbH` join, `Acme GmbH` and `Acme AG` do not, they are two
    legal persons (maintainers, 2026-11-08). A name without a legal form still joins both; such a cluster names its
    `legalForms`, and the form ticks nothing;
  - `alias`: a normalised alias of one equals the normalised name or an alias of the other, under the same parent;
  - `identifier`: two non-persons share a web domain, as a `domain` or as the domain of a role address, never a freemail
    domain (as `ensure` treats them).

  No edge between a `person` and a non-person, none inside a dismissed set, none between the two ends of a split
  (D384). Clusters are the connected components, so 28 twins are one proposal, not 27. Each member of a group joins only the
  nearest member before and after it that it may be one with (an alias group with one member per name, persons and
  non-persons apart), so a page view stays linear in a group's size (security review: a group filled with one name and
  one alias must not cost its square; a test bounds the work). Dismissed pairs can therefore leave two proposals where
  the full graph would give one (`A`, `B`, `C`, `D` with `A–C`, `B–C`, `B–D` dismissed); nothing is lost, the person
  sees two. `active` entities count as well
  as `unconfirmed` ones. Preselected target: one with children first (a merge refuses to give it up), `active` before `unconfirmed`, then the most statements, then the oldest;
  the person may keep any member. Each member shows its signal, path, type, status, number of statements and up to
  three of them, refs to merged entities counted for their target. Members are ticked unless the cluster holds a dismissed pair or the member has children (a batch is
  all or none). More than 51 members are offered 51 at a time. Weaker matches (typo, initials, similar) stay the pair
  hints of pending entities, without the entities a cluster already offers. Why: equal keys are what twins of D302 look
  like; a weak match in a component would chain unrelated names, and a name under another parent is often another
  thing (two departments "Sales").
- **D383 Merge across types on request; the target's type wins.** D301 refuses `type-mismatch`. With `acrossTypes`
  (the form's box "They are one although their types differ", never ticked in advance) the merge goes ahead and the
  target keeps its type, so keeping a member chooses the type. `person` with a non-person stays refused: `trait.person`
  must be a person (§3). The given-up entity's type is never rewritten; its archive version keeps it, and a split
  revives it with its own type.
- **D384 A split counts as "not one".** The pair of a split merge is read as dismissed, without another write.
- **D385 Entity fields name what the statement is about.** A subject field (`fact.subject`, `resolution.subjects`,
  `trait.person`) names who or what the statement is about; a role field (`debtor`, `creditor`, `asked_by`,
  `asked_of`, `decided_by`) who holds the role. A participant only when the statement is about them or they hold the
  role, never the speaker only for saying it; a system, product, company, project or topic that is no participant is
  declared in `new_entities`. Why: the schema already allows `new:<n>`; only the instruction was missing. A code check
  "subject = speaker → refuse" would refuse true statements about oneself. More declared topics mean more twins, which
  D382 offers for merging.
- **D386 A split may restore a name twin beside the twins it stood with.** `checkNewPlace` takes `alongside`, entities
  that may keep the same name at the place; the split passes every entity that existed when the merge was decided, so
  each merge of a cluster of 28 twins can be split. A twin made after the merge still refuses the split. Why: they
  stood side by side before the merge (D302), so restoring that is the undo, not a new duplicate.

## Conformance fix (no departure)

`currentResolver(db)` maps `entity/<id>` to what it stands for now (open merges, then the legacy `same_as`), memoised.
`entityHit` maps every named ref (`details` and links) through it before the subtree lookup; the search filter maps the
asked entity and the entry's refs, and reads `details` as well as links; `open` resolves `debtor`, `creditor`,
`asked_by` and `asked_of` through `IdentityPort.currentOf` before comparing with `person`. Stored `details` stay as
written; a split ends the mapping by itself (`openMergeOf` counts only merges no split reversed).

## Never across scopes

One file per scope, and `mergeCandidates` reads one. Ids carry their scope; the cluster and dismiss routes refuse ids of
two scopes with 400 before any write, and 0029 refuses a member that is not in `entity` of the file and an id not of its
scope.

## Tests (each red without its change)

| Requirement | Test |
|---|---|
| Target's page lists an entry whose `details` name the given-up id; after the split the two pages are as before | `test/domain/kinds/read-port-merge.test.ts` |
| `open {person}` finds a commitment and a question held by the given-up id | `test/knowledge/service.test.ts` |
| The search `entity` filter finds an entry by `details`, before and after a merge, also asked by the given-up id | `test/search/graph-bundle.test.ts` |
| 28 twins are one cluster; case and alias variants under two types are one; target order (children first, statements through merges); person and company, two parents, two legal forms do not join, a plain name joining two is flagged; a shared domain joins, a freemail one does not; dismissed and split pairs are not offered; one scope only | `test/identity/candidates.test.ts` |
| Across types refused without the choice, merged with it, target keeps its type, split restores the other; person with company refused; every merge of a three-twin cluster splits, a later twin refuses; dismissal bounds and append-only triggers | `test/structure/merge.test.ts` |
| Cluster and dismiss routes: evidence on the page, across types only with the box, "not one" takes the cluster off, CSRF, origin, `decide`, two scopes | `test/memory/identity/approval.test.ts` |
| Prompt: frame and details guide carry the topic rule (pins the instruction, not the model) | `test/extraction/prompt.test.ts` |

## Measuring `page_recall`

On a copy of the practice data (never the live files): merge every proposed cluster through `mergeBatch`, as the
cluster route does, then read the knowledge page of each expected entity again and count the expected statements its
lines now carry, with the judgements of the baseline. Result: see Q13 in [practice-findings.md](../practice-findings.md).

## Migrations

0029 skips 0025–0028, which belong to the blocks of `output` and `quality` (no branch uses them). `migrate.ts` refuses
a version below the highest applied one, so the next scope migration is 0030 or later.

## Open

- Fewer twins at the source: give extraction the existing entities whose names occur in the source. That changes
  `ContextPack` (`src/contracts/`) and touches "a name alone never links" (§4), so it is a decision of its own.
- The new routes, like merge and split before them, are not under `decisions_per_minute`; only persons with `decide`
  reach them. The page view logs no refs, although it now shows entity names and rule refs (security review).
- A dismissal cannot be withdrawn; the pair route `POST /approval/identity/merge` still merges a dismissed pair a person
  names by hand.
- The share of facts with the speaker as subject is measured only after a new extraction run on the practice copy.
