# D411: the classification ruleset leaves the extraction profile (2026-11-09)

Status: **accepted**, built in `feat/decouple-secret-ruleset-from-profile` on top of D410. Decisions of the
maintainers:

- **E1 = A:** the server rewrites the stored `profile_hash` of existing jobs to the new formula (migration 0034 sets the
  marker, `rehashProfiles` rewrites); no double validity of old and new hashes. Built: not as a loop in the composition root, but
  right after the migrations of every open of a scope file (`ScopeStore` option `afterMigrate`, `rehashOnOpen`), so
  `extraction status` and `doctor` see the new hashes too. Opening every scope file at start cached its handle and
  skipped the open check of the first request (`test/http/sources.test.ts`, `scope-locked`), and a locked scope would
  have stopped the start.
- **E2:** a fixed rejection code and the ruleset of the rejection are columns of the job (`rejected_code`,
  `rejected_ruleset`); the requeue selects `secret-detected` under another or an unknown ruleset. Own PR, not merged
  into #41; breaking allowed, with a migration note in the CHANGELOG.
- **F1:** jobs that ended `done` with single entries refused as `secret-detected` are queued again too, without
  duplicates. Not in this PR: it needs a new replacement cause, see "Follow-up".
- **F2:** the quality fingerprint keeps its value (`rulesetProfileHash`).
- **F3:** five codes.

## Why

- `profileHash` hashes `[prompt_version, model, sorted kinds, ruleset_version]`
  (`src/contracts/extraction.ts:60-63`); `profileOf` puts `settings.ruleset` in (`src/extraction/profile.ts:17`),
  which the composition root fills with `RULESET` (`src/memory/runtime.ts:337`, D317).
- A new ruleset is therefore a new profile. The first claim of a scope ends every open job as
  `failed(profile-replaced)` (`sweep`, `src/extraction/jobs.ts:113-122`) and `backfill` creates a job for every
  stored version (`jobs.ts:217-238`, called from `service.ts:115-119`). #41 (`r13`, D409) would re-extract every
  source of every scope.
- Of everything the ruleset decides, only one thing can end an extraction job: the intake refusal
  `secret-detected` (scan patterns hashed into `RULESET_SHA256`, `src/decision/policy/ruleset.ts:16-19`). The
  other intake refusals (`source-unknown`, `reference-unknown`, `validation-failed`,
  `src/domain/kinds/proposal-port.ts:270-275`) and the output checks do not read the ruleset; a quote proposed
  again answers `duplicate` by its `proposal_key` (D393); stored classifications stay valid (D409). A full
  re-extraction pays one model call per stored version to reach the few jobs a secret refusal ended.
- Today a rejection keeps its cause only as text in `outcome.issues` (`entries: refused by intake (<code>)`,
  `src/extraction/service.ts:262`), written by code from codes only (D312). Nothing selects by it.

## Draft entry for `docs/abweichungen.md`

D409 is #41 (`fix/secret-pass-product-name`), D410 is `feat/d409-retire-on-source-version` (migration 0033);
`main` ends at D408. Next free number: **D411**.

