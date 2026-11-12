# Large mails read whole, and repeats from the same source (PR 1 built, PR 2 proposed)

Status: PR 1 (D436) built on branch `feat/large-mail-budget` with the fixes of its security review and review, D436
recorded in `docs/abweichungen.md`; not built from PR 1: the cost per job in the status (§2.4, follow-up). PR 2 (D437)
is a proposal, not built. Basis: `origin/main` at 0481146 (2026-11-12), checked again at b498257 (same day):
two pull requests, each with its own decision record: **D436** (PR 1) and **D437** (PR 2), the next free numbers on
that base; check them against `main` again before the merge. Scope migration of PR 1: **0045**, the next free scope
number.

Decided by the coordinator (2026-11-12), see §4: no full re-extraction, by option C of §2.5 (Q1); default
`max_tokens_per_job.mail` 1 000 000 and a claim reserves the need of its job (Q2); no claim in parts, a mail above 200 windows waits loudly (Q3); runner and
server ship together, no versioned route, a breaking change recorded in D436 (Q6). The requeue of the mails cut so
far is a follow-up PR, not part of PR 1.

Fixed beforehand (maintainer, 2026-11-12): attachment text is never cut. An invoice, a contract or a notice in a
PDF often carries what matters, so every mail is extracted whole, however large. Before the call the server only
measures and cuts the mail into parts that fit; it never drops text silently and never fails a job without a call.
`max_tokens_per_job` is not simply raised.

Findings from operation (numbers only): 18 mail jobs ended as `failed(token-limit:100000)` with 86k–146k input
tokens each, and they were still paid for. Proposals that repeat the store rose from 11 to 31 per tranche, all of
them filed for a person.

## 1. Where the overrun comes from

The window cut multiplies attachment text, every window carries the full fixed part of the prompt again, and a
retry sends the whole job a second time. The job limit is fixed while the work grows with the windows.

- **Overlap counted in segments, not characters.** A window holds at most `WINDOW_MAX_CHARS` (20 000,
  `src/extraction/segments.ts:10`) and repeats `WINDOW_OVERLAP` = 2 segments (`:12`) of up to `SEGMENT_MAX_CHARS`
  (10 000, `:14`). PDF text layers have few blank lines, so `paragraphs` cuts them into 10 000-character chunks
  (`:57-67`). Two chunks fill a window, and the next start `max(start + 1, end + 1 - WINDOW_OVERLAP)` (`:161`)
  advances by one segment: every chunk of an attachment is read twice.
- **Windows cross the seam.** A window may hold mail text and attachment, or two attachments (`windowsOf`,
  `:148-167`), although a quote over such a seam counts nowhere (D414).
- **Fixed part per window.** Each call sends the system prompt (about 3 000 characters, `src/extraction/prompt.ts:11-32`),
  the output schema (`output_config`, `src/extraction/anthropic.ts:109`), up to 20 candidates (`MAX_CANDIDATES`,
  `src/contracts/extraction.ts:17`, searched with the whole window text, `src/extraction/pack.ts:115-117`) and, for
  a later version, the previous entries of the source (`prompt.ts:96-99`). Cache reads count in full
  (`anthropic.ts:115`). M1 measured about 7 100 input tokens for a mail of one window
  (`docs/practice-findings.md:312`).
- **A retry repeats every window.** After an invalid output the runner sends all windows again with the remedy
  (`src/extraction/runner.ts:125`), not only the invalid one (`INVALID_OUTPUT_RETRIES` = 1,
  `src/contracts/extraction.ts:25`).
- **The limit acts after the spending.** `runWindows` caps only the output of the last call (`runner.ts:61-81`), so
  that call passes the limit by its whole input; the delivery then ends the job as `failed(token-limit:<n>)`
  (`src/extraction/service.ts:264-266`) and no window's result is kept.

Example, the shape of the failed jobs: 2 000 characters of mail text and one attachment of 40 000 characters, in
10 000-character chunks. Today: 4 windows, about 70 000 characters of segment text, about 23 000 tokens of text plus
4 × about 6 000 tokens fixed plus about 8 000 of output, about 55 000 to 70 000 tokens for the first pass; the
retry of all windows crosses 100 000 in its second or third call. After PR 1: 3 windows (mail text; attachment in
two parts with a short overlap), about 45 000 characters, about 50 000 tokens for the first pass and one window of
about 17 000 for a retry.

