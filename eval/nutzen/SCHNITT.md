# Use watch ("Nutzen-Wache"): cut

Status: proposed (architect draft, 2026-11-17). Code plan only; nothing here is implemented. No real
data in this file or anywhere in the repository.

Goal: every week, measure whether an agent finds a statement from a mail or a meeting by itself when a
fitting question or incoming mail arrives. Numbers: top-1, top-5, quote fidelity, false hits; a history
and a baseline; a drop below the baseline is loud.

Two stages share one measuring core:

- **Stage 1 (now)**: local, on the Mac mini, weekly. Cases and a frozen copy of a real scope file live
  below `~/.groundnote-eval/nutzen/` (mode 700). The real `search()` runs with stage a only, as the server
  instance does (§7.8); a comparison run may add stage b with an allowed model (§7.9). Code of the current
  `main`. Stage c (JEV, network) never runs in the weekly watch; only the explicit comparison run
  `--stages abc` takes it (§7.10).
- **Stage 2**: the same core as `groundnote eval nutzen` on the server instance, with the stages the
  instance has configured, output numbers only, read by a new verb `groundnote-lesen nutzen <bereich>` in
  the hq repository.

## 1. Case format

One file per scope: `<evalDir>/nutzen/<scope>/cases.json`, mode 600, in a directory of mode 700.
`<evalDir>` is `evalDirOf(env)` (`src/quality/eval-set.ts`), so stage 1 (`~/.groundnote-eval`) and
stage 2 (the instance's `GROUNDNOTE_EVAL_DIR`) read the same layout with the same loader.

```ts
// src/quality/nutzen/cases.ts
/** Own prefix: `gq-` belongs to the quality set; `gu-example-` and `gu-fixture-` are never real. */
export const UseCaseId = z.string().regex(/^gu-[a-z0-9][a-z0-9-]{3,63}$/);

/** A statement the agent should meet: matched by quote and source, never by entry ref (re-extraction renumbers). */
export const ExpectedStatement = z
  .object({
    /** The core sentence as a person would cite it; at least MIN_QUOTE_CHARS (20) after normalizeQuote. */
    quote: z.string().min(20).max(2000),
    source: z
      .object({
        /** `source.id` of the scope file: `jamie:<id>`, `mail:<message-id>`, `chat:<id>`; stable across re-extraction. */
        id: z.string().regex(/^(jamie|mail|chat):\S{1,500}$/),
        /** For the operator reading the file; never matched (a title is neither unique nor stable). */
        title: z.string().max(300).optional(),
      })
      .strict(),
  })
  .strict();

export const UseCase = z
  .object({
    id: UseCaseId,
    /** question: an agent asks; mail: an agent searches for an incoming mail. */
    art: z.enum(["question", "mail"]),
    /** question: the question as asked; mail: subject, blank line, body, as the agent passes it. */
    text: z.string().min(1).max(20_000),
    /** Empty: nothing on record answers it, a negative case. */
    expected: z.array(ExpectedStatement).max(20),
    /** The moment the case is asked (UTC); default `frozen_at` of the copy (stage 1) or now (stage 2). */
    at: Instant.optional(),
  })
  .strict();

export const UseCaseFile = z
  .object({ version: z.literal(1), scope: ScopeName, cases: z.array(UseCase).min(1).max(500) })
  .strict()
  .refine((f) => new Set(f.cases.map((c) => c.id)).size === f.cases.length, { message: "a case id is used twice", path: ["cases"] });
```

Rules (as in `eval/quality/README.md`): errors name the file and a JSON path, never a value
(`UseSetError` with codes `use-set-invalid`, `use-dir-unsafe`); the scope in the file must equal its
directory; the loader refuses a file that is not mode 600 or not owned by the user.

Leak test: `test/memory/quality/no-cases-in-repo.test.ts` gets a third block that loads every
`<evalDir>/nutzen/<scope>/cases.json` and searches all tracked files for the case ids, the case texts
and the expected quotes (each at least 12 characters, like the `dataset.json` block). Fixtures and the
example use `gu-fixture-` / `gu-example-`. `evalScopes()` will list `nutzen` as a candidate scope
directory; that is harmless (`runNight` keeps only configured scopes, `loadEvalSet` finds no file there),
but `nutzen` must never become a scope name: the doc of `evalScopes` says so.

## 2. Metrics

Per case the core runs one search (§2.3) and keeps the top 5 entry heads (`isPassageHead` heads are
dropped before ranking: Notion passages are page text, not statements; same choice as the quality probe,
`src/memory/ops.ts:79-81`).

### 2.1 Hit

A head **hits** an expected statement when both hold:

1. `head.source.id === expected.source.id` (a statement from another mail with the same wording is not
   the one the case asks for);
2. with `s = normalizeQuote(head.source.quote)` and `e = normalizeQuote(expected.quote)`:
   `s.includes(e) || (e.includes(s) && s.length * 2 >= e.length)`.

Why not `sameText` (`src/quality/suites.ts:64`) as is: its upper bound (the longer at most twice the
shorter) stops an extractor from earning recall by quoting a whole window. In search there is nothing to
game, and the source must match as well; a stored quote that holds the cited sentence is what the agent
reads, however long. The lower bound stays: a stored quote that is only a small piece of the cited
sentence is not a find. Kind is not compared (re-extraction may turn a `note` into a `fact`).

The match lives in `src/quality/nutzen/match.ts` and gets its own unit tests.

### 2.2 Numbers (per scope, each a fraction `numerator/denominator`)

| Key | Denominator | Numerator |
|---|---|---|
| `top1` | positive cases | rank-1 head hits any expected statement |
| `top5` | positive cases | any of the top-5 heads hits any expected statement |
| `quote_fidelity` | top-5 heads of all cases whose source is `jamie`/`mail`/`chat` and not redacted (`head.source.redacted` absent) | `checkQuote(copy, …) === "found"` (`src/domain/quote-check.ts:940`); `jamie` takes `timestamp_s` from the stored row through the entry read port, never parsed from the formatted offset |
| `false_hits` | negative cases | the search in mode `message` returns at least one entry head |

Reported beside them, no alarm: `top1`/`top5` split by `art`; `reachable` (positive cases where a current version of
the scope that is neither rejected nor redacted hits at least one expected statement by §2.1, visibility not asked:
the ceiling of `top1` and `top5`; a case below it is missing from the memory, not missed by the search; kept beside
`reported` and not in the history, D475); `recall_at_5` (expected statements found / expected statements); `wrong_top1_message` (positive `mail` cases with a rank-1 head that hits nothing:
what the agent would cite wrongly); `fidelity_source_unknown` (heads where `checkQuote` says
`source-unknown`, counted as not faithful in `quote_fidelity`); `stage_b_ran` (searches where stage b
ran); `vectors_missing` (current versions without a vector of the model after the catch-up).

`quote_fidelity` should be 1: intake refuses a quote that is not in the source
(`src/domain/proposals.ts:192`). It watches drift: a migration that changes stored text or
normalisation, the output quoting another version, a cut in the bundle builder.

### 2.3 Mode per kind of case

| `art` | Caller | Request |
|---|---|---|
| `question` | `{ grantId: "service:nutzen", kind: "service", channel: "mcp" }` | `{ scopes: [scope], text, limit: 10, cross_scope: false, as_of: null, include_proposals: true, kinds: [...ENTRY_KINDS] }`, `purpose` absent (`lookup`) |
| `mail` | same caller | same request with `purpose: "message"` (fewer weak hits, `src/search/search.ts:256`) |
| negative (either `art`) | same caller | `purpose: "message"`, as `false_alarms_proactive` measures it; in `lookup` stage a nearly always returns something, so a negative there says nothing |

`channel: "mcp"` and not `"proactive"`: no product path calls `search()` on the proactive channel yet
(only the quality probe); an agent searching for an incoming mail is `mcp` + `purpose: "message"`, which
takes the same stage path (`stageQuery`, `src/search/search.ts:250-256`). `limit: 10` is what an agent
gets by default; the metrics read ranks 1–5. `now` is the case's `at`, else the copy's `frozen_at`
(stage 1): with the wall clock, entries would expire (`valid_until`, `expires_on`) week by week and the
frozen measure would drift without a code change.

`include_proposals: true` for the four metrics (§7.7): the watch measures whether the search finds the
statement; how much is approved is a number of its own. Every positive case is asked a second time with an
agent's default request; its top-5 hits are the reported `default_top5`: what an
agent sees today without approvals. No alarm rests on it.

**From V5 (architecture.md §17.8, built 2026-11-18).** The default request has no `include_proposals` key, so the
default view of §17.2 answers (proposals marked `unconfirmed`, some held for a person; since E-051, D484, ordered by relevance only).
`default_top1` and `default_top5` are metrics with an alarm (as `top1`/`top5`), but only against a baseline set
after V5: a baseline of `v: 1` has neither. Reported beside them: `default_confirmed_share` (top-5 heads of the
default request with level `confirmed`) and `unconfirmed_off_target` (unconfirmed or disputed rank-1 heads of the
default request that hit no expected statement). The refs of the unconfirmed or disputed top-5 heads of the default
request go into the history line (`unconfirmed_refs`, ids only); the next run reads in its own copy a person's newest
verdict on each at or after the version shown (`src/quality/nutzen/verdicts.ts`): confirmed or reviewed is right,
rejected or revoked wrong (`unconfirmed_wrong`), none or a ref gone is `unconfirmed_unjudged`. `unconfirmed_wrong`
alarms only from 20 judged heads, in the run and in the baseline, and is compared with the baseline's share across
frozen copies (the verdicts come from a later copy than the heads): one head more than the share predicts is drift,
two loud. That judgement is the history line's `wrong_verdict` (`ok`, `drift`, `loud`, `none` without a basis), apart
from `verdict`: the first run on a new copy, the one with judged heads, stays `no-baseline` (exit 2), and a loud
`wrong_verdict` ends the run with exit 1 beside it. The numbers line prints `wrong_verdict=`, the summary line adds
`unbestätigt_falsch <verdict>` when it had a basis. `report` marks a `standard` value of a line before V5 with `*`
(confirmed heads only then). Two passes must rank the default request alike too, else the run is `unstable`. Stage 2 answers in the shape hq reads (§4): the four case metrics and, from the default request,
`default_top5`, `default_top1`, `default_confirmed_share` and `unconfirmed_off_target`; the verdicts stay with stage 1,
since they need the previous run's refs, which never leave the server.

Stage 1 measures stage a by default (§7.8); a comparison run with `--stages ab --model <id>` needs stage b
on every search, and a search without it ends the scope with `stage-b-missing`, never with stage-a numbers.
Stage 2 measures the stages the instance has configured and reports `stage_b_ran` (searches where stage b
ran). Stage c is `null` in both stages.

## 3. Module cut

| Path | Responsibility | Used by |
|---|---|---|
| `src/quality/nutzen/cases.ts` | schema, loader, file and directory checks, `UseSetError` | 1, 2, leak test |
| `src/quality/nutzen/match.ts` | hit rule of §2.1 | core |
| `src/quality/nutzen/measure.ts` | `measureUse(cases, ports, fallbackAt)`: runs the cases, counts, returns `UseNumbers` (numbers and case ids only) | 1, 2 |
| `src/quality/nutzen/probe.ts` | `useSearchPort(db, deps)` over the real `search()` with `{ b, c: null }`; `useQuotePort(db)` over `checkQuote` | 1, 2 |
| `src/quality/nutzen/compare.ts` | pure: baseline + run → verdict (§3.2) | 1 (2 later, if wanted) |
| `src/search/semantic/indexer.ts` | export the body of `pass()` as `catchUpVectors(db, spec, embedder, deps)`; `startVectorIndexer` keeps using it | instance, stage 1 |
| `src/main.ts` → new `src/runtime/scope-wiring.ts` | lift `semanticStage()` (`src/main.ts:84-119`) and the `ScopeStore` options (`afterMigrate: rehashOnOpen`, `prepare: passageIndex`, `src/main.ts:237-250`) into one function | instance, stage 1 |
| `eval/nutzen/instance.ts` | local instance from a frozen copy (§3.1) | stage 1 |
| `eval/nutzen/history.ts` | `verlauf.jsonl`, `baseline.json`, `frozen.json` | stage 1 |
| `eval/nutzen/run.ts` | runner, `pnpm eval:nutzen` → `tsx eval/nutzen/run.ts` | stage 1 |
| `src/memory/ops.ts`, `src/ops/app.ts`, `src/ops/cli-eval.ts` | stage 2 route and verb (§4) | stage 2 |

The core imports nothing from `test/` or `eval/` (the semantic harness does: `eval/semantic/harness.ts`
imports `test/support/db.js` and copies the indexer loop as `embedAll`, `:136`; the nutzen runner must
not). The two stages differ only in the opener port: stage 1 migrates a frozen copy and catches up its
vectors; stage 2 opens a snapshot of the live file as `night.ts` does and measures the vectors as they
are (`vectors_missing` says how many are absent).

### 3.1 Stage 1: frozen copy and run

```
~/.groundnote-eval/                      700
  models/                                granite-embedding-311m-multilingual-r2 (`groundnote model fetch`)
  nutzen/                                700
    verlauf.jsonl                        600, append only, all scopes
    .run-XXXXXX/                         700, one per run, removed in `finally`, stale ones (> 12 h) first
    <scope>/                             700
      cases.json                         600, written by the operator only
      frozen.sqlite                      600, written by `freeze` only
      frozen.json                        600, { sha256, bytes, schema_version, frozen_at, data_at }
      baseline.json                      600, written by `baseline set` only
```

`pnpm eval:nutzen -- freeze --scope <s> --from <scope file>`:

1. refuse when `<file>-wal` exists with a size above 0 or a `<file>-journal` exists: the main file alone would
   miss committed rows (code `wal-pending`);
2. SQLite never opens the source (better-sqlite3 has no URI filenames, so no `immutable=1`, and a read-only open
   of a WAL file writes its `-shm` next to it): copy its bytes to `frozen.sqlite.tmp` (600, a stale one removed
   first, created exclusively); size and change time of the source must be the same before and after the copy
   (`wal-pending`); open the copy, `quick_check` (`copy-invalid`), check `meta.scope === <s>`
   (`scope-mismatch`), rename.

`pnpm eval:nutzen -- run [--scope s]`, per scope with `cases.json`:

1. `umask 077`; check the eval and nutzen directories (700, own user) and the case file (600);
2. `.run-XXXXXX/scopes/<s>.sqlite` ← byte copy of `frozen.sqlite` (600);
3. open it through the instance's own wiring (`src/runtime/scope-wiring.ts`) on a data dir in the run
   directory: migrations of the current `main`, `rehashOnOpen`, passage index; config from
   `parseConfig` with `search.semantic` off (stage a, as production) or, for `--stages ab --model <id>`, on with
   that model from `~/.groundnote-eval/models`; the scope `providers_allowed: ["local"]`, `reranker: false`,
   `search.reranker.enabled: false`. Only `--stages abc --model <id> [--jev-model <jev>]` (§7.10) sets the scope as a
   server scope with `reranker: true` (`providers_allowed: ["local", "typesafe"]`, every reranker value the server's
   default, `monthly_cap_usd` the run's cap of `--max-usd`); with stage c, before anything reads the copy, the
   bestand list of the scope (§7.11) tombstones in the copy what the server blocks;
4. with stage b only: `catchUpVectors` until no current version misses a vector (failed batch:
   `vectors-incomplete`, 69);
5. `measureUse` twice; differing ranked refs end the run `unstable` (3), because the tolerance below
   rests on a deterministic measure. With stage c a network model scores: differing passes are counted as
   `rank_differs` and the run keeps its verdict;
6. compare with `baseline.json` (§3.2), append one line to `verlauf.jsonl`, print one numbers line per
   scope, remove the run directory; at the end one summary line per scope for an Orca comment
   (`acme ok top1 9/10 top5 10/10 zitat 40/40 falsch 1/5 standard 0/10`, invented numbers).

`report [--scope s] [--last n]` prints per scope a table of the last `n` history lines (default 10): date
(UTC), short commit, stages, top1, top5, quote_fidelity, false_hits, default_top5, verdict; numbers only.

`baseline set --scope s [--from-line <n>]` copies the numbers of a history line (default: the last)
into `baseline.json`. It is a deliberate step, never automatic.

### 3.2 Baseline, tolerance, exit code

A baseline is valid only for the same `cases_sha256`, `kept_sha256` (the cases measured, §7.11), `frozen_sha256`, stages,
model (null for `a`) and `jev_model` (null without stage c). A new case file or a
new frozen copy leaves the scope without baseline (`no-baseline`, exit 2) until the operator sets one;
the run never adopts its own numbers, so a regression that lands together with new cases is not
swallowed.

The measure is deterministic: frozen data, frozen cases, frozen `now`, a pinned model, two identical
passes. What changes between weeks is the code on `main` (and the onnxruntime under the model). A
statistical bound such as the Wilson interval answers "would another sample of cases differ", which is
not the question here; at about 30 cases it spans ±13 to ±17 points and would only fire after five or
more lost cases. So the tolerance is counted in cases:

| Metric | quiet (`drift`, history only) | loud (exit 1) |
|---|---|---|
| `top1`, `top5` | 1 hit fewer than baseline | 2 or more hits fewer |
| `false_hits` | 1 more | 2 or more more |
| `quote_fidelity` | – | any head fewer (target 1, intake guarantees it) |
| `default_top1`, `default_top5` (V5, baseline of `v: 2` only) | 1 hit fewer | 2 or more hits fewer |
| `unconfirmed_wrong` (V5, from 20 judged heads in run and baseline) | 1 wrong head more than the baseline's share | 2 or more |

One case is about 3 points at 30 cases; a single flip can come from a float tie in the embedder, two
cannot be explained that way. Exit codes: 0 ok, 1 loud, 2 no valid baseline, 3 unstable, 64 usage,
65 case file invalid, 69 frozen copy, model, stage b or vectors missing (with stage c also: key missing, cost cap,
another JEV model in an answer, a search without stage c, a bestand list missing or refused). The weekly automation on the mini
(separate) turns exit 1, 2 and 3 into a loud message.

History line (one per scope and run, numbers, hashes and case ids only; from V5 `v: 2` with the six metrics, the
numbers of §2.3 "From V5" and `unconfirmed_refs`, the refs of the unconfirmed heads shown, ids without text; lines of
`v: 1` stay readable, `eval/nutzen/history.ts`):

```ts
const HistoryLineV2 = z.object({
  v: z.literal(2),                               // v: 1 lines (before V5) stay readable
  at: Instant,                                   // UTC
  scope: ScopeName,
  commit: z.string().regex(/^[0-9a-f]{40}$/), dirty: z.boolean(),
  cases_sha256: Sha256, kept_sha256: Sha256.optional(),   // the ids of the cases measured; absent before review R1
  frozen_sha256: Sha256,
  stages: z.enum(["a", "ab", "abc"]), model: ModelName.nullable(),   // null with stages a
  jev_model: JevModelName.nullable(),            // null without stage c (§7.10)
  cases: z.object({ question: Int, mail: Int, negative: Int }).strict(),   // with a bestand list: after faelle_ausgenommen
  metrics: z.object({ top1, top5, quote_fidelity, false_hits, default_top1, default_top5 }),   // each a Fraction
  reported: z.object({
    /* §2.2 reported numbers, by_art, duration_ms, the §2.3 numbers from V5 */
    jev: z.object({ calls, unmetered_calls, input_tokens, output_tokens, usd, stage_c, rank_differs }).optional(),   // stage c only
    bestand: z.object({ stand_utc, gesperrt_aussagen, gesperrt_quellen, nicht_vorhanden_aussagen, nicht_vorhanden_quellen, fassung_fehlt_aussagen, fassung_fehlt_quellen, faelle_ausgenommen }).optional(),   // stage c only (§7.11)
  }).strict(),
  verdict: z.enum(["ok", "drift", "loud", "no-baseline", "unstable"]),
  /** Case ids that lost or won a top-5 hit against the baseline: where to look, without content. */
  changed: z.object({ lost: z.array(UseCaseId), won: z.array(UseCaseId) }).strict(),
  top5_hits: z.array(UseCaseId),
  unconfirmed_refs: z.array(RuleRef),            // ids without text (§17.8)
  wrong_verdict: z.enum(["ok", "drift", "loud", "none"]),
}).strict();
```

## 4. Stage 2

- Route `POST /ops/eval/nutzen` `{ scope?: ScopeName }`, under the existing `exclusive(lock, "eval")`
  (`src/ops/app.ts:654`); `memoryOps().evalUse(scope)` takes a snapshot into `<dataDir>/.eval-XXXXXX`
  (`COPY_PREFIX`, `src/quality/night.ts:75`, so start-up and redaction remove a stale one), opens it with
  `openConnection(copy, { mustExist: true })`, runs `measureUse` with the instance's configured stage b
  (none while `search.semantic` is off, as on the server today) and `c: null`, `now` from the case or the instance clock, closes and deletes the copy. `409
  eval-dir-unset` without `GROUNDNOTE_EVAL_DIR`, as `eval run`.
- Verb `groundnote eval nutzen [--scope s] [--json]`. Exit 0 when every scope measured, 1 otherwise. No
  baseline on the server: the numbers go to hq, which keeps its own series.

```ts
export const EvalUseAnswer = z.object({
  scopes: z.array(z.object({
    scope: ScopeName,
    error: z.enum(["use-set-invalid", "too-many-cases", "time-budget", "run-failed"]).nullable(),
    cases: z.object({ question: Int, mail: Int, negative: Int }).strict(),
    metrics: z.object({ top1: Fraction, top5: Fraction, quote_fidelity: Fraction, false_hits: Fraction }).strict(),
    by_art: z.object({ question: z.object({ top1: Fraction, top5: Fraction }).strict(), mail: z.object({ top1: Fraction, top5: Fraction }).strict() }).strict(),
    reported: z.object({ reachable: Fraction, recall_at_5: Fraction, default_top5: Fraction, default_top1: Fraction, default_confirmed_share: Fraction, unconfirmed_off_target: Fraction, wrong_top1_message: Fraction, fidelity_source_unknown: Int, stage_b_ran: Int, vectors_missing: Int, duration_ms: Int }).strict(),
  }).strict()),
}).strict();
```

No case id, ref, text, quote or source id in the answer (unlike stage 1's local history).

hq (separate change there): `lesen.js` gets the verb `nutzen <bereich>`, which calls
`groundnote eval nutzen --scope <bereich> --json`, parses the answer against the fixed key list and
prints `nutzen.<key>=<zahl>`; any other key or a non-number ends with 65. Keys:
`nutzen.faelle.{frage,mail,negativ}`, `nutzen.{top1,top5,zitattreue,falsch}.{zaehler,nenner}`,
`nutzen.frage.{top1,top5}.{zaehler,nenner}`, `nutzen.mail.{top1,top5}.{zaehler,nenner}`,
`nutzen.erreichbar.{zaehler,nenner}` (`reachable`, D475), `nutzen.recall5.{zaehler,nenner}`, `nutzen.standard_top5.{zaehler,nenner}` (`default_top5`),
`nutzen.standard_top1.{zaehler,nenner}` (`default_top1`), `nutzen.standard_bestaetigt.{zaehler,nenner}`
(`default_confirmed_share`), `nutzen.unbestaetigt_daneben.{zaehler,nenner}` (`unconfirmed_off_target`),
`nutzen.falsch_top1_mail.{zaehler,nenner}`, `nutzen.quelle_unbekannt`, `nutzen.stufe_b_lief`,
`nutzen.vektoren_fehlen`, `nutzen.dauer_ms`, `nutzen.fehler.<code>=1`: 37 lines per scope (35 before D475, 29 before V5). Reader and
server change together: an answer with a key the reader does not admit, or without one it expects, ends with 65, so
hq's deploy bundle installs the reader of its own state (G1) in the same run as the image. All match the
wrapper's line gate (`^[a-z][a-z0-9_.:-]{0,120}=…`). Codes of a scope (`error` in the answer):
`use-set-invalid`, `too-many-cases`, `time-budget`, `run-failed`. Codes of the whole call (HTTP error, no
answer): `eval-dir-unset` (409, no `GROUNDNOTE_EVAL_DIR`), `scope-unknown` (400), `backup-running` (409, the
shared lock is held by a backup, a redaction or another eval).

Root step (hq, operator): install the new `lesen.js` to `/usr/local/lib/groundnote-lesen/` (root, 0644);
`groundnote-lesen` with the case `nutzen` (`[ "$#" -eq 2 ] && bereich_ok "$2"`); one sudoers line per
area (`groundnote-lesen nutzen acme` …); `GROUNDNOTE_EVAL_DIR` set for the service with the eval
directory (700, owned by the service user) inside the container and `nutzen/<scope>/cases.json` (600)
copied there. The in-container `timeout 100` must cover a snapshot plus about 60 searches; the route
logs `duration_ms` so that can be watched. The route holds the lock that backups and redactions share, and a
client that gives up does not end it, so the server ends the run itself: after `USE_TIME_BUDGET_MS` (60 s,
checked between cases) a scope ends `time-budget`, later scopes too, and the lock is free; a scope with more
than `MAX_SERVER_CASES` (100) cases ends `too-many-cases` without a snapshot. A case file above 4 MiB is refused
before it is read.

## 5. Tests (Vitest, invented data only)

- `test/quality/nutzen/cases.test.ts`: prefix, negative case, limits, `.strict()`, duplicate id, scope
  mismatch; error messages hold a file name and a path but no value; refuses directory ≠ 700, file ≠ 600,
  another owner.
- `test/quality/nutzen/match.test.ts`: containment both ways, the half-length bound, other source id is
  a miss, normalisation (whitespace, mail markers, hyphen at line end), kind ignored.
- `test/quality/nutzen/measure.test.ts`: fake ports; top-1/top-5/fidelity/false-hits arithmetic;
  passages and redacted sources left out; `source-unknown` counted apart; stage b not run ends the scope;
  negatives always in `message`.
- `test/quality/nutzen/probe.test.ts`: a scope file from `test/support/db.js` with invented mail and
  jamie sources, the real `search()` with a deterministic fake embedder; `question` vs `mail` reach
  `purpose` as in §2.3; `now` from `at`.
- `test/quality/nutzen/compare.test.ts`: tolerance table, invalid baseline key → `no-baseline`, better
  numbers never move the baseline.
- `test/eval/nutzen/run.test.ts`: `freeze` refuses a non-empty WAL and never writes next to the source;
  copies 600, run directory 700 and gone after success and after a throw; stale run directories removed;
  no case text, quote, source id or ref in stdout, stderr or `verlauf.jsonl` (a spy over every write).
- `test/ops/cli-eval-nutzen.test.ts` and the route: answer parses with `EvalUseAnswer`, refuses an
  unknown scope, `eval-dir-unset`.
- `test/memory/quality/no-cases-in-repo.test.ts`: the third block of §1 and a self-test with
  `gu-fixture-` ids.

## 6. Security boundaries

- Real cases, frozen copies, history and baselines only below `~/.groundnote-eval` (700/600); nothing in
  the repository, nothing in `$TMPDIR` outside a `.run-*` directory below the nutzen directory.
- stdout/stderr: numbers, scope names, verdicts and codes; errors carry a code, a file name and a JSON
  path, a thrown error only its class name (as `night.ts`). The local history may name case ids, never
  content; the stage 2 answer names none.
- Logger of the stage 1 run: counts warn/error events by name, prints no fields.
- No external model on real data: config with `reranker` off and `providers_allowed: ["local"]`, the
  probe passes no stage c; the only network use is `model fetch`, which carries no data. The one exception is
  the explicit comparison run `--stages abc` of §7.10, started by the operator with the key in the environment
  or the keychain; it sends to TypeSafe what the server's stage c sends (request and statements, no ids).
- SQLite never opens the source of a freeze: its bytes are copied and only the copy is opened and checked; the
  copy is the only file a freeze writes. Files of stage 1 are written by an exclusive temporary file and a
  rename; `verlauf.jsonl` is checked (regular file, 600, own user) and opened with `O_NOFOLLOW`.

## 7. Decisions (2026-11-17)

1. **Cases** are drawn by the implementing session (Claude, the provider that already extracts these
   scopes) from the frozen copy, never by Gemini or another external model; they live only in
   `~/.groundnote-eval/nutzen/<scope>/cases.json`. Every expected quote is checked against the copy
   before the file is written.
2. **Baseline** only by `baseline set`, never raised automatically.
3. **Stage 2** without stage c, so both stages measure the same thing and cost nothing.
4. **`mail` text**: the whole mail as an agent passes it.
5. **Scope names**: the case directory follows the scope name on the server; the frozen
   copies were taken from files whose `meta.scope` already carries that name.
6. **Server eval directory and the E9 extension** stay with the coordinator's root bundle.
7. **Proposals count** (2026-11-17): on the server every statement is still proposed (all of
   them in every measured scope, no decision yet), so a measure with `include_proposals: false` finds nothing. The four
   metrics take `include_proposals: true`: the watch measures whether the search finds the statement; the
   approval state is a number of its own (`default_top5`, reported, no alarm).
8. **Stage a like production** (2026-11-17): the server runs with `search.semantic.enabled: false` and
   `reranker.enabled: false`, so stage 1 measures stage a without a model by default; `stage-b-missing` is no
   longer a duty of every run. Stage 2 measures the instance's configured stages.
9. **No model of Chinese origin** (coordinator, 2026-11-17): a comparison run `--stages ab --model <id>` takes
   only `granite-embedding-311m-multilingual-r2` or `granite-embedding-97m-multilingual-r2`; `bge-m3` (BAAI) and
   Qwen are refused with `model-refused` (exit 64). embeddinggemma is not in the model table yet.
10. **Stage c only as an explicit comparison of JEV models** (V-29, 2026-12-18): to measure jev-1.14.0 against
    jev-1.16.0 on real cases, `run --stages abc --model <granite-…> [--jev-model jev-1.14.0|jev-1.16.0]` (default
    jev-1.14.0, the server's model) adds stage c as the server runs it for a scope with `reranker: true`. Without a
    key (`TYPESAFE_API_KEY` or keychain item `typesafe-api-key`) nothing runs (`key-missing`, 69); `--jev-model`
    without `abc` is a usage error (64). A guard over the whole run (`eval/nutzen/jev.ts`) sends no call that could
    pass the run's cap with its body ceiling (`--max-usd`, default 0.25, at most 0.5 USD; `cost-cap`, 69) and stops at the first answer naming another model
    (`jev-model-mismatch`, 69). The history line carries `stages: "abc"` and `jev_model`; a baseline is valid only
    for the same JEV model. Per scope the run adds a `jev` line and `reported.jev`: calls, unmetered calls, input and
    output tokens as the provider reported them, USD as booked against the cap, the stage c states per search and
    `rank_differs`, the cases the two passes ranked differently, which ends no run `unstable`; at the end one
    `jev total` line with the cost of the whole run (reported and booked tokens, USD, cap), also after an error.
    Every search of a stage c run must run stage c: a fallback to stage b (provider error, timeout, budget) measured
    no JEV model and stops the scope (`stage-c-missing`, 69); "nothing to rerank" counts as run (review R2).
11. **No historical copy sends what the server no longer holds** (V-29, finding S1, Ruben 2026-12-18: "Gelöschte,
    gesperrte, widerrufene oder inzwischen geschwärzte Inhalte dürfen nicht über historische Kopien erneut an externe
    Anbieter gelangen … Diese Prüfung muss künftig technisch vor jeder entsprechenden Messung stattfinden."). `run
    --stages abc` needs `--bestand <scope>=<file>` for every scope it measures: the output of the server verb
    `groundnote-lesen bestand <scope> <seit>`, lines `key=number` with `bestand.stand_utc`, `bestand.seit_utc` (unix
    seconds), `bestand.bereich.<sha256 hex of the scope name>=1` and per blocked target `bestand.gesperrt.<sha256 hex>=1`,
    the hash (UTF-8, lower-case hex) of the target in the form of `redaction.target`, `rule/<rule id>` or
    `source/<source id>`, never of the bare id. A key under `bestand.gesperrt.` or `bestand.bereich.` with anything but
    64 lower-case hex characters and the value 1 refuses the list (a hash in another form would block nothing); other
    keys are ignored. A file of this user, 600, in a directory of this user, 700, as `cases.json`. Before the first
    copy every scope's list is checked; a missing, unsafe or unreadable list, one older than 24 h or from the future,
    one written for another scope (swapped files), or one whose `seit_utc` lies after the copy's data state stops the
    whole run before any copy and call (`bestand-refused`, 69). The data state is `data_at` of `frozen.json`, which
    `freeze` reads from the copy: the latest of `rule_version.changed_at`, `decision.decided_at`, `source.fetched_at`,
    `source_version.fetched_at` and `redaction.redacted_at`. `frozen_at` is no bound: a file last changed a week before
    `freeze` misses what the server blocked in that week. A `frozen.json` without `data_at` asks to freeze again.
    Required as well (finding S5, S6): `bestand.anzahl.gesperrt`, equal to the hash lines read (a hash twice refuses),
    and the server's counts `bestand.anzahl.regeln_vor_stichtag`, `quellen_vor_stichtag` (rules created, sources
    fetched before `seit`) and `regel_hoechste_nummer`. rule, source and decision are append-only, so an id the copy
    holds can be missing on the server only after a restore to an older backup, and no hash can name it. A byte copy
    of `frozen.sqlite` in a run directory is counted with the server's queries before any copy is opened for a search;
    more rules or sources before `seit`, or a higher rule number, than the server counts stop the run
    (`bestand-refused`, 69). Counts miss a restore inside the window whose new rows got the old numbers again (finding
    S8), so the list carries a positive list as well: `bestand.vorhanden.<sha256 hex>=1` per rule of the server, hash of
    `rule/<id>@<rule.created_at>`, and per source, hash of `source/<id>@<source.fetched_at>`, the time exactly as its
    stored text, and `bestand.anzahl.vorhanden`, required and equal to those lines (strict as `gesperrt`). Every rule
    and source of the run copy without its pair gets a tombstone before the first read, as a blocked one, together with
    the rules of such a source; cases whose expected source is withheld so are left out. A row pair says that a rule
    exists, not which text it had (finding S9): `bestand.fassung.<sha256 hex>=1` per `rule_version` row, hash of
    `rule/<rule_id>#<version>@<changed_at>`, and per `source_version` row from version 2, hash of
    `source/<source_id>#<version>@<fetched_at>` (time as stored text, version decimal without leading zeros), and
    `bestand.anzahl.fassungen`, required and strict as `vorhanden`. A rule or source of the copy with even one version
    without its pair is withheld whole before the first read, the rules of such a source with it
    (`fassung_fehlt_aussagen`, `fassung_fehlt_quellen`). A case is left out when its expected source is withheld or
    holds a withheld statement, whatever withheld it (blocked, absent, a version missing). The blocks and count checks
    above stay. A baseline holds only for the same cases measured (review R1): the history line and the baseline keep
    `kept_sha256`, SHA-256 of the ids of the cases measured, sorted, one per line, and `validFor` compares it; a list that
    leaves other cases out ends `no-baseline`, never `loud` over cases it did not measure. A baseline or history line
    without the key (written before it) stands for every case of its file with stages `a` and `ab`, which never take a
    list and whose file `cases_sha256` pins (review R11); with stage c it holds for no run, and `baseline set` refuses
    such a line. The list is read
    through one descriptor (`O_NOFOLLOW`, `fstat` for type, mode, owner and size), so no path can be swapped between
    the check and the read.
    `eval/nutzen/bestand.ts` then tombstones the blocked rules and sources in the run copy, never in `frozen.sqlite`,
    with the purge a redaction runs, so the filters every external judge already passes (`redactedIds`,
    `targetsSendable`, `passageForJudge`) and stage a withhold them; a list of its own beside those filters would be a
    second path to keep in step. Stricter than the server: a statement taken from a blocked source is withheld as
    well, its wording comes from that source. Cases whose expected source is blocked, or is the source of a blocked
    statement, are left out of the run, counted, never sent. Per scope `<scope> bestand gesperrt_aussagen=… gesperrt_quellen=… nicht_vorhanden_aussagen=…
    nicht_vorhanden_quellen=… fassung_fehlt_aussagen=… fassung_fehlt_quellen=… faelle_ausgenommen=…` and
    `reported.bestand`; neither carries a hash or an id.

## Implementation notes (stage 1 and the core, 2026-11-17)

Where the code differs from the cut above, the code is right:

1. **`freeze` copies bytes, not through `immutable=1` and the backup API.** better-sqlite3 is built with
   `SQLITE_USE_URI=0`, so a `file:…?immutable=1` name does not open, and a read-only open of a WAL file writes
   its `-shm` next to the source. With no WAL content and no rollback journal the main file holds every committed
   row, so `freeze` copies its bytes (size and change time equal before and after, else `wal-pending`), opens the
   copy, runs `quick_check` (`copy-invalid`) and checks `meta.scope` (`scope-mismatch`). SQLite never opens the
   source.
2. **Scope wiring is a set of helpers, not one function** (`src/runtime/scope-wiring.ts`): `scopeStoreOptions`
   (scopes, `afterMigrate: rehashOnOpen`), `vectorPrepare` (`passageIndex`, which belongs to the indexer, not to
   the `ScopeStore` options), `embedderHandle`, `semanticStageOf` and `semanticStage`, which `main.ts` uses as
   before. Stage 1 starts no background indexer: it runs `catchUpVectors` once.
3. **`catchUpVectors(db, spec, embedder, { scope, force, now, log, stopped })`** answers the number of failed
   batches; `prepare` stays with the caller.
4. **The hit rule reads both quotes with `readings()`** (`normalizeQuote`, mail markers dropped, a hyphen at a line
   end both ways), so §5's normalisation cases hold. The schema also checks the §1 comment: an expected quote is at
   least `MIN_QUOTE_CHARS` after `normalizeQuote`.
5. **jamie `timestamp_s`** comes from the `rule_version` row of the head's ref: `KindsEntryReadPort` does not
   expose it.
6. **`measureUse(scope, cases, ports, fallbackAt, requireB)`**: `ports` holds `search`, `quotes` and `vectorsMissing`; the
   answer is `{ ok: false, error: "stage-b-missing" }` or the numbers, with the ranked refs per case for the
   stability check (never written anywhere). Stage c is `null` by construction of the search port.
7. **History line and baseline carry `top5_hits`** (case ids with a top-5 hit): `changed` against the baseline
   needs them. `reported` holds `by_art` and `duration_ms` as well.
8. **`quote_fidelity` is loud** when the count of unfaithful heads (denominator − numerator) rose: the
   denominator moves with the code.
9. **Exit 70** for an unexpected error (class name only). Several scopes: the worst code wins, in the order
   70, 69, 65, 3, 1, 2, 0. `baseline set --from-line` is a line number of `verlauf.jsonl` and refuses an
   `unstable` line.
10. **Stages and model**: `useConfig(scope, modelDir, { stages, model })`; `measureUse(…, requireB)` ends with
    `stage-b-missing` only for a comparison run; stage 2 passes `false` and counts `stage_b_ran`. The answer
    of stage 2 has no `stage-b-missing` any more. Every positive case runs two searches (with proposals and
    the default request), so `stage_b_ran` counts both.
11. **Stage 2** lives in `src/quality/nutzen/server.ts` (`evalUse`), wired by `memoryOps().evalUse`; the verb
    prints `scope top1 … top5 … zitat … falsch … standard … stufe_b n` to stderr, `--json` the parsed answer.
12. **`nutzen` stays a valid scope name** (review R5): refusing it in the config would change `ScopeName` of
    docs/architecture.md, and a doctor line would add a check id to the doctor contract (`src/ops/schemas.ts`,
    docs/cli.md). Both are contract changes for a case that does no harm: a scope `nutzen` would read its quality
    suite files from `<evalDir>/nutzen/`, where the use watch keeps only subdirectories, so neither reads the
    other's files. The doc of `evalScopes` keeps the warning.
