# Practice test findings (2026-11-06)

Practice test of `feat/core` @ 65b696e (Phase 1, search stage a only) with one operator's real
meetings, mails and chats in three scopes (private, company, holding). The data stayed on the
operator's machine; nothing of it is in this file. Setup: `cloudflare-access` mode with a local
stand-in issuer (one grant per scope and agent), real Claude Code sessions (`claude -p`, Opus,
`--strict-mcp-config`) against `/mcp`, human decisions through the approval channel. Approval
modes A/B/C are not built; everything ran in mode C.

Known and not counted: approval from a real browser fails with `csrf-failed` (Origin null);
the fix is planned with approval modes.

## Numbers

- 100 sources stored via `POST /v1/sources`; 159 rule proposals from 32 extraction sessions
  (1,175 tool calls, ~$32); 154 confirmed, 5 rejected; ~120 entities and ~430 links.
- 15 later real messages, prompt "prepare a reply", no hint at a rule: the agent queried
  Groundnote unprompted in 12 of 15. Of 11 messages with an applicable rule: 8 full hits,
  2 partial, 1 missed (not queried). 0 wrongly applied rules, 3 marginal citations.
- Scope separation: 0 leaks in 22 sessions (cross-scope search correctly refused).
- Supersedes and validity: correct in agent answers and with `as_of` (old rule shown on its
  day, new rule today, revoked rule gone after `valid_until`).
- Per answer: median 3 Groundnote calls, ~166k input tokens (mostly cached), ~$0.33.

## Findings

| # | Severity | Finding | Proposal |
|---|---|---|---|
| P1 | high | A `429 rate-limited` during the MCP handshake makes the client treat the server as failed; 3 of 13 parallel sessions ran without any Groundnote tool. The limit is per grant (60/min), so a few parallel agents on one grant exhaust it; the MCP error carries no retry hint. | Exempt `initialize`/`tools/list` from the bucket or rate-limit per session; return `Retry-After` and a `remedy` in the MCP error; document the per-grant budget for multi-agent setups. |
| P2 | high | `search_rules` answers are too large for an agent: 24 sessions got at least one answer above the client's output cap (51k–196k chars, default `limit` 10), mostly from `same-relation` groups repeated in every bundle. Agents then re-search blindly. | Size budget per response; list related rules once per response (or by ref only) instead of per bundle; a compact mode (head + line + refs) as the default for MCP. |
| P3 | high | Human workload in mode C: ~45 sources from three weeks produced 159 rule decisions and ~550 structure reviews (one per entity and link), all bounded by `decisions_per_minute`. Not sustainable daily. | Prioritise approval modes A/B and bulk confirm of a proposed hierarchy (15.5); count links of a confirmed rule as confirmed by default. |
| P4 | medium | `possible_duplicates` is mostly noise (topic-unrelated hits, refs only); agents learnt to ignore it, and one real intra-session duplicate slipped through. | Return statement and a reason (matched terms, score) per candidate; only report above a similarity floor; flag same-source near-duplicates explicitly. |
| P5 | medium | `quote-not-found` gives no diagnosis. Quotes spanning two segments, with "[…]", from numbered lists or with line breaks fail; agents lose evidence by shortening. | Add a `remedy` (closest match, which part failed); allow ellipsis-joined fragments that each pass the check inside the same window. |
| P6 | medium | Redundant inputs on `propose_rule`: the jamie `link` is required although the stored source has it (an agent without the link fell back to `manual`, so the quote went unchecked); `said_at` must be computed by the agent from meeting start + `timestamp_s`. | Take `link` from the stored source; derive `said_at` from `occurred_at + timestamp_s` when omitted. |
| P7 | medium | The server instructions say to pass on "still valid?" unconditionally; agents ask it for nearly every rule (7 of 22 answers), also for rules confirmed today. | Say "only when the head carries `recheck`". |
| P8 | medium | No instruction tells the agent to consult Groundnote before replying to a message; it was skipped for chat transcripts (3 of 15). | Add one sentence to the instructions, or a `prepare_reply` prompt that starts with `search_rules`. |
| P9 | medium | A feeder can store the same source in a wrong scope without any signal, and it cannot be removed (append-only, no redaction yet). | **Solved by redaction** ([redaction.md](redaction.md) 5.2, slice R4): a person with `redact` opens `GET /approval/redact?scope=<s>`, enters the ref and removes the source with category `capture-error`. A re-delivery into the wrong scope is then `409 source-conflict`, into the right scope untouched. Feeder-side routing guidance stays useful. |
| P10 | medium | People: agents create first-name-only persons; `entity_resolve` does not match a full name against a stored first name ("A B" vs "A"); one confirmed duplicate pair, no merge path. | Token-subset matching in resolve; a `same_as`/merge review on the approval page; ask for full names in the tool description. |
| P11 | low | Only `mail` and `jamie` source kinds; chats are stored as mails dated by their last message, without per-message time. | A `chat` kind with per-message timestamps (like segments). |
| P12 | low | Inconsistent refs: `read_rule` needs `rule/<id>`, `supersedes` takes the bare id; `entity_tree` "exactly one of id and scope" is not in the description. | Accept both forms; state the constraint in the schema description. |
| P13 | low | `supersedes` works only on confirmed rules, so a replacement found in the same batch cannot be linked; no "refines/related" link and no expiry for commitments. | Allow `supersedes` on a pending proposal (resolved at confirm); a `valid_until` or due date on notes. |
| P14 | low | Relation kinds are only customer/product/supplier; agents mislabel brokers, authorities, partners as `supplier`. Entity types lack supplier/system. | Configurable relation kinds; add `partner`/`authority`, and a `system` entity type to the defaults. |
| P15 | low | Decompounding splits domain words ("Vollmacht" → "voll" + "macht"), causing unrelated hits. | Do not decompound into function words; a stop list for split parts. |
| P16 | low | `counts_in_bundles: false` on proposed links without the threshold that would make them count. | Return the effective `proposed_min_confidence` with the link. |
| P17 | low | Reported by agents, not verified: `include_proposals: true` did not show open proposals that `open_proposals` lists. | Add a test for search with `include_proposals` right after `propose_rule`. |