There is no token estimate for extraction yet. Two exist elsewhere: `CHARS_PER_ESTIMATED_TOKEN` = 4 for unmetered
stage c calls (`src/search/rerank/jev-client.ts:52-57`) and request bytes as an upper bound of input tokens for the
batch size (`src/extraction/batch.ts:94-97`).

## 2. PR 1: every mail whole, in parts that fit one call (D436)

### 2.1 Attachments are read whole (lifts the cut of D414)

- **Decision.** `ATTACHMENT_MAX_CHARS_PER_MAIL` and `notRead` go (`segments.ts:15-19`, `:92-120`). Every
  attachment whose `text_origin` is `text-layer` or `ocr` becomes segments, in the order of its `n`, numbered on
  after the mail text as today, so the numbers of what was read before stay the same and the quotes of stored
  entries keep their segment. The rest of D414 holds: `speaker` null, the `attachment {n, filename, origin, part}`
  of a segment, `checkQuote` inside one attachment, a quote from an attachment always goes to a person.
- **Alternative.** A configurable attachment budget per mail: refused, it still drops content.
- **Consequences.** The prompt line `ATTACHMENTS NOT READ IN FULL` (`prompt.ts:101-104`),
  `ContextPack.attachments_not_read` (`src/contracts/extraction.ts:178`) and the log line `extraction-attachments-cut`
  (`service.ts:184-187`) go. The outcome field `attachments_not_read` (`src/contracts/extraction.ts:47-48`) stays in
  the schema as the record of jobs ended before PR 1, is never written again, and its description says so.
  `checkQuote` and `quoteFromAttachment` lose the budget and search every attachment.

### 2.2 Parts and windows

- **Decision.** For a mail, `windowsOf` cuts per part: the mail text is one part, each attachment is its own part.
  A window never spans two parts; a long part is cut into windows of `WINDOW_MAX_CHARS` as today. The overlap is
  `WINDOW_OVERLAP` segments but at most `WINDOW_OVERLAP_MAX_CHARS` (2 000) characters, a segment over it is not
  repeated, so a chunk is read once. Meetings, chats and Notion keep their windows except for that overlap rule.
- **Shared context.** A window of an attachment carries `mail_context`: subject (`source.title`), sender and the
  first segments of the mail text up to `MAIL_CONTEXT_MAX_CHARS` (4 000), each with its `n`. The frame renders it
  as `MAIL CONTEXT, segments 1–k, extracted in window 1; cite nothing from it`. An entry citing it stays
  `segment-outside-window` (`src/extraction/check.ts:140`), so a quote always points to a segment of its own window.
  The context is orientation, not content: the whole mail text is extracted in its own windows, so its bound in the
  context drops nothing.
- **Merge.** The windows of one job are delivered together and `dedupeAcrossWindows` (`check.ts`) merges them as
  today; PR 2 catches the same statement under another quote of the same source.
- **Alternative.** The whole mail text in every attachment window: refused, a long thread then costs its length
  once per attachment window. One job per attachment: refused, deduplication over windows and the claim frames
  would split.

### 2.3 Measure before the call; the limit fits the parts

- **Per call.** Every call is bounded by construction: a window of at most 20 000 characters plus the fixed part.
  As built, its output cap is the rest of the job's grant after its estimated input, at most `MAX_OUTPUT_TOKENS`
  (16 000, `anthropic.ts:17`); a window whose input no longer fits is not called and delivered as
  `not_called: "token-limit"`, never as an empty output.
- **Per job, measured in `prepare`.** After the prompts are rendered (`service.ts:202-213`) the server computes
  `need_tokens = Σ windows (ceil(characters of system + user + schema / EXTRACTION_CHARS_PER_TOKEN) +
  OUTPUT_TOKENS_EXPECTED)` with `EXTRACTION_CHARS_PER_TOKEN` = 3 (German and digits of invoices tokenize worse than
  the 4 of stage c) and `OUTPUT_TOKENS_EXPECTED` = 4 000, in a new pure `src/extraction/estimate.ts`. No provider
  call. The place is `prepare`, so the single claim (internal runner and external runner over HTTP) and the batch
  claim (`claimBatch`, `service.ts:118-121`) treat a job alike.
