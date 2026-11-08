# Q17: rework of the `one-off` check (design, not built)

Practice test 3: `one-off` (ruleset `r11`, `src/decision/policy/one-off.ts`, D358) fired 13 times on
857 proposals; precision ≈ 54 % (7 of 13), recall ≈ 7 %. In the hand checks one-off and no-lasting-value
entries are the largest error class: 4 of the 78 newly adopted, 7 of the 8 wrong in a sample of 100
confirmed entries.

## Why the check misses

- It reads only the **statement** of a `rule` or `note` and looks for a near time anchor. The
  extractor rewrites what was said into a general sentence and drops "diese Woche", "morgen" or the
  date; the anchor stays in the quote. Most one-off arrangements carry no anchor in the statement at
  all ("Anna sends the offer to the supplier").
- An anchor is a weak sign on its own: a standing rule can name a date ("Jour fixe am Montag"), and
  the bound words (`ab`, `seit`, `immer` …) catch only some of them. That is the false half.
- A one-off arrangement is often the wrong kind: it should be a `commitment` with a due date or a
  `note` with `expires_on`, not a `rule`.

## Design

One verdict per proposal, `lasting | one-off | unsure`, from three signals:

1. **Anchor, wider window** (deterministic, cheap): the current anchor scan on the statement **and**
   on the quote, with the anchor resolved against `said_at`. A date or relative day that falls within
   21 days of `said_at` counts; a date far from it, or behind a bound word, does not.
2. **Shape** (deterministic): a single actor plus a single object plus a completed or planned single
   act (past tense, "will send", "schickt … zu") in a `rule`; habit words (`immer`, `jeweils`, `every`)
   and modal rules (`muss`, `darf nicht`, `always ask`) count against.
3. **Judge** (JEV, as quote support in #14): the window of #14 (speaker, sender, marked context) and
   the question "Does this hold beyond one occasion?", answer `lasting | one-off | unsure` with a
   confidence. About the cost of a quote-support call (< $0.0001).

Verdict: `one-off` when the judge says `one-off` at ≥ 0.7, or when signals 1 and 2 agree and the judge
does not say `lasting` at ≥ 0.7; `unsure` otherwise when any signal fired; else `lasting`.

Outcome:

- `one-off` on a `rule` or `note`: the mandatory exception `one-off` stays, and the approval page
  offers "keep as commitment / note with `expires_on`" with the resolved date prefilled, so the person
  changes the kind instead of rejecting.
- `unsure`: no exception; the proposal adopts in mode A but is listed under "auto-adopted today" with
  the tag `maybe one-off` (Q5's list), so a person can retract it.
- The extractor and `propose_rule` get one sentence: an arrangement for one occasion is a
  `commitment` with `due`, not a `rule`.

## Measurement plan

- Labelled set: the 857 proposals of practice test 3, kept with the operator. Label all 13 current hits
  and a random sample of 250 non-hits as `lasting | one-off`, blind to every detector output; two
  passes by one person a day apart, disagreements decided in a third look.
- Metrics: precision and recall of the verdict `one-off` with Wilson 95 % intervals; the share of
  `unsure`; per signal the hits alone, to see what each adds.
- Effect: autonomy in mode A (today 11.6 %) and the no-lasting-value share among auto-adopted entries
  (today 4 of 78, and 7 in a sample of 100) on the same replay.
- Gate (the operator decides): precision ≥ 0.8 with a lower bound ≥ 0.6, recall ≥ 0.5, autonomy not
  below 10 %, judge cost below $0.10 for the 857.
- Run as an extra `eval` suite (`one-off.json`: proposal ref → label) in the format of
  `eval/quality`, so the nightly run reports it without case data in the repository.