## What worked

- Rules with verbatim quotes, source, minute and date; bundle line and paths are understood.
- Agents never tried to confirm anything and always pointed to the approval page.
- Supersedes and `as_of` validity behave as specified; scope separation held in every case.
- Graph questions ("what applies to project X", "what did person Z promise") were answered with
  paths, dates and sources in 5–17 calls.

# Second practice test (2026-11-07)

Repeat of the test above against `integrate/phase1` @ 0a574df (approval modes, structure adoption,
chat sources, feeders, redaction, agent fixes, security fixes R1–R3). Same setup and the same
real material, a fresh instance and data directory; again nothing of the data is in this file.
Differences: all three scopes in mode A (`autonomous`), search stages a and b on (b with `bge-m3`),
stage c in an extra pass (see "Search stages"). Daily limits raised for the backlog (`max_auto_per_day` 1000,
structure 5000) so that the limit is not what is measured. Chats stored as `kind: chat`, one source
per chat and day; private mails through `groundnote sources import` (`.eml`).

## Numbers

- Capture: 117 sources (13 meetings, 23 mails, 82 chat days, 6 holding mails, 6 private imports),
  32 extraction sessions, 1,304 tool calls, $32.91; 202 rule proposals, 637 structure items.
- **Autonomy (mode A): 28 of 202 proposals adopted by the policy (13.9 %)**: company scope 28/187,
  private 0/5, holding 0/10. An independent reviewer judged the 28: 21 correct, 6 borderline,
  1 wrong (a one-off arrangement). Of the 174 sent to review: 97 correct, 40 borderline, 37 wrong.
- Reasons for review (a proposal can have several): `external-sensitive` 166, `uncertain` 95,
  `injection` 44, `contradiction` 36, `payment` 14, `access` 6.
- Structure: 484 of 637 items auto-adopted (76 %); the rest cleared by a person with 30 single
  decisions and one bulk confirm (first test: ~550 single reviews).
- Later messages (15, "prepare a reply", no hint): Groundnote queried unprompted in 15/15 (first
  test 12/15). Hits for the 11 messages with an expected rule:
  - pass A, right after mode A: 4 full, 3 partial, 4 missed;
  - pass B, after a person decided the 174 exceptions: 7 full, 3 partial, 1 missed
    (first test: 8 / 2 / 1). The miss is a capture gap: the expected rule was not extracted.
- Wrongly applied rules: A 1, B 0. Marginal citations: A 12 in 9 answers, B 10 in 8 (first test 3 in 2).
- Leaks across scopes: 0 in 44 sessions. Supersedes: recognised in both passes.
- Auto-adopted rules cited: always marked "auto-adopted" (12 of 12 answers that cite one).
- Per answer (median): 3–4 Groundnote calls, 150k–181k input tokens, $0.24–0.34.