- **The job limit stays, and is checked before the money goes.** `max_tokens_per_job` keeps its name, unit and
  meaning (tokens of all calls of one job, `src/config/memory/index.ts:79-95`) and keeps deciding the reservation
  of a claim (`docs/memory.md:79-80`). New is when it acts: a job whose `need_tokens` plus its largest window (one
  retry) exceeds the limit makes no call. It waits in `budget` with the outcome
  `{"state":"budget","reason":"job-limit","need":<n>}`, `releaseJobLimit` releases it
  as soon as the limit in force allows its stored need (as built: a measured job waits so already before any claim,
  `holdOverJobLimit`), and `doctor` warns:
  `extraction-job-limit: <scope>: <n> mail job(s) need up to <need> tokens, over max_tokens_per_job.mail <limit>;
  raise it, they run on their own`. Nothing is dropped, nothing fails, and the cost cap per mail is loud.
- **Backstop.** Should the estimate fall short, the delivery still ends a job past its limit as
  `failed(token-limit:<limit>)` (`service.ts:266`); `extraction-token-limit` (`src/ops/doctor/memory-checks.ts:102-124`)
  then means "estimate too low" and names `EXTRACTION_CHARS_PER_TOKEN`. The log line `extraction-estimate` (job,
  need, booked tokens; no text) calibrates the factor.
- **Retry only the invalid windows.** `ResultResponse.retry` names `windows: number[]` (additive); the runner reruns
  those with the remedy and delivers the outputs it already holds for the others. A runner that ignores the field
  resends all windows and stays correct.
- **Too many windows.** `MAX_WINDOWS` (200, `service.ts:67`) bounds the claim. With whole attachments a mail above
  about 4 million characters would end `too-many-windows` without a call (`service.ts:188-191`); such a job needs
  far more than any limit, so it waits as `job-limit` like any other. Decided (Q3): no claim in parts; such a mail
  waits and `extraction-job-limit` names it, a claim in parts comes only once doctor shows one.
- **Default.** Decided (Q2): `max_tokens_per_job.mail` defaults to 1 000 000. Completeness comes before the limit,
  the monthly budgets are the brake on cost; the description in `src/config/memory/index.ts` and the configuration
  reference say so.
- **Reservation (built in PR 1).** A claim grants its job `grantedTokens` = min(`need_tokens`, limit), the need with
  one retry, and reserves exactly that; `max_tokens` of the claim is min(measured need, limit less what earlier
  attempts booked), so
  no job spends more of the cap than it holds. Before the claim the need is estimated from the text (`claimNeed`,
  9 500 tokens fixed part per window); `prepare` measures the rendered prompts, and a larger need that no longer fits
  the cap sends the job back to `budget` (`extraction-cap-held`). A job that passes its grant anyway ends
  `failed(token-limit:<limit>)`, at most one call over its grant.
- **Lease.** Windows run one after another (`runner.ts:67-79`) and the lease is `claim_seconds` (default 900,
  `src/config/memory/index.ts:96`). A claim holds `claim_seconds × ceil(windows / 10)`, so a job of 25 windows does
  not lose its lease halfway.
- **Error codes.** `job-limit` is a `budget` reason, not an error. `token-limit:<n>` (`TOKEN_LIMIT`,
  `src/contracts/extraction.ts:23`) stays the code of the backstop; `kindHealth` (`jobs.ts:559-578`) counts
  `token_limit` as today and adds `job_limit: {need → count}` per kind for jobs of the current profile.

### 2.4 Cost per mail as provenance of the job

- Scope migration 0045: `extraction_job.need_tokens INTEGER NULL` and `extraction_job.windows INTEGER NULL`, written
  only in `prepare` (single writer `ExtractionService.prepare` through a function of `jobs.ts`); NULL for jobs before
  0045 (unknown, not 0). The booked cost stays in `extraction_usage` (single writer `recordJobUsage`, `jobs.ts:296`);
  no second copy on the job.
- `extraction status` and `GET /ops/status` show per kind the count of jobs waiting as `job-limit` and the largest
  need (built). Not built in PR 1, follow-up: for ended jobs of the month the tokens and cost per job (median and
  maximum), from `extraction_usage`.

