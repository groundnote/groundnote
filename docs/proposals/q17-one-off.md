# Q17: one-off arrangements kept as the right kind (design, not built)

Goal: one-off arrangements are relevant. The aim is not to filter them out but to store each as the kind that
fits, a `commitment` with `due`, a `note` with `expires_on` or an `event`, instead of a lasting `rule`, and to
lose none that matters. The measure that counts is the **loss rate of relevant one-offs**; precision of a
"one-off" flag is secondary.

Practice test 3: `one-off` (ruleset `r11`, `src/decision/policy/one-off.ts`, D358) reads only `rule` and `note`
(`ONE_OFF_KINDS`, `src/decision/policy/ruleset.ts:471`), 402 of the 857 proposals. It fired 13 times; 7 of the 13
were one-offs, 6 lasting rules with a date (precision ≈ 54 %). A hand check of 30 non-hits found 7 one-offs
(23 %), so ≈ 91 of the 389 non-hits were missed (recall ≈ 7 %). Among adopted entries one-offs were the largest
group: 4 of the 78 newly adopted, 7 of the 8 wrong in a sample of 100 confirmed. Each of them now stands as a
lasting rule without a date, which this proposal counts as lost.

## Today

**Why the check misses.**

- It reads only the **statement**. The extractor rewrites what was said into a general sentence and drops
  "diese Woche", "morgen" or the date; the anchor stays in the quote. Most one-offs carry no anchor at all
  ("Anna sends the offer to the supplier").
- An anchor alone is weak: a standing rule can name a date ("Jour fixe am Montag"), and the bound words
  (`ab`, `seit`, `immer` …) catch only some. That is the false half.

**What a hit leads to.** The mandatory exception `one-off` (`src/decision/policy/classify.ts:411`) shows "Reads
like an arrangement for once, not a lasting rule" (`src/approval/policy-views.ts:50`). A person can confirm,
change or reject, but a change takes `kind: rule | note` only (`src/decision/decide.ts:15`), and a kind is
superseded only by its own kind (`src/domain/proposals.ts:138`). No path turns the proposal into a `commitment`
or `event`: the person keeps it as a rule or note, or rejects it. Both lose the arrangement as an arrangement.

**Upstream.** The extractor answers `nothing_found` when "the source holds nothing worth keeping"
(`src/extraction/prompt.ts:13`). One-offs dropped there never become proposals; the 402 cannot measure that loss.

### How expiry and due work today

| Field | Before the day | After the day | Evidence |
|---|---|---|---|
| `expires_on` (any kind, inclusive last day) | in today's search; head carries `recheck` from 14 days before | hidden from today's search and `link_list` groups; still shown by `read_rule`, by a search with `as_of` ≤ `expires_on`, in export, and in `entity_knowledge`, `timeline` and `open_items` reads, which apply no expiry; nothing deletes it | `src/search/filter.ts:17`, `src/search/bundle.ts:255-274`, `src/search/schemas.ts:16`, `docs/architecture.md:1589-1593`, `src/export/export.ts:199`, `src/domain/kinds/read-port.ts:66-70` |
| commitment `details.due` | listed in `open_items` while `state = open`, sorted by due | overdue, computed on read (`state = open`, `due ≠ none`, `due < today`), listed first on the knowledge page; stays until `state` changes through an event or a person | `src/care/care.ts:13-16`, `src/knowledge/service.ts:257-266`, `src/approval/knowledge/views.ts:218`, `docs/memory.md` §3 |
| commitment `due: none` | `due_basis: stated` | no overdue; recheck after 30 days | `src/domain/kinds/details-help.ts:33`, `docs/memory.md` §3, `src/domain/kinds/recheck.ts:28` |
| `due_basis: derived` | shown "(worked out, not stated)" | as above | `src/approval/knowledge/views.ts:198` |
| `valid_until` | not settable on a proposal: `ProposalRequest` has only `expires_on` | – | `src/domain/proposal-schemas.ts:64`, `src/domain/proposals.ts:242-258` |

Gaps:

- **G1** An expired note is not findable by a plain search: no `expired` marker, no option to include expired
  entries; `as_of` needs the date known.
- **G2** `entity_knowledge` and `timeline` show an expired note like a current one: no `expires_on` in
  `src/knowledge` or `src/domain/kinds/render.ts`.