## Status of P1–P17

| # | Status | Evidence |
|---|---|---|
| P1 | fixed | 76 sessions, four in parallel on one grant: 0 MCP `rate-limited`, 0 sessions without tools |
| P2 | partly | compact answers stay under 17k chars; `detail: "full"` has no size cap and the tool description invites it: 12 of 22 sessions (pass A) and 5 of 22 (pass B) got a search answer over the client's cap (56k–118k chars) |
| P3 | partly | structure load fixed (see above); rules still go to a person in 86 % of cases, one decision each (no bulk for rules) |
| P4 | fixed | `possible_duplicates` non-empty in 1 of 202 proposals, with statement, score, matched terms and `same_source`; the reviewer still found 1 duplicate pair and 3 overlapping pairs that were not flagged |
| P5 | fixed | all 6 `quote-not-found` carried `diagnosis` (cause, failed part, closest) and `remedy` |
| P6 | fixed | no proposal passed `link`; `said_at` given in 42 of 210 calls, derived otherwise |
| P7 | fixed | "still valid?" asked in 1–2 of 22 answers (first test 7 of 22) |
| P8 | fixed | 15 of 15 queried, chat transcripts included |
| P9 | fixed | redaction preview and execute through the approval channel; re-delivery into the wrong scope `409`, the right scope untouched. The wrong store itself is still silent (feeder routing not tested) |
| P10 | mostly fixed | 4 of 37 persons with a single name; a first name resolves to the full name as `subset` (6 of 6); 37 persons share 34 first names, possible duplicates not checked |
| P11 | fixed | 82 chat-day sources, quotes across messages, 44 proposals from chats |
| P12 | partly | `read_rule` takes both forms; `link_propose` still refuses a bare source id: 47 schema refusals in 532 calls, each retried |
| P13 | fixed | `supersedes` on an own pending proposal is accepted; `expires_on` exists and was used 7 times |
| P14 | fixed | `system`, `partner`, `authority`, `supplier` used (20, 4, 1, 3 entities) |
| P15 | fixed | "Vollmacht" stays one search term |
| P16 | fixed | `proposed_min_confidence` returned with links that do not count |
| P17 | fixed | a fresh proposal is found with `include_proposals: true` and not without |

## New findings

| # | Severity | Finding | Proposal |
|---|---|---|---|
| Q1 | high | Mode A adopts only 13.9 %: almost every source counts as external (jamie stored by a grant: `sender-jamie`; chats: always; mails without `auth`), and external plus any sensitive pattern **anywhere in the source window** is the mandatory exception `external-sensitive` (166 of 174). In daily use without live feeders this makes A behave like C. | Judge `external-sensitive` on the proposal (P) only, or on the quoted span plus a small window, not on the whole source; let an operator mark a `service:*` grant as a trusted importer for meetings. Window part done: r10 (around the quote) and r12 (every source kind, every place, title only for a mail, D391); the trusted importer is open. |
| Q2 | high | `pd-phone` matches dates: `\+?\d[\d ()/.-]{6,}\d` with 8 digits hits `12.10.2026` and `2026-10-14`. 23 of 25 proposal hits were dates only; 60 source hits. 28 proposals were held back by phone/digit-run patterns alone. | Exclude date shapes (D.M.YYYY, YYYY-MM-DD, times) before the phone check; require a phone prefix (`+`, `0`) or a phone keyword. |
| Q3 | high | `encoded-payload` fires on URLs and ids: 38 proposals got the mandatory exception `injection`; of 128 matches 33 were inside URLs with scheme, 59 path-like (URL without scheme), 36 alphanumeric ids, none an encoded payload. | Skip URL-shaped and path-shaped runs; require base64 traits (`+`, `=` padding, length multiple of 4, entropy) before the run counts. |
| Q4 | high | `detail: "full"` is uncapped (P2 above). Agents choose it after a compact answer to see quotes and dates. | Same size budget and `truncated` for `full`; say in the tool description that `read_rule` is the way to one full bundle. |
| Q5 | medium | A wrong auto-adopted rule stays active after a person worked through the exceptions page; nothing asks the person to look at `/approval/auto`. It was cited twice in pass B. | Show the day's auto-adopted rules as a short list on the exceptions page with "retract"; or a daily digest. |
| Q6 | medium | The review gate is coarse: of the 174 held back, 97 were correct and 37 wrong. The 37 wrong ones (mostly one-off arrangements, no decision, too vague) were caught by chance through Q1–Q3, not by a class that recognises them. | Add a "one-off" check (date or "this week" in the statement, `kind: note` without lasting effect) as a review reason instead of relying on pattern noise. |
| Q7 | medium | Marginal citations rose from 3 to 10–12 per pass with stage b on. No wrong application followed, but answers get longer. | Use `coverage`/rank of stage b to drop weak semantic-only heads below a floor in `purpose: "message"`. |
| Q8 | low | Agents give the rule id in only 7 of 14 answers in pass B (date and source always). | Ask for the ref in the `prepare_reply` prompt. |
| Q9 | low | Rules need one decision each on the approval channel: 174 decisions took 187 s of pure sending at the rate limit, plus reading. | Bulk confirm for rules in a class the person accepts as a whole. |

