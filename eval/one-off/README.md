# Q17 label tool

Blind labelling of the `rule` and `note` proposals of a practice run for
[`docs/proposals/q17-one-off.md`](../../docs/proposals/q17-one-off.md) (stage S1, measurement). The tool
holds no case data: it reads the scope files read-only and writes its labels outside the repository
(`--out` inside the repository is refused).

```sh
pnpm eval:one-off-label            # next open pass: 1, then 2 (a day later), then 3 (disagreements)
pnpm eval:one-off-label status     # counts, agreement, Cohen's kappa; no refs, no content
```

Defaults: scopes `~/.groundnote-praxis/r3/data/scopes`, labels `~/.groundnote-praxis/labels/q17/labels.json`
(directory 700, file 600, written after every key), seed `q17-praxis-3`, all detector hits plus 250
non-hits. Options: `--pass 1|2|3`, `--scopes`, `--out`, `--seed`, `--size` (the last three on the first
start only; a further draw takes a new `--out` and `--seed`). Pass 2 opens a full day after pass 1; a pass
closes once the next has started.

Keys: `1` dauerhaft, `2` einmalig-relevant (then `c` commitment, `o` note, `e` event), `3`
einmalig-ohne-wert, `4` unklar (asks one line why), `←`/`b` back, `n` note, `q` quit. A pass resumes where it stopped.
Hits and non-hits are mixed and nothing of the detector is shown; pass 3 takes every disagreement, a different
target included, and shows the two earlier labels.