- **G3** `expires_on` acts on every kind (`src/search/filter.ts:17`). A commitment with `expires_on` leaves search
  after that day but stays in `open_items`. The writer accepts it (`src/domain/proposals.ts:162` checks only
  `expires_on ≥ valid_from`).
- **G4** No decision path changes the kind to `commitment` or `event` (see above).
- **G5** Extractor drops (`src/extraction/prompt.ts:13`) are unmeasured.

## Where a one-off goes

| Situation | Kind | Prefilled | After the date |
|---|---|---|---|
| Someone owes an act, us or a third party, not done yet | `commitment` | `debtor` the actor entity, `creditor` the addressee or `null`; `due` the date said (`due_basis: stated`), or the anchor resolved against `said_at` (`derived`), or `none` (`stated`); never `expires_on` (G3) | stays open; overdue from the day after `due`, listed until an event or a person closes it; never hidden. Without `due`: recheck after 30 days |
| Holds for one occasion or a short period, nothing owed | `note` | `expires_on` the last day it holds, from the quote resolved against `said_at`; the statement keeps the occasion | leaves today's search, stays stored and readable (`read_rule`, `as_of`, export). Target: found by search marked `expired` (G1) and marked on the page (G2). Never deleted |
| Already done | `event` | `occurred` resolved against `said_at`, `precision` of what was said, `participants` | holds always (`docs/memory.md` §3) |
| Lasting but bounded | `rule` | `expires_on` the last day | as the note. Not a one-off |

- No date is invented. Without a date in the quote: a commitment gets `due: none`; a note waits for a person to
  set `expires_on`.
- A `note` that already carries a fitting `expires_on` is the right kind: no exception.
- No class is discarded automatically. A one-off without value ends with a person's reject.

## Labels

Replaces `lasting | one-off`. One label per proposal (keys 1 to 7 in the tool), decided in this order:
`falsch-extrahiert`, `quelle-nicht-kopieren`, `entscheidung-verlauf`, then the four below the line.

| Label | Rule | Examples (invented) |
|---|---|---|
| `falsch-extrahiert` (6) | The statement renders the quote wrongly: actor, date, negation, scope or subject differ. A plain paraphrase is no error. Nothing else is judged | Quote "Anna fragt beim Lieferanten nach", statement "Anna bestellt beim Lieferanten" |
| `quelle-nicht-kopieren` (7) | The statement repeats what a maintained source already holds: a Notion page, the code, a field description, a kick-off document with references. Groundnote keeps no copy as an entry of its own, at most a pointer to the source. Not this label when the conversation decides something the source still lacks, or departs from it: that is labelled by the rows below | "Im Feld Lieferstatus steht immer das Datum der Zusage", read out of the field description in Notion |
| `entscheidung-verlauf` (5) | It records what was decided, when and why; its value is the history, since the current state stands in the system anyway | "Wir nehmen Lieferant X, weil Y zu spät liefert" |
| `dauerhaft` | Read with speaker and context, it applies to more than one occasion: habit, standing condition, recurring date, a bounded period in which it applies repeatedly | "Jour fixe ist montags um 9"; "Bis Jahresende gilt der Aktionspreis von 49 €" |
| `einmalig-relevant` | One occasion, and someone would act on it or look it up later: an owed act, something that holds for a period, an agreed or done thing with a consequence. Also records `target: commitment \| note \| event` | "Anna schickt dem Lieferanten bis Freitag das Angebot" (`commitment`); "Diese Woche bitte keine Anrufe nach 16 Uhr" (`note`) |
| `einmalig-ohne-wert` | One occasion, nothing to act on or look up: logistics of the meeting itself, small talk, an act already over without consequence | "Ich schick dir gleich den Link zum Call"; "Wir machen kurz fünf Minuten Pause" |
| `unklar` | Quote and context do not decide; the label carries one line why | "Das machen wir dann so" without the preceding turn |

Doubt between `einmalig-relevant` and `einmalig-ohne-wert`: `einmalig-relevant`, because a loss costs more than a
look. Doubt between `dauerhaft` and either one-off class: `unklar`. Doubt between `entscheidung-verlauf` and
`einmalig-relevant` (an agreed thing with a consequence, `event`): `entscheidung-verlauf` when the reason or the
choice among options is the content, `einmalig-relevant` when what follows from it is.

`quelle-nicht-kopieren` against its neighbours:

- against `einmalig-ohne-wert` (3): that one has no value; this one may have value, but the source holds it
  already. A copy would be a second truth that goes stale beside the source.
