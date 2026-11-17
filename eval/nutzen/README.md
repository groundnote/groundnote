# Use watch ("Nutzen-Wache"), stage 1

Measures every week whether an agent finds a statement from a mail or a meeting by itself when a fitting
question or incoming mail arrives: the real `search()` with stages a and b (bge-m3), never stage c, on a
frozen copy of a real scope file, on the code of the current checkout. The cut and its decisions are in
[SCHNITT.md](SCHNITT.md); the core is `src/quality/nutzen/`.

Cases and copies live **with the operator, never in a repository**, below `GROUNDNOTE_EVAL_DIR`
(default `~/.groundnote-eval`, mode 700). Every case id starts with `gu-`; invented ones in tests use
`gu-fixture-` or `gu-example-`, and `test/memory/quality/no-cases-in-repo.test.ts` searches every tracked
file for the ids, texts and expected quotes of the real set.

## Commands

```sh
pnpm eval:nutzen -- freeze --scope <s> --from <scope file>   # copy a scope file into <s>/frozen.sqlite
pnpm eval:nutzen -- run [--scope <s>]                         # measure every scope with a cases.json
pnpm eval:nutzen -- baseline set --scope <s> [--from-line <n>] # adopt a history line as the baseline
```

`freeze` refuses a source with WAL content or a rollback journal and a file whose `meta.scope` is
another scope; SQLite never opens the source. `run` copies the frozen file into a run directory, opens
it through the instance's wiring (migrations, rehash, passage index), catches its vectors up, measures
twice and compares with the baseline. `baseline set` is the only way a baseline changes; `--from-line`
is a line number of `verlauf.jsonl`, the default the scope's last line.

## Files

| Path below `<evalDir>/nutzen/` | Mode | Written by |
|---|---|---|
| `<scope>/cases.json` | 600 | the operator (format: `src/quality/nutzen/cases.ts`) |
| `<scope>/frozen.sqlite`, `<scope>/frozen.json` | 600 | `freeze` |
| `<scope>/baseline.json` | 600 | `baseline set` |
| `verlauf.jsonl` | 600 | `run`, one line per scope and run: numbers, hashes, case ids |
| `.run-XXXXXX/` | 700 | `run`, removed when the run ends; one older than 12 h is removed by the next run |

The models come from `<evalDir>/models` (`groundnote model fetch`).

## Output and exit codes

stdout carries one line per scope: verdict, case counts and every number as `numerator/denominator`.
stderr carries errors as a code with a file name or a JSON path, and the count of warn/error events by
name. Neither ever holds a case text, a quote, a source id or a ref.

| Exit | Meaning |
|---|---|
| 0 | every scope ok, or one case off (`drift`, history only) |
| 1 | loud: two cases fewer at top-1 or top-5, two more false hits, or any unfaithful quote more |
| 2 | no valid baseline (new cases, new frozen copy or another model) |
| 3 | unstable: the two passes ranked different refs |
| 64 | usage |
| 65 | case file, history or baseline invalid, or a directory or file with the wrong mode or owner |
| 69 | frozen copy, model, stage b or vectors missing, WAL pending, source of another scope |
| 70 | an unexpected error (its class name only) |

Several scopes: the worst code wins, in the order 70, 69, 65, 3, 1, 2, 0.