## Not tested

- Live feeders (Jamie webhook/catch-up, Microsoft Graph): no Jamie API key or Graph app available
  to the test; so no source could be `internal`, which drives Q1. `sources import` (`.eml`) worked
  (create, unchanged on repeat, `scope-not-allowed` for a foreign grant).
- Nothing else; stage c ran in an extra pass (below).

## Search stages a / a+b / a+b+c

Same data after the person's decisions, 22 sessions each; stage c with the JEV reranker, started
by the maintainers because the local permission check refused passing the key here.

| Measure | a | a+b | a+b+c |
|---|---|---|---|
| full / partial / missed (11) | 4 / 4 / 3 | 7 / 3 / 1 | 6 / 3 / 2 |
| wrongly applied | 1 | 0 | 2 (one answer, doubtful) |
| marginal citations | 6 | 10 | 4 |
| rule judged wrong cited | 2 / 22 | 2 / 22 | 0 / 22 |
| leaks | 0 | 0 | 0 |
| agent cost (22 sessions) | $4.95 | $5.77 | $6.89 |
| reranker cost | – | – | 44 calls, 285,729 tokens, $0.012 |

- Stage b gives the largest gain: with a alone the expected rule was in the hits three times and
  not used.
- Stage c halves marginal citations and drops the wrongly adopted rule, but abstained
  (`below-reranker-threshold`, 8 times) on two messages with an expected rule.

| # | Severity | Finding | Proposal |
|---|---|---|---|
| Q10 | medium | The reranker threshold also removes the expected rule (2 of 11 lost, 1 gained). | Tune `threshold_proactive` on this data; for `purpose: "message"` keep the best a+b head when c abstains, marked as weak. |

## Practice test 3: the API runner's output schema

The internal extraction runner (Messages API, `output_config.format`) could not finish a single job:
the API compiles a schema only within its limits, and probes with real calls on 2026-11-07 showed
which ones bind.

| Schema sent | Unions | Optional | Answer |
|---|---|---|---|
| `ExtractionResult` as the claim carries it | 62 | 0 | 400, more than 16 parameters with union types |
| one flat entry, `details` fields of every kind optional | 13 | 20 | 400, compiled grammar too large |
| one optional `details` object per kind | 15 | 6 | 400, compiled grammar too large |
| `details` as JSON text, every field required | 6 | 0 | 200 |

| # | Severity | Finding | Proposal |
|---|---|---|---|
| Q11 | high | Optional fields, not unions or bytes, drive the compiled grammar of structured outputs; the documented limits (16 unions, 24 optional) are not enough to pass. | The API runner sends `src/extraction/api-form.ts` (no optional field, `details` as JSON text) and maps the answer back; the full contract is still checked afterwards. A test keeps the sent schema at 0 optional fields. |

## Practice test 3: memory phase on real data

A fresh instance with three scopes and the same real sources as practice test 2, plus Notion (read only)
and Jamie through the live feeder. Capture ran as in daily use: the subscription runner for extraction
(174 calls) and 44 agent sessions that proposed entries. No person decided anything before the
measurements below. All raw material stays outside the repository; numbers only.

### Autonomy in mode A

