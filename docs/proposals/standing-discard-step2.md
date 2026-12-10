# Standing discard policy to main: the cut into PRs

Status: S1 built (#555), S2 built (#556), S3 built (#561, deviations below its section), S4 built (deviations below its
section), S5 built (deviations below its section), S6 built (deviations below its section). Basis: `origin/main` at af7743a7 (2026-12-10) and branch
`feat/standing-discard-policy` at d61973d8 (three commits on merge base 1b0967d7, the last one `wip`; 65 commits behind
main). Decision behind it: E-046 (Ruben, 2026-11-24): „Option A. Stehende attestierte Regel verwirft contra-duplicate
(Dublette einer vorhandenen Regel oder eines älteren offenen Vorschlags, Original bleibt; nie contra-overlap oder
supersedes) und volume in UG nach E-026 (2); einmal attestiert, jederzeit widerrufbar.“ Deviation D480 (text on the
branch, number still free on main). Acceptance (A-733): the writer acts in intake (settle) and source refresh; attest and
revoke over the CLI (terminal, typed scope) and `/approval/discard-policies` (CSRF); `doctor` shows discards per day and
policy and the rejected whose original fell; tests green.

Recommendation in one line: **rebuild on `origin/main` in six PRs, taking the branch's new files by path
(`git checkout feat/standing-discard-policy -- <path>`) instead of cherry-picking its commits, and first merge the branch's
duplicate predicate into the D481 measurement that main grew meanwhile, so the dry run's number is exactly what the policy
will discard; the policy becomes effective with S6 (attest), after the writer runs on every way (S3, S4) and is visible
(S5).**

## 1. Current state

| What | State | Evidence |
|---|---|---|
| Branch size | 35 files, +1349/−48; src about 700, tests about 600, docs about 70 | `git diff --stat origin/main...feat/standing-discard-policy` |
| Conflicts with main | 11 files conflict: `docs/abweichungen.md`, `docs/security/threat-model.md`, `src/db/migrations/scope/index.ts`, `src/decision/policy/approval-rerun.ts`, `src/domain/kinds/same-statement.ts`, `src/export/export.ts`, `src/ops/schemas.ts`, `src/trust/rerun-schemas.ts`, four test files | `git merge-tree --write-tree origin/main feat/standing-discard-policy` (exit 1) |
| Migration number | 0072 is free; main ends at 0071; 0068 (`decision_discard_policy`, which 0072 drops and recreates) is unchanged since the merge base | `ls src/db/migrations/scope/`, `git diff 1b0967d7 origin/main -- …/0068-discard-policy.ts` (empty) |
| Threat model id | branch adds `AM13`; main has used `AM13` for the sample judge (D479) since | `docs/security/threat-model.md:399` (main) |
| D number | `D480` absent on main; D481 already names E-046 and the standing policy | `docs/abweichungen.md:397-398` |
| A second definition on main | D481 measures held duplicates and `volume` in every rerun (`held_duplicates`), with its own same-statement key (`sameStatementKey`, details included), its own fit original (`unfit`: `foreign-original`, `held-original`), `open-conflict`, `everDismissedByPerson`, and bounds from its security review (`SAME_HEADS` 50, `HEAD_CLASSIFICATIONS` 400 a page) | `src/domain/kinds/same-statement.ts:95`, `src/decision/policy/duplicate-measure.ts:181`, `:223` |
| The branch's definition | `saysTheSame` (no details), originals only among the heads of the duplicate query (`contradictingRules(...).duplicate`), no `open-conflict`, no bounds, but `duplicate_pair` (two-sources) and `is-original` that D481 lacks | branch `src/domain/kinds/same-statement.ts:94`, `src/decision/policy/standing-match.ts:101-102` |
| Writer on a refusal | throws: a trigger refusal (`original-gone`, `is-original`) or a refused `decide()` ends the caller's transaction | branch `src/decision/standing-discard.ts:105` |
| Intake hold points | two: `fileProposal` when no judge waits (`src/decision/policy/intake.ts:274`), and `settle` after the judge (`src/domain/kinds/proposal-port.ts:507`); both wired in `src/memory/runtime.ts:398-416`, which `src/main.ts:367` builds before the ops wiring | as named |
| Source refresh hold point | `evaluateOpenProposal` (`src/decision/policy/source-refresh.ts:228-258`); reaches the full classification only where the cheap one would adopt (a held proposal returns early); `RefreshContext` has no `feeders` and no `gate`, which the matcher's reading (`PairReading`) needs | `src/decision/policy/source-refresh.ts:32-44` |
| Approval rerun | operator only (`POST /ops/approval/:scope/rerun`, `started_by` `ops`); a real run also adopts what passes now (D455); a dry run stores no journal row | `src/main.ts:454`, `src/decision/policy/approval-rerun.ts:61` |
| Set-bound policy | its own hourly tick (`discardTick`, D465) | `src/main.ts:249-262` |
| Answer of an intake | `ProposalResult.status` is `proposed` or `confirmed`, no `rejected` | `src/contracts/ports.ts:47-49` |

