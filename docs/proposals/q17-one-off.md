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

Replaces `lasting | one-off`. One label per proposal, decided in this order:

| Label | Rule | Examples (invented) |
|---|---|---|
| `dauerhaft` | Read with speaker and context, it applies to more than one occasion: habit, standing condition, recurring date, a bounded period in which it applies repeatedly | "Jour fixe ist montags um 9"; "Bis Jahresende gilt der Aktionspreis von 49 €" |
| `einmalig-relevant` | One occasion, and someone would act on it or look it up later: an owed act, something that holds for a period, an agreed or done thing with a consequence. Also records `target: commitment \| note \| event` | "Anna schickt dem Lieferanten bis Freitag das Angebot" (`commitment`); "Diese Woche bitte keine Anrufe nach 16 Uhr" (`note`) |
| `einmalig-ohne-wert` | One occasion, nothing to act on or look up: logistics of the meeting itself, small talk, an act already over without consequence | "Ich schick dir gleich den Link zum Call"; "Wir machen kurz fünf Minuten Pause" |
| `unklar` | Quote and context do not decide; the label carries one line why | "Das machen wir dann so" without the preceding turn |

Doubt between `einmalig-relevant` and `einmalig-ohne-wert`: `einmalig-relevant`, because a loss costs more than a
look. Doubt between `dauerhaft` and either one-off class: `unklar`.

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

## Sample and labelling

- **Population.** The 402 `rule` and `note` proposals of practice test 3: 13 hits, 389 non-hits.
- **Sample.** All 13 hits and 250 non-hits drawn from the 389 with a fixed seed, kept with the labels.
- **Blind.** No detector output shown; hits and non-hits shuffled together.
- **Passes.** Two passes by the same person at least one day apart; reconciled; a third look decides each
  disagreement, a different target kind within `einmalig-relevant` included. Cohen's κ over the four labels is
  reported, target agreement within `einmalig-relevant` too. A pass is closed once the next one has started.
- **Weighting.** The non-hits are a sample, the hits a census. Every estimate over the whole 402 weighs a
  non-hit case 389/250 ≈ 1.556 and a hit 1, e.g. recall = (TP_hit + 1.556 · TP_non) / (P_hit + 1.556 · P_non).
  An unweighted recall over the 263 overstates the hit stratum. Intervals use the effective n
  ((Σw)² / Σw²), with 0 losses too.
- **Tool.** `pnpm eval:one-off-label` (`eval/one-off/label.ts`). Labels stay in `~/.groundnote-praxis/labels/q17/`,
  never in the repository. After reconciling they become the eval suite `one-off.json` (proposal ref → label,
  target kind) in the format of `eval/quality`, in the operator's eval directory, so the nightly run reports it
  without case data in the repository.
- **Limits.** One person labels. Agent proposals and extractor drops are outside the population (G5). Thresholds
  are set on this set, so the S3 gate is repeated on practice test 4.
