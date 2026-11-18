# Package `quality`: the nightly run and the quality gate

Builds docs/memory.md §10 on the contracts of package 0: the eval format of the four new suites, the
nightly run on copies, the gate as `QualityGatePort`, and the numbers for `/v1/status` and `doctor`.
Branch `feat/memory-quality`, ops migration 0023, departures D341–D347.

## What is here

| Part | File | Note |
|---|---|---|
| Eval format | `src/quality/eval-set.ts`, `eval/quality/README.md`, `eval/quality/example/acme/*.json` | five suites per scope, ids `gq-…`, directory mode 700 enforced |
| Targets | `src/quality/targets.ts` | the table of §10 in code, no config reaches it |
| Suites | `src/quality/suites.ts`, `src/quality/facts.ts` | search, capture, resolution, page, open through the ports; adoption and superseded entries from the copy |
| Count | `src/quality/tally.ts` | per metric and kind; `unmeasured` when there are no cases or a case could not run |
| Gate | `src/quality/gate.ts`, ops migration `0023-quality-run.ts` | `QualityGate implements QualityGatePort`, passes `qualityGatePortContract` |
| Night | `src/quality/night.ts` | `VACUUM INTO` copy in a fresh 700 directory, deleted afterwards |
| Surfaces | `src/ops/cli-eval.ts` (`eval run`, `eval status`, `eval check`), `src/quality/status.ts`, `src/http/routes/status.ts` | `quality` in `/v1/status` once the gate is wired |
| Use watch | `src/quality/nutzen/`, `POST /ops/eval/nutzen`, `groundnote eval nutzen [--scope s] [--json]` (`src/ops/cli-eval.ts`) | whether an agent's search finds a statement; numbers only, no gate, no baseline on the server (eval/nutzen/SCHNITT.md) |
| Timers | `examples/systemd/quality-nightly.{service,timer}`, `examples/launchd/quality-nightly.plist` | 04:30 Europe/Berlin, after the backup chain |
| Leak check | `src/quality/leak-check.ts`, `test/memory/quality/no-cases-in-repo.test.ts` | searches every tracked file for the operator's case ids, and for statements, quotes, query texts and rule ids of the phase 1 search set |

`ops.sqlite` holds `quality_run`, `quality_metric` (append-only, metric names and counts only) and
`quality_gate` (the current state). No table holds a case, a quote or a statement, so nothing here
needs a redaction target.

## Superseded and forbidden apart

Before this package the measurement counted "forbidden or superseded in the top 5" as one number
(a: 4, a+b: 4, c at 0.3: 2), so the hard limit "0 superseded" was not shown. Now:

- `superseded_in_top_5` (hard) counts queries with an entry whose latest version is `superseded` in
  the store copy. The eval set no longer lists those; the store decides.
- `forbidden_in_top_5` counts current entries the case forbids. It is reported and has no target.
- `duplicates_against_store` (D437) counts, in the store copy, proposals of the extraction that replace nothing
  (no `proposal_replaced` row names them as successor) whose `statementKey` equals one filed before them, from the
  same source and speaker and from another source only. A wanted successor of an expired or outdated proposal
  (D393, D410) and an agent's proposal (D351) are no repeat and stay out, also of the base. It is reported and has
  no target.
- `eval/semantic/harness.ts` and `eval/lexical/run.ts` split the same way (`supersededInTop5`,
  `superseded5`), so the next measurement shows both columns. A retract writes a superseded version
  (`src/decision/policy/retract.ts`), so a retracted entry counts as superseded too.

## Autonomy rate

This package adopts nothing itself; its own `AutonomyMeasure` would be null. Instead the nightly run
reports the scope's `autonomy_rate` (`REPORTED_METRICS`, never a gate) as an `AutonomyMeasure` per
scope with package `quality`: proposals are entries whose version 1 was `proposed`, adopted without a
person are those of them the policy adopted and nobody retracted, precision is that share of all
auto-adopted ones. Both counts stand on the same entries, so the rate needs no cap. Without wiring and real scope copies there is no number on this branch; the
first one comes from the first nightly run of package 8.

## Departures D341–D347

