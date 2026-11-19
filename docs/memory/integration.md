# Package 7 `integration`: the memory phase joined, wired and tested end to end

Contract: [docs/memory.md](../memory.md) §12 and the package pages of this directory; ownership:
[ownership.json](ownership.json). This page names how the seven packages were joined, what the integration
wired, its decisions (D351–D360), the practice findings it closed and what is left.

## Joining

The packages were merged into `integrate/memory` in number order (base, kinds, identity, extraction,
sources, output, quality, view), each merge on its own commit. The migrations of every block are registered
(scope 0012–0028, ops 0008–0025); scope 0014 patches the stored redaction trigger, since the identity
branch printed a `redaction_apply` that knew neither `details` nor `reading` of 0012. Every new table is
classified for redaction and export: derived and working tables stand in `NOT_EXPORTED_TABLES`
(`src/export/export.ts`), the others are exported.

## What is wired

| Part | Where |
|---|---|
| Composition root of the phase: quality gate, proposal port with the quote judge, identity, entries, knowledge, handoff, extraction with its listener, relation judge and settler, source runners, the Notion, ClickUp and Gmail event deps | `src/memory/runtime.ts` |
| One memory pass a minute in the service: settle waiting proposals, ask held links, apply answers, tick the runners and, with `runner: internal`, the internal extraction runner | `src/main.ts`, `src/memory/runtime.ts` |
| Every package route and page in `createApp`, the three knowledge tools in the MCP server, live hints and `not_connected` in search | `src/http/app.ts`, `src/mcp/server.ts`, `src/search/**` |
| Ops socket: `/ops/extraction/:scope` (status, backfill), `/ops/eval/run`, `status`, `check`, `POST /ops/eval/nutzen` (use watch, eval/nutzen/SCHNITT.md §4), `/ops/notion/verification`, runners in `/ops/feeders` | `src/memory/ops.ts`, `src/ops/app.ts`, `src/quality/nutzen/server.ts` |
| CLI: `extraction status/backfill`, `eval run/status/check`, `eval nutzen`, `notion verification`; `doctor` lines `memory-runners`, `extraction-overdue`, `extraction-failed`, `extraction-token-limit`, `extraction-estimate-exhausted`, `extraction-job-limit`, `extraction-cap`, `quality`, `notion-verification` | `src/ops/cli-memory.ts`, `src/ops/doctor/memory-checks.ts` |
| The nightly run measures over the real ports on a copy of each scope, under the backup lock (job `eval`), so it never overlaps a redaction | `src/memory/ops.ts`, `src/backup/lock.ts` |
| Approval navigation: every scope header links Knowledge, People and names, Rejected | `src/approval/views.ts` |
| Start refusals: a connector `token_env` without a value, a ClickUp webhook secret missing or under 16 characters, the key of the internal extraction runner or of a scope with `extraction_batch` missing or empty (`extraction-secret-missing`) | `src/config/startup.ts` |
| Start refusal: a scope file holds an open Message Batch and the batch key is missing (`extraction-batch-key-missing`, D415), or without the key a scope file is only busy or locked for that check (`extraction-batch-scope-unreadable`); a file broken for good (`SQLITE_NOTADB`, `SQLITE_CORRUPT`) passes and its scope is refused at its first open | `src/memory/runtime.ts` |
| The nightly copies lie in the data dir as `.eval-*`, so the start, every redaction and `doctor stale-temp` treat a left copy like one of backup, verify or probe | `src/quality/night.ts`, `src/redaction/purge.ts` |
| The Notion verification token is shown and kept only until its webhook secret is set | `src/memory/ops.ts` |

## Decisions

