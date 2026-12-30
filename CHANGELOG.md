# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.6.0] - 2026-12-30

### Breaking

- A reason for a decision, a bulk decision or a retract must not start with `answer:`; the prefix is reserved, like
  `attest:`. Such a reason was accepted before.

### Added

- A front end of your own can show a person the open asks and pass on their yes or no: `GET /v1/asks` and
  `POST /v1/asks/:id/answer`, opened by the new optional block `access.delegate` (receiver name, one or two public keys,
  scopes) and by nothing but a proof the front end signs for each request (configuration.md, architecture.md §17.6a,
  D500). Each ask names what a yes confirms besides the statement (`confirms`, such as who owes what until when) and
  whether the quote is in doubt (`quote_doubted`). What needs the approval page (a conflict, a statement that replaces
  another, a held or unclassified one, one whose fields cannot all be shown, such as a relation of a kind outside
  `graph.relation_kinds`, a payment target among the keywords, a relation the extraction left out or a quote out of an attachment, …) is marked and answered
  there only. Without the block both paths answer `401`. **Roll out the image before the configuration:** the `access`
  schema is strict, so an older image refuses the key and does not start.

### Changed

- The extraction names the kinds of `graph.relation_kinds` to the model (prompt `p6`) and drops a relation of any other
  kind when a result comes in. The statement, its quote and its other relations stay, without a second call. Before, a
  made-up kind was filed as it came, or, if its form was wrong, could cost the source its statements. The outcome counts them
  (`relations_dropped`), as does the log line `extraction-relations-dropped` (D501). A statement that lost one this way is
  never adopted without a person, in no mode and by no trust ground, and counts as the repeat of no other; the approval
  page names how many are missing (D502). Nothing is extracted again: `p6`
  supersedes `p5`, `p4` and `p3`. **An external runner need not be updated:** the claim and the answer keep their fields,
  the kinds come in the prompt and the count stays on the server. `p6` is a new fingerprint of the quality run (D347):
  where an eval set is set up, run `groundnote eval run` before going live. **Going back to 0.5.4** needs the block
  `access.delegate` out of the configuration first, and has two consequences: 0.5.4 does not know `p6` as superseded, so
  its first claim per scope extracts every source version again that only `p6` has extracted, at its price; and a
  re-classification there forgets that a statement lost a relation, so a scope that adopts by itself may adopt it.
- The limits on open asks (10 per agent, 20 per person, 200 per scope) count only asks a person can still decide. One on
  a replaced, superseded, rejected or erased statement stays on the approval page until dismissed but no longer takes a
  place, so the page can list more than 200.
- The approval page shows the id a relation carries beside its name, such as a customer number: every reader gets it once
  the statement is confirmed.

## [0.5.4] - 2026-12-19

### Added

- A scope can keep the order of stages a and b while stage c still filters and judges its searches:
  `scopes[].search_order: "pool"` (default `"reranker"`). Stage c runs there as before, with the same request, the same
  thresholds (`threshold`, `threshold_proactive`), the Q10 weak head, the abstention `below-reranker-threshold` and the
  coverage verdict; only the heads it keeps stand in the order a and b gave them, entries and passages in turn, instead
  of by score with proposals last. The proactive decision is the same as with `"reranker"`, where stage c keeps putting
  every head it scored before every proposal; `coverage` reads the delivered bundles, see below (stages-b-c.md §17). Roll out the image before the configuration:
  the scope schema is strict, so an older image refuses the key and does not start.

### Changed

- `coverage` and the JEV verdict are assessed on what the agent receives: the scores of the delivered bundles after
  `limit`, redactions and, over MCP, the size cap, in every `search_order`; the verdict judges the delivered scored rule
  heads in delivered order (at most ten, no call without one); when a judged head is not delivered in the end, it
  allows at most the lower of its own ceiling and `partial` (D332). An MCP answer whose first bundle alone exceeds the cap claims `partial`. Before, both read
  stage c's first ten kept heads, whatever `limit`, the order or the cap let through (stages-b-c.md §17.10).

## [0.5.3] - 2026-12-15

### Fixed

