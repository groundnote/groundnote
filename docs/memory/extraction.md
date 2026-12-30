# Package 3 `extraction`: what was built and where it departs

Contract: [docs/memory.md](../memory.md) §2, §11 and the addendum of 2026-11-06 (quote support). This page
names what the package delivers, what the integration has to wire and the departures D311–D320.

## What exists

| Part | File | Contract |
|---|---|---|
| Job table, claims, usage, entry outcomes | `src/db/migrations/scope/0017-extraction.ts` | §2 trigger, completeness, cost |
| Batch lane and state (D415) | `src/db/migrations/scope/0037-extraction-batch.ts` | §2 runners |
| Job of a stored version, in the writer's transaction | `src/extraction/listener.ts` (`ExtractionListener`) | `SourceVersionListener` |
| Leases, retry delays, cap, deadline, backfill | `src/extraction/jobs.ts` | §2 retry, cost, completeness |
| Segments and overlapping windows | `src/extraction/segments.ts` | §2 context pack |
| Context pack per window | `src/extraction/pack.ts` | §2 context pack, §4 |
| Framed prompt and output schema | `src/extraction/prompt.ts` | invariant 11, §2 runners |
| Checks in code | `src/extraction/check.ts` | §2 checks, §2 output |
| From entry to `EntryProposal` | `src/extraction/proposals.ts` | §2 output, §4 `ensure` |
| Claim and deliver | `src/extraction/service.ts` (`ExtractionService`) | §2 runners |
| Quote support | `src/extraction/support.ts` (`QuoteSupportJudge`) | `QuoteSupportPort` |
| One runner for both ways, probe | `src/extraction/runner.ts` (`ModelRunner`, `ModelExtractionProbe`) | `ExtractionRunner`, `ExtractionProbe` |
| Models: API and subscription CLI | `src/extraction/anthropic.ts`, `src/extraction/claude-cli.ts` | `ExtractionModel`, decision 2 |
| Message Batches client (no caller yet) | `src/extraction/anthropic-batch.ts` (`anthropicBatchClient`) | `ExtractionBatchClient`, D415 |
| External runner program | `src/extraction/external-main.ts`, `src/extraction/http-jobs.ts`, `examples/runner/` | §2 runners |
| External sample judge runner | `src/extraction/judge-runner.ts`, `src/extraction/judge-external-main.ts`, `examples/runner/judge.sh` | approval-modes.md §2, D490, D491 |
| HTTP routes | `src/http/routes/extraction.ts` | `POST /v1/extraction/jobs/claim`, `…/:id/result` |
| Ops answers and CLI | `src/extraction/ops.ts`, `src/extraction/ops-schemas.ts`, `src/ops/cli-extraction.ts` | `doctor`, profile change |
| Redaction targets | `src/extraction/redaction.ts` | `RedactionTargets` |

Every checked entry goes to `ProposalPort.propose`; the extractor confirms nothing, and a verdict of the
quote support judge only reaches the proposal through `quoteSupportEffect` in package 1's `settle`.

## For the integration

1. Register migration 0017 in `src/db/migrations/scope/index.ts` and list the four tables
   (`extraction_job`, `extraction_claim`, `extraction_usage`, `extraction_entry`) among the classified
   tables of `test/db/redaction-schema.test.ts`: they hold ids, enums, counts and code-written texts only
   (D312). The ownership check refuses both edits on this branch, although the maintainers allowed them.
2. Call `ExtractionListener.stored` around `storeAndRefresh` in `src/feeders/ingest.ts` and
   `src/http/routes/sources.ts`, inside their transactions.
3. Build `ExtractionService` with the real `IdentityPort`, `ProposalPort` and a `PackEntrySource` over
   search a+b (candidates) and `EntryReadPort` (entries citing the source); pass package 2's sighting
   reader as `sightings` once it reads more channels (D314).
4. `registerExtraction(app, { ...routeDeps, extraction })`, with the body limit of `/v1/sources` for the
   result route. Add `job-not-found`, `lease-expired`, `lease-mismatch` and `windows-incomplete` to
   `ErrorCode` if the error body should go through `ApiError` (D318).
5. Wire `QuoteSupportJudge` with a `SupportAsk` over the `ask` method package `output` adds to the JEV
   client; that adapter books usage in `ai_usage` and answers `budget` at the reranker's cap (D319).
6. Ops routes `GET /ops/extraction/:scope` (`extractionStatus`) and `POST /ops/extraction/:scope/backfill`
   (`extractionBackfill`), two entries in `CLI_ROUTES`, and `extractionCommands({ status, backfill })` in
   the CLI command table; `doctor` turns red on `overdue > 0` (D320).
7. Pass `RULESET` as `ExtractionSettings.ruleset` from a file AT2c lets import the policy (D317).
8. For the internal runner: `ModelRunner({ jobs: service, model: anthropicModel(…), name: "internal" })`
   on a timer, with the key from `memory.extraction.api_key_env`. `anthropicModel` needs a price per
   million tokens, since an API call counts against the cap; `memory.extraction` has no key for it yet
   (open point for package 0).

## Retiring proposals of an older version (D410)