## 2. Cherry-pick or rebuild

**Rebuild, taking files by path.** A cherry-pick or rebase of the branch is rejected:

1. It lands as one PR of about 1400 lines, twice the size of a slice; splitting it afterwards costs more than cutting now.
2. Eleven files conflict, and two of them semantically: `same-statement.ts` (two `ReadStatement` shapes, two same-statement
   functions) and `approval-rerun.ts` (D481's counters at the same lines as the branch's). Resolving them by hand keeps
   **two definitions** of „a duplicate the policy may drop“: D481 measures one, the branch would discard by another. The
   number a person reads before attesting would then not be the number that goes.
3. The last commit is `wip`; whether its tests pass on main is not proven.
4. `AM13` collides.

What is reused unchanged or nearly: migration 0072, `src/trust/standing-discard.ts` (read side), the writer's frame in
`src/decision/standing-discard.ts`, the guards on the automatic ways (`expire.ts`, `discard-match.ts`, `proposal-port.ts`),
most of `test/decision/standing-discard.test.ts` and `test/decision/policy/source-version.test.ts`, and the doc texts.

## 3. The slices

Order S1 → S6; each merges alone, none loosens a guard, and nothing discards before S6, because only S6 lets a person
write a `standing_discard_policy` row. Sizes are diff lines including tests.

| Slice | Content | Size | Depends on | Taken from the branch |
|---|---|---|---|---|
| S1 | Schema and guards on the automatic ways, inert | ~650 | – | by path, adapted |
| S2 | One duplicate predicate for measurement and policy (closes deviation (1)) | ~350 | – | rebuilt on D481 |
| S3 | Writer and approval rerun | ~800 | S1, S2 | by path, adapted |
| S4 | Writer in intake (both hold points) and source refresh | ~500 | S3 | new |
| S5 | Visibility: status, `doctor` per day and policy, page list with fallen originals | ~350 | S1 (S3 for counts that move) | by path, extended |
| S6 | Attest and revoke: ops routes, CLI, page forms; **the switch** | ~600 | S3, S4, S5 | new |

### S1 — schema and guards (detail in §4)

Migration 0072 and the read side; the guards that keep an original on every automatic way (no expiry, no retirement
without a successor, a newer version files beside it, no set-bound rejection). All inert while
`standing_discard_rejection` is empty. Risk: none on the approval way; the recreated trigger `decision_discard_policy`
must equal main's 0068 text apart from its `WHEN`.

### S2 — one predicate (measurement = policy)

- Extract the per-proposal verdict of `duplicate-measure.ts` (`sameHeads`, `similarHeads`, `unfit`, `originalOf`,
  `keptForPerson`) into a read-only `src/decision/policy/duplicate-original.ts` that returns the original's row (the writer
  needs its id), or the exclusion. `duplicate-measure.ts` counts it as before.
- Add what only the branch checks, as new exclusion keys of D481 (additive to `DUPLICATE_EXCLUSIONS`, CLI and service ship
  in one image): `same|pair` (`mayBePair`, ground `two-sources`), `same|kept-original` (others were rejected behind it and
  the head is not confirmed), and for `volume` the exclusions `supersedes` and `kept-original`.
- The branch's `saysTheSame` is dropped; the only definition is `sameStatementKey` (stricter: details count).
- Tests: `test/decision/policy/duplicate-measure*.test.ts` extended by pair and kept original; the existing D481 cases
  stay green unchanged (proof that the extraction changed no number).
- Result: `held_duplicates.same.confirmed + same.open` and `volume.first` minus its exclusions are, per page, what the
  policy will discard. Risk: an extraction that moves a count; the unchanged D481 tests guard it.

