# Same statement from another source becomes a corroboration, not a new proposal (built as V8, D452)

Status: built as E-008 V8 on 2026-11-19 (D452, architecture.md §17.4 "As built (V8)"), with the answers to the open questions there. The text below is the proposal as it was; the
decision record is D452. Basis of the proposal: `origin/main` at 14b8d21 (2026-11-09).

Goal: a statement that a later source repeats word for word becomes a `corroborates` link to the entry that
already holds it, instead of a second proposal for the person to read. The count of sources behind an entry then
tells how well it is backed, and the approval queue shrinks by the pure repeats.

## Measurement (numbers only, no content)

- 24 mails of the practice scope (UG): **0** multiple evidences.
- Samples of the backfill, 72 proposals: **at most 7** multiple evidences, all of kind `fact`. This is an upper
  bound, because the detail fields were missing from the sample and the comparison had to rest on the
  statement alone.
- Saving of model cost: **none**. The model call happens before the proposal exists, so a link instead of a new
  entry saves no extraction call. That is why the topic is deferred as quality, not pursued as a cost lever.

## Current state: why recurring mails slip through

- No `sameStatement` exists in the code. The finding comes from the practice measurement script (exact
  comparison of `kind|normalised statement`), not from a built rule.
- The only hard barrier is `proposal_key` = (source, quote hash, kind): `src/domain/kinds/proposal-port.ts:242`,
  lookup `:247`, answer `duplicate` `:252-254`. Every monthly mail is its own source, so the key never matches.
- `duplicateCandidates` (`src/search/duplicates.ts:48-76`) is a stage-a lexical search and decides nothing about
  creating:
  - in the pack it searches with the whole window text and `keywords: []` (`src/memory/runtime.ts:240-243`,
    `src/extraction/pack.ts:116-117`); with 20 places (`MAX_CANDIDATES`) the entry of the previous month can
    rank out;
  - in `classify.ts:706-708` it only yields the classification `contra-duplicate` (coverage >= 0.8,
    `ruleset.ts:25`), which sends the proposal to the person but still creates it.
- If the model sets `corroborates`, `prepareProposal` passes it on (`src/extraction/proposals.ts:98`), but
  `inputOf` in the port drops all four link fields (`proposal-port.ts:49-70`), although the contract
  `src/contracts/ports.ts:35-39` says "Links created together with the proposal". A new entry is always created,
  never a link.
- Target contract `docs/memory.md:182`: "same statement from another source → link `corroborates` as a proposal
  … a person confirms the links as a batch". Readers already count only `to_ref` (`read-port.ts:185`,
  `recheck.ts:54`, `search/bundle.ts:103`); tests already create `source/… corroborates rule/…`
  (`test/care/care.test.ts:110`).

## Rule "same statement" (deterministic, quality first)

Normalisation of the wording: NFKC, lower case (`de`), collapse whitespace, unify typographic quotes and
dashes, drop trailing punctuation. **Not**: stemming, stop words, masking of numbers or dates. Amounts, dates,
invoice and customer numbers stay part of the key: any difference is a new statement.

