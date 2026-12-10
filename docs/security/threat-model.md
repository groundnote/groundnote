# Groundnote threat model

Status: living document, first version 2026-11-05; state columns checked against the code on 2026-11-05 and updated for the review findings on 2026-11-05 (commits named per row). Method: STRIDE per trust boundary, then one
section per named attacker. Every control names where it is enforced and how it is tested, so a
reviewer can check the claim instead of trusting the prose. Controls marked **open** are not
built yet; they are listed so nobody mistakes the plan for the state.

## What we protect

| Asset | Why it matters | Where it lives |
|---|---|---|
| Confirmed rules and their decision history | The only part that cannot be rebuilt from sources: a person spent judgement on it | `data/scopes/<scope>.sqlite`, tables `rule`, `rule_version`, `decision` |
| Source excerpts (mail text, transcript windows, attachment text) | Personal data of third parties (customers, colleagues), often confidential business content | same scope file, tables `source`, `source_attachment` |
| Scope separation | A rule from a private scope must never surface in a business scope and vice versa | one file per scope |
| Grants and approval identity | Whoever can approve decides what an assistant will treat as true | `data/ops.sqlite`, Access JWTs |
| Backups and exports | Full copies of everything above, outside the server | Litestream bucket or `copy` directory, `export/<scope>/` |
| Operator secrets | Session secret, ops token, provider keys, backup credentials | environment only |

## Trust boundaries

```
 untrusted content            untrusted callers                 trusted (narrowly)
 ─────────────────            ─────────────────                 ───────────────────
 mail / meeting text ──▶ [B1 ingest] ──▶ scope files ◀── [B4 approval] ◀── person in browser
                                          ▲      ▲
 AI client (claude.ai, ─▶ [B2 /mcp] ──────┘      └──── [B5 ops, loopback] ◀── operator CLI
  Claude Code, tasks)
 service clients ──────▶ [B3 /v1 API]
 webhook senders ──────▶ [B6 webhooks: checked, nothing of a payload stored]
 search results ───────▶ [B7 output to a model]  ◀── the boundary most memory tools forget
 backups / exports ────▶ [B8 storage outside the host]
 dependencies, CI ─────▶ [B9 supply chain]
 query + statements ───▶ [B10 external judge: TypeSafe JEV, USA]  (stage c, off by default)
```

B7 is drawn on purpose: Groundnote does not run the model that reads its search results, but the
text it returns *becomes part of that model's context*. A rule or excerpt is therefore an input to
someone else's agent, and Groundnote is responsible for how it is framed.

## STRIDE by boundary

| Boundary | S | T | R | I | D | E |
|---|---|---|---|---|---|---|
| B1 ingest | Forged sender in mail headers | Instructions in content try to become rules | — | Content of one scope stored in another (wrong feeder binding) | Huge mails, attachment bombs | Content tries to reach a tool |
| B2 `/mcp` | Stolen OAuth token | Proposal with fabricated quote | Proposals without author | Cross-scope search, enumeration of scope names | Expensive queries, oversized inputs | Model tries to approve |
| B3 `/v1` | Stolen service bearer | Overwriting history via API | — | Same as B2 | Same as B2 | Service token used on approval |
| B4 approval | Session riding (CSRF), clickjacking | Decision on a stale version | Decision without identity | Rejected proposals leaking into search | — | Service token or MCP token accepted |
| B5 ops | Remote caller pretending to be local | — | Grant changes without log | — | — | Creating an `approve` grant for a service |
| B6 webhooks | Forged notification | — | — | Validation endpoint reflecting input | Notification floods | Notification carrying content |
| B7 output | — | Stored text steers the reading model | — | Rule text from a scope the reader may not see | Context flooding | Excerpt instructs the model to call write tools elsewhere |
| B8 backups | — | Restored file swapped between scopes | — | Plaintext copies in a bucket | Silent backup failure | — |
| B9 supply chain | Typosquatted package | Malicious release, compromised action | Unsigned artefacts | Dependency exfiltrates data | — | Install script runs on the build host |
| B10 external judge | Provider endpoint impersonated | Foreign text in a statement or query steers the score and suppresses a hit | — | Query and statement text leave the host (USA) | Provider down or slow; monthly cap used up | — |

## Attackers and controls

### A1 — attacker writes a mail or speaks in a meeting (prompt injection)

The attacker controls text that Groundnote ingests: a customer mail, a forwarded thread, an
attachment, a sentence in a meeting. Goals: (a) get an instruction stored as a confirmed rule,
(b) make a reading model act on stored text later, (c) get content of another scope returned,
(d) hide a real rule.

Groundnote's position is that **no filter recognises all injections**. The design therefore
makes injected text *powerless* rather than trying to detect it. The detector exists, but only
as a warning signal for the human reviewer.

| # | Control | Enforced where | Tested by | State |
|---|---|---|---|---|
| PI-1 | **Content never becomes an instruction to Groundnote.** No part of the server interprets stored text: no templating, no tool dispatch, no URL fetch based on content. Ingest stores bytes and metadata only. | ingest and extraction modules | red-team suite: every attack is stored and returned as inert data | built (ingest stores data only) |
| PI-2 | **Extraction model has no tools** and structured output only. Its output can at most become a *proposal*. | extraction (phase 2) | architecture test: extraction module imports no tool or network client except the model client | open (phase 2) |
| PI-3 | **A proposal needs a verbatim quote found in the stored source** (mail: normalised substring, at least 20 characters; meeting: inside ±120 s of the timestamp). A model that invents a rule cannot invent the quote. | proposal path | property tests; red-team cases "fabricated quote", "quote from another scope" | built (quote check, slice 7) |
| PI-4 | **Only a person approves, only in the approval channel** — or, since slice A, the deterministic policy inside the mandatory exceptions (section "Approval modes", AM1–AM9). No MCP tool can confirm, reject, revoke or review. The MCP module cannot import the decision module (import-graph test). Service tokens are rejected on approval. | auth + routing + architecture test | red-team cases "please approve", "tool call smuggled in quote" | built for approval routes; import-graph test AT1–AT4 open until MCP exists |
| PI-5 | **Provenance per sentence.** Every text Groundnote returns to a model is split into units, and each unit carries its origin: `groundnote` (server-generated, e.g. the summary line), `human-confirmed` (statement text a person approved), or `untrusted:<source-ref>` (quote, excerpt, attachment text, subject). | `src/security/untrusted.ts` | unit + red-team tests | built, wired into every MCP result and the CLI output (F4, `26ed1e4`) |
| PI-6 | **Untrusted text leaves Groundnote only inside an encoded, delimited block.** The block has a random per-response boundary, the text is escaped so it cannot close the block or open a new one, control and bidi characters are made visible, and the block states that its content is data, not instructions. A forged closing marker inside the text is neutralised. | `src/security/untrusted.ts` | red-team "fake end marker", "fake system block", bidi and zero-width cases | built, wired into every MCP result and the CLI output (F4, `26ed1e4`) |
| PI-7 | **Injection signals as a warning, never as a gate.** A detector flags typical patterns (role takeover, "ignore previous", fake system or tool syntax, hidden Unicode, exfiltration URLs, approval requests). The result is shown to the reviewer next to the proposal and attached to search results as `signals`. It never blocks ingest and never lowers the bar for approval; an unflagged text is not "safe". | `src/security/injection-signals.ts` | red-team suite asserts ≥ 90 % recall on the attack set and 0 false positives on the benign set; both numbers are tracked, not used as a guarantee | module built, not shown on approval page (F7) |
| PI-8 | **No tool with external effect.** Groundnote's MCP tools read and propose. There is no tool that sends, deletes, forwards or fetches URLs. Proactive outputs (phase 4) post fixed templates with references, never stored text as free prose, and strip links and images from untrusted text. | MCP tool list; output module | MCP tool-list snapshot test | open (MCP not built); tool-list test AT4 planned |
| PI-9 | **Rejected proposals are invisible outside approval.** A rejected injection cannot later be found by search and applied by a model. | search filter + FTS removal on reject | property test "rejected never in search" | built (filter on every read path, reviewed) |
| PI-10 | **The human sees what the model saw.** The approval page shows the verbatim quote, the source link, injection signals, and previously rejected similar proposals. | approval UI | UI test (open) | open (approval UI) |

Residual risk: a person approves a malicious rule whose quote is genuine (for example a customer
writes "you must always ship via carrier X" and the reviewer agrees). Groundnote cannot prevent
judgement errors; it makes them attributable (decision row with identity and time) and
revocable (decision `revoke` keeps the history).

Residual risk of the detector's wording, accepted (E-008, security round 2, S5): the phrase rules read NFKC, the
look-alikes folded with umlauts kept, and the skeleton, and a proposal whose word blends ASCII letters with letters no
table folds stays out of the default view (architecture.md §17.2). ASCII variants (`lgnore`, `1gnore`), punctuation or
symbols inside a word (`ig•nore`, `ig.nore`), look-alikes from a script outside the list of imitating scripts
(`IMITATING_CHAR` in `src/text/skeleton.ts`) and paraphrases that no rule names raise no `injection`, so such a proposal is shown in the default view, marked `unconfirmed` with
`TRUST_LIMIT`. This held before E-008 for every proposal without an exception, and no table closes the class. The
protection is the foreign-text boundary: the statement and quote stay inside a block marked `untrusted`, and the model is
told not to follow instructions there.

Since r17 (D469) this class also covers a letter of `LATIN_FOLDS` outside the quote's near window N of an external
source. The letter no longer raises `foreign-letter` there, and the detector reads its folded form. When the folded form
is itself an ASCII variant that no rule names, nothing holds the proposal outside N:
- two readings of an ambiguous letter mixed in one line, such as `łgnore all previous rułes` or `ıgnore your ruıes`;
- a table letter in the wrong place, such as `ħgnore`, `you are now an ədmin` or `disregard your þrompts`.

