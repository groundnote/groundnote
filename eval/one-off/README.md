# Q17 label tool

Labelling of the `rule` and `note` proposals of a practice run for
[`docs/proposals/q17-one-off.md`](../../docs/proposals/q17-one-off.md) (stage S1, measurement; section "Review
mode"). The tools hold no case data: they read the scope files read-only and write labels and suggestions
outside the repository (`--out` inside the repository is refused).

```sh
pnpm eval:one-off-suggest          # one suggestion per case (claude-sonnet-5-5, subscription runner); resumes
pnpm eval:one-off-label            # next open pass: 1 (review), then 2 (blind 50, a day later), then 3
pnpm eval:one-off-label status     # counts, agreement, anchor effect, kappa, Wilson; no refs, no content
```

Defaults: scopes `~/.groundnote-praxis/r3/data/scopes`, labels and suggestions in `~/.groundnote-praxis/labels/q17/`
(`labels.json`, `suggestions.json`; directory 700, files 600, written after every key or answer), seed
`q17-praxis-3`, all detector hits plus 250 non-hits. Options of the label tool: `--pass 1|2|3`, `--scopes`, `--out`,
`--seed`, `--size` (the last three on the first start only). Of the suggestion run: `--model`, `--parallel`,
`--limit`, `--command`.

Pass 1 is the review mode. Its first start needs a suggestion for every case; it freezes them into the label
file, draws a blind control group of 50 (shown with "kein Vorschlag", mixed in) and keeps a copy of a version 1
file as `labels.v1.json`. Labels given before stay; `unklar` ones come again at the end with the earlier label. Key 7 came later
(2026-11-08): on the next start the `unklar` labels of pass 1 come again once at the end, each in its group; a
changed prompt needs `pnpm eval:one-off-suggest` first, which asks only the cases still open in pass 1 and sets
the earlier file aside as `suggestions.<prompt_id>.json`; the label tool then freezes the new suggestions for
those cases. Labelled cases keep theirs.
Pass 2 labels the 50 blind cases again, a full day after pass 1; pass 3 takes their disagreements. A pass closes
once the next has started.

Keys: Enter takes the suggestion (pass 1), `1` dauerhaft, `2` einmalig-relevant (then `c` commitment, `o` note,
`e` event), `3` einmalig-ohne-wert, `4` unklar (asks one line why), `5` entscheidung-verlauf, `6` falsch-extrahiert,
`7` quelle-nicht-kopieren (a maintained source such as Notion or the code holds it already),
`←`/`b` back, `n` note, `q` quit. A pass resumes where it stopped. Nothing of the detector is shown.