When the job of the newest own version of a source ends `done` or `empty`, `ExtractionService` calls
`ProposalPort.retireOutdated(scope, source, version, job)`: the open extraction proposals filed from an older version
(their `rule_source_check` row `proposed`) that nobody ever confirmed are replaced without successor. A quote the job
extracts again takes over the old proposal's key already in its filing. A proposal replaced without successor gives
its `proposal_key` up, so the same quote said again in a later version is filed as a new open proposal rather than
answering `duplicate` with one nobody can decide; an expired proposal is retired the same way. A job of a version a newer own one overtook ends
`skipped(version-replaced)` at the claim or at delivery and files nothing. A heading-only version (D402) and a lane copy
make no version outdated. The model sees the earlier entries of the source in `PREVIOUS ENTRIES`, in every window of the source, and
repeats in each window only those a segment of that window still carries; an entry no window repeats is retired.

## Requeue after a ruleset change (D411)

`profile_hash` covers prompt version, model and kinds; the ruleset of the classification is no part of it. Only its
secret scan can end a job, so a new ruleset creates no job and re-extracts nothing else:

- A job that ends `rejected_output` stores `rejected_code` (`secret-detected`, `intake-refused`, `identity-held`,
  `over-hard-limit`, `invalid-output`; `secret-detected` wins when the refused entries carry several codes) and the
  active ruleset as `rejected_ruleset`.
- The backfill of the first claim of a scope in a process and `extraction backfill` queue again the jobs of the current
  profile that ended `secret-detected` under another or an unknown ruleset (`requeueSecretRejected`), and nothing else.
  Their `extraction_entry` rows go, their usage stays; attempts, remedy and both columns start over. A rerun stamps the
  active ruleset, so the next start finds nothing. Unlike a `deliver-failed` fault the start does this unasked: the
  cause, the ruleset, has changed by definition.
- A requeued job of a version a newer own one overtook ends `skipped(version-replaced)` at the claim (D410).
- Scope migration 0034 derives the code of stored rejections from their issues (ruleset unknown) and sets the marker
  `extraction_rehash`. Every open of a scope file rewrites right after the migrations (`ScopeStore` option
  `afterMigrate`, wired by `main` with `rehashOnOpen`), once per file and only while extraction has a profile,
  the stored hashes of the current prompt, model and kinds under every ruleset `r1` up to the active one to the new
  formula: per version the row of the newest ruleset, unless the version already has a row of the new hash; a
  rewritten rejection learns its ruleset. Rows beside it keep their old hash and stay inert like any replaced profile.
  So `extraction status` and `doctor` count nothing overdue after the deploy, and the claim and the backfill find the
  new formula. The log line `extraction-profile-rehash {scope, jobs, rulesets}` names what moved. No loop of its own at
  start: opening every scope file there would cache its handle ahead of the first request and skip its open check.
- The quality fingerprint keeps the ruleset and its value (`rulesetProfileHash`, D347): stored green runs stay valid,
  and a new ruleset still needs a green run before it goes live.
- Not yet: a job that ended `done` while some of its entries were refused as `secret-detected` is not queued again;
  see the follow-up in `docs/proposals/decouple-secret-ruleset.md`.

## Batch lane (D415)

Backfill and re-extraction run over the Message Batches API at half the price; fresh mails stay with the single claim
(the subscription runner or the internal one).

- **Switch per scope, default off.** `memory.scopes.<scope>.extraction_batch: true` turns it on; the config refuses it
  without `memory.extraction.api_key_env` (`extraction-batch-needs-key`) and without `provider: anthropic`
  (`extraction-batch-needs-anthropic`), and the start refuses a key variable that is unset or empty
  (`extraction-secret-missing`). It does not depend on the runner: fresh versions stay with the subscription runner
  (`claude -p`) or the internal one, the batch runner runs in the service with the key `api_key_env` names, read through
  the same secret source as the internal runner's, never from the code. The scope's `providers_allowed` applies as on the single claim: a job of a
  scope without the provider ends `skipped(provider-not-allowed)` and no batch is sent. Data protection: batches are
  not eligible for zero data retention and the provider keeps them up to 29 days, hence the DELETE right after
  collecting and the opt-in per scope; whether a scope may use it is the operator's decision at rollout.
- **State.** Scope migration 0037: `extraction_job.lane` (`live` | `batch`), `batch_id` and the state `batched` (lane
  `batch`, a batch, no lease, no outcome); the table `extraction_batch` (`submitting`, `in_progress`, `canceling`,
  `ended`, `collected`, `deleted`, `lost`; provider id, request count, reserved dollars, times; no text, D312; not
  exported). Scope migration 0039 adds `failures` (failed steps in a row) and `last_error` (the last failure's class and
  SQLite code, at most 100 characters, never a message).
- **Lanes.** A freshly stored version is always `live`, also while a backfill batch runs. The jobs `backfill` creates
  (through `listener.stored` with its lane parameter), the revived ones (A, B, A, `--faults`, `--expired`) and the
  secret requeue take `batch` while the switch of the scope is on, else `live`. While the switch is on the single claim
  takes only `live` (`claimDue` with the lane `live`); with it off it takes both, so switching off strands no job.
  `sweep` and the budget leave a `batched` job to its batch.
