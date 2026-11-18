# Window size of the extraction (D447)

Question: does a window of 60 000 characters (`WINDOW_MAX_CHARS`) find as much as one of 20 000, with valid quotes and
the right due days and amounts, at fewer tokens? The quality run of `groundnote eval run` cannot answer it: its capture
cases are finished context packs (`src/quality/eval-set.ts`), so the window size never enters the measure.

```sh
pnpm eval:windows -- --dry-run                                   # windows, need tokens and estimate_usd per size, no call
pnpm eval:windows -- --model claude-opus-5-5 [--concurrency 3]   # both sizes through `claude -p` → results/windows-<model>.json
```

- **Set** (`corpus.ts`): four invented mails, each with one attachment of about 118 000 characters of neutral project
  text, deterministic from a seed. Each attachment holds ten planted commitments with a due day and an amount; half of
  them end the paragraph where a window of 20 000 characters ended (a seam of the old size), half stand between two
  seams. Easier than real mail: the filler holds nothing worth keeping, so the measure is recall, not precision.
  A window ends between paragraphs and the next one repeats the last of them (`WINDOW_OVERLAP`), so the old size cut no
  sentence at a seam and read a seam sentence twice; "at a seam" measures the edge of a window, not a cut sentence.
- **Run** (`run.ts`): the packs come from `buildPacks` with the size as its last argument, no candidates and no
  participants; every window is called as `ModelExtractionProbe` calls it (render, `checkWindow`, one more attempt with
  the remedy) through the subscription CLI as the extraction runner calls it (`claudeCliModel`), so no key and no list
  price is spent; `list_usd_of_cli_usage` prices that usage at list price. It is no forecast of the API way: the CLI
  adds its own prompt to every call.
- **Metrics** per size: recall of the planted sentences by any entry and by a commitment (an extracted quote matches
  when one holds the other and is at most twice as long, as in `eval/quality`), due day and amount right, recall at a
  seam and inside, windows retried and refused with their issue codes, accepted entries after the dedupe across
  windows, those it removed as overlap and those that match no planted sentence, tokens, output tokens per call and per
  window of at least half the size (`per_window`). The amount counts only when the statement names it: a matching
  quote holds it anyway.