- The approval page's standing dry run no longer holds the server process for seconds at a time, and its count is now
  what the real approval rerun would discard from the first open proposal on. Before, each page of 200 proposals was
  one synchronous dry run that held the event loop for about 6 to 17 s in production (derived from the run time), so
  `/health` and every other request went unanswered that long, and no page saw what an earlier page would have
  adopted. The job now copies the scope file when it starts, runs the real rerun on that copy in pages of 200, so a
  later page sees what an earlier one adopted, and lets the event loop turn every 50 ms, inside a page too. On a
  synthetic stock of 2700 open proposals (`pnpm eval:standing-sample`, on a laptop; production is slower) the longest
  hold fell from 889 ms to 56 to 68 ms and `/health` answered within 108 to 135 ms during the run instead of 1.65 s,
  with the same count. The copy lies in the data dir as `.standing-*` while the run lasts and is removed when it ends,
  after a crash at the next start, and when a redaction in the scope is done; `groundnote doctor` (`stale-temp`) names
  one left over. The live file is only read (#580, issue #579, D499).

## [0.5.2] - 2026-12-13

### Changed

- Searches of the lexical index and of duplicate candidates prepare their SQL once per connection instead of once per
  search; the standing dry run reads 2700 open proposals in 9.7 instead of 12.4 s and 5000 in 18.2 instead of 19.5 s,
  with the same count (#577, issue #576, D498, synthetic stock of `pnpm eval:standing-sample`, one run each on a
  laptop; production is slower).

### Fixed

- The approval page's „Standing policy: compute its dry run“ (`POST /approval/discard-policies/standing`) no longer
  runs into Cloudflare's 524 after 100 s: the POST waited for the whole dry run, about 69 s at 2230 and 156 s at 2623
  open proposals in production, and each further click started another run. It now starts the run as a job of the
  scope and answers 303 at once; `GET /approval/discard-policies/standing` shows the running run (it reloads itself
  every 5 s, without script), then the count with the attest form. At most one run per scope; the count is kept in
  memory for 15 minutes, until a restart at most, and dropped by an attestation or revocation. The CLI's paged dry run
  and the ops API are unchanged (#577, issue #576, D498).

## [0.5.1] - 2026-12-12

### Changed

- Releases still go out without the npm package, as 0.3.0 to 0.5.0 did: `release.yml` runs its job `npm` only when the
  repository variable `NPM_PUBLISH` is `true` (#572), so the run no longer waits for an approval nobody gives. Install
  the runners from the release image ([runner README, Installation](examples/runner/README.md#installation)).

### Fixed

- The approval page's „Standing policy: compute its dry run“ (`POST /approval/discard-policies/standing`, D480 S6) no
  longer gets the container killed at about 2700 open proposals: like the sample in 0.4.0, it read every page of the
  dry run in one synchronous run, and the native memory of every page stayed until the run ended (measured: RSS 380 to
  1669 MB over 14 pages, `gc()` forced before each page). It now lets the event loop turn between every two pages and
  serves other requests in between: 339 to 478 MB with `gc()` forced, 319 to 667 MB without (326 to 1783 MB before).
  The count and its lower bound at 5000 read are the same (#574, P-13386, D497,
  `pnpm eval:standing-sample -- --dry-run`).
- AM14 of the [threat model](docs/security/threat-model.md) no longer says that `volume-any` was accepted for the scope
  `sylvester-ug`: only `volume` was confirmed there; `volume-any` stays a conditionally accepted risk (E-083) that a
  person attests per scope (#573).

## [0.5.0] - 2026-12-11

### Breaking

- `POST /ops/approval/:scope/standing-discard/sample` reads one page of the dry run per call (A-9955): the body takes
  `after`, the answer is `StandingSamplePage` `{scope, hit, seed, examined, matched, sample, next_after}` instead of
  `StandingSampleAnswer`. A later page (`after` above 0) without `seed` is refused with `400 validation-failed`. The
  CLI `approval standing-discard sample` asks page after page and prints the same `StandingSampleAnswer` as before.
  The draw is bottom-k by sha256 of seed and rule id, so a seed of 0.4.0 draws another sample.

### Fixed

- `approval standing-discard sample` (D496) no longer gets the container killed at about 2700 open proposals, as 0.4.0
  did in production with exit 137: in one synchronous call the native memory of every page stayed until the call ended
  (measured: RSS 289 to 1423 MB over 14 pages); one page per call keeps it flat (457 to 461 MB). Measured in one
  process with a `setTimeout` pause between the calls, not a chain of HTTP calls (`pnpm eval:standing-sample`).

## [0.4.0] - 2026-12-11

### Breaking

- Scope migrations 0072 to 0077 (the standing discard policy, below) run on every scope file when the service first
  opens it after the update; there is no separate migrate command, and `ops.sqlite` gains no migration. A 0.3.0 service
  locks a migrated scope file (`503 scope-locked`, reason `schema-unknown`), so the way back needs the 0.3.0 image
  **and** the data from before the update. Before you update, take a backup, prove it and set it aside, as
  [Upgrade](docs/guide/backup-restore-upgrade.md#upgrade) steps 12 to 14 say; the way back is
  [Roll back](docs/guide/backup-restore-upgrade.md#roll-back).
- The source refresh holds what a red nightly gate holds (#563): step 3b ([feeders.md](docs/feeders.md), the steps of
  the source refresh) classifies an open proposal with the nightly quality gate, as intake does. In a scope in `auto`
  mode whose gate is red, such a proposal stays held with the exception `quality-gate` where 0.3.0 adopted it at the
  refresh; it waits for a person on the approval page. This holds without any standing policy. Nothing to change in
  `groundnote.json`.

### Added

- The standing discard policy (#555, #556, #562, #563, #564, #565; D480,
  [approval-modes.md §17.8](docs/approval-modes.md)): a person attests it once per scope, and it rejects every held
  proposal, now and later, that matches one of its hits: `duplicate` (held by `contra-duplicate` alone, the same
  statement as a confirmed rule or an older open proposal, which stays), `volume` (`volume` as the first exception, on a
  source whose extraction filed more than the bound up to the proposal) or `volume-any` (the same with `volume` at any
  place among the exceptions, behind `payment` and `external-sensitive` too; it excludes `volume`, `400 hits-conflict`).
  It only rejects and never adopts; each rejection is a decision in the attesting person's name with the reserved reason
  `discard-policy:standing-<id>:<hit>`, and the original stays on every automatic way. Never rejected: a commitment with
  a due date, a proposal a person asked about or about one it took the place of, one with a person's decision, one
  waiting for the judge, one that replaces another. It runs in the approval rerun, at intake and in the source refresh,
  shares the daily limit of 1000 per scope and zone day with the set-bound policy of 0.2.0, and at most one policy is
  active per scope. **Nothing is rejected before a person attests a policy for the scope:** after the update every scope
  works as before, apart from the gate of the source refresh above.
- `groundnote approval standing-discard list|attest|revoke|sample` over `/ops/approval/:scope/standing-discard`
  (`GET`, `POST …/attest`, `POST …/:id/revoke`, `GET …/sample`; docs/cli.md), and the same attestation and revocation on
  `/approval/discard-policies`. Only a person whose grant decides in the scope attests (`403 not-a-person`,
  `403 not-a-decider`): at their own terminal (exit 64 `attest-needs-terminal`, `revoke-needs-terminal`) after the paged
  dry run with its count per hit and with the scope typed again (`409 scope-mismatch`), or on the approval page with
  CSRF and `decide`, whose dry run is a POST and reads at most 5000 open proposals (beyond that "at least"). Refused as
  well: no hit (`400 no-hits`), a second active policy (`409 already-active`), an unknown or revoked one
  (`404 not-found`, `409 already-revoked`). A revocation stops the next rejection; what it rejected stays rejected.
  `sample` draws up to 100 (30 by default) of the proposals a hit would reject now, with a seed it names, reads only and
  is refused while a policy is active. AGENTS.md forbids agents to attest or revoke a standing policy.
- What the standing policy does is visible (#564): `groundnote status --json` carries `scopes[].standing_discards` (per
  policy its hits, state, rejections per hit and per day of the last seven in the instance zone, whether its attester
  still decides, and why an active one halts, `attester-inactive` or `daily-limit`; per scope `behind_fallen` and
  `held_by_bound`); `doctor` `approval-discard` names the day counts and warns on a halted policy and on rejections
  behind a fallen original; `/approval/discard-policies` lists the policies and the fallen originals, and
  `/approval/discard-policies/fallen/<rule>` the rules rejected behind one.
- `groundnote approval rerun --json` answers per hit `discarded`, in a dry run `would_discard` under the active policy,
  and without one `would_discard_unattested` (what an attestation of that hit alone would reject), beside
  `discard_held` (`daily-limit`, `attester-inactive`, `refused`).
- Scope migrations: 0072 (the policy, its revocation and its rejections, append-only, exported, kept by a redaction like
  `decision`), 0073 (the triggers that refuse the reserved reason for a proposal a person asked about or decided, one
  waiting for the judge, one that supersedes and a due commitment), 0074 (the original's guards over an index), 0075
  (the pair key `statement_key`), 0076 (an index on the rejections by rule), 0077 (`volume_anywhere`, only beside
  `volume`).

### Changed

- The answer of MCP `propose_rule`, `POST /v1/proposals` and the extraction delivery (#563): `adoption` gains
  `discarded` and `status` gains `rejected`, with `ref` the rejected version, for a proposal a standing policy rejected
  at intake; the source refresh names such a rule `discarded`. This comes only once a policy is attested; a client that
  checks these values strictly has to accept the new ones.
- `held_duplicates` of `groundnote approval rerun --dry-run` (D481) counts by the policy's own predicate (#556, #565),
  so `same` is what the policy will reject as `duplicate`. New exclusions `same|predecessor-ask`,
  `same|other-exception`, `same|pair`, `same|kept-original` and `similar|predecessor-ask`; `volume.excluded` gains
  `predecessor-ask`, `supersedes`, `kept-original` and `extraction-under-bound`.
- Releases 0.3.0 and 0.4.0 are not published on npm: `npm install groundnote` answers `404`. The runners now install without npm,
  on Linux out of the release image by its digest, elsewhere from a checkout of the tag
  ([runner README, Installation](examples/runner/README.md#installation),
  [First hit on a Linux server](docs/guide/server-first-hour.md) step 9.2, [Extraction](docs/guide/extraction.md)).

### Fixed

- [First hit on a Linux server](docs/guide/server-first-hour.md) after a run on a fresh Ubuntu 24.04 server: step 9.4
  no longer sends you through step 1 of the runner README's Access section, whose `find … -delete` would erase
  `/etc/groundnote` on the encrypted disk; step 9.2 installs Node.js 22 from NodeSource where the distribution ships 18;
  step 7 shows how to copy the key identities off the server; the `at-rest` line is `ok` on the LUKS disk, also in
  [Install with Docker](docs/guide/install-docker.md); the guide names what runs without a Cloudflare account.

## [0.3.0] - 2026-12-07

### Breaking

- The MCP prompt `import_from_connector` stores through the tool `source_store` in step 5 (#531); in 0.2.0 it named
  `groundnote sources add` and `POST /v1/sources`. `source_store` refuses with `source-store-off` (403) in a scope
  without `accept_mcp_sources: true`, and the default is `false`, so the prompt's import fails there after the update.
  Set `accept_mcp_sources: true` in every scope the prompt imports into, or keep importing with `groundnote sources add`
  or `POST /v1/sources`, which need no key.

### Added

- The MCP tools `source_store` and `source_known` (#531): an agent that sees only MCP, such as claude.ai or a scheduled
  Claude routine, stores a `mail` or a `chat` and asks which ids it stored. Only for person grants with the right
  `propose`, and only in a scope with the new key `accept_mcp_sources` set to `true` (default `false`; otherwise
  `source-store-off`, 403). The tool stores through the path of `POST /v1/sources` without `auth`, answers
  `extraction_queued`, refuses a correction (a different text under a stored id is `409 source-conflict`), and one
  `POST /mcp` holds at most 10 `source_store` calls. What the input schema refuses comes as the SDK's "Input validation
  error".
- The scope key `connected_externally` (#533), a list of the channels of `not_connected`, default `[]`: a channel the
  operator declares there, because a connector of the client, an MCP server of their own or a script feeds it from
  outside, is no longer named in `not_connected` of that scope (`search_rules`, `POST /v1/search`, `entity_knowledge`,
  `timeline`, `open_items`). It only changes the display and grants no right.
- Systemd units for the extraction runner and the sample judge on Linux (`examples/systemd/groundnote-runner.*` and
  `groundnote-judge.*`, service and timer) with `examples/runner/claude-with-token.sh`; `examples/runner/README.md`
  describes the setup (#539).
- Operator guides for [connecting your channels](docs/guide/connect-channels.md) (#534) and for
  [the first hour on a Linux server](docs/guide/server-first-hour.md) (#543).
- The npm package `groundnote` with the commands `groundnote`, `groundnote-runner` and `groundnote-judge-runner`, so a
  runner machine installs both runners without a checkout (`npm install --global groundnote`); `release.yml` publishes
  it with provenance after the GitHub Release, and the `ci` job `npm package` installs the packed tarball and starts the
  runners on every pull request. The package carries no embedder: `.pnpmfile.mjs` drops `@huggingface/transformers`
  from its `package.json`, so the install takes about 145 MB instead of about 520 MB and brings neither
  `onnxruntime-node` with its CUDA binaries nor `sharp`; `check-package.sh` fails when one of them comes back. The Docker
  image and a build from source keep the embedder for stages b and c.
- Both runners work behind Cloudflare Access (D495): with `GROUNDNOTE_ACCESS_CLIENT_ID_FILE` and
  `GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE` they send a Cloudflare service token (`CF-Access-Client-Id`,
  `CF-Access-Client-Secret`) on every request in place of the grant token, for a service grant with
  `--access-common-name`; one of the two alone or a grant token beside them stops the start with exit 2. The systemd
  units carry the optional `LoadCredential=` lines, `examples/runner/README.md` the setup and the way back.
- `groundnote setup files` and `groundnote setup service` for a new instance in `cloudflare-access` mode (docs/cli.md
  §5): `setup files` checks every input before it writes, then writes `groundnote.json` and the ops environment file
  (mode 600, a new `GROUNDNOTE_OPS_TOKEN` and `GROUNDNOTE_SESSION_SECRET`, never printed) once, `target-exists`
  otherwise; `setup service` creates the configured scopes, the instance key, a key per scope, a person grant (read,
  propose, decide) and, per `--runner`, the service grant of the extraction runner or the sample judge with its token in
  a new file of mode 600; every target directory is checked before the first write and the first ops call. Neither sets an
  `approval` block, touches Cloudflare, runs a backup or writes the Claude token; `--at-rest attested` needs the day of
  `--attested-at`.
- `groundnote setup service --runner-access-common-name extraction|judge=<client id>` creates the runner's service
  grant for a Cloudflare Access service token (`auth` `access-service`, the client id, only `extract` or only `judge`)
  and writes no token file; a client id that is empty, longer than 200 characters or holds a character outside visible
  ASCII, two client ids for one runner, one client id for both runners, and one runner given both with `--runner` and
  with a client id, are refused before the first ops call
  (docs/cli.md §5). Without it, `--runner` works as before.

### Changed

- A source stored by a caller is judged by its origin first (#535, D494): an owner of `source.feeder` other than
  `feeder:*`, `connector:*` or `service:*` makes it mediated (every source other than `manual`), and its sender is
  external with the basis id `sender-mediated` whatever sender, date or speaker the text claims. That covers
  `source_store`, a person's `POST /v1/sources` and `groundnote sources import` with a person's credential. These
  sources were external before, so no verdict changes; only the stored `sender_basis` is `sender-mediated` instead of
  `sender-feeder-not-service`, `sender-chat` or `sender-jamie`. A mediated source is no author for `two_sources` and no
  operator mailbox, as before. Search heads and `provenance` carry `mediated: true`; the grant id stays out.

### Fixed

- `groundnote-runner --help` and `groundnote-judge-runner --help` (and `-h`) print the usage on stdout and exit 0; with
  `GROUNDNOTE_URL` and a token set, the flag was taken as a scope and started a run.

## [0.2.0] - 2026-12-02

### Added

- The external sample judge (D490): the right `judge` for service grants, `POST /v1/approval/:scope/sample/pending` hands
  out the open items of the weekly sample with a prompt the server renders, `POST /v1/approval/:scope/sample/judgements`
  takes one model answer per item, checks it and stores its class; a repeated delivery stores nothing twice.
- `approval.auto_sample.judge` `{provider, model}` and the switch `approval.scopes.<s>.auto_sample.judge.enabled`, off by
  default; the service refuses to start with `sample-judge-needs-config` or `sample-judge-provider-not-allowed`.
- Scope migration 0071: column `run` of `auto_sample_judgement` with a unique index per run and item.
- The runner of the external sample judge (D491): `dist/extraction/judge-external-main.js` and `examples/runner/judge.sh`
  ask `claude -p` without tools and without the grant token per item and deliver the answer; `groundnote approval sample
  judge-status`, `GET /ops/approval/:scope/sample/judge` and the `doctor` line `approval-sample-judge` show what is left;
  `POST /v1/approval/:scope/sample/pending` leaves out the items the same `run` delivered already.

### Removed

- The unwired sample judge loop of D479 (`judgeSample`, `SampleJudgePort`); `auto_sample_judge_run` keeps its rows.

### Fixed

- Signing with `ssh-keygen -Y sign` no longer ends the process with an unhandled `write EPIPE` when `ssh-keygen` exits
  before it reads the bytes, for example after it refused the key; the signature then fails with the child's exit code
  and stderr, and an exit 0 without all bytes delivered gives no signature (#517).
- The check before quoting (D408) no longer returns heads as `failed:timeout` that its port answered in time when the
  event loop stalls past both deadlines: the grace of 100 ms now starts at the port's abort (#515).

## [0.1.0] - 2026-11-28

The first release. Groundnote is early: the API may still change.

### Breaking

- The key-holder channel's tasks carry the required field `maps`: the answer of `GET /keyholder/v1/verify` and of
  `GET /keyholder/v1/requests` lists the stored `SealedResealMap`s of the version verbatim, from generation 1 to the
  served blob, empty for generation 1 (architecture.md §16.19 4j-2, j8, decided by the coordinator, 2026-11-18).
  Update the host and every always-on holder together: a holder refuses the tasks of a host of the other version (its
  verification round fails with `sealed-holder-channel-failed`, a release request is logged as `holder-release-poll`
  and never decided), so nothing is verified or released until both run the same release. The holder
  checks each map with the `signing_key` of the always-on holder of a pinned standard epoch that signed it: a
  confirmation of an earlier blob carries over to a re-sealed one only through the chain, the hash pin follows it in
  the release's commit, and the date pin takes the statement's hash through it; a broken chain is
  `sealed-release-hash-pin` on release and `sealed-dates-mismatch` on verify. The host counts a signer's confirmation
  of an earlier blob for the current one when the stored chain links them, so a re-sealed version is no longer
  `pending`. On the holder `sealed-release-hash-pin` now goes out once per operation and code, as the other alarms a
  host can raise without a signature (j2), and a journaled denial of a decision always has its outcome (j1).

- The always-on holder's hello (`POST /keyholder/v1/hello`) carries the required field `release` (`on` or `off`,
  whether the holder made its wiring of release), and the host refuses a hello without it (architecture.md §16.18
  4i-6c, k3, decided by the coordinator, 2026-11-18). Update the host and every always-on holder together: a holder
  of an earlier version gets `400 validation-failed` on its hello from this host, and a holder of this version gets
  the same from an earlier host, so its polls fail with `sealed-holder-channel-failed` until both run the same release.

- Key-holder channel: the hello (`POST /keyholder/v1/hello`), the poll (`GET /keyholder/v1/requests`) and the signed
  `SealedReleaseOutcome` carry the head of the holder's journal (`journal_lines`, `journal_sha256`, `journal_prev`,
  with `state_id`), required (architecture.md §16.18 4i-4a, decided by the coordinator, 2026-11-18). Update host and
  holder together: a holder of an earlier version gets `400 validation-failed` on its hello from this host, and a holder
  of this version gets the same from an earlier host. Ops migration 0045 keeps two heads per holder and `state_id`,
  the greatest of its outcomes and the greatest of its hellos and polls: an outcome from the spool below a later poll's
  head is taken, a hello or poll is checked against the greater of both. A head that steps back, and a head of a
  `state_id` the holder had before another, is logged as `sealed-holder-journal-behind`, refuses the holder's outcomes
  with `409 sealed-outcome-journal-behind` and its polls with `409 sealed-holder-journal-behind` under that `state_id`
  for good, and every change of a holder's `state_id` is logged as `sealed-holder-state-changed`.

- Stage b offers only IBM's granite-embedding r2 (Apache-2.0); `bge-m3` (BAAI) and `qwen3-embedding-0.6b` (Alibaba) are
  removed without transition (models of Chinese origin, D443). The default of `search.semantic.model` is now
  `granite-embedding-311m-multilingual-r2`; `granite-embedding-97m-multilingual-r2` stays an option. A configuration
  that names a removed model fails at start with `search.semantic.model: "bge-m3" is no longer supported (model of
  Chinese origin); use "granite-embedding-311m-multilingual-r2"`, and `groundnote model fetch --model bge-m3` is a usage
  error. Before the update, set `search.semantic.model` to the new model (or remove `model`) and fetch it with
  `groundnote model fetch --model granite-embedding-311m-multilingual-r2`; at the first start the stored
  1024-dimension vectors of every scope are re-embedded in the background (768 dimensions), and until then stage b
  finds only the rules already re-embedded. Last-token pooling, used only by Qwen, is gone.
- The container image runs on Debian 13 (`debian:trixie-slim`, glibc) instead of Alpine (musl), so the local
  embedding model of stage b loads in it: `onnxruntime-node` ships only glibc builds, and on Alpine
  `@huggingface/transformers` failed to load. The image still runs as uid 10001 with `/data`, `/backups` and `/keys`
  at 0700; its system packages are `libstdc++6`, `sqlite3`, `age`, `openssh-client` and `ca-certificates`, and no
  file in it keeps a setuid or setgid bit. The model is not in the image: fetch it into the data volume once with
  `docker exec <container> groundnote model fetch`. A derived image that ran `apk` must use `apt-get`.
- A PDF attachment is parsed in a short-lived process of its own instead of a worker thread of the service, started
  with an empty environment and Node's permission model (it may read only the pdf.js package). It keeps its time and
  memory bounds itself and exits at its first answer. Under glibc the service kept the memory of stopped parses (about
  0.45 GB after two PDF bombs); now it keeps nothing, and the parsing process takes up to about 0.35 GB while it reads.
  Node.js 22.13 or newer is required (`engines.node` `>=22.13`), the first 22.x with `--permission`.
- The always-on holder's hello (`POST /keyholder/v1/hello`) carries the required field `integrity` (`on` or `off`), and
  the host refuses a hello without it: update the host and every always-on holder together, or the holder's polls fail
  with `sealed-holder-channel-failed` until both run the same release (architecture.md §16.16 4f-1e-2b-2).

- A mail is a valid source with text or with at least one attachment with readable text, and its subject is optional
  (`source.title` may be `null` for a mail; D412). A mail with neither is refused by `POST /v1/sources` with
  `422 mail-no-text` (was `400 validation-failed` for a missing `text`), and so is a mail whose `text` holds only
  spaces and whose attachments hold no readable text (was stored). The route judges the text after Paperless filled
  the attachments. Feeders store a mail whose body is blank but whose PDF has a text layer (Graph, Gmail, IMAP);
  `sources import` reads no attachment text and still refuses such a mail. Scope migration 0035 lets
  `source.title` and `source_version.title` be NULL for a mail; a tombstone keeps a NULL title NULL. Extraction reads
  an attachment with wording (`text-layer`, `ocr`), and a quote from it passes the quote check (D414); an image
  `description` is never read, so a mail whose only readable attachment is one is stored and its job ends `empty`.

- Part of prompt `p3`: a mail's attachments are extracted (D414, lifts D313). The paragraphs of each attachment
  with wording (`text-layer`, `ocr`; never a `description`) follow the mail text as segments without speaker, up to
  40,000 characters per mail; what lies beyond is named in the prompt (`ATTACHMENTS NOT READ IN FULL`), the log line
  `extraction-attachments-cut` and the job outcome (`attachments_not_read`). The system prompt explains both frame
  lines: the segments under `ATTACHMENT <n>` have no speaker, so neither sender nor participant said them, and are
  quoted like any other; about an attachment named under `ATTACHMENTS NOT READ IN FULL` nothing is claimed. A quote
  that stands whole in one such attachment passes the quote check, also from an agent, and always goes to a person,
  whether quote support is on or off and in every mode (also `autonomous`), and so does a resolution whose
  `rationale_quote` stands in one; a quote over the seam of mail text and attachment does not. This state is released
  only together with #61: both carry `p3` and its `profile_hash`. Attachment
  text, OCR of scanned documents included (for example an identity card in an attachment), now goes to the extraction
  provider, bounded only by `providers_allowed` per scope until the vault (sealed vault, detection at intake) exists. Contract: `ContextPack.segments[]` gains the optional `attachment`,
  `ContextPack` the optional `attachments_not_read`, `ExtractionOutcome` `done`/`empty` the optional
  `attachments_not_read`. An external runner with an older strict schema refuses such a claim: update it with `p3`.
- Extraction prompt `p3` (D413): `profile_hash` changes, so every scope with extraction on extracts its sources
  again under the new profile; open jobs of `p2` end as `failed(profile-replaced)`. The frame names a sender who
  speaks every segment of a window once (`SPEAKER of every segment:`), marks the extracted source's blocks
  `source=src` instead of its message id, and folds a run of three or more equal hidden characters into one
  `[U+XXXX×n]` (`[U+XXXX×n spaced]` when whitespace stands between them), which a quote may carry and which
  reads back as the stored text, up to whitespace the quote checks collapse anyway. The system prompt asks to answer
  again every entry of PREVIOUS ENTRIES that the new version still carries. Other prompts (judges, MCP) are
  unchanged. On 24 real mails the user prompt shrinks from 154k to 85k characters (−45 %), the cost per mail over the
  API by 48 %. The system prompt and the details guide state each coupling of the details fields (a
  fact or trait value only with a trait key, else both null), and a refused refinement names its fixed message in
  the remedy (`schema-custom (key and value are set together)`); under `p2`, 13 of 24 mails needed a retry, 25 of
  26 issues a value without a key.
- Notion connectors no longer feed the extractor by default (D407): `connectors[].extract` takes `"all"` or `"off"`,
  default `"off"`, read from the connector that fed a page. A boolean is refused at start with a message naming the new
  value. Migration: replace `extract: true` by `"all"` and `extract: false` by `"off"`, or drop the key to stop
  extraction from Notion; jobs already queued for Notion pages end as `skipped(connector-extract-off)` at their claim.
  Switching to `"all"` later extracts every new version, but not the versions skipped meanwhile; the backfill does not
  revive `skipped` jobs. Open proposals from Notion pages stay in the queue until a person decides them.
- Search answers show passages of Notion pages (D404): a bundle's `head` is either an entry head as before or a
  passage head with `kind: "passage"`, `ref` `source/notion:<page>@<version>#<passage>`, page `title`,
  `heading_path`, `text`, `freshness` (`state: "unchecked"`, `edited_at`, `checked_at`, `reason`), page link and
  ranks; one passage per page heads, further hits of the page are the group `passage`, entries resting on the page
  the group `source`. The compact form has `CompactPassageHead`, and its size cap cuts a passage's `text` like a
  quote. `kinds` takes `passage`; no passages with `relation`, `entity`, `as_of`, kinds without `passage`, or a
  search that serves a message. Feedback on a passage names its scope: `{ref, scope, verdict}`. Stage c scores
  passage heads in the same call as entries (D405). Migration: a client that reads `head.status`, `head.source.quote`
  or other entry fields checks `head.kind !== "passage"` first; nothing to do on the server.
- A passage head's `freshness` is a union by `state` (D408): `checked` and `stale` with `checked_at`, `failed` with a
  `reason` code (`timeout`, `budget`, `rate-limited`, `unreachable`, `auth-failed`, `token-missing`, `gone`, `untracked`,
  `no-connector`, `invalid`, `internal`, `http-<status>`), `unchecked` with `reason` `off`, `beyond-limit`, `proactive`
  or `settling` (Notion names no newer edit, but the stored read came within two minutes of the edit; the page is read
  again);
  the bundle `line` names the state. `stages` has a fourth member `check`. Migration: `reason: "not-checked"` is gone,
  read `unchecked` with `off` or `beyond-limit` instead; a client that parses `stages` strictly accepts `check`; treat a
  passage as confirmed current only when `freshness.state` is `checked`.
- Notion segments keep their heading path (D402): scope migration 0031 adds `heading_path` to `source_segment` and
  `source_version_segment`, the export format becomes `groundnote-export/2`, and `changes` of a source version knows
  `headings`. Migration: nothing to do; after the update every Notion connector reads each page once more, and a page
  with headings gets one new version with `changes: ["headings"]`, which starts no extraction and no refresh. A
  reader of exports or of `changes` that checks for known values must accept the new ones.
- A Notion token (`token_env`), webhook secret or root belongs to one connector (D401). A config that names one in two
  connectors, in any scope, or `workspace` beside other roots is refused at start (`connector-token-shared`,
  `connector-webhook-secret-shared`, `connector-root-shared`, `connector-root-duplicate`, `connector-workspace-not-alone`),
  as are two variables holding the same token value. Migration: create one internal connection per scope in your own
  Notion workspace, give each connector its own `token_env`, and share with each connection only its scope's roots.
- An enabled extraction whose model has neither `memory.extraction.price` nor a list price (older Claude ids, a
  `local` or `openai` model) is refused at start (`extraction-needs-price`). Set `price`; a local model that costs
  nothing takes `{"input_usd_per_mtok": 0, "output_usd_per_mtok": 0}`.

- `at_rest: {"kind": "volume"}` is required in `groundnote.json`; without it the service does not start
  and `sqlcipher` is refused. Put the data directory on an encrypted volume first.
- `backup.retention_days` is required: approval pages name it as the erasure deadline.
- Copies are encrypted (`*.sqlite.age`, `ops.sqlite.age`); a plaintext copy is refused on fetch
  (`copy-not-encrypted`). The next `groundnote backup run` writes the `.age` copy and names the
  plaintext one, which you delete by hand. An operator's own `sqlite3 .backup` no longer counts as a
  copy.
- Exports and nightly archives are `*.tar.gz.age`, encrypted to the scope key only, and answer
  `application/octet-stream`; a person who holds no identity cannot read one. Old plaintext `.tar.gz`
  fail `groundnote doctor` (`backup-encrypted`) until you delete them.
- Without `GROUNDNOTE_KEY_DIR` and keys (`groundnote key create`), backup runs, probes, verifies and
  exports fail with `key-missing` and no dead-man ping is sent. Reads keep working.
- The container image sets `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1`: `/backups` and `/keys` need volumes, or
  the start and the backup run are refused.
- `groundnote restore` applies the newest journal and refuses without one (`journal-not-newer`);
  `--accept-lost-tombstones` restores with a warning.
- Read answers gain a `Redacted` shape (`{ref, redacted: {at, category}}`), writes to a redacted target
  answer `409 redacted`, and redacted columns hold a marker instead of their text.
- A new right `redact`, for persons only: no existing grant holds it, and nobody can erase until a person
  gets it (`groundnote grants add`).
- A copy needs its `.mac` next to it as proof that a holder of the key wrote it. A copy without one is refused
  on restore, probe and verify (`copy-unauthenticated`). Move the `.mac` along with its copy, and run `groundnote backup run` once after the
  upgrade so every copy has one.
- A copy whose schema differs from what the migrations of its version produce is refused (`schema-unexpected`)
  before anything of it runs.
- A copy that is not the one `groundnote backup run` recorded fails the check `copy-current` with
  `copy-replaced`. Replacing a copy by hand therefore fails the next probe until the next `backup run`.
- `groundnote backup run` now fails with `key-missing` and leaves the copy in place when the identity of the current
  key cannot be read or does not fit its recipient.

### Added

- Discard policy the person attests once (#412, D465): `groundnote approval discard-policy draft|withdraw|list|attest|revoke|apply`
  and `/approval/discard-policies?scope=<scope>`. A policy rejects held proposals whose first mandatory exception is
  `volume` under the current ruleset (filter: source ids, source kind, kind, proposed before a day; no free text), never
  adopts. Only a person attests or revokes it, at their own terminal with the scope typed or on the approval page with
  CSRF and `decide`; the attestation stores the person, the policy hash, the dry-run count and the set they saw, and
  another count (`409 dry-run-mismatch`) or set (`409 match-changed`) is refused. It rejects only that set (#432). Its
  reason `discard-policy:<id>` is reserved; a draft can be withdrawn; the rule page and the export name the policy. The hourly tick or
  `apply` rejects one page of 200 per policy, each a decision in the attesting person's name (`discard-policy:<id>`), at
  most 1000 per scope and zone day; `--dry-run` stores and logs nothing. The weekly list and `doctor`
  (`approval-discard`, a warning while a policy halts) show what each policy rejected. Scope migration 0068 (append-only, exported). AGENTS.md forbids
  agents to attest or revoke a discard policy.
- Autonomous approval, stage 3, part 2 (#404, D455): `groundnote approval rerun <scope> [--dry-run] [--after <seq>]
  [--json]` through `POST /ops/approval/:scope/rerun` classifies the open, never-decided proposals of a scope again under
  its current approval settings and adopts those whose outcome is now `auto`, a trust ground first, then the mode. This is
  the third exception to "a proposal that went to review is never adopted later" (approval-modes.md §2). Mandatory
  exceptions, an open conflict, a commitment with a due date, a class set to `review`, a person's dismissed ask and the
  daily limit hold a proposal; adoptions count against `max_auto_per_day`. `--dry-run` stores and logs nothing and names
  what the run would adopt. At most 200 proposals a run, `next_after` names the next start. Scope migration 0066 adds the
  journal `approval_rerun` and `approval_rerun_adoption` (append-only, exported) and admits the copy reason
  `policy-rerun:reclassify`. Set `approval.proposal_ttl_days` to `null` before switching a scope's mode, so the backlog
  does not expire before the rerun reads it.
- `groundnote approval rerun <scope> --dry-run` counts the held proposals' reasons under the current ruleset (#404 way B,
  D464): `held_exceptions` per mandatory exception (every exception of a proposal, not only the first),
  `held_without_exception` and `held_patterns` per pattern id, ids and counts only, in the JSON answer, in the text
  output (`now held <n>: …`) and in the real run, which writes nothing more for them. Held proposals keep their stored
  classification; the approval page and the stored reasons show the old reasons until the proposal is stored again; the
  current reasons are counted by `--dry-run`. No schema change.
- The always-on holder's key generator (architecture.md §16.5, D454): `deploy/holder-keygen/groundnote-holder-keygen.swift`
  makes a Secure Enclave key usable after the first unlock without Touch ID, writes it in `age-plugin-se`'s identity
  encoding to a new file of mode 0600 and prints the holder's `age1tag1…` recipient. The stock `age-plugin-se` decrypts
  with it while the screen is locked, which a key of `age-plugin-se keygen` cannot (`OSStatus -25308`). Existing
  instances: an always-on holder enrolled with an `age-plugin-se keygen` key stops decrypting whenever its machine
  locks the screen. Enroll a new holder (new holder id, new `auth_key`, the generator's recipient; a key is accepted
  only once), name it in the next standard epoch of each scope, then `keyholder disable` the old one; values sealed in
  earlier epochs stay readable only for the recipients of their own epoch, since the new holder cannot re-seal them
  (docs/guide/keyholder-channel.md).
- The same statement from another source corroborates its head instead of filing a proposal of its own (E-008 V8,
  D452, architecture.md §17.4): the extraction's proposal answers `corroborated`, a code-written link
  `source/<new> corroborates rule/<head>` counts at once in the head's `evidence.sources`, and a second run of the same
  mail answers `duplicate`. Each month's payment duty with its own `due` stays its own entry; agent proposals are not
  matched (D351). Scope migration 0064 lets `extraction_entry` end `corroborated`.

- Re-seal under `keyholder run` (architecture.md §16.19 4j-4, D444): with the `release` block and the own unwrap the
  always-on holder re-seals the `standard` values of each scope it serves to its newest pinned standard epoch, at its
  start and after each pin of a standard epoch, once the poll round ended; a halted run is not continued, the next pin
  or start takes what is left. New notifier events `sealed-reseal-started`, `sealed-reseal-skipped` (code and count),
  `sealed-reseal-ended` (count) and `sealed-reseal-halted` (reason); an event's `count` may now be 0 or 1. Without the
  block nothing is re-sealed, whatever `integrity_gate` says. The holder's guide `docs/guide/holder-release.md` (test
  instance only) describes the re-seal and the three residuals of the always-on holder's machine, which SECURITY.md
  names too.

- Re-seal on the host (architecture.md §16.19 4j-1, D444): scope migration 0054 adds `sealed_reseal_run`,
  `sealed_reseal_run_end` and `sealed_reseal_map`, append-only and exported with every column; a blob above
  generation 1 is refused without the holder-signed map from the generation before it. The key-holder channel takes
  `POST /keyholder/v1/reseal/{start,blob,end}` from the always-on holder of the standard sealing head, each statement
  checked with its `signing_key`. No holder sends a re-seal yet; nothing changes for an existing holder.

- Re-seal on the holder, not yet called (architecture.md §16.19 4j-3, D444): `src/holder/reseal.ts` runs one re-seal
  of a scope to the holder's own newest pinned standard epoch, only with the `release` block and only while no stop
  stands, the state is not fresh and the integrity gate answers `ok`, each read again before every blob. Each blob
  runs in a turn of the release decisions: hash pin and date pin before the decryption (otherwise skipped with its
  code), the own unwrap, `age` through pipes to the own pinned set (`src/holder/encrypt.ts`), the plaintext zeroed, the
  map signed, the hash pin followed before the upload. `keyholder run` does not call it yet (4j-4); nothing changes for
  an existing holder.

- Release on the always-on holder (architecture.md §16.18 4i-6c, D444): with the `release` block in
  `groundnote-holder.json` (and the integrity gate and the own unwrap) `keyholder run` asks the host for release
  requests in a loop of its own, one at a time, decides each, journals it and hands the value to its sink, an
  `endpoint:<id>` of the block or `caller`. After a denial, and after an empty answer the host gave before its wait,
  it waits a minute before it asks again. Without the block it asks for nothing, as before; no example or deploy file sets it. `keyholder list` shows `release on`, and doctor's
  new row `sealed-holder-release` warns while a holder says so. The guide `docs/guide/holder-release.md` (test
  instance only) stays in the repository.

- Scope of the sealed store in this release (architecture.md §16.14, §16.15): sealing to key holders with the
  always-on holder, the signer tool and the direct path for revocations, for test instances only. It ships
  without the interactive holder: its window and local socket, `lock` and `delete`, intake and the DMS, `display` and
  `restore` follow in a later release. Until then no software answers for an interactive holder, so
  `groundnote sealed revocations status` names every interactive holder as without a receipt and exits 1. The always-on
  holder pins a new epoch signed by an online signer only after an interactive holder's confirmation, which no
  software gives yet, so such an epoch stays unpinned and the holder keeps the one before; sign a new epoch of this
  release with the recovery signer, which the holder pins at once (§16.14 P4). The `sealed` block stays out of a
  production `groundnote.json` until the store is complete.
- MCP release tools of the sealed store (architecture.md §16.15 5e, D440): `sealed_release` `{ref, operation, sink,
  version?}` and `sealed_release_status` `{ref, release_id, wait?}` ask and read a release as
  `POST /v1/sealed/:scope/:sid/releases` and `GET /v1/sealed/releases/:rid` do, through the same functions. A value
  released to `caller` comes back once, only in the `sealed-value` block of the structured content, marked untrusted and
  `do-not-store`; the text names ref, kind, origin and signal ids, never the value. A document is never released through
  MCP (`sealed-document-not-mcp`, 5g), nor a value that is not text (`sealed-value-not-text`, it stays for the api
  fetch). The MCP server now lists 24 tools.
- New right `sealed-release-mcp`: both release tools need it beside `sealed-release`, on `mcp` only. It is given to a
  person grant by name (`grants add --kind person --rights …,sealed-release-mcp`), held by no grant by default, and never
  by an agent or service grant. `doctor` names each grant that holds it (`sealed-release-mcp`).

- No document travels through MCP (architecture.md §16.15 5g, option A of spike S7): the description of `sealed_create`
  now says that a person seals a document from its own file with `groundnote sealed create --file` or
  `POST /v1/sealed`, never through MCP; its strict input refuses a document field as before.

- MCP read tools of the sealed store (architecture.md §16.15 5c, D440): `sealed_list` `{scope, subject?, kind?, after?}`
  and `sealed_resolve` `{ref}` (the scope from the ref) answer what `GET /v1/sealed` and `GET /v1/sealed/resolve` answer,
  through the same functions, for a person grant with `read`; agent grants are not served them. Their descriptions, and
  the text of an answer holding a day, say that the days are stated by the host and checked only by
  `groundnote sealed dates`. No answer holds a value, label or name. The MCP server now lists 22 tools.

- Host readers of the sealed store (architecture.md §16.15 5b, D440): `GET /v1/sealed?scope=&subject=&kind=&after=` lists
  `SealedMeta` 50 per page, one item per entry of its last confirmed version (its newest where none is), and for
  `subject=entity/<id>` also the entries of the entities merged into it, whose ids `merged_from` names;
  `GET /v1/sealed/resolve?ref=` answers `SealedMeta` of one ref, without `@n` of the last confirmed version and
  `409 sealed-pending` without one. Both on the api channel with the right `read`, closed to agent grants. `status`,
  `confirmed` and `current` of `SealedMeta` now follow the signer events (§16.6); `SealedMeta` is a strict Zod schema
  with `MediaType` for a document's media type. No answer holds a value, label, name, blob hash or signer.

- The sink `caller` of a release (architecture.md §16.17 4g-4, D442): the key holder sends the value as the raw part of a
  frame beside its signed outcome on `POST /keyholder/v1/outcomes`; the host holds it in memory only, at most 4 values
  per grant and 64 on the instance, and zeroes it at the one fetch, after `sealed.release.delivery_ttl_s` (new, default
  30 s, at most 120) or at shutdown. The first answer of `POST /v1/sealed/:scope/:sid/releases` or `GET
  /v1/sealed/releases/:rid` to the requesting grant carries the value as bytes with `Cache-Control: no-store`; a later
  one is `410 release-consumed`. The value is never stored, logged, exported or put into JSON. No holder serves
  requests before 4i.

- Release paths of the key-holder channel (architecture.md §16.17 4g-3, D442): `GET /keyholder/v1/requests?wait=` hands
  one open request at a time to the always-on holder of the served blob's epoch, with the signed operation, its
  revocations, the signer's newest confirmation and the version's dates as stored, and its `expires_at`; one open poll
  per holder. `POST /keyholder/v1/outcomes` and `/keyholder/v1/deliveries` take the holder's signed outcome and report
  only from the holder the request was handed to, signed with its `signing_key`, under the channel's spawn budget. An
  outcome ends a waiting `POST` or `GET /v1/sealed/releases/:rid?wait=` at once. No holder serves requests before 4i.

- Release routes on the host (architecture.md §16.17 4g-2, D442): `POST /v1/sealed/:scope/:sid/releases` (api, right
  `sealed-release`) checks a request in the host order of §16.8 (operation of the scope, signed, open, not revoked or
  exhausted; the ref and the version asked against the signed ref entry; requester; sink; a host cap of 20 requests per
  grant and scope in 24 hours; the entry and version state, only with `read`; a locked entry and a blob of a voided
  epoch; `503 holder-unavailable` for `display`, `restore`, `caller` and a blob whose epoch names no always-on holder),
  stores it and waits up to `sealed.release.auto_wait_s` (new, default 20 s, at most 30) for the key holder's outcome.
  `GET /v1/sealed/releases/:rid?scope=&wait=` answers the status to the same grant only (`404 release-unknown` otherwise,
  before any wait); `GET /v1/sealed/releases?scope=&from=&to=` is the audit for `decide` on the approval channel. At
  most 4 requests of a grant wait at once.
  `remaining_releases` of `GET /v1/sealed/operations/:op` now subtracts released and open requests.

- Storage, reader and single writer of release on the host (architecture.md §16.17 4g-1, D442): scope migration 0051
  adds `sealed_release`, `sealed_release_outcome`, `sealed_release_delivery` and `sealed_event`, append-only by trigger,
  one outcome and one report per release. `src/sealed/events.ts` reads a version's status, its signer confirmation with
  the greatest `at` and whether that still matches the current subject and confirmed label; a policy confirmation is
  never releasable outside `display`. `src/sealed/releases.ts` is the only writer of the three release tables: it stores
  a request with the served blob and epoch, takes a holder's outcome or report only from the authenticated holder,
  signed with the `signing_key` of its entry in the blob's epoch, once, and marks a request `expired` five minutes after
  `expires_at`. No route or channel path calls it yet. The export carries the release tables with every column and
  `sealed_event` without `statement` and `signature`; the format stays `groundnote-export/4`.

- The reader's check of the days (architecture.md §16.14 4e-4, D434): `GET /v1/sealed/dates?ref=<ref>@<n>` (api,
  right `read`; `409 sealed-off`, the 403, `400 ref-invalid`, the grant's scope and `503 scope-locked`, `409
  sealed-scope-off`, only then `404 sealed-unknown` or `version-unknown`; no spawn, the access line without a ref)
  answers the two days, `origin`, hash, tier and epoch of the blob of generation 1 and the stored `SealedDates` or
  null (`SealedDatesView`). `groundnote sealed dates <ref> --instance <name>` checks the statement on the operator's
  machine against its own pin of the strict chain (canonical bytes, instance, version and days, the epochs from the
  own pins, the signature) and pins what its first look saw per (sid, `n`) in `dates.jsonl` of the pin store, read
  again under its lock: exit 0 bound or no day, 1 a failed call, `sealed-pin-behind` or a pin store code, 3 the alarm
  `sealed-dates-mismatch` (also a `404` of a pinned version) or `sealed-instance-mismatch` with the pin unchanged, 4
  `sealed-dates-unbound` for a day the host states without a statement. `sealed create` pins its own version from
  its own signed data after the `201` and compares the answer with it (the alarm with `reason` `answer`, exit 3, the
  blob stored); under `--json` every end other than exit 0 prints one line `{error, message, stored}`, after the
  `201` with `ref` as `groundnote:sealed/<scope>/<sid>@1`.
- Verification on the always-on holder (architecture.md §16.14 4e-2, D434): `groundnote keyholder run` takes the
  blobs of `GET /keyholder/v1/verify` one at a time in its poll, also while a stop stands, and checks each in memory:
  date pin, its own set, blob hash, structure, kind floor and the signer's `SealedDates` before it decrypts, then the
  own unwrap with `age -d -i <identity>` (environment `PATH` only, 60 s, stdout bounded at `size_bucket`, no `-o`, no
  temporary file, the plaintext zeroed), the envelope field by field, and a signed `full` attestation with `ok` true
  or false. Holder alarms `envelope-mismatch`, `sealed-blob-floor`, `sealed-blob-unwrap`, `sealed-blob-decrypt-bound`,
  `sealed-blob-fields-changed`, `sealed-blob-mismatch`, `sealed-blob-set-unpinned`, `sealed-dates-mismatch`, the
  structure codes of `checkBlobStructure` (`sealed-blob-header`, `-stanza-type`, `-stanza-shape`, `-stanza-count`,
  `-recipient-types`, `-unknown-tag`, `-tag-twice`), `sealed-blob-set-pin-overdue` (a set unpinned for 24 hours) and
  `sealed-verify-transient` (the third passing failure of one blob, signed `ok: false`; only a missing plugin, a failed start and a time limit are passing, any other failure of `age` is a finding); a statement naming a strict epoch above the
  holder's pin defers the blob with the event `sealed-dates-pin-behind`. The holder file gains `identity` (0600) and
  `age` `{bin, plugin}` (`sealed-age-missing`, `sealed-age-untrusted`) and `heartbeat.fail_url`; a holder whose check
  fails runs without verification and shows it: alarm `sealed-holder-verify-off` every 5 minutes, `verify` in hello,
  doctor `sealed-holder-verify-off` (fail), the heartbeat to `fail_url` or withheld; its
  state gains the core file `date-pins.json`, so a state of 4d-2 needs `keyholder reset-state`. `GET
  /keyholder/v1/verify` takes `skip=<scope>/<sid>@<n>,…` (1 to 16 refs, form only, foreign refs ignored).
- Signed days of a sealed version (architecture.md §16.14 4e-1b, D434): `groundnote sealed create` signs `valid_until` and `document_date` as a `SealedDates` (namespace `groundnote-sealed-dates`) with `--key`, a signer key of the pinned strict epoch, outside any SSH session, checks the signature against its pin and sends it beside the blob; `--key` goes exactly with a day. `POST /v1/sealed` checks the statement for a client's blob before `ssh-keygen` (`400 sealed-dates-unsigned`, `400 sealed-dates-mismatch`, `400 sealed-statement-future`, `409 sealed-dates-epoch` for a strict epoch unknown or voided by a rebase), then the signature within a spawn budget of one place per grant and four per instance (`503 sealed-busy`, `Retry-After: 10`); `commitSeal` rereads the epoch in its transaction and stores the statement in the new append-only table `sealed_version_dates` (scope migration 0048), which the export carries with every column under `groundnote-export/4`. `GET /keyholder/v1/verify` serves the statement as `dates`. Doctor adds `sealed-dates-unbound`. The holder's check comes with 4e-2.
- Verification on the host (architecture.md §16.14 4e-1, D434): the key-holder channel serves `GET /keyholder/v1/verify`, one blob of the holder's chains without its full attestation, oldest first, with the fields the host stores, and takes `POST /keyholder/v1/attestations`. `src/sealed/attestations.ts`, the only writer of `sealed_blob_check`, stores a `SealedAttest` only from the holder the channel authenticated, signed with the `signing_key` of its entry in the signed set the blob was sealed to (never the `auth_key`), for the current blob with the stored hash (`400 sealed-attest-invalid` with a reason, the signature codes, `409 sealed-attest-exists`); `verified` of `SealedMeta` follows. Doctor adds `sealed-unverified` (warn after 24 hours, fail after 7 days), `sealed-verify-failed` and `sealed-blob-partly-readable` from the new ops route `GET /ops/sealed/:scope/verification`. An attestation is never a reason to release.
- The always-on holder process (architecture.md §16.14 4d-2, D434) on the holder's own machine, with its own file
  `groundnote-holder.json`: `groundnote keyholder run` holds the lock of `state_dir`, checks its rights and layout,
  starts fresh with a new state id in an empty directory and never over a corrupt one, pins the host's channel key by
  the SHA-256 of its SPKI (`sealed-channel-key-mismatch`, nothing sent), says hello, pins its chains through
  `verifyNextEpoch` and `pinDecision` (`sealed-chain-fork` keeps the pin), watches the holder stop, sends
  content-free notifier events (spooled while the notifier is down) and a plain GET to the dead-man URL every
  5 minutes. The lock names process, machine and boot; a lock of the same machine's earlier boot is cleared under a
  guard (`sealed-holder-lock-cleared`), any other stays busy. `keyholder first-use` bootstraps a scope after the
  comparison with `--expect` and ends in `sealed-first-use-no-bootstrap` when it pins none; `keyholder stop` sets a
  stop whether or not `run` holds the lock; `keyholder resume` lifts it only with the service stopped and removes
  exactly the stops it read; `keyholder reset-state` after a restore of `state_dir`. It releases nothing yet (4i).
  No migration, no key of `groundnote.json`.
- `groundnote extraction backfill <scope> --cut` (D438) queues again, under the current profile, the mails a job read
  only in part: jobs ended as `failed(token-limit:<n>)` and `p3` results that name `attachments_not_read`, nothing
  else: it no longer runs the plain backfill beside (versions without a job, jobs a fault ended), and it goes without
  `--expired`. `--dry-run` answers what a call would queue, the tokens its claims would grant by the estimate and their
  cost at most (`dry_run`), and keeps nothing. The old `p3` job stays as the history of its version; a second call queues nothing. A token-limit job stays failed while the
  limit of its kind is no higher than the one it ran into (`cut.token_limit_held`). A job queued again in place, also
  the rerun of a `secret-detected` rejection and a job `backfill` revives, starts a new token pass (scope migration 0047): its earlier usage no
  longer counts against its grant. The answer counts the queued jobs per reason under `cut`; the `doctor` remedy of `extraction-token-limit` names the switch. Run it once
  per scope after the update, after raising the limit if `extraction-token-limit` warns ([extraction guide](docs/guide/extraction.md#queue-again-the-mails-read-in-part)).
- Signer tool `groundnote sealed op new|show|sign|revoke` (architecture.md §16.14 4c, D434) on the signer's own machine:
  `sign` checks the draft against the local pin store and the own revocations (canonical bytes, instance with the alarm
  `sealed-instance-mismatch` and exit 3, refs in scope, the lifetime of 7 days against its own clock, the redaction
  marker, a locked or deleted sid, the signer in the pinned strict epoch), shows only the signed values with control and
  bidi characters made visible and `not_after` in UTC and Europe/Berlin, asks `ja`, signs with `ssh-keygen -Y sign -n
  groundnote-sealed-op`, never in an SSH session, and checks the signature locally before it is sent; `revoke` keeps
  every `revoke-op` under `sealed-signer/<instance>/<scope>/` and warns until every holder has sent a receipt (4h).
- Sealed operations on the host (architecture.md §16.14 4b, D434), off without the `sealed` block: the right
  `sealed-release` on `mcp` and `api`, the config keys `sealed.purposes` and `sealed.release.operation_max_days` (1 to 7,
  default 7), scope migration 0046 (`sealed_operation`, `sealed_operation_signature`, `sealed_operation_revoke`,
  append-only) and the routes `POST /v1/sealed/operations`, `GET /v1/sealed/operations/:op`, `POST
  /v1/sealed/operations/:op/signature` and `/revoke`. The host sets kind, subject and labels from the store, scans the
  purpose note for secrets and injection signals (`422 purpose-sensitive`) and checks a signature or a `revoke-op` only
  against the strict sealing head. No MCP tool before PR 5.
- Key-holder channel on the host (architecture.md §16.14 4d-1, D434, D439), closed unless `sealed.channel.listen` names a
  private address: `groundnote keyholder channel init` writes its TLS key and self-signed certificate into the key
  directory and prints the SPKI pin; the service only reads them and listens with TLS 1.3. A channel message signs `{v,
  instance, holder, method, path, body_sha256, at, nonce}` with the holder's `auth_key` under
  `groundnote-sealed-channel`; the host binds every field to the request, resolves the holder by the id the message
  names and runs every check that needs no process before `ssh-keygen` (`401 keyholder-auth`, `503 keyholder-busy`).
  Routes `GET /keyholder/v1/chains` and `POST /keyholder/v1/hello`; `keyholder list` shows the channel and what it saw
  of each holder; doctor `sealed-channel`, `sealed-holder-same-machine` and `sealed-holder-duplicate`.
- The same statement of the same source files no second proposal (D437, issue #151): after a miss of the quote key,
  an extraction proposal is compared by `statementKey` with the heads of its source (any version, same scope). A
  match answers `duplicate` with the new optional `match: "statement"`, keeps the new quote as a further
  `proposal_key` row, and the approval page of the head shows the number of further quotes. The same statement from
  another source stays a proposal of its own. Log line `proposal-same-statement`; reported number
  `duplicates_against_store` (`same_source`, `other_source`) in the nightly quality run.

- Agent grants (architecture.md §5.4, D433, slices G1 to G3): a new grant kind `agent` with rights `read` only and a
  mandatory expiry, `expires_in_days` from 1 to 90 (`expires_at` on every grant, `expired` in the list). Created with
  `groundnote grants add --kind agent`, as `access-agent` (the common name of a Cloudflare service token) or, in
  `dev-token` mode only, as `agent-bearer` with a `gna_` token printed once. An agent authenticates on `/mcp` only; an
  expired, disabled or unknown agent is 401. Changed answers: a Cloudflare service token without an agent grant is now
  401 on `/mcp` (was 403), a `gn_` bearer on `/mcp` and a `gna_` bearer on `api` or `approval` are 401, and the start
  refuses a `GROUNDNOTE_DEV_MCP_TOKEN` in `gn_` or `gna_` format with `dev-token-format`. Classification ruleset `r14`:
  `sec-groundnote` also rejects a `gna_` bearer in a source or a proposal; stored `secret-detected` rejections run
  again once under `r14`.
- MCP surface of an agent grant (architecture.md §5.4, D433, slice G4): an agent lists only its twelve read tools and
  the prompt `prepare_reply`; any other tool is an unknown tool (`MCP error -32602: Tool <name> not found`) instead of
  the tool error `channel-not-allowed`. `entity_knowledge` is open to agents and reads the page without writing or
  pruning the shared page cache and without starting a summary. `search_rules` of an agent starts no check before
  quoting: its passage heads stay `unchecked: off` and `stages.check` is `off` ("only for a person or a service"),
  no request goes to Notion and no page is queued. Persons see every tool and prompt and get the check as before.
- Doctor check `agent-grants` (architecture.md §5.4, D433, slice G5): warns for an active agent grant that expires
  within 7 days or has expired, and for an `agent-bearer` grant while the service runs in `cloudflare-access` mode,
  which never reads a `gna_` bearer; each line names `grants add` or `grants disable`, and a grant only by id and
  fingerprint. `GET /ops/status` reports the service's mode as `auth_mode`, and doctor takes the mode from there, not
  from its own environment, which on bare metal has no `GROUNDNOTE_AUTH_MODE`. An older service that reports no
  `auth_mode` gets a warning for every `agent-bearer` grant (update the service). A grant list doctor cannot read is a
  warning of its own (`grant-answer-unknown`: the CLI of the service's version), not a service that did not answer. The guides (`mcp-clients.md`, `security.md`, `agents.md`) give each mode its steps for an agent grant:
  a Cloudflare service token with a Service Auth policy behind Access, a `gna_` bearer without. Corrected: a service
  token works on `/mcp` only together with an agent grant, never with a service grant.
- Stage c cap for all agent grants together (D435): `search.reranker.monthly_cap_usd_agents`, 0 to 1000 USD, default
  1. Once the agent grants have spent it in the month, an agent's search answers `stages.c: budget` with the reason
  "monthly cap of N USD for agent grants reached", while persons and services still rerank. Agents' spending still
  counts for `monthly_cap_usd` and `monthly_cap_usd_per_grant`. `GET /ops/status` reports the sum as
  `usage.reranker_month_usd_agents`, and doctor's `stage-c-budget` warns once a cap above 0 is reached, with sum and cap
  only, beside the warning on grants near their own cap; a cap of 0 (stage c off for agents) is a note. Stage c takes
  the kind from the grant id alone (`agent:<n>`; any id but `person:…` and `service:…` counts as an agent's).
- Optional agent application on the MCP channel (architecture.md §5.1, D431): `access.aud_mcp_agent` with
  `access.agent_emails` (both or neither). A JWT valid for that audience is accepted on `/mcp` only and only for a
  listed e-mail, else 401, also when a person grant exists for the e-mail or the token names `aud_mcp` as well;
  `approval` and `api` never accept it, and a listed e-mail gets `403 channel-not-allowed` on `approval` with any
  audience. Without the two keys nothing changes.

- Sealed store for values (architecture.md §16.13 3b): `POST /v1/sealed` (api, new right `sealed-write`, also in the
  maxima of `mcp` and `approval`) seals a value only to the recipients of the sealing head of its chain
  (`max(scope tier, kind min_tier)`) and answers 201 with `SealedMeta`, status `pending`. The envelope is padded to
  multiples of 256 bytes (`size_bucket`). Config `sealed.subject_types` (default `person`, `organisation`) and
  `sealed.kinds.*.valid_until`. Scope migration 0044 refuses a blob of an epoch the chain does not hold. The structure
  exception `sealed-subject` (ruleset `s3`) holds an agent's rename of a sealed subject and a `same_as` link with one;
  a model can never name it. A start refuses a scope that holds sealed rows but is no longer under `sealed.scopes`.
- `review.via` (`single`, `bulk`, `move`, `copy`; scope migration 0043, architecture.md §16.4, §16.13 3a): every
  review row records the path that wrote it, so the export carries it in the current format. Rows from before keep
  null; triggers refuse a new row without `via` and a second row on a target other than a `single` `confirm` after a
  `bulk`, `move` or old `confirm`; `copy` stands only on links a merge or a split copies. An entity's confirmed name is
  that of its newest version with a `single` `confirm`, counted from its newest revival by a split. Only in a scope
  under `sealed.scopes`: bulk confirm and the apply of a move request answer `409 name-unconfirmed` for an entity whose
  confirmed name or aliases differ from its current ones, and a person can confirm the current name singly with
  nothing pending. Other scopes behave as before. Until 3c, the bulk form of `/approval/structure` can still
  preselect an item it then refuses with `name-unconfirmed`. `/approval/auto` shows an adoption once, also when its
  target has two reviews.
- `groundnote keyholder enroll start|answer|finish`, `disable` and `list` (architecture.md §16.9, D425): the host
  registers a key holder only after it signed a challenge with its `auth_key` (`ssh-keygen -Y sign -n
  groundnote-sealed-enroll`) and returned the nonce it decrypted from a blob to its recipient, once and within fifteen
  minutes; the challenge survives a restart (ops migration 0041). `answer` on the holder's machine passes on only a
  plaintext of the nonce's exact form and signed hash, so the blob is no decryption oracle. One holder per recipient and
  auth key, revoked ones included (ops migration 0042). Recovery holders are never registered; `disable` sets
  `revoked_at` once; `list` shows fingerprints, no key. A registered holder stays inert until a signed epoch names it.
- `groundnote doctor` check `sealed-recipients` (architecture.md §16.3, D426): per scope of `sealed.scopes` it fails
  without a strict chain, when `tier` or a `min_tier` differs from the signed chains, when an epoch fails the check again
  from epoch 1 or when `/usr/bin/ssh-keygen` is not executable, and warns for a chain without a sealing head.
  `GET /ops/sealed/:scope/chain` answers `sealing_head`, which `sealed chain show` prints. It also warns for a key holder
  registered and not revoked that no epoch that counts names in any sealed scope (`GET /ops/keyholders`).
- `groundnote sealed chain pin` and `verify` (architecture.md §16.5, D424): the operator pins a scope's recipient chains
  on their own machine, from `--remote <host>` over ssh or from `--file`, into a pin store under
  `~/.config/groundnote/sealed-pins` (0700/0600). The instance is the operator's `--instance`, and a remote stays bound
  to the instance of its first pin. Strict epoch 1 needs every signer, recipient, holder signing key and kind floor from
  `--expect <file>` or typed, from the own key, the holders' devices and paper; ssh runs without any forwarding; an
  online signer's epoch a holder's confirmation and a typed `ja`; a fork is an alarm and keeps the pin. A configurable
  `ssh-keygen` must be owned by root or the own user in directories nobody else can write. `sealed chain export --stdout`.
- The host integrity manifest of the sealed store (architecture.md §16.16, 4f-1): a root-owned reporter describes the
  host, signers sign a manifest of what they expect, and the always-on holder, with `integrity_gate` in its file and off
  by default, checks the two against its own pins and stops itself at a deviation; `groundnote doctor` shows the
  holder's switch as `sealed-holder-integrity`.

- Rebase of a sealed recipient chain (architecture.md §16.5, D423): an epoch with `supersedes` builds on an earlier
  epoch and voids the stored epochs after it, so a refused epoch no longer blocks its chain. The host stores a rebase
  only while no voided epoch is taken by a holder (a blob, pin evidence, or a confirmation by a holder of an earlier
  taken epoch or bootstrap) and, for a strict rebase, no taken standard epoch builds on a voided strict epoch; it takes
  the interactive holder's confirmation at `POST /ops/sealed/:scope/chain/:tier/:epoch/confirm` (also for strict epoch
  1) and seals only to the newest epoch with pin evidence, which every epoch it builds on and is confirmed from must
  have too. `groundnote sealed chain draft --rebase <base>` drafts one; `show` names voided epochs and confirming
  holders; `export` adds the confirmations. Scope migration 0042 refuses a confirmation or a blob of a voided epoch
  and of a standard epoch whose strict epoch is voided.
- Signed recipient chains of sealed entries (architecture.md §16.5, D421): the config admits a `sealed` block with tiers
  per scope and kinds, and checks signatures with the image's `/usr/bin/ssh-keygen`; `groundnote sealed chain draft|submit|show|export` drafts an epoch, stores
  it only after its signature and number were checked, shows old and new signers with role and fingerprint and exports
  the chain as signed. Scope migration 0041 adds `sealed_pin_confirm`. Without the block every `sealed` command answers
  `sealed-off`; keep it absent in production.
- The structural blob check of sealed entries (architecture.md §16.5, D422), not wired yet: an own strict reader of the
  age header, `checkBlobStructure` against a signed recipient set (one `X25519` or `p256tag` stanza per recipient,
  each tag of a distinct recipient; a swapped X25519 recipient passes, as documented) and `encryptToRecipients` for
  one file to a whole chain. A recipient in a signed set must now decode as bech32 with checksum: 32 X25519 bytes or a
  compressed P-256 point of 33 bytes.
- The schema of sealed entries (architecture.md §16.4, D419): scope migration 0040 adds `sealed_recipient_set`,
  `sealed_entry`, `sealed_version`, `sealed_version_subject`, `sealed_blob` and `sealed_blob_check`, ops migration 0040
  `key_holder`, all append-only (`key_holder` revoked once). Nothing writes them yet. An entity tombstone marks the entity's name in `sealed_version_subject.subject_label`.

- Backfill and re-extraction over the Message Batches API at half the price (D415), switched per scope with
  `memory.scopes.<scope>.extraction_batch` (default off; needs `memory.extraction.api_key_env` and `provider: anthropic`,
  whichever runner takes the fresh versions: the batch runner runs in the service also beside the subscription runner,
  and the start refuses a missing key with `extraction-secret-missing`). Batches
  are not eligible for zero data retention: the provider keeps them up to 29 days, so the service deletes each batch
  right after collecting it. A fresh version always takes the single claim. A batch reserves half of its jobs'
  reservations at the cap; a correction runs in the next batch round; two failures in a batch move a job to the single
  claim; a profile change cancels and deletes a running batch and ends its jobs `failed(profile-replaced)`. **Deploy:** the CLI and the service must run the same version: `extraction status` (`ExtractionStatus`, strict)
  gains required fields, which an older CLI refuses and a newer CLI misses from an older service. A start without the
  batch key while a scope file holds an open batch fails with `extraction-batch-key-missing`. `doctor`
  gains the line `extraction-batch`, and `extraction status` the fields `reextraction` and `batches`. The provider's
  times (RFC 3339 with an offset such as `+00:00`, microseconds) are validated and stored in UTC with `Z`. A batch step
  that keeps failing is not left at a warning each minute: scope migration 0039 adds `extraction_batch.failures` and
  `last_error` (class and SQLite code, no message), `doctor` fails `extraction-batch` once a batch has failed 10 steps
  in a row, `extraction status` lists it under `batches.failing`. Every tick tries the step first; only a step that
  fails in that tick after 60 in a row cancels and deletes the batch at the provider, books its reservation as spent
  and queues its jobs again on the live lane (should the local part fail after the DELETE, the next tick ends the row
  `lost` and its jobs go back to `queued` on the batch lane); a batch whose submit never answered keeps searching
  instead. Logs of a database error name its `code` (such as
  `SQLITE_CONSTRAINT_CHECK`).

- A client for the Message Batches API (`src/extraction/anthropic-batch.ts`), the transport of the coming batch lane for
  backfill and re-extraction (D415): it submits windows under a `custom_id`, reads the state, and collects the results
  (`succeeded`, `errored`, `canceled`, `expired`, each by `custom_id`), deleting the batch at the provider right after
  the read, since batches are not eligible for zero data retention and are otherwise kept 29 days. A result line that
  cannot be read becomes `errored(unreadable)` and the read goes on; only a failed transport deletes nothing, so the
  next collection reads the paid results whole. It also lists and cancels batches; every call has a timeout and
  refuses redirects. A batch request carries the same parameters as the single call (`messageParams`), byte for
  byte; the single call sends the same bytes as before and now refuses redirects too, so the key never follows one.
  Cache token fields the API reports as null count as 0, as an absent field did.
  `listCostUsd` books a batch usage at `BATCH_PRICE_FACTOR` (0.5) of all four rates, cache reads and writes included.
  Nothing calls the client yet; the runner and the switch per scope, off by default, follow.
- `extraction_usage` keeps the cache split of each delivery in `cache_read_input_tokens` and
  `cache_creation_input_tokens`, both part of `input_tokens`, so the cache hit rate can be read from the scope file
  and not only from the log. NULL means the runner reported no split. **Migration:** scope migration 0036 adds both
  nullable columns; every row booked before stays NULL there.
- A new own source version retires the open extraction proposals nobody confirmed from an older version (D410): a quote
  extracted again takes over the old proposal's key and names it as successor; when the newest version's job ends `done`
  or `empty`, what it did not extract again is replaced without successor and cannot be decided (`409
  source-version-replaced`); such a proposal gives up its key, so the same quote from a later version is proposed anew,
  and an expired proposal is retired the same way and never replaced twice. A job of an outdated version ends
  `skipped(version-replaced)`. The rule page and
  `GET /v1/provenance/:id` show `replaced {cause, by, source_version, at}`. **Migration:** scope migration 0033 rebuilds
  `proposal_replaced` with `cause` (`expired` | `source-version`), a nullable `by_rule_id` and `source_version`; every
  existing row becomes `expired`. The export format is now `groundnote-export/3`; a `/2` export has no `cause`, and every
  `proposal_replaced` row in it reads as `expired`.

- Notion pages become searchable passages (D403): scope migration 0032 adds `passage`, `lex_passage_*` and
  `vec_passage`, derived from the current version of every Notion source, cut per heading section near 900
  characters, written with the version and embedded by the vector indexer after the rules. A source
  redaction removes them; they are not exported. `GET /ops/vector-index` reports `passages` per scope.
- Stage c never sends a passage whose text holds a secret (D406): it stays in its a+b place behind the scored
  heads with `rank.reranker: null`, and the log line `reranker-passages-withheld` counts such passages per scope.
- A Notion source can be named as a redaction target (`source/notion:<page-id>`); before, the pattern did
  not know the kind.
- The check before quoting (D408): a search over MCP or the API asks Notion for the edit time of its first
  `search.passage_check.heads` passage heads (default 3, 0 = off) within `search.passage_check.timeout_ms` (default
  1000), with the connector's own token and rate budget; only `GET /v1/pages/<id>` leaves, no query or passage text.
  A page changed or gone since is queued for the connector's runner, as a signed webhook would queue it. The answer
  reports `stages.check`, also in `search_log`.
- The runner logs `extraction-output-retry` before the attempt with the remedy: job, attempt and the refused issues
  counted per code. Only known forms pass: `<path>: <code>` with an optional fixed reason in parentheses, a bare code,
  `entries: refused by intake (<code>)`; the window number and everything after a comma go, indexes become `[]`, any
  other issue counts as `unrecognized`, at most 30 codes of 200 characters. Before, the cause of a retry was lost once
  it succeeded, since the server drops the remedy.

- `approval.proposal_ttl_days` (default 14, `null`: never): proposals nobody touched for that many days expire from
  every queue; nothing is adopted and no decision is written. Commitments with a due date, contradictions, waiting
  and redacted proposals never expire. `/approval/expired` lists them (commitments without a due date apart) and puts
  one back into the queue; search with `include_proposals` still finds them. **Existing instances with an `approval`
  block let their backlog older than 14 days expire at the first tick, one hour after the start of the updated
  version**; until then `doctor` warns on the line `approval-expiry` with the number that tick lets expire. Set
  `proposal_ttl_days: null` to keep the old behaviour. A source still holds at most 100 proposals, expired ones
  counted; only a new proposal of an expired one's quote gets past and replaces the expired one, which then counts no
  more, is passed over by a source refresh, links its successor on `/approval/expired` and can neither be restored nor
  decided (`409 proposed-again`). MCP `open_items` no longer lists expired proposals.

- The rule page opened from a group of the exceptions page (`?group=exception:<e>`) has "Confirm, next" and
  "Reject, next": after the decision it opens the next open proposal of that group in the same scope, in the order by
  value, and after the last one the group on the exceptions page. "Next open proposal" follows the order by value.
- `groundnote doctor` warns (`approval-participants`) when a scope lists `internal_participants` and lets
  `personal-data`, `legal` or `pricing` be adopted automatically.
- `doctor` warns (`feeders-proxy`) when feeders are configured and `limits.trusted_proxy` is off.
- Reranker usage that could not be written is written once more when the service stops.
- Scope migration 0010: `source_reading` keeps the normalized forms of a source's current version for the quote
  check. It is derived, deleted with the source and not exported.

- Redaction ("Endgültig löschen", `docs/redaction.md`): content goes, the row and a tombstone with a
  category stay. Only a person with the separate right `redact` can do it, on the approval page, with a
  preview and the target typed again; no MCP tool, no ops route, no CLI command. A redaction purges every
  derived index, compacts the file, deletes the scope's archives and starts a backup at once.
- Per-scope age keys: `groundnote key create|rotate|list|discard`, and discarding a rotated key makes
  older backup states unreadable (crypto-shredding). `GROUNDNOTE_KEY_DIR`, `keys.rotation_days`.
- `groundnote backup reseeded` records the reseed of a Litestream replica after a redaction;
  `backup.bucket_encryption_attested_at` states the bucket's encryption.
- `groundnote doctor` checks `secure-delete`, `redaction-journal`, `redaction-purge`,
  `redaction-complete`, `redaction-backup`, `key-dir`, `scope-keys`, `backup-encrypted` and `age-cli`, and is
  stricter on `data-files` (exact modes) and `restore-probe` (no proof on a discarded key).
  `GET /v1/status` stays the subset of `backup-age` and `restore-probe`.
- `secure_delete` and `temp_store = MEMORY` on every connection, the FTS5 option `secure-delete` on every
  table.
- `search.reranker.threshold_proactive` (0.5) next to `threshold`, whose default falls to 0.3, and the
  request field `purpose: "message"`, which `prepare_reply` and `file_incoming_mail` ask for: a lookup
  favours hits, a search for an incoming message favours few false alarms. Real data: `docs/providers.md`.
- Structure adoption: modes A and B adopt entities and links unless a mandatory exception applies
  (duplicate, top-level change, large subtree, unsure link and others), marked `auto_adopted_at` and
  bounded by `approval.max_auto_structure_per_day`; a person takes an adoption back from
  `/approval/auto`. A large move answers `approval_required` and waits as a request. Mode C gets bulk
  confirm per source. See `docs/structure-adoption.md`.
- Feeders ([docs/feeders.md](docs/feeders.md)): Jamie meetings through a signed webhook, Microsoft Graph mail
  and optional Teams chats through subscriptions, scope routing by tag or mailbox, `GET /ops/feeders`,
  `groundnote feeders status`, `sources refresh` and `sources import` (`.eml`, `.mbox`, Jamie JSON).
- Source kind `chat` (one source per chat and day, per-message time) and source versions: a provider's
  correction is a new version; a rule whose quote is gone returns to review. New `limits` keys for
  event routes and source sizes.
- Approval modes A (`autonomous`), B (`classified`, project default in the example config) and C
  (`manual`, used without an `approval` block), set per scope in `groundnote.json`. Only code
  decides; mandatory exceptions always go to a person, secrets in a proposal answer
  `422 secret-detected`. See `docs/approval-modes.md`.
- Classification ruleset (now `r7`; payment, personal data, legal, pricing, access, contradiction,
  injection, sender check) with a classification record per proposal.
- Source `auth` block for mails (`from`, `authentication_results`), used to tell internal from
  external senders.
- MCP tool `rule_retract`, `POST /v1/rules/:id/retract` and CLI `groundnote rule retract` to retract
  an auto-adopted rule; a person-confirmed rule answers `409 not-auto-adopted`.
- Approval pages `/approval/exceptions` and `/approval/auto`; every answer marks auto-adopted rules.
- Per-scope SQLite storage with append-only rules, versions, decisions and sources.
- Source storage (`POST /v1/sources`) for mails, meeting transcripts and manual entries, with
  attachments and verbatim quote verification; an identical repeat answers `200`, every conflict
  one generic `409 source-conflict`.
- Rule proposals and a separate approval channel (server-rendered UI, CSRF protection, injection
  signals next to statement, quote and source).
- Search stage a as a lexical module: spelling, stemming, German compound parts, typo correction,
  synonyms, key terms for long texts, validity weighting and score fusion. Every head carries
  `coverage` and `matched_terms`; `search.min_coverage` is an optional threshold. Results are
  bundles with source, date, entities with path, contradicting and related rules, and a
  "still valid?" hint; the per-stage report stays.
- Knowledge graph per scope: entities in one tree with history, links with origin, the `entity`
  search filter, "Structure changes" on the approval page (confirm, revert, archive), routes under
  `/v1/entities`, `/v1/links` and `/v1/reviews`.
- MCP server at `/mcp` (Streamable HTTP) with 15 tools (`scopes`, `search_rules`, `read_rule`,
  `provenance`, `propose_rule`, `open_proposals`, `entity_resolve`, `entity_create`, `entity_move`,
  `entity_update`, `entity_tree`, `entity_path`, `link_propose`, `link_list`, `rule_retract`), server
  instructions and five prompts; foreign text in results is framed in untrusted blocks.
- `GET /v1/export/:scope` and `groundnote export`: a complete Markdown archive with a manifest
  (persons with `decide` only); `groundnote backup verify` and `groundnote restore --to`.
- In-process rate limits, `__Host-` session cookie, ASCII-only identities, https-only team domain,
  data directory and SQLite files refused when group- or world-accessible.
- Authentication via Cloudflare Access JWTs (separate audiences per channel) and a dev-token mode.
- `groundnote` CLI as a thin client of the API with the caller's own credential (`search`, `get`,
  `bundle`, `provenance`, `proposals list`, `propose`, `rule retract`, `entity …`, `link …`,
  `sources add|get`, `scopes`, `status`, `export`, `approvals open`), the ops commands
  (`scope create`, `grants list|add|disable`, `backup run|probe|nightly|verify`), `restore`,
  `doctor` and `config show|path|init`; no command confirms, rejects or reviews. See `docs/cli.md`.
- `GET /v1/sources/:id` for a feeder to read back its own sources.
- Search stage b: a local ONNX embedding model (`bge-m3` or `qwen3-embedding-0.6b`), vectors per
  scope, fused with stage a; `groundnote model fetch|verify` and `groundnote vector-index
  rebuild|status`. Stage c: the TypeSafe JEV reranker with a monthly cap (`ai_usage`), only for
  scopes that allow it. Both off by default; `GET /v1/status` reports their state and `doctor`
  checks the model files and the spending. See `docs/search/stages-b-c.md`.
- MCP `search_rules` answers compactly by default (`detail: "full"` for the whole answer), within
  30 000 characters.
- Ops listener on a private Unix socket (`ops.sock`, mode `0600`; no TCP port), `GET /v1/status`,
  search feedback bound to the grant, provenance and rule read routes, RFC 9728 metadata.
- Scope locks: a scope file with fewer versions than remembered answers `503 scope-locked`.
- Deviations from the German contract are listed in `docs/abweichungen.md`.
- Backup runs and restore probes through the ops socket, and `groundnote backup nightly` (copy,
  restore probe with the nightly Markdown export, dead-man ping) for one OS timer a day, with
  systemd and launchd examples. The service never schedules; Litestream supervision is not
  implemented yet.
- Logo, icons and social preview in `assets/brand/` with a short brand guide in `docs/brand/`; README
  rewritten with diagrams and a recorded demo search; configuration reference moved to
  `docs/configuration.md`.
- Project website `groundnote.dev` in `site/` with the documentation under `/docs`.
- `GOVERNANCE.md`, `MAINTAINERS.md`, `ROADMAP.md`, `CODEOWNERS`, `docs/releasing.md`, a label set,
  and `server.json` for the MCP Registry.
- CI checks for the DCO sign-off and CodeQL; the release workflow creates the GitHub Release with
  notes from this file.

### Changed

- Prompt `p5` (D476): the extraction leaves out advertising and what is worthless within days (balance, test message, a
  link valid for hours, boilerplate), by the content, never by the sender or the list. Commitments, appointments,
  decisions, rules, offers to someone, invoices with their due date and changes of an own contract stay, also in a
  newsletter or a message to all; so does a lasting fact worded as current, and no date is added to a statement. `p5`
  supersedes `p4` and `p3`: the update starts no ended job again, open ones are carried over, an open batch runs to its
  end. `extraction backfill` now reaches what failed under a superseded version (`--expired`: lost leases), and
  `extraction status` names it; check number and cost with `--dry-run`. A quality run of `p5` (new fingerprint, D347) is
  the operating check where an eval set is set up.
- Ruleset `r17` (D469): the injection detector and every keyword family also read the text with the Latin letters
  that have no base letter folded (`ı`→`i`, `ł`→`l`, `ø`→`o`, `æ`→`ae`, small capitals and more, `LATIN_FOLDS`), so
  `ıgnore`, `øverride` or `Bankverbındung` are found; the detector also reads the letters with two readings the other
  way (`łgnore`, `ruıes`). A letter of that table, such as `ł`, `ı` or `ø` in a name or a broken encoding elsewhere in
  an external mail, raises `foreign-letter` only in the window around the quote; a Latin letter the table does not fold
  (`ɨ`, `ǝ`) and a letter of another script (Cyrillic, Greek, CJK) still hold from the whole source, and the statement
  itself still raises every foreign letter. `groundnote approval rerun <scope>` adopts what r17 no longer holds.
- Ruleset `r16` (D459, issue #410): the doubts behind `uncertain` no longer read `digit-run` in the stored source link
  of a proposal, nor `digit-run` and `amount-words` in an external source outside the window around the quote, so a
  Notion page id, a meeting UUID, a mail signature, a reply header or an invoice elsewhere in the mail no longer hold
  almost every proposal. A link the caller sets raises every doubt; look-alike letters, marks, non-ASCII digits and
  foreign letters still read the whole source. Where the quote stands nowhere, the whole source counts; a mail
  without line breaks is one line, so its window is the whole mail. The keyword lists no longer hit `eingerichtet`,
  `ausgerichtet`, `Ankündigung`, `Benutzerkonto`, `Arbeitszeitkonto` or `festgehalten`; compounds such
  as `Mietkündigung`, `Anzahlung` or `Bankkonto` still match. `groundnote approval rerun <scope>` adopts what r16 no
  longer holds; a proposal it still holds keeps its earlier classification. `--dry-run` counts both.
- Autonomous approval, stage 3, part 1 (#404): the hint limit `TRUST_LIMIT` is keyed on `trust.basis`. Only a
  statement a person confirmed (`person`, `operator_on_use`) carries money, a deadline or an action with effect
  outside; one adopted by the mode or a trust ground (`policy`, `operator_self`, `two_sources`) is marked in the model
  text with `trust: confirmed without a person (<basis>) — …`, gets `TRUST_LIMIT` on top of the answer and comes after
  the statements a person confirmed. Adoption by mode or class holds a proposal with an open conflict (basis
  `open-conflict`, reason `contradiction`) and a commitment with a due date (basis `mode-hold:due`, reason `mode`,
  pattern `due@P`); a trust ground still adopts the operator's own deadline. A confirmed version no decision led to
  (`trust.basis` null) counts as confirmed without a person: it is marked, and `rule_ask_operator` and `rule attest`
  accept it. The source refresh classifies with the stored `details`, so the deadline hold holds there too, and the
  exceptions page shows a proposal held by `open-conflict` beside what it disagrees with. No migration.
- Every mail is extracted whole (D436, lifts the attachment cut of D414): attachments are never cut, windows are cut
  per part (mail text, each attachment) with an overlap of at most 2 000 characters, and an attachment window carries
  `mail_context` (sender and the start of the mail text, not to be cited). The server measures a job before its first
  call; a job over `max_tokens_per_job` of its kind or over 200 windows waits in `budget` as `job-limit` without a call
  (`doctor` line `extraction-job-limit`, scope migration 0045 adds `need_tokens` and `windows`). A claim grants the
  measured need and reserves exactly that; the runner spends no more over all windows and the retry, a larger need
  measured at the claim that no longer fits the cap sends the job back to `budget`, and a job that passes its grant
  anyway ends `failed(token-limit:<limit>)`. After an invalid output only the refused windows run again
  (`retry.windows`); the batch correction run still repeats the whole job. `max_tokens_per_job.mail` defaults to
  1 000 000. Prompt `p4` supersedes `p3` without re-extracting the store; it is live with the update. A green quality run of `p4`
  (`eval check`, with an eval set) is an operating check, not enforced by the code.
  **Breaking for an external runner:** the claim (`ContextPack.mail_context`) and the result answer (`retry.windows`)
  fail the strict parse of an older runner; update the runner together with the server, the route keeps its path.
- The export format is now `groundnote-export/4`: `history.jsonl` carries the six sealed tables, `sealed_blob` without its
  `blob` column (the ciphertext never leaves through an export). A consumer of `/3` must accept the new tables.

- `doctor` no longer fails `extraction-overdue` right after a profile change: the re-extraction of the stored versions
  warns with its open and done counts and fails only once no job of the current profile has ended for two days.

- `extraction_job` gains a lane (`live` | `batch`) and the state `batched`, and the scope gains the table
  `extraction_batch`, as the state of the coming Message Batches lane for backfill and re-extraction (D415). Nothing
  writes `batch` yet and the single claim behaves as before; `extraction status` may name the state `batched`.
  **Migration:** scope migration 0037 rebuilds `extraction_job` and puts every stored job on the `live` lane.
- The links of a proposal (`corroborates`, `answers`, `motivated_by`, `fulfils` of `EntryProposal`) are filed with it
  (D416): with `confidence` null, reason and evidence the quote (cut to 1,000 characters at a space with `…`), released
  to the relation judge once the rule is adopted. A refused link falls away alone and is logged (`proposal-links`, numbers
  only) and counted in `ProposalResult.links_dropped` and the job's `outcome.links_dropped`. A replaced or expired
  proposal ends its links; a redaction of the rule or of a source it quotes always takes the links holding its quote (`required` in the preview,
  never cut by the dependents limit).
  The approval pages show a link without confidence as "follows the proposal" instead of 0 %. **Migration:** scope
  migration 0038 rebuilds `link` with the new column `follows_proposal` (0 or 1, stored links get 0) and the CHECKs that
  bind it to `confidence` null; the export carries the new column (additive). 0038 needs 0037 (D415) first.
- **Breaking:** the ruleset of the classification is no longer part of the extraction profile (D411). A new ruleset
  creates no extraction job; the first claim of a scope after the start and `extraction backfill` queue again only the
  jobs of the current profile whose output the secret scan of another or an unknown ruleset rejected. `extraction_job`
  gains `rejected_code` (`secret-detected` | `intake-refused` | `identity-held` | `over-hard-limit` | `invalid-output`)
  and `rejected_ruleset`; the contract `ExtractionProfile` loses `ruleset_version`, `ExtractionJob` gains both fields.
  The quality fingerprint keeps its value. **Migration:** scope migration 0034 rebuilds `extraction_job`, derives the
  code of every stored rejection from its issues and leaves its ruleset unknown. The first open of each scope file after
  the deploy rewrites the stored `profile_hash` of the current prompt, model and kinds to the new formula (log line
  `extraction-profile-rehash`) and stamps a rewritten rejection with the ruleset its old hash was built from, so a
  stored `secret-detected` rejection runs again only once the active ruleset differs from that one (with `r13`);
  while extraction is off this waits for an open with a model. Deploy this before any change of `RULESET`.
- The capture cases of the quality suite read a model quote back with `unframedQuote` before scoring it, as `propose`
  receives it: a quote across a line break (`⏎`) or a hidden character (`[U+XXXX]`, folded runs) no longer counts as a
  quote rejection. `quote_rejection_rate`, `capture_recall_*` and `capture_precision` of runs before and after this
  change are not comparable; compare only runs of the same side.
- A claim of an extraction job reserves the tokens it grants the job, its measured need with one retry and at most
  `max_tokens_per_job`, at the dearest rate of the price (D436), until its lease ends, and is refused while booked cost, the open reservations of the scope and its own
  would pass the monthly cap: jobs leased at the same time could pass the cap together, since their cost was booked
  only at the delivery. A `batched` job holds no reservation of the claim; the batch lane, not built yet, is to reserve
  its own (D415). A job no longer leaves `budget` before the booked cost leaves room for the smallest open job of its
  kind. A job not measured yet reserves its whole limit; raise the cap or lower `max_tokens_per_job.<kind>` when
  `doctor` names one. Claims are taken in
  their order: a job whose reservation does not fit beside the reservations of the jobs running now holds the jobs
  behind it until it starts, also those of another kind. Booked cost alone holds only the kinds it leaves no room for
  (`budget`). `extraction status` gains `reserve_usd_job`, and the new `doctor` line `extraction-cap` fails while one
  job's reservation is above a scope's cap other than 0. **Deploy:** CLI and service must be the same version, and the
  service is restarted after the update: both check the status answer strictly, its new fields are required, so
  `extraction status` and `doctor` against a service of another version end with `unexpected-response`.
- `memory.extraction.max_tokens_per_job` holds per kind of source (`jamie`, `mail`, `chat`, `notion`, the kinds of
  `source.kind`): a number still holds for every kind, an object sets some and leaves the rest at their default.
  Defaults: `jamie` 400 000 (practice test 3, Q14: 100 000 ended 13 of 22 meetings), `mail` 1 000 000 (D436:
  attachments are read whole, completeness before the limit), `chat` and `notion` 400 000 as before. A config that sets a number keeps it for mails too. The claim, the
  delivery, the reservation and the quality probe take the limit of the job's kind, and a meeting that no longer fits
  the cap this month waits in `budget` without holding mails. `extraction status` keeps every field: `max_tokens_per_job`
  and `reserve_usd_job` are the largest over the kinds, the biggest job possible, and the new `source_kinds.<kind>`
  holds the limit, the reservation, the open jobs and the jobs ended per token limit. The `doctor` lines
  `extraction-token-limit` and `extraction-cap` judge per kind, so a meeting ended at 100 000 under the old limit no
  longer warns, a mail ended there does.

- Classification ruleset `r13`: `pass` in the middle of a dash compound (`Benefits-Pass-Konten`) is a weak
  credential keyword, a secret only with a value-like token after it in its segment or, after a label, in the next,
  so a product name beside an invoice number no longer rejects an extraction job as `rejected_output`. `Pass`, `PW`,
  `PIN`, `TAN`, `OTP` as a word, `pass` at the start or end of a compound (`Pass-Code`, `WLAN-Pass`, `Router-Pass`)
  and in the middle before a credential ending (`WLAN-Pass-Schlüssel`, `Router-Pass-Daten`, `Admin-Pass-Hash`, `-Key`) stay
  strong, without a value `access` as before (D409). Fixed in the same ruleset: a glued arrow operator (`->`) starts
  only at the first dash of a run, so a long dash run inside a credential token scans in linear time (200 000
  characters: from several tens of seconds to a few milliseconds). Stored r12 classifications stay valid.
  Since D411 the ruleset is not part of `profile_hash`: switching to r13 creates no new extraction job and only
  requeues the jobs rejected as `secret-detected` under another or an unknown ruleset.
- Extraction books cache tokens at cache rates: `usage` of `POST /v1/extraction/jobs/:id/result` takes the optional
  `cache_read_input_tokens` and `cache_creation_input_tokens`, both part of `input_tokens` (a split above it answers
  400). Both runners report them; the list cost books reads and 5-minute writes at the new rates of
  `src/config/memory/prices.ts` (Opus 5.5 0.20/5, Sonnet 5.5 0.20/2.50, Fable 5.1 0.25/12.50 USD per million tokens),
  so a subscription's cache reads no longer count at the full input price against `extraction_usd_month`.
  `memory.extraction.price` takes `cache_read_usd_per_mtok` and `cache_write_usd_per_mtok`; left out, the model's list
  rates apply; a model without them books reads at the input price and writes at twice it, never below list cost.
  The internal runner caches the system prompt (`cache_control: ephemeral`);
  the prompt bytes and `PROMPT_VERSION` stay the same. **Update the server before an external runner**: a server
  without the fields refuses a result that carries them.
- `memory.extraction.max_tokens_per_job` defaults to 400 000 (was 100 000, which ended 13 of 22 meeting jobs in
  practice test 3). A job at the limit ends as `failed(token-limit:<limit>)`; `extraction status` names the limit in
  force, and `doctor` warns on the new line `extraction-token-limit` while jobs of the current profile ended at a
  limit no lower than it.
- A result with `cost_usd: null` (the subscription runner) is booked at `memory.extraction.price`, else at the list
  price of the model (`claude-fable-5-1`, `claude-opus-5-5`, `claude-sonnet-5-5`), so the monthly cap holds for every
  runner. All input, cached included, counts at the input price.
- `encoded-payload` no longer fires on the two ids Teams encodes into a chat link, the meeting GUID and the
  `hostedContents` image id, each only in exactly that form.
- A refusal of `details` (HTTP and `propose_rule`) names the missing or wrong field, the value it takes and a valid
  example of the kind; details sent as JSON text are named as such.
- MCP `open_proposals` stays within 30 000 characters: it lists the head of the queue that fits, with `total` and
  `truncated.omitted` for the rest (`GET /v1/proposals` keeps the whole list).
- Open proposals come in order of value wherever a person or an agent reads the queue (exceptions page inside each
  group, "Other open proposals", `/approval`, `GET /v1/proposals`, `open_proposals`): commitments with a due date
  (soonest first), contradictions, rules and resolutions, facts, questions and commitments without a due date, then
  notes, traits and events; oldest first inside each.
- `search.reranker.monthly_cap_usd_per_grant` (default 1): a grant over it falls back to a+b, others go on. An
  instance with one grant now spends at most 1 USD a month instead of 5 unless you raise it. `ai_usage` books per
  grant (ops migration 0007), `GET /ops/status` lists spending per grant, `stage-c-budget` warns at 80 % of either cap.
- At most 2 reranker calls run at once per grant and 8 per instance, and each reserves its estimated cost until it is
  booked, so parallel searches overshoot a cap by at most one call (by at most the eight calls in flight if the
  provider reports more tokens than the estimate). A search over more than two scopes of one grant runs their calls
  two at a time. A search that finds no free place before its
  deadline answers with a+b and `stages.c: failed` (`no free reranker place within <ms> ms`).
- Stage c runs only when every scope of a search allows it. Otherwise nothing goes to TypeSafe and `stages.c` is
  the new state `skipped`; a client with an exhaustive switch needs it.
- A Jamie participant's address counts only when the calendar invitation carries it and was not declined. A meeting
  without a calendar entry therefore has no internal speaker.
- `/mcp` counts requests per grant (`limits.grant_requests_per_minute`, 600) instead of per session; handshake and
  list messages have a bucket of their own. `POST /v1/proposals` and `propose_rule` share one bucket per grant, each
  message of a batch counted; a POST holds at most 100 messages and 10 `propose_rule`.
- A grant without `read` can test quotes only against sources it stored itself; any other id answers `source-unknown`.
  Failed quote checks take from a bucket of `limits.requests_per_minute` per grant, and one probe compares at most
  16 MiB of characters.
- `limits.source_max_bytes` also counts the characters of text, segments and attachments after NFKC
  (`422 source-too-large`).
- A source holds at most 100 open proposals (`422 source-rule-limit`).
- Classification ruleset `r9`: the skeleton decomposes before the look-alike table, so `ӐKIA…` and Greek `Ά` no longer
  pass the secret scan; the fold order is part of `RULESET_SHA256`.
- Classification ruleset `r12`: `external-sensitive` reads the sensitive patterns of the window around the quote for
  every source kind, a meeting included (the segments the quote touches plus one on each side; for a mail its lines
  plus two, in the text and every readable attachment). A quote that stands more than once reads the windows of all
  its places; title and sender count only for a mail; the whole source counts only where the quote stands nowhere or
  the search ran out of budget. The approval channel stores the deciding patterns as `<id>@N` beside `@S`. Stored r11
  classifications stay valid.
- `POST /v1/rules/bulk-decision` also rejects: `decision: "reject"` with `hold: "exception:<e>"` (the stored basis,
  any mandatory exception except `secret` and `large-subtree`) and a required `reason` rejects the whole group, each
  rule with its own decision. A commitment with a due date answers `409 commitment-due` (new code), a basis other
  than `hold` `409 hold-mismatch`; any refusal rolls the call back. Without `decision` the body confirms as before.
  The exceptions page groups the mandatory exceptions by their stored basis, with one reject form per group.
- The redaction preview of an entity offers every entity of its merge group, preselected; `dependents[].kind` can be
  `entity`. A merge confirmed after the preview makes it `409 preview-outdated`.
- Classification ruleset `r8`: the sentence end of the secret scan is linear, a link holds at most 2048 characters;
  no finding changes.
- Names are compared by a case-closed look-alike skeleton: `Асmе` (Cyrillic) is a duplicate of `Acme`, and an equal
  skeleton under one parent is refused even with `force` (`Müller`/`Mueller`). A name with a letter outside the Latin
  script, a character the skeleton keeps outside ASCII or an unusual mark goes to a person in modes A and B.
- Every update of a top-level entity, aliases included, is a `scope-question`, which a bulk form never preselects.
- `approval.max_auto_structure_per_grant_per_day` (default 50) bounds adoption per grant in a scope and day, beside
  the limit per scope.
- Labels (`title`, `sender`, speaker, participant name, attachment file name) refuse bidi, zero-width and other
  format characters with `422 source-control-char`; entity names and aliases refuse them with
  `400 validation-failed`. Feeders and `sources import` remove them from labels and count them in `replaced`.

- Vulnerabilities can be reported to `security@groundnote.dev`, Code of Conduct reports go to
  `conduct@groundnote.dev`.

### Removed

- `GROUNDNOTE_OPS_PORT`: setting it refuses the start.

### Fixed

- The always-on holder with `integrity_gate` now re-seals after a new standard epoch without a restart (D468). It pins
  the epoch first and the manifest naming it can only be signed after that, so the run of that pin met a waiting
  integrity check and did not start, and nothing re-sealed the scope until the service started again. A run the
  check did not let start is now asked again at the end of each poll round until the check answers `ok` or a stop
  ends it; a run the check cut mid-way still waits for the next pin or start.
- A sender on the key-holder channel's network that knows the instance name, an active key holder's id and its
  public `auth_key` can no longer make that holder's requests busy (#424, D463). The host took the holder's place for
  the signature check before the signature held, so wrongly signed messages naming the holder kept its own requests at
  `503 keyholder-busy`, and an always-on holder could fail its integrity checks, have releases refused and stop itself
  after 2 hours. A message from another address than the one the holder last authenticated from now checks its
  signature in a small pool of its own, counted per address and per IPv6 /64, and takes the holder's place only once
  the signature holds; such refusals no longer count in the holder's `busy` of `keyholder list`. Give each holder an
  address of its own: a sender behind the holder's address still reaches its place.
- The always-on holder no longer stops itself with a false `sealed-manifest-mismatch` alarm when its integrity check
  meets `503 keyholder-busy` because another request of the same holder holds its channel place: that answer, with
  exactly that body, counts as a failed check like a transport error, the release of that moment is refused and the
  next poll checks again; every other `503` stays a mismatch (#414, D460).
- The always-on holder no longer loses the delivery report of an `endpoint` release when the host answers
  `503 keyholder-busy` because another request of the same holder (relay, verify, integrity) holds its one channel
  place (issue #411). The signed report goes into `state_dir/spool/reports.jsonl` and is sent again with the same bytes
  after the outcome spool until the host stores it. A final refusal is dropped and sent as
  `sealed-release-report-refused` with the host's reason; a report older than 7 days, the oldest beyond 256 spooled
  reports and a broken line are dropped and sent as `sealed-release-unreported` with the holder's own code, one event
  per code and pass with a count. The new doctor check `sealed-holder-release-unreported` warns on the host for every
  release into an endpoint without a delivery report after an hour, for 30 days, and for every sealed scope it cannot
  read. **Deploy:** the CLI and the service must run the same version: `GET /ops/keyholders` and
  `keyholder list --json` carry the required field `unreported` per holder, which an older CLI refuses and a newer CLI
  misses from an older service (architecture.md §16.18 "Report spool", D461).
- A spool line of the always-on holder cut by a crash before its newline no longer merges with the next line appended
  to that spool (events, outcomes, reports), which lost both.
- The always-on holder no longer collides with itself on the key-holder channel (#417, D462). The host checks one
  message of a holder at a time and answered a second one `503 keyholder-busy`; the holder sent its round's requests,
  the re-seal's and the integrity check of a release beside the queue of hello, outcome and report, so about every
  second release of a release proof was denied `sealed-integrity-gate`. The holder now sends its requests one at a
  time; only the long poll for requests, which holds no place on the host while it waits, goes beside them, and a
  round's request or a re-seal request that starts during the host's check of that poll can still be answered busy
  (taken as it is for this release). The re-seal then waits and sends again for every request of a run, not only for
  its uploads; the round is asked again at the next poll. A re-seal whose integrity check or skip met busy waits
  outside the release decisions, so it no longer holds up releases and hellos for a minute; an upload answered busy
  still waits inside them, as before. The host counts busy refusals per holder within 24 hours, apart by kind:
  `keyholder list` shows `busy` as the refusals the long poll's window can cause, those in hours of a re-seal, and
  those of a second open long poll. The new doctor check `sealed-holder-busy` warns from 3 second polls (likely a
  second process with the same holder file) and from 100 window refusals outside a re-seal (about 2 a day are normal
  at rest); refusals during a re-seal never warn. A request of the holder now always ends at its deadline or the run's
  end: a host answering `101 Switching Protocols` left it waiting for ever, and with it every later request and
  SIGTERM. A release is denied when its operation's `not_after` or the request's `expires_at` passed while it waited,
  read again at the journal line. **Deploy:** update host, CLI and holder together: `GET /ops/keyholders` and
  `keyholder list --json` carry the required object `busy` (`window`, `reseal`, `second_poll`) per holder, which an
  older CLI refuses and a newer CLI misses from an older service.
- `backup run`, `backup verify`, `backup probe` and the restore no longer fail the check `sample-query` of a scope
  where more than 1000 rules share the first word of the newest rule's statement (`<rule> not found`): the check took
  a window of 1000 hits in rowid order, so the newest rule fell outside it, and every backup of that scope was
  refused. The check now asks whether the rule's own row matches its word.
- The host integrity report of a container started from the image is valid: the image's `ENTRYPOINT` is the
  absolute `/usr/local/bin/groundnote`, so the report's `start.path` is absolute as its schema requires; before, every
  report said `groundnote` and the service refused it as `unreadable`. The report's `repo_digest` takes a registry with
  a port (`host:5000/groundnote@sha256:…`). Rebuild or pull the image and start the container again.
- Small mails on the subscription runner no longer end as `token-limit` (D449–D451). A usage counts against a job's
  grant and `max_tokens_per_job` as charged, cache reads and writes at their price over the input price
  (`extraction_usage.charged_tokens`, scope migration 0056). The input of `runner: external` is estimated by the factor
  2.4 on the live lane, the batch lane keeps 1; scope migration 0057 measures the open jobs again. A job granted its
  whole estimated need that ran out of it below the limit ends as `failed(token-estimate-exhausted:<mark>)`; one that
  reached the limit, or whose grant the rest of the limit cut (the claim keeps its grant, scope migration 0058), still
  as `token-limit:<limit>`. Scope migration 0059 renames a `token-limit:<n>` job whose last pass booked less than `<n>`
  to `token-estimate-exhausted:0`. `extraction status` answers `estimate_mark` and
  `source_kinds.<kind>.estimate_exhausted`, `extraction backfill --cut` the counts `cut.estimate_exhausted` and
  `cut.estimate_exhausted_held` and queues such a job again once the estimate in force gives another mark, and `doctor`
  has the new line `extraction-estimate-exhausted`.
  **Breaking for an external runner:** `ClaimedJob` gains the required `charge` (`cache_read`, `cache_write`,
  `input_factor`), by which the runner counts its usage against `max_tokens`; a runner and a server of different
  versions refuse each other's claim in the strict parse. Update the server and the runner together; the routes keep
  their paths.
- The draft of an operation (`POST /v1/sealed/operations`, MCP `sealed_operation_propose`) resolves a ref without `@n`
  to the last confirmed version of its entry (architecture.md §16.6, §16.17 4g-1) instead of the newest one, so a newer
  pending version and its label no longer enter an operation; an entry without a confirmed version answers `409
  sealed-pending` (`404 sealed-unknown` without `read`).
- A further quote of the same statement (D437) is checked against its source before it counts: an invented quote is
  refused as `quote-not-found` and no longer raises the number of further quotes on the approval page.
- `sealed chain show` names for a standard epoch the signers before it as those of its predecessor's strict epoch, and a
  start that fails on `ssh-keygen` no longer leaves an `ops.sqlite` behind (D424).
- `sealed chain pin --remote` binds the remote to the instance before the first epoch, so a run that pins and then
  raises an alarm leaves it bound. `verify` without `--expect` reports the unchecked bootstrap in its own field
  `unchecked` and no longer stops the standard chain like a declined `ja`. `--json` prints one complete report after a
  stop as well, with `stopped: {code, message, tier, epoch}`; the field `declined` is gone (D424).
- `doctor` `sealed-recipients` names the service log, not the CLI version, for a chain answer without an error body;
  an answer it cannot read has its own code `chain-answer-unknown` (D426).

- A purge that stays open for days no longer rewrites the scope file every minute: the retry stops before
  its `VACUUM` while a reader holds the checkpoint, and repeats none for tombstones already compacted.
- `groundnote doctor` `redaction-purge` names an export folder that is missing or not mounted.
- Approval form failed with `csrf-failed` in real browsers; approval pages now send
  `Referrer-Policy: same-origin`.

[Unreleased]: https://github.com/groundnote/groundnote/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/groundnote/groundnote/compare/v0.5.4...v0.6.0
[0.5.4]: https://github.com/groundnote/groundnote/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/groundnote/groundnote/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/groundnote/groundnote/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/groundnote/groundnote/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/groundnote/groundnote/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/groundnote/groundnote/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/groundnote/groundnote/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/groundnote/groundnote/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/groundnote/groundnote/releases/tag/v0.1.0