- **Cap.** The batch claim (`ExtractionService.claimBatch`, lane `batch`) reserves each job at `BATCH_PRICE_FACTOR` of
  its reservation: a batch is booked at half of every rate, and each window's `max_tokens` is an even share of what the
  job has left after the request bytes (an upper bound of its input tokens), so half of the job's most is still the most
  it can be booked at. `applyBudget` measures a `batch` job at that price while the switch is on. The batch row holds the
  sum of its jobs' reservations from before the submit until it is collected, and every claim of the scope counts it,
  so both lanes together stay within the cap. Below 1 000 output tokens per window a job takes the `live` lane
  (`extraction-batch-fallback`, `too-large`).
- **Runner** (`src/extraction/batch.ts`, on the memory tick after the internal runner, also with `runner: external`).
  It is built whenever `provider: anthropic`, a model, the key and a price are there, also with every scope switched
  off and with extraction disabled, since an open batch must still be collected or canceled and deleted; only a new
  submission needs the switch. A start without the key while a scope file holds an open batch row fails with
  `extraction-batch-key-missing`, naming the scopes. No claim of either runner, the HTTP claim route of the subscription
  runner included, takes a `batch` job while the switch is on. Per scope it first moves the open batches on, read from
  the database, so a new process resumes them: the state first (an ended batch is never canceled, a refused cancel waits
  for the next tick); once ended `collect` (which deletes); a failed DELETE is repeated every tick with `remove`, and
  until it holds the row stands `collected` and no new batch of the scope is submitted (`doctor`: "no new batch until
  deleted"). Then, when none is open, it claims up to 100 jobs (at most 500 requests) and submits them. Before a job joins the upload, `withdrawnBeforeSend` asks whether its source or a rule its packs name was erased since the claim (D473): an erased source ends it `skipped(source-redacted)`, an erased rule alone releases the claim for a new one built without that rule, neither books anything, and a batch left empty sends nothing. Order: the
  batch row in `submitting` and the jobs `batched` under it in one transaction, then the POST, then the provider id;
  an answer for a row given up meanwhile takes the batch over without jobs, which cancels and deletes it unread. Only a
  4xx of the provider, or a refusal before the call, deletes the row and counts each job a failure; any other failure
  (no answer, timeout, 5xx), or a crash after the POST, leaves the row without an id. After 10 minutes the runner
  lists the provider's batches created in the row's window (from its `submitted_at`, written right before the POST, to
  the 10 minutes after which the client aborts the POST, 5 minutes of clock skew on either side). A candidate whose
  `request_counts` differ from the row's request count is not ours and is never downloaded; one whose results are gone
  when read is not ours either; an ended one with a matching count is read for a `custom_id` of the row, which only
  that submission can carry. A match is taken over, a matching candidate not yet ended is waited for (up to 25 hours),
  and without one the row is `lost`. Its reservation is then booked as spent although no batch was found: a deliberate,
  cautious choice, since a batch the provider made but no longer lists may still have run, so the cap is never
  underestimated. A scope file the start cannot read for this check, broken for good (`SQLITE_NOTADB`,
  `SQLITE_CORRUPT`), stops only its scope, which its first open refuses as before (log `extraction-batch-peek-failed`
  with scope and code only); a file only busy or locked stops the start (`extraction-batch-scope-unreadable`), since
  it may hold an open batch. A batch the provider made but no longer lists stays with it until it is
  deleted in the Console or after 29 days.
- **Failing steps.** Every step of an open row (search, state, cancel, collect, DELETE) that throws, other than the
  provider's 404 (`lost`), counts in the row: `failures` plus one and `last_error`, in a statement of its own, and the
  log `extraction-batch-call-failed` names the class and, for a database error, its `code`
  (`SQLITE_CONSTRAINT_CHECK`), never the message, which may carry values. A step that holds sets the count back to 0;
  a failed read keeps its own count of three (`COLLECT_FAILURES_MAX`, in memory) and a failed DELETE counts. A
  failure of the bookkeeping itself (marking a row lost, resetting the count) counts in its row too, so it never stops
  the other rows or the tick's submission.
  Every tick tries the step first, however high the count, so an outage of the transport alone never deletes a
  healthy batch unread. Only when the step of a row with a provider id fails in that tick with the count past
  `BATCH_STEP_FAILURES_GIVE_UP` (60, about an hour of the minute tick) does the runner give the row up, in the same
  tick. First the provider, so no local write that may fail itself stands before the DELETE: a cancel (a refusal, as
  for a batch that has ended, is logged with class and code and passed over), then the DELETE (404 counts as deleted).
  A refused DELETE ends the give-up for this tick; the next tick tries the step again. Then, as for a batch that ends
  without its results read, its whole reservation is booked as spent, and since its results are gone its jobs go back
  to `queued` on the `live` lane without an attempt counted (a replaced profile's end `failed(profile-replaced)`), so
  no source drops out of the extraction; the row ends `deleted`. Log `extraction-batch-given-up` with the count and
  the last error. Should that local part fail after the DELETE, the next tick's step meets the provider's 404 and ends
  the row `lost`: the reservation is booked once, and its jobs go back to `queued` on their lane `batch` (not `live`)
  without an attempt counted. The reservation is booked whole on top of whatever the provider may already have billed
  for the batch: a deliberate overestimate, so the cap is never underestimated. A row without a provider id (a submit
  never answered) is never given up on its count, since only the search knows the batch the provider may have made:
  it counts its failed searches, a 404 of the list too (`doctor` turns red from 10), keeps searching every tick, and
  only `findSubmitted` ends it, after a search that completed, as before.
- **Delivery.** A job is delivered once every window `succeeded`, through the unchanged `deliver` with every check
  (tombstone, newer version, token limit, output checks, quota). A `custom_id` (`<batch>_j0001_w1`: the random local
  batch id, the job's number and the window, ids only) counts only for a job of that batch in that scope file; a foreign or missing id's paid usage, and the summed usage of lines without one,
  is booked on the batch's first job after the deliveries. A correction (`retry`) goes back to `queued` with its remedy
  and runs in the next batch round; a second rejection ends `rejected_output` as on the single claim. A job with a window
  `errored`, `expired`, `unreadable` or missing books its paid usage and counts a transient failure; after two the job
  takes the `live` lane (`extraction-batch-fallback`). Canceled requests and a batch the provider no longer knows (404,
  `lost`) put their jobs back without an attempt. Three failed reads of an ended batch delete it unread and count each
  job a failure (`batch-unreadable`); a restart begins that count anew. A batch that ends without its results read
  (three failed reads, lost at the provider, a submit never found) books its whole reservation as spent, since what
  ran is unknown: the cap is never underestimated. A delivery the service refuses, or a job no longer in its batch,
  still books the paid usage, and a refused job counts a failure instead of holding its lease.
- **Cancel.** A batch of a scope whose switch is off, or one of whose sources was forgotten (tombstone), is canceled,
  then collected and deleted; what had already run is delivered, a forgotten source ends `skipped(source-redacted)`.
  A batch of a replaced profile, or one still open after extraction was disabled, is canceled; once ended its results
  are read only to book what ran on its jobs, nothing is delivered, the batch is deleted and its jobs end
  `failed(profile-replaced)` as the sweep ends open ones (revivable by A, B, A). A superseded prompt version counts as no replaced profile here (D476): its batch runs to its end.
- **doctor.** `extraction-batch` fails once an open batch has failed 10 steps in a row (`BATCH_STEP_FAILURES_FAIL`),
  naming scope, batch, count and last error; else it names open batches with the oldest one's age, batches read but not
  deleted and lost ones (lost within the provider's 29 days only), and warns past 25 hours, on an undeleted or a lost
  batch. `extraction status` lists such batches under `batches.failing` (id, `failures`, `last_error`). After a profile change `extraction-overdue` warns with
  the re-extraction's open and done counts and fails only once it stands still: no job of the current profile ended
  for two days (`STALL_HOURS`) while the oldest is older. A first extraction keeps its 24 hours.

## Message Batches client (D415)

`anthropicBatchClient` is the transport of the batch lane for backfill and re-extraction; the batch runner above claims,
submits and delivers through it. Calls: `submit`,
`status`, `list` (one page, cursor `after_id`, `limit` 1–1000), `cancel`, `collect`, `remove`; API form from
platform.claude.com `api/messages/batches/*`, retrieved 2026-11-09.

- **Same request as the single call.** Each batch request's `params` is `messageParams(model, prompt, maxTokens)`,
  the body `anthropicModel` sends, byte for byte: cached system, user message, `output_config`, never `tools`. Batch
  is transport and no part of `profile_hash`. The key comes from `memory.extraction.api_key_env` as for the internal
  runner and goes into the header only; every call, the single one included, refuses redirects (`redirect: "error"`),
  so the key never follows one to another host. Each batch call takes the caller's signal and its own timeout (60 s,
  10 min for submit and results); the runner's limit of 500 requests keeps the results far below what 10 minutes move,
  so the timeout only ends a stalled transfer. The provider writes its times (`created_at`, `expires_at`, `ended_at`) in
  RFC 3339 with an offset (`+00:00`) and microseconds; the client accepts only such a date-time (`z.iso.datetime`
  with an offset) and returns it in `toISOString` form (UTC, milliseconds, `Z`), the form the batch table's CHECK
  takes; anything else is an `invalid` answer. A `custom_id` holds ids only (`^[a-zA-Z0-9_-]{1,64}$`) and must be unique in a
  batch; both are checked before the call.
- **Results by `custom_id`.** They come back in any order as JSONL; `collect` returns a `Map` by `custom_id` (an id
  such as `__proto__` is a key like any other): `succeeded` with text and usage, `errored` with the API's error type,
  `canceled`, `expired`. A success without the answer's shape is `errored(invalid-answer)`. A line that cannot be read
  (no JSON or UTF-8, unknown shape, above 2 MB plus frame, measured in bytes, or an answer whose reading throws, such as
  nesting deep enough to overflow the stack) is `errored(unreadable)` under its `custom_id` when that is readable,
  else counted in `unattributed`, as is a repeated `custom_id`; their paid usage comes back summed in
  `unattributed_usage`. Only a `RangeError` of the reading becomes `unreadable`; any other error is a bug and throws. An
  unusable success keeps its paid `usage` when that is readable, so its cost still counts against the cap.
- **Price.** A batch usage is booked at `BATCH_PRICE_FACTOR` (0.5) of input, output, cache read and cache write: the
  provider halves input and output, and the cache multipliers stack with that discount (platform.claude.com,
  `about-claude/pricing`, retrieved 2026-11-09). `errored`, `canceled` and `expired` requests are not billed. Cache
  token fields are "number or null" in the API reference (`api/messages/create`, `usage`); null counts as 0.
- **Data protection.** Batches are not eligible for zero data retention; the provider keeps their results for 29
  days. `collect` therefore deletes the batch right after a complete read; an unreadable line counts as read. Only a
  failed transport (HTTP error or 404 on the results, broken stream, timeout) deletes nothing: deleting then would
  throw away answers already paid for and leave their jobs to run, and be paid, again, while the results stay at the
  provider only until the next collection succeeds (at most the 29 days they would stay without a DELETE). A DELETE
  that fails or cannot be sent after a complete read returns the results with `deleted: false`, so they still reach
  the jobs and the caller repeats it with `remove`; a batch the provider no longer knows (404) counts as deleted.
  Results stay in memory only, never in a file or the database, and errors name ids and types only.

## Known limits

- A leaked `extract` grant can report any `usage.cost_usd` for the jobs it holds and so send its scopes
  into `budget`: availability only, nothing is adopted or read beyond what the grant claims anyway. The other way,
  a runner that reports a cost of 0 or no tokens passes both the monthly cap and `max_tokens_per_job`: the cap
  bounds what an honest runner spends, it does not police the runner, whose model calls it pays itself.
- A claim reserves the tokens it grants its job, the measured need with one retry, at most `max_tokens_per_job` of
  its kind, at the dearest rate, mostly output (D436). That is still above what a job usually costs, since most of its
  tokens are input: a short mail with one small attachment (two windows) needs about 39 000 tokens and reserves about 0.39 USD with
  `claude-sonnet-5-5`. A job not measured yet (its version cannot be read) reserves its whole limit; with the mail
  default of 1 000 000 that is 10 USD with `claude-sonnet-5-5`, and the `doctor` line `extraction-cap` names a kind
  whose limit no longer fits a scope's cap.
  Claims go in the order of the jobs: one whose reservation does not fit beside the reservations of the jobs running
  now holds the jobs behind it, of any kind, until it starts, so a meeting is not overtaken by mails for as long as
  they keep coming. Booked cost and open batches hold each job on its own: a job they leave no room for waits in
  `budget` and holds no other.
  A job held for its retry keeps its full reservation beside the cost its first output booked. The claim estimates the
  need from the text (`claimNeed`, 10 000 tokens fixed part per window), `prepare` measures the rendered prompts; a job
  whose measured need is larger and no longer fits goes back to `budget` (log line `extraction-cap-held`).
  The runner spends at most the grant, over every window and the retry: a call gets what is left after its estimated
  input, a window whose input no longer fits is not called and goes out as `not_called` (its one meaning; the external runner sends it over HTTP, so the value stays as it is), and the delivery ends the job as
  `failed(token-estimate-exhausted:<mark>)` when the claim granted its whole need with retry, as `failed(token-limit:<limit>)`
  when the rest of the limit cut the grant (`extraction_job.granted_tokens`, D451). Before every window the internal runner asks its job source `withdrawnBeforeSend` (D473): once the source or a rule of the packs (candidates, previous entries) was erased since the claim it sends and delivers nothing more; the service books what the attempt sent, drops its outputs and ends the job `skipped(source-redacted)` for an erased source or releases the claim without counting an attempt for an erased rule, so a later claim builds the packs anew. `HttpJobSource` has no such method: the external runner's prompts left with the claim, and `deliver` checks. Usage counts as charged, cache reads and
  writes at their price (D449); the subscription runner's input is estimated by `EXTERNAL_INPUT_FACTOR` 2.4 on the live
  lane, the batch lane keeps 1 (D450). The delivery checks booked tokens against the limit of the kind, not the grant: the
  internal and the batch runner hold the grant, an external runner reports its usage itself. A model call's input is not capped by `max_tokens`, so a job whose estimate fell
  short may pass its grant by one call before that; the log line `extraction-estimate` shows need and booked tokens.
- The correction run of the batch lane repeats the whole job, not only the refused windows as the live runner does
  (D436): a batch request knows no held outputs.
- `max_tokens_per_job` (per kind of source; meetings 400 000) counted cached input in full before D449 (now at its price), so a long meeting reached it sooner than its
  text suggested: one window took about 22 000 tokens, the largest meeting of practice test 3 235 000. A job ended
  at the limit stays `failed(token-limit:<limit>)`; a plain `extraction backfill` does not queue it again, since the tokens
  it spent would count against the next run too; after raising the limit `extraction backfill --cut` does (D438). Raising the limit helps versions stored afterwards, and the
  `doctor` line turns ok once the limit of the kind is above every limit a job of that kind ran into.
- The list prices in `src/config/memory/prices.ts` are those of 2026-10-06 and do not follow a price change by
  themselves; `memory.extraction.price` overrides them, and the cache rates it leaves out are those of the model's
  list price; a model without a list price books cache reads at the input price and cache writes at twice the input
  price (the one-hour rate), so neither is booked below list cost. Both runners report cache reads and
  writes inside `input_tokens` and apart in `usage.cache_read_input_tokens` and `usage.cache_creation_input_tokens`;
  `listCostUsd` books them at the cache rates, so the cap no longer counts a subscription's cache reads at the full
  input price. Writes are booked at the 5-minute rate: a CLI that writes the one-hour cache (2×) is booked below its
  list cost for those tokens. A runner that reports no split is booked as before, all input at the input price.
  `extraction_usage` stores both fields per delivery (scope migration 0036); a field the runner left out, and every
  row booked before 0036, stays NULL there, unknown rather than zero.
- The internal runner marks the system prompt as a cache breakpoint (`cache_control: ephemeral`, 5 minutes): the
  windows of a job and the jobs that follow within those minutes read it at the cache rate instead of paying full
  input for it each call. The user part has no breakpoint, since it differs from window to window. The prompt bytes,
  and so `PROMPT_VERSION`, stay the same. A system prompt below the model's minimum cacheable length is not cached;
  the API then reports no cache tokens and the call costs what it did before.
- A delivery after an operator switched extraction off, for a model without a price, is booked with cost null.
- `claim_seconds` (default 900) must cover every window of a job: a long meeting on a slow runner needs a
  larger setting, since a lease is not extended before the delivery.
- A job whose lease runs out once more after the last retry delay (`RETRY_DELAYS_S`, six leases in all), for
  instance because an external subscription runner sits at its usage limit, ends as `failed(lease-expired)`, and
  neither a claim nor a plain backfill creates another job for that version. `extraction status` counts it under
  `failed`, and `doctor` warns on `extraction-failed` while one stands. Once the runner works again, `extraction backfill <scope> --expired`
  queues the `lease-expired` jobs of the current profile again, with attempts, invalid attempts and remedy reset;
  other codes and other profiles stay as they are. Neither a start nor the first claim does so, since a runner
  that cannot finish a job within `claim_seconds` would only run into the same limit again.
- A model call that fails in the middle of a job is not delivered, so the internal API runner books
  nothing for the windows that already ran; the lease runs out and the job is retried.
- The subscription runner calls `claude -p` with `--safe-mode`, `--tools ""`, `--strict-mcp-config` and
  `--setting-sources ""`, checked on 2026-11-07 against the CLI's help and one call.
- The subscription runner hands the job's output schema to the model, wrapped as `{answer: <schema>}` without
  `$schema`: `claude -p --json-schema` turns the schema into a tool's `input_schema`, which refuses the
  2020-12 dialect and a union (`oneOf`, `anyOf`, `allOf`) at the root, and returns the answer in
  `structured_output`. The API runner cannot send that schema. Probes with real calls on 2026-11-07:
  `ExtractionResult` (62 unions) answered 400 "too many parameters with union types (limit: 16)"; a
  flat entry with the `details` fields of every kind as optional fields (13 unions, 20 optional)
  answered 400 "compiled grammar is too large", and so did one optional object per kind (6 optional);
  `details` as JSON text (6 unions, no optional field) answered 200. Optional fields drive the grammar,
  not unions or bytes. The API runner therefore sends `src/extraction/api-form.ts`: one entry with
  `kind` as discriminator, every field required, `details` as the JSON text of the kind's object, with
  the fields of each kind in the schema's description (`DETAILS_GUIDE`). `fromApiForm` turns the answer
  back: nothing found with both lists empty becomes `{nothing_found: true}` and each `details` text is
  read as JSON. Everything else goes on as it came, so text that is no JSON or details of the wrong
  kind fail the check, which parses the full `ExtractionResult`, and come back with its remedy. The
  shared prompt does not mention the text form, since the subscription runner gets the object.
- The pack names the scope's entity types (`graph.entity_types`) and the check refuses any other type
  of a new entity with them as remedy (`entity-type-unknown`); before, `organization` for `organisation`
  failed the delivery with a 500.
- The prompt names the kinds of `graph.relation_kinds` (`RELATION KINDS`, D501). A relation of another kind, also one the
  schema would refuse by its form (`Acme Ltd`), falls away before the schema check, without a second call: the
  statement, its quote and its other relations stay. How many fell away from the statements a job filed stands in the
  outcome as `relations_dropped` and in the log line `extraction-relations-dropped`, without the kind, which is the
  model's word. Of several copies of a statement from overlapping windows the highest number counts. Such a statement is
  never adopted without a person: `EntryProposal.relations_dropped` carries the number to the intake, which files it at
  once, without the quote judge, as `uncertain` with `relations-dropped:<n>` (D502, approval-modes.md §5.4). What else is wrong with a relation is refused as before.
- The kinds come from the parsed configuration alone (`[a-z][a-z0-9_]{1,29}`), at least one, without an upper limit:
  every one is named, since a cut list would have the model leave out an allowed kind. A long list counts in the need of
  each window, so one that is too long holds the job as `job-limit` without a call.
- The output schema leaves `kind` free text and does not list the kinds. The API form already carries fixed enums (`kind`
  of an entry, `lang`), and the provider supports `enum` for strings, but it publishes no limit for the number of values,
  only that further internal limits hold for the compiled schema (read 2026-12-29); this schema was already refused
  as too large twice (above). A schema per instance would be compiled anew with every change of the list, and an enum has
  the model pick a wrong kind where none fits. So the prompt and the check hold the list.
- An external runner that is not updated yet keeps working (D501): it reads claim and answer with strict schemas, so the
  kinds are no field of the pack but part of the rendered prompt, which it sends as it came, and the answer of
  `POST /v1/extraction/jobs/:id/result` leaves `relations_dropped` out.
- Before the attempt with the remedy the runner logs `extraction-output-retry` with job, attempt and the
  refused issues counted per code. Only known forms pass: `<path>: <code>` (path of `[a-z_]` segments
  with `.` and `[]`, or `(root)`; code `[a-z][a-z0-9_-]*`), optionally followed by a fixed reason
  ` (<[a-z ]{1,80}>)`, a bare code, and `entries: refused by intake (<code>)`. The window number and
  everything after a comma (the allowed values of `entity-type-unknown`) go, indexes become `[]`; any
  other issue, or one over 200 characters, counts as `unrecognized`; at most 30 codes. The server drops
  the remedy once the retry succeeds, so this line is what stays of why it was needed.
- An unexpected error inside a delivery counts as an attempt at once (`retry_wait` per `RETRY_DELAYS_S`)
  and after the last one ends the job as `failed(deliver-failed:<error class>)`; the route still answers
  500. The log line `extraction-deliver-failed` and the code carry the class (`TypeError`), never the
  message. `extraction status` lists the failed jobs of the current profile by code, and `doctor` warns
  on `extraction-failed` while one ended this way; after the fix `extraction backfill` queues those
  jobs again. The backfill of the first claim after a start does not, so a restart never reruns a
  cause nobody fixed.
- The quote support judge sees the window package 1 builds, at most 4000 characters with the quote always
  inside (docs/memory.md, "Quote support").
- Prompt `p3` (D413) frames a window compactly: a speaker shared by every segment (the sender of a mail) stands
  once in a block after `SPEAKER of every segment:`, and each segment is `segment <n>:` with its text block; a
  window with more than one speaker keeps `segment <n>, speaker:` and `text:`. Blocks of the extracted source
  carry `source=src`, which the `SOURCE` line names; candidates and previous entries keep their ref. A run of
  three or more equal hidden characters is one `[U+XXXX×n]`, or `[U+XXXX×n spaced]` when only whitespace (space,
  tab, line break) stands between every two of them, as in newsletter preheaders (`renderForModel` option
  `foldRuns`, used by this prompt only). `unframedQuote` reads it back as n characters, a spaced run with one
  space between them: the stored whitespace differs, which both quote checks ignore since `normalizeQuote`
  collapses whitespace. It does so unless the quote would then exceed the longest
  quote `propose` takes (2000 characters): its runs then stay as written and the check refuses the quote, so
  markers in a model's answer cannot make the server build a text of millions of characters. A source that holds the literal text `[U+XXXX×n]` cannot be quoted
  across it, as with `[U+XXXX]` before.
- Prompt `p3` also states each coupling the details schema refines, both ways: a fact's or trait's key and value
  are both set or both null, a value only with a key from `TRAIT KEYS`, else the value goes into the statement; `stated` sets rationale and rationale_quote,
  `not-stated` neither; only a resolution has `motivated_by`; an event's `occurred` fits its `precision`. A
  failed refinement names its fixed message in the remedy (`schema-custom (key and value are set together)`),
  taken only from a list in `check.ts`. Under `p2`, 13 of 24 mails needed a retry, 25 of 26 issues a value
  without a key.
- Prompt `p5` (D476) leaves out advertising and what is worthless within days, by the content: never by the sender, the
  list, an unsubscribe link or the number of readers. Contact details and roles in a signature are no boilerplate, a
  lasting fact worded as current (`aktuell nutzen wir …`) stays, no date is added. Commitments, appointments, decisions,
  rules, offers to someone, invoice amounts with their due date, orders and changes of an own contract always stay, and
  `PREVIOUS ENTRIES` go before the exclusions.
- Prompt `p6` (D501) adds `RELATION KINDS` and the rule to write a kind only as a true claim about the named one ("this is
  a <kind> of ours"), else to leave the relation out and keep the statement. It supersedes `p5`,
  `p4` and `p3` without re-extraction, by the rule of the next item.
- The switch to `p5`, and to `p6` alike, starts no ended job: the newest superseded job of a version decides
  (`settledBySuperseded`). Results (`done`, `empty`, `skipped`, `rejected_output`) stay; a failure, and a secret rejection of another ruleset, gets a
  job of the current version only through `extraction backfill` (`lease-expired` with `--expired`, token limit and
  estimate with `--cut`). An
  open batch of a superseded version runs to its end and delivers under its own hash.

## Autonomy rate

Not measurable in this package: the rate comes from the approval modes of package 1 on real data, and
the ports here are fakes. What the extractor itself holds back is countable from `extraction_entry`
(`refused`, `held`; `corroborated` names the head another source already holds, V8, D452) and the job outcomes (`rejected_output`); package 8 reports `AutonomyMeasure` with
`package: "extraction"` from those rows and the decisions of the proposals they name. Two choices raise
the rate: one more attempt with the remedy before an output is refused (§2, P5), and refs given on as
the pack's versioned ref when a model drops the version.

## Departures D311–D320

| Number | Contract | This package | Why |
|---|---|---|---|
| D311 | Scope 0017–0019, ops 0014–0016. | Only scope 0017; no ops migration. Not registered in the index on this branch; tests run it through `test/helpers/migrate-with.ts`. | The job, its usage and its cap belong to the scope file; the ownership check refuses the index. |
| D312 | Redaction covers context packs (§11). | No pack is stored: a claim keeps refs and participant entities per window, and no column holds source or model text: `remedy` and `outcome` are schema paths and codes, never Zod's messages, which can repeat a key or value of the output; only the fixed messages of the contract's own refinements, listed in `check.ts`, follow a `schema-custom`. A quote copied with the frame's marks (` ⏎ `, `[U+XXXX]`, `[U+XXXX×n]`) goes to `propose` as the stored text. `RedactionTargets` is empty; a result for a source with a tombstone ends as `skipped(source-redacted)`. | What is not stored needs no redaction, and a pack is rebuilt from the stored version. |
| D313 | "Every source", attachments included. | Lifted by D414 (docs/abweichungen.md). Until D414: segments of a meeting or chat, else the paragraphs of the text; attachment text was not in the pack. Since D414 a mail's attachments with wording (`text-layer`, `ocr`) follow as segments; a `description` is never read, so a mail whose only readable attachment is one (stored since D412) has no segment and its job ends `empty`. A proposal quoting an attachment always goes to a person, whether quote support is on or off and in every mode; attachment text, OCR included, goes to the extraction provider within `providers_allowed` until the vault exists. | Attachment text never goes to JEV and package 4 reads PDFs; extracting them without quote support would send them to a person anyway. |
| D314 | The pack holds participants with their resolved entities; `conflict` goes to a person (§2, §4). | The default sighting reader vouches only for a meeting's participant list; every mail address is a claimed one and links no one by itself. The reader is injectable. An entry whose new entity `ensure` answers `conflict` or `pending` is not proposed: it is `held` in `extraction_entry` and logged as `extraction-identity-held`, and a job with only such entries ends as `rejected_output` without a second attempt. | Reading `Authentication-Results` per address is package 2's knowledge; guessing it here could link a forged sender. No port hands an unproposed entry to a person, so the held entries wait for one (gap for the maintainers). |
| D315 | Above `MAX_ENTRIES_PER_SOURCE` the exception `volume` (§2). | The extractor proposes up to `MAX_ENTRIES_HARD`, sets `over_volume` on the job and logs `extraction-volume`; intake counts per source and applies `volume`. | Maintainer decision of 2026-11-07: a field set by the sender would be a question of trust. |
| D316 | Transient failures follow `RETRY_DELAYS_S` (§2). | A transient failure is a lease that ran out, or an error inside the delivery (counted at once); there is no failure route. Both runners leave the lease to expire. | No route beyond the two of the contract, and an aborted runner looks the same as a failed call. |
| D317 | A changed profile means a new job per version; the profile holds the ruleset of the classification (replaced by D411: the ruleset left the profile). | Open jobs of a replaced profile end as `failed(profile-replaced)`. The first claim of a scope under a profile, and `extraction backfill`, create the missing jobs and requeue that profile's own `profile-replaced` jobs (A, B, A); `extraction backfill` alone also requeues its `deliver-failed:*` jobs, and with `--expired` its `lease-expired` jobs. A Notion source (`source.kind`) is skipped unless the ingest connector of the scope that fed it (`source.feeder` `connector:<id>`) has `extract: "all"` (D407), at the backfill and again at every claim, under the switch as it stands then. The ruleset version is a setting (`ExtractionSettings.ruleset`) the composition root passes in. | A job of an old profile cannot be rendered with its old prompt; `src/decision/policy/**`, which holds `RULESET`, may be imported only by the proposal surfaces (AT2c). |
| D318 | `EXTRACTION_ERRORS` as error codes. | The result route answers `{error, message}` with 404, 409 or 422 directly, outside `ApiError`. | `ErrorCode` in `src/http/errors.ts` belongs to another package. |
| D319 | `QuoteSupportPort` judges the quote. | Scores from `SUPPORTED_FROM` 0.7 are `supported`, from `PARTIAL_FROM` 0.4 `partial`, below `unsupported`; a non-finite score, a failure or an exception is `not-judged/failed`. The call goes through `SupportAsk` to the JEV client's `ask`. | AT6 keeps `api.typesafe.ai` in the JEV client; the thresholds are a first setting until package 8 measures them. |
| D320 | `src/ops/cli-extraction.ts`, `examples/runner/**`. | The CLI takes the two route names from the integration; the runner program is `src/extraction/external-main.ts`, and `examples/runner` holds the start script, a launchd job and the README. | The CLI route table is the only place that names a path (AT6); the runner is typed and tested in `src`, and ESLint reaches no plain script under `examples`. |