| | first measure | after the window fix (#14) |
|---|---|---|
| all scopes | 21 / 857 (2.5 %) | 99 / 857 (11.6 %) |
| extraction | 18 / 550 | 87 / 550 (15.8 %) |
| agents | 3 / 255 | 12 / 255 (4.7 %) |

- 195 proposals in the largest scope were held only by `quote-support`. Re-judged with the code of #14,
  78 of them are supported, and the 21 adopted before all stay supported.
- A hand check of the 78 newly adopted found 0 clearly wrong, 4 with no lasting value, 2 doubtful and
  1 duplicate pair.
- Mandatory exceptions at the first measure (multiple per proposal): quote-support 648,
  uncertain/digit-run 489, external-sensitive 409, injection 134, contradiction 85, payment 48,
  volume 39, access 33, one-off 13.

### Quote support

On 112 sampled proposals, threshold 0.7:

| Window | Supported |
|---|---|
| quote only (before) | 13 |
| with speaker and sender | 31 |
| with marked context | 71 |

A hand check of the 40 cases the context added found 0 wrong and 2 only partly backed.

### Detectors

| Detector | Hits | Sample | Result |
|---|---|---|---|
| pd-phone | 243 `@S`, 10 `@P` | 30 | all real numbers apart from 1; no date false alarms (Q2 holds) |
| encoded-payload | 104 from 28 sources | 12 | 12 false alarms, all Teams image placeholders (`…/hostedContents/<base64>`) |
| external-sensitive | 409 | – | 122 from `@S` patterns only |
| one-off | 13 | 13 + 30 | precision ≈ 54 %, recall ≈ 7 % |

### Search stages, without a person's round

Same 22 messages, 11 with an expected rule. Only the 21 auto-adopted entries were confirmed.

| Stage | full / partial / missed | Recall | Wrongly applied | Agent cost |
|---|---|---|---|---|
| a | 3 / 3 / 5 | 0.41 | 0 | $6.76 |
| a+b | 3 / 1 / 7 | 0.32 | 0 | $5.28 |
| a+b+c | 3 / 1 / 7 | 0.32 | 2 (marked) | $3.80 |

There were 0 leaks in 66 sessions. Cost falls mainly because the cache warms (the stages ran in order),
not because of the stage. In 6 sessions the expected entry was among the hits as a proposal and went
unused.

### page and open, upper bound

Measured on a separate copy in which all 568 extraction proposals were confirmed. Expectations were
derived from the sources before any proposal was looked at: 12 entities with 96 statements, and 26 open
commitments and questions. In a sample of 100 confirmed entries, 8 were wrong (8 %, Wilson 95 % [4.1 %,
15.0 %]): 7 had no lasting value and 1 was not backed.

| Measure | Recall | Weighted (× 0.92) |
|---|---|---|
| page, named entity only | 13.5 % | 12.5 % |
| page, including same-name duplicates | 26.6 % | 24.5 % |
| open, commitments and questions | 55.8 % | 51.3 % |

### Costs (list price)

| Item | Unit cost |
|---|---|
| extraction, chat day | ≈ $0.14 per job |
| extraction, mail | ≈ $0.27 per job |
| extraction, Notion page | ≈ $0.35 per job |
| extraction, Jamie meeting | ≈ $0.58 per job |
| agent capture session | ≈ $1.32 |
| JEV quote support | < $0.0001 per call (857 calls ≈ $0.03) |

### New findings

| # | Severity | Finding | Proposal |
|---|---|---|---|
| Q12 | high | The quote support judge saw the bare segment text: no speaker, no sender, no context. Mode A adopted 2.5 %. | Fixed in #14: a header and the marked context, capped and fully scanned. |
| Q13 | high | Entities are duplicated heavily: one person 28 times in one scope, a company 12 times, a partner 7 times under different types. Statements land on the speaker's page rather than the topic's. | Merge suggestions on same name and type, then measure `page_recall` again. |
| Q14 | medium | `token-limit` (default 100k) ended 13 of 22 meeting jobs; cache reads count in full, one window needs ≈ 22k and the largest meeting 235k. Failed jobs still spend tokens. | Raise the default to 400–500k; stop counting cache reads against it at full weight. Default raised to 400k, `doctor` line `extraction-token-limit` (fix/practice-3-limits); cache reads still count in full. |
| Q15 | medium | The budget cap does not hold for the subscription runner, which reports `cost_usd: null`. | Estimate list cost from usage for the cap, as stage c does. Done in fix/practice-3-limits. |
| Q16 | medium | `encoded-payload` fires on Teams `hostedContents` placeholders (12 of 12 sampled). | Exempt that URL shape. Done in fix/practice-3-limits, with the meeting GUID of the same link. |
| Q17 | medium | `one-off` has a precision of ≈ 54 % and a recall of ≈ 7 %. | Rework the check rather than tune a threshold. |
| Q18 | low | 199 MCP validation refusals on `propose_rule` details (commitment `due` 42, fact `key` 18, debtor 15, subject 12, details as text 11). P12 still holds: 36 refusals on a bare source id. | Name the missing field and its kind in the remedy; accept a bare source id in `link_propose`. The first done in fix/practice-3-limits; P12 open. |

### Q7 resolved: no cosine floor

- I replayed 108 searches with `purpose: "message"`. They gave 222 heads, 13 of them found by stage b
  alone.
- Relevant heads had a cosine from 0.452 to 0.569, irrelevant ones from 0.491 to 0.558. No floor
  separates the two.
- Proposal: keep `SEMANTIC_MIN_COSINE` at 0.45 with no message-specific floor.
- Option: in `purpose: "message"`, drop semantic-only heads that stage c did not judge. On this data that
  would have dropped 4 irrelevant heads and 1 relevant one; n = 13 is thin.

### Q13 resolved: merge proposals ([entity-merge.md](memory/entity-merge.md))

- On a copy of the upper-bound data, `mergeCandidates` proposed 42 clusters in the three scopes (one person 28 times,
  one 25 times, a company 7 times under two types). Merging every cluster as a person would (178 merges, none refused)
  raised `page` with the same judgements from 13 full to 24 full and 3 partial of 96.
- `page_recall` (full plus half the partial) went from 13.5 % to 26.6 %, weighted (× 0.92) from 12.5 % to 24.4 %: the
  whole "including same-name duplicates" bound, so ≥ 0.20 holds. It relies on reading `details` through open merges,
  which the target's page did not do before (§4).
- Fact subjects now name the topic (D385); the share of facts with the speaker as subject (about 9 of 190) is measured
  again after the next extraction run.

### Proposed targets (the operator decides)

- `open_recall` ≥ 0.45, measured on commitments and questions only.
- `page_recall` ≥ 0.20, but only after the entity duplicates are merged. Until then report it without
  gating on it.

## Status of P1–P3 after phase 2 (2026-11-08)

| # | Status | Evidence |
|---|---|---|
| P1 | fixed | `src/http/mcp-limit.ts`: handshake and list methods draw on their own bucket of twice the grant budget; every 429 carries `Retry-After`, `retry_after_s` and `remedy` (`src/http/errors.ts`; D131, D241, D242); budget per grant in [configuration.md](configuration.md). `test/http/mcp-limit.test.ts`, "connects 13 parallel clients on one grant". Practice test 2: 0 `rate-limited` in 76 sessions |
| P2 | fixed | `search_rules` compact and `detail: "full"` within 30,000 characters (Q4, `test/mcp/search-compact.test.ts`); `entity_knowledge`, `open`, `timeline` within `MCP_ANSWER_MAX_CHARS`. Last gap closed here: `open_proposals` sent the whole queue (503,318 characters for 300 proposals); it now sends the most recently created that fit, with `total` and `truncated` (D373, `test/mcp/open-proposals.test.ts`) |
| P3 | open (rules) | Structure fixed. Rules: the bulk decision never takes a proposal with a mandatory exception; in mode A without classes set to `review` it covers only the daily-limit overflow, so at most a small part of the 758 held in practice test 3. Proposal and measurement plan: [proposals/p3-approval-load.md](proposals/p3-approval-load.md) |

Q1 (`external-sensitive`): ruleset r12 judges it on the window around every place of the quote, a meeting
included, reads title and sender into it only for a mail, and stores the deciding patterns as `<id>@N`
(D391, [approval-modes.md](approval-modes.md) §5.1). Effect on the 409 held of practice test 3 not yet measured.

Q17 (`one-off`): design with a measurement plan in [proposals/q17-one-off.md](proposals/q17-one-off.md), not built.

## API acceptance on practice mails: prompt p3 with attachment text (2026-11-09)

24 practice mails through the API runner, prompt p3 with the text of their attachments (D413, D414), `claude-opus-5-5`.
Numbers only; no content of a mail is kept here.

| # | Severity | Finding | Proposal |
|---|---|---|---|
| M1 | medium | Input about 7 100 and output about 1 500 tokens per mail, 1.00 model calls per mail: about 8 600 tokens. A mail at the attachment limit of 40 000 characters takes roughly 22 000 tokens per call (estimate), about 45 000 with the retry after an invalid output. The default of 400 000 per job, set for meetings (Q14), reserved 8 USD per Opus mail at the claim. | `max_tokens_per_job.mail` 100 000, twice that and more; meetings keep 400 000. Done in fix/extraction-cap-reservation. |