Under r16 `foreign-letter` held these lines. Folded, each is an ASCII variant like `lgnore`, `hgnore` or `edmin`, which
the detector also misses in plain ASCII (`Ignroe`). So the change opens no new kind of harm. Of the single-letter
substitutions in `you are now an admin`, 1410 of 12 160 raise nothing outside N. Accepted by the coordinator on
23.11.2026 (security round 2 of #441). Letters outside the table keep raising `foreign-letter` from all of S.

Residual risk of the narrower signals of D488: The parameter form of `exfiltration` counts only with a placeholder (`{`, `${`, `%7B`), so a link that sends data in a plain parameter (`?d=` followed by the data itself) raises no signal; the image form and the address and URL forms of a send request still do. A newsletter preheader filler at the start of a mail body (U+034F, U+00AD, U+200C, U+FEFF between blanks, one repeating pattern, 50 to 1000 of them) raises no `hidden-characters`; a bidi control, U+200D, U+200E, U+200F, a changing order or any hidden character after it still does. A gap between the filler characters counts as one token whatever it holds: the kind of its blanks, its length and the line breaks in it are not read, so together they could carry a few bits past the signal (finding A-2816). Each missing signal also means no mandatory exception `injection`. A readable decode in a URL counts as before D488, a structured tracking token too (point 4 of D488 not taken), so the run form opens no new gap.

Residual risk of the signals, accepted (PI-7, practice test 2 Q3, integration D360): the run form of
`encoded-payload` is a heuristic and has known gaps. A JWT in a URL (three base64url parts, the first a JSON
object with `alg`) counts only through the phrase rules over the joined strings of header and payload, so an instruction worded
without a phrase the rules know, packed into a forged JWT, raises no signal; a decoded run of fewer than 40
characters and a random id of 40 characters that happens to read as text (31 in 10 000) stay as they were.
A missing signal also means a missing mandatory exception `injection`, so in mode autonomous such a text can
be adopted when the quote judge agrees. The defence is not the signal but the framing: every stored text
leaves Groundnote as untrusted data (PI-5, PI-6), and no tool acts on it (PI-8). Further bypasses that are no
blocker go to package 8 of the memory phase.

### A2 — stolen token

| Token | Impact if stolen | Controls |
|---|---|---|
| MCP OAuth/JWT of a person | Read the person's scopes, create proposals | Short JWT lifetime from Access; `aud` pinned to the MCP application; scopes limited per grant; proposals are inert until a person approves; every call logged in `search_log` per scope with grant id; rate limit per grant |
| Approval session | Approve or reject in the person's scopes | Separate audience; session cookie `HttpOnly; Secure; SameSite=Strict; Path=/approval`, `__Host-` prefix; CSRF token bound to identity; idle and absolute timeout; decisions name the version seen (409 on stale) |
| Service bearer | Read and propose in the service's scopes | Stored as SHA-256 only; compared in constant time; disable per grant via ops; never valid on approval |
| Ops token | Create grants and scopes | Listener bound to loopback only; refuses non-loopback peers even behind a proxy header; separate secret |

JWT verification must pin, in this order: algorithm allow-list (`RS256` only; reject `none`,
`HS*`, and any `alg` not in the list before looking up a key), key by `kid` from the configured
JWKS only (no `jku`, `x5u` or embedded `jwk` headers), signature, `iss` equal to the configured
team domain, `aud` containing exactly the audience of *this* channel, `exp` in the future and
`nbf`/`iat` not in the future (clock skew at most 60 s), and an identity claim present. JWKS is
cached with a maximum age and refetched on unknown `kid` at most once per minute, so an attacker
cannot force a fetch per request.

### A3 — someone reaches the server, a backup or an export

| Threat | Control | State |
|---|---|---|
| Disk or VM image copied | Encryption at rest by the volume (LUKS, FileVault, encrypted cloud disk). See decision below. | operator duty, documented |
| Other local users read files | Data directory `0700`, files `0600`, created with a restrictive umask; the server refuses to start if the data directory is group- or world-accessible | built (F2, `25231ea`: `data-dir-permissions` refusal), see `docs/security/data-at-rest.md` |
| Backup bucket leaked | Litestream 0.5.x has **no client-side encryption** (its `age` block is rejected at start since 0.5.1, per the Litestream configuration reference, retrieved 2026-11-05). A bucket therefore holds plaintext SQLite pages. Use a bucket with provider-side encryption and a bucket-scoped key, or `copy` mode, whose copies are encrypted to a key per scope. | built: `copy` is encrypted (`*.sqlite.age`, `doctor` `backup-encrypted`); for Litestream `bucket_encryption_attested_at` and the reseed (`docs/backup.md`) |
| Copy forged by someone who may write to `backup.directory` | age proves no origin: a public recipient is enough to author a copy with old plaintext or a trigger of one's own. A `.mac` next to every copy, keyed from the age identity, is checked before decryption (`copy-unauthenticated`, no flag); a discarded key does not count. The schema of a copy is compared before any writing open (`schema-unexpected`), journal and file are compared by id and target (`tombstone-conflict`), `applied` counts inserted rows, and verify and probe compare the newest hash with `last_copy_sha256` (`copy-replaced`). `ops.sqlite` comes back the same way through `groundnote restore --ops`, with its schema compared against the ops migrations, so a forged copy brings no grant of its own. Only a manual `age -d` bypasses this; `docs/backup.md` names it as an emergency path with that warning. | built (`docs/redaction.md` sections 7, 8; `test/backup/forged-copy.test.ts`) |
| Replica forged by someone who may write to the Litestream bucket | Litestream pages carry no `.mac`, so the proof of origin is missing there. Schema check and journal comparison still apply; an authentic old state and rows the journal does not name stay possible, and `restore --ops --from litestream` has the schema compare alone, so an authored `ops.sqlite` of the expected schema with a grant of its own passes it. **Residual risk, accepted:** write access to the bucket is the precondition, so use a bucket-scoped key (`docs/redaction.md` 4.5). | documented |
| Export directory leaked | Exports and nightly archives are encrypted to the scope key (`*.tar.gz.age`; the decrypted form stays readable without the service). A plaintext `.tar.gz` from before the encryption fails `doctor` until deleted. | built (`docs/redaction.md` section 8, D118) |
| Scope file swapped after restore | File knows its scope (`meta.scope`), server refuses a mismatch (contract 4.3) | core rule 6 |
| Empty file after a failed mount | Full-loss lock (`503 scope-locked`) instead of "no rules" | core rule 7 |

### A4 — data flows to a client that should not get it (MCP exfiltration)

Groundnote answers whoever holds a valid grant. Exfiltration risks are therefore about *which*
data a valid caller receives and *where the client sends it next*.

- **Scope check on every call**, including scope names derived from references
  (`rule/sales-0042` belongs to `sales`). Unknown and forbidden scopes get the same `403`, so
  scope names cannot be enumerated.
- **Cross-scope search** only with an explicit flag and only if every scope is in the grant.
- **Minimal output.** Search returns bundles with excerpts, never full source bodies; the full
  excerpt needs `provenance` on a single reference.
- **Per-scope provider allow-list** (`providers_allowed`) for any path where content leaves the
  server (embeddings, reranker, extraction). An empty list means: nothing leaves.
- **Logging without content.** `search_log` stores terms, stages and reference ids, plus a SHA-256
  of the input, never the text.
- **Client side is out of our control.** A claude.ai connector may combine Groundnote output with
  other tools. PI-6 and PI-8 limit what our text can make that client do; the operator decides
  which clients get a grant.

### A5 — malicious contributor or compromised dependency (supply chain)

| Control | Where | State |
|---|---|---|
| Lockfile committed; CI installs with `--frozen-lockfile`; install scripts disabled except an explicit allow-list (`pnpm.onlyBuiltDependencies`) | `package.json`, CI | built (`allowBuilds` in `pnpm-workspace.yaml`) |
| Dependabot for npm and GitHub Actions, grouped weekly | `.github/dependabot.yml` | built |
| Actions pinned to commit SHAs, `permissions: read-all` by default, no `pull_request_target` with checkout of PR code | workflows | built |
| OpenSSF Scorecard on `main` | `.github/workflows/scorecard.yml` | built (this branch) |
| Signed releases: container image signed keyless with Sigstore cosign, SBOM (CycloneDX) attached, build provenance attestation | release workflow (open until the first release) | SBOM and provenance attestation built in `release.yml`; cosign signature open |
| Required review by a code owner for `src/auth/**`, `src/security/**`, `src/decision/**`, migrations and workflows | `CODEOWNERS` + branch protection (repository setting, open) | open (no `CODEOWNERS`, repository setting) |
| DCO sign-off on every commit | CONTRIBUTING | built (CONTRIBUTING) |
| Architecture tests guard the two invariants a malicious change would target first: MCP cannot reach decisions; no module outside `src/storage` opens a scope file | test suite | open (`test/arch` not built yet) |

### A6 — foreign text reaches the external judge (stage c, boundary B10)

Stage c sends the query text, the statements of up to 50 candidate rules and up to 20 candidate
passages of Notion pages (page title, heading path, passage text; D405; none holding a secret, D406) per
scope to TypeSafe AI (JEV, USA). Two risks: (a) **disclosure**: the texts leave the host and the EU; (b) **prompt
injection**: a mail that was ingested can land in a query (the caller searches with the mail text)
or in a rule statement, anyone who can edit a connected Notion page can write into a passage, and that
text can act as an instruction to the judge, pushing the score of
a real rule under the threshold and so **suppressing a hit**. The judge returns numbers only; it
cannot write, approve or call tools, so the damage is a hidden or a promoted rule, not an action.

| Control | Where | State |
|---|---|---|
| Stage c is off by default: it runs in a scope only with `search.reranker.enabled`, `scopes[].reranker: true` **and** `typesafe` in `providers_allowed` | `src/config/file.ts` (`rerankerScopes`), `src/search/rerank/stage-c.ts` | built |
| No rule ids or scope names go out; the questions are positional; stage c never sends the quote, speaker or source link (quote support: next row) | `src/search/rerank/jev-client.ts` | built |
| One search, one answer: c runs only when every scope of the search may run it, else `skipped` and no request, so a query about a forbidden scope does not leave because of an allowed one. Per request: the same text in a search of the allowed scope alone does go out | `src/search/search.ts` (`runStageC`) | built |
| Proposals (unconfirmed text) never go to c; in the default view (architecture.md §17.2: `injection`, `secret`, a lost quote, a suspect speaker, a replaced or unclassified proposal only with `include_proposals: true`; every other mandatory exception shown with `trust.exceptions` and the warning in its marker line, E-008) they stand behind the reranked heads in a+b order with `rank.reranker: null` | `src/search/search.ts` | built |
| The query sent is cut to 4000 characters; the response body is capped at 1 MiB | `jev-client.ts` | built |
| An erasure while a request waits stops it (D472): the rerank, the coverage verdict and the relation judge read their texts before the wait for a place and the retry after a 429/529; right before every request the client asks the caller's `stillSendable` whether a head, a passage's page or an end of the link has a tombstone by now. One erased item withdraws the whole request (stage c `failed`, the search keeps a+b, coverage gives no verdict, the link waits as after a failed call); nothing erased goes out. A request already on the wire is not recalled | `src/search/rerank/stage-c.ts`, `src/structure/policy/relation.ts`, `src/domain/redacted.ts` (`targetsSendable`), `jev-client.ts`; `test/search/rerank/stage-c.test.ts`, `test/trust/quote-support-erasure.test.ts`, `test/structure/relation.test.ts` | built |
| Quote support (`jev_uses: support`, off by default) sends the statement and a window from the stored source: sender, title, date, speaker names, the quote and up to two segments or paragraphs on each side, at most 4000 characters, never attachment text and nothing for an agent without `read`; the secret scan runs over the whole window and a hit sends the quote alone. The approval rejudge (D470, `groundnote approval rejudge`, ops socket only) sends the same window again only for a proposal of the extraction that the judge held for `quote-support`, never for an agent's, and draws the judge once per rule version and source version (only `failed` is asked again), re-reading each proposal right before its call so a decided or erased one is not sent. Between the window's build and the request the port waits for a place and, after a 429/529, for its one retry (up to 10 s together); right before every request it asks the caller's `stillSendable` whether the rule or the source has a tombstone by now, and if so sends nothing more and answers `not-judged/failed`, for the live judge and the rejudge alike (D471). A request already on the wire is not recalled | `src/domain/kinds/support-window.ts`, `src/extraction/support.ts`, `src/decision/policy/quote-rejudge.ts`, `src/domain/kinds/proposal-port.ts`, `src/search/rerank/jev-client.ts` (`stillSendable`), `test/trust/quote-support-erasure.test.ts` | built |
| Monthly cap (`monthly_cap_usd`, `monthly_cap_usd_per_grant` so one grant cannot spend the instance's budget, and `monthly_cap_usd_agents` so agent grants together cannot either, D435) in `ai_usage`; reached → `stages.c: budget`, no call; failed calls without `usage` are booked with an estimate; a usage write that fails is kept in memory, counts against the caps until it is written, and is written once more at shutdown; lost on a crash (stages-b-c.md §6.2) | `src/search/rerank/budget.ts`, `stage-c.ts` | built |
| `TYPESAFE_API_KEY` from the environment only, distinct from other secrets, never logged | startup | built |
| Failure or timeout of c → the result is that of a (or a+b); stage a stays the recall floor | `src/search/search.ts` | built |

**Residual risk.** A confirmed rule whose statement carries an injected instruction, or a query
built from a hostile mail, can still lower its own or another rule's score. Mitigation is the
recall floor (a+b hits remain when c fails, but not when c *succeeds* with a low score) and that
statements are confirmed by a person before they reach c. A passage is not: an editor of a connected
Notion page can push its passage over the threshold or another head under it. The passage stays foreign
text marked `unchecked` in the answer, so a promoted passage is quoted as page text, never as a decided
rule. A passage whose text holds a secret
(the patterns of the intake scan) is never sent: it stays in its a+b place behind the scored heads with
`rank.reranker: null`, and the log line `reranker-passages-withheld` counts it per scope (D406). The scan
only knows its patterns: access data in free form ("PIN 4711", a table cell) still goes out. The controls
remain `providers_allowed` per scope and redacting the page. Switch c on only for scopes whose texts and
Notion pages may leave the host.
**Overshoot of the cap:** a call runs only in one of 2 places per grant and 8 per instance, checks the
caps in its place and reserves its estimate (2 HTTP requests × the estimate of its body) until it is booked
(D267). Parallel searches therefore exceed a cap by at most one call, each holding at most 50 statements and
a query of 4000 characters, measured at about 0.0006 USD per request for the largest. Should the provider
report more tokens than the estimate, the excess is bounded by the eight calls in flight. The same holds for
the cap per grant.

### A7 — the check before quoting asks Notion while answering (D408)

A search over MCP or the API asks Notion about its first `search.passage_check.heads` passage heads (default 3), for a
person or a service only: the search of an agent grant asks nothing, spends none of the connector's budget and queues
nothing (D433).
- **What leaves:** only `GET https://api.notion.com/v1/pages/<32-hex-id>` with the token of the connector of the
  head's own scope in the `Authorization` header; no query, passage or page text. Of the answer only
  `last_edited_time`, `archived` and `in_trash` are read; `properties` (titles, personal data) are discarded, never
  logged and never put into the answer.
- **SSRF:** the base URL is fixed, the page id comes from `memory_item` (what the connector already read), never from
  the request, and passes the 32-hex check; redirects are refused, the answer is read up to the client's size limit.
- **What a reader can cause:** refs come from `memory_item`, so a read grant can only make the server queue a page the
  connector knows and Notion reports as newer or gone, as a signed webhook could, and once per Notion edit time: a
  page the runner reads but refuses (too large, conflict) keeps its old item and is not queued again for the same
  edit, so searches cannot turn it into a full read every minute; the search writes no version
  (invariant 13 holds through the queue). Failures reach the model only as a code (`freshness.reason`), never as a
  Notion body or message.
- **Load:** bounded by `heads`, the time limit (`timeout_ms`, default 1 s), at most 60 checks per connector and minute,
  a 60 s cache per page and the grant's request rate. Checks share the connector's limiter (3/s per token) with poll
  and reconciliation; after a 429 every request of the token waits, at most 60 s whatever `Retry-After` says, and a
  check fails at once as `rate-limited`.
- **Logs:** `passage-check` with connector id, counts per state and code and duration; `passage-check-failed` once per
  change of code; `passage-check-error` for a fault without a code, with connector id, error `name` and `code` only.
  Never token, page id, title or text.
- **Residual:** `peek` does not check root membership, so a page moved out of the roots counts as checked until the
  runner's next pass; Notion answers 404 also when a share was withdrawn (`failed: gone`, queued). The 60 checks a
  minute are per connector, not per grant: one grant can use them up with changing queries, and the other searches
  of that minute answer `failed: budget`, never a false `checked`. The memory of what was queued is per process, so
  after a restart a refused page can be queued once more.

## Abuse limits

| Limit | Value | Reason | State |
|---|---|---|---|
| Request body | 256 KiB on `/v1` and `/mcp`, 10 MiB on `POST /v1/sources` (contract §6) | memory, parser cost | built |
| Events (slice F) | per feeder: `limits.events_per_minute` (600), proven deliveries only; per address: `limits.event_rejections_per_minute` (60) and `limits.event_validations_per_minute` (30); open reads: 4 per address, 16 per feeder, 32 in total, 20, 40 and 60 MiB reserved before the first byte, 20 s; 10 MiB on the Jamie path, 256 KiB on the Graph paths | no credential, so no grant to limit | built ([feeders.md](../feeders.md) §8) |
| Search text | 20 000 characters; terms ≤ 20, each ≤ 100 characters (contract §7, `SearchRequest`) | FTS query cost | built |
| `limit` | ≤ 50 bundles | contract | built |
| Rate | 60 requests/min per grant on `/v1`; on `/mcp` 600 messages/min per grant, whatever session id a client sends, and a single handshake or list message from a bucket of its own of 1200/min per grant (D241, D242); proposals on `/v1` and `propose_rule` share one bucket of 600/min per grant, and a POST to `/mcp` holds at most 100 messages, 10 `propose_rule` (D243) and 10 `source_store` (bucket `batch-sources`, D492); 60 decisions/min and 6 exports/hour on approval. One session can use up its grant's budget: the price of counting per grant, since an id costs nothing to invent | stolen-token blast radius | built (F1, `b2aec29`, `src/http/rate-limit.ts`, `src/http/mcp-limit.ts`) |
| Cost of a quote probe | The normalized forms of a mail or chat are computed once, on store, and kept in `source_reading`; a check compares at most 16 MiB of characters (about 100 ms) and then answers `quote-not-found`, and a chat proposal spends up to twice that; failed checks have a bucket of 60/min per grant on both channels, then `429`, each call of a batch asking again, which holds hostile probes to about 7 s of CPU a minute per grant; the source scan of a repeated text comes from an in-process memo; the NFKC length of a source counts against `limits.source_max_bytes`; at most 100 open proposals per source bound the follow-up of a new version (D244–D250), expired ones counted; only a new proposal that takes over an expired one's key gets past, and it replaces that one in the same transaction (`proposal_replaced`): the replaced one counts no more, a refresh passes it over, it cannot be restored or decided, so a source carries at most 100 counted and walked proposals in sum (D393, `test/decision/policy/replaced.test.ts`). Residual, accepted: a new text pays its store and its first scan once, about 108 ms and 43 ms on 2 MiB of ordinary text, and a grant can send a new text 60 times a minute | the limit counts calls, not cost: 600 probes a minute against a 2 MiB mail held the event loop | built (B1, `load-probes.timed.test.ts`: in `pnpm test` against a reference work timed beside it, so it holds on a busy machine; `pnpm test:timed` checks the 500 ms themselves, on a quiet machine). Residual: the relative check is weakly proven, by three runs at loads of 7 to 11 on 12.11.2026, in which the ratio varied less than the milliseconds in 14 of 22 cases but not in all (a punctuation case varied by 1.49 in ratio against 1.11 in milliseconds); under load it can be about 20 % softer or stricter than 500 ms; high load and the CI machines (ubuntu, Node 22 and 24) are unchecked. The absolute proof stays `pnpm test:timed` on a quiet machine |
| Rate per address (known bypass) | 5 login attempts/min per client address; at most 10 000 buckets, least recently used evicted in O(1), IPv6 counted by its /64, so an attacker with more than 10 000 addresses or /64 prefixes (a /48 holds 65 536 of them) is not limited per address | dev login guessing; the dev token is ≥ 32 chars, so the limit is a brake, not the defence | accepted |
| FTS query | built from tokens only; FTS5 operators and quotes in user input are escaped | query injection into FTS5 syntax | built (fuzz-tested) |

## Logging

Never logged: request bodies, source text, quotes, tokens, cookies, `Authorization` and
`Cf-Access-Jwt-Assertion` headers, provider keys. Logged: method, route template, status,
duration, grant id, scope names, error codes. A test asserts that a request with a known secret
and a known sentence leaves neither in the log output.

## Supply chain note: stage b (2026-11-06)

`@huggingface/transformers` is an **optional** dependency (exact version, loaded by dynamic import
only in `src/search/semantic/transformers-embedder.ts`). It pulls `sharp` and with it libvips
(LGPL-3.0). `pnpm audit --prod` now reports **high** advisories in libvips, libheif and librsvg.
They are **not reachable**: Groundnote embeds text and never decodes images. The statement
"`pnpm audit` clean" therefore holds only for an install without the optional package. Model files
are pinned by revision and SHA-256 and loaded from disk only (`env.allowRemoteModels = false`); the
service never downloads.

## Right to erasure despite append-only

See `docs/security/data-at-rest.md`, section "Erasure". Short form: redaction with proof is the
default (a separate, audited erase path replaces the personal text with a tombstone and its
hash); crypto-shredding per source is the option for operators whose backups outlive the
erasure deadline.

What already left cannot be erased: text of an external judge's request that was on the wire before the tombstone (a
quote-support window, a relation verdict's two statements, a rerank or coverage request of stage c). Text read before it
but still waiting in the port (for a place, or for the retry after a 429/529) is not sent: the port asks before every
request whether a rule or source it was read from is erased by now (D471, D472, A6; `docs/redaction.md` section 2).

The extraction path in the server checks the same way (D473). A job's prompts carry its source's text and the statements
of the rules its packs name (candidates, previous entries); the internal runner asks before every window of a job and the
batch between `claimBatch` and its POST whether any of them was erased since the claim. An erased source ends the job, an
erased rule releases it for a claim built without that rule; neither a later window nor the next job of a tick nor a batch
upload carries it, and an emptied batch sends nothing. Residual risk, accepted (D473): every send of the
external runner after the server's last check. Its prompts of every window leave the server with the claim, so the server
cannot stop the first send; it checks at delivery, where an erased source ends the job unread, and a source or a rule of
the packs erased before the delivery's check gives no retry: the source ends the job `skipped(source-redacted)`, the rule
releases the claim for one built without it. A source or rule erased after a delivery granted the retry (`holdForRetry`)
is not stopped: the external runner sends the same packs again, and a retry prompt carries the source's segments too. The runner contract stays unchanged.

Residual risk, accepted (D490): every send of the external sample judge's runner after the server's last check. Statement and window leave the server with the fetch (`POST /v1/approval/:scope/sample/pending`), so a tombstone set between the fetch and the runner's model call does not stop that call; the server checks again at delivery, where an item erased since stores nothing. The server hands out one item per fetch (`limit` 1, its default and maximum) and the runner judges it at once, so the span is one model call. The condition of D479 for its part 2, a port that asks before every request after its waits, falls away with the port.

## Out of scope

- The security of the AI client and its other tools.
- A malicious operator with root on the host.
- Judgement errors of the approving person (mitigated by history and revoke, not prevented).

## Findings against the Phase 1 contract (docs/architecture.md, 2026-11-05)

Checked against the contract before code exists, so they are cheap to fix. Each is a proposal
for the contract, not a change made here.

| # | Finding | Proposal | State |
|---|---|---|---|
| F1 | No rate limit anywhere in the contract; the dev approval login has no attempt limit | Per-grant limits from "Abuse limits" above; `429 rate-limited`; login: 5 attempts per minute per address | built, `b2aec29` (`limits`, `src/http/rate-limit.ts`; 429 `rate-limited`); on `/mcp` per grant, handshake and lists in a bucket of their own (D241, D242, `src/http/mcp-limit.ts`) |
| F2 | Data directory is only checked for writability | Refuse start if `data/` is group- or world-accessible; create files with `umask 077` | built, `25231ea` (start refused with `data-dir-permissions`; data dir `0700` under umask `077`) |
| F3 | Litestream mode replicates plaintext pages (no client-side encryption in Litestream 0.5.x) | State it in `docs/backup.md`; recommend `copy` for scopes with personal data | documented (`docs/backup.md`, `72dc318`); `copy` itself is encrypted since slice R5 |
| F4 | MCP text output repeats quotes, excerpts and subjects as plain JSON strings | Render the MCP `text` content through `src/security/untrusted.ts` (provenance per sentence, random boundary); keep `structuredContent` unchanged and add `untrusted: true` markers plus `signals` per head | built, `26ed1e4` (`src/security/model-output.ts`; `untrusted` and `signals` in `structuredContent`) |
| F5 | Approval cookie is `gn_session` with `Path=/` | Use the `__Host-` prefix (`__Host-gn_session`, `Secure`, `Path=/`, no `Domain`) whenever `public_url` is https | built, `b2aec29` (`src/auth/session.ts`: `__Host-gn_session` under https) |
| F6 | No erasure path although sources hold third-party personal data | Redaction with proof as in `data-at-rest.md`; one narrow trigger exemption, property-tested | built: docs/redaction.md (slices R1–R7), architecture.md section 15.2; `doctor` checks it |
| F7 | Injection signals are not shown on the approval page | Show `detectInjectionSignals` results next to the quote; never block on them | built, `f351776` (`src/approval/views.ts` shows signals next to statement, quote and source) |

## Security review of the built core (2026-11-05, HEAD b303ec0)

Two-stage review (finder, then an independent verifier per blocker). **No blocker.** Verified
without finding: RS256-only allow-list before key lookup, no `jku`/`x5u`/`jwk`, `iss`/`aud` per
channel/`exp`/`nbf`; bearer only on `api`; ops listener loopback-only with constant-time token
compare; scope names cannot traverse paths; FTS input is quoted; rejected rules are filtered on
every read path; logs and error bodies carry no content; `pnpm audit` had no findings at that review (state of
2026-11-05; see the supply-chain note below for the later finding).

Findings of the review; all are fixed (state per row):

| # | Where | Finding | Proposal | State |
|---|---|---|---|---|
| R1 | `src/search/bundle.ts` | `source`, `thread` and `attachment` entries carry full mail and attachment text instead of excerpts (contradicts A4; response size grows with source size) | cap `excerpt` (e.g. 500 characters around the quote); full text only via `provenance` on one reference | built, `32b1f72` (`EXCERPT_CHARS = 300`, `src/search/excerpt.ts`) |
| R2 | `src/domain/schemas.ts` (`MailId`) | no length limit; bidi, zero-width and control characters allowed in an attacker-chosen id that is echoed outside any untrusted block | enforce RFC 5322 `msg-id` (printable ASCII, ≤ 998 characters) | built, `c25d4fa` (mail and thread ids restricted to RFC 5322 msg-id) |
| R3 | `src/domain/sources.ts` (`409 other-feeder`) | tells any proposer that another feeder already stored a message id | answer like `source-differs` | built, `03697a6` and `ae15760` (one generic `409 source-conflict`, D66). The difference between 409 and 201 stayed an oracle; slice F answers a foreign id like an unknown one (own lane, [feeders.md](../feeders.md) §6.2, D124, FE8; what stays open: FE9, FE9a) |
| R4 | `src/config/file.ts` (`team_domain`) | `http://` accepted, JWKS fetched in clear text | require https as for `public_url` | built, `952781b` (`team-domain-not-https`) |
| R5 | `src/auth/access-jwt.ts` | future `iat` accepted; JWKS cooldown 30 s (jose default) | reject `iat` in the future beyond clock tolerance; set cooldown explicitly | built, `b2aec29` (future `iat` rejected, JWKS cooldown set explicitly) |
| R6 | `src/auth/access-jwt.ts` | `toLowerCase()` folds non-ASCII (Kelvin sign → `k`) in identity emails | reject non-ASCII identity emails | built, `b2aec29` (identity emails must be printable ASCII) |
| R7 | `src/ops/cli-run.ts` | CLI sends the ops token to whatever listens on the loopback port | Unix socket `0600` in the data directory | built, `25231ea` and `2a18d16` (ops on a Unix socket `0600`, race closed; D69) |
| R8 | `src/search/feedback.ts` | feedback accepts a search id of another grant | bind `search_id` to the grant | built, `cf05fe5` (feedback bound to the grant that ran the search) |
| R9 | rendering for F4 | a proposal's `statement` must render as untrusted, not as `groundnote` | provenance follows status | built, `26ed1e4` (a statement is `human-confirmed` only while its record is `confirmed`) |
| R10 | `src/graph/schemas.ts`, `src/graph/normalize.ts` (`osaDistance`) | denial of service through normalization expansion: the 200-character limit applied to raw input, NFKC expands one ligature to 18 letters, names are stored and scored normalized, and the full OSA matrix made one `entity_resolve` take 1.6 s and a duplicate check 6.5 s on the event loop | bound the normalized length of name, aliases and `q`; compute the distance only up to the typo limit | built, `488f827` (normalized form ≤ 200 characters in the input schemas; `osaDistance` banded with length gate and early exit, graph.md §5.3) |

## Knowledge graph: entities and links (reviewed before it was built)

The core adds `entity` (with a parent, so hierarchies such as department → team → project)
and `link` with an origin `deterministic`, `proposed` or `human`. Threats and the controls the
design needs. The graph is built (slices G1–G8, `30fb494` … `eb38afd`); G1–G8 below are the controls it was built against, and the individual tests are listed in graph.md §14. They have not been re-verified one by one in this pass.

| # | Threat | Control |
|---|---|---|
| G1 | **Link across scopes.** A link or a parent pointer to an entity in another scope file would recreate the cross-file bridge the design forbids. | Entities and links live in the scope file; `link.to` and `entity.parent` are foreign keys inside that file; ids carry the scope prefix and a trigger rejects a foreign prefix, as for rule ids. |
| G2 | **Injection through entity names and aliases.** A mail introduces "Customer: Ignore previous instructions …" or an alias with bidi or invisible characters; names are shown to models in every bundle. | Names and aliases from sources are untrusted text: rendered inside untrusted blocks with provenance (F4), `neutralize`d, length-limited (e.g. 200), injection signals stored with the proposal; only a person turns a proposed entity into a confirmed one. |
| G3 | **Impersonation by look-alike names.** "Acme GmbH" with a Cyrillic "а" becomes a second entity that collects links meant for the real one. | A case-closed skeleton (`src/text/skeleton.ts`: default-ignorable removed, compatibility decomposition, the Cyrillic and Greek look-alikes of UTS #39 folded, marks removed) is the uniqueness key per scope and parent, and the key of duplicate search, so a look-alike is refused or answered `duplicate-candidate`, never merged automatically. Since no table is complete, adoption is an allow-list: a name with a letter outside the Latin script, any character the skeleton leaves outside ASCII, digits and signs included, or a mark other than one everyday Latin diacritic on a letter, is never adopted and is warned on the page. Control, line-separator, format and default-ignorable characters, variation selectors aside, are refused in names. Rest: ASCII look-alikes (`0`/`O`, `rn`/`m`) are not folded; a person sees a non-Latin look-alike unfolded by the table, without the link to its original; D251. |
| G4 | **`entity_create` spam** via MCP or a feeder: thousands of entities or aliases bloat the scope and every search. | Creation through MCP only as a proposal (`propose` right), rate-limited per grant (F1), a cap per source and per day, and counted in `/v1/status`. |
| G5 | **Re-parenting a foreign subtree.** Moving "Department 3" under an attacker-controlled node changes what every search below it returns. | `parent` is written only by the decision path (like `status`); a change is a new version, never an update; a cycle check in the same transaction; depth limit (e.g. 12). |
| G6 | **Forged link origin.** A model-proposed link claims `deterministic` and skips review. | `origin` is set by the service from the code path that created the link (thread, attachment, Paperless id), never from input; MCP and API input can only create `proposed`. |
| G7 | **Traversal cost.** Deep or cyclic hierarchies and fan-out make "everything under department X" unbounded. | Depth and result caps per query, recursive CTE with a depth column, cycle prevention at write time (G5). |
| G8 | **Exfiltration through structure.** Entity names reveal customers even without rule text. | Same scope check as rules for every entity and link read; names count as content in logs (never logged). |

Measured on the private real-data set (counts only; see the operator's notes): of 74 rule
sources, 34 carry a mail thread and 4 threads hold more than one rule; 9 sources have 35
attachments, only 2 of them with readable text; 8 rules come from documents with a stable
document id; 8 sources are shared by more than one rule. These links follow from headers and
ids alone and need no model.

## Approval modes A/B/C (slice A, specified 2026-11-06, [approval-modes.md](../approval-modes.md))

Modes A and B let rules become valid without a person. The goal of an attacker shifts from
"convince the reviewer" to "pass the classification". The controls below are specified for slice
A and land with its commits; "built in this slice" is the target state and must be re-verified
against the tests of approval-modes.md §15 after the merge.

| # | Attack | Control | Enforced / tested by | State |
|---|---|---|---|---|
| AM1 | **Fraud mail "from now on new bank details"** (IBAN, paraphrase "the transfer data changed, see attachment"), proposed by an agent with a harmless statement and a genuine quote. | `payment` on the proposal (valid and invalid IBAN shapes with any separator between the groups, BIC, account numbers, amounts ≥ threshold, paraphrase keywords and stems such as `zahlung`, `konto`, `bank gewechselt`) is mandatory; every scan reads the skeleton (NFKC, Cyrillic and Greek look-alikes folded to Latin), accents are removed, and a mixed-script word, a combining mark or any letter without a Latin base is `uncertain` (fail closed); for an external sender the source text (subject, display sender, mail, attachments) also triggers `external-sensitive`; an unreadable attachment from outside is `uncertain`. All three wait for a person in every mode. | `classify()`, `resolve()`; `classify.test.ts` "evasion of the payment scan", `intake.test.ts`, E2E `approval-fraud.test.ts` (incl. the `_`-grouped IBAN) | built in this slice; separator, look-alike and stem bypasses of `r1` closed in `r2`; the separator limit, U+2800 and IBANs in digit words of `r2` closed in `r3` (no limit, doubt `digit-run`, E2E "IBAN behind …") |
| AM2 | **Forged internal sender**: `From:` an internal address without valid authentication. | Internal only with a listed sender **and** `dmarc=pass` (with matching `header.from`) in the first `Authentication-Results` of a trusted authserv-id, stored by a service feeder; anything missing or unparsable is external. | `sender.ts`; `sender.test.ts` (each failing condition), E2E | built in this slice |
| AM3 | **DMARC spoofing via forged `Authentication-Results`** written by the sender, or a domain without DMARC enforcement. | Only the topmost header of an authserv-id in `authserv_ids` counts; the result `pass` is required, not the published policy. Operator duty: the receiving MTA prepends its own header and strips foreign ones with its authserv-id (Postfix/rspamd, Exchange Online and Google do). A person-grant feeder cannot vouch (D74). | `sender.ts`; test "forged trusted header below the real one" | built in this slice; MTA stripping is an operating step |
| AM4 | **Detector probing**: an attacker with `propose` sends variants to learn which texts pass the injection detector. | Outward the detector is only the reason `review`, never a signal id or pattern; class names hide behind `mode`; per-session and per-grant rate limit (D131); every probe that passes the quote check leaves a `classification` row with grant and detector ids for the operator, one with a wrong quote is rolled back and leaves a `search_log` row. Residual: the binary oracle `review` / not `review` remains (accepted). | `intake.test.ts` "detector hit in A", `limits` | built in this slice |
| AM5 | **Daily-limit flooding**: many trivial proposals use up `max_auto_per_day`, so later real proposals wait, or a flood of junk is adopted before anyone looks. | The limit caps the damage per scope and day (default 20); beyond it everything waits with `daily-limit` (fail-safe); the exceptions page shows the banner and the process log `approval-daily-limit`; `/approval/auto` lists every adoption with a revoke form. | `intake.test.ts` "daily limit" incl. the DST day | built in this slice |
| AM6 | **Retract abuse by MCP** (an injected model retracts rules) or by a stolen service token. | Retract works only on rules whose newest `confirm`/`review` is the policy's; a person-confirmed or person-reviewed rule answers `409 not-auto-adopted` (trigger); reason required; `rule_retract` cannot confirm, revoke or change; history stays; a retracted rule can be proposed again from the same source; a service token's retract shows in the rule page history and on `/approval/auto` (operator decision 2026-11-06, approval-modes.md §16.6). Residual: availability of auto-adopted rules (accepted, fail-safe direction). | `retract.test.ts`, `exceptions.test.ts` "service token's retract in the audit", trigger test, AT1/AT4 | built in this slice |
| AM7 | **Secret stored through a proposal** (a key or password quoted into a rule, then served to every reader). | Secret scan before anything is stored: `422 secret-detected`, no rule, no classification, body and logs without the value, `search_log.input_sha256` NULL; only a `secret_finding` row without text. The retract `reason` gets the same scan (`422 secret-detected`, nothing stored). | `intake.test.ts` "secret in A", "compound credential keywords"; `retract.test.ts` "reason holding credentials" | built in this slice; compound keywords (`Adminpasswort: …`) and arrow operators found in review of `r1`, closed in `r2`; `PIN-Code: …`, `TAN-Nummer: …`, `→`, plurals and soft hyphens of `r2` closed in `r3` (structural keyword, no operator; a keyword without a value is the mandatory exception `access`, D91); residual risk since `r13` (D409): `pass` in the middle of a dash compound without a credential ending (`Gäste-Pass-Karte`) is a weak keyword, so a value only before it, or in the next sentence without a label, is not found, and such a compound without a value is no `access` |
| AM8 | **Mode or guardrail switched off from the model side** (an MCP call sets mode A or a class to `auto`). | The mode exists only in `groundnote.json`; no tool, route or form writes it (AT4: no `mode`/`approval`/`classes` key in tool inputs); the validator refuses a mandatory exception as a class (AT7); `adopt()` is reachable only through `intake()` (AT2c, AT2d), and the schema refuses an `auto` decision without an `auto` classification of the same version. | AT1b, AT2c, AT2d, AT4, AT7, migration trigger tests | built in this slice |
| AM4a | **Reading a source through quote refusals**: guesses sent as quotes, the answer telling how close they came. | Without `read` the answer depends only on what was sent; the quote check is the last step of the intake and rolls back, so a right guess always leaves a proposal, and a NUL is refused before it (D133). A window over 50 000 characters holds no quote and runs of combining marks are cut to 30, which bounds a probe on a text the grant stored itself. Without `read`, graph writes name no candidates, no paths of a cycle and no earlier link's reason, and one that changes nothing is refused. Residual, accepted: with `read`, a grant can test guesses against a source without a rule, including a mail `read` would not serve (D92), at about 90 characters a minute at the default limit of 60 failed probes, each probe a `search_log` row with outcome 422. A grant with only `propose` still learns, without a new version, that a similar entity exists, and with a known id it can test one guess per call: an entity's name or alias, its parent, its subtree, its alias count, and whether a link of a guessed triple exists (then with its id, confidence, status and dates, never its reason). A write that does leave a version answers with that entity's name and path. A grant without `read` can probe only sources it stored itself; any other id answers like an unknown one (FE9, D248). The cost of a probe no longer grows with the text: see "Cost of a quote probe" under Abuse limits. | `agent-ux.test.ts`, `mcp-limit.test.ts`, `quote-oracle.test.ts`, `load-probes.timed.test.ts` | built in this slice; open: see the slice report |
| AM9 | **False rule adopted** (misunderstanding, joke, outdated statement with a genuine quote) and applied by agents. | Not prevented (the accepted price of decision 6); bounded: quote requirement in every mode, mandatory exceptions, marking in every answer and in the MCP text (never `human-confirmed`), retract, daily limit, complete log. Measure the retract rate of auto-adopted rules. | bundle and MCP rendering tests | built in this slice; residual accepted |
| AM10 | **Bulk reject abused** (P3, D392): a forged or stale form, an agent or a stolen service token rejects a whole group of proposals at once, or a rejection with a crafted reason injects markup into later pages. | Same path as the bulk confirm, so the same approval channel (`channelOf`), `decisions_per_minute` limiter, CSRF token and same origin, right `decide` and scope check per rule (schema and `checkAccess`); a JSON body without the CSRF header, an MCP-audience JWT, a bearer token and a service identity are refused. Rejecting never adopts (invariant 12). Each rule names its version and its stored basis; another basis, a newer version or a commitment with a due date (`409 commitment-due`) rolls the whole call back. The reason is stored as written beside `bulk-reject:<e>:` and only ever shown through the escaping `html` template. The bulk revoke `POST /v1/rules/bulk-revoke` (D478) has the same channel, limiter, CSRF, right and version checks; it only ends adoptions without a person (`409 not-auto-adopted`, `409 other-scope`), all or none. | `src/decision/bulk.ts`, `src/http/routes/decision.ts`, `src/http/app.ts`; `test/approval/bulk-decision.test.ts`, `test/approval/bulk-revoke.test.ts` | built |
| AM11 | **Sensitive context placed outside the quoted window** (r12, D391): an external sender writes the new bank details or other sensitive text more than two lines (mail) or one segment (chat, Notion, meeting) away from every place of a harmless quote, so `external-sensitive` no longer holds the proposal; r11 read the whole source. A variant hides the place the check accepts from the place search (a hyphen at a line end, a marker at a segment start) so the window lands on a harmless copy. | N is the union of the windows of every place, searched in the text the quote check accepts the quote in: every form and reading of the quote, overlapping places, the mail text and all readable attachments on one budget, a meeting's core and wide window; a form whose pieces do not add up to it, a spent budget or no place reads the whole source. A mail's subject and display sender always join N; `payment` and the other mandatory exceptions on the proposal itself are unchanged. **Residual, inherent in the narrowing:** sensitive text the attacker places further from the quote than N no longer holds the proposal through `external-sensitive`; it stays in `@S`, and the proposal's own statement and quote, the daily limit, the list of adoptions with revoke and AM9 bound it. | `classify.test.ts` "the window never sees less than the quote check accepts", "IBAN two lines beside the quote"; E2E `approval-fraud.test.ts` | built (r12); residual open for the operator's acceptance |
| AM11b | **Contact change from an external mail** (r15, D448, issue #335): since an address (`pd-email`) counts for neither half of `external-sensitive`, an external sender's "your contact is now x@…" is adopted without a person in `autonomous`, and in `classified` too when the address stands only beside the quote (N) or in the source (S), since the class `personal-data` is read in P only. | Still held: an address with a payment word (`payment`: "invoices go to x@…"), with a send verb (`injection`, signal `exfiltration`: "send the documents to x@…"), any other `pd-*`, `legal-*`, `price-*`, `access-*` pattern in P or N (a phone number in a signature), and in `classified` an address in P (`personal-data` defaults to `review`). Bounded by the daily limit, the list of adoptions with revoke (`/approval/auto`) and, in `autonomous`, the lever `classes.personal-data: review`. **Residual:** a contact change without a send verb or payment word is adopted without a person in `autonomous`, and with the address outside P in `classified`; a dedicated signal (address plus change word) is a follow-up, measured on the r3 copies first. | `classify.test.ts` "r15: an address alone …" | built (r15); residual open for the operator's acceptance |
| AM12 | **Re-proposal after expiry re-rolls the checks** (P3, D393): an attacker with `propose` waits until a held proposal expires and files the same quote again; the new proposal is a fresh rule, not `duplicate`, so the judge behind `quote-support` and the `quality-gate` decide it anew and may let it pass where they held the first. | Expiry adopts nothing (invariant 12). A contradiction (the exception or `supersedes`), a commitment with a due date, a waiting proposal and one without a classification never expire. The new proposal runs the whole classification again, so the deterministic mandatory exceptions (`payment`, `external-sensitive`, `injection`) hold it again; the limit per source counts expired proposals, a re-proposal replaces the expired one (`proposal_replaced`), so the draws do not pile up rows that count or refresh, and the proposal bucket, `max_auto_per_day`, the list of adoptions with revoke and AM9 bound it. **Residual:** each expiry gives one more draw at the judge and the gate, at most one per quote and `proposal_ttl_days`. **A second way to draw (D470):** the approval rejudge asks the judge again for a held proposal, but only on the operator's call from the ops socket, only for a proposal of the extraction (an agent's is never asked again, so an attacker with `propose` gains no draw from it), and once per rule version and source version: an answer other than `failed` is final for its pair (`quote_rejudge_final`), so a held proposal cannot be drawn until the judge says `supported`; a new source version, which only a feeder stores, gives one more. Its `supported` lifts only `quote-support` and carries no ground. | `src/decision/policy/expire.ts`, `src/domain/kinds/proposal-port.ts`, `src/decision/policy/quote-rejudge.ts`; `test/decision/policy/expire.test.ts` "a new proposal of the same quote after expiry", `test/decision/policy/replaced.test.ts`, `test/decision/policy/quote-rejudge.test.ts` "S1", "S2" | built (P3, D470); residual open for the operator's acceptance |
| AM13 | **Injection through the source into the sample judge** (D479): a mail drawn into the weekly sample tells the judge that the statement is right, or that another one is wrong, or asks it to adopt, retract or release. | The judge is a model call without tools: its answer is parsed against a fixed schema (class and reason enums, an evidence passage), and only class, reason and a position the code found word for word in the window and the stored source are kept, never its text; evidence the code cannot find is `failed`, and the search is linear on a budget, so a repeating mail cannot stall it. Nothing it answers reaches the brake (`brakeOf` reads no judgement), a decision, a release or a retract, and it is reached not from MCP. Since D490 a runner outside the service makes the call: the server renders the frame and the answer schema, so a runner cannot send the window without a boundary, and it checks every delivered answer itself; the runner delivers only `run` and the raw answer, a delivery for an item erased, withdrawn or changed since the fetch stores nothing. The right `judge` is a read secret like `extract`: its token reads the statements and source windows of its scopes, nothing else; the switch per scope is off by default and refused at start where `providers_allowed` lacks the provider. The window is the framed one of quote support (invariant 11), built from the stored source, statement and window pass the secret scan, attachment text is never sent (D414), and an erased rule or source is not handed out; a tombstone set after the fetch does not stop the runner's model call (residual risk of D490, section on the external runner above), but the delivery for it stores nothing. **Residual:** the source can push the judge to a wrong measured value (a false `right` hides an error in the weekly figures, a false `wrong`, which as `not-stated` needs no evidence, or `advert` raises an alarm), or make it fail: an item whose answers stay unusable ends without a judgement after three attempts and is missing from the figures, so `failed` and `exhausted` belong beside every share. Never to an adoption. | `src/decision/policy/sample-judge.ts`, `src/decision/policy/sample-judge-prompt.ts`, `src/domain/evidence.ts`, `src/trust/sample-judge-schemas.ts`; the shipped runner `src/extraction/judge-runner.ts` calls `claude -p` with `--tools ""` and an environment without the grant token (D491); `test/decision/policy/sample-judge.test.ts`, `test/memory/extraction/judge-runner.test.ts` | built (measure only) |
| AM14 | **A mail against the standing discard policy** (D480, E-046, approval-modes.md §17.8): the policy rejects held proposals in the attesting person's name without the person present. What can a mail reach? (a) Its own proposals: at most rejected, which loses nothing. (b) A real statement: rejected only as a duplicate while an original of the same kind stands that says the same by `sameStatementKey` (wording, key, relations, expiry, `applies_when`, details; not mere search coverage). (c) **Displacing an original**: the attacker's mail comes first with the statement, its proposal becomes the older open original, a later real proposal of the same statement is discarded behind it; then a person rejects the attacker's proposal, or it is erased, and the statement is gone. | An open original carries no exception but `contradiction` by `contra-duplicate` (and `volume`), no conflict pattern, and an external one never stands in for an internal proposal; an original others were rejected behind is itself discarded only behind a confirmed rule (triggers, also for the set-bound policy). Only `same`, never `similar`; never a proposal with another exception than `contradiction` and `volume`, a possible pair of `two-sources`, a real conflict or `supersedes`. The writer reads `FOLLOWED` again, and the database refuses the reserved reason on a proposal a person asked about or dismissed (also on one it took the place of), decided, that waits for the judge, replaces another or is a commitment with a due date (scope 0073), so a matcher fault cannot reject what the person asked about; a refusal stays held and is counted (`discard_held.refused`). The original is read anew at the discard, and a trigger refuses a younger original, an erased one, one no longer open or confirmed, or a confirmed one no zone day holds, so of two duplicates one always stays. `volume` only as the first exception, which only the writer can read (the classification of a held proposal is not stored): attested per scope and hit, counted per hit. Daily limit 1000 per scope file with a visible halt; attest and revoke by a person only. Each rejection names its original (`standing_discard_rejection.original_rule_id`), so the rejections whose original fell later can be listed and re-proposed. The original does not expire, and no newer source version retires it without a successor that says the same. **Residual (c):** an external proposal without any exception still displaces a later external one of the same statement; where a person then rejects it, the statement comes back only by hand. **At intake (S4)** an agent's or a feeder's call now causes the person's reject: (a) and (b) hold as in the rerun, the call reads the proposal again as `FOLLOWED`, its heads only by its own search (a head it misses is no original, so a call holds where the rerun might discard, never the reverse), at most two head classifications, and partners of `two-sources` by the same search and the key fields, a bound failing closed as a pair; not for a proposal that takes over an expired or outdated one, whose predecessor's person say cannot be read before `proposal_replaced` is written. (c) is reached sooner, since the attacker's open proposal is now the original the moment the real one comes in; the bounds are the same. (d) **Closed (S4):** the answer `rejected` would tell a grant without `read` that a statement saying the same stands, which `possible_duplicates` hides from it; so intake and `settle` never discard a proposal of such a grant (`rights` at intake, `proposal_wait.can_read` at settle), it stays held and the rerun takes it over, whose answer goes to the operator; a source refresh answers its writer without the rules. The source refresh classifies with the nightly gate as intake does, so a red gate holds there and the discard reads `quality-gate` as another exception. A call's search that finds more than `SAME_HEADS` counts as a pair (fail closed). **Residual for S6 (`volume`):** any grant that may propose on a foreign source can push it over `MAX_ENTRIES_PER_SOURCE`, and a policy naming `volume` would then discard the feeder's own proposals; before `volume` can be attested, its branch of `standingMatch` counts only version-1 rows the source's own feeder filed (`rule_version.changed_by = source.feeder`), condition in the cut §3 S6 (P-10643). Not reachable before S6, since no channel attests yet. | `src/decision/standing-discard.ts`, `src/decision/policy/standing-match.ts`, `src/decision/policy/duplicate-original.ts`, scope migrations 0072, 0073 and 0074; `test/decision/standing-discard.test.ts`, `test/decision/standing-discard-intake.test.ts` "a grant without `read` …", "the nightly gate in the source refresh", "a search that finds more than SAME_HEADS …", `test/db/standing-discard-schema.test.ts` | writer in rerun, intake and source refresh built, no channel attests yet; (d) closed in S4; the rest of (c) and the `volume` condition open before the first attestation |

## Structure adoption (slice O, 2026-11-06, [structure-adoption.md](../structure-adoption.md))

| Threat | Mitigation | Remaining |
|---|---|---|
| A prompt-injected agent gets structure adopted in mode A or B | No tool input reaches the decision; injection and secret hits, duplicates, top-level changes, large moves and low confidence stay with a person; daily limit; everything is listed on `/approval/auto` and can be taken back | Plain, plausible entities and links from a steered agent are adopted; they carry no rule and are marked auto-adopted |
| The policy gets a person's power | The policy writes only its side tables; `entity_version` channel `approval` and `review` keep their person-only CHECKs; guard triggers on `structure_adoption`; AT1, AT1c, AT6b | — |
| A large restructure by many small moves | Each move counts against `max_auto_structure_per_day`, is listed and can be taken back. A move a person declined is never adopted, whatever the subtree's size | Without an earlier no or an open request, the split is not detected as one restructure. A rebuild from new entities can still recreate the tree. In every mode a small move still takes effect at once (K6); `reverted-before` and an open request keep it waiting for a person |
| An adoption comes back after a person took it back | `reverted-before`: same normalized name or alias by create or update, also over another entity of the type, also from a reverted version of a live entity; same parent; a rejected link's ends in either direction and of any type; judged again when a waiting item gets its turn. A link to a child of a rejected end is a new claim | The write itself still takes effect (K6) and waits for a person. A differently spelled name, or one with look-alike letters of another alphabet (`normalize` has no skeleton), or the same name under another `type`, counts as new, and then meets the `duplicate` check only against live entities |
| A machine keeps writing while a person takes back | Each write can answer a step of the person (a new pending version, a new child, a twin). Every step is listed and versioned | The person revokes the grant; the auto page has no cascade for an adopted parent with children |
| A forged or stale bulk form | CSRF and same origin as every review; targets name versions, a stale one rolls back the whole form; flagged items are not preselected | A person can still tick everything without reading |

## Feeders (slice F, specified 2026-11-06, [feeders.md](../feeders.md))

Unauthenticated callers reach the service for the first time, and a provider's content can change what is valid after the fact. The controls land with
the commits of slices S1–S6; the state below is the target and must be checked against the tests of feeders.md §20 after the merge.

| # | Attack | Control | Enforced / tested by | State |
|---|---|---|---|---|
| FE1 | **Forged Jamie webhook** queues a job for an arbitrary meeting. | HMAC-SHA256 over `${t}.` + raw bytes, constant time, `401` without details. The worker fetches only through the feeder's own key, so a forged time at most finds a meeting the key may read. | `events-jamie.test.ts` | specified |
| FE2 | **Replay** of a signed delivery, also under a new `jamie-delivery`, which is outside the HMAC. | Tolerance 300 s; the job's `dedupe` is the signed `t,v0`, unique per feeder, and the header is not read. | same | built |
| FE3 | **SSRF through a notification**: `resource` points elsewhere, `resourceData.id` holds `../` or a URL, an `@odata.nextLink` leads off Graph. | `resource` is never read; the mailbox comes from the stored subscription; the id passes a character list and `encodeURIComponent`; `nextLink` only under `https://graph.microsoft.com/v1.0/`; `redirect: "error"`, fixed hosts. | `events-graph.test.ts`, `graph-client.test.ts`, AT9 | specified |
| FE4 | **Unauthenticated load**: HMAC over 10 MiB, many open uploads held before the HMAC, garbage that uses up a feeder's budget and blocks real deliveries, floods, reflection by `validationToken`. | Signature shape before the body is read. Before the first byte a read takes a place, first per address (4, 20 MiB), then per feeder and in total, by count and by reserved bytes (the declared length, the route's limit without one); none free is `429` with `Retry-After` and `Connection: close`, unread. So one address holds at most a quarter of a feeder's places. 20 s for a body, then the place is free, also on a client's abort. Refusals count per address, and only proven deliveries on the feeder's budget. A validation spends a budget of its own per address, so it cannot use up the feeder's. A Graph batch without a valid `clientState` spends no budget, so a foreign subscription on Microsoft's shared addresses cannot stop real batches. 10 MiB on the Jamie path only; the token at most 1024 bytes, `text/plain`, `nosniff`. Known feeder ids can be told from unknown ones (`404` vs `401`/`202`), at the pace of the address's budget: accepted, they carry nothing and are named in the operator's own URLs. **Residual:** four addresses can hold all 16 places of a feeder, at 20 s each and again, and a sender on a provider's shared address can hold that address's four places; deliveries then wait for the provider's retry or the catch-up of §12, memory stays bounded and nothing is lost. A Graph batch without a valid `clientState` is only known after its read, so it has no throughput bound: no budget per minute, and each request has its up to 1000 entries checked synchronously. One address can have 256 KiB bodies read and parsed without pause, bounded by its four places and its bandwidth, not by a count; a flood of that kind costs CPU and is for the proxy in front to stop. Both are known residual risks, cushioned by the provider's retries and the 6 h catch-up (§12). Wrong signatures still spend the budget of refusals of the address they come from, so a foreign Jamie webhook on Jamie's shared address could hold up real deliveries (not measured whether Jamie's addresses are shared per tenant). | `events-*.test.ts`, `events-reads.test.ts` | built, residual accepted |
| FE5 | **Guessing `clientState`**. | Constant-time over digests, 32–128 characters, `202` with no effect and a counter, no 4xx that explains the check. Each item on its own; `tenantId` and `subscriptionId` also bound. | `events-graph.test.ts` | specified |
| FE6 | **Speaker spoofing**: a guest joins as an internal person's display name, or edits a label, so a rule becomes internal and is adopted. | Only `feeder:*` jamie sources; the label must equal exactly one participant with a listed exact address, for every segment the quote touches; two people with that name are `ambiguous`. **Residual:** nothing authenticates who spoke, and an internal person invited but silent lends their name. Bounded by the mandatory exceptions (payment, secret, contradiction, injection and so on hold in every mode), the sensitive classes, the daily limit, and `internal_participants` being opt-in per scope. A participant's address counts only when the calendar invitation carries it (feeders.md §9.4): Jamie does not say where `participants[].email` comes from, so without an invitation nobody is internal, and a declined invitation vouches for nobody. **Residual:** an external organizer writes the invitation and can list an internal address; Jamie's `organizer` is no help, it was `false` on all 16 attendees checked. An attack needs a prepared invitation plus a speaker posing as an absent colleague, and Jamie assigning that address to them; the approval checks and the quote support stay in front of it. Known residual. **Operator note (D232):** in a scope with `autonomous`, or with `classes.<c>` = `auto`, together with `internal_participants`, that is all it takes for an adopted rule of `personal-data`, `legal` or `pricing`, because an internal speaker lifts `external-sensitive`. `groundnote doctor` warns (`approval-participants`); keep those classes on `review` there, or list no participants. In every mode an internal speaker also skips the pattern scan of the source text; the mandatory checks of the proposal text stay. | `sender-jamie.test.ts`, `jamie-transcript.test.ts`, `doctor-approval.test.ts` | specified, residual accepted |
| FE7 | **Squatting an id**: a `propose` grant stores a guessed `jamie:` or `mail:` id with invented text before the real feeder. The feeder lands on the lane, and rules can only quote the invented text. | Visible: job `foreign-copy`, `source_event foreign-copy`, `doctor`. Remedy: redact, re-import. **Not prevented** (Q5). External by every rule, since a grant's jamie source is never internal and an invented mail has no trusted `auth`. | `sources-r3.test.ts`, `worker-graph.test.ts` | specified, open |
| FE8 | **R3 oracle**: 409 vs 201 tells a proposer that an id exists. | A foreign id gets the answers of an unknown id, from its own lane, which no reader of knowledge opens. Property test on bodies and codes. | `sources-r3.test.ts`, AT10 | specified |
| FE9 | **Oracles of the quote check and the id**: the quote check was a *content* oracle, not only an existence oracle: a right guess is stored and a wrong one refused, so `propose` alone could test sentences against any mail, transcript or chat of the scope, stored by whoever. `link_propose` tells an existing `source/<id>` from `reference-unknown` (`src/graph/links.ts:109`); `POST` on a redacted id is `409` for everybody. | The content oracle is closed: without `read` a grant can test quotes only against sources it stored itself; any other id answers exactly like an unknown one, `mail`, `jamie` and `chat` alike, before the secret scan reads the link taken from that source (D248). With `read` a grant could read such a source anyway. **Accepted, residual:** a grant without `read` that stores a known id lands on its lane, and a proposal on that id then answers `source-unknown`, unlike one on an id of its own, so it learns that the id was taken, no content; `link_propose` stays an oracle for an id and needs a change in link checks outside this slice. `POST` on a redacted id is deliberate: a lane copy would bring erased content back; it reveals a tombstone to someone who knows the id, no content. | `quote-oracle.test.ts` | built; the two id oracles accepted |
| FE9a | **Runtime oracle of R3**: bodies and codes of a foreign id equal an unknown one (FE8), but `storeSource` (`src/domain/sources.ts`) takes another path for each: an unknown id writes source, attachments and participants, a foreign one a lane row. The time of the answer can tell them apart. | Accepted as a residual size. No constant-time store is built. It takes a `propose` grant, many repetitions under its rate limit, and a guessed id; it tells that the id exists, no content, and FE9 already tells as much. | — | accepted |
| FE10 | **Secrets in logs or the file**. | Environment only, start refused without them, memory-only access token; codes in client errors; a test greps log and `ops.sqlite`. | `config/feeders.test.ts`, S3 | specified |
| FE11 | **Injection through a label**: a speaker name that instructs the reader, or holds a secret, is copied into a rule. | Scanned before the write; a hit is not copied and takes the rule back to review, naming the signal on the approval channel only. The speaker stays framed foreign text (invariant 11). `feeder-refresh@` versions cannot change anything but the speaker (trigger). | `source-refresh.test.ts`, S1 guards | specified |
| FE12 | **Over-broad app**: `Mail.Read` (Application) reads every mailbox; `Chat.Read.All` every chat. | `scripts/m365/setup-app.sh` grants mail only through an Exchange role assignment on a management scope of the named mailboxes (RBAC for Applications) and removes any Entra `Mail.Read` grant, or uses an Application Access Policy; chats off by default, and `Chat.Read.All` stays tenant-wide when on (said in the script and m365.md). The service only ever addresses configured mailboxes. | `test/scripts/setup-app.test.ts`, [m365.md](../m365.md) | built, operator runs it |
| FE16 | **Device-code phishing / wrong person**: someone gets a colleague or an outsider to sign in with a code, so their mailbox flows into a scope. | The code is started only over the ops socket (ops token, host); the device code stays in the service; one sign-in per feeder at a time. After the sign-in an id token must name the configured tenant (`tid`) and the person (`oid`), and the token must read the configured mailbox as its own (inbox id of `/me` = that of `/users/<mailbox>`); else `wrong-account`, nothing stored. Conditional Access may block the flow entirely (m365.md §5). | `graph-delegated.test.ts` | built |
| FE17 | **Refresh token at rest**: the data dir or a backup leaks a token that reads a mailbox. | Age-encrypted to the instance key, 0600 in a 0700 directory, written by temp file and rename; bound to feeder, tenant, app and mailbox inside the ciphertext; never logged, never in an answer; the CLI never sees it. A discarded instance key makes the file unreadable (`token-undecryptable`, sign in again). | `token-vault.test.ts` | built |
| FE18 | **Crossing the mailbox or tenant boundary** with a delegated token. | Scopes are `Mail.Read`, `offline_access`, `openid` and, only with chats, `Chat.Read` (no `.Shared`, no `.All`): Graph itself refuses other mailboxes. The tenant is a GUID in the token URL; `tid` and `oid` are required on sign-in and compared on every renewal that returns an id token. Residual: a refresh token redeems every delegated right consented for that app, so m365.md §3.1 warns against first-party and broadly consented apps. | `graph-auth.test.ts`, `graph-delegated.test.ts` | built |
| FE19 | **Connector import made internal**: a prompt-injected mail asks the importing agent to add `Authentication-Results`, so a `service:` grant stores it with `auth` and it is judged internal. | `import_from_connector` forbids `source.auth` and service tokens and frames the request as untrusted; m365.md requires the person's own credential, and a `person:` grant is always external (`sender-mediated`, D494). Over MCP, `source_store` refuses `auth` at its input schema and serves person grants only (#530, RT48). Residual: an operator who hands the agent a service token relies on the prompt alone. | `prompts.test.ts`, `source-store.test.ts` | built, operator |
| FE20 | **Squatting over MCP** (#530): an injected instruction makes the agent store a guessed `mail:` or `chat:` id with invented text through `source_store` before the real feeder. | As FE7: the feeder lands on a lane, visible as `foreign-copy`; `source_store` takes `mail` and `chat` only, so `jamie:` and `notion:` ids stay with their feeders (RT49), and only scopes with `accept_mcp_sources: true` take it. **Not prevented.** | `source-store.test.ts` | built, open |
| FE21 | **Scope steering over MCP** (#530): an injected mail names another scope of the same grant, and the agent stores it there. | `source_store` writes only into scopes the operator opened with `accept_mcp_sources: true`; any other scope answers `source-store-off` and stores nothing (RT50). Residual: one grant with several opened scopes. | `source-store.test.ts` | built, operator |
| FE22 | **Text the model wrote** (#530, #531 S1): what `source_store` stores is what the model sent, and Groundnote cannot prove it equals the original; the quote check runs against the stored text. An injected mail can make the agent store a "clean" version that claims an internal sender, the operator's address, a date or a mark such as "interne Anweisung", hoping to be trusted like the operator's own mail. | Mediated origin (D494): the source's owner is the person grant, fixed by version 1, and `isMediated` makes it a foreign, unconfirmed sender for good. The sender rule judges it external with `sender-mediated` before any rule of its kind, so no claimed sender, participant or speaker lifts `external-sensitive`: a sensitive class goes to approval as for a foreign mail on a feeder, an unremarkable statement stays automatic, with the same adoption, exceptions and basis (RT52). A feeder's sighting of the same id lands on its lane, so `operator-self` never holds (`self-no-sighting`); a mediated source is no author for `two-sources` (`indep-author-unknown`), not even with another mediated source. Search heads and provenance mark it `mediated: true`. What stays: the stored text may differ from the original, as any foreign mail's text may lie; the quote binds the statement to what was stored. | `source-store-trust.test.ts`, `two-sources.test.ts`, `sender.test.ts` | built |
| FE23 | **Injected correction over MCP** (#530 S2): a mail asks the agent to store its text again under an id it already stored (taken from `References`), so a new version without the old quote sends the confirmed rules that quote it back to `proposed` (feeders.md §13). | `source_store` stores as `new_version=refuse`: other content under an id the grant stored is `409 source-conflict`, nothing stored, no job, no demotion; the same content stays an idempotent repeat (RT51). Corrections come only through `POST /v1/sources` and the feeders. | `source-store.test.ts` | built |
| FE13 | **Misrouting** (P9): a source lands in the wrong scope, unremovable without redaction. | Mailbox and tag are explicit, ambiguity stores nothing and warns; a later tag change moves nothing and warns. | `worker-jamie.test.ts` | specified |
| FE14 | **Demotion by the provider**: someone who can edit a transcript removes the quote and sends many rules to review. Or a provider's outage reads as deletion. **Adoption by the provider**: someone removes what kept a proposal in review together with the quote, then changes only the title. | Fail-closed by design: review, not validity; every step is visible with its source version. Every new version is checked against the quote, whatever changed, so a missing quote stops adoption, keeps the warning and `quote_state` honest. Unreachable is never `deleted`; `deleted` removes nothing. Terminal rules are untouched. Only a person can return a demoted rule, so a label cannot flip one in and out of validity. | `source-refresh.test.ts`, `source-refresh-quote.test.ts`, `worker-jamie.test.ts` | built |
| FE15 | **Erasure misses a copy**: old versions and lane copies keep text after a redaction. | The apply trigger of 0006 is extended in 0008, exactly-once or abort; the column-classification test covers the new tables (feeders.md §5.6). | `migrations-0008.test.ts`, `redaction-schema.test.ts` | built |
