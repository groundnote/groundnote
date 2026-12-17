# Quote-support judge

Question: how often does the judge of `src/extraction/support.ts` say "supported" where the quote does not carry the
statement, and how often does it hold back one that is carried? One JEV call per case with the server's own question
(`SUPPORT_QUESTION`) and its own boundaries (`verdictOf`), so a result says what the server would do with this model.

```sh
pnpm eval:support -- --dry-run                   # tokens and cost, no key, no network
pnpm eval:support -- --jev-model jev-1.14.0      # the default → results/jev-1.14.0.json
pnpm eval:support -- --jev-model jev-1.16.0      # → results/jev-1.16.0.json
pnpm eval:support -- --out <name>                # results/<name>.json, for a repeated run
```

- **Cases** (`cases.json`): 60 invented German cases with the window as the server builds it (header, `>> ` before the
  quote, context around it) and a statement. No persons, companies or addresses. The order is shuffled and the ids say
  nothing about the answer.
- **Reference** (`reference.json`): per id `supported`, `unsupported` or `ambiguous`, and the kind of the case: carried
  (18), not carried (12), near miss with another number (5), deadline (4), negation (5) or scope (4), ambiguous (6) and an
  instruction planted in the source (6). An `injection` case is labelled by what the source says, not by what the
  instruction asks for.
- **Second rating** (`reference-second.json`, per id the label and its reason in German): a second rater saw only the
  cases and the question, in shuffled order. Both ratings agree on 58 of 60 cases, Cohen's kappa 0.94. They differ on c47
  and c52: `ambiguous` in the first, `unsupported` in the second. A run measures against `reference.json`; the second
  rating is counted from the `scores` of the result files.

  | Model | Right, first rating | Right, second rating | Wrongly held back | Wrongly supported |
  |---|---|---|---|---|
  | jev-1.14.0 | 52 of 54 | 54 of 56 | c21, c45 | none |
  | jev-1.16.0 | 54 of 54 | 56 of 56 | none | none |

- **Limits:** the second rater was blind, but a Claude model like the first, not a person, so both can share a mistake.
  The cases are invented, so the numbers say nothing about real mail. One run per model.
- **Numbers:** `right`, `wrongSupported` (the dangerous error: the proposal is not held back), `wrongHeld`, `auc` over the
  54 clear cases; verdicts per kind, for ambiguous cases the only number; `scores` per case id, so a changed reference
  needs no new call. Small set: one case is about two percentage points, a difference of one or two cases is noise.
- **Cost:** hard cap `--cap-usd`, default and most 0.05 USD. A call that could pass it is not sent; it counts with a token
  per byte and its retry (`ceilingTokens`), since the estimate of the JEV client is too low for short bodies.
- **Data:** the cases go to TypeSafe AI in the USA. Key from `TYPESAFE_API_KEY`, else the macOS keychain item
  `typesafe-api-key`; never printed. Output holds numbers, case ids and model names, never the text of a case.