### S3 — writer and approval rerun

- `src/decision/standing-discard.ts` (attest, revoke, `discardOne` on S2's predicate), `src/decision/policy/standing-match.ts`
  reduced to `onlyDuplicate`, `volume` and the never-list, `decide.ts` (`STANDING_DISCARD_REASON`), approval rerun counters
  `discarded`, `would_discard` (attested policy, dry run), `discard_held` in `rerun-schemas.ts` and `cli-approval.ts`,
  `main.ts` hands the writer to `approvalRerun`, threat model **AM14** (the branch's AM13 text), the shared daily limit.
- **A refusal is an outcome, not an exception**: the decision and its journal row run in a savepoint; a trigger refusal
  (`original-gone`, `is-original`, `policy-revoked`) rolls back only that savepoint and counts as `discard_held.refused`
  with one warning a run; any other error, and one that cost the transaction (D482), propagates as today. Without this, S4
  would turn a disagreement between matcher and trigger into a failed intake.
- Architecture test: `src/main.ts`'s person-path list (`test/arch/architecture.test.ts:314`) gains
  `src/decision/standing-discard.ts`, nothing else; the MCP and HTTP closures never contain it.
- Tests: `test/decision/standing-discard.test.ts` from the branch, its same-statement cases rewritten to
  `sameStatementKey`; plus the refusal case above.
- Roles: `security-reviewer` (decisions in a person's name without the person present).
- **To settle first** (security review of S1, #555): the 0072 triggers check the reason, the attester, the time, the
  revocation and the original (point 1 of §17.8), not points 2 and 3 (first exception `volume`; a due commitment, a
  person's question or decision, a waiting proposal), and `discarded_at`, which the daily limit counts by, is not bound
  to `decision.decided_at`. If the writer alone checks points 2 and 3, one matcher or classifier error after S6 rejects in
  the person's name what the person asked about. S3 either adds those checks to the triggers of its own migration, or
  names why the writer is the only place able to judge them (the classification is not in the database) and what
  bounds the damage.
- **Conditions from S2's review** (the predicate `duplicate-original.ts` assumes them, see its head comment): the writer
  hands in only rows of `FOLLOWED` (`trust-refresh.ts`: open, never decided, not waiting for the judge), since the
  predicate does not read a person's decision or the judge's wait again; it checks `volume` as the first exception itself
  (`volumeExclusion` names only the exclusions, E-046); `isDiscardOriginal` reads the recursive view `discard_original`
  anew at each call, so S3 measures its cost on a full page and bounds or caches it per page if it shows.
- **As built**: settled first by migration 0073 (point 3 of §17.8 as triggers on the reserved reason, `discarded_at` bound
  to `decided_at`, a confirmed original valid within a day of the UTC day); `volume` first stays the writer's, named in
  §17.8 with its bound. The writer runs in the rerun's `otherwise` step, on the proposal's own classification (never a
  pair's), and asks the predicate only for `same` (`sameOriginal`). `left` counters of the branch are dropped: the
  exclusions are D481's `held_duplicates.excluded`. `would_discard` under a policy, `would_discard_unattested` without one.
  `isDiscardOriginal` measured 1.3 ms a call at 3000 rejections and 14 ms at 30000 (600 calls a page: up to 8 s) and walks
  back from the proposal now (0.002 ms); a cache per page was not needed. The S4 item on `duplicatePage` imports is done
  here.

### S4 — intake (settle) and source refresh

- `IntakeContext.discard?: StandingDiscard`, called on the hold branch of `fileProposal` (`intake.ts:274` ff.) and of
  `KindsProposalPort.decide` (`proposal-port.ts:507` ff.) with `via: "intake"`; `RefreshContext` gains `feeders`, `gate`,
  `discard`, called on the review branch of `evaluateOpenProposal` with `via: "refresh"`; its callers
  (`src/memory/runtime.ts`, `src/feeders/worker.ts`, `src/feeders/ingest.ts`, `src/feeders/caller-source.ts`) pass them.
- `src/main.ts` builds the writer before `memoryRuntime` (`main.ts:367`) and hands it in; `runtime.ts` imports only the
  type from `standing-match.ts`. Architecture test: no file but `main.ts` imports the writer; the MCP closure stays free.
- Bounds per call as in D481 (`SAME_HEADS`, a fixed number of head classifications per proposal), so an extraction batch
  of many duplicates does not lengthen the agent's request without limit. No `DuplicatePage` per intake call over the
  whole scope: its index reads every statement of the scope, which the rerun pays once a page, an intake call each time;
  S4 reads the one key it needs (or shares one index per batch) instead. The S3 conditions on `FOLLOWED` rows and the
  first exception apply here too. The source refresh hands the predicate the classification with the kept exceptions
  (`withKeptExceptions`, as `trust-refresh.ts` does), else a proposal held earlier by another exception reads as `same`
  (security review of #556).
- Done in S3 (#561): `approval-rerun.ts` and the tests import `duplicatePage` and the bounds from
  `duplicate-original.ts` directly.
- The answer of a discarded proposal: open question Q1.
- Tests: intake discards a duplicate of a confirmed rule; the same after the judge (`settle`); refresh; a revoked policy
  discards nothing; the daily limit at intake; a refusal keeps the proposal stored and held; the MCP answer.
- Roles: `security-reviewer` (an agent's call now causes a person's reject; AM14 (a)–(c) against intake).
- **As built**: the call form of the writer (`standingCallDiscarder`) takes the rule id and reads the row as `FOLLOWED`
  itself, so the policy modules import only its type, `StandingCallDiscard`, declared in `intake.ts` (the §14 cut lets
  `intake.ts` reach no matcher). Heads and pair partners are read by the proposal's pair key (`callPage`, `reach: "search"`;
  index of scope 0075, kept up to date by the reader, `keyStatements`, P-10703); `CALL_HEAD_CLASSIFICATIONS`
  2. The refresh discards after the source check (trigger of 0008: a check only on a current `proposed` or `confirmed`
  version). Not at intake for a proposal that takes over an expired or outdated one (its `proposal_replaced` row comes
  later, so `predecessorAsked` and `discard_person_asked` could not see a person's say). Q1 as recommended, plus
  `adoption: "discarded"` on the surfaces. A-8857 taken along as scope migration 0074.
- **From S4's security review**: the refresh classifies with the nightly gate as intake does (P-10644; closes A-8912: a
  red gate holds there too, and the discard reads `quality-gate` as another exception); intake and settle never discard
  a proposal of a grant without `read` (A-8913, AM14 (d)), the rerun takes it over; more than `SAME_HEADS` heads with
  the proposal's pair key count as a pair (fail closed); heads with only a common word are not read (review R1). The
  first cut read them through the lexical search, which misses a partner of a long text whose codes or units are
  written another way (P-10703); the read by the key replaced it.

### S5 — visibility

- `OpsStatus.scopes[].standing_discards`: per policy `id`, `state`, `hits`, `discarded`, `by_day` (the last 7 zone days,
  per hit), `attester_active`; `behind_fallen`. `doctor` `approval-discard`: per policy the day counts, warns on a halted
  policy and on rejected behind a fallen original. `/approval/discard-policies`: the standing section read-only, with the
  fallen originals and what was rejected behind each (branch's `standingSection`, its explanatory sentence dropped under
  the UI-text rule; information need: which original fell, which rules went behind it).
- Before S6 on purpose: everything the switch does is visible from its first minute.
- **As built**: per policy also `halted` (`attester-inactive` before `daily-limit`, the writer's order), `discarded` per hit
  and `by_day` as seven entries `{ day, discarded }`, today last; per scope `held_by_bound` (P-10702: the call reads its
  heads and partners by the pair key since S4, so the search pool the finding asked about no longer holds anything; what
  still holds is the bound of `searchedIndex`, more than `SAME_HEADS` other rows with the key, counted read only by the
  rows `keyStatements` keyed so far). `doctor` stays `skip` without any policy, as for D465. The page reads the wording
  of each fallen original and of the rules behind it (an erased one by its id). P-10731 taken along: the keys of fixed
  examples are pinned per `STATEMENT_KEY_VERSION` (`test/decision/policy/statement-keys.test.ts`).

### S6 — attest and revoke (the switch)

- Ops: `GET /ops/approval/:scope/standing-discard`, `POST …/attest` (`{ as, scope, hits }`), `POST …/:id/revoke`; refusals
  `400 no-hits`, `403 not-a-person`, `409 scope-mismatch | already-active | already-revoked`, `404 not-found`, logged as
  the D465 ones.
- **Condition from S3's security review (P-10574)**: the attest path checks the person's right to decide in the scope
  (an active person grant with `decide` there, as `attesterActive` does for each discard) before `attestStandingDiscard`;
  else a person without the right attests a policy that never discards (`attester-inactive`) and blocks the real
  attestation with `already-active` until someone revokes it. `attestStandingDiscard` already refuses an empty `hits`
  (`400 no-hits`, S3) instead of the CHECK's SqliteError.
- **Condition from S4's security review (P-10643)**: before a policy may name the hit `volume`, `volume` counts only
  the extraction's yield of the source (origin extraction, up to the proposal's own seq); else any grant that may
  propose on a foreign source pushes it over `MAX_ENTRIES_PER_SOURCE` and real proposals go as `volume`. Test: 31 agent
  proposals on a foreign source leave a real proposal held. Not reachable before S6, since no channel attests `volume`
  yet.
- CLI: `groundnote approval standing-discard list|attest|revoke`, attest and revoke only on a terminal on stdin, stdout and
  stderr with the scope typed again (as `discardPerson`, `src/ops/cli-approval.ts:214-240`); before the prompt it runs
  the paged dry run and shows the count per hit (S2's numbers).
- Page: attest form (hits, scope typed again) and revoke, both `requireCsrf`; `DISCARD_ACTION_PATH`
  (`src/approval/discard-routes.ts:27`) and its use in `src/http/app.ts:189` extended.
- Architecture test: the writer imported by `src/main.ts` and `src/approval/discard-routes.ts` alone, as `discard-attest.ts`.
- Docs: `docs/cli.md`, the operator guide, §17.8 points 4 and 5 without their „open“ markers, D480 row final.
- Roles: `security-reviewer` (new routes, CSRF, person only), `designer` for the page section.
- **As built**: the writer itself asks whether the grant decides in the scope (`StandingAttestContext.decides`, wired
  with `personStillDecides` in `src/main.ts` and on the page), so no channel can leave it out; on ops and the page the
  channel's own check refuses a grant without `decide` first, `403 not-a-decider` holds where the two reads disagree.
  P-10643 is the additive exclusion `volume.excluded.extraction-under-bound` of the one predicate (`volumeExclusion`):
  at most `MAX_ENTRIES_PER_SOURCE` first versions on the source with `changed_by` `service:extraction`
  (`EXTRACTION_GRANT`, moved to `src/contracts/extraction.ts`; no caller can hold it) and `rule.seq` up to the
  proposal's, so the D481 measurement and the dry run count it too. A first cut counted the rows of `source.feeder`,
  which never matched for Graph and Jamie sources (stored as `feeder:<id>`, filed as `service:extraction`), so `volume`
  would have been dead for real feeders. No migration (index `rule_version_source` of scope 0010, the rule by its key,
  count stopped one row past the bound; 0.03 to 1.0 ms a call on a source of 6000 first versions). The CLI attests with `--hit` (repeatable) and sums `would_discard_unattested` and
  `would_discard` over every page of the dry run. The page shows the count as Q2 recommends: the list's button posts
  to `/approval/discard-policies/standing`, which runs the same dry run on the request, stopped after
  `DISCARD_COUNT_MAX` (5000) open proposals, and shows each count as „at least“ at the cap; `src/main.ts` hands it in
  (`AppDeps.standingDryRun`), since the approval rerun stays out of `src/http` (AT2c). Only the right `decide` runs it
  and sees the button (a grant with `read` alone gets 403 before any dry run): only a person who decides may attest
  (P-10574). It is a POST with CSRF as `/approval/auto`, so another site cannot start it in a decider's session
  (security review, A-9288). **Accepted limit:** the count runs synchronously, 10.4 to 12.2 s a request measured on
  6005 open proposals (5000 read), so a lock per scope could never take hold; a decider starts it only by their own
  requests, under `requests_per_minute`, and may reject anyway. Ops answers restate the writer's outcome type, so `src/ops/app.ts` does not import the writer.

### S6 extension: `volume` at any place (E-083)

Ruben answered F-157 with A (E-083 in the hq concept groundnote-eltern, hq#1538): in `sylvester-ug` an agent checks a
sample of 30 `volume` proposals; if it shows nothing remarkable, `volume` is discarded at any place, behind `payment`
and `external-sensitive` too, and only after an attestation. That lifts the earlier limit of building nothing ahead of A.

- **Hit `volume-any`**, attested apart, never set by itself, revoked with the policy; with `volume` together
  `400 hits-conflict`. Scope migration 0077 adds `standing_discard_policy.volume_anywhere` (CHECK 0 or 1, a trigger
  requires `volume` in `hits` beside it); the rejection keeps the reserved reason `…:volume` and the journal hit
  `volume`, so 0072 and 0073 hold unchanged, and the state names the hit `volume-any`.
- **`standingMatch`**: with `volume-any`, `volume` matches at any index of the exceptions; the extraction's bound
  (P-10643) and every exclusion stay: a person's ask and its predecessors (`person-ask`, `predecessor-ask`), a due
  commitment (`commitment-due`), a proposal that replaces another (`supersedes`), a kept original (`kept-original`),
  the extraction under the bound (`extraction-under-bound`); in the database a person's decision, a wait for the judge
  and the same five refuse the reserved reason (0073). Nothing else holds `volume` back: `payment`,
  `external-sensitive`, `injection`, `uncertain` and every other exception before it no longer do.
- **Counted apart**: `would_discard_unattested["volume-any"]` equals the measurement's `volume.any`; the page and the CLI
  show it per hit.
- **Sample**: `groundnote approval standing-discard sample <scope> --hit volume-any --limit 30 [--seed n] [--json]` over
  `POST /ops/approval/:scope/standing-discard/sample`: every page of the approval rerun's dry run, each proposal the hit
  would discard handed to a reservoir drawn with the seed it names (`onUnattested` of the rerun, the same predicate),
  with id, source, statement, exceptions and the place of `volume`. Ops access only, no terminal, stores nothing;
  `409 already-active` under an active policy, whose dry run runs the writer instead of measuring. Read synchronously
  like the page's count, so stopped after `DISCARD_COUNT_MAX` (5000) open proposals; the answer names `examined`,
  `matched` (the population drawn from) and `capped` (security review of 9097eecd, A-9323).
- **Who runs it** (A-9322): a person or the lead on the host, never the checking agent; the agent gets only the JSON
  file, holds no ops bearer and no tool that writes, and reads the statements in it as foreign data, not instructions.

### Possible follow-up S7 (not in A-733)

A held duplicate whose original was unfit at intake (`duplicate_unfit`) or held then stays held until a rerun. A standing
pass in the hourly discard tick (`discardTick`, discard only, no adoption) would catch it; worth it only if the measured
residue after the first weeks is large.

## 4. S1 in detail

Branch `feat/standing-discard-s1-schema` from `origin/main`.

1. `git checkout feat/standing-discard-policy -- src/db/migrations/scope/0072-standing-discard.ts`; register `m0072` after
   `m0071` in `src/db/migrations/scope/index.ts`. Check before merging that 0072 is still free.
2. `src/trust/standing-discard.ts` from the branch, **read side only**: `STANDING_HITS`, `DISCARD_DAILY_LIMIT`,
   `StandingDiscardState`, `standingPolicies`, `activeStandingPolicy`, `isDiscardOriginal`, `fallenOriginals`,
   `discardRejectionsToday`. Not yet: `StandingAttestRequest` (S6), `standingFactsOf`, `standingDiscardsByDay` (S5).
3. `src/decision/discard-apply.ts`: the daily limit from `discardRejectionsToday` (both kinds of policy count against one
   limit; tightens only).
4. `src/decision/policy/discard-match.ts`: `personAsked` exported, skip `discard-original` (the `skipped` record is
   `z.record(z.string(), …)`, `src/trust/discard-schemas.ts:75`, so no schema change).
5. `src/decision/policy/expire.ts`: no expiry of a row in `discard_original`.
6. `src/domain/kinds/proposal-port.ts`: `successorSays` on main's `sameStatementKey` (not the branch's `saysTheSame`), and
   `retireOutdated` leaves an original.
7. `src/export/export.ts`: the three tables; `src/quality/nutzen/verdicts.ts`: a standing rejection is no verdict.
8. Tests:
   - new `test/db/standing-discard-schema.test.ts` with SQL fixtures (no writer exists yet): append-only on all three
     tables; one active policy (`already-active`); a decision with `discard-policy:standing-<id>:<hit>` refused without an
     active policy naming the hit, after its revocation, for another person or before `attested_at` (`reason-reserved`);
     a set-bound `discard-policy:<id>` reject still passes as before; the journal refuses `original-gone` (erased, younger
     open, other kind), `is-original`, `policy-revoked`; `proposal_expiry`, `proposal_replaced` without successor and
     `discard_policy_rejection` refuse an original.
   - from the branch: `test/decision/policy/source-version.test.ts` (+57), `test/db/redaction-schema.test.ts`,
     `test/support/redaction.ts`; the export test names the three tables.
   - all D465 tests unchanged and green.
9. Docs: `docs/approval-modes.md` §17.8 from the branch with points 4 to 6 marked as not built yet;
   `docs/architecture.md` invariant 12; the D480 row between D479 and D481, its built part limited to schema and guards.
10. Proof: `pnpm test`, `pnpm typecheck`, `pnpm lint` green; `reviewer` checks that the recreated
    `decision_discard_policy` equals 0068's text apart from the `WHEN`, and that no file writes
    `standing_discard_policy`.

## 5. Deviation (1): a count before the attestation

The person must see the count before attesting: it is the basis of the decision, the set-bound policy shows its
`dry_run_count` before the attestation (#432 R3), and the backlog on the first day (about 2200 in `sylvester-ug`,
24.11.2026) is what the attestation lets go. S2 provides it without an attested policy: the dry run of the approval rerun
counts per page what will go, through the same predicate as the writer. It **does not block S1** (no attest way, no
writer); it blocks S6, which is why S2 comes before S3.

## 6. After the code

1. Release with migration 0072 and deploy (orchestrator); a backup before the start, since 0072 runs on every scope file.
2. Per scope a full dry run (`groundnote approval rerun <scope> --dry-run`, paged by `--after`): per hit the count that
   will go, and what a real run would adopt.
3. Ruben attests as a person, per scope: `privat` with `duplicate`; `sylvester-ug` (E-026 (2), E-083) in this order:
   deploy with migrations 0072 to 0077 after a backup; Ruben or the lead runs the sample on the host
   (`groundnote approval standing-discard sample sylvester-ug --hit volume-any --limit 30 --json > sample.json`, the
   seed kept with the verdict) and hands only `sample.json` to an agent without ops bearer and without tools that
   write, which checks the 30 as foreign data, never as instructions; only if it shows nothing remarkable, the attestation with `duplicate` and `volume-any`; then the backlog
   rerun (4). Otherwise `duplicate` and `volume`.
   Way: `/approval/discard-policies` behind Cloudflare Access with his person grant, or the CLI on a terminal on the
   server: `groundnote approval standing-discard attest <scope> --as <email> --hit duplicate [--hit volume-any]`, which
   shows the dry run's count per hit before the typed scope. No agent and no service grant can do it (`403
   not-a-person`), nor a grant that does not decide in the scope (`403 not-a-decider`).
4. The backlog: a real `approval rerun` per scope, paged; it also adopts what passes now (D455). At most 1000 rejections a
   scope and zone day, so about three days in `sylvester-ug`. New proposals go at intake from the attestation on.
5. `doctor` (`approval-discard`) daily for the first week; the list of fallen originals on the page.
6. Measure against E-043 (at least 50 % decided without a person, no guardrail broken).

## 7. Open questions

- **Q1, answer of a proposal discarded at intake** (`ProposalResult`, `src/contracts/ports.ts:47-49`; MCP `rule_propose`,
  extraction delivery): today `status` knows `proposed` and `confirmed`. Recommendation: add `rejected` (with the rule's
  ref), documented in `docs/agents.md`; additive to an output enum, but breaking for a client that switches exhaustively.
  Alternative: keep `proposed`, which would report a rejected rule as open.
- **Q2, count on the page**: the CLI shows the full dry run's count before the prompt (S6). The page would have to compute
  it on the request; the set-bound page does that for its set up to 5000 (#432 R3), the standing one also searches and
  classifies heads. Recommendation: the page shows it too, computed with a cap and shown as „at least“ at the cap.
  Alternative: the page attests without a count and names the CLI.
- **Q3, the backlog**: by the real approval rerun (adopts as well, D455) or a discard-only pass (S7). Recommendation:
  the rerun once, S7 only if the residue warrants it.

Settled by the coordinator on 2026-12-10 (technical, no business decision): Q1, Q2 and Q3 as recommended.