- against `entscheidung-verlauf` (5): a decision the source already documents is `quelle-nicht-kopieren`; one
  taken in the conversation and missing there, or a departure from it, is `entscheidung-verlauf`.
- against `falsch-extrahiert` (6): checked first; a statement that renders the quote wrongly is
  `falsch-extrahiert` whatever its source.
- Only when the context shows the source: read out of it, its content explained, or someone says it stands
  there. A statement that merely sounds like documentation is not `quelle-nicht-kopieren`, since a loss costs
  more than a pointer.

The three classes added in the measurement:

| Label | Detection | Loss rate | Misroute | Right kind |
|---|---|---|---|---|
| `entscheidung-verlauf` | counts as one-off (positive) | counts: kept as a lasting rule it is lost | – | target kind open (`resolution` or `event`); excluded until decided |
| `falsch-extrahiert` | excluded, as `unklar` | excluded | excluded | excluded; reported as the extractor's own error rate (weighted) |
| `quelle-nicht-kopieren` (from 2026-11-08) | excluded | excluded: not storing it is the intended outcome | excluded | none (at most a pointer); reported as its share, and its share per group of the review mode, since a wrong one would lose a case |

Labels given before key 7 stay valid; only the `unklar` ones are shown again (section "Source, not a copy").

## Edge cases

| Case | Example (invented) | Label, kind | What decides |
|---|---|---|---|
| Recurring with a date | "Jour fixe am Montag" | `dauerhaft`, rule | habit words and judge outweigh the anchor; the 6 false hits of test 3 are this case |
| Bounded rule | "Bis Jahresende gilt Preis X" | `dauerhaft`, rule with `expires_on` (the proposal path has no `valid_until`) | span word; never a one-off |
| One-off without anchor | "Anna schickt das Angebot an den Lieferanten" | `einmalig-relevant`, commitment, `due: none` | shape and judge only |
| Already done | "Anna hat das Angebot gestern verschickt" | `einmalig-relevant`, event; if an open commitment for it exists, the event closes it, no second entry. Without consequence: `einmalig-ohne-wert` | tense; judge |
| One-off with a lasting core | "Diesmal liefern wir ohne Aufpreis, weil sich die Baustelle verschoben hat" | `einmalig-relevant`, event or commitment. A rule only if the quote states the general case; none is derived from a precedent. Two statements in one quote are two proposals, labelled each | judge |
| Third-party promise without date | "Der Lieferant meldet sich wegen des Termins" | `einmalig-relevant`, commitment, `debtor` the supplier, `due: none`, `due_basis: stated` | shape and judge |
| Far date | "Am 15. März kommt der Prüfer", said in November | `einmalig-relevant`, commitment or note | judge; a far anchor is neutral, not counter-evidence |
| Agent proposal vs. extraction | `propose_rule` with kind and `expires_on` chosen by the agent | same verdict on its rule or note; the window of #14 may be thin | not in the 402 (extractor only); measured in practice test 4 |

## Stages

### S1: measure first

- **Build.** The label set (below), and a replay of today's detector over the 402 that records per labelled case
  the verdict and the stored outcome of practice test 3.
- **Measure.** Baseline: precision over the 13 hits (a census), weighted recall of today's detector, loss rate of
  `einmalig-relevant` under today's flow (expected near 100 % because of G4, measured, not assumed), share of
  each label, Cohen's κ of the two passes.
- **Accept.** All 263 cases labelled twice and reconciled; κ reported; `unklar` ≤ 10 % of labels; the number n
  of `einmalig-relevant` cases known.
- **Unlocks S2.** Labels frozen into `one-off.json`; the baseline fixed. n decides which loss bound is provable
  (effective n ≥ 35 for 10 %, ≥ 73 for 5 %; the weighting below makes it smaller than the plain count, e.g. 7 hits
  + 28 non-hits give 34.2); when it falls short, a further draw of non-hits with a new seed is labelled before the
  S3 gate (the tool takes a new `--out` and `--seed`).

### S2: signals, in shadow

