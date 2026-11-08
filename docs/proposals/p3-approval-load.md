# P3: approval load after phase 2 (2026-11-08)

Question: do the exceptions page and the bulk decision (Q9, `POST /v1/rules/bulk-decision`) make the
load of a person bearable in daily use? Basis: practice test 3 after #14 (mode A, 857 proposals,
99 adopted, 11.6 %) and the code on `main` @ 466e761.

## Finding: no

- In mode A a proposal waits for a person for a mandatory exception (`exception:<e>`), a sensitive
  class the operator set to `review` (`class-review:<class>`), or the daily limit
  (`src/decision/policy/resolve.ts`, first match wins).
- The bulk decision takes only `class-review:*`, `mode-manual` and `daily-limit`, and never a rule with
  a mandatory exception (`src/decision/bulk.ts`, invariant 12; tested in
  `test/approval/bulk-decision.test.ts`, "refuses the whole call with 409 mandatory-exception").
- Practice test 3 counted mandatory exceptions on almost every held proposal (first measure:
  quote-support 648, uncertain/digit-run 489, external-sensitive 409, injection 134 … on 857). Its
  report gives no count of class-review or daily-limit holds; whatever their number, the bulk
  decision reaches none of the proposals with a mandatory exception, and those are the bulk of the 758.
- With the default `max_auto_per_day` (20) the bulk form takes the daily-limit overflow of the
  adoptable ones. That is the cheap part of the load: those proposals passed every check already.
- Sending is not the limit (`decisions_per_minute` 60). Reading is: practice test 2 needed 187 s of
  pure sending for 174 decisions, plus reading time that was not measured.
- Structure load (P3's other half) stays fixed: 76 % auto-adopted, the rest in 30 single decisions and
  one bulk confirm (practice test 2).

So the rule side of P3 stays **open**. The load is set by how many proposals carry a mandatory
exception, and most of those exceptions are detector noise or a judgement a person can make for a
whole group.

## Proposal

In order of load removed per unit of work. None weakens invariant 12: a proposal with a mandatory
exception is still never adopted without a person looking at it.

1. **Remove false mandatory exceptions at the source** (already proposed, not yet built):
   Q16 (`encoded-payload` on Teams `hostedContents` placeholders: 12 of 12 sampled were false,
   134 `injection` holds), Q1 (`external-sensitive` judged on the proposal and the quoted window, not
   the whole source; 122 of 409 came from source patterns only). Measure by re-judging the 758
   with the new ruleset, as #14 did for `quote-support`.
2. **Bulk reject by reason.** Rejecting never adopts, so a group reject does not touch invariant 12.
   The exceptions page groups the mandatory exceptions by first exception and offers "reject all
   shown" with one reason (for example "no lasting value"); each rule still gets its own `decision`
   row with reason `bulk-reject:<exception>`, and `rejected_fts` keeps them for "previously rejected
   similar" (D17). Same transaction rule as the bulk confirm: one refusal rolls the call back.
3. **Expiry of untouched proposals.** A proposal that waits longer than
   `approval.proposal_ttl_days` (proposal: 14) leaves the queue as `expired`: not rejected, not
   searchable by default, still found with `include_proposals: true`, and a new proposal of the same
   quote is not blocked. The daily load is then the inflow, not the backlog.
4. **Confirm and next.** The rule page of an exception gets "confirm, next" and "reject, next" that
   go to the next item of the same group instead of back to the list; this halves page loads per
   decision and keeps the person in one reason.
5. **Order by value.** Commitments with a due date and contradictions first, then rules, then notes;
   proposals expire from the end of that order.

## Measurement plan

- Load per day = held proposals per scope and day after the change; source: `classification` with
  `outcome = 'review'` by `classified_at`, on the practice test 3 store replayed with the new ruleset.
- Time per decision: gaps between consecutive `decision.decided_at` of one person within a session
  (gap ≤ 5 min), median and p90, before and after "confirm and next".
- Quality: in a sample of 100 bulk-rejected and 100 expired proposals, the share a person would have
  confirmed (Wilson 95 % interval).
- Targets (the operator decides): at most 15 single decisions per scope and day in mode A, and at most
  5 % correct rules among bulk-rejected ones.
