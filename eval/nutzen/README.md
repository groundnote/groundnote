# Use watch ("Nutzen-Wache"), stage 1

Measures every week whether an agent finds a statement from a mail or a meeting by itself when a fitting
question or incoming mail arrives: the real `search()` with stage a, as the server runs it (a comparison
run adds stage b with an allowed model; only the explicit comparison of JEV models adds stage c, SCHNITT §7.10),
on a frozen copy of a real scope file, on the code
of the current checkout. The four metrics count proposed statements; `default_top1` and `default_top5`
ask an agent's default request, which shows proposals marked unconfirmed and holds some for a person
(architecture.md §17.2, §17.8). A run keeps the refs of the unconfirmed heads it showed and reads, in the
next run's copy, how many of them a person rejected or revoked (`unconfirmed_wrong`). The cut and its decisions are in
[SCHNITT.md](SCHNITT.md); the core is `src/quality/nutzen/`.

Cases and copies live **with the operator, never in a repository**, below `GROUNDNOTE_EVAL_DIR`
(default `~/.groundnote-eval`, mode 700). Every case id starts with `gu-`; invented ones in tests use
`gu-fixture-` or `gu-example-`, and `test/memory/quality/no-cases-in-repo.test.ts` searches every tracked
file for the ids, texts and expected quotes of the real set.

## Commands

```sh
pnpm eval:nutzen -- freeze --scope <s> --from <scope file>   # copy a scope file into <s>/frozen.sqlite
pnpm eval:nutzen -- run [--scope <s>]                         # measure every scope with a cases.json, stage a
pnpm eval:nutzen -- run --stages ab --model <id>              # comparison run with stage b (granite-… only)
pnpm eval:nutzen -- run --stages abc --model <id> --jev-model <jev> [--max-usd <n>] [--scope <s>] --bestand <s>=<file> ... # stage c (JEV), V-29
pnpm eval:nutzen -- report [--scope <s>] [--last <n>]         # the history as a table of numbers
pnpm eval:nutzen -- baseline set --scope <s> [--from-line <n>] # adopt a history line as the baseline
```

`freeze` refuses a source with WAL content or a rollback journal and a file whose `meta.scope` is
another scope; SQLite never opens the source. `run` copies the frozen file into a run directory, opens
it through the instance's wiring (migrations, rehash; with stage b the passage index and a vector catch-up),
measures twice and compares with the baseline of the same stages, model and JEV model. bge-m3 and Qwen are refused
(`model-refused`).

