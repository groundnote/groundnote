# Groundnote — approval modes A, B, C with guardrails (slice A)

**Status: built, binding (2026-11-06).** This file extends
[architecture.md](architecture.md) the way [graph.md](graph.md) does: it replaces the brief of
section 15.1 and changes invariants 1, 2 and 11. Source of the contract: German `zielbild.md`
decision 6, `datenmodell.md` rule 2, state transitions, tables `entscheidung`/`klassifizierung`,
"Freigabe-Modi" and "Leitplanken"; `api-vertrag.md` config `freigabe`, "Was nach dem Vorschlag
geschieht", `zuruecknehmen`, the exceptions page, "Automatisch Übernommenes sagt es",
`regel_zuruecknehmen` and the errors `409 nicht-automatisch`, `422 geheimnis-erkannt`. Renames are in
[glossary.md](glossary.md) ("Approval modes"), departures in [abweichungen.md](abweichungen.md)
D72–D91, threats in [security/threat-model.md](security/threat-model.md) ("Approval modes"). The
operator decided every question of §16 on 2026-11-06; each decision keeps what this spec builds.
Slice F ([feeders.md](feeders.md), specified, not built) changes §2, §3, §4, §5.1, §5.4, §7, §11, §14 where marked.

## 1. Decisions

| # | Question | Decision | Rejected alternative |
|---|---|---|---|
| M1 | Who adopts? | Code only: the policy writer `src/decision/policy/**` turns a proposal into `confirmed` when the deterministic classification says `auto`. No model decides; `model_classifier` accepts only `false` (D81). | A model as classifier: it can be steered by the text it judges. |
| M2 | Where is the mode set? | Only in `groundnote.json` (`approval`), read at start. No MCP tool, API route, approval form or CLI command sets or changes a mode. | A setting on the approval page: a second writer of policy with its own audit trail; not needed in Phase 1. |
| M3 | What if `approval` is missing? | Every scope runs `manual` (today's behaviour). The shipped example config sets `"mode": "classified"`, the project default (D72). | Missing block = `classified`: an upgrade would start auto-adopting without anyone deciding it. |
| M4 | Mandatory exceptions | A fixed list in code (§5.4), never a config value; the validator rejects a config that names one. | Configurable exceptions: the fraud door the contract closes. |
| M5 | `manual` proposals | Never adopted automatically (mandatory exception `unchecked-quote`, D76). | Adopting them like the contract's guardrail 1: in Groundnote an MCP client may choose `manual` (D12), so a model could skip the quote check. |
| M6 | Structure (graph) | **Replaced by [structure-adoption.md](structure-adoption.md).** Not auto-adopted in any mode in this slice: agent entity and link writes keep graph.md K6 (effect at once, pending until a person reviews). A move of more than `subtree_max_nodes` entities is the mandatory exception `large-subtree` on the exceptions page (§11, D83). | Auto-confirming small structure changes: needs a second writer in `src/structure/**` reachable from MCP; it can follow as its own slice. |
| M7 | Second writer | `src/decision/policy/**` (`adopt()`, `retract()`, `intake()`); `src/decision/decide.ts` stays the person path; `attest()` (`src/decision/attest.ts`, architecture.md §17.6) is a person's confirmation on use that ends in `decide()`, from the ops socket (V3b), and `answerAsk()` (`src/decision/answer-ask.ts`, §17.6a there, D500) a person's answer to an open ask. MCP may reach the policy files, never `decide.ts` (AT1). | Moving `decide.ts` into `src/decision/person/`: churn without a gain. |
| M8 | Retract by whom | `rule_retract` (MCP), `POST /v1/rules/:id/retract` (api), `groundnote rule retract` (CLI, api client), right `propose`; only while the newest `confirm`/`review` decision of the rule is the policy's (D85). A person on the approval page uses `revoke`. | A retract on the approval channel: `revoke` already does it there. |
| M9 | Adopting the backlog after a switch of mode | `rerunApproval` (§2, third exception, D455), on the operator's call through the ops socket only (`POST /ops/approval/:scope/rerun`, `groundnote approval rerun`), one page of at most 200 a run, with a dry run that stores nothing. | Re-classifying every open proposal at start after a config change: a switch of mode would adopt the whole backlog unseen, without a dry run first. |
| M10 | Measuring adoptions without a person | The weekly sample and its brake (§2 row 4b, D458): code draws up to `auto_sample.size` (default 10) adoptions of the week before per scope, a person judges each; the brake engages at a verdict after which more than 20 % of at least 5 judged items drawn in the 28 days before are wrong, and holds every adoption by mode or class until a person releases it, also after the wrong items left the 28 days (#409 R2). The release is one function with a person grant (`releaseBrake`); the CLI at the operator's terminal is one caller, a spoken yes of the voice path (E-029) shall be another, built with gn-sprache. Thresholds are constants in code (`SAMPLE_BRAKE`), not config. Beside the person, a sample judge (D479, E-043) may classify each item against its stored source as right, wrong, advert or worthless; built without wiring, so no instance runs it yet, and its switch per scope comes with the wiring; it only measures: its judgements never count for the brake, never release it and never decide, adopt or retract. | A model as sampler (D81), or a model judge whose verdict acts on the brake or an adoption (D81, refined by D479: it may measure, a model never adopts); a brake on silence, which would stop adoption whenever the operator is away (#404 question 5); thresholds in the config, which an operator could loosen in a file (M4); a brake that runs out by itself when the wrong items age. |

## 2. Modes and how a proposal is resolved

| Mode (`approval.mode`, per scope `approval.scopes.<s>.mode`) | German | Proposal without mandatory exception | Approval page |
|---|---|---|---|
| `autonomous` (A) | `autonom` | adopted, unless a sensitive class is set to `review` for the scope | exceptions only |
| `classified` (B, project default) | `klassifiziert` | adopted if it touches no sensitive class, or only classes set to `auto` | sensitive classes and exceptions |
| `manual` (C) | `standard` | waits for a person (reason `mode`) | everything |

Effective mode of a scope: `approval.scopes[scope]?.mode ?? approval.mode`, or `manual` without the
block. Effective verdict of a sensitive class `c`: `classes[c] ?? (mode === "autonomous" ? "auto" :
"review")`. The resolution, in this order (first match wins), is `resolve()` in
`src/decision/policy/resolve.ts`:

| # | Condition | Outcome | `reasons` (outward) | `basis` (stored) |
|---|---|---|---|---|
| 1 | a secret (§5.2) | `422 secret-detected`, nothing of the proposal stored | — | — |
| 2 | any mandatory exception (§5.4) | `review` | mapped exceptions (§5.5), plus `mode` if 3 or 4 also hold | `exception:<first>` |
| 2a | a trust ground of the scope holds (architecture.md §17.3 `operator-self`, V7b; §17.4 `two-sources`, V9), in every mode; row 5 still applies first | `auto`, `classification.trust` names the ground | `[]` | `trust-operator-self` |
| 2b | an open conflict of the proposal (architecture.md §17.2 c1–c3, `more_conflicts` included), read as the ground `operator-self` reads it (`hasOpenConflict`, `src/trust/grounds.ts`; #404) | `review` | `contradiction` | `open-conflict` |
| 3 | effective mode `manual` | `review` | `mode` | `mode-manual` |
| 4 | a touched sensitive class resolves to `review` | `review` | `mode` | `class-review:<class>` |
| 4a | a `commitment` whose `details.due` is not `"none"`: `classify()` stores the pattern id `due@P` (#404) | `review` | `mode` | `mode-hold:due` |
| 4b | the scope's sample brake is engaged (D458, `brakeOf`, `src/trust/sample.ts`): a verdict after which, over the items by `policy` drawn in the 28 days before, at least 5 are judged and more than 20 % wrong, and no person's release after that verdict | `review` | `mode` | `sample-brake` |
| 5 | the scope has reached `max_auto_per_day` today (§12) | `review` | `daily-limit` | `daily-limit` |
| 6 | otherwise | `auto` | `[]` | `mode-autonomous`, `classified-no-sensitive` or `class-auto:<c>[,<c>…]` |

Rows 2b and 4a hold only an adoption by mode or class (#404, D457): a mandatory exception (row 2) and a trust ground
(row 2a) come first, so a ground still adopts the operator's own deadline, and its own conditions already refuse a
conflict (architecture.md §17.3, §17.4). Row 4a is fixed in code, not a config value: a deadline needs a person. It is
no mandatory exception, so `classification.exceptions` stays empty and the exceptions page lists such a proposal under
"Other open proposals". At intake a proposal rarely has a conflict a mandatory exception does not already name
(`contradiction`); row 2b reads the `contradicts` links an extraction filed with it and the opposing proposals on the same
key. A source refresh of an adopted rule (feeders.md §13.1 step 3a) reads no conflict, as before; row 4a holds there too,
so an adopted commitment with a due date goes back to review when its source changes. Every refresh step classifies
the stored request with its `details` and `reading` (`requestOf`, `src/domain/kinds/stored-request.ts`), so it reads the
due date and scans the detail fields as intake does. The exceptions page shows a proposal held by `open-conflict`
beside each statement it disagrees with, read again when the page is built (`conflictsOf`, view `all`).

Row 4b (D458) holds an adoption by mode or class too, never a mandatory exception or a trust ground, whose wrong items
`brakes` only counts (`wrong_by_ground`); it only adds a hold and lifts none, so a release of the brake leaves every
other row as it was (a kept `quality-gate`, a person's dismissed ask). Structure adoptions
([structure-adoption.md](structure-adoption.md)) are not braked: the sample measures statements only. Every path that
classifies for an adoption by mode reads it through `resolveWithLimit`: intake and the settle after the quote judge, the
trust follow-up, the approval rerun and step 3b of the source refresh, whose cheap pre-check asks it as well. Step 3a
keeps an adoption and reads it no more than the limit. The brake is read where row 4b is reached, from the decisions
after each draw (`brakeOf`): it engages at a verdict after which, over the items drawn in the 28 days before, more than
20 % of at least 5 judged are wrong (a wrong verdict, or the verdict that first meets the condition), so one wrong of
five does not brake and two of five do. Once engaged it holds until a person releases it, also when the wrong items
leave the 28 days (#409 R2); after a release it engages again at the next verdict that trips it.

The weekly draw (hourly tick, once per scope and zone week, from the adoptions of the week before whose statement still
stands as adopted, uniform by `crypto.randomInt`) and a person's release are the only writers
(`src/decision/policy/sample.ts`). The release is one function, `releaseBrake(db, {grantId, identity, agentEmails},
{reason, now})`: a person grant (`person:*`), never an e-mail of `access.agent_emails` (403 `not-a-person`), a reason
that passes the secret scan, and 409 `brake-not-engaged` while it is not engaged, so no release is stored ahead. Each
person channel checks its own channel and the right `decide` and then calls it: today the ops route behind
`groundnote approval brake release <scope> --as <email> --reason <text>`, which the operator runs in person at their own
terminal (a terminal on stdin, stdout and stderr and the typed scope, also with `--json`: a hurdle against an agent in
the operator's shell, no boundary, as for `rule attest`); a spoken yes of the voice path (E-029) shall be a further
caller, built with gn-sprache, without a change to the function.

A verdict counts only from a person's decision on the adopted statement: `decided_by person:*`, not an e-mail of
`access.agent_emails` (D431). Their `review` or `confirm` (`attest()` included, so a spoken yes of the voice path counts
when it ends there, E-029) is right, their `revoke` or `retract` wrong; a service grant's retract or any other decision
withdraws the item. A verdict once given stays, also after a later redaction or demotion of the rule, so an engaged brake
never lifts without a release (#409 R9); the requests page hides a redacted statement. Draw and verdict are bound to the
rule and the adopted statement, not to one version: a later
version that changes only the speaker (a source refresh, feeders.md §13.2) keeps the item and its verdict; a version
that is not `confirmed` or changes kind, statement, quote, source, details or validity (a demotion of step 3a, a
successor, a retract) withdraws it, and a person's decision after such a version is no verdict; a redaction withdraws it
too. An agent grant never decides, so no agent and no MCP caller can judge an item for the brake. The sample judge (D479, D490, `src/decision/policy/sample-judge.ts`) is no such verdict: a model call without tools, made by a runner outside the service that fetches the open items with a prompt the server renders and delivers the raw answer per item, and the server stores per item only its class (`right`, `wrong`, `advert`, `worthless` or `failed`), a fixed reason and, for `advert` and a `wrong` other than `not-stated`, the position of the evidence the code found word for word in the window and the stored source (`locateEvidence`, `src/domain/evidence.ts`; `auto_sample_judgement`, scope 0070), never the model's text; evidence the code cannot find there is `failed`, `not-stated` has no passage to show. The 30 items of E-043 a week come from `approval.auto_sample.size: 30`, which the operator sets (default 10); a week with fewer adoptions is drawn whole. `brakeOf` reads none of it, so a judgement neither engages nor dilutes nor lifts the brake. The requests page lists the newest
sample and every item still open, so `doctor` `approval-sample` counts only what the page shows.

Cost (#409 R8): `brakeOf` reads the items since the window before the newest release (without one, all), one decision
query each through the index `decision_rule_id` (scope 0067), with its statements prepared once a call, and finds the
moment it engaged in one pass over the verdicts in time order. Intake reads it once a resolution that reaches row 4b; the
approval rerun once a page, since a page adopts only never-decided open proposals, which no sample holds, and writes no
person's decision and no release, so nothing it writes changes the brake. A stored time of engagement with a hard bound
on the history read is a question of the contract and not built.

Classification runs in **every** mode, also `manual`, so the log and the exceptions page are
complete. Row 2a keeps the scope's real mode in the classification and the decision, also `manual` (the CHECK of
`classification` and the trigger `decision_auto_guard` admit `auto` in `manual` only with `trust`); `trust_bases` stores the
first failing id of each enabled ground. A source refresh (slice F) asks no ground: a rule a ground adopted goes back to
review when its source changes, unless mode or class adopt it anyway; the trust follow-up (architecture.md §17.5, V7c) asks the ground again, and only a rule that was never confirmed. A proposal that went to `review` is never adopted later by the policy (not on the next
day, not after a config change); only a person decides it. **One exception (slice F, feeders.md §13.1, D126):** a new
version of its source re-classifies a proposal that was never confirmed, and it may then be adopted under every rule of
this table. A rule that was confirmed once and went back to review needs a person. **Second exception (trust follow-up,
architecture.md §17.5, V7c):** `rerunTrust` (`src/decision/policy/trust-refresh.ts`, `POST /ops/trust/:scope/rerun`,
`groundnote trust rerun`) adopts an open proposal that was never decided when a ground of row 2a holds now, and only
then: an outcome `auto` by mode or class is not written, so the rule above holds for everything else. It runs on the
operator's call and in every pass of the memory runtime for sources newly sighted as sent (V7c-2). A person's dismissal
of an ask of that version stops it (architecture.md §17.3 condition 1a).

**Third exception (approval rerun, D455):** `rerunApproval` (`src/decision/policy/approval-rerun.ts`,
`POST /ops/approval/:scope/rerun`, `groundnote approval rerun`) classifies an open proposal that was never decided again
at its current version under the scope's current settings, and adopts it when the outcome is `auto` under any row of this
table. It runs only on the operator's call (the automatic rerun `rerun: "auto"` per scope is a later step of #404). A
person's dismissal of an ask of any version of the rule stops an adoption by mode for good (`everDismissedByPerson`),
also after a newer source version, which lifts the dismissal for the trust grounds only (architecture.md §17.3
condition 1a): whoever can edit a chat or a page must not undo the person's no (security review of PR 2).
The selection is the trust follow-up's (`openProposals`): open in the sense of every queue (not expired, not replaced),
never anything but `proposed`, no `decision` row of any kind, not waiting for the judge, no `supersedes`, not redacted;
at most 200 in `rule.seq` after `after`, with `next_after`. Per proposal, in one transaction, it asks the grounds first,
exactly as `rerunTrust` (`rerunOne`); where none holds, rows 2b to 6 decide. Only an outcome `auto` writes: a `proposed`
copy with reason `policy-rerun:reclassify` by `policy@<ruleset>` (one classification per version, scope 0066), its
`classification` row, `adopt()` and an `approval_rerun_adoption` row; a `review` outcome writes nothing, the proposal
keeps its classification and stays in its queue. Mandatory exceptions that no later classification can compute again
are kept from every earlier classification of the rule (`withKeptExceptions`, `src/decision/policy/classify.ts`):
`quote-support`, raised once when the quote judge's verdict was settled, and `quality-gate`, raised while the gate held
adoptions. `quote-support` falls away only while the newest answer of the approval rejudge (D470, below) for the rule's
and its source's current versions is `supported`. The trust follow-up and step 3b of the source refresh read through the same function. Every row of the table holds: mandatory exceptions, an open conflict,
a held class, a commitment with a due date and the daily limit, which the rerun shares with intake and the trust
follow-up (§12). `dry_run: true` reads the same page in one transaction and rolls it back, the process log silent; the
answer has the same shape (`run: null`), so it names what the real run of the page adopts, including a proposal that an
adoption earlier in the page turns into `contradiction` (`contra-overlap`). In mode `manual` only a ground adopts; the
answer names the mode. A run that held proposals for the daily limit is run again from `after` 0 the next day: they
lie before `next_after`.
Held proposals keep their stored classification; the approval page and the stored reasons show the old reasons until
the proposal is stored again; the current reasons are counted by `--dry-run` (D464, #404 way B). For every held proposal
the answer counts the classification under the current ruleset that the page's resolution read (for a pair of
`two-sources`, the pair's, with the partner excluded), which it never stores: `held_exceptions` per mandatory exception
(every exception of a proposal, not only the first, so one proposal may count under several), `held_without_exception`
for those whose classification raises no exception, and `held_patterns` per pattern id (`digit-run`, `foreign-letter`,
`due@P` …). Ids and counts only, never text; a proposal adopted earlier in the page (`not-open`) counts in none. The
held proposals counted under an `exception:*` basis of `held` plus `held_without_exception` equal the sum of `held`
only without `not-open` and without an `ask-dismissed` proposal that raises an exception: the dismissal is read before
the exceptions, so such a proposal counts in `held_exceptions` under the basis `ask-dismissed`. The real run answers the
same counts and writes nothing more for them. Storing a classification per ruleset for held proposals (way A) is not built.
Beside them `held_doubt_sites` counts where the text doubts of that classification stand (D466), a measurement that
decides nothing: for a held proposal whose classification raises `digit-run` or a doubt of script, marks or digit forms
(§5.1), the page reads the request and the source facts that classification read (for a pair of `two-sources`, the
pair's, which may be the partner's, with its sender), in the forms the classification reads, each text once a page.
Each script doubt (`non-ascii-digits`, `mixed-script`, `combining-mark`, `foreign-letter`) counts per character the rule
read (on the skeleton for `foreign-letter`, so `µ` counts as the Greek `U+03BC`; the mark for `combining-mark`; the
letter of the other script for `mixed-script`). A character of Latin, Common, Inherited or a look-alike script
(`CONFUSABLE_SCRIPTS`) counts by its code point as `<doubt>|U+XXXX|<script>|<source kind>|<place>`, the script being the
Unicode `Script` value; a page names at most 200 code points, any further one counts as
`<doubt>|other|<source kind>|<place>`. A character of any other script (Han, Hangul, Kana, Arabic …) counts by its
script alone as `<doubt>|<script>|<source kind>|<place>`, so no code points spell a text. The place is `P` (a field of
the proposal), `N` (the window around the quote, §5.3b) or `S` (the source outside N, or all of it where there is no N);
a character standing both inside N and beyond it counts under both, and one standing only in N (a meeting's N holds the
wide window, its S the core) counts nowhere, since it raises nothing. A `foreign-letter` of `LATIN_FOLDS`, which S raises
only in N since r17 (D469), counts only where it stands inside N, as `N`; beyond N it raises nothing and counts nowhere.
`digit-run` counts as
`digit-run|<source kind>|<place>|<window>`, the window being `window`, `no-window` (the quote stands nowhere or the search
ran out, so all of S counts), `one-line` (the quote stands in a mail text or attachment without a line break, so N holds
all of it; a quote only in an attachment has the window of the attachment's lines) or `not-read` (an internal sender or
a manual source, whose S raises no doubt). Every key counts once per held proposal. Where the sites cannot be read, each
raised doubt counts as `<doubt>|<source kind>|unread` and the page goes on. Code points, script names, places and
counts, never text, no neighbouring character, no proposal id.
Three further counters measure `digit-run` before a ruleset `r18` (D474), on the same sites, again counts only:
`held_exception_sets` counts each held proposal once under the sorted set of its mandatory exceptions
(`external-sensitive+uncertain`, `uncertain` alone …; none without an exception). For a held proposal whose
classification raises `digit-run` and whose sites were read, `held_digit_runs.by_trigger` counts the rules of §5.3b that
fire on its texts (`run10` ten digits in a row, `window16` sixteen in 120 characters, `country` a country code with
twelve digits in its window, `words` six digit words) and `held_digit_runs.by_field` the fields as `<place>|<field>`
(`P|statement`, `P|quote`, `N|near`, `N|title`, `S|excerpt`, `S|attachment` …), each key once a proposal.
`digit_run_shadow` reads the same texts under the r18 candidate of D474 (dates `TT.MM.(19|20)JJ` and `JJJJ-MM-TT`
with day 1–31 and month 1–12 and times `hh:mm` masked before the digit stream, a lower-case country code only as a whole
word of two letters): `would_free` counts the proposals none of whose texts would raise `digit-run`,
`would_leave_no_exception` those of them left without any mandatory exception. The candidate is measured only; the
classification stays `r17`. `would_free` is no proof that the candidate withstands attacks: an IBAN written as a row of
times (`DE89 37 04 00:44 05:32 01:30 00`) is freed by it. With valid check digits `pay-iban` (mod 97, which joins the
runs whatever stands between them) still raises `payment`; with wrong check digits nothing but `digit-run` holds it (D474).
`held_duplicates` measures what a standing discard policy (E-046) could reach and applies nothing (D481,
`src/decision/policy/duplicate-measure.ts`, by the policy's own predicate `src/decision/policy/duplicate-original.ts`, 17.8; fixed keys and counts, no text, no id; what its reads would cache in `source_reading` is rolled back, and a dry run
rolls the page back as before). A held proposal whose
patterns name `contra-duplicate` counts once. An original stands now: a confirmed rule valid today (`valid_from`,
`valid_until`, `expires_on`) or an open proposal older in `rule.seq`, neither it nor its source erased, no settled commitment or question. `same`
(`sameStatementKey`: kind, the key of D437, wording, relations, expiry, `applies_when` and every proposed field of the
details equal), read from one index of the scope, the confirmed ones first, so a confirmed original is found in a group of
any size, then the older open ones, at most 50 heads a proposal (`SAME_HEADS`); where there is none, `similar`
(coverage of 0.8 or equal wording in the duplicate search, read to 50 heads instead of its three; a search that had more
counts in `truncated` beside its verdict). Each by its best original, `confirmed` before `open`, or `excluded` with the first reason:
`none|conflict-pattern` (`contra-overlap`, `contra-supersedes`, `contra-key` or a set `supersedes`), `none|no-original`,
`none|unread` (the read failed; a failure that rolls back the transaction of the run ends the run), and after `same|` or `similar|`: `commitment-due`, `person-ask` (a person asked about it
or dismissed an ask), `predecessor-ask` (the same about a proposal it took the place of, `proposal_replaced` back, P-10575),
`open-conflict` (architecture.md §17.2), `foreign-original` (the only original is open and not
internal, the proposal is internal), `held-original` (the only original is open and another exception than its own
duplicate holds it), `unchecked` (no head read was fit and a bound left one unread or unclassified, which may be fit:
`SAME_HEADS`, or the 400 open heads a page classifies at most, `HEAD_CLASSIFICATIONS`, `same` and `similar` together; never
counted as `same` or `similar`); after `same|` alone, for the standing policy (17.8), in this order after `open-conflict`:
`other-exception` (an exception other than `contradiction` and `volume` holds it too, `injection`, `payment` …), `pair` (the
scope trusts `two-sources` and an open proposal of another mail of no common thread says the same by the key of D437, older
or younger, so a discard could end a pair, architecture.md §17.4; more than 50 such sources count as a pair unread,
`SAME_HEADS`) and `kept-original` (proposals were rejected behind this
one and the only original read is open). `volume.first` and `volume.any` count `volume` as the first exception or among them, without
`commitment-due`, `person-ask`, `predecessor-ask`, `supersedes` (it replaces another), `kept-original` and
`extraction-under-bound` (the extraction filed no more than the bound on the source up to the proposal, 17.8 (2),
P-10643) (`volume.excluded`,
first reason in this order). `union` counts each proposal once over both, for `same` alone or
`same` with `similar` (`duplicate`), and for `volume` first or any. A proposal held with the pair's classification
(`two-sources`, partner excluded) counts under that one. `similar` is an upper bound: likeness is not transitive, so a
discard of one proposal may leave another without its original. Sum the pages of a run over `next_after`.

**The approval rejudge (D470, #434 part B).** The kept `quote-support` of a proposal that the quote judge held before
the window of D467 is asked anew by `rejudgeQuotes` (`src/decision/policy/quote-rejudge.ts`, `POST
/ops/approval/:scope/rejudge`, ops socket only, `groundnote approval rejudge <scope> [--dry-run] [--after <seq>]
[--json]`). It reads the follow-up's selection (`FOLLOWED`) in pages of 200, the extraction's proposals with
`quote-support` in a stored classification and no final answer for their current versions, and asks the quote-support
judge with the window `settle` would build now from the stored source. An agent's proposal is never asked: the live judge
read the source for it where the agent could, which is not stored, so the answer counts it (`skipped_not_extraction`)
and a person decides. Each proposal is read again right before its call; one a person decided, an erasure, a wait or a
new version took out meanwhile is not sent (`left_selection`). A quote from an attachment is never asked (D414) and
stays held. Each answer is kept per rule version and source version in `quote_rejudge` (append-only); one answer other
than `failed` is final for its pair, so the judge is drawn once per pair and only a `failed` is asked again. Each run is
kept in `quote_rejudge_run`; `supported` for the current versions lifts `quote-support` in every later classification,
a new source or rule version ends that. The rejudge adopts nothing and writes no `quote_supported`, so it
never carries a ground (S6, D467); a later `approval rerun` adopts by mode or class where nothing else holds. The live
judge goes first: the run halts while a proposal of the scope waits for it (`judge-pending`), after 500 calls of the
scope in the UTC day (`daily-limit`) and once the grant `service:quote-support` has spent half its
`monthly_cap_usd_per_grant` (`budget-half`); a refused call (`budget`) and a use switched off (`support-off`) halt too.
The answer names the halt (`halted`, `next_after`, exit 5 of the CLI), the run row keeps it and doctor's
`approval-rejudge` warns with the fix. `--dry-run` calls no judge and stores nothing: it counts the windows and the input
tokens of the asks the day still allows at 42 nUSD each, and names `daily-limit` where the page holds more.

**Expiry is no adoption (D393).** A proposal nobody touched for `approval.proposal_ttl_days` (default 14, `null`:
never; without an `approval` block nothing expires) leaves every queue: the exceptions page, `/approval`, the next
proposal of a group, MCP `open_proposals`, the counts, the context pack of the extraction and the duplicate search
behind `contra-duplicate`. The limit of open proposals per source still counts it (docs/security/threat-model.md). Its version stays `proposed`, no `decision` row is written, and a
person can still confirm or reject it, or put it back into the queue from `/approval/expired`; search with
`include_proposals` still finds it. Never expire: a commitment with a due date, a proposal that supersedes a rule
(whatever its classification says), one with the exception `contradiction`, one without a classification of its
version, one waiting in `proposal_wait`, a redacted one. A commitment without a due date expires but stands
apart on `/approval/expired`.

## 3. Configuration (`src/config/approval.ts`, key `approval` of `groundnote.json`)

```ts
export const MODES = ["autonomous", "classified", "manual"] as const;
export const SENSITIVE_CLASSES = ["personal-data", "legal", "pricing", "access"] as const;   // ruleset r7; access is also a mandatory exception
export const MANDATORY_EXCEPTIONS = ["payment", "secret", "contradiction", "external-sensitive",
  "injection", "unchecked-quote", "uncertain", "access", "large-subtree"] as const;        // never configurable (so `classes.access` is refused, D91)

const Domain  = z.string().regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/); // lowercase ASCII, IDN as punycode
const Address = z.string().max(320).regex(/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[^@\s]+$/).refine(a => Domain.safeParse(a.split("@")[1]).success);
const ScopePolicy = z.object({
  mode: z.enum(MODES),
  classes: z.record(z.string(), z.enum(["auto", "review"])).optional(),   // keys: SENSITIVE_CLASSES only
  internal_participants: z.array(Address).max(200).default([]),           // slice F: exact addresses, no domains (§4)
}).strict();

export const ApprovalConfig = z.object({
  mode: z.enum(MODES),                                                    // required inside the block
  scopes: z.record(z.string(), ScopePolicy).default({}),                 // keys: configured scope names (validator)
  max_auto_per_day: z.number().int().min(0).max(10_000).default(20),     // per scope and zone day; 0 = never adopt
  amount_threshold_eur: z.number().min(0).max(1_000_000_000).default(1000),
  subtree_max_nodes: z.number().int().min(1).max(100_000).default(25),
  proposal_ttl_days: z.number().int().min(1).max(365).nullable().default(14), // D393, null: never
  auto_sample: z.object({ size: z.number().int().min(1).max(50).default(10) }).strict().default({ size: 10 }), // D458
  internal_senders: z.array(z.union([Domain, Address])).max(200).default([]),   // unique
  authserv_ids: z.array(Domain).max(10).default([]),                     // trusted Authentication-Results authserv-ids (D74)
  model_classifier: z.literal(false).default(false),                     // D81; the sample judge (D479) has no key yet: its switch per scope comes with its wiring
  digest: z.null().default(null),                                        // D82
}).strict();
// in ConfigFile (architecture.md §3): approval: ApprovalConfig.optional()
```

Validator (`superRefine` on `ConfigFile`, so it sees `scopes`), each a start refusal with a named
message and the config path:

| Check | Message |
|---|---|
| a key of `approval.scopes` is not a configured `scopes[].name` | `approval-scope-unknown` |
| a `classes` key is one of `MANDATORY_EXCEPTIONS` (any value, also `"review"`) | `mandatory-exception-not-configurable` |
| a `classes` key is neither sensitive nor mandatory | `approval-class-unknown` |
| `classes` present while that scope's mode is `manual` | `approval-classes-in-manual` |
| `internal_senders` has duplicates | `approval-sender-duplicate` |
| `internal_participants` has duplicates | `approval-participant-duplicate` |
| `internal_senders` non-empty and `authserv_ids` empty (no mail could ever be internal) | `internal-senders-without-authserv-id` |
| `model_classifier` not `false`, `digest` not `null` | Zod literal failure (as `semantic`, D2) |

**Internal participants and auto classes (threat model FE6, D232).** Nothing authenticates who spoke in a meeting. In a
scope that lists `internal_participants` and runs `autonomous`, or sets `classes.<c>` to `auto`, a prepared invitation
and a guest under the name of an absent colleague are enough for an adopted rule of `personal-data`, `legal` or
`pricing`: the internal speaker lifts `external-sensitive`. The config stays valid. An internal speaker also skips the
pattern scan of the source text (S) in every mode, so its doubts and `attachment-unreadable` do not apply either; the
warning names the classes only, because those are what a configuration turns into adoption; `groundnote doctor` warns with
`approval-participants` and names scope and classes. Keep those classes on `review` where participants are listed.

**Mediated sources (threat model FE22, D494).** A source an agent or a person sent itself (`source_store`, a person's
`POST /v1/sources`) is never internal, whatever its `sender`, date, title, participants or text claim: §4 row 0 judges it
external with `sender-mediated` before any other row, so no internal speaker or internal sender lifts `external-sensitive`
for it, and the sensitive classes go to approval as for any foreign mail while unremarkable statements stay automatic. It
is no operator's own (`operator-self`, architecture.md §17.3) and no author for `two-sources` (§17.4), with another
mediated source as little as with a feeder's.

`effectivePolicy(config, scope): {mode, classes}` lives next to the schema; nothing else reads
`approval.scopes`. The validator is `checkApproval` in `src/config/approval.ts`, applied by
`ConfigFile.superRefine`; `approval.ts` imports nothing of the project (§14), so scope keys are
plain strings checked against `scopes[].name` (every configured name is a `ScopeName`).

## 4. Mail authentication and sender (`src/domain/sources.ts`, `src/decision/policy/sender.ts`)

Today a source stores `sender` as free text and no header. The mail variant of `SourceRequest`
(architecture.md §6.2) gains an optional block; everything else is unchanged:

```ts
const MailAuth = z.object({
  from: Address,                                            // RFC 5322 From addr-spec, lowercased by the feeder
  authentication_results: z.array(z.string().min(1).max(4000)).min(1).max(20),  // raw header values, top of the message first
}).strict();
// mail source object: …, auth: MailAuth.optional()
```

Stored in `source_auth` (§7) in the transaction that stores the source; part of the identity check
of a repeat (absent vs present, or different → `409 source-conflict`). It is never shown outside
the approval channel and never in a bundle.

**Internal** (`sender = "internal"`, basis `sender-internal`) only when **all** hold, else
**external** with the first failing basis id (stored in `classification.sender_basis`):

| # | Condition | Basis id when it fails |
|---|---|---|
| 0 | a source other than `manual` is not mediated: its owner (`source.feeder`) is `feeder:*`, `connector:*` or `service:*`, not a person grant that sent the text itself through `source_store` or `POST /v1/sources` (D494, `isMediated`); checked for every kind before rows 1–6 and the jamie table | `sender-mediated` |
| 1 | the source is `mail` | jamie: the table below · `sender-chat` (chat, always external) · `sender-manual` (manual: `sender = "none"`, before row 0) |
| 2 | the source was stored by a `service:*` grant or a feeder (`source.feeder` `feeder:*`, slice F) | `sender-feeder-not-service` (since D494 only a `connector:*` mail) |
| 3 | a `source_auth` row exists | `sender-no-auth` |
| 4 | `from` equals an address of `internal_senders`, or its domain equals a domain entry (exact, no subdomains) | `sender-not-listed` |
| 5 | the **first** `authentication_results` value whose authserv-id (RFC 8601: the token before the first `;`, comments removed, lowercased, version ignored) is in `authserv_ids` | `sender-authserv-untrusted` |
| 6 | that header has a `dmarc=pass` resinfo whose `header.from` equals the domain of `from` | `sender-dmarc-<result>` (`fail`, `none`, `temperror`, `permerror`, `missing`) · `sender-header-from-mismatch` |
| — | a header that does not parse (above or at the first trusted one; an unknown `dmarc` result counts as unparsable) | `sender-unparsable` |

Only the first trusted header counts: the operator's receiving MTA prepends its own and must strip
foreign ones with its authserv-id (operator note in the threat model, AM3). `dmarc=pass` is read
as the result, independent of the domain's published policy. Header values, `from` and the config entries are compared as ASCII
only (lowercasing `A–Z`): any other character makes the verdict `sender-unparsable`, because Unicode
case folding maps some characters onto ASCII (KELVIN SIGN `U+212A` → `k`) and a forged authserv-id
or domain could otherwise match a trusted one (parser differential, threat model R6).

**A meeting's speakers (slice F, §16 decision 2, D122).** A jamie source is internal only when **every** segment the
quote touches has an internal speaker, read from the stored source and never from the agent's `speaker`. Details in
[feeders.md](feeders.md) §14; the first failing basis id is stored:

| # | Condition | Basis id when it fails |
|---|---|---|
| 1 | `source.feeder` is `feeder:*` (a grant's source, also an import, stays external, D75) | `sender-jamie` |
| 2 | the current source version has participants | `sender-jamie-no-participants` |
| 3 | the quote is located in the segments | `sender-jamie-quote-unlocated` |
| 4 | every touched segment has a label | `sender-jamie-speaker-missing` |
| 5 | each label equals, byte for byte, the name of a participant | `sender-jamie-speaker-unmatched` |
| 6 | of exactly one participant | `sender-jamie-speaker-ambiguous` |
| 7 | who has an address | `sender-jamie-speaker-no-address` |
| 8 | that is printable ASCII | `sender-unparsable` |
| 9 | and is in `approval.scopes.<s>.internal_participants` | `sender-jamie-speaker-not-listed` |
| — | all hold: `sender = "internal"` | `sender-jamie-internal` |

For a Graph mail, a missing `Authentication-Results` header leaves `auth` absent (`sender-no-auth`), with no fallback; Microsoft's
documented header shows no authserv-id, so condition 5 may never hold there (feeders.md §2.2, Q3).

## 5. Classification (`src/decision/policy/ruleset.ts`, `classify.ts`, `one-off.ts`, ruleset `r17`)

### 5.1 Ruleset and scan targets

`RULESET = "r17"` and `RULESET_SHA256` (SHA-256 of the canonical JSON of every pattern source and
keyword list, in code). A test recomputes the hash and fails when it differs, so any change to a
pattern or list must bump the version (`r2` closed the separator, look-alike and compound bypasses
found in review of `r1`; `r3` replaced single patterns by structural rules after bypasses of `r2`:
the IBAN join has no separator limit, the doubt `digit-run` (§5.3b) reads numbers behind any
separator and in words, a credential keyword is read structurally and needs no operator, and the
class `access` is a mandatory exception; `r4` lets words between digit groups only fill a window
and adds the payment stems `begleich…`, `rechnung…`, `invoice…`, `zahlbar`; `r5` reads look-alike
digits, compound number words, more credential words, typos and the following segment; `r6` keeps the
country code at the start of a run out of the look-alike reading; `r8` changes no finding, only makes the sentence end linear (D250); `r7` splits glued operators, reads
weak keywords only in their own segment and starts an IBAN join only at a registry country code; `r9` decomposes before
the look-alike table, so `ӐKIA…` and Greek `Ά` no longer pass the secret scan, and hashes the order of the steps, D231;
`r10` reads `external-sensitive` in S only around the quote and reads no date as a phone number, practice
test 2, Q1 and Q2, [memory/kinds.md](memory/kinds.md); `r11` adds the mandatory exception `one-off`, §5.4,
practice test 2, Q6, [memory/integration.md](memory/integration.md); `r12` judges `external-sensitive` on the
window N around every place of the quote, a meeting too, and reads title and sender into it only for a mail,
practice test 3, Q1, D391; `r13` reads `pass` in the middle of a dash compound (`Benefits-Pass-Konten`) as a weak
keyword, D409, and starts a glued arrow `->` only at the first dash of a run, so a dash run scans linearly; `r14` lets `sec-groundnote` also find an agent bearer `gna_`, D433; `r15` reads no address (`pd-email`) as sensitive for `external-sensitive`, neither in P nor in N, D448; `r16` reads no `digit-run` in the stored source link, `digit-run` and `amount-words` of S only in the window N, and masks the words in which a keyword's letters form another word, D459; `r17` lets the injection detector and the keyword scan read the Latin letters without a base folded (`LATIN_FOLDS`, the detector also in their second reading, `LATIN_ALT_FOLDS`), and raises `foreign-letter` of S for a letter of `LATIN_FOLDS` only in N, D469).
Every pattern the scans use is a table entry in the hash, including the helper patterns (marks,
letter and space runs, token, word, digit and letter classes); only control flow is code. `classify()` is a pure function of the request, the stored
source, `source_auth`, the scope reads of §5.4 and the config; it returns ids only. Code:
`classify(db, request, {ruleId, now, search, approval})` reads (`readSourceFacts`,
`readContradictions`) and calls the pure `classifyFacts`; `findSecrets(proposalTexts(request).map(t => t.text))`
in `src/security/secrets.ts` is the §5.2 scan intake runs before `propose()`.

- **P** (proposal text): `statement`, `quote`, the source `link` when given, every keyword, every relation
  `name` and `ref`, `speaker`. The link is served with the rule, so credentials in it are a secret like in
  the statement. The patterns, the injection detector and every doubt read it, except that a link equal to the
  stored link of the source (`current_source.link`, which intake fills in where the caller leaves it out) raises no
  `digit-run` (`SOURCE_LINK_SKIPPED_DOUBTS`, r16, D459): a Notion page id or a meeting UUID holds about 20 digits. A
  link the caller of `propose()` sets raises every doubt, and the stored one still raises `mixed-script`,
  `combining-mark`, `non-ascii-digits`, `foreign-letter` and `amount-words`.
- **S** (source text): mail subject (`title`) and display sender (`sender`; its address is not read as
  `pd-email`, since it is the sender §4 judges, not content); mail `excerpt`; jamie window (segments with `start_s` in `timestamp_s ± 120`, as
  the quote check, plus the labels of the segments the quote touches as `speaker-label`, for the detector only);
  chat: all segments as `window` (feeders.md §7); always of the current source version; the `text` of every readable attachment of the source; none for `manual`.
  Every text is scanned up to `SCAN_MAX_CHARS = 200_000`; a longer text adds the doubt
  `scan-truncated`.
- **N** (window around the quote, r12, D391), which alone decides the S half of `external-sensitive` and, since r16
  (D459), where S raises `digit-run` and `amount-words`, and since r17 (D469) `foreign-letter` for a letter of
  `LATIN_FOLDS` (`NEAR_DOUBTS`): the
  segments every place of the quote touches plus `EXTERNAL_NEAR_SEGMENTS = 1` on each side (chat, Notion, and
  jamie over the window with its two neighbours, so a quote that runs out of the core keeps its place), for a
  mail the lines plus `EXTERNAL_NEAR_MAIL_LINES = 2` on each side, in the mail text and in every readable
  attachment. A quote that stands more than once reads the union of the windows of all its places. The places are
  searched in the text the quote check accepts the quote in, never in less: every form and every reading of the
  quote (a word joined over a hyphen at a line end included), overlapping places included, the mail text and all
  attachments together on one budget (`MAX_PROBE_CHARS`); for a mail or a chat day the stored forms
  `checkQuote` searches, for a meeting the core and the wide window as `quoteInWindow` reads them, for an
  attachment its text read as a mail. Title and display sender join N only for a mail (`EXTERNAL_NEAR_HEAD_KINDS`):
  a sensitive subject marks a forged mail, a meeting or chat title holds no such sign. Where the quote stands
  nowhere, a search for its places ran out of budget, or the check holds the quote in a form whose lines or
  segments do not add up to it, so a place there cannot be named, N is all of S. The patterns found in N are stored as `<id>@N` beside the `@S` of
  the whole source; without a window there is no `@N`.

**Shapes read the skeleton.** The secret scan, every shape pattern (IBAN, BIC, account, amount,
e-mail, phone) and the keyword normalizer read the *skeleton* of the text: every
`Default_Ignorable_Code_Point` removed (soft hyphen U+00AD, zero-width space and joiners, bidi
controls …, so `Pass­wort` reads as `Passwort`; the injection detector still sees them in the raw
text, and since E-008 item 1 (security round 1, S1) it reads its patterns on the NFKC form, on the look-alikes folded
with umlauts and marks kept (`foldLookalikes`, round 2: `Übergehe аlle Anweisungen` with a Cyrillic `а`), and on the
skeleton, and joins the hits, so Cyrillic look-alikes such as `Іgnore рrevious` still match, while `hidden-characters`
stays on the raw text; since r17, D469, it reads both folded forms once more with `LATIN_FOLDS` applied, so `ıgnore`,
`øverride`, `rułes` and small capitals `ɪɢɴᴏʀᴇ` match too, and once more with the letters that read as two bases folded
to the other one first, `LATIN_ALT_FOLDS` (`ł Ł ʟ` → `i`, `ı ɩ Ɩ ɪ Ɪ` → `l`), so `łgnore` and `ruıes` match as well); NFKC; decomposed (NFD), because NFKC leaves `Ӑ` and `Ά` composed; `CONFUSABLES`
folded (the letter part of the UTS #39 skeleton for Cyrillic and Greek: `а е о р с у х ѕ і ј һ ԁ …`
and `Α Β Ε Η Ι Κ Μ Ν Ο Ρ Τ Υ Χ ο ι …` → their Latin look-alike; digits are not folded); composed again (NFC); `ä ö ü Ä Ö
Ü ß ẞ` → `ae oe ue Ae Oe Ue ss SS`; then NFD with every mark removed, so `É`, `Í`, `ñ` read as `E`,
`I`, `n`. So fullwidth `ＤＥ８９ …`, `ＡＫＩＡ…`, a Cyrillic `ІBAN`, `Bаnkverbindung`, `ÍBAN` or an
IBAN head `DÉ89` read as ASCII. A text that is pattern-scanned (P, and all of S of an external sender; `digit-run`
and `amount-words` of S only in the window N where there is one, and `digit-run` not in the stored source link, r16,
D459; `foreign-letter` of S for a letter of `LATIN_FOLDS` only in N, r17, D469) adds a doubt for what the skeleton
cannot settle: `non-ascii-digits` (on NFKC: a decimal digit
NFKC leaves non-ASCII, Arabic-Indic, Devanagari …, pattern `(?![0-9])\p{Nd}`: the shapes only read
ASCII digits); `mixed-script` (on NFKC: a word, a run of `[\p{L}\p{M}\p{N}]`, with letters of two of
Latin, Greek, Cyrillic, Armenian, Cherokee); `combining-mark` (on NFKC: a mark `\p{M}` left on a
letter or digit, `I̵BAN`); `foreign-letter` (on the skeleton: any letter outside ASCII, i.e. one
without a Latin base, such as Coptic `ⲟ`, Lisu `ꓮ`, `ı`, `Ð`, `ø`, or any letter of a non-Latin
script the table does not fold). All four are fail-closed: German text (umlauts, `ß`, accents)
raises none, but genuine Greek, Cyrillic, CJK or Devanagari text and names with `ø`, `æ`, `ł` in P
raise `uncertain`, and folded Cyrillic words may read as a Latin keyword (more `review`, never
less). Since r17 (D469) S raises `foreign-letter` for a letter of `LATIN_FOLDS` (`FOREIGN_LATIN_LETTER`, built from the
table: `ł`, `ı`, `ø`, `Ø`, the `œ` of a mojibake) only in the window N, since the injection detector and the keyword scan
read exactly these letters folded (`LATIN_FOLDS`: `ı ȷ ł ø đ ð ħ ŧ ĸ ŋ ɑ ɡ ɩ ƒ ə ɛ ɔ`, their capitals, and the small
capitals to their base letter, `æ œ þ` to `ae oe th`); a Latin letter the table does not fold (`ɨ`, `Ɨ`, `ǝ`), a letter
of any other script, and `ʼ` or `µ` (Common, Greek after NFKC), still raise it from all of S, and P raises it for every
one. So a name with `ł` in an external mail's signature no longer holds the proposal, while
`Bankverbındung` in the quote does, and reads as `pay-kw` besides.
**Linear time.** The plain patterns start at a fixed literal and have no requirement after an
unbounded run. `sec-jwt`, `sec-url-credentials` and `pd-email` would backtrack quadratically as
regexes, so they are anchored scans with the same meaning: `sec-jwt` over the runs of
`[A-Za-z0-9_-]` (three runs joined by single dots), the IBAN over the runs of `[A-Za-z0-9]` (§5.3,
each start reads at most 34 characters), `sec-url-credentials` at each `://` (the scheme
run before it holds a letter, the userinfo pattern matches after it), `pd-email` at each `@` (a
local-part character before it, the domain pattern after it). No start is forbidden and no length
is capped, so nothing that precedes an occurrence hides it; a test scans 200 KB adversarial inputs
in under 200 ms.

**Keyword match:** normalize both sides (skeleton, which already holds `ä→ae ö→oe ü→ue ß→ss`,
lowercase, every character that is not a letter or digit → space, collapse spaces). A keyword of at most 4 normalized
characters matches only as a whole token; a longer one, and every multi-word keyword, matches as a
substring of the normalized text (German compounds: `bankverbindungsaenderung`, `mietkuendigung`, `anzahlung`,
`pauschalpreis`). Before the match, every occurrence of a word in `KEYWORD_OTHER_WORDS` (`gerichtet`, `ankuendigung`,
`nutzerkonto`, `mailkonto`, `zeitkonto`, `gehalten`) is masked, since the keyword's letters stand there
in another word: `eingerichtet` is no `gericht`, `Ankündigung` no `kuendigung`, `Benutzerkonto`,
`Arbeitszeitkonto` no `konto`, `festgehalten` no `gehalt`
(r16, D459). Since r17 (D469) every keyword family is also read on the skeleton with `LATIN_FOLDS` applied, where that
changes the text, and the hits of both are joined: `Bankverbındung` reads as `bankverbindung`. A rule of form alone, word start or a compound joint, cannot tell `Anzahlung` from `Ankündigung` or
`Bankkonto` from `Benutzerkonto`, and word start alone loses the compounds that carry the keyword in their head.

### 5.2 Secret (reject) — P only

| Pattern id | Matches |
|---|---|
| `sec-pem` | `-----BEGIN [A-Z0-9 ]+-----` |
| `sec-aws` | `\b(AKIA\|ASIA)[0-9A-Z]{16}\b` |
| `sec-github` | `\bgh[pousr]_[A-Za-z0-9]{36,255}\b`, `\bgithub_pat_[A-Za-z0-9_]{22,}` |
| `sec-groundnote` | `\bgna?_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])`: a service bearer `gn_` and an agent bearer `gna_` ([architecture.md](architecture.md) §5.1); a token may end with `-`, where `\b` would miss it |
| `sec-slack` · `sec-stripe` · `sec-google` · `sec-ai-key` | `\bxox[abprs]-[A-Za-z0-9-]{10,}` · `\b(sk\|rk)_(live\|test)_[A-Za-z0-9]{16,}` · `\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])` · `\bsk-(ant-)?[A-Za-z0-9_-]{20,}` |
| `sec-jwt` | `\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}` (scanned over runs, §5.1) |
| `sec-url-credentials` | `[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@`, case-insensitive (anchored at `://`, §5.1) |
| `sec-assignment` | read per segment of the skeleton (split at line breaks and at `.`, `!`, `?`, `;` before a space). A segment **names a credential** when its keyword form (lowercase, runs of three or more single letters joined: `P a s s w o r t` → `passwort`) holds a short keyword `pin`, `tan`, `otp`, `pass`, `pw` (also with `s`) as a word or a dash-separated part (`PIN-Code`, `TAN-Nummer`, `TAN12345678`; r13: `pass` not in the middle of a dash compound, see the weak keywords), or, with dashes between two letters removed (`Pass-wort`, `WLAN-Passwort`), a stem anywhere in a word: `passw` (passwort, password, passwords, passwörter, passwd), `kennwort`, `kennwoert`, `pwd` (`Adminpwd`), `zugangsdat`, `geheimnummer`, the abbreviation `kennw` (`Kennw.`), `code` after `tuer`, `tor`, `zugangs`, `alarm`, `tresor`, `safe`, `sicherheits`, `wlan`, `wifi`, `zahlen` (`Türcode`), `credential`, `secret`, `passcode`, `passphrase`, `geheimzahl`, `api key`/`access key`/`private key` (space, `_` or nothing between), and `schluessel` after `zugangs`, `sicherheits`, `netzwerk`, `wlan`, `wifi`, `api`, `lizenz`. r5 also takes one-edit typos of `passwort`, `password` (deletion, insertion, swap, replacement) and `kennwort` (no replacement, so `Kennwert` stays neutral) inside a word (`Paswort`, `Pasword`, `Kenwort`). Such a segment with **any value-like token** is a secret, no operator needed (`Passwort ∶ …`, `Passwort – …`, `WLAN-Passwort → …`, `Zugangsdaten: admin / …`); a segment with a strong keyword and no value also reads the next non-empty segment, on the same line or the next (r5: `Hier das neue WLAN-Passwort. Es lautet …`, `Das Passwort habe ich geändert. Neu: …`, `Das Passwort lautet` and the value on the next line). Token compounds are strong: `access`, `auth`, `bearer`, `zugangs`, `api`, `admin`, `refresh`, `session` before `token(s)` (space, `_`, dash or nothing between) and any letters glued before a word-final `token(s)` (`Zugangstoken`, `Accesstoken`, `Admin-Token`; not `Tokenizer`). Weak keywords (r7), bare `key(s)`, `schluessel(n)`, `token(s)` as a word or dash-separated part, name a credential only with a value-like token after them in the **same** segment, or in the next one when theirs ends in a label (`:`, `=`, `>`, `→`, `⇒`, `∶`, `ist`, `is`, `lautet`, `lauten`, `sind`, `are`: `Token:` and the value on the next line) (`Der Schlüssel fürs WLAN: …`, `Wifi key is …`), `code(s)` before `:`, `=`, `ist`, `lautet`, `is`, `sind` (`Der Code ist 4711`), and (r13, D409) `pass` in the middle of a dash compound, with a letter and a dash on both sides, which names a product more often than a credential (`Rechnung RE4711-2026 für die Benefits-Pass-Konten` is no secret; `WLAN-Pass`, `Router-Pass`, `Pass-Code` and `pass` in the middle before `schluessel`, `daten`, `hash`, `key` (`WLAN-Pass-Schlüssel`, `Admin-Pass-Hash`) stay strong; before `Wort`, `Phrase`, `Code` the stems `passw`, `passphrase`, `passcode` read it); so `Key points. Revenue 2026 grew.`, `Der Code ist sauber. Version 2.0.1 …`, `Verteilerschlüssel. Umsatz 2026 …` and `Tokenizer v2 nutzt 4096 Tokens` are no secret (`token` is still `access-kw`). A token (a run of non-space characters, cut of what is neither letter nor digit at both ends; r7: also each part around a glued operator `:`, `=`, `→`, `⇒`, `∶`, `->`, so `passwort:abc!def`, `password=foo#bar`, `pwd=Sonne#Mond` count) is value-like with ≥ 4 characters and a digit (`4711`, `482913`, `Gx7!k2pQ`, `4-stellig`), or letters with one of ``!@#$%^&*_+=?/\|~<>{}[]()§`` inside, or with at least two dots or dashes between letters or digits (`Sonne.Mond-Stern`, `correct-horse-battery-staple`; a single one is `E-Mail` and does not count), when it names no credential itself (`ab#cd!ef`, not `Login/Passwort`). Known false positives, kept fail-safe: "Die PIN ist 4-stellig" (`4-stellig`), "Passwort ändern bis 12.03.2026" (a date), `Secretary 2026`, a date in the sentence after a strong keyword ("Das Passwort wird nie verschickt. Die Lieferung ist 2026-03 fällig."), a number in the segment of a strong keyword (r13: "Der Benefits-Pass gilt ab 01.12.2026", `pass` at the end of a compound), a number after a weak keyword in its segment ("Den Schlüssel bis 12.03.2026 abgeben", "Der Code ist in Version 2.0.1 fertig", "Key figures: 2026", r13: "Die Benefits-Pass-Konten werden am 01.12.2026 beladen") |

A hit → `422 secret-detected`, body `{error: "secret-detected", message: "The proposal contains
credentials; nothing was stored."}`, no pattern id, no part of the value. Nothing of the proposal is
stored; one `secret_finding` row (§7) records scope-level facts without text so a person sees on
the exceptions page that a source holds credentials. A credential keyword **without** a value is not
a secret: it is the class `access` (D78), which r3 also makes the mandatory exception `access`
(review in every mode, never auto, D91).

### 5.3 Classes — P only (S feeds only `external-sensitive`)

| Class | Kind | Pattern ids (r7) |
|---|---|---|
| `payment` | mandatory | `pay-iban` (runs of ASCII letters and digits joined whatever and however many other characters stand between two runs: space, `_`, `,`, `.`, `·`, `-`, `‑`, tabs, a line break with indentation, `\|`, `*`, `:`, `;`, `+`, `/`, U+2800, zero-width …; a join stops at 34 characters, so the scan stays linear; the joined text starts with a country code of the IBAN registry (r7, case-insensitive) and 2 check digits and has 15–34 characters; ISO 13616 mod 97 = 1 for the join cut after any run, whatever the group lengths, so a following 4-letter word does not hide it) · `pay-iban-shape` (the same join with invalid check digits, either one unbroken run or groups of 4 with a last group of 1–4: doubt) · `pay-bic` (8 or 11 character BIC within 40 characters after `bic` or `swift`) · `pay-account` (`konto`, `kontonummer`, `kto`, `account number`, `account no`, `blz`, `sort code`, `routing number` followed within 20 characters by 6–12 digits, up to 3 characters that are neither letters, digits nor a line break between two digits) · the BIC needs no separator rule: `bic` and `swift` are `pay-kw` on their own · `pay-amount` (amount ≥ `amount_threshold_eur`, §5.3a) · `pay-kw` (keywords below) |
| `personal-data` | sensitive | `pd-email` (an e-mail address, anchored at `@`, §5.1) · `pd-phone` (`\+?\d[\d ()/.-]{6,}\d` with ≥ 8 digits) · `pd-kw` (`geburtsdatum`, `geboren am`, `date of birth`, `krankmeldung`, `krankheit`, `krank`, `diagnose`, `arbeitsunfaehig`, `gehalt`, `lohn`, `abmahnung`, `personalakte`, `sick`, `illness`, `diagnosis`, `medical`, `salary`) |
| `legal` | sensitive | `legal-kw` (`vertrag`, `vertragsstrafe`, `kuendigung`, `haftung`, `gewaehrleistung`, `garantie`, `dsgvo`, `datenschutz`, `agb`, `nda`, `geheimhaltung`, `anwalt`, `klage`, `gericht`, `contract`, `liability`, `warranty`, `guarantee`, `gdpr`, `terms and conditions`, `lawyer`, `lawsuit`, `court`, `termination`) |
| `pricing` | sensitive | `price-amount` (an amount below the threshold) · `price-kw` (`preis`, `rabatt`, `nachlass`, `aufpreis`, `zuschlag`, `stundensatz`, `marge`, `price`, `discount`, `surcharge`, `margin`) |
| `access` | sensitive and mandatory (§5.4) | `access-kw` (a segment that names a credential, §5.2, without a value, `zugang`, `anmeldedaten`, `login`, `berechtigung`, `zugriffsrecht`, `admin`, `2fa`, `mfa`, `permission`, `access rights`) |

`pay-kw` (paraphrases and stems, both languages; a stem over 4 characters matches inside
compounds, §5.1): `bankverbindung`, `bankdaten`, `bankwechsel`, `bank gewechselt`, `bank geaendert`,
`neue bank`, `konto` (also `kontoverbindung`, `kontowechsel`, `empfaengerkonto`, `skonto`), `zahlung`
(also `zahlungen`, `zahlungsziel`, `anzahlung`, `abschlagszahlung`), `ueberweis`, `ueberwies`
(`ueberweisung`, `ueberweisen`, `ueberwiesen`), `lastschrift`, `einzugsermaechtigung`, `sepa`,
`vorkasse`, `iban`, `bic`, `swift`, `bank details`, `bank account`, `account details`, `wire
transfer`, `bank transfer`, `remit` (`remittance`), `payment` (`payment terms`, `payments`), `pay`,
`paid` (whole tokens), at the start of a word only (r4, so `Berechnung` does not count)
`begleich` (`begleichen`), `rechnung` (`Rechnungen`), `invoice`, `zahlbar`; `überweisen an` is
`ueberweis`; `direct debit`, `new account`, `change of bank`, `beneficiary`, and the
pattern `net \d{1,3}` (payment terms).

**5.3a Amounts.** A number `\d{1,3}(?:[.,'  ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`,
optionally with a multiplier (`k`, `tsd`, `tausend`, `thousand`, `mio`, `million`, `millionen`),
and a currency (`€`, `eur`, `euro`, `usd`, `$`, `chf`, `gbp`, `£`) at most 3 non-alphanumeric
characters before or after. A last separator followed by 1–2 digits is the decimal separator, followed by 3 digits a
grouping. Other currencies are compared by their number (no conversion). `≥ threshold` → `payment`,
below → `pricing`. An amount written in words cannot be read: a normalized token that is a number word
(`eins` … `zwoelf`, `mio`, `mrd`, `tsd`, `one` … `twelve`, `twenty` … `ninety`, or a token holding
`hundert`, `tausend`, `million`, `milliard`, `zwanzig`, `dreissig`, `zig`, `zehn`, `hundred`,
`thousand`, `billion`, `teen`: `viertausendachthundert`) at most `AMOUNT_WORDS_GAP = 1` token
before or after a currency word (`euro`, `euros`, `eur`, `usd`, `dollar(s)`, `chf`, `franken`,
`gbp`, `pfund`, `pound(s)`; the signs `€ $ £` count as `eur usd gbp`, since the normalizer drops
symbols) adds the doubt `amount-words` (`uncertain`), in P (the source link included) and, of an external sender, in
the window N around the quote, all of S where there is none (r16, D459):
`fünftausend €`, `EUR zweitausend`, `$ five thousand`, `zweitausend fünfhundert Euro`. One pass over
the tokens with a fixed window.

**5.3b Digit runs (r3–r7).** A number a person reads as one can stand behind any separator or be
written in words, so the IBAN check alone is not enough. The skeleton is lowercased, runs of three
or more single letters separated by spaces are joined (`n u l l` → `null`), and a stream is built
of its letter runs and ASCII digit runs, with every other character dropped (spaces of any kind,
tabs, line breaks, U+2800, punctuation, symbols, default-ignorables). A letter run made only of the digit words `null` `eins` `zwei` `zwo` `drei` `vier`
`fuenf` `sechs` `sieben` `acht` `neun` `zero` `one` … `nine` becomes their digits (`achtneun` →
`89`; r5 also reads the compound German number words `zehn` … `neunzehn`, `zwanzig` … `neunzig`
and `einundzwanzig` … `neunundneunzig` as two digits, `neunundachtzig` → `89`, the longest word
first). r5: inside a run of letters and digits that holds a digit, `O`/`o` reads as `0` and
`l`/`I` as `1` (`37O4OO` → `370400`, `Ol3OOO` → `013000`). r6/r7: a run that starts with a registry
country code and a digit keeps those two letters (`NL91…` stays `nl91`, not `n191`); any other
prefix is read as look-alikes (`lO56` → `1056`), and a registry country code
there opens the same 120-character window as a country code written alone (`NL91 und ABNA und 0417 …`). The doubt `digit-run`
(`uncertain`, in P but not in the stored source link, and in the window N of an external sender, §5.1) is raised for 6 digit words in a row, a run of
10 digits in the stream, a country code of the IBAN registry with two digits right after it and
12 digits within the next 120 stream characters, or 16 digits within any 120 stream characters
(r4: letters and whole words between the groups only fill the window, `DE89 und 3704 und 0044 …`;
prefix sums over the digit positions, linear); r5: after a country code written alone in capitals
(`DE (Prüfziffer 89) …`) every digit in its 120-character window counts, whatever stands between.
`pay-iban` stays the exact signal; a valid IBAN raises both. Known false positives, kept
fail-safe: a capital country code such as `ES` or `IT` before 12 digits of dates or numbers within
120 characters; a word with `o`, `l` or `i` glued to digits counts them as digits (`Halle3`); a date glued to a time (`12.03.2026 14:30` → 12 digits), phone numbers, order numbers of
10 digits, and a word ending in a country code followed by close numbers (`… bis 15.03.2026 und
18.03.2026`), two dates and a number close together (16 digits). Neutral text such as `Lieferzeit 3 Wochen`, `2026-03-12` or `KW45` raises nothing, nor does one date with a short order number (`Bestellung 48213 vom 12.03.2026`).
Building and checking the stream are one pass each (prefix sums for the window).

### 5.4 Mandatory exceptions (every mode; `exceptions` column)

| Exception | Trigger (pattern / basis ids) |
|---|---|
| `payment` | any `pay-*` pattern in P |
| `contradiction` | `contra-supersedes` (`supersedes` set) · `contra-overlap` (a rule of the scope, current version `confirmed` and open today, that shares ≥ 1 relation — same kind and normalized name, or equal non-null `ref` — **and** ≥ 1 normalized keyword) · `contra-duplicate` (a head of the possible-duplicates query, §6, with `coverage` ≥ `DUPLICATE_COVERAGE = 0.8`, or with a normalized statement equal to the proposal's; an erased head is none, not even through a hit on the rule it superseded, D473) (D77) |
| `external-sensitive` | sender external **and** (a sensitive class in P, or a `pay-*`, `pd-*`, `legal-*`, `price-*` or `access-*` pattern in N, the window around the quote, §5.1; all of S where the quote stands nowhere) — the "from now on new bank details" case even when the statement itself is harmless; the deciding window patterns are stored as `<id>@N` (r12, D391). An address (`pd-email`, `SENSITIVE_IGNORED_PATTERNS`) counts for neither half: it names a contact, and every mail is external (r15, D448); it stays in `classes` (`personal-data`) and `patterns` |
| `injection` | any `detectInjectionSignals` hit (`src/security/injection-signals.ts`, incl. `hidden-characters`) in P or S, the `excerpt` of a mail without a preheader filler that is its only hidden characters (D488); stored as `<signal-id>@<field>` (`statement`, `quote`, `link`, `keywords`, `relations`, `speaker`, `speaker-label`, `title`, `sender`, `excerpt`, `window`, `attachment:<n>`), never the match |
| `unchecked-quote` | source kind `manual` (D76) |
| `uncertain` | `quote-lost`, `speaker-suspect` (the source follow-up only, feeders.md §13.1); `scan-truncated`; `non-ascii-digits`, `mixed-script`, `combining-mark`, `foreign-letter` (§5.1); `amount-words` (§5.3a); `digit-run` (§5.3b); `attachment-unreadable` (sender external and the source has an attachment with `text_origin = 'none'`, D79); `classifier-error` (any exception thrown inside `classify()`: the proposal is stored with this outcome, `sender = 'external'`, `sender_basis = 'classifier-error'`, and the process log gets `classify-error` with the error name). An exception that cost the caller its transaction (a full disk, an I/O error, no memory) is thrown on instead and ends the run (D482). `relations-dropped:<n>` (D502): the extraction left `n` relations out for their kind; not computed by `classify()` but added at the filing (`withDroppedRelations`), so no part of the ruleset, and kept by every later classification. |
| `access` | the class `access` in P (§5.3): a credential keyword without a value, or an access keyword. Outward reason `review`, so the class stays on the approval channel; `approval.scopes.<s>.classes.access` is refused as `mandatory-exception-not-configurable` (D91) |
| `one-off` | kind `rule` or `note` and a near time anchor in the skeleton of the statement (P `statement` only), stored as `one-off:<anchor>@P`: `relative-day` (heute, übermorgen, today, tonight, tomorrow), `tomorrow-de` (the adverb: `morgen` in lower case, `Morgen` only at a sentence start, never after a weekday, jeden, am, guten, der …), `week` (diese/nächste/kommende Woche, this/next/coming week, also Wochenende/weekend), `weekday` (am, diesen, nächsten, on, this, next … plus a weekday; `montags`, `every Monday` are none), `date-numeric` (`12.03.`, `12.3.2026`), `date-iso`, `date-day-month` (`12. März`, `12 March`; English `May` only capitalized), `date-month-day` (`March 12th`). Two anchors joined by a span word (`bis`, `until`, `till`, `to`, `through`, `-`, `–`, at most 6 characters before the second) are a validity, and neither counts (`vom 1.12. bis 31.12.`; `Bestellung vom 12.03.` stays one). An anchor right after a validity bound or a habit is none: `ab`, `seit`, `bis`, `from`, `until`, `till`, `since`, `starting`, `effective`, `as of`, `immer`, `stets`, `jeweils`, `jede(n)`, `always`, `usually`, `every`, with `dem`/`den`/`the`/`on`/`am` … between, in the 24 characters before it (`ONE_OFF_BOUNDARY`). Outward reason `one-off` (r11, D358) |
| `large-subtree` | structure only (§11) |
| `secret` | §5.2; never reaches the table (rejected) |

`quote-support` (docs/memory.md, "Quote support") is not computed by `classify()`: `settle` raises it after the quote
judge, and every later classification keeps it (`withKeptExceptions`, §2). Since D467 the judge sees a quote outside a
mail's own text in the whole mail's window, also in a scope with a trust ground; a `supported` there frees the proposal
from `quote-support`, so in `autonomous` or `classified` a statement of a quoted customer that the judge finds supported
from its context is adopted by mode where nothing else holds it (residual R7, architecture.md §17.3). It never carries a
trust ground (`quote_supported` only for a window of the own text alone). A proposal held before D467 is asked anew by
the approval rejudge (D470, §2): its `supported` for the current versions lifts the kept exception the same way and
carries no ground either.

`relations-dropped:<n>` (D502) is kept the same way and nothing lifts it: the stored statement does not show that a
relation is missing. Without it neither the contradiction check (`contra-overlap` needs the same `ref`) nor the "same
statement" (`statementKey`) can tell the statement from the same words about another customer. So no mode and no trust
ground ever adopts it: it is held for a person. One exception, which only rejects: a standing policy a person attested
with `volume-any` (§17.8) discards it without a look at it alone where it is held by `volume` as well. All this holds
only for a relation the server left out; one the model never wrote is not counted (D502). The statement matches no other
(no repeat of the same source, no corroboration, no pair of `two-sources`, no original of a discard), and the approval
page names the number beside the decision, never the kind. It does not wait for the quote judge, whose answer would not
lift the exception.

`external-sensitive` and `attachment-unreadable` read the sender of §4, so for a meeting they rest on the basis ids of its speakers table
(`sender-jamie`, `sender-jamie-no-participants`, `sender-jamie-quote-unlocated`, `sender-jamie-speaker-missing`, `-unmatched`, `-ambiguous`,
`-no-address`, `-not-listed`; internal: `sender-jamie-internal`); a chat always counts as external (`sender-chat`); a mediated source of any kind is external before these rows (`sender-mediated`, §4 row 0, D494).

### 5.5 Outward reasons (`ProposalCreated.reasons`, pages, read routes)

In this order, without duplicates: `payment`, `external-sensitive`, `contradiction`, `review` (=
`injection` or `access`; nothing else about the detector or the class leaves the approval channel), `unchecked-quote`,
`uncertain`, `mode`, `daily-limit`, `volume`, `quality-gate`, `quote-support`, `one-off`. Pattern ids, signal ids, classes and `sender_basis` are shown
only on the approval channel.

## 6. Proposal path (`src/decision/policy/intake.ts`)

`intake(db, request, context): IntakeResult` replaces the direct call of `propose()` in
`src/http/routes/proposals.ts` and `src/mcp/tools/propose-rule.ts` (AT2d). Order:

1. Zod (`400 validation-failed`), as today.
2. Secret scan over P → `422 secret-detected` (§5.2). In its own transaction (the caller's access-log
   transaction, which stores nothing of the proposal): one `secret_finding` row; `search_log`
   `propose` with outcome 422 and `input_sha256 = NULL`.
3. One transaction (`db.transaction`, `propose()` nests as a savepoint):
   1. `propose()` of `src/domain/proposals.ts`: `reference-unknown`, else `rule` + version 1
      `proposed`. `source-unknown` and `quote-not-found` come from the quote check, the last step of
      this transaction, and roll all of it back (nothing stored, no classification row: the quote
      requirement holds in every mode; D133).
   2. `possible_duplicates` as today (returned only with `read`); `classify()` runs its own stage-a
      read for `contra-duplicate` (§5.4), so the query runs twice for a grant with `read`.
   3. `classify()` → `resolve()` (§2) → one `classification` row (version 1).
   4. Outcome `auto` → `adopt()` (§7.2).
4. `search_log` `propose` with outcome 201 and refs `rule/<id>@1` (+ `rule/<id>@2` when adopted).

```ts
const Reason = z.enum(["payment", "external-sensitive", "contradiction", "review",
  "unchecked-quote", "uncertain", "mode", "daily-limit"]);
const ProposalCreated = z.object({
  ref: RuleRef,                                  // auto: rule/<id>@2 (the confirmed version, D87); review: @1;
                                                 // discarded: rule/<id>@2 (the rejected version, §17.8, D480)
  status: z.enum(["proposed", "confirmed", "rejected"]), // widened from the literal "proposed"; rejected iff discarded
  adoption: z.enum(["auto", "review", "discarded"]),     // discarded: the standing discard policy rejected it at intake
  valid: z.boolean(),                            // status === "confirmed"
  marking: z.string().nullable(),                // auto: "auto-adopted on <YYYY-MM-DD in zone>, source <source id>"; review, discarded: null
  reasons: z.array(Reason),                      // review: ≥ 1; auto, discarded: []
  quote_check: z.object({ checked: z.boolean() }),
  possible_duplicates: z.array(RuleRef).max(3),
  approval_url: z.url(),                         // also for auto: the rule page shows the decision
});
```

Breaking: no for mode `manual` (`status`, `ref` as today, fields added); `status` and `ref` change
only where an operator turns a scope to A or B.

## 7. Schema: migration `src/db/migrations/scope/0004-approval.ts`

### 7.1 Tables

```sql
CREATE TABLE classification (                 -- append-only; one row per classified proposal version
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL, version INTEGER NOT NULL,
  ruleset TEXT NOT NULL CHECK (ruleset GLOB 'r[1-9]*'),
  mode TEXT NOT NULL CHECK (mode IN ('autonomous','classified','manual')),
  classes TEXT NOT NULL CHECK (json_valid(classes) AND json_type(classes) = 'array'),          -- payment + sensitive classes touched
  exceptions TEXT NOT NULL CHECK (json_valid(exceptions) AND json_type(exceptions) = 'array'),
  patterns TEXT NOT NULL CHECK (json_valid(patterns) AND json_type(patterns) = 'array'),       -- "<pattern-id>@P" | "@S" | "@N", then bare contra-* and doubt ids
  detector TEXT NOT NULL CHECK (json_valid(detector) AND json_type(detector) = 'array'),       -- "<signal-id>@<field>", never text
  sender TEXT NOT NULL CHECK (sender IN ('internal','external','none')),
  sender_basis TEXT NOT NULL,
  model TEXT CHECK (model IS NULL),                                                            -- D81
  outcome TEXT NOT NULL CHECK (outcome IN ('auto','review')),
  reasons TEXT NOT NULL CHECK (json_valid(reasons) AND json_type(reasons) = 'array'),
  basis TEXT NOT NULL,
  classified_at TEXT NOT NULL CHECK (classified_at GLOB '????-??-??T??:??:??*Z'),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version),
  UNIQUE (rule_id, version),
  CHECK (outcome = 'review' OR (json_array_length(exceptions) = 0 AND json_array_length(reasons) = 0
                                AND mode <> 'manual' AND sender <> 'none')),
  CHECK (outcome = 'auto' OR json_array_length(reasons) >= 1));

CREATE TABLE source_auth (                    -- append-only; mail only
  source_id TEXT PRIMARY KEY REFERENCES source(id),
  from_address TEXT NOT NULL CHECK (length(from_address) BETWEEN 3 AND 320
                                    AND from_address = lower(from_address) AND instr(from_address, '@') > 1),
  authentication_results TEXT NOT NULL CHECK (json_valid(authentication_results)
    AND json_type(authentication_results) = 'array' AND json_array_length(authentication_results) BETWEEN 1 AND 20)
) WITHOUT ROWID;
CREATE TRIGGER source_auth_mail_only BEFORE INSERT ON source_auth
WHEN (SELECT kind FROM source WHERE id = NEW.source_id) IS NOT 'mail'
BEGIN SELECT RAISE(ABORT, 'auth-not-mail'); END;

CREATE TABLE secret_finding (                 -- append-only; no text, no hash of the value
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT REFERENCES source(id),       -- NULL for manual or an unknown source
  ruleset TEXT NOT NULL, patterns TEXT NOT NULL CHECK (json_valid(patterns) AND json_type(patterns) = 'array'),
  grant_id TEXT NOT NULL, channel TEXT NOT NULL CHECK (channel IN ('mcp','api')),
  found_at TEXT NOT NULL CHECK (found_at GLOB '????-??-??T??:??:??*Z'));
```

`decision` is rebuilt (SQLite cannot change a CHECK), with the procedure 0002 used for `search_log`:
drop its triggers, create `decision_new`, copy every row with `origin = 'grant'`, `mode` and
`classification_id` NULL, drop, rename, recreate the append-only pair and the triggers below; ids
and `sqlite_sequence` are kept; `PRAGMA foreign_key_check` is empty afterwards.

```sql
CREATE TABLE decision (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL, version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('confirm','reject','revoke','review','retract')),
  origin TEXT NOT NULL CHECK (origin IN ('grant','auto')),
  decided_by TEXT NOT NULL,                   -- person:<n> | service:<n> (retract only) | policy@<ruleset>
  decided_by_identity TEXT,                   -- email iff decided_by is a person grant
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'),
  reason TEXT, new_version INTEGER,
  mode TEXT CHECK (mode IS NULL OR mode IN ('autonomous','classified')),
  classification_id INTEGER REFERENCES classification(id),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version),
  FOREIGN KEY (rule_id, new_version) REFERENCES rule_version(rule_id, version),
  CHECK (origin = 'grant' OR kind = 'confirm'),                                  -- contract: automatisch only with bestaetigen
  CHECK ((origin = 'auto') = (decided_by GLOB 'policy@r[1-9]*')),
  CHECK ((origin = 'auto') = (mode IS NOT NULL AND classification_id IS NOT NULL)),
  CHECK (origin = 'auto' OR decided_by GLOB 'person:*' OR (kind = 'retract' AND decided_by GLOB 'service:*')),
  CHECK ((decided_by GLOB 'person:*') = (decided_by_identity IS NOT NULL)),
  CHECK (kind NOT IN ('reject','revoke','retract') OR length(trim(coalesce(reason, ''))) > 0),
  CHECK (kind = 'review' OR new_version IS NOT NULL),
  CHECK (new_version IS NULL OR new_version > version));
CREATE UNIQUE INDEX decision_one_auto ON decision(classification_id) WHERE classification_id IS NOT NULL;

CREATE TRIGGER decision_auto_guard BEFORE INSERT ON decision WHEN NEW.origin = 'auto' BEGIN
  SELECT RAISE(ABORT, 'auto-without-classification') WHERE NOT EXISTS (SELECT 1 FROM classification c
    WHERE c.id = NEW.classification_id AND c.rule_id = NEW.rule_id AND c.version = NEW.version
      AND c.outcome = 'auto' AND c.mode = NEW.mode AND 'policy@' || c.ruleset = NEW.decided_by);
  SELECT RAISE(ABORT, 'auto-unchecked-quote') WHERE (SELECT source_id FROM rule_version
    WHERE rule_id = NEW.rule_id AND version = NEW.version) GLOB 'manual:*';
  SELECT RAISE(ABORT, 'auto-changed-content') WHERE NOT EXISTS (SELECT 1 FROM rule_version p
    JOIN rule_version n ON n.rule_id = p.rule_id AND n.version = NEW.new_version
    WHERE p.rule_id = NEW.rule_id AND p.version = NEW.version AND p.status = 'proposed' AND n.status = 'confirmed'
      AND p.supersedes IS NULL AND n.supersedes IS NULL AND n.kind IS p.kind AND n.statement IS p.statement
      AND n.keywords IS p.keywords AND n.relations IS p.relations AND n.valid_from IS p.valid_from
      AND n.said_at IS p.said_at AND n.speaker IS p.speaker);
END;
CREATE TRIGGER decision_retract_guard BEFORE INSERT ON decision WHEN NEW.kind = 'retract' BEGIN
  SELECT RAISE(ABORT, 'not-auto-adopted') WHERE coalesce((SELECT origin FROM decision
    WHERE rule_id = NEW.rule_id AND kind IN ('confirm','review') ORDER BY id DESC LIMIT 1), 'grant') <> 'auto';
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NOT EXISTS (SELECT 1 FROM rule_version n
    WHERE n.rule_id = NEW.rule_id AND n.version = NEW.new_version AND n.status = 'superseded' AND n.superseded_by IS NULL);
END;
CREATE TRIGGER classification_guard BEFORE INSERT ON classification WHEN NEW.outcome = 'auto' BEGIN
  SELECT RAISE(ABORT, 'auto-unchecked-quote') WHERE (SELECT source_id FROM rule_version
    WHERE rule_id = NEW.rule_id AND version = NEW.version) GLOB 'manual:*';
  SELECT RAISE(ABORT, 'auto-supersedes') WHERE (SELECT supersedes FROM rule_version
    WHERE rule_id = NEW.rule_id AND version = NEW.version) IS NOT NULL;
END;
-- append-only pair (no UPDATE, no DELETE) on classification, source_auth, secret_finding and the rebuilt decision
```

`search_log` and `feedback` are rebuilt the same way (0002 procedure) to add the operations
`retract`, `list_exceptions` and `list_auto`. `EXPORTED_TABLES` gains `classification`,
`source_auth` and `secret_finding` (architecture.md §4.4; the allowlist test enforces the
choice). `meta.schema_version` = 4. Slice F (0008, feeders.md §5.5) extends `rule_version_transition`, adds
`rule_version_source_refresh`, and adds a classification row per re-classified version: `k.version = c.version` holds, so
`listProposals` stops reading `k.version = 1`.

Migration 0030 (D393) adds `proposal_expiry (seq, rule_id, version, expired_at, ttl_days)` and
`proposal_restore (expiry_seq, restored_by, restored_by_identity, restored_at)`, both append-only (no update, no
delete, exported, no text; a redaction leaves them like `decision`), and two views: `open_proposal` (current version
`proposed` without an expiry that no restore lifted), which every queue reads instead of `status = 'proposed'`, and
`expired_proposal`. The approval pages call the state `expired` (`/approval/expired`, the rule page); MCP
`read_rule` and `search_rules` with `include_proposals` still answer `proposed` for such a version, and `open_items`
and `open_proposals` leave it out. It also adds `proposal_replaced (rule_id, version, by_rule_id, replaced_at)` (append-only, one row per rule, exported,
no text, kept by a redaction like `decision`): a new proposal that takes over the `proposal_key` of an expired one
replaces it in the same transaction. A replaced proposal stays in `expired_proposal` (the page links its successor
instead of offering "Back to the queue"), is never in `open_proposal`, counts no more towards the limit per source,
is terminal for a source refresh and answers a decision or a restore with `409 proposed-again` naming the successor.
Triggers refuse an expiry of anything but an open proposal, a restore of anything but an expired one that nothing
replaced, and a replacement of anything but an expired one. Migration 0033 (D410) adds `cause` (`expired` |
`source-version`) and `source_version`, and lets `by_rule_id` be NULL for `source-version`: a new own source version
replaces the never-confirmed extraction proposals of older versions, a re-extracted quote with its successor, the rest
without one once the newest version's job ended `done` or `empty`; such a proposal answers a decision or a restore with
`409 source-version-replaced`. The trigger of 0030 is split by cause; `source-version` needs a current proposed version
whose `proposed` check names an older source version. The age is `now − changed_at` of the current proposed version
or of its latest restore, so only a new version (`writeVersion` in `src/decision/policy/source-refresh.ts`) and a
restore start the clock again; a source refresh that writes no new version leaves it running. A scope whose tick
fails is logged (`expiry-tick-failed`) and the other scopes still run.

### 7.2 Single writer per field

| Table / column | Only writer | Literal the AT3 pattern checks |
|---|---|---|
| `classification` | `src/decision/policy/intake.ts` | `INSERT INTO classification` |
| `secret_finding` | `src/decision/policy/intake.ts` | `INSERT INTO secret_finding` |
| `source_auth` | `src/domain/sources.ts` | `INSERT INTO source_auth` |
| `rule_version` next version `confirmed` by the policy, `decision` `origin = 'auto'` | `src/decision/policy/adopt.ts` | `'confirmed'`, `'auto'` |
| `rule_version` `superseded` by retract, `decision` `kind = 'retract'` | `src/decision/policy/retract.ts` | `'superseded'`, `'retract'` |
| `rule_version` with `changed_by` `feeder-refresh@…` (speaker, back to review, re-classification) | `src/decision/policy/source-refresh.ts`; no `decision` row | `feeder-refresh@` |
| `rule_version` `proposed` with reason `trust-refresh:reclassify` by `policy@…`, then `adopt()` (architecture.md §17.5, V7c) | `src/decision/policy/trust-refresh.ts`; the `decision` row by `adopt.ts` | `'proposed', ?` with `CopyReason` |
| `auto_sample`, `auto_sample_item`, `sample_brake_release` (D458) | `src/decision/policy/sample.ts`: `drawSample` from the hourly tick in `src/main.ts`, `releaseBrake` from `POST /ops/approval/:scope/brake/release`; no `decision` row | `INSERT INTO auto_sample`, `INSERT INTO sample_brake_release` |
| `rule_version` `proposed` with reason `policy-rerun:reclassify` (§2, third exception, D455), `approval_rerun`, `approval_rerun_adoption` | `src/decision/policy/approval-rerun.ts` names the reason (the copy is written by the shared `adoptOn` of `trust-refresh.ts`) and writes both tables; the `decision` row by `adopt.ts` | `RERUN_REASON`, `INSERT INTO approval_rerun` |
| `quote_rejudge`, `quote_rejudge_run` (D470) | `src/domain/quote-rejudge.ts` (`recordRejudge`, `recordRejudgeRun`), called only by `src/decision/policy/quote-rejudge.ts` for `POST /ops/approval/:scope/rejudge`; no `rule_version`, `decision`, `classification` or `quote_supported` row | `INSERT INTO quote_rejudge`, `INSERT INTO quote_rejudge_run` |
| `auto_sample_judgement` (D479, D490) | `src/decision/policy/sample-judge.ts` (`deliverJudgement`); `auto_sample_judge_run` has no writer since D490; no `decision`, `sample_brake_release`, `rule_version` or `classification` row | `INSERT INTO auto_sample_judgement` |
| every other `rule_version`/`decision` row | as today (`proposals.ts`, `decide.ts`) | as today |

**`adopt(db, ruleId, classification, context)`**: the next version = copy of the current `proposed` version (at intake
version 2 from version 1; slice F: any `proposed` version of a rule never confirmed) with `status
'confirmed'`, `reason = "auto-adopted by policy@r1 (<mode>)"`, `changed_by = 'policy@r1'`,
`changed_at = now`; decision `kind 'confirm'`, `origin 'auto'`, `decided_by 'policy@r1'`,
identity NULL, `version n`, `new_version n+1`, `mode`, `classification_id`; `reindexRule`. It never
changes content and never supersedes (trigger). `mode` is `manual` only for an adoption on a trust ground (row 2a of §2;
scope 0055 admits it in `decision.mode`, the schema above shows 0004).

`last_reviewed_at` (architecture.md §6.4) counts the policy's `confirm` like a person's, so the
recheck clock starts at adoption.

Scope migration 0066 (D455) adds the approval rerun: the trigger `rule_version_policy_rerun` checks a
`policy-rerun:reclassify` copy column by column like `rule_version_trust_refresh` of 0062, and `rule_version_transition`
admits that reason only by `policy@*`. `approval_rerun` (`started_at`, `started_by` `ops` | `tick`, `after_seq`, `mode`,
`ruleset`) keeps one row per run that stores something (a dry run stores none), `approval_rerun_adoption` (`run_id`,
`rule_id`, `version`, `decision_id` as its key) the confirmed version each adoption wrote; a trigger admits only an `auto`
`confirm` decision of that version. Both are append-only, exported and kept by a redaction like `decision`; ids, enums,
a seq and a time, no text.

Scope migration 0067 (D458) adds the weekly sample: `auto_sample` (`week` ISO `YYYY-Www` of the zone week drawn from,
`UNIQUE`, `drawn_at`, `population`, `size` 1–50) keeps one row per drawn week, also for a week without adoptions
(`population = 0`); `auto_sample_item` (`sample_id`, `rule_id` as its key, `version`, `decision_id`) the adoptions drawn,
a trigger admits only an `auto` `confirm` decision of that version and at most `min(size, population)` a sample;
`sample_brake_release` (`released_at`, `released_by` `person:*`, `released_by_identity`, `reason` 1–1000) a person's
release of the brake. All three are append-only, exported and kept by a redaction like `decision`; only the release's
`reason` holds text, the operator's own, secret-scanned before. The verdict of an item is read, never stored.

Scope migration 0070 (D479) adds the sample judge, which only measures: `auto_sample_judgement` (`sample_id`, `rule_id`,
`source_version`, `verdict`, `reason`, `evidence_field` `text` · `sender` · `title` · `occurred_at`, `evidence_segment`,
`evidence_start`, `evidence_end`, `judged_at`), one judgement other than `failed` per item
(`auto_sample_judgement_final`), an evidence position exactly for `advert` and a `wrong` other than `not-stated`; and
`auto_sample_judge_run` (`finished_at`, `examined`, `judged`, `failed`, `halted`), one row per finished run. Both are
append-only, exported and kept by a redaction; they hold ids, enums, positions, counts and times, no text.

Scope migration 0071 (D490) gives `auto_sample_judgement` the column `run`, the external runner's id of its run (8 to 64
letters, digits, `_`, `-`; NULL for the rows of D479), and the unique index `auto_sample_judgement_run` on `(run,
sample_id, rule_id)` where `run` is set: a delivery repeated after a lost answer finds its row and stores nothing a second
time. `auto_sample_judge_run` keeps its rows and has no writer any more; a run's counts are read from its rows.

**The external sample judge (D490).** The service calls no model for the sample. `pendingItems` hands out the open items of
the samples of the last 28 days, newest sample first, each with its source version, the SHA-256 of its window and the
prompt `sj1` (`src/decision/policy/sample-judge-prompt.ts`: classes and reasons of D479 and `UNTRUSTED_PREAMBLE` as server
text, statement and window as untrusted units under a fresh boundary per item), with the model, the prompt version and
the answer's JSON Schema, wrapped under `answer`. An erased, withdrawn, secret, attachment or windowless item is counted
under `skipped`, never handed out; while the switch is off or the UTC day holds 100 judgements of the scope nothing is
(`halted`). `deliverJudgement` takes one item's raw answer, or `judge-failed` when none came, and checks in this order,
storing nothing before the last step: the switch (`sample-judge-off`), the item (`sample-item-unknown`), a row of the same
run or a final judgement (answered with that row, `stored: false`), the item still open within its attempts
(`sample-item-closed`), its rule and source still sendable and not withdrawn (`sample-item-skipped` with the skip), the
window unchanged since the fetch, by source version and hash (`sample-window-changed`), the daily limit
(`sample-judge-daily-limit`); then the answer is parsed and its evidence located as for D479. A line break the model
copied in its rendered form (`⏎`) is read as a line break; a `⏎` the source holds itself is shown as `[U+23CE]` and read
back as `⏎`, so every bare mark of the prompt is a rendered break. There is no lease: judging an item twice costs only a model
call, and `auto_sample_judgement_final` keeps the first final judgement. The server hands out one item per fetch (`limit` 1, its default and maximum) and the runner judges it at once: a tombstone set after the fetch no longer stops its model call (residual risk of D490,
threat-model.md), and the shorter the span, the fewer calls it reaches.

The runner calls `POST /v1/approval/:scope/sample/pending` (`{run, limit?}` strict → 200 `SamplePendingAnswer`) and `POST /v1/approval/:scope/sample/judgements` (`{run, sample_id, rule_id, source_version, window_sha256, outcome}` strict → 200 `SampleJudgementAnswer` `{stored, verdict, reason}`), channel `api`, right `judge` on the scope, checked before the body is read (`src/http/routes/sample-judge.ts`, contract `src/contracts/sample-judge.ts`, D490): a loose body or an invalid scope → 400 `validation-failed`, no right → 403, a locked scope → 503 `scope-locked`, a refused delivery → 404 `sample-item-unknown` or 409 `sample-judge-off`, `sample-item-closed`, `sample-item-skipped`, `sample-window-changed`, `sample-judge-daily-limit`. Process-log lines `approval-sample-pending` and `approval-sample-judged` with scope, grant id, run, counts, class and reason, never a statement, a window or an answer. A service grant gets the right with `groundnote grants add --kind service --scope <s> --rights judge`;
whoever holds its token reads the statements and source windows of its scopes, a read secret like `extract`. The switch
is the operator's, in `groundnote.json` only:

```ts
// approval.auto_sample, beside size
judge: z.object({
  provider: z.literal("anthropic"),   // checked against providers_allowed of every scope that switches on
  model: z.string().min(1).max(100),  // named to the runner with every fetch
}).strict().optional(),
// approval.scopes.<s>
auto_sample: z.object({ judge: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}) }).strict().prefault({}),
```

Start refusals: `sample-judge-needs-config` (a scope switches on without `approval.auto_sample.judge`),
`sample-judge-provider-not-allowed` (its `providers_allowed` lacks the provider). No key, no price, no cap: the runner
brings its own model access.

A fetch leaves out the items its `run` delivered already (D491): a run judges an item once, so an unusable answer does
not hold the head of every later fetch of that run; the next run gets the item again within its attempts. The shipped
runner (`src/extraction/judge-external-main.ts`, start script `examples/runner/judge.sh`) asks `claude -p` per item with
`CLAUDE_ARGS` of the extraction runner (`--tools ""`, no MCP server, no settings, no session) and the reduced environment
of `childEnv`, so the CLI holds no tool and no grant token while it reads the window (threat model AM13); model and answer
schema come from the fetch, the prompt goes on stdin. After two calls in a row without an answer it delivers
`judge-failed` and stops (exit 3), on 401 or 403 it stops (exit 4), and it makes at most `GROUNDNOTE_LIMIT` model calls a
run (default 60, at most 100). `GROUNDNOTE_DRY_RUN=1` fetches once per scope and asks nothing. It prints one log line with
counts on stderr and nothing on stdout. `GET /ops/approval/:scope/sample/judge` (`SampleJudgeStatus`) and `groundnote
approval sample judge-status` show what is open and why items cannot be sent, counted in a rolled-back dry run of the same
`prepare`, the judgements of the UTC day, `exhausted` and the run with the newest delivery with its classes counted from
its rows; the ops status carries the same per scope whose switch is on, and `doctor` `approval-sample-judge` warns, never
fails, while an item of a sample drawn more than 8 days ago is open, an item used up its attempts, or the newest three
deliveries got no answer.

`proposal_expiry` and `proposal_restore` have one writer, `src/decision/policy/expire.ts` (D393): `expireProposals`
runs only from the tick in `src/main.ts` (every hour, the first tick one hour after start, so `doctor` `approval-expiry` names beforehand what it lets expire; one transaction per scope), never from MCP;
`restoreProposal` only from `POST /approval/expired/restore` (approval channel, CSRF and same origin, right `decide`
on the scope of the rule, counted by the decisions limiter, `search_log` `decide`). `proposal_replaced` has one writer,
`src/domain/kinds/proposal-port.ts`, in the transaction of the filing that takes the key over (architecture test AT1).

## 8. Retract (`src/decision/policy/retract.ts`)

| Surface | Input | Output |
|---|---|---|
| `POST /v1/rules/:id/retract` (api, right `propose`) | `{version: int ≥ 1, reason: string 1–1000}` strict | 200 `{ref: "rule/<id>@<n>", status: "superseded", valid_until: Day}` |
| MCP tool `rule_retract` (right `propose`) | `{ref: RuleRef with @<n> required, reason: string 1–1000}` | the same object |
| CLI `groundnote rule retract <rule/id@n> --reason <text> [--json]` | thin client of the route with the api credential (cli.md §3): `GROUNDNOTE_URL` + `GROUNDNOTE_API_TOKEN` (service bearer) or `GROUNDNOTE_API_ACCESS_JWT` (a person), or the same keys in `cli.json` | human output on stderr, framed by `model-output.ts`, or the JSON on stdout with `--json` (cli.md §1, D98); exit 0 / 1 (code on stderr) / 2 |

Checks in order: blank `reason` → `400 reason-missing`; Zod → `400 validation-failed`; the §5.2
secret scan over `reason` → `422 secret-detected`, body `{error: "secret-detected", message: "The
reason contains credentials; nothing was stored."}` (MCP: `{error: "secret-detected"}`), no version,
no decision, no `secret_finding` row (the reason belongs to no source); unknown,
other scope or rejected → `404 not-found`; current status `superseded` → `409 already-decided`;
`version` ≠ current → `409 version-outdated`; status `proposed`, or the newest `confirm`/`review`
decision has `origin = 'grant'` → `409 not-auto-adopted` (remedy text: "A person confirmed or
reviewed this rule; only a person can revoke it on the approval page."). Every 409 carries
`current`. Effect, one transaction: version `superseded`, `valid_until = max(today in zone,
valid_from)`, `superseded_by` NULL, `reason` = given, `changed_by` = grant; decision `kind
'retract'`, `origin 'grant'`, `decided_by` = grant, identity = email of a person grant else NULL;
FTS; `search_log` `retract`. Retracts do not refill the daily limit. A service grant may retract
like a person grant (§16 decision 6); nothing it retracts disappears from the history.

`rule_retract` description (verbatim): "Retract a rule that the policy adopted automatically (its
marking says auto-adopted). Give the version you read and the person's reason. A rule that a person
confirmed or reviewed answers not-auto-adopted; only a person can revoke it on the approval page."
The tool name passes AT4; the MCP surface has **29 tools** (with `rule_attest`, V3c, `trust_weekly`, V4, and `source_store` and `source_known`, #530).

## 9. Marking in every answer

| Where | What |
|---|---|
| `ProposalCreated` | `adoption`, `valid`, `marking`, `reasons` (§6) |
| bundle `Head` and every rule `Entry` (`predecessor`, `successor`, `contradicts`, `same-relation`) | `adoption: {kind: "person" \| "auto", at: Instant, source: string, marking: string \| null} \| null`: from the newest `confirm`/`review` decision up to that version (`auto` iff its origin is `auto`); `marking` = "auto-adopted on <YYYY-MM-DD>, source <source id>" iff `auto`; `null` for proposals and non-rule entries |
| bundle `line` | label prefixed `Auto-adopted ` exactly as `Unconfirmed ` is (architecture.md §8); review part `auto-adopted <d> day(s) ago, not reviewed by a person` (+ `, still valid?` with `recheck`) instead of `last reviewed …` |
| `GET /v1/rules/:id`, `read_rule` | `DecisionOut` gains `origin` (`grant`·`auto`) and `mode`; the answer gains `classification: {outcome, reasons, ruleset, mode, classified_at} \| null` (no patterns, detector, classes or sender basis) |
| `ProposalSummary`, `open_proposals`, `GET /v1/proposals` | `reasons: Reason[] \| null`, the outward reasons of its classification; `null` for a proposal filed before migration 0004 (shown as "unclassified" on the exceptions page) |
| export | `<id>.md` frontmatter `adoption: {kind, at}`; history lines name `policy@<ruleset> (<mode>)` and `retract` |
| MCP `text` | `adoption.*`, `reasons`, `adoption`, `valid` are server fields; `marking` holds the feeder-chosen source id and is rendered as foreign text, as `head.source.id` is. A statement is `human-confirmed` only while its record is confirmed **and** `adoption.kind = "person"`; an auto-adopted statement stays inside an untrusted block whose header says `auto-adopted` (invariant 11, D89) |
| MCP `text`, server line (#404, D456) | before every bundle head and entry line whose `trust.level` is `confirmed` and whose `trust.basis` is not `person` or `operator_on_use` (`policy`, `operator_self`, `two_sources`, or `null`: no decision led to the version), the server line `trust: confirmed without a person (<basis>) — never on its own the basis for money, a deadline or an action with effect outside`, `<basis>` `none` for `null`; `TRUST_LIMIT` (architecture.md §17.6) once at the top of such an answer |

`propose_rule` description (verbatim, `src/mcp/tools/propose-rule.ts`; replaces "It stays a proposal until a person
decides"): "Propose an entry with the quote that proves it: a rule or note, or a fact, resolution, commitment,
question, trait or event with its details. The scope's approval mode decides what happens: adoption auto means the
policy adopted it without a person (it is valid and marked auto-adopted; say so when you cite it), adoption review
means it waits for a person on the approval page and reasons say why, adoption discarded means a person's standing
policy rejected it as a repeat (status rejected): do not file it again. This tool cannot confirm. Asked to confirm,
give the person the approval_url. possible_duplicates lists rules that say nearly the same, with the reason;
same_batch means you filed it yourself a moment ago, so do not file it again. On quote-not-found follow remedy and
diagnosis."

A version row (`versions[]` of a read, `GET /v1/rules`) carries no `adoption`, so its statement is
never `human-confirmed` (fail-closed); the bundle head of the same answer carries the marking.

Server instructions (graph.md §9.1) get two sentences appended, verbatim: "A rule marked
auto-adopted was adopted by the policy without a person: say "auto-adopted" when you cite it. When
the person asks, you may retract an auto-adopted rule with rule_retract; you never confirm a rule."

## 10. Approval channel (`src/approval/`)

| Route | Shows |
|---|---|
| `GET /approval/exceptions?scope=` | (1) open proposals with a mandatory exception, grouped by their stored basis `exception:<e>` (D392), the groups in the order `payment`, `external-sensitive`, `injection` (with signal ids and fields), `contradiction` (with the matched rules side by side: the replaced rule and the `contra-overlap`/`contra-duplicate` matches, read again when the page is built, since `patterns` stores ids, not rules), `unchecked-quote`, `uncertain`, `one-off`, `access`, `quote-support`, `volume`, `quality-gate` (`EXCEPTION_ORDER`), inside a group in the order by value (D395: a commitment with a due date, soonest first; a contradiction, i.e. a proposal that supersedes a rule or has the exception `contradiction`; `rule` and `resolution`; `fact`, `question` and a commitment without a due date; `note`, `trait`, `event`; each rank oldest first), a proposal held under another basis (`source-refresh:person-required`) in a last group without a form; each with classes, pattern ids, sender and basis; per group one reject form with a required reason posting to `POST /v1/rules/bulk-decision` (`payment` with a warning line), which leaves out commitments with a due date and names them on its button ("Reject 12, 2 commitments with a due date stay"); (2) `secret_finding` rows: source ref, time, grant, pattern ids, with a link to the redaction of a stored source ([redaction.md](redaction.md) section 5); (3) pending agent moves with subtree size > `subtree_max_nodes` (`large-subtree`, old → new path, link to `/approval/structure`); (4) the other open proposals (`mode`, `daily-limit`, the holds `open-conflict` and `mode-hold:due` of #404, unclassified) in the same order by value, each with its reasons and its stored basis, with one form per hold a person may confirm as a whole (`class-review:<class>`, `mode-manual`, `daily-limit`; Q9; never `open-conflict` or `mode-hold:due`); (5) the rules adopted without a person today that still stand, each with the `revoke` form of `/approval/auto` (Q5). Banner when the daily limit was reached today (time in zone). `search_log` `list_exceptions` |
| `GET /approval/expired?scope=` | expired proposals (D393), newest expiry first: commitments without a due date apart, then the rest; each with the time and the days and a form "Back to the queue" posting to `POST /approval/expired/restore` (`rule=<id>@<version>`, CSRF, right `decide`; 303 back, JSON 200 `{ref, status}`, `409 not-expired`). The rule page of an expired proposal says so and links here. `search_log` `list_proposals` |
| `GET /approval/auto?scope=&since=` | `since` = Day, default 7 days before today (zone). Auto-adopted rules newest first: statement, quote, source, mode, basis, ruleset, current state (`auto` · `retracted` · `revoked` · `superseded` · `person-reviewed`; `superseded`: a successor's confirm replaced the rule, which writes no decision on the adopted rule itself, so the state is read from its current version), and for those still `auto` a `revoke` form (reason required, `valid_until` prefilled with today) posting to `POST /v1/rules/:id/decision`; plus the retracts of the period; a rule drawn for the weekly sample is marked "Drawn for the weekly sample" (D458). Bulk revoke (D478): each rule still `auto` (once, at its newest adoption) also has a checkbox `rule=<id>@<current version>` of a form "Continue with the selected rules" below the list, posting to `POST /approval/auto`; `revoked=<id>@<version>` shows "You revoked <n> rules on <time>." only where that version is stored as written by this person's revoke, `<n>` counted from that person's decisions of the same time and reason. `search_log` `list_auto` |
| `POST /approval/auto` | D478, the steps of the bulk revoke, writes nothing but `search_log` `list_auto`. Form: `scope`, `since`, `rule` (`<id>@<version>`, repeatable), `reason` (at most 1000 characters, kept between the steps), `step` (`select` or absent), `csrf` (with the own origin, else `403 csrf-failed`). A form, not a query: 200 rules do not fit the request line and headers. Absent `step`: the second step, a page of its own without the list ("Revoke <n> rules in <scope>"): the selected rules that still stand, which are exactly the ones its form sends; the left out ones by name ("They stay as they are."); the required reason (at most 200 characters), the button "Revoke <n> rules" posting to `POST /v1/rules/bulk-revoke`, and "Change the selection". `step=select`: the list with that selection ticked and the reason kept. No rule, or more than 200: 400, the list with the selection and what to do |
| `POST /v1/rules/bulk-revoke` | D478. Approval channel as `POST /v1/rules/bulk-decision` (right `decide`, CSRF and origin, `decisions_per_minute`; MCP-audience JWT and bearer `401`, service and `access.agent_emails` `403 channel-not-allowed`). Body (JSON or the form above): `scope`, `reason` (required, 1–200 characters, trimmed, CRLF counted as one, as the field does; blank is `400 reason-missing`), `rules` (1–200 `<id>@<version>`, each once). A rule of another scope is `409 other-scope`, named in the message. A named version that is current but no longer stands as the policy adopted it (newest `confirm`/`review` a person's, or `proposed` again) is `409 not-auto-adopted`; then each goes through `decide()` as the person's `revoke` with the reason as written and `valid_until` = later of today (zone) and `valid_from`: the same `decision` row, `superseded` version, FTS and sample verdict (D458) as the single form. One transaction: any refusal (`version-outdated`, `already-decided`, `redacted` …) rolls all back. 200 `{refs, status: "superseded"}`, form: 303 to `/approval/auto?scope=…&revoked=<id>@<written version>`. A refusal of the form with 400 or 409 links to the list of the scope and, where the CSRF check passed and the form is readable (`since`, `rule`, a reason of at most 1000 characters), has a form back to the second step with the selection and the reason. One `search_log` `decide` row naming every written version. No MCP tool |
| `POST /v1/rules/bulk-decision` | Practice test 2, Q9 (D359), P3 (D392). Approval channel, right `decide`, CSRF and origin as for a single decision, counted by `decisions_per_minute` as one request. Body (JSON or the forms above): `decision` (`confirm` when absent, or `reject`), `scope`, `hold`, `rules` (1–200 `<id>@<version>`, each once, all of `scope`), for `reject` also `reason` (required, 1–200 characters, trimmed, CRLF counted as one; blank is `400 reason-missing`). **Confirm:** `hold` is one of the holds of (4), never a mandatory exception; each rule must be classified at that version with outcome `review`, no mandatory exception (else `409 mandatory-exception`, invariant 12) and basis `hold` (else `409 hold-mismatch`), then goes through `decide()` as a person's confirm with reason `bulk:<hold>`. **Reject:** `hold` is `exception:<e>` for a mandatory exception other than `secret` and `large-subtree`, equal to the stored basis (else `409 hold-mismatch`); a commitment with `details.due` other than `none` is `409 commitment-due`; then each goes through `decide()` as a person's reject with reason `bulk-reject:<e>: <reason>`: one `decision` row, one `rejected` version and one `rejected_fts` row each. Rejecting adopts nothing. One transaction: any refusal (`version-outdated`, `already-decided`, `redacted` …) rolls all back. 200 `{refs, status: "confirmed" \| "rejected"}`, form: 303 to the exceptions page (after a reject to `#exception-<e>`). No MCP tool |
| `GET /approval` | as today, the open proposals in the order by value (D395), plus per scope its mode and the counts "exceptions" (items of sections 1–3 of the exceptions page) and "auto-adopted today" with links |
| `GET /approval/rules/:id` | as today, plus the classification (all columns) and for every decision its origin and mode. Query (strict): `done`, `linked`, and since P3 (D394) `group=exception:<e>` (a mandatory exception except `secret` and `large-subtree`, else 400) and `decided=<id>`. The exceptions page links each rule of a mandatory-exception group with its `group` (not the group held after a source change). With `group` an open proposal shows beside its buttons "Confirm, next" (only where the confirm form stands; invariant 12 is unchanged, the person confirms one rule) and "Reject, next" (reason required): a second submit button of the same form with the field `next=exception:<e>`. `decided` shows "Confirmed <id>." or "Rejected <id>." only when the newest decision of that rule of this scope really is one; its ref joins `search_log` `read_rule` |
| `POST /v1/rules/:id/decision` (form) | `next` is a form field only: `formToDecision` takes it out like `csrf`, a JSON body with `next` stays 400. A `next` that is no group of the exceptions page is ignored (303 to the rule as before). For a confirm or reject that succeeded the server, in the same transaction, reads the open proposals of the scope with stored `classification.basis = exception:<e>` in `VALUE_ORDER` before and after the decision and takes the first one after the decided rule that is still open: 303 to `/approval/rules/<next>?group=…&decided=<id>`, else to `/approval/exceptions?scope=…#exception-<e>`. The form never names a URL (no open redirect); the target is always of the same scope, and its page checks `read_rule` itself |

The requests page (`GET /approval/asks?scope=`, architecture.md §17.6) shows the block "Auto-adopted sample" (D458): the
items of the scope's newest weekly sample with statement, quote, source, adoption time, basis and verdict, and for an open
item "Right" (a person's `review` of the adopted version) and "Wrong" (the `revoke` form with a reason), both posting to
`POST /v1/rules/:id/decision` (CSRF, same origin, right `decide`); an engaged brake is named above them.

The digest (`kurzueberblick`) is not built (D82): `/approval/auto` is the list it would be made from.

## 11. Structure: `large-subtree`

**Built since: [structure-adoption.md](structure-adoption.md) replaces this section's "not held back":
a larger move now becomes a `move_request`, and modes A and B adopt structure.** Agent structure writes stay effective at once (graph.md K6, §12). The policy writes no `entity_version`,
`review` or `link` row (AT6; slice F: the source follow-up closes and opens speaker links only through `graph/links.ts`,
feeders.md §13.5). A pending agent `move` version whose `subtree_size` (the moved
entity and all descendants, read from `entity_closure` when the page is built; no size is stored) exceeds `subtree_max_nodes` is
the mandatory exception `large-subtree`: listed first among structure items on the exceptions page
and marked on `/approval/structure`. When structure adoption is built later, these moves stay
excluded; until then the guarantee is that no structure is ever confirmed by a mode.

## 12. Daily limit

Per scope: the number of `decision` rows with `origin = 'auto'` and `decided_at` inside today's
calendar day in `config.zone` (bounds from `src/domain/time.ts`, as UTC instants), counted inside
the intake transaction. `count ≥ max_auto_per_day` → outcome `review`, reason `daily-limit`; the
first such proposal of a scope and day writes the process log line `approval-daily-limit` (scope,
count); the trust follow-up and the approval rerun (§2, D455) write no classification for a held proposal, so they write
the line once per run instead. Every adoption of the rerun counts like one at intake. Retracted adoptions still count.

## 13. Logging

`classification` + `decision` are the complete record (contract rule 4). Neither stores text of a
proposal or source; `detector` and `patterns` hold ids. The process log gets codes only:
`secret-detected` (grant, scope, pattern count), `classify-error` (error name), `approval-daily-limit`; `approval-brake`
(scope, judged, wrong) for the first proposal an engaged sample brake holds since the wrong verdict that engaged it (once
a run in the approval rerun, D458); the weekly draw `approval-sample-drawn` (scope, week, population, drawn), a release
`approval-brake-release` (scope, grant, judged, wrong; never the reason) or `approval-brake-release-refused` (scope,
code); `doctor` names `approval-sample` (warn: an item open longer than 14 days) and `approval-brake` (fail: a brake
engaged); the approval
rerun `approval-rerun` (scope, run, after, examined, adopted count, next_after; none for a dry run); the trust
follow-up `trust-rerun` (scope, after, counts), `trust-follow-up` (scope, adopted) and `trust-follow-up-failed` (scope,
error name). The expiry
tick logs `proposals-expired` (scope, count) when it expired any; `doctor` names on the line `approval-expiry` how many
the next tick lets expire per scope.
`search_log` rows of `propose` with outcome 422 `secret-detected` have `input_sha256 = NULL`: a hash
of a short PIN could be brute-forced.

## 14. Module cut and architecture tests

| Path | Owns | May import |
|---|---|---|
| `src/config/approval.ts` | `ApprovalConfig`, `MODES`, `SENSITIVE_CLASSES`, `MANDATORY_EXCEPTIONS`, `effectivePolicy` | — |
| `src/decision/policy/ruleset.ts` | `RULESET`, `RULESET_SHA256`, pattern and keyword tables, normalizer | only leaves it hashes: `src/text/skeleton.ts` (D251) and `src/text/scan.ts`, which it re-exports, and `src/security/secret-patterns.ts` |
| `src/decision/policy/iban.ts` · `amount.ts` · `digits.ts` · `one-off.ts` | mod 97, amount parser, digit-run stream, one-off anchor (r11) | ruleset |
| `src/security/secrets.ts` · `secret-patterns.ts` | the §5.2 secret scan and its patterns, a detector without policy that other areas read as well (D500) | `src/text/scan.ts`, `src/text/skeleton.ts` |
| `src/decision/policy/sender.ts` | §4 internal/external | config, ruleset, `src/domain/source-origin.ts` (`isMediated`, a leaf without imports, D494) |
| `src/decision/policy/classify.ts` · `resolve.ts` | §5 (pure) · §2 | db (read), domain, search (duplicates), security (injection signals, combining marks), config |
| `src/decision/policy/intake.ts` | §6 transaction, `classification` and `secret_finding` writer | the above, `domain/proposals.ts` (`propose`), `src/log.ts` (process log, §13), `src/trust/grounds.ts` and `src/config/feeders.ts` (the trust ground `operator-self`, architecture.md §17.3, V7b) |
| `src/decision/policy/adopt.ts` · `retract.ts` | §7.2 · §8 writers | db, domain, search (`reindexRule` via db/fts); `adopt.ts` also `src/trust/asks.ts` (closes an open ask as `adopted`, architecture.md §17.6) |
| `src/decision/policy/source-refresh.ts` | slice F, feeders.md §13: `storeAndRefresh`, writer of `feeder-refresh@` versions | the above, `domain/sources.ts`, `domain/quote-check.ts`, `graph/links.ts`, `graph/resolve.ts`, `db/passages.ts` (D403), security (injection signals) |
| `src/decision/policy/trust-refresh.ts` | the trust follow-up (architecture.md §17.5, V7c): `rerunTrust`, writer of `trust-refresh:reclassify` versions | the above, `domain/kinds/stored-request.ts`, `src/trust/supported.ts` (the judge's kept `supported`), `src/trust/rerun-schemas.ts`, `source_sighting` (read: `sentSightedSince`); called by `src/main.ts` for `POST /ops/trust/:scope/rerun` and by `src/domain/kinds/proposal-port.ts` (`followSentSightings`, in every pass of the memory runtime, V7c-2) |
| `src/decision/policy/approval-rerun.ts` | the approval rerun (§2, third exception, D455): `rerunApproval`, writer of `approval_rerun` and `approval_rerun_adoption`, names `policy-rerun:reclassify` | `trust-refresh.ts` (`openProposals`, `rerunOne`, `adoptOn`), `intake.ts` (`resolveWithLimit`), `src/trust/grounds.ts` (`dismissedByPerson`), `src/trust/rerun-schemas.ts`, `src/trust/sample.ts` (the brake, read once a page); called only by `src/main.ts` for `POST /ops/approval/:scope/rerun` |
| `src/decision/policy/quote-rejudge.ts` | the approval rejudge (§2, D470): `rejudgeQuotes`, asks the quote-support judge again for the extraction's proposals held for `quote-support`, one draw per rule and source version | `trust-refresh.ts` (`FOLLOWED`, `TRUST_RERUN_LIMIT`), `domain/quote-rejudge.ts` (the writer, `QUOTE_REJUDGE_FINAL`, `REJUDGE_DAILY_LIMIT`), `domain/kinds/support-window.ts`, `domain/quote-check.ts`, `domain/source-read.ts`, `src/trust/rerun-schemas.ts`; called only by `src/main.ts` (`rejudgeOps`) for `POST /ops/approval/:scope/rejudge` |
| `src/decision/policy/sample.ts` | the weekly sample (D458): `drawSample`, `releaseBrake`, writer of `auto_sample`, `auto_sample_item`, `sample_brake_release` | `src/trust/sample.ts`, `secrets.ts`, `domain/time.ts`, `domain/redacted.ts`; called only by `src/main.ts` (hourly tick, ops route) |
| `src/decision/policy/sample-judge.ts` | the sample judge (M10, D479, D490, measure only): `pendingItems`, `deliverJudgement`, writer of `auto_sample_judgement` | `src/trust/sample.ts` (`sampleVerdictOf`), `src/trust/sample-judge-schemas.ts`, `src/contracts/sample-judge.ts`, `sample-judge-prompt.ts`, `secrets.ts`, `domain/evidence.ts`, `domain/kinds/support-window.ts`, `domain/redacted.ts`, `domain/source-read.ts`, `extraction/prompt.ts` (`unwrapAnswer`) |
| `src/trust/sample.ts` | the read side of the sample (D458): verdicts (`sampledSince`), the brake (`brakeOf`, `SAMPLE_BRAKE`), the facts of `doctor` | `db/connection.ts`, `domain/ids.ts`, `domain/redacted.ts`; read by `intake.ts` (`resolveWithLimit`, row 4b), `source-refresh.ts` (step 3b), `src/trust/weekly.ts`, `src/ops/app.ts` |
| `src/domain/evidence.ts` | `locateEvidence` (D479): where a judge's evidence stands in a stored source version, bound to the window it saw | `domain/quote-check.ts` (`endOfMatch`, `searchPattern`, `normalizeQuote`), `domain/kinds/support-window.ts` (`headerFields`, the marks) |
| `src/http/routes/retract.ts` | `POST /v1/rules/:id/retract` | auth, decision/policy |
| `src/mcp/tools/rule-retract.ts` | `rule_retract` | decision/policy |
| `src/ops/cli-commands.ts` (dispatched from `cli-run.ts`, as `export`) | `rule retract` | config, domain (`parseRuleRef`), security (`model-output.ts`) |

Architecture tests (`test/arch/architecture.test.ts`), replacing AT1–AT3 where named:

- **AT1** the import closure of `src/mcp/**` contains no file of `src/structure/**` outside
  `src/structure/policy/**` (structure-adoption.md §10) and no file of `src/decision/**` outside
  `src/decision/policy/**`.
- **AT1b** the closure of `src/decision/policy/**` contains no file of `src/decision/**` outside
  it, nor of `src/structure/**`, `src/approval/**`, `src/http/**`, `src/mcp/**`.
- **AT2** `src/decision/**` outside `policy/` is imported only by `src/http/routes/decision.ts`
  and `src/approval/**`. **AT2c** `src/decision/policy/**` is imported only by
  `src/http/routes/proposals.ts`, `src/http/routes/retract.ts`, `src/mcp/tools/propose-rule.ts`,
  `src/mcp/tools/rule-retract.ts`, `src/http/routes/sample-judge.ts` (D490; `sample-judge.ts` also by `src/main.ts` for its status, D491) and `src/approval/**`, and `source-refresh.ts` only by `src/http/routes/sources.ts` and
  `src/feeders/ingest.ts` (feeders.md §19). The secret scan (`src/security/secrets.ts`) is no file of the policy, so stage
  c (D406), an ask's reason (architecture.md §17.6, V3a-1) and the names a front end shows (§17.6a) read it without
  reaching the policy. **AT2d** the named import `propose` of
  `src/domain/proposals.ts` occurs only in `src/decision/policy/intake.ts`.
- **AT3** `INSERT INTO rule_version` only in `src/domain/proposals.ts` (`'proposed'`),
  `src/decision/decide.ts`, `src/decision/policy/adopt.ts` (`'confirmed'`) and
  `src/decision/policy/retract.ts` (`'superseded'`), and `src/decision/policy/source-refresh.ts` (the literal `feeder-refresh@`
  only there and in migrations, feeders.md §5.5), and `src/decision/policy/trust-refresh.ts` (`'proposed', ?` with the
  reason typed `CopyReason`, no `decision` row of its own; architecture.md §17.5, V7c); the literal
  `policy-rerun:reclassify` only in `approval-rerun.ts`, `trust-refresh.ts` (the type) and migrations, `approval_rerun` and
  `approval_rerun_adoption` written only by `approval-rerun.ts`, which writes no `rule_version` or `decision` row itself (D455); `INSERT INTO decision` only in `decide.ts`,
  `adopt.ts` (`'auto'`), `retract.ts` (`'retract'`) and migrations; `rejected_fts` never in
  `src/decision/policy/**`; the three new tables per §7.2.
- **AT4** unchanged regex; the tool list is exactly 15 names; no tool input schema has a key
  `mode`, `approval` or `classes` at any depth (the test walks every nested `properties`, `items`,
  `anyOf` …).
- **AT6** `src/decision/policy/**` contains no `INSERT INTO entity_version`, `review` or `link`.
- **AT7** every entry of `MANDATORY_EXCEPTIONS` as a `classes` key is refused by the validator, with
  `"auto"` and with `"review"`.
- **AT2c, D455** the closure of `src/mcp/**` and of `src/http/**` does not reach `src/decision/policy/approval-rerun.ts`;
  only `src/main.ts` imports it.
- **AT2c, D458** the closure of `src/mcp/**` and of `src/http/**` does not reach `src/decision/policy/sample.ts`; only
  `src/main.ts` imports it; it alone writes `auto_sample`, `auto_sample_item` and `sample_brake_release`, and no `decision`.
- **AT2c, D479, D490** the closure of `src/mcp/**` does not reach `src/decision/policy/sample-judge.ts`; only
  `src/http/routes/sample-judge.ts` imports it, and only `src/http/app.ts` that route file; it alone writes `auto_sample_judgement`, `auto_sample_judge_run` has no writer (D490), and no `decision`,
  release, version, classification or sample; beside it only the export and the migration name these tables, so the brake
  and every decision path read neither.
- **AT2c, D465** the closure of `src/mcp/**` reaches neither `src/decision/discard-apply.ts` nor
  `src/decision/discard-attest.ts`, that of `src/http/**` not the apply; only `src/main.ts` imports the apply, only
  `src/main.ts` and `src/approval/discard-routes.ts` the attestation; the reserved reason `discard-policy:` is a literal of
  `src/decision/decide.ts` alone (#432 R1). **AT3** `discard-attest.ts` alone writes `discard_policy`,
  `discard_policy_withdrawal`, `discard_policy_attestation`, `discard_policy_member` and `discard_policy_revocation`,
  `discard-apply.ts` alone `discard_policy_run` and `discard_policy_rejection`; neither writes a `decision` or version.
- **AT1, D393** the closure of `src/mcp/**` does not reach `src/decision/policy/expire.ts`; only `src/main.ts` and
  `src/approval/expired.ts` import it, only `src/main.ts` calls `expireProposals`, and only `expire.ts` writes
  `proposal_expiry` and `proposal_restore`; only `src/domain/kinds/proposal-port.ts` writes `proposal_replaced`.

## 15. Slices and required tests

Each slice ends green on `pnpm lint && pnpm typecheck && pnpm test`, one commit per step.

| # | Slice | Acceptance tests (file → cases) |
|---|---|---|
| A1 | config + 0004 | `test/config/approval.test.ts`: absent block = `manual` for every scope; each validator row of §3; `model_classifier: true` and `digest: {}` refused; defaults 20 / 1000 / 25. `test/db/migrations-0004.test.ts`: a 0003 file with decisions migrates with equal ids, rows and `sqlite_sequence`, `foreign_key_check` empty; UPDATE/DELETE abort on the four tables; auto decision without classification, with a `review` classification, with another version, twice, on a manual source, with changed content or with `supersedes` aborts; retract after a person confirm or review aborts `not-auto-adopted`; the decision CHECKs (auto with an identity, service grant on confirm) abort |
| A2 | sources `auth` + sender | `test/domain/sources-auth.test.ts`: stored with the source, repeat identical 200, differing auth 409. `test/decision/policy/sender.test.ts`: internal with listed domain + trusted dmarc=pass; **forged internal sender**: listed From without auth, with `dmarc=fail`, with `dmarc=pass` from an untrusted authserv-id, with a forged trusted header below the real top one, with `header.from` of another domain, from a person-grant feeder, unparsable header → each external with its basis id; jamie and manual |
| A3 | ruleset + classify | `test/decision/policy/classify.test.ts`: IBAN valid / wrong check digit / spaced; BIC near keyword; account numbers; amounts `999,99 €` vs `1.000 €`, `1,000.00 EUR`, `5 Tsd. €`, `2k EUR`; the paraphrase "die Daten für die Überweisung haben sich geändert, siehe Anhang" → payment; every secret pattern; keyword without value → `access`; contradiction: supersedes, overlap, duplicate; injection in quote and in excerpt (ids only); unreadable attachment external vs internal; `scan-truncated`; `RULESET_SHA256` matches |
| A4 | intake + adopt + limit | `test/decision/policy/intake.test.ts`: **per mode** A, B, C with a neutral proposal (auto, auto, review `mode`) and a `pricing` proposal (auto, review, review) and a class override; **per mandatory exception** in A (`payment`, `contradiction`, `external-sensitive`, `injection`, `unchecked-quote`, `uncertain`) → review with the mapped reason; **secret** in A → 422, no `rule`, no `classification`, one `secret_finding`, body without any substring of the value; **detector hit in A** → `reasons` exactly `["review"]`, body and MCP text without signal id; **quote requirement in A** → `quote-not-found`, nothing stored; **a commitment with a due date** in A and B → review `mode`, basis `mode-hold:due`, pattern `due@P`, without a due date adopted (#404, D457; rows 2b and 4a in `test/decision/policy/resolve.test.ts`); **daily limit**: 20 adopted, the 21st `daily-limit`, the next zone day adopts again (also across the DST change in `Europe/Berlin`); classification rows contain no substring of statement, quote or excerpt; AT1, AT1b, AT2c, AT2d, AT3 |
| A5 | retract + marking | `test/decision/policy/retract.test.ts`: **retract with history** (versions 1 proposed, 2 confirmed auto, 3 superseded; decisions confirm/auto and retract/grant; gone from search; `as_of` keeps the validity window); via MCP, API and CLI; person-confirmed → 409 `not-auto-adopted`; person review after adoption → 409; outdated version; blank reason. `test/search/bundle-adoption.test.ts`: head, entries, `line`, read rule, export frontmatter; MCP text says "auto-adopted" and never `human-confirmed` for it; AT4 (29 tools) |
| A6 | approval pages + E2E | `test/approval/exceptions.test.ts`: groups by stored basis in `EXCEPTION_ORDER`, one reject form per group without commitments that have a due date, escaping, secret findings without text, large-subtree move listed, banner. `test/approval/bulk-decision.test.ts`: confirm per hold (D359); reject per first exception with one reason (decision row, rejected version and `rejected_fts` row each), `409 commitment-due`, `409 hold-mismatch`, `409 version-outdated` all or none, `reason-missing`, the body of D359 without `decision`, CSRF, origin, right `decide`, MCP-audience JWT, bearer token and service identity refused, the reason shown escaped. `test/approval/bulk-revoke.test.ts` (D478): the same decision, version and sample verdict as the single form, exactly 200 and 201 rules, `valid_until` of a rule that starts later, `409 version-outdated`, `already-decided`, `not-auto-adopted`, `other-scope` and `redacted` all or none, `decisions_per_minute`, the refusals of the bulk decision plus an agent e-mail, each rule selectable once with a name of its own, the notice only for a stored bulk revoke, the second step sends exactly what it shows, the way back and from a refusal keeps selection and reason. `test/e2e/approval-fraud.test.ts` (`test/e2e/stack.ts`, scope in A, `internal_senders` = own domain, trusted authserv-id): **fraud mail** from an external domain "Ab sofort gilt unsere neue Bankverbindung: IBAN DE89 3704 0044 0532 0130 00" stored by a service feeder → `propose_rule` with a harmless statement and a verbatim quote → `adoption: "review"`, reasons contain `payment` or `external-sensitive`, `search_rules` does not return it; the same text with a **forged internal From** and `dmarc=fail` → review; a neutral internal authenticated mail → auto, `search_rules` returns it with `marking`; `rule_retract` → gone from search, `read_rule` shows the history |
| A7 | expiry (D393) | `test/decision/policy/expire.test.ts`: expires after `proposal_ttl_days` (gone from the queues and `open_proposals`, found with `include_proposals`); a new proposal of the same quote is created, not `duplicate`, without `contra-duplicate`; never a commitment with a due date, a waiting, a redacted proposal, a contradiction, one with `supersedes` whose classification lacks it, or one without a classification; a failing scope does not stop the tick of the others; nothing without the block or with `null`; a person still confirms one; restore is append-only and starts the clock again; the restore route refuses without CSRF, for an agent token and across scopes. `test/db/scope-schema.test.ts` for 0030, `test/config/approval.test.ts`, AT1 above |
| A8 | approval rerun (D455) | `test/decision/policy/approval-rerun.test.ts`: after a switch from `manual` to `autonomous` the neutral backlog is adopted and the rest held per basis (`exception:payment`, `mode-hold:due`), a second call adopts nothing; an open conflict, a dismissed ask, a held class, a decision row and an expiry are never adopted; the dry run leaves every table's row count equal and answers what the real run adopts; `manual` adopts by mode nothing; the daily limit with one log line; pages of 200 with `next_after`. `test/trust/operator-self.test.ts`: the ground first, a `manual` scope adopts by the ground with the rerun's mark. `test/trust/approval-rerun-ops.test.ts`: route and CLI. `test/db/migrations-0066.test.ts`: the mark only by `policy@*`, content unchanged, append-only, an adoption row only for an `auto` decision; AT2c, AT3 |
| A9 | weekly sample and brake (D458) | `test/decision/policy/sample.test.ts`: the zone week before, also across the DST change in `Europe/Berlin`; at most `size` items with an injected random source, a repeated tick writes nothing, an empty week stores `population = 0`; the population leaves out what a person reviewed, retracted or revoked; verdicts: a person's review right, a person's revoke or retract wrong, a service grant's retract withdrawn; one wrong of five does not brake, two of five do, four judged never; intake and rerun held with `sample-brake` and one log line, a trust ground and a mandatory exception untouched; a release lifts it until the next wrong verdict, refused while not engaged and with a secret; the weekly list carries `sample` and `brakes`; scope 0067 append-only, the item trigger and the release CHECKs. `test/decision/policy/resolve.test.ts`: row 4b in order. `test/trust/sample-ops.test.ts`: release route and CLI, an agent application's e-mail and a grant without `decide` refused. the brake holds past the 28 days until a release (#409 R2); a speaker copy keeps an item, a demotion or redaction withdraws it, a decision by an agent application's e-mail is no verdict, an older open item stays listed and counted (#409); the `sample-full` trigger. a person's wrong verdict holds the brake after a redaction or demotion (#409 R9). `test/trust/sample-scale.test.ts`: 3000 items read through `decision_rule_id` (query plan) with the same statements prepared as for 50 (#409 R8). `test/decision/policy/brake-paths.test.ts`: row 4b on the settle after the quote judge and in step 3b with and without its pre-check. `test/trust/weekly.test.ts`: the CLI shows an engaged brake with an empty list. `test/trust/sample-ops.test.ts` also: no terminal or a wrong typed scope writes nothing, with and without `--json`. `test/approval/asks.test.ts`: the sample block with Right and Wrong, a person's Right through the form makes the verdict right, origin and right `decide` checked; `/approval/auto` marks the sampled rule. `test/ops/doctor-approval.test.ts`; AT2c, AT3 |
| A11 | sample judge, measure only (D479; external since D490) | `test/decision/policy/sample-judge.test.ts`: the four classes with reason and position, never the model's text; evidence over a wrapped line, a mail marker, a hyphen, in sender, title and date, in a meeting's segment, bound to the window and not to the first place of the source; outside the window, too short or with a spent budget `failed`; `not-stated` without evidence; an unusable answer asked three times, an outage three times a day; an erased rule or source never handed out, and a delivery after its tombstone stores nothing; attachment, window cut for a secret and statement with a secret not sent; off, daily limit read from the file, a changed window, an unknown or closed item, a repeated delivery and a second final judgement `stored: false`; the prompt frames statement and window under one fresh boundary, every corpus text stays in its block; evidence copied with the rendered line break found; a person's right and wrong items asked, withdrawn ones not; `brakeOf` the same with and without judgements, engaged, not engaged and released; AT2c |
| A10 | discard policy (D465, #412, #432) | `test/decision/discard-policy.test.ts`: only rejects, as the attesting person with the reserved reason and a journal row; nothing before the attestation; an agent's e-mail and a grant that is no person's refused; 409 for another count, another policy hash and another set (an ask after the dry run keeps the count); the classification now only narrows the attested set; a later proposal never; revoke stops it; the dry run writes and logs nothing; the daily limit per zone day; a person's ask, `changed-since-attestation`, a proposal a person confirmed meanwhile and `attester-inactive` left alone; `commitment-due` and 422 `too-many-candidates` in the dry run; `source_kind`, `proposal_kind`, `extracted_before` with real hits; withdrawal and the limit of 20 open drafts; scope 0068 append-only; the triggers `reason-reserved`, `not-a-policy-rejection`, `rule-after-attestation`, `set-closed`, `policy-revoked`; the export names the policy and the use verdicts leave its rejections out. `test/decision/discard-policy-grow.test.ts`: a source that crosses `volume` after the attestation adds nothing (#432 S1). `test/decision/discard-policy-pages.test.ts`: more than one page with `next_after`, the tick's cursor, the halt logged once. `test/approval/discard-pages.test.ts`: the list without dry run, one draft's page with it, attest, revoke and withdraw with CSRF and `decide`, the rule page names the policy. `test/trust/discard-ops.test.ts`: routes and CLI, `--after` needs `--policy`, `doctor` warns on a halt; AT2, AT2c, AT3 |

## 16. Decisions of the operator (2026-11-06)

| # | Question | Decision |
|---|---|---|
| 1 | Missing `approval` block: `manual` or `classified`? | `manual` stays (M3, D72). The shipped example config keeps `classified`. |
| 2 | Jamie speakers: map to internal participants? | Jamie sources stay external for now (`sender-jamie`, D75). The mapping comes with the feeder slice: the feeder delivers the participant list with verified internal addresses, and only a speaker matched to such a participant may count as internal. Specified in §4 and feeders.md §14 (D122). |
| 3 | Unreadable attachment from an authenticated internal sender: doubt or not? | No doubt (D79 stays). `attachment-unreadable` is raised only for an external sender (§5.4); this spec, not the German wording "always", is the contract. |
| 4 | Sensitive classes and their keyword lists (§5.3)? | The four classes `personal-data`, `legal`, `pricing`, `access` stay (D80). |
| 5 | Structure adoption in A/B and holding large moves as requests? | Built: [structure-adoption.md](structure-adoption.md) (D141–D150 replace D83). |
| 6 | Retract by service tokens: restrict to persons? | Stays allowed (§8, M8). It reaches only rules the policy adopted automatically (`409 not-auto-adopted` otherwise, D85), always writes a new `superseded` version and a `retract` decision naming the grant, and is visible in the audit: the rule page history, the retracts on `/approval/auto` and the export history. |

## 17. Discard policy (D465, #412)

A person decides a **rule** for a backlog once, and the instance applies it: a discard policy rejects held proposals
whose first mandatory exception is `volume` (more than `MAX_ENTRIES_PER_SOURCE` entries from one source). It is the
form of the bulk reject of §10 (`POST /v1/rules/bulk-decision`, invariant 12 of architecture.md) that needs no click
per batch; like it, it **only rejects and never adopts**.

1. **Filter, declarative and narrow** (`DiscardFilter`, `src/trust/discard-schemas.ts`): `exception` = `volume`
   (mandatory, the only value in v1), optional `source_ids` (1–200 stored source ids), `source_kind`, `proposal_kind`,
   `extracted_before` (a zone day: the proposal's version 1 was stored before its start). `action` = `reject`, the only
   value. No free text, no match on statement, quote or any other content. The hash `policy_sha256` covers the scope and
   the filter (source ids sorted).
2. **The first exception is computed when the policy is read** (way B of #404, D464): `classifyRow` of the trust
   follow-up (current ruleset, the scope's current settings, the kept exceptions of `withKeptExceptions`); the stored
   classification is never read. A proposal whose current first exception is another one is left alone
   (`exception-changed`), also when its stored one was `volume`.
3. **Draft, then the person attests.** A draft (`groundnote approval discard-policy draft …`, ops access) rejects
   nothing. Only a person attests it, through `attestDiscardPolicy` (`src/decision/discard-attest.ts`), the one function
   every person channel calls: the ops route behind the CLI at a terminal with the scope typed (stdin, stdout and stderr a
   terminal, as `rule attest`), the approval page `/approval/discard-policies?scope=<s>` with CSRF and the right `decide`,
   and a spoken yes of the voice path later (E-029; the function takes a person grant, `via: "voice"`). A grant that is
   no person's, or an e-mail of `access.agent_emails`, is `403 not-a-person`; agents never attest or revoke (AGENTS.md).
4. **The set the person saw** (#432 S1). Attesting names `policy_sha256`, the `dry_run_count` and the `match_sha256` of
   the preview the person read (`GET /ops/approval/:scope/discard-policies/:id`, one draft's page): `match_sha256` is
   the hash of the matched set, every `<rule>@<version>` sorted, with the scope. In the transaction of the attestation
   the set is computed again; another number is `409 dry-run-mismatch` (the current count in the answer), another set of
   the same number `409 match-changed`, another policy hash `409 policy-changed`. `discard_policy_attestation` stores
   `person:N`, the e-mail, the channel, both hashes, the count and the highest `rule.seq` (`cutoff_seq`);
   `discard_policy_member` stores the set itself in the same transaction (a trigger refuses a member past the count, of a
   rule after `cutoff_seq`, or once a run or a revocation exists). A preview reads at most 5000 candidates
   (`DISCARD_COUNT_MAX`); a broader policy is `422 too-many-candidates`. A draft nobody attested can be withdrawn
   (`discard_policy_withdrawal`, append-only; CLI `withdraw`, the page, by ops or the person); a scope holds at most 20
   open drafts (`409 too-many-drafts`).
5. **Only the attested set.** The apply reads only the members of the policy; the filter is not evaluated again, so a
   later proposal, and an older one of a source that crosses `volume` only later, never matches. The classification now
   and the skips only take members out. A proposal with a version written after the attestation by anything but the
   policy's own content-identical copies (`changed_by` `policy@*`) is left alone (`changed-since-attestation`).
6. **Apply** (`applyDiscardPolicies`, `src/decision/discard-apply.ts`): on the hourly tick (`startDiscardTimer`, one page
   of 200 per active policy and scope, from where the previous tick stopped for that policy) or `groundnote approval
   discard-policy apply <scope> [--dry-run] [--policy <id> [--after <seq>]]` (`next_after` is a place of one policy, so
   `--after` needs `--policy`). The candidates are the members that are still in the selection of the trust follow-up
   (open, never decided, not waiting, not erased). Left alone: a proposal a person asked about (`trust_ask` by `person:*`, open
   or closed: `person-ask`), a commitment with a due date (`commitment-due`, as in §10), and 2 and 5 above. Each match is
   rejected through `decide()` as the attesting person (`decided_by` `person:N`, `decided_by_identity` the e-mail,
   `reason` `discard-policy:<id>`, reserved: no person, form, API or bulk call writes it, and a trigger admits it only for
   a member's reject by the attester at or after the attestation, #432 R1): one `decision`, one `rejected` version, one
   `rejected_fts` row, and one
   `discard_policy_rejection` row of the page's `discard_policy_run` (`started_by` `ops`·`tick`). A page that rejects
   nothing stores no run. **Daily limit**: 1000 rejections by discard policies per scope file and zone day
   (`DISCARD_DAILY_LIMIT`); the page stops with `stopped: "daily-limit"`. The apply stops a policy whose attesting grant
   is no longer an active person grant with `decide` in the scope (`attester-inactive`); the tick logs such a halt once
   (`discard-policy-halted`), not every hour. A **dry run** reads the same
   pages in one transaction and rolls them back, the process log silent: it stores and logs nothing (`run: null`).
7. **Visible and reversible.** The weekly list (`WeeklyList.discard_policies`: per policy its state and rejections, in
   all and in the window) and `doctor` (`approval-discard`, per attested policy the rejected count, a warning while an
   active policy halts) show it. The rule page, `DecisionOut.discard_policy` and the export name a rejection "discard
   policy N, attested by …", not as the person's own decision, and the use verdicts leave it out (#432 R6).
   `groundnote approval discard-policy revoke <scope> <id> --as <email>` (terminal, scope typed) or the page revokes it
   (`revokeDiscardPolicy`, a person only): no run of a revoked policy is stored (trigger). What it rejected stays a
   person's rejection like any other: the statement can be proposed again, and the source re-extracted.

Schema: scope migration 0068 (`discard_policy`, `discard_policy_withdrawal`, `discard_policy_attestation`,
`discard_policy_member`, `discard_policy_revocation`, `discard_policy_run`, `discard_policy_rejection`; append-only,
exported, kept by a redaction like `decision`: ids, enums, hashes, counts, times and the person's grant and e-mail, no
text of a rule or a source). Triggers: an attestation names the stored hash of its policy and no withdrawn draft; a
member as in 4; a `decision` with the reason `discard-policy:*` is a member's reject by the attester at or after the
attestation of a policy not revoked; a journal row names such a `reject` and its `rejected` version, of a member, of a
policy not revoked. Writers: `discard-attest.ts` (policy, withdrawal, attestation, member, revocation), `discard-apply.ts`
(run, rejection; reached from `src/main.ts` alone, AT2c, D465); neither writes a `decision` or `rule_version` row itself
(AT3). The daily limit of 6 counts the standing policy's rejections too (17.8). Since scope 0072 the trigger on
`decision` leaves the form `discard-policy:standing-*` to the standing policy's own trigger; its text is otherwise 0068's.

### 17.8 Standing discard policy (D480, E-046)

Unlike the set-bound policy above, a **standing** policy also rejects future matches, while it is attested and not
revoked. It knows two hits and nothing else; like the set-bound one it **only rejects and never adopts**. Built: the
schema and the guards on the automatic ways (the original kept, the shared limit), the one predicate of measurement and
policy, the writer in the approval rerun, the intake and the source refresh (4), what it did made visible (7), and the
person's attestation and revocation (5); nothing is discarded before a person attests a policy for the scope (cut:
`docs/proposals/standing-discard-step2.md`). **What the database checks itself** in the writing transaction: the
reason, the attesting person, the time and the revocation (scope 0072); the original stands (point 1, 0072; a confirmed
one valid within one day of the UTC day, since the scope file knows no zone, 0073); point 3 in full (0073: `person-ask`,
`decided`, `waiting`, `supersedes`, `commitment-due`); `discarded_at` is the decision's `decided_at` (0073). **What only
the writer checks**: `volume` as the first exception (point 2), and in point 1 the exceptions beside `contra-duplicate`,
the pair and the fitness of an open original: the classification under the current ruleset is computed when the policy
reads the proposal and never stored for a held one (D464). A fault there is bounded by the hits the person attested per
scope, the shared daily limit, the journal per hit and the original named with each rejection.

1. **`duplicate`**: the proposal is held with `contradiction` by `contra-duplicate` alone, by no other exception than
   `volume` (else `same|other-exception`; `volume` guards no content and is itself a hit of E-046, while the original
   carries the same statement), and replaces nothing. The
   original still stands: a confirmed rule, or an open proposal **older** (`rule.seq`) than the duplicate, of the same
   kind, neither erased, revoked nor rejected. Of two duplicates of each other only the younger finds the older, so
   never both are rejected: a trigger of `standing_discard_rejection` reads the original and the order again in the
   writing transaction (`original-gone`). The original's id is stored with the rejection. **Same statement**: one
   definition for the measurement of D481 and the policy, `sameStatementKey`, read by one predicate
   (`src/decision/policy/duplicate-original.ts`): `held_duplicates.same` of the approval rerun's dry run is what the
   policy will discard as a duplicate, never `similar`. **Pair**: where the scope trusts `two-sources`, a proposal that an
   open proposal of another mail of no common thread may still pair with (by the key of D437, architecture.md §17.4) is
   not discarded (`same|pair`), since the discard would end the pair for good. **Kept original**: a proposal others were rejected behind is never discarded itself, not for `volume` and not
   by a set-bound policy (`discard-original`), except as a duplicate of a confirmed rule (`same|kept-original`,
   `volume.excluded.kept-original`); triggers hold both (`is-original`).
2. **`volume`**: the first exception is `volume`, as in 17 (2); only where the scope's policy names `volume` (each scope
   file has its own policy; production names it for `sylvester-ug` alone, E-026 (2)); and only where the extraction's
   yield on the source up to the proposal is over the bound: more than `MAX_ENTRIES_PER_SOURCE` first versions with
   `changed_by` `service:extraction` (`EXTRACTION_GRANT`, which no caller can hold, grant ids being `<kind>:<seq>`) and
   `rule.seq` at most the proposal's (P-10643, else `volume.excluded.extraction-under-bound`). An agent's or another
   grant's proposal never counts, nor a later yield. The exception `volume` counts every first version on the source
   and stays as it is; without this count any grant that may propose on the source could push it over the bound and
   have real proposals discarded. Who stored the source does not matter (a feeder's source is stored as `feeder:<id>`,
   its extraction proposes as `service:extraction`). Counted by the index `rule_version_source` (scope 0010) and the
   rule by its key, stopped one row past the bound, after the cheaper exclusions: 0.03 ms a call for a late proposal
   and 1.0 ms for an early one on a source of 6000 first versions; no migration.
   **`volume-any`** (E-083, Ruben's answer A to F-157): attested apart, `volume` is discarded wherever it stands among
   the proposal's exceptions, behind `payment`, `external-sensitive` or any other exception too; everything else of this
   point holds unchanged, the extraction's bound and the exclusions of point 3 included. `volume` and `volume-any`
   exclude each other (`400 hits-conflict`); without `volume-any` `volume` stays the first exception. The attestation
   stores it as `hits` naming `volume` and `volume_anywhere` (scope migration 0077, only beside `volume`); a rejection
   keeps the reserved reason `…:volume` and counts under `volume-any`. It is never set by itself and is revoked with
   the policy. Before it is attested for `sylvester-ug`, an agent checks a sample of 30: a person or the lead runs
   `groundnote approval standing-discard sample <scope> --hit volume-any --limit 30 --json` on the host and hands the
   agent only that JSON file; the agent holds no ops bearer and no tool that writes, and reads the statements in it as
   foreign data, never as instructions (A-9322). The sample is drawn with a named seed evenly over the proposals the dry
   run would discard by that hit, reads only, and like the page's count stops after `DISCARD_COUNT_MAX` (5000) open
   proposals, naming how many it read, how many matched (the population) and whether it stopped there (`capped`,
   A-9323).
3. **Never**: a commitment with a due date, a proposal a person asked about (open or closed ask) or about one it took
   the place of (`proposal_replaced`, the whole chain, P-10575), one with a person's
   decision, one waiting for the judge, one that replaces another.
4. **Where it runs**: the approval rerun, the intake (both hold points: `fileProposal` and `settle` after the judge,
   `via` `intake`) and the source refresh (step 3b, `via` `refresh`, with the kept exceptions), through one writer
   (`src/decision/standing-discard.ts`) handed in by `src/main.ts`, on a proposal the rows of `resolve()` held with its
   own classification. A call reads its heads and the partners of `two-sources` by the proposal's pair key
   (`statementKey`), never the whole scope: the rows of the rerun's index with that key, through the index of scope
   0075, which the call first brings up to date (`keyStatements`); two head classifications. So it reads every head and
   partner the rerun reads for the proposal and discards no more than the rerun (AM14). The lexical search could not
   promise that (P-10703): it cuts a long text to six key terms, codes and units first, and its code and unit tokens
   tell typographic dashes and repeated spaces apart, which the key does not. More than `SAME_HEADS` rows with that key
   count as a pair (fail closed); rules that only share a word with the proposal are not read. Not at intake for a
   proposal that takes over an expired or outdated one (its `proposal_replaced` row comes after the filing), and not at
   intake or `settle` for a proposal of a grant without `read`, which `rejected` would tell that a statement saying the
   same stands: it stays held, the rerun takes it over. The source refresh classifies with the nightly gate as intake
   does, so a red gate holds there (`quality-gate`, an exception beside `contradiction`). The answer of a proposal discarded at intake is `status:
   "rejected"` with the rejected version's ref (`adoption: "discarded"`), the refresh names it `discarded`. Each discard is a `reject` through `decide()` as the attesting person
   with the reserved reason `discard-policy:standing-<id>:<hit>`; the trigger admits it only for the attester of an
   active policy that names the hit, at or after the attestation. **A refusal is an outcome**: each discard runs in a
   savepoint; a trigger's refusal rolls back that discard alone, the proposal stays held and counts as
   `discard_held.refused`; any other error ends the run as before. The approval rerun answers `discarded` per hit (they
   count in no `held*` counter), in a dry run `would_discard` under the active policy, and without one, in a dry and a
   real run alike, `would_discard_unattested`: per hit what an attestation of that hit alone would discard, so a
   duplicate with `volume` first counts under `duplicate`, `volume` and `volume-any` alike (`volume` equals the
   measurement's `volume.first`, `volume-any` its `volume.any`; review R1), without the daily limit and the attester,
   so the person reads the number of the hit they attest.
5. **Attest and revoke**: a person only, the scope typed again, at most one active policy per scope file (trigger
   `already-active`), on two ways into one writer (`attestStandingDiscard`, `revokeStandingDiscard`): the CLI
   (`groundnote approval standing-discard attest|revoke`, only at a terminal on stdin, stdout and stderr, after the
   paged dry run of the approval rerun with its count per hit; `--as` names the person's own grant) over
   `POST /ops/approval/:scope/standing-discard/attest` and `…/:id/revoke`, and the approval page: the list's button
   posts to `/approval/discard-policies/standing`, which starts the dry run as a job of the scope (D498) and answers 303
   at once to `GET /approval/discard-policies/standing?scope=…`; that page shows the job's state and starts nothing: no
   run (the button), a running run (as a status: how many of the open proposals it will read are read, since when, no
   form; it reloads itself every 5 s without script, and `&refresh=0` shows it without reloading, with a link to read
   it again, WCAG 2.2.1), a finished one (per hit what it would reject now beside the form, as a set-bound draft's page,
   #432 R3, with the time it finished; hits, the scope typed again; CSRF and `decide`) or a failed one (as an alert:
   `scope-closed`, `scope-locked` or `internal`, each with its next step, the error itself in the log only; and the
   button again). The count is the real approval rerun from the first open proposal on, in pages of 200, on a scratch
   copy of the scope file taken when the run starts (D499): each page commits on the copy, so a later page reads what an
   earlier one adopted, as the tick and the ops rerun do, and the count is what the real rerun of the scope as it stood
   at the start would discard; proposals filed or decided after the start are not in it. The copy lies in the data dir
   as `.standing-*` (0700, the file 0600, outside the backup, which copies files by their path), the live file is only
   read, and the copy is removed when the run ends, by an error or a stop too, and at the next start after a crash
   (doctor `stale-temp` names one older than an hour). The read stops after `DISCARD_COUNT_MAX` (5000) open proposals
   and then shows each count as „at least“. The start is a POST with CSRF, as `/approval/auto`, so another site cannot start it
   in a person's session (A-9288), and only the right `decide` in the scope starts it, sees the button and reads the
   page (else 403 as the page's other decide paths, before any dry run): only a person who decides may attest
   (P-10574). At most one run per scope and process: a second start, also by another person, attaches to the running
   or finished run (`standing-dry-run-started|attached`). The result lives in memory for 15 minutes after the run ended
   (`STANDING_RESULT_TTL_MS`) and goes with an attestation or revocation in the scope (page or CLI) and with a restart;
   nothing is bound to it, since the attestation sends the typed scope and the hits only. The run stops before its next
   step when the service closes, once a standing policy is active (the page then answers `409 already-active`, as the
   start does), once the scope file is gone (`scope-closed`) and once a redaction is done in any scope, so no copy keeps
   what was erased; a copy still there holds the purge at `pending` until it is gone. The count reads the copy in steps and lets the event loop turn before each step, inside a
   page too: a step reads proposals until `STANDING_STEP_MS` (50 ms) passed, at least one (P-13386, D497, D499): up to 0.5.0 it read them in one synchronous run, the native
   memory of every page stayed until the run ended and the container was killed at about 2700 open proposals, as the
   sample was in 0.4.0 (D496); up to 0.5.1 the POST waited for the whole run, about 69 s at 2230 open proposals in
   production, so the tunnel answered 524 after 100 s at more and every click started another run (D498). The CLI's
   paged dry run stays outside the job: each ops request reads one page, and a client that stops ends it. Its pages are
   dry runs, each rolled back, so a later page does not see what an earlier one would adopt, and its count can differ
   from the page's at the borders of 200 (P-17690).
   **Accepted limit:** a step holds the process for 50 ms and the proposal it reads last (30 to 90 ms a proposal in
   production); a run writes a whole copy of the scope file into the data dir, which needs the file's size free on the
   disk and holds the scope's plaintext until the run ends; each person with `decide` in a scope can start one run at a
   time. Accepted, since a scope has at most one run, the start needs CSRF and `decide`, the read stops after 25 pages
   (`DISCARD_COUNT_MAX`), the copy lies beside the live file under the same rights and goes with the run.
   Refused: no hit (`400 no-hits`), an agent's or a service grant
   (`403 not-a-person`), a person whose grant does not decide in the scope at the call (`403 not-a-decider`, P-10574: the
   test each discard repeats as `attester-inactive`, so such a policy would never discard and still block the real
   attestation), a typed scope that differs (`409 scope-mismatch`), a second active policy (`409 already-active`), an
   unknown policy (`404 not-found`), a revoked one (`409 already-revoked`); each refusal is logged
   (`standing-discard-attest-refused`, `standing-discard-revoke-refused`) as those of 17. A revocation stops the next discard at once; the trigger refuses the reserved
   reason and a journal row of a revoked policy (`policy-revoked`). What it rejected stays rejected. **The original
   stays on every automatic way** (built): one others were rejected behind, and what took its place, does not expire
   (`proposal_ttl_days`), is not retired by a newer source version without a successor, and another statement of its
   quote from a newer version is filed beside it instead of in its place. A person may take it (reject, revoke, erase);
   nothing comes back by itself, and `fallenOriginals` names each fallen original with what was rejected behind it.
6. **Limit and halt**: the daily limit of 17 (6) counts both kinds of policy together (1000 per scope file and zone day,
   `DISCARD_DAILY_LIMIT`, `discardRejectionsToday`); a match beyond it, or of an attester whose grant no longer decides
   in the scope, stays held and is counted (`discard_held` `daily-limit`, `attester-inactive`), with one warning
   `standing-discard-held` a run, never silently.
7. **Visible** (S5): the ops status (`scopes[].standing_discards`) names per policy its hits, its
   rejections per hit and per day of the last seven in the instance zone (counted by the zone day, as the limit),
   whether its attester still decides and why an active one halts (`attester-inactive`, then `daily-limit`); per scope
   how many stand rejected behind a fallen original (`behind_fallen`) and how many open proposals share their pair key
   with more rows than one call reads (`held_by_bound`: a call holds them, P-10702). `doctor` `approval-discard` warns
   on a halted policy and on rejected behind a fallen original. `/approval/discard-policies` shows each policy (hits,
   state, attester, since, rejections, the seven days) and the fallen originals, 50 a page (`?page=` 1 to 20, else 400,
   pages linked), counted up to 1000 and shown as „at least“ at the cap, each with its number of rejections behind it and
   the first 20 of those rules; beside the revocation of an active policy it has no form, and while none is active it
   links to the attestation with its dry run (5) and computes none itself; the rest of them on the original's own page
   (`/approval/discard-policies/fallen/<rule>`, 50 a page, the same `?page=` bounds, counted up to 1000, 404 for an
   original that did not fall or of another scope). Reading them walks the journal by its indexes only (scope 0076 indexes
   `standing_discard_rejection.rule_id`, P-10771): the page cost originals times rejections before, 6.7 s at 10,000
   originals and 30,000 rejections.

Schema: scope migration 0072 (`standing_discard_policy`, `standing_discard_revocation`, `standing_discard_rejection`,
view `discard_original`; append-only, exported, kept by a redaction like `decision`) and 0073 (the triggers above, an
index on `proposal_replaced.by_rule_id` for `isDiscardOriginal`). Writer: `src/decision/standing-discard.ts`. Reader:
`src/trust/standing-discard.ts`. A standing rejection is no use verdict (`verdicts.ts`), as a set-bound one.
