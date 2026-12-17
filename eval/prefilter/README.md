# Pre-filter in front of the extraction (M2)

Question: can a cheap judge skip mails that the extraction would answer with `empty`, without
losing mails it would answer with `done`? Labels come from extraction jobs (`done` = useful,
`empty` = nothing to store). Measure: share of extractions saved at the largest threshold that
still keeps at least 98 % of the useful mails (`metrics.ts`). The threshold is chosen on the
measured scores themselves, so the saving is an upper bound until it is checked on new mails.

```sh
pnpm eval:prefilter -- --dry-run                                        # tokens and cost, no key, no network
pnpm eval:prefilter                                                     # synthetic mails.json → results/jev-1.14.0-synthetic.json
pnpm eval:prefilter -- --jev-model jev-1.16.0                            # another JEV model → results/jev-1.16.0-synthetic.json
pnpm eval:prefilter -- --out <name>                                     # results/<name>.json, for a repeated run
pnpm eval:prefilter -- --input <jsonl> --scopes <scope>                # local labels, prints numbers only
pnpm eval:prefilter-gemini                                              # Gemini Decision 1 → results/gemini-synthetic.json
```

- **JEV** (`jev.ts`): one `noul` per mail with the fixed question `PREFILTER_QUESTION`; the mail
  text goes to TypeSafe AI in the USA. Only items of `--scopes` (default `synthetic`) are sent,
  `privat` is refused outright, in any case and with spaces around it. Hard cap `--cap-usd`
  (default 0.05): a call that could pass it is not sent; it counts with a token per byte of its
  body and its one retry, as in `eval/support`. `results/jev-synthetic.json` is the recorded
  jev-1.14.0 run of 2026-11; no run writes that name. Key from `TYPESAFE_API_KEY` or the keychain item `typesafe-api-key`.
  `--jev-model` takes `jev-1.14.0` (default) or `jev-1.16.0`; any other value stops the run before the key
  and the network. The result names the requested model (`model`) and counts the model each answer names
  (`answeredModels`, `unreported` where it names none).
- **Gemini** (`gemini.ts`): the same question through `eval/gemini/decisions.ts`, Google, Gemini
  Developer API v1beta. Synthetic set only and no `--input`: the free tier of the key may train on
  what it receives. Key from `~/.config/groundnote/gemini-test.key` (mode 0600, never printed),
  paced below the free tier, hard cap `--cap-usd` at list price. Comparison with JEV:
  `eval/gemini/README.md`.
- **Synthetic set** (`mails.json`): 40 invented mails, 20 useful and 20 empty, with hard cases on
  both sides (a one-line decision is useful, a polite reply with a date is not). Easier than real
  mail; a result here shows whether the question works, not what it saves in practice.
- **Input format** for real labels (kept outside the repo, under `$TMPDIR` or the practice
  directory): JSON lines `{ "id", "scope", "label": 0|1, "text" }`.
- A local variant (fine-tuned mmBERT-base, MIT, and a logistic regression on frozen mmBERT
  vectors, both cross-validated) runs on the same labels outside the repo; results are reported
  with the numbers of `results/`.