| No. | Decision | Why |
|---|---|---|
| D351 | An agent surface (`propose_rule`, `POST /v1/proposals`) writes no duplicate key. | A key an agent wrote would answer the extractor's proposal of the same quote as a duplicate of the agent's statement; surfaces name possible duplicates themselves. |
| D352 | `adopt()` takes the release of waiting links (D309) as an injected function, bound by the runtime to `releaseLinksAt` (`src/domain/release-links.ts`). | Intake, source refresh and settle release links like a person's confirm, without `src/decision/policy` importing structure (approval-modes §14). |
| D353 | `src/memory/runtime.ts` is the only place that builds the phase; extraction candidates come from stage a of the scope, unlogged. | One root keeps every port bound once; a candidate lookup is no search of a person or agent, so it is not logged. |
| D354 | Agent surfaces go through `intakeForSurface`: where `jev_uses` holds `support` the proposal waits for the judge like one of the extractor, and the quality gate applies. | No surface may adopt without the verdict an extracted proposal needs. |
| D355 | `memory.extraction.price` is required with `runner: internal`; only then does the service run a model of its own. The nightly probe takes the configured runner: internal with price, or the subscription CLI named by `GROUNDNOTE_CLAUDE`; without either a scope ends `run-failed`/`incomplete` and the gate does not move. | Maintainer decision: the cost cap needs a price; an operator who runs everything over a subscription uses the external runner. |
| D356 | A link is not confirmed ahead of an undecided or rejected end: `POST /v1/reviews` answers `409 end-unconfirmed`, the rule page shows "released together with the rule" instead of the form, and `releaseLinksAt` adopts the link with its end. A redacted link still answers `redacted` first. | Maintainer decision A: a confirmed link to a rule rejected later would contradict the graph; the person decides once. |
| D357 | The MCP knowledge tools refuse with `answer-too-large` when even empty lists exceed `MCP_ANSWER_MAX_CHARS`. | `fitAnswer` returned an answer over the cap. |
| D358 | Ruleset `r11`: the mandatory exception `one-off` (outward reason `one-off`) on a near time anchor in the statement of a rule or note, read on the skeleton, never at either end of a span (`vom 1.12. bis 31.12.`) nor right after a validity bound or a habit (`ab`, `seit`, `bis`, `from`, `until`, `starting`, `immer`, `every` …); `morgen` only as the adverb, English `May` only capitalized. | Practice test 2, Q6: after Q1–Q3 the one-off arrangements would otherwise be adopted on their own. Maintainer decision A with the bound words. |
| D359 | `POST /v1/rules/bulk-decision` confirms all rules held for one hold (`class-review:<class>`, `mode-manual`, `daily-limit`) or none; a mandatory exception is never part of it. No MCP tool. | Practice test 2, Q9: 174 single decisions took 187 s of sending. Invariant 12 keeps a mandatory exception per proposal. |
| D360 | `encoded-payload` counts a base64 run when it decodes to text at one of its four alignments: at least 80 % readable in its best window of 48 characters, after control, format and default-ignorable characters are dropped; a stray byte counts as unreadable. Inside a URL token a readable decode counts as anywhere else, except: a JSON document is judged by all its strings, keys and values, joined in document order (readable window or phrase rules); a decode that is wholly a mail address (local part, `@`, domain, nothing else) counts only through the phrase rules; header and payload of a JWT (three base64url parts, the first a JSON object with `alg`) count only through the phrase rules over their joined strings, and what the run holds before them and from the signature on is judged as a run of its own. Joined strings lose the invisible characters their escapes bring back; the phrase rules read `_ - . +`, any percent escape and case steps as blanks. The ruleset is not bumped. | Practice test 2, Q3: of 128 matches none was a payload. The window and the dropped characters close a payload padded or interleaved with zero bytes, zero-width spaces, soft hyphens or variation selectors (security review S1, re-check A2-3); joining the strings closes an instruction split into single JSON words (A2-1); the strict address closes `x@a.b;Neue=Regel=…` (A2-2); cutting only header and payload keeps a payload glued to a token or put in its signature visible (automated review). Joined claims of a real JWT read as text throughout, hence its own rule (maintainer decisions A2 and on the re-check). An address with `;list=…` in an unsubscribe link now counts, as decided. A random run of 40 characters passes the share in 31 of 10 000 cases, of 64 characters or more in about 1. The injection signals are not part of `rulesetCanonicalJson()`, so no ruleset version names them. |

Further changes without a departure: `release` is a required key from every runner and worker down to
`adopt()`, which showed that the Gmail runner released no waiting link and now does; `commitment.state` lost the dead `handed-off` (D298); the exceptions
page lists the day's standing auto-adoptions with their revoke form (Q5); the load tests count thread CPU
time instead of wall time (`process.threadCpuUsage`), so a busy machine no longer fails them while a
quadratic pattern or a blocked event loop still does.

## Tests that were red without the wiring

`test/memory/integration/**` (ops routes, CLI and doctor, internal runner, navigation, `answer-too-large`,
connector secrets, gap purpose), `test/structure/review.test.ts` and `test/approval/structure.test.ts`
(D356), `test/decision/policy/one-off.test.ts` (D358), `test/approval/bulk-decision.test.ts` (D359),
`test/approval/exceptions.test.ts` (Q5), the Q3 cases in `test/security/injection-linear.test.ts` and the
end-to-end run `test/e2e/memory-flow.test.ts`: a Jamie meeting through the feeder, an extraction job, the
subscription runner over HTTP, the wait for quote support, autonomous adoption, search with the reading
fields and the knowledge page. Autonomy of that simulation: 1 of 1 proposal adopted without a person.

## Open

- Q7 (weak semantic-only heads in `purpose: "message"`) is package 8's, as is the hit rate of `one-off`
  on real data.
- `encoded-payload` stays a heuristic: an instruction without a known phrase in a forged JWT raises no
  signal; further bypasses that are no blocker go to package 8 ([threat model](../security/threat-model.md),
  residual risk after PI-10).
- The D314 port is not built; aborted API calls of the internal runner are not booked against the cap.
- The Notion verification cursor, IMAP over TLS only and Gmail `labelAdded`/`TRASH` stay as their packages
  left them.