### 2.5 `profile_hash`

`profileHash` covers prompt version, model and kinds (`src/contracts/extraction.ts:69-72`). The rendered prompt
changes (mail context, no not-read line, other windows), so `PROMPT_VERSION` goes from `p3` to `p4`
(`profile.ts:5`). No configurable budget enters the hash: the new constants are part of `p4`.

**Found (2026-11-12): `p4` re-extracts every stored version by itself.** The first claim of a scope in a process
runs `backfill` once per profile (`src/extraction/service.ts:134-138`); it creates a job through `ExtractionListener`
for every stored version without one under the current hash (`src/extraction/jobs.ts:452-470`), and `sweep` ends the
open jobs of `p3` as `failed(profile-replaced)` (`jobs.ts:166-169`). That is the contract of `docs/memory.md:56`
("a changed `profileHash()` means a new job for every source version it covers") and `:94` (one result per version
and profile), proven by `test/memory/extraction/service.test.ts:571`. `p4` also changes the quality fingerprint
(`src/memory/ops.ts:67`, D347): the profile goes live only after a green quality run of `p4`, which is a quality run,
not a re-extraction.

Decided (Q1): no full re-extraction, by option C (coordinator, 2026-11-12; built in 01a8fc3, recorded in D436 and
`docs/memory.md` §2). The options were:

- **A. Keep `p3` although the prompt changes.** Refused: `PROMPT_VERSION` would no longer name the prompt, the
  provenance of every new job would be wrong and the quality gate would not measure the new prompt.
- **B. A new profile reaches only new versions.** `backfill` skips a version that has an ended job of any profile;
  re-extraction only through the operator's `extraction backfill` with an explicit switch. Changes §2 for every
  later profile change, a new model included; `health.reextraction` and `overdue` (`jobs.ts:590-656`) count anew.
- **C. A prompt version declares what it supersedes without re-extraction (recommended).** `profile.ts` keeps,
  next to `PROMPT_VERSION`, the versions it supersedes without a new job (`p4` supersedes `p3`). `backfill` counts an
  ended job of a superseded hash as the result of the version; open jobs of the superseded hash have not run and are
  rewritten to the new hash instead of failing (as `rehashProfiles` does for D411, `jobs.ts:513-555`). Ended jobs keep
  `p3`, so the provenance stays true. Every later prompt change re-extracts as today unless its version says
  otherwise, and D436 records why `p4` does not. `health.reextraction` treats a superseded hash as current.

Either B or C is the base of the follow-up PR that queues again the mails cut so far (outcome
`attachments_not_read`, `failed(token-limit:<n>)`) under `p4`; that requeue is not part of PR 1.

### 2.6 Contracts

| Contract | Owner (single writer) | Breaking |
|---|---|---|
| `ContextPack.mail_context` (new, optional), `attachments_not_read` gone | `buildPacks` (`src/extraction/pack.ts`) | **yes for an older external runner**: it parses the claim strictly (`src/extraction/http-jobs.ts:29`, `ContextPack` `.strict()`, `src/contracts/extraction.ts:161`) |
| `ResultResponse.retry.windows` (new) | `ExtractionService.deliver` | **yes for an older external runner**: strict parse (`http-jobs.ts:34`, `src/contracts/extraction.ts:360`); runner and server are one package and must be updated together |
| outcome `budget` + `reason: "job-limit"`, `need` | `ExtractionService.prepare`, released by `applyBudget` | no (additive in the union) |
| `extraction_job.need_tokens`, `windows` (0045) | `ExtractionService.prepare` | no |
| `max_tokens_per_job` checked before the call, waiting instead of failing | config `src/config/memory/index.ts` | meaning documented in D436; no new key |
| `source_kinds.<kind>.job_limit` in status (`src/extraction/ops-schemas.ts`) | `kindHealth` | no (additive) |
| `PROMPT_VERSION` `p4` | `src/extraction/profile.ts` | no re-extraction of the store (Q1); the way is open, §2.5 |

Decided (Q6): runner and server are shipped together, the HTTP route keeps its path without a version. D436 records
both strict parses above as a breaking change for an external runner of an older version, and the CHANGELOG says
that it is updated with the server.