| D411 | D317 (memory/extraction.md): the profile holds the ruleset of the classification, and a changed profile means a new job per stored version. | `profile_hash` covers prompt version, model and kinds only. A job that ends `rejected_output` stores a fixed `rejected_code` (`secret-detected`, `intake-refused`, `identity-held`, `over-hard-limit`, `invalid-output`; `secret-detected` wins when the refused entries carry several codes) and the ruleset it ended under (`rejected_ruleset`). A new ruleset creates no job: the first claim of a scope in a process and `extraction backfill` queue again the jobs of the current profile that ended `secret-detected` under another or an unknown ruleset, and nothing else; their `extraction_entry` rows go, their usage stays. Scope migration 0034 rebuilds `extraction_job` with both columns and derives the code of stored rejections from their issues; at start (Built: on open, see E1), once per scope file, the server rewrites the stored hashes of the current prompt, model and kinds under every ruleset `r1` up to the current one to the new formula, per version only the row of the newest ruleset. The quality fingerprint keeps the ruleset (D347) and its value. Residual: a job that ended `done` with some entries refused as `secret-detected` is not queued again; rows of an older ruleset beside the rewritten one keep their old hash and stay inert like any replaced profile. | Only the secret scan of the ruleset can end a job; re-extracting every version for it costs one model call per stored version and ruleset change (#41: every scope). Price: every ruleset change, also one that leaves the scan alone, reruns the secret-rejected jobs once. |

## Cut

Single writer of `extraction_job` stays `src/extraction/jobs.ts`; the service and the composition root call it.

| File | Change | Breaking |
|---|---|---|
| `src/contracts/extraction.ts` | `ExtractionProfile` without `ruleset_version`; `profileHash` over `[prompt_version, model, sorted kinds]`. New `REJECT_CODES` / `RejectCode`. `ExtractionJob` gains `rejected_code: RejectCode.nullable()` and `rejected_ruleset: z.string().regex(/^r[1-9]\d*$/).nullable()`. New `rulesetProfileHash(profile, ruleset)`: the former four-part formula, now the hash of what the gate measures (D347) and the key of the rehash. `ExtractionOutcome` stays as it is, so the deliver answer and the external runner do not change. | yes (profile type, job row, fixture `test/fixtures/contracts/extraction/extraction-job.json`) |
| `src/extraction/profile.ts` | `profileOf` without the ruleset. `ExtractionSettings.ruleset` stays: it stamps rejections, drives the requeue and the fingerprint. Comment points to D411 instead of "part of `profile_hash`". | no |
| `src/extraction/jobs.ts` | `finish` takes `rejection: { code, ruleset }` and writes both columns; a `rejected_output` without it is a programming error (the CHECK refuses it too). `requeueSecretRejected(db, hash, ruleset, now)`: `state = 'queued'`, `outcome`, `remedy`, both new columns NULL, `attempts` and `invalid_attempts` 0, where `profile_hash = hash AND state = 'rejected_output' AND rejected_code = 'secret-detected' AND rejected_ruleset IS NOT ruleset`; deletes `extraction_entry` of these jobs in the same transaction (`recordEntries` replaces by `(job_id, n)` and would leave rows of a longer first run); `extraction_usage` stays. `backfill` calls it beside the `profile-replaced` revival. `rehashProfiles(db, settings)`: see migration. Optional: `health` reports rejections of the current profile by code. | — |
| `src/extraction/service.ts` | Line 264 ends with `identity-held`; `refuse` (line 323-331) gets the code from its callers: output checks `invalid-output`, hard limit (line 244) `over-hard-limit`, intake refusals `secret-detected` if any refused entry has it, else `intake-refused`. Stamp `settings.ruleset`. `claim` keeps the order sweep → backfill → claim. | — |
| `src/extraction/runner.ts:135` | **No change.** It is `ModelExtractionProbe` (line 107), the quality probe; its outcome is never a job row. | — |
| `src/memory/runtime.ts` (composition root) | Before the listener, the ops routes and the internal runner start: `rehashProfiles` for every configured scope; log `extraction-profile-rehash {scope, jobs, rulesets}`. Built: on open, see E1; no change in the composition root. Must run before any job write: an `extraction backfill` against unrewritten hashes would create a job for every version. | — |
| `src/memory/ops.ts:66-70` | `qualityFingerprint` uses `rulesetProfileHash(profile, extraction.ruleset)`, so its value stays equal and stored green runs (`quality_run.fingerprint`, `greenFor`) stay valid. | no |
| `src/db/migrations/scope/0034-rejected-code.ts` + `index.ts` | Rebuild of `extraction_job` (pattern 0033; `PRAGMA defer_foreign_keys = ON;` as in 0008/0012/0020, since claim, usage and entry reference it), see below. | yes (schema) |
| `src/export/export.ts:26` | Only if the marker gets an own table: add it to `NOT_EXPORTED_TABLES`. `extraction_job` is not exported, so the export format stays as D410 leaves it. | no |
| Docs | `docs/abweichungen.md` (D411), `docs/memory/extraction.md` (D317 row, composition step 7, new section "Requeue after a ruleset change"), `docs/cli.md:464-477` (`extraction backfill`), CHANGELOG (Changed, breaking, migration note). `llms.txt` by the documentarian. | — |

### Migration 0034 and the rehash

SQL alone cannot compute the new hash: the old one is one-way and the migration has no config. Two steps:

1. **0034 (SQL, in the migration transaction):** new table with all columns of 0017 plus
   `rejected_code TEXT CHECK (rejected_code IN ('secret-detected','intake-refused','identity-held','over-hard-limit','invalid-output'))`,
   `rejected_ruleset TEXT CHECK (rejected_ruleset IS NULL OR rejected_ruleset GLOB 'r[1-9]*')`,
   `CHECK ((state = 'rejected_output') = (rejected_code IS NOT NULL))`,
   `CHECK (rejected_ruleset IS NULL OR rejected_code IS NOT NULL)`. Copy with the code of stored rejections derived
   **once** from `outcome.issues` (`json_each`), first match wins:
   any `entries: refused by intake (secret-detected)` → `secret-detected`; every issue
   `entries: refused by intake (identity-conflict)` → `identity-held`; any `entries: refused by intake (%` →
   `intake-refused`; `entries: % over the hard limit of %` → `over-hard-limit`; else `invalid-output`.
   `rejected_ruleset` stays NULL here. Recreate `extraction_job_open`; add
   `extraction_job_rejected (profile_hash, rejected_code) WHERE state = 'rejected_output'`. Set a one-row rehash
   marker (a key in an existing key/value table of the scope file if there is one, else an own table).
2. **Rehash at start (code, `rehashProfiles`; Built: on open, see E1):** only while the marker exists and extraction has a profile
   (no model: the marker stays). For the current prompt, model and kinds compute
   `old(r) = rulesetProfileHash(profile, r)` for `r1` up to the number of `RULESET` and `new = profileHash(profile)`.
   In one transaction: per `(source_id, source_version)` take the row whose hash is `old(r)` with the highest
   `r`; rewrite its `profile_hash` to `new` unless a row with `new` exists already; set `rejected_ruleset = r` on
   it when it is `rejected_output`; delete the marker. Rows of other rulesets of the same version keep their old
   hash (the UNIQUE `(source_id, source_version, profile_hash)` forbids two rows with `new`), rows of another
   prompt, model or kinds as well: both are inert like any replaced profile today. No code reads the old formula
   for jobs afterwards.

Rows stay without a code? No: the CHECK needs one, and the derivation is total (default `invalid-output`). A
`secret-detected` row of the current profile whose ruleset the rehash could not set (NULL) counts as "other
ruleset" and is queued once.

### Where the requeue fires

In `backfill`, so (a) at the first claim of every scope in a process (`service.ts:116`, automatic after the
deploy that brings a new ruleset) and (b) by `extraction backfill` (explicit). Not in `doctor` (reads only).
Self-limiting: a rerun stamps the active ruleset, so the next start finds nothing. This differs from the
`deliver-failed` faults, which only the operator requeues (`jobs.ts:213-216`): there nobody knows whether the
cause is fixed; here the cause, the ruleset, has changed by definition.

### Order and D410

- PRs: D410 (migration 0033) → this PR (0034) → #41 rebased (`r13`). If D410 merges later, the numbers swap.
  D410 also touches `src/contracts/extraction.ts` (skip reason `version-replaced`) and `service.ts`; rebase on it.
- **#41 must not deploy before this PR**: its first claim would sweep and re-extract every version of every scope.
- A queued secret job whose version a newer own one overtook ends `skipped(version-replaced)` at the claim (D410),
  without a model call.
- Inside this PR: the hash formula (contracts) and the rehash at start (Built: on open, see E1) belong to the same deploy.

Commits: 1 contracts + profile; 2 migration 0034; 3 `finish` stamp and codes in the service; 4 `rehashProfiles`
and the start step; 5 requeue in `backfill` and its count; 6 fingerprint; 7 docs, CHANGELOG, D411.

## Tests

1. `profileHash` equal for `r12` and `r13` settings with the same prompt, model and kinds; `ExtractionProfile`
   refuses `ruleset_version` (strict).
2. Service, ruleset switch: versions with `done`/`empty`/`rejected(intake-refused)` jobs under `r12`, settings to
   `r13`, claim → no `profile-replaced`, `backfill` creates 0 jobs, the fake model is called only for the
   `secret-detected` jobs.
3. Requeue selects exactly: `secret-detected` + `r12` requeued; `secret-detected` + `r13` (active) not; the four
   other codes not; `secret-detected` of a replaced profile not; `rejected_ruleset` NULL requeued once.
4. Idempotent: a second claim in a new process and a second `extraction backfill` requeue 0; a rerun that ends
   `secret-detected` again carries `r13` and stays.
5. Reset: `attempts`, `invalid_attempts`, `remedy`, `outcome`, both columns cleared; `extraction_entry` of the
   job gone; `extraction_usage` unchanged; log line and count of `extraction backfill`.
6. Stamp per path: line 264 `identity-held`; mixed intake codes with one `secret-detected` → `secret-detected`;
   hard limit `over-hard-limit`; invalid output after the retry `invalid-output`; the ruleset is `settings.ruleset`.
7. Schema: CHECK refuses `rejected_output` without code, a code on another state, a ruleset without code.
8. Migration 0034 on a fixture file at 0033: each issue pattern gets its code; other columns, FKs of claim, usage
   and entry intact; marker set.
9. Rehash: `r12` rows → new hash; a version with `r11` and `r12` rows → only `r12` rewritten, no UNIQUE error;
   another model untouched; `rejected_ruleset` set; marker gone; second start no-op; extraction off → marker stays.
10. Composition root: on a pre-0034 copy, `extraction backfill` right after start creates 0 jobs.
11. `qualityFingerprint` golden value equal to the pre-D411 value for the same config, and different for
    another ruleset (D347 still holds).
12. D410: a requeued secret job of an overtaken version ends `skipped(version-replaced)` without a model call.
13. Dry run against a copy of the production scope files before deploy: rewritten rows = rows of the current
    hash, jobs created by `backfill` = 0, requeued = count of `secret-detected` rejections.

## Open questions

1. Hold #41 until this PR is merged (otherwise its deploy re-extracts everything)? Still open for the maintainers.
2. Answered: F1, see "Follow-up". 3. Answered: F2, value kept. 4. Answered: F3, five codes.

Not built from the cut: `health` by code (optional), and test 13, the dry run against copies of the production scope
files, which runs before the deploy and not in CI.

## Follow-up: requeue `done` jobs with secret-refused entries (F1)

A job that ended `done` while some of its entries were refused as `secret-detected` keeps the accepted entries; the
refused ones would be filed under a ruleset whose scan lets them pass. F1 queues such jobs again, and a rerun of the same
source version then counts like a replacement after D410. Why its own PR: D410 only knows two causes in
`proposal_replaced` (`expired`, `source-version`, CHECK of migration 0033, and the export `groundnote-export/3` carries
the cause), so the rerun needs a third cause and with it a new contract question (export format, rule page, provenance,
`409` code), beyond what this PR may change.

Cut:

| File | Change |
|---|---|
| `src/db/migrations/scope/<next free scope number>-replaced-by-rerun.ts` (number taken when F1 is implemented) | Rebuild `proposal_replaced` (pattern 0033) with `cause IN ('expired','source-version','rerun')`; `rerun` carries `source_version` like `source-version` (the version run again), its trigger checks a proposed, never-confirmed rule whose `rule_source_check` names this version and an extraction job. |
| `src/extraction/jobs.ts` | `requeueSecretRejected` also selects `state = 'done'` jobs of the current profile with an `extraction_entry` row `outcome = 'refused' AND code = 'secret-detected'` and a ruleset other than the active one; `done` jobs need the ruleset they ran under, so `finish` stamps `rejected_ruleset` (renamed `ruleset`) on every result of a delivery, and the `replaced-by-rerun` migration widens the CHECK accordingly. |
| `src/domain/kinds/proposal-port.ts`, `src/contracts/ports.ts` | `retireOutdated` gets the rerun case: within the same version, a re-extracted quote takes the `proposal_key` over (as D410 does across versions), and on `done`/`empty` of the rerun the open, never-confirmed proposals of the earlier run that the rerun did not file again are replaced with cause `rerun`; confirmed proposals stay untouched. |
| `src/export/export.ts` | Export `groundnote-export/5` with the new cause (`/4` went to the sealed tables, D419). |
| `src/approval/*`, `src/http/errors.ts` | Rule page and provenance show `replaced {cause: rerun}`; deciding such a proposal answers `409 source-version-replaced` (or a new code, the contract question). |
| Docs | D412, `docs/memory/extraction.md`, CHANGELOG with migration note. |

Tests: a `done` job with one secret-refused entry under `r12` is queued under `r13`, a `done` job without one is not;
the rerun files the formerly refused entry, answers `duplicate` for none (the key moves), replaces the leftovers of the
first run with cause `rerun` and leaves confirmed ones alone; a second start queues nothing.
