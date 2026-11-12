# Quality eval set: format of the nightly run

The nightly run of docs/memory.md §10 measures each scope against an eval set that lives **with the
operator, never in a repository**: one directory per scope below `GROUNDNOTE_EVAL_DIR` (default
`~/.groundnote-eval`), the directory mode 700 and owned by the user running the service. The run
refuses any other mode. The format is `src/quality/eval-set.ts`; [`example/acme`](example/acme)
shows every suite with invented data from the contract fixtures.

| File | Suite | One case | Metrics |
|---|---|---|---|
| `search.json` | search, beside the existing 52 queries | text → `relevant` refs (empty: a negative case), `forbidden` current refs | `hit_at_5_conversation`, `false_alarms_proactive`, `superseded_in_top_5` |
| `capture.json` | capture | a context pack → `expected` entries per kind (`kind` + a quote fragment), `acceptable` extra ones | `capture_recall_commitments`, `capture_recall_other`, `capture_precision`, `quote_rejection_rate` |
| `resolution.json` | resolution | sightings → entity; `person` groups the cases of one real person | `resolution_deterministic`, `resolution_proposed_precision`, `person_duplicates` |
| `page.json` | page | entity → refs its page must show | `statements_with_ref`, `summary_sentences_with_ref`; recall is reported only |
| `open.json` | open | days `from`–`until` → open commitments and questions | recall reported only |

`auto_adoption_retract_rate` and the reported `autonomy_rate` come from the copy of the scope file
itself, not from a case. So does the reported `duplicates_against_store` (D437, "Dublette gegen den
Bestand"): the share of extraction proposals that replace nothing whose `statementKey` equals a proposal filed before them (definition in `docs/memory/quality.md`), as
`duplicates_against_store_same_source` and `duplicates_against_store_other_source`. It has no target.

Rules that keep the measure honest:

- Each file is `{ "version": 1, "cases": [...] }`; a missing file leaves its metrics unmeasured. An
  unmeasured metric neither turns red nor lifts a red one.
- Case ids start with `gq-`; `test/memory/quality/no-cases-in-repo.test.ts` searches every tracked
  file for the ids of the operator's set and fails on a hit. Example ids start with `gq-example-`
  and fixture ids with `gq-fixture-`, so they never collide with real ones.
- An expected quote is the quote as a person would cite it: an extracted quote matches when one holds
  the other and is at most twice as long.
- A run is green only with cases for both hard metrics (`capture_recall_commitments`,
  `superseded_in_top_5`), so every scope needs `capture.json` and `search.json`.
- A superseded entry is never listed as `forbidden`: the run finds superseded entries in the store
  and counts them apart from forbidden ones (they were one number before).
- An error names a file and a path inside it, never a value.

Run it: `groundnote eval run [--scope s] [--json]`, nightly through
[`examples/systemd/quality-nightly.*`](../../examples/systemd) or
[`examples/launchd/quality-nightly.plist`](../../examples/launchd).