Docs: D436 in `docs/abweichungen.md` (lifts the cut of D414, refines the limit of `docs/memory.md` §2);
`docs/memory.md:59`, `:79-91`; `docs/memory/extraction.md` (windows, known limits `:240-258`);
`docs/configuration.md` (description of `max_tokens_per_job`); `docs/architecture.md` where it names the pack and
the result response; CHANGELOG.

### 2.7 Files

`src/extraction/segments.ts`, `estimate.ts` (new), `pack.ts`, `prompt.ts`, `service.ts`, `runner.ts`, `jobs.ts`,
`ops.ts`, `ops-schemas.ts`, `batch.ts` (retry of the named windows in the correction run); `src/contracts/extraction.ts`;
`src/domain/quote-check.ts` (no budget); `src/ops/doctor/memory-checks.ts`, `src/ops/schemas.ts`;
`src/db/migrations/scope/0045-extraction-need.ts` and `index.ts`; `src/config/memory/index.ts` (descriptions only).

### 2.8 Tests (red first, invented data only)

- `segments`: a mail with 3 attachments of 60 000 characters each without blank lines: every character in some
  segment, no window across a part, every chunk once outside the overlap of at most 2 000 characters, numbers of
  the mail text unchanged against `p3`.
- `pack`/`prompt`: an attachment window carries the mail context; an entry citing a context segment is
  `segment-outside-window`.
- `estimate`: monotone in characters, deterministic, a fixed fixture yields a fixed number.
- `service`: a job over the limit makes no call, books nothing, waits as `job-limit`, runs after the limit is
  raised; the same for the batch claim and over HTTP; `kindHealth` counts it.
- `runner`: after an invalid window only that window is called again; total usage below the old path.
- Migration 0045: stored jobs keep their rows, both columns NULL; ownership check.
- Regression: the shape of the 18 jobs (synthetic "Beispiel Energie GmbH" invoice, 40 000 characters of PDF text)
  ends `done` within 100 000 with a model fake that reports usage by characters.

### 2.9 Risks

- `p4` changes the quality fingerprint: it goes live only after a green quality run of `p4`.
- A job not measured yet (its version cannot be read) still reserves its whole limit, 10 USD for a mail at the
  default with `claude-sonnet-5-5`.
- Whole attachments send more personal data to the provider (identity cards, contracts); bounded only by
  `providers_allowed` until the sealed vault exists, as D414 says.
- A factor of 3 holds jobs that would fit, or lets one through the backstop; `extraction-estimate` shows which.
- The batch correction run repeats the whole job, not only the refused windows.

## 3. PR 2: the same statement from the same source files no proposal (D437)

### 3.1 Rule

- **Same content:** `statementKey(kind, body)` as specified in
  [same-statement-corroboration.md](same-statement-corroboration.md) (normalised wording plus the key fields per
  kind; amounts, dates and numbers stay part of it). Built here first, in `src/domain/kinds/same-statement.ts`,
  owner `src/domain/kinds`; the corroboration across sources later reuses it.
- **Same origin:** the same `source_id` (any version), a proposal of the extraction (`origin.by === "extraction"`),
  the same scope. Agent surfaces keep `possible_duplicates` (D351).
- **Today** only `proposal_key` = (source, quote hash, kind) stops a repeat (`src/domain/kinds/proposal-port.ts:252-273`);
  the same statement under another quote of the same mail, from a new version, a revived or re-extracted job, or
  from the mail text and its attachment, is filed again. `duplicateCandidates` decides nothing about filing.

### 3.2 Where and what

- In `KindsProposalPort.take`, inside the transaction, after `screenProposal` and after a miss of `proposal_key`
  (`proposal-port.ts:256-258`): the heads that `proposal_key` holds for this `source_id` and kind (prefix of its
  primary key, `src/db/migrations/scope/0012-kinds.ts:146-151`) are compared by `statementKey`. No search, no model
  call.
- A match takes the path of a `proposal_key` hit unchanged: the same rules for expired (D393), outdated by a newer
  own version (D410) and redacted heads. Answer `duplicate` with the head's `ref` (`src/contracts/ports.ts:53`) and
  the new field `match: "quote" | "statement"` (additive).