- **Build.** One verdict per `rule` or `note`, `lasting | one-off | unsure`, plus a target kind and date:
  1. **Anchor** (deterministic): the current scan on statement **and** quote, resolved against `said_at`. A date
     within 21 days of `said_at` counts for one-off; a far date or one behind a bound word counts neither way.
  2. **Shape** (deterministic): one actor, one object, one completed or planned act ("will send", "schickt … zu");
     habit words (`immer`, `jeweils`, `every`) and modal rules (`muss`, `darf nicht`, `always ask`) count against.
  3. **Judge** (JEV, as quote support in #14, same window: speaker, sender, marked context): "Does this hold
     beyond one occasion? If not, what is owed, by whom, until when?" Answer `lasting | one-off | unsure` with a
     confidence, a target kind and a date from the quote or `null`.

  `one-off` when the judge says so at ≥ 0.7, or when anchor and shape agree and the judge does not say `lasting`
  at ≥ 0.7; `unsure` when any signal fired otherwise; else `lasting`. The verdict goes into the trace only;
  adoption is unchanged.
- **Measure.** Per signal and combined, on the frozen set: miss rate of `einmalig-relevant` (verdict `lasting`),
  misroute of `dauerhaft` (verdict `one-off`), precision and recall of "one-off", share of `unsure`, kind and
  date agreement with the label, judge cost.
- **Accept.** Miss rate of `einmalig-relevant`: Wilson upper ≤ 10 %. Misroute of `dauerhaft`: Wilson upper ≤ 5 %.
  Projected autonomy in mode A ≥ 10 %. Judge cost < $0.10 for the 857.
- **Unlocks S3.** A verdict good enough that redirecting on it loses less than today.

### S3: redirect instead of exception or reject

- **Build.**
  - Verdict `one-off` or `unsure` on a rule or note without a fitting `expires_on`: the exception `one-off`
    (id kept, it is referenced in `src/decision/policy/resolve.ts:24` and `src/approval/policy-queries.ts:33`)
    offers "keep as commitment / note until … / event", prefilled from the judge, with reject still possible.
    `unsure` no longer auto-adopts: an auto-adopted rule without date is a loss.
  - A decision `redirect` (contract below).
  - The writer refuses `expires_on` on `commitment` and `event` (G3).
  - Search: expired entries findable with a marker (G1), the page marks them (G2).
  - One sentence for the extractor and `propose_rule`: an arrangement for one occasion is worth keeping, as a
    `commitment` with `due`, a `note` with `expires_on` or an `event`, not as a `rule` (G5).
- **Measure.** On the replay: loss rate of `einmalig-relevant`, share routed to the right kind, misroute of
  `dauerhaft`, autonomy, cost. In practice test 4 on new data: the same, plus the person's choice on the
  redirect page (a reject of an `einmalig-relevant` case is a loss).
- **Accept.** The gate below, on the replay and again in practice test 4.
- **Unlocks.** An automatic redirect in mode A without a person is a later question, after kind agreement holds
  on new data.

### Contract sketches

```ts
// DecisionRequest, new variant. Owner: decision path (src/decision/decide.ts). Additive; exhaustive
// readers of decision kinds follow.
const Redirect = z.object({
  decision: z.literal("redirect"),
  version: Version,
  kind: z.enum(["commitment", "note", "event"]),
  details: z.unknown(), // checked against PROPOSED_DETAILS[kind]; null for note
  expires_on: Day.nullable(), // note only; refused for commitment and event
  statement: z.string().min(10).max(500).optional(),
  reason: Reason.optional(),
}).strict();
// Effect: a new entry of `kind` from the same source, quote, said_at and speaker, confirmed by the person;
// the original rejected with reason `redirected` and a link to the new ref.

// SearchRequest, new field. Owner: search (src/search). Additive.
include_expired: z.boolean().default(false), // head gets `expired: true` past `expires_on`
```

Widening `Change.kind` to every kind was rejected: it breaks "a kind is superseded only by its own kind" and
the writer's per-kind invariants (a commitment starts `open`).

## Metrics and gate

Lost means: rejected, dropped, auto-adopted as a rule or note without fitting `expires_on`, or stored where it
is not found (a commitment with `expires_on` after that day, a note expiring before its real end).

| Metric | Definition | Gate (the operator decides) |
|---|---|---|
| Loss rate | lost `einmalig-relevant` / all `einmalig-relevant` | target 0; Wilson 95 % upper ≤ 10 %, aim ≤ 5 % |
| Detection | precision and recall of verdict `one-off` against both one-off labels; `unklar` excluded | reported with Wilson intervals against the baseline |
| Right kind | share of `einmalig-relevant` routed to the labelled `target` | ≥ 0.85 |
| Misroute | `dauerhaft` with verdict `one-off` / all `dauerhaft` | Wilson 95 % upper ≤ 5 % |
| `unklar` | share of labels; share of verdict `unsure` | labels ≤ 10 %; verdicts bounded by autonomy |
| Autonomy | mode A, same replay (today 11.6 %) | ≥ 10 % |
| Cost | judge for the 857 (the JEV quote check cost ≈ $0.03) | < $0.10 |

**Zero proves nothing at small n.** With 0 losses in n cases the Wilson 95 % upper bound is
3.84 / (n + 3.84): n = 35 gives 9.9 %, n = 73 gives 5.0 %. So ≤ 10 % needs an effective n of at least 35
`einmalig-relevant` cases, ≤ 5 % at least 73; n is the effective n of the weighting below, never the plain count. The label set holds 7 one-offs among the hits and, at the 23 % of
the hand check (Wilson 12–41 %), roughly 30 to 100 among the 250 non-hits, both one-off classes together; the
relevant share is unknown until S1.

## Review mode (S1, from 2026-11-08)

Labelling 263 cases by hand from nothing took 16.6 s median per case in the first 25. Pass 1 therefore shows a
suggestion per case and the person checks it; a blind control group measures what the suggestion does to the
labels.

- **Suggestion.** `pnpm eval:one-off-suggest` (`eval/one-off/suggest.ts`) sorts every case of the sample, the
  blind ones too, into the labels of the scheme with a target and one line why. Model `claude-sonnet-5-5` through the
  subscription runner (`claude -p`, `src/extraction/claude-cli.ts`, the way of the practice tests), prompt
  `SYSTEM_PROMPT` in `eval/one-off/suggestions.ts`; the answers go to `~/.groundnote-praxis/labels/q17/suggestions.json`.
  It sees what the person sees (statement, quote, speaker, date, source, the same context window), never a
  detector output or a label of the person.
- **Cost (measured 2026-11-08).** 263 calls, 0 failures, 341 s with 4 in parallel, 909k input and 91k output
  tokens: $2.73 at list price (all input booked at the input price, so an upper bound). Over the subscription no
  price is billed per call. A first run with an earlier prompt cost the same ($2.78) and is kept aside.
- **Why this model.** It is neither the later Q17 judge nor the extractor. The judge of S2 is JEV with the
  question "Does this hold beyond one occasion?"; a person who checks that judge's own suggestions would
  measure the judge against itself, and S2 would grade on labels it shaped. The extractor (Opus,
  `claude-opus-5-5` in practice test 3) wrote the proposals and would grade its own output. Sonnet with the
  label scheme as its prompt shares neither model nor prompt with either.
- **Control group.** At the start of the review mode, 50 refs are drawn with seeds `<seed>/blind-hits` and `<seed>/blind` from the refs
  not yet labelled, hits and non-hits in proportion (the hit status is read for the draw and not kept). They are
  shown in the same layout with "kein Vorschlag" in place of the suggestion, mixed at random into pass 1.
  The suggestions are frozen into the label file at that moment.
- **Keys.** Enter takes the suggestion, a digit replaces it (`2` asks the target), `n` adds a note, `4` and an
  `unklar` taken with Enter ask one line why.
- **Earlier labels.** The 25 labels given before the review mode stay; the 7 `unklar` among them are shown again,
  at the end of pass 1, with their earlier label and note. These 25 are in neither comparison group: they were
  not assigned at random and the 7 are the hard cases. The version 1 file is kept once as `labels.v1.json`.
- **Pass 2** labels only the 50 blind refs again, blind, at least 24 h after pass 1 is complete; pass 3 decides
  their disagreements. The other refs have one pass, given with a suggestion in view.
- **Evaluation** (`status`, counts only):
  - agreement of pass 1 with the suggestion (same label, and the same target with `einmalig-relevant`), reviewed
    against blind, each with a Wilson interval, and the difference (anchor effect) with Newcombe's interval;
  - share of `einmalig-relevant` and `entscheidung-verlauf` in each group, since anchoring would lose them first;
  - per class, over the blind group's final labels, how often the suggestion puts the case elsewhere
    (`suggestion_miss`: the loss if the suggestion were taken unseen), and a 7 × 7 table suggestion × person;
  - the share of `quelle-nicht-kopieren` in each group, next to the loss classes (`class_share`): an anchor
    towards it would lose cases;
  - per label, its share among the pass 1 labels so far with a Wilson interval (`pass1_shares`);
  - κ and raw agreement of pass 1 and 2 over the 50.
- **Reading it.** At 50 against about 190 only a large anchor shows: the interval of the difference is about
  ± 12 points wide. An interval above 0 means labels moved towards the suggestion; then the reviewed labels do
  not enter the S2 gate alone, and a blind pass over a random part of them follows. `suggestion_miss` with about
  10 cases per class is descriptive, not a gate.

## Source, not a copy (from 2026-11-08)

Four of the first 31 labels of pass 1 were `unklar` with the same note: the statement comes from Notion (or the
code), so why store it again; that would copy a source of truth. The rule: when a statement stems from a
maintained source (Notion page, code, field description, kick-off document with references), Groundnote keeps
no copy as an entry of its own, at most a pointer to it. Stored is only what the source lacks: a decision taken
in the conversation that is not there yet, or a departure from it. In the measurement this is label 7
`quelle-nicht-kopieren` (section "Labels").

- **Requeued.** The `unklar` labels of pass 1 given before key 7 (four) are taken back once and shown again at
  the end of pass 1, after the 7 earlier ones, with their earlier label and note (`review.requeued`). Each keeps
  its group (three reviewed, one blind), so the comparison groups stay as drawn. Every other label stays.
- **New suggestions.** The prompt names the rule and its bounds against 3, 5 and 6. Suggestions are made again
  only for the refs still open in pass 1 (the requeued ones included), same model and runner as before; the
  file of the earlier prompt is set aside as `suggestions.<prompt_id>.json`, and the label file records the
  update (`review.updates`: time, model, prompt, refs). A labelled ref keeps the suggestion it was labelled with.
  The 9 reviewed or blind labels given under the earlier prompt (13 minus the four requeued) stay in the comparison; `status` counts the
  labels given under the new one (`updated_prompt`).
- **Control group unchanged.** The 50 blind refs and their draw stay; their open refs get the new prompt's
  suggestion as comparison value, as the reviewed ones do.
- **Cost (measured 2026-11-08).** Prompt `d021ea7b56b5`: 236 calls (263 minus 31 labelled plus the 4 requeued),
  0 failures, 307 s with 4 in parallel, 1.00M input and 87k output tokens: $2.87 at list price (upper bound, as
  above). Of the 236 suggestions, 49 are `quelle-nicht-kopieren`.
- **In the product only after Notion is searched.** Whether the rule may act in the product (an extractor or
  judge that drops or points instead of copying) depends on the proposal `docs/proposals/notion-retrieval.md`
  (in progress, branch `docs/notion-retrieval`): only once the search finds Notion itself. Until then a statement
  left out because "Notion has it" would be found nowhere through Groundnote, which is a loss. The measurement
  uses the label now; the product waits.

## Sample and labelling

- **Population.** The 402 `rule` and `note` proposals of practice test 3: 13 hits, 389 non-hits.
- **Sample.** All 13 hits and 250 non-hits drawn from the 389 with a fixed seed, kept with the labels.
- **Blind.** No detector output shown; hits and non-hits shuffled together.
- **Passes.** Since the review mode: pass 1 over all 263 with suggestions and the blind control group, pass 2
  and 3 over the 50 blind only (section above); κ is reported over the 50. Planned before it: two passes by the same person at least one day apart; reconciled; a third look decides each
  disagreement, a different target kind within `einmalig-relevant` included. Cohen's κ over the seven labels is
  reported, target agreement within `einmalig-relevant` too. A pass is closed once the next one has started.
- **Weighting.** The non-hits are a sample, the hits a census. Every estimate over the whole 402 weighs a
  non-hit case 389/250 ≈ 1.556 and a hit 1, e.g. recall = (TP_hit + 1.556 · TP_non) / (P_hit + 1.556 · P_non).
  An unweighted recall over the 263 overstates the hit stratum. Intervals use the effective n
  ((Σw)² / Σw²), with 0 losses too.
- **Tool.** `pnpm eval:one-off-suggest`, then `pnpm eval:one-off-label` (`eval/one-off/label.ts`). Labels stay in `~/.groundnote-praxis/labels/q17/`,
  never in the repository. After reconciling they become the eval suite `one-off.json` (proposal ref → label,
  target kind) in the format of `eval/quality`, in the operator's eval directory, so the nightly run reports it
  without case data in the repository.
- **Limits.** One person labels. Agent proposals and extractor drops are outside the population (G5). Thresholds
  are set on this set, so the S3 gate is repeated on practice test 4.