| Number | Contract | This package | Why |
|---|---|---|---|
| D341 | §10 step 2: below a target, `quality-gate` holds "that kind". | Only capture metrics and `auto_adoption_retract_rate` are counted per kind and block the kinds that miss, each on its own number: a kind below target is red even when the total passes. `hit_at_5_conversation` and `false_alarms_proactive` pause proactive hints and block no kind; `resolution_*`, `person_duplicates`, `statements_with_ref` and `summary_sentences_with_ref` are red in status and doctor and block no kind. A hard metric holds every kind (`isBlocked` is true for all while `adoptionPaused`). | Those metrics have no kind; blocking every kind for them would make every soft metric hard. |
| D342 | `false_alarms_proactive` ≤ 3 of 12. | A rate ≤ 0.25 over the negative cases. | The limit keeps its meaning when the negative cases grow. |
| D343 | `capture_precision`: "not rejected, not retracted". | Measured on the capture cases: an extracted entry counts when it matches an `expected` or `acceptable` entry (one quote holds the other and is at most twice as long, so quoting a whole window matches nothing); one whose quote is not in the window counts only for `quote_rejection_rate`. The model quote is read back with `unframedQuote` first, as `propose` receives it; runs scored before that change are not comparable in `quote_rejection_rate`, `capture_recall_*` and `capture_precision`. | No column says yet which proposals came from the extractor; the cases measure the extractor alone and repeat every night. Package 7 may add the store-based number beside it. |
| D344 | Page and open cases are part of the eval set; §10 has no metric for them. | Their recall is stored as a reported number (`page_recall`, `open_recall`) and stops nothing; page cases also feed `statements_with_ref` and `summary_sentences_with_ref`. Open cases carry `from`/`until` days, because `open` has no parameter for a past date. | A target needs the operator's decision (see open points). |
| D345 | A green run lifts the gate. | A run lifts only what it measured green. A metric with no cases keeps its state; one whose cases could not all run (`budget`, `failed`, `skipped`) only adds what it found red and lifts nothing. A run is `green` only when nothing is red, nothing is partial and both hard metrics were measured; else `incomplete`. A run that fails moves no gate and reports the error class (`cause`), never its message. | A broken or thin suite must never open a gate or let a profile go live. |
| D346 | The capture case is "source → expected entries". | The case holds the full context pack. | The measure must not move when package 3 changes how packs are built; package 8 writes packs with the dry run. |
| D347 | §10 step 4 "goes live only with a green run". | `quality_run.fingerprint` and `QualityGate.greenFor` / `groundnote eval check --scope --fingerprint`: exit 0 only with a green run of that profile. Package 7 decides which hash to pass (`profileHash` plus ruleset and search). | The gate needs a name for "this change"; the fingerprint is that name. |

**Operating check of D447 (2026-11-18).** Windows of 60 000 characters change neither `profile_hash` nor the
fingerprint of D347, and D346 keeps the window size out of the capture cases, so `groundnote eval run` cannot see them.
The check ran instead as `pnpm eval:windows` (`eval/windows/`) on four invented mails of 120 000 characters with 40
planted commitments, 16 of them at the edge of a window of the old size, both sizes with `claude-opus-5-5` through
`claude -p` (`eval/windows/results/windows-claude-opus-5-5.json`):

- Green for the synthetic set: recall, commitment, due day and amount (read from the statement) 40/40 with either
  size, 16/16 at the old edges, no window refused, no duplicate after the dedupe across windows. The old size cut no
  sentence there: a window ends between paragraphs and the next repeats the last of them.
- Cost: 16 calls instead of 32 and an estimated need of 526 478 instead of 683 462 tokens (`pnpm eval:windows --
  --dry-run`). The input the CLI reports is no measure of it, since its own prompt adds to every call: 922 902 against
  984 990 tokens, at list price 2.92 against 3.05 USD.
- Output: a window of at least half the size wrote 2 072 tokens on average with 20 000 and 5 781 with 60 000, at most
  7 573 in one call, above `OUTPUT_TOKENS_EXPECTED` (4 000). The CLI may report more than the answer (the mail text of
  124 characters wrote 744 to 1 541), and eight synthetic windows are no ground to set the constant; the log line
  `extraction-estimate` sets need beside booked tokens per job and shows whether real jobs outgrow their need.

## Open points for the maintainers

- **The eval directory is the server's setting.** The run is meant to go through the ops socket; the
  service then reads `GROUNDNOTE_EVAL_DIR` from its own environment (the unit in `examples/` sets it
  for the CLI only, package 7 moves it). A request never names a directory or a path. `runNight`
  checks mode 700 and ownership, matches scopes against the instance's, and removes copies a killed
  run left behind.
- **The leak test runs only where the eval set lies** (the operator's machine); CI has no set and
  skips it. Redaction does not reach the eval set: the operator removes a redacted quote there.
- **Route test with the gate wired:** `createApp` (`src/http/app.ts`) belongs to package 7, so this
  branch tests only that `/v1/status` is unchanged without a gate, and `qualityOf` on its own. The
  end-to-end test of `quality` in `/v1/status` belongs to the integration.
- **A copy is removed after 12 hours** when a killed run left it; `workDir` must be private to the
  service user (below the data directory), never a shared `/tmp`.
- **`QualityGate.green()`** exists for the conformance suite of package 0; no route or command may
  call it, a run is the only way to lift the gate.

- **Wiring (package 7):** `registerStatus(app, deps, gate)`, the `doctor` line from `qualityFinding`,
  the CLI routes for `eval run|status|check` and their ops endpoints, `QualitySuites` over the real
  ports on the copy (`SearchProbe` over `search()` with the conversation and proactive thresholds of
  `memory.output`), registration of ops migration 0023, and the gate instance handed to packages 1, 2
  and 5.
- **Targets for page and open recall** (D344) are the operator's decision.
- **The phase 1 search set** in `~/.groundnote-eval/dataset.json` is not in the new per-scope
  format; package 8 converts it to `<scope>/search.json` and drops superseded entries from
  `forbidden`.