- **The evidence:** a `proposal_key` row (same source, the new quote's hash, kind → the head), so the next run of
  that quote answers at once; `extraction_entry` keeps segment, quote hash and `ref` of the job as today. The head
  itself is not changed.
- No migration, no new outcome value: `duplicate` exists (`src/extraction/service.ts:94`) and counts as accepted
  (`:290`).

### 3.3 Approval and scope isolation

Scope isolation is untouched: one scope file, one source, screened before the store answers. Approval is touched
in effect: PR 2 decides what a person no longer sees, and a match against a rejected head keeps the repeat away as
an exact quote does today. Per AGENTS.md an issue comes first. Showing the second quote on the entry or the
approval page (a `corroborates` link with `evidence`, or an evidence table) would change approval data and is not
part of PR 2.

### 3.4 Measurement `duplicates_against_store`

- No such metric is in the repository; the 11 → 31 come from the practice script (kind + normalised statement,
  every source). It must report same source and other source apart, or PR 2 cannot be judged against it.
- New in `src/quality/suites.ts`, computed from the copy of the scope like `auto_adoption_retract_rate`: share of the
  proposals filed in the period whose `statementKey` equals an older head, `same_source` and `other_source`
  separately; reported only, no target in `src/quality/targets.ts` yet. Glossary: "Dublette gegen den Bestand".
- Before and after on synthetic data: `test/fixtures/series/` with three mails of "Beispiel Energie GmbH" and a
  re-extraction whose scripted outputs quote the same statements in other spans; the test records the count on
  `main` (expected > 0) and after PR 2 (0 for the same source, unchanged for other sources).

### 3.5 Files, contracts, tests, risks

- Files: `src/domain/kinds/same-statement.ts` (new), `proposal-port.ts`, `src/contracts/ports.ts`,
  `src/extraction/service.ts` (log line `proposal-same-statement`, count per job), `src/quality/suites.ts`,
  `docs/abweichungen.md` (D437), `docs/memory/kinds.md`, `docs/memory/extraction.md`, `docs/glossary.md`,
  `eval/quality/README.md`, CHANGELOG.
- Contract: `ProposalResult.duplicate.match`, owner `KindsProposalPort`, not breaking.
- Tests: the key per kind (positive and negative from the corroboration table); same source, other quote →
  `duplicate`/`statement`; other source → `created`; expired, outdated, redacted head → as with an exact quote;
  agent origin → `created`; the next run of the new quote hits `proposal_key` directly; the series fixture above.
- Risks: a too broad key swallows a real new statement of the same mail (the key keeps every amount and date); the
  heads of one source are at most `MAX_ENTRIES_HARD` per version, the comparison is linear in them.

## 4. Open questions for the maintainers

1. `p4` re-extracts every stored version. Accept, over the batch lane, or first only the mails whose outcome holds
   `attachments_not_read`? A partial run would need a new requeue path; the prompt rule allows no exception.
   **Decided (coordinator, 2026-11-12):** no full re-extraction; the requeue of the mails cut so far is a follow-up
   PR. The way: option C of §2.5 (coordinator, 2026-11-12).
2. Default of `max_tokens_per_job.mail`: keep 100 000 (a contract of about 100 pages waits loudly) or set it from the
   needs of the 18 failed mails after a dry measurement? A higher value raises the reservation of every mail claim
   (M1); reserving by `need_tokens` is a possible follow-up. **Decided (coordinator, 2026-11-12):** 1 000 000;
   a claim reserves `need_tokens`, at most the limit; both built in PR 1.
3. Mails above 200 windows: claim one job in parts now (stored window outputs, scope data under redaction), or only
   once `extraction-job-limit` shows one? **Decided (coordinator, 2026-11-12):** no claim in parts; such a mail
   waits loudly (doctor).
4. "Same origin": the same source as recommended, or also the same thread or sender? The practice script's 11 → 31
   should first be split by same and other source.
5. Should the second quote be visible on the entry (link or evidence table)? That needs an issue and touches the
   approval page.
6. The new fields in the claim and the result response break an external runner of an older version, which parses
   both strictly. Ship runner and server together with a CHANGELOG note (recommended), or version the HTTP route?
   **Decided (coordinator, 2026-11-12):** shipped together, no versioned route; D436 records it as breaking.