| Kind | Key (all equal, otherwise a new entry) | Head only if |
|---|---|---|
| rule, note | wording, relations as a set, `valid_until` (not `valid_from`: its default is the day of the mail, `proposals.ts:85`; UG: 73 of 78) | visible today |
| fact with key | `subject`, `key`, `value` (another `value` stays today's `contra-key`/`supersedes` path, a new version) | |
| fact without key | `subject`, wording | |
| trait | `person`, `key`, `value` (without key: wording); `self_stated` does not count | |
| commitment | wording, `debtor`, `creditor`, `due` | `state = open` |
| question | wording, `asked_by`, `asked_of` | `state = open` |
| event | wording, `occurred`, `precision`, participants as a set | |
| resolution | wording, `subjects`, `decided_by`, `rationale` (normalised) | |

Always: same kind, same scope, other source (the same source is `proposal_key`'s job), the candidate is a head
(`confirmed`, or an open proposal that has not expired), not rejected, not redacted, not superseded. No match if
the new proposal sets `supersedes`. When in doubt (part of the key missing) a new entry.

**Recurring invoices.** Monthly amount, due date and number change, so the payment duty of each month is a
**new statement** (a commitment with its own `due`) and is **not** merged; otherwise the open November duty
would vanish behind the settled October duty (a lost entry). A new version (`supersedes`) would be just as
wrong: it would take the open earlier period out of the open items. What is merged are the stable repeats of the
same mail series: "paid by direct debit", the customer number as a fact with key, the contact person, the notice
period. The examples use the synthetic company "Beispiel Energie GmbH".

## Where it attaches, contract, profile hash, migration

- **Place:** `KindsProposalPort.take`, in the same transaction after `screenProposal` and after the
  `proposal_key` miss, before `fileScreened` (`proposal-port.ts:244-258`). Only `origin.by === "extraction"`;
  agent surfaces keep `possible_duplicates` (D351).
- **On a match:** no new entry; the quote check of the new source runs as today (a wrong quote is `refused`); a
  link `source/<new mail> corroborates <kind>/<head>` with `origin = proposed`; the `proposal_key` of the new
  source points to the head (a second run of the same mail answers `duplicate`); the answer is `corroborated`.
- **New file** `src/domain/kinds/same-statement.ts` (owner: package 1): a pure `statementKey(kind, body)` and
  `sameStatement(db, request, now)`, which fetches candidates through `duplicateCandidates` with the
  **statement** as the query (an exact repeat has coverage 1) and compares exactly by `statementKey`. No model call.
- **Contracts:**
  - `ProposalResult` + `{ outcome: "corroborated"; ref: EntryRef; link: string }` (`src/contracts/ports.ts`).
    Breaking inside the server (exhaustive switches, `extraction/service.ts:323-324`), not to the outside.
  - `MEMORY_LINK_ENDS.corroborates.from` `["rule"]` → `["rule", "source"]` (`src/contracts/kinds.ts:247`);
    `checkMemoryEnds` checks "same kind" only for a rule start (`src/graph/links.ts:239`). Additive.
  - `extraction_entry.outcome` + `corroborated`: the CHECK in `0017-extraction.ts:63,67` cannot be altered, so a
    scope migration rebuilds the table with the data unchanged. Number: **next free scope number when built**.
- **`profile_hash`:** untouched. `profileHash` covers prompt version, model and kinds only
  (`src/contracts/extraction.ts:68-71`); no prompt or kinds change, so no re-extraction. `prepareProposal`
  stays pure (no database, no port).

## Cut into one PR

1. `src/domain/kinds/same-statement.ts` (new): `statementKey`, `sameStatement`.
2. `src/domain/kinds/proposal-port.ts`: branch in `take`, create the link, set `proposal_key`.
3. `src/contracts/ports.ts`, `src/contracts/kinds.ts`, `src/graph/links.ts`: the contract changes above.
4. `src/extraction/service.ts`: `corroborated` in `Proposed` and `recordEntries`.
5. The scope migration for `extraction_entry.outcome` and its `index.ts` entry.
6. Docs: the decision record in `docs/abweichungen.md`, `docs/memory/kinds.md`, `docs/memory/extraction.md`, CHANGELOG.

Test plan (red first):

- `test/memory/kinds/same-statement.test.ts`: the table above per kind, positive and negative (amount, `due`,
  number, relation, other `value` → new entry; whitespace, case, NFKC → same).
- Synthetic fixture `test/fixtures/series/`: three monthly mails from "Beispiel Energie GmbH", customer number,
  direct debit, each with its own amount and `due`. Expected for months 2 and 3: note and fact `corroborated`,
  commitment `created`.
- Port: `corroborated` for an open proposal and for `confirmed`; no match for expired (D393), rejected,
  redacted, `supersedes` set, same source (stays `duplicate`), agent origin; wrong quote → `refused`.
- Counter: the bundle shows "2 sources" only after confirmation, the recheck clock moves (extend existing tests).
- Migration: existing rows stay, the new value is allowed, the `ref` CHECK holds; ownership check.

## Open questions for the maintainers

1. Recurring duties: each month's payment duty stays its own entry (recommended). Should the approval page
   bundle them as a series (follow-up PR, own contract), or, because of Q17 ("one-off"), do they not belong in
   the memory at all?
2. Origin of the link: `proposed` with a batch confirmation (recommended; contract in `docs/memory.md`) or
   `deterministic` (counts at once, fewer approvals)? Both work without a relation judge, as the key is exact.
3. Quote on the link: `evidence` holds 1000 characters (`0002-graph.ts:116`), a quote up to 2000. Widen the
   column (also in the migration) or show the quote only through the source?
4. Should agent surfaces be deduplicated as well, or stay with `possible_duplicates` (D351)?

Separate follow-up: the link fields dropped from the extraction (`inputOf`) are their own PR, because each link
costs one judge call.