`--stages abc` measures stage c as the server runs it for a scope with `reranker: true` (TypeSafe allowed, the
server's threshold and timeout), with `--jev-model` `jev-1.14.0` (default) or `jev-1.16.0`. It needs the key in
`TYPESAFE_API_KEY` or the keychain item `typesafe-api-key` and sends to TypeSafe what the server's stage c sends.
Every call is counted with its body ceiling against the cap of the whole run (`--max-usd`, default 0.25, at most
0.5 USD); one that could pass it is not sent (`cost-cap`). The last line, `jev total …`, gives the cost of the run:
tokens as the provider reported them, tokens booked with the ceiling, USD and the cap. An answer naming another model than the one asked stops the run (`jev-model-mismatch`). Every
search must run stage c; one that fell back (provider error, timeout, budget) stops the scope with `stage-c-missing`,
"nothing to rerank" counts as run. `baseline set` is the only way a baseline changes; `--from-line`
is a line number of `verlauf.jsonl`, the default the scope's last line.

`--variant production,pool,jev-only` (SCHNITT §7.12, with `--stages abc` only) measures variants of stage c on one run
copy per scope: `production` as the server runs, `pool` with `search_order: "pool"` (both without the probe, byte for
byte the server's stage c), `jev-only` with the probe of stages-b-c.md §18 (`admit: visible`). `--features` sets the
candidate text of jev-only (default `statement`); sets apart by `;` are each a jev-only run of their own, the ablation in
one run. A set beyond the statement runs without a variant in clear text, so the statement alone and a larger set are two
separate runs, for example `--features statement` and then `--features statement,speaker_sender,date_validity,status`;
the free text features `quote`, `details`, `context`, `subject_title` are gone (variant A, then R5): one of them
is an unknown feature and ends with 64, the dry run too. `--request <name>` names a request of
`requests.ts`. Anything not released (`RELEASED_FEATURES`, `RELEASED_REQUESTS`, jev-only outside `privat` and
`sylvester-ug`) ends `release-missing` (69) before the first copy. Every pass starts the replay cache empty and runs the
variants in order, so pool reads production's answers to the same bodies (`cache_hits`). Per variant: the numbers line,
one line per case group (`frage`, `mail`: `top1`, `top5` with proposals, the status of the default request's rank-1 head;
`negativ`: with a head, a scored head, abstained, below the reranker threshold, coverage), one `group=mail proactive`
line (every mail case asked as the server answers a message unasked: `purpose: "message"`, the default request,
stage c's `threshold_proactive`, the same limit; `cases`, `shown` with a head, `heads_shown`, `abstained`,
`same_as_production` with the same shown set) and a `jev` line; one history
line per variant with `variant`, `features` and `request`, and a baseline holds only for the same three.
`--dry-run` reads no key and sends nothing: a recording client scores every head 1, so the verdict reads the full first
ten (an upper bound); per variant and feature set `calls`, `cache_hits`, `ceiling_tokens`, `usd_ceiling`, at the end
`dry total … fits=yes|no` against `--max-usd`. It writes no history and needs `--bestand` as a real run.

The frozen copy does not know what the server redacted, rejected or withdrew after `freeze`. So `--stages abc` needs,
for every scope it measures, `--bestand <scope>=<file>` (SCHNITT §7.11): the output of `groundnote-lesen bestand
<scope> <seit>` on the server, a file of this user with mode 600 in a directory with mode 700. Lines `key=number`;
required are `bestand.stand_utc` and `bestand.seit_utc` (unix seconds), `bestand.bereich.<sha256 hex>=1`, the hash
of the scope name, `bestand.anzahl.gesperrt` (the number of hash lines below) and `bestand.anzahl.regeln_vor_stichtag`,
`bestand.anzahl.quellen_vor_stichtag` and `bestand.anzahl.regel_hoechste_nummer`; a frozen copy with more rules or
sources before `seit`, or a higher rule number, than the server counts is refused, because the server went back to an
older state and cannot name what it lost; `bestand.anzahl.vorhanden` with one `bestand.vorhanden.<sha256 hex>=1` per
rule (`rule/<id>@<created_at>`) and source (`source/<id>@<fetched_at>`) the server holds, the time as stored text, the
positive list: every rule and source of the copy without its pair is withheld, also when the server gave its number
again after a restore; `bestand.anzahl.fassungen` with one `bestand.fassung.<sha256 hex>=1` per rule version
(`rule/<id>#<version>@<changed_at>`) and source version from 2 on (`source/<id>#<version>@<fetched_at>`): a rule or
source with one version of the copy without its pair is withheld whole; `bestand.anzahl.hoechste` with one
`bestand.hoechste.<sha256 hex>=<n>` per rule (`rule/<id>@<created_at>`) and source (`source/<id>@<fetched_at>`, 1 without a later version), the pairs of `vorhanden`: the
server's highest version, and a rule or source the copy holds in a lower one is withheld whole with its cases
(`veraltet_aussagen`, `veraltet_quellen`); read is every `bestand.gesperrt.<sha256 hex>=1`, the hash of a blocked target as
`redaction.target` names it (`rule/<rule id>` or `source/<source id>`, UTF-8, lower-case hex), never of the bare id.
Every hash has exactly 64 lower-case hex characters and the value 1; other keys are ignored. Without a file for a
scope, or with one that does not parse, is older than 24 h, comes from the future, was written for another scope or
begins after the copy's data state (`data_at` in `frozen.json`, the latest change in the copy; a `frozen.json`
without it asks to freeze again), nothing is copied and nothing is sent (`bestand-refused`, 69). What it blocks is
tombstoned in the run copy before the first search, together with every statement taken from a blocked source;
cases whose expected source is blocked or holds a blocked statement are left out. Per scope one line
`<scope> bestand gesperrt_aussagen=… gesperrt_quellen=… nicht_vorhanden_aussagen=… nicht_vorhanden_quellen=…
fassung_fehlt_aussagen=… fassung_fehlt_quellen=… veraltet_aussagen=… veraltet_quellen=… faelle_ausgenommen=…` comes before the numbers line. A case is left
out when its expected source is withheld or holds a withheld statement, whatever withheld it. A baseline holds only
for the same cases measured (`kept_sha256`). One set before that key existed still holds with stages `a` and `ab`,
which measure every case of the file; with stage c it holds for no run, and `baseline set` refuses a stage c line
without it.

## Files

| Path below `<evalDir>/nutzen/` | Mode | Written by |
|---|---|---|
| `<scope>/cases.json` | 600 | the operator (format: `src/quality/nutzen/cases.ts`) |
| `<scope>/frozen.sqlite`, `<scope>/frozen.json` | 600 | `freeze` |
| `<scope>/baseline.json` | 600 | `baseline set` |
| `verlauf.jsonl` | 600 | `run`, one line per scope and run: numbers, hashes, case ids |
| `.run-XXXXXX/` | 700 | `run`, removed when the run ends; one older than 12 h is removed by the next run |

The models of a comparison run come from `<evalDir>/models` (`groundnote model fetch`).

## Output and exit codes

stdout carries one line per scope: verdict, stages, case counts and every number as `numerator/denominator`;
with stage c a second line `<scope> jev calls=… unmetered_calls=… input_tokens=… output_tokens=… usd=… rank_differs=…
stage_c={…}` (both passes, tokens as the provider reported them, `stage_c` the stage c state per search);
at the end one summary line per scope for an Orca comment
(`acme ok top1 9/10 top5 10/10 zitat 40/40 falsch 1/5 standard 0/10`, or `acme fehler <code>`).
stderr carries errors as a code with a file name or a JSON path, and the count of warn/error events by
name. Neither ever holds a case text, a quote, a source id or a ref.

| Exit | Meaning |
|---|---|
| 0 | every scope ok, or one case off (`drift`, history only) |
| 1 | loud: two cases fewer at top-1 or top-5, two more false hits, or any unfaithful quote more |
| 2 | no valid baseline (new cases, other cases measured, new frozen copy, other stages or another model) |
| 3 | unstable: the two passes ranked different refs (not with stage c: there `rank_differs` counts them) |
| 64 | usage (also `--jev-model` or `--bestand` without `--stages abc`, or `--bestand` for a scope the run does not measure), or a refused model |
| 65 | case file, history or baseline invalid, or a directory or file with the wrong mode or owner |
| 69 | frozen copy, model, stage b or vectors missing, WAL pending, source of another scope; with stage c the key missing (`key-missing`), the cap reached (`cost-cap`), another JEV model answering (`jev-model-mismatch`), a search without stage c (`stage-c-missing`) or a bestand list missing or refused (`bestand-refused`) |
| 70 | an unexpected error (its class name only) |

Several scopes: the worst code wins, in the order 70, 69, 65, 3, 1, 2, 0.
