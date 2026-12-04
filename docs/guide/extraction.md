# Extraction: let a model read your sources

Extraction reads the mails, meeting transcripts and (optionally) Notion pages that Groundnote has stored and
files **proposals** from them: rules, notes, facts, commitments and more. Each proposal carries a quote from the
source. A quote that cannot be found in the stored text is refused. Extraction never confirms anything: what
happens to a proposal next is decided by your [approval mode](approval-and-autonomy.md).

Extraction is **off by default**. Without it, Groundnote still stores and searches what people and agents file.

## How it works

- Every stored source version gets one extraction job, created in the same write as the version.
- A long source is cut into overlapping windows. The model sees one window at a time, in a frame that the
  server builds. The model has no tools.
- Code checks every output: quote found, schema valid, references only to what the server offered. An invalid
  output gets one more attempt with the reason; after that the job ends as `rejected_output`.
- A changed setting that is part of the profile (model, kinds, prompt version) creates new jobs for every
  source version. A new secret ruleset creates no new jobs; it only queues again the jobs rejected as
  `secret-detected` under another ruleset.

Background: [Memory](../memory.md) section 2 and [extraction package report](../memory/extraction.md).

## Choose a runner

`memory.extraction.runner` is `external` (default) or `internal`.

| | `external` | `internal` |
|---|---|---|
| Where the model is called | A separate program outside the service | Inside the Groundnote service |
| Billing | Your Claude subscription (`claude -p` on the runner machine) | Anthropic API, pay per token |
| Price in config | Optional for a model with a built-in list price, otherwise required | **Required** (`price`) |
| Secret | A service token with the right `extract` | An API key in the environment |
| Cost counted against the monthly cap | Yes, at the configured or list price (the runner reports `cost_usd: null`) | Yes, from the reported usage |

Which model names have a built-in list price: `claude-fable-5-1`, `claude-opus-5-5`, `claude-sonnet-5-5`
(`src/config/memory/prices.ts`, prices of 2026-10-06). For any other model name, enabling extraction is refused
(`extraction-needs-price`) unless you set `price` yourself.

> [!WARNING]
> Both runners send source text to Anthropic. Anthropic must be in `providers_allowed` of every scope that
> should be extracted, or its jobs end as `skipped` with reason `provider-not-allowed`. A subscription has other
> data terms than an API account with zero data retention. Settle them before you switch a scope on. See
> [Security checklist](security.md) and [Providers](../providers.md).

> [!NOTE]
> The code accepts `provider` values `anthropic`, `openai` and `local`, but both runners shipped today call
> Anthropic models (API or the `claude` command line tool).

What is sent: the text of the source in windows, and for a mail also the readable text of its attachments (text layer
or OCR). A proposal that quotes an attachment always goes to a person, in every approval mode.

## Settings

All keys sit under `memory` in `groundnote.json`. Every key has a default.

| Key | Default | Meaning |
|---|---|---|
| `extraction.enabled` | `false` | Master switch. |
| `extraction.runner` | `"external"` | `"external"` or `"internal"`. |
| `extraction.provider` | `"anthropic"` | Must be in the scope's `providers_allowed`. |
| `extraction.model` | none | **Required** when enabled. Part of the profile. |
| `extraction.api_key_env` | none | Internal only, required there. Name of an environment variable; must start with `GROUNDNOTE_EXTRACTION_`. |
| `extraction.price` | none | US dollars per million tokens: `input_usd_per_mtok` and `output_usd_per_mtok`; optional `cache_read_usd_per_mtok` and `cache_write_usd_per_mtok` (default: the model's list rate, else the input price for reads and twice the input price for writes). Required for `internal`. |
| `extraction.kinds` | all eight | Which entry kinds to extract: `rule`, `note`, `fact`, `resolution`, `commitment`, `question`, `trait`, `event`. |
| `extraction.max_tokens_per_job` | per kind | Input (cached input included) plus output of all model calls of one job, per kind of source. Defaults: `jamie` 400000, `mail` 1000000 (attachments are read whole), `chat` 400000, `notion` 400000. `{"mail": 150000}` changes one kind, a single number sets all four. 1000 to 2000000 each. |
| `extraction.claim_seconds` | `900` | Lease of a claimed job; must cover all windows of the longest source. 60 to 3600. |
| `budgets.extraction_usd_month` | `10` | Monthly cap in US dollars **per scope**. |
| `scopes.<scope>.budgets.extraction_usd_month` | none | Overrides the cap for one scope. |
| `scopes.<scope>.extraction_batch` | `false` | Backfill and re-extraction of this scope over the batch API, see below. |

At the cap, jobs wait in state `budget` and are released later. Nothing is dropped. The cap bounds what an honest
runner spends. It does not police a runner that reports a wrong cost
([extraction package report](../memory/extraction.md), "Known limits").

> [!TIP]
> A claim grants a job its measured need, at most `max_tokens_per_job`, and reserves exactly that against the cap; a
> job whose need passes the limit waits as `job-limit` without a call. A job that reaches its grant or the limit
> anyway ends as `failed(token-limit:<limit>)`. `<limit>` stands for the limit that was in force. A plain backfill does not queue such a job again, because it would spend the same tokens. Raise the limit, then queue those jobs with
> `extraction backfill <scope> --cut` ([below](#queue-again-the-mails-read-in-part)).

### Per connector: `extract`

An ingest connector for Notion has `extract`: `"off"` (default) or `"all"`. Pages are searchable and quotable
without extraction, so leave it `off` unless you want proposals from them. Before this release the value was a
boolean; `true` is now `"all"` and `false` is `"off"`. Mails and meetings from feeders are always extracted while
extraction is enabled. See [Sources overview](connectors/README.md).

```json
{
  "connectors": [
    {
      "id": "notion-main",
      "kind": "ingest",
      "system": "notion",
      "scope": "sales",
      "roots": ["workspace"],
      "extract": "all",
      "token_env": "GROUNDNOTE_CONNECTOR_NOTION_SALES"
    }
  ]
}
```

A job for a page of a connector with `extract: "off"` ends as `skipped` with reason `connector-extract-off`.

### Backfill over the batch API: `extraction_batch`

With `memory.scopes.<scope>.extraction_batch: true` the service runs backfill and re-extraction of that scope over
Anthropic's Message Batches API at half the price. Fresh source versions still take the normal claim of your runner.

- It needs `memory.extraction.api_key_env` and `provider: "anthropic"`, also beside the external runner: the batch
  runs inside the service with that key. Without `api_key_env` in the config the start is refused (`extraction-batch-needs-key`), with the variable unset
  or empty it is refused with `extraction-secret-missing`.
- Batches are not eligible for zero data retention. The provider keeps a batch until the service deletes it right
  after collecting, at most 29 days. Decide this per scope, as for the runner.
- A batch reserves its cost at the cap like single jobs. A job that fails twice in a batch moves to the normal claim.
- `doctor` shows the line `extraction-batch`, and `extraction status` the fields `reextraction` and `batches`. The line
  fails once a batch's steps have failed 10 times in a row (`batches.failing` names it with its last error); fix the
  cause from the service log (`extraction-batch-call-failed`). When a step fails once more after 60 failed steps in a
  row, the service deletes the batch at the provider, books its reservation as spent and queues its jobs again for the
  normal claim. A batch whose submit never answered is never given up this way: it keeps searching for its batch.
- Turn it off with `false` and a restart. A start without the key while a scope still holds an open batch fails with
  `extraction-batch-key-missing`: keep the key until `extraction status` shows no open batch.

## Prerequisites

- A running instance with at least one scope and an instance key ([Quickstart](quickstart.md)).
- `groundnote.json` is read at start. Every change below needs a restart of the service.
- Anthropic is listed in `providers_allowed` of each scope to extract, for example
  `{"name": "sales", "providers_allowed": ["anthropic"]}`.
- A decision on data terms (see the warning above).
- For `internal`: an Anthropic API key. For `external`: a machine with the `claude` command line tool signed in
  to a subscription, Node.js 22.13 or newer, and the npm package `groundnote`, which brings the runner as the command
  `groundnote-runner`; no checkout and no build.

## Steps

Pick one runner. `<scope>` stands for the name of one of your scopes, for example `sales`.

### Option A: internal runner (API)

1. Put the key into the env file from [install-docker.md](install-docker.md) (step 4, for example
   `/srv/groundnote/groundnote.env`). The variable name must start with `GROUNDNOTE_EXTRACTION_`. Add one line,
   `GROUNDNOTE_EXTRACTION_API_KEY=<your Anthropic API key>`, where `<your Anthropic API key>` is the key from your
   Anthropic console. Edit the file with an editor, not with a command that puts the key into your shell history.
   Never write the key into `groundnote.json`.

2. Add the settings. The price is required. The numbers below are the list price of `claude-sonnet-5-5` in the
   code; check your own price list.

   ```json
   {
     "scopes": [
       { "name": "sales", "providers_allowed": ["anthropic"] }
     ],
     "memory": {
       "extraction": {
         "enabled": true,
         "runner": "internal",
         "provider": "anthropic",
         "model": "claude-sonnet-5-5",
         "api_key_env": "GROUNDNOTE_EXTRACTION_API_KEY",
         "price": { "input_usd_per_mtok": 2, "output_usd_per_mtok": 10 }
       },
       "budgets": { "extraction_usd_month": 10 }
     }
   }
   ```

3. Recreate the container. `docker restart` does not read a changed env file, and the start would stop with
   `extraction-secret-missing`. Remove the container and run the `docker run` command of step 5 in
   [install-docker.md](install-docker.md) again. The volumes keep your data.

   ```sh
   docker stop groundnote && docker rm groundnote
   ```

The service runs the internal runner on its own timer, two jobs per tick. A missing key variable or a missing
price means no internal runner starts; `enabled` with `runner: internal` but without `api_key_env` or `price`
refuses the start.

### Option B: external runner (subscription)

1. Add the settings. `price` is optional for the three model names with a list price.

   ```json
   {
     "scopes": [
       { "name": "sales", "providers_allowed": ["anthropic"] }
     ],
     "memory": {
       "extraction": {
         "enabled": true,
         "runner": "external",
         "provider": "anthropic",
         "model": "claude-sonnet-5-5"
       }
     }
   }
   ```

2. Restart the service.

   ```sh
   docker restart groundnote
   ```

3. Create a service grant that has only the right `extract` and only the scopes the runner serves. The token is
   printed once. Save it to a file readable only by the runner's user.

   ```sh
   docker exec groundnote groundnote grants add --kind service --scope sales --rights extract --label "extraction runner" > runner.token
   chmod 600 runner.token
   ```

4. On the runner machine, install the package.

   ```sh
   npm install --global groundnote
   groundnote-runner --help
   ```

   Expected: one line that starts with `usage:` and ends with `groundnote-runner <scope> [<scope> …]`, exit code 0.
   `npm error code EACCES` means the global prefix is `/usr`, as with Node.js from the distribution or from
   NodeSource. Do not use `sudo`; install into the runner user's home instead, then repeat the two commands:

   ```sh
   npm config set prefix ~/.local
   export PATH="$HOME/.local/bin:$PATH"   # also in the user's ~/.profile, and in the service's PATH
   ```

   A Node.js from nvm installs into the home already. `command not found` means npm's global `bin` directory is not on
   `PATH`: `npm prefix --global` names the directory, the command lies in its `bin`. Way back:
   `npm uninstall --global groundnote`.

5. Run one tick. `GROUNDNOTE_URL` is the public address of your instance, and the last arguments are the scope
   names to serve. One tick claims up to `GROUNDNOTE_LIMIT` jobs (default 2, at most 10) and ends.

   ```sh
   GROUNDNOTE_URL=https://groundnote.example.org GROUNDNOTE_TOKEN_FILE=/opt/groundnote/runner.token \
     groundnote-runner sales
   ```

   Optional variables: `GROUNDNOTE_MODEL` (passed to `claude`), `GROUNDNOTE_CLAUDE` (path of the `claude`
   tool), `GROUNDNOTE_RUNNER` (name in the logs). Behind Cloudflare Access the runner sends a service token of its own
   in place of `GROUNDNOTE_TOKEN_FILE`: `GROUNDNOTE_ACCESS_CLIENT_ID_FILE` and `GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE`, as
   in [examples/runner/README.md](../../examples/runner/README.md#behind-cloudflare-access).

6. Schedule the tick every few minutes. On a Linux server, use the systemd units with their timers, their own system
   user and a start script that hands the subscription token to `claude`:
   [Linux with systemd](../../examples/runner/README.md#linux-with-systemd). On macOS, the launchd example in
   [../../examples/runner](../../examples/runner/README.md) (`run.sh` and `launchd.plist`) starts the runner from a
   checkout.

> [!CAUTION]
> The runner token can claim jobs and deliver results for its scopes. Treat it as a secret. A leaked token cannot
> read or confirm anything else, but it can report false costs and push the scope to its cap
> ([extraction package report](../memory/extraction.md), "Known limits").

### Fill in what was stored before

New source versions get jobs automatically. For versions stored before you switched extraction on, queue jobs once
per scope:

1. Backfill.

   ```sh
   docker exec groundnote groundnote extraction backfill sales
   ```

## Expected output

`groundnote extraction status sales --json` prints one line; here it is formatted for reading (values are illustrative):

```json
{
  "scope": "sales",
  "enabled": true,
  "profile_hash": "…",
  "states": {
    "queued": 3,
    "done": 41,
    "empty": 12
  },
  "overdue": 0,
  "reextraction": {
    "open": 0,
    "done": 0
  },
  "batches": {
    "open": 0,
    "oldest_submitted_at": null,
    "undeleted": 0,
    "lost": 0,
    "failing": []
  },
  "over_volume": 0,
  "failed": {},
  "spent_usd_month": 0.84,
  "cap_usd_month": 10,
  "max_tokens_per_job": 1000000,
  "reserve_usd_job": 1.2,
  "source_kinds": {
    "mail": {
      "max_tokens_per_job": 1000000,
      "reserve_usd_job": 0.12,
      "open": 3,
      "token_limit": {},
      "job_limit": {}
    },
    "jamie": {
      "max_tokens_per_job": 400000,
      "reserve_usd_job": 1.2,
      "open": 0,
      "token_limit": {},
      "job_limit": {}
    },
    "chat": {
      "max_tokens_per_job": 400000,
      "reserve_usd_job": 1.2,
      "open": 0,
      "token_limit": {},
      "job_limit": {}
    },
    "notion": {
      "max_tokens_per_job": 400000,
      "reserve_usd_job": 1.2,
      "open": 0,
      "token_limit": {},
      "job_limit": {}
    }
  }
}
```

- `enabled: true` means the profile is complete and extraction runs for this scope.
- `states` counts jobs by state: `queued`, `claimed`, `retry_wait`, `budget`, `done`, `empty`, `skipped`,
  `failed`, `rejected_output`.
- `spent_usd_month` and `cap_usd_month` show the month's spending against the cap.
- `max_tokens_per_job` and `reserve_usd_job` at the head are the largest over the kinds of source and hold for no job
  in particular; what holds for a job is `source_kinds.<kind>`, with open jobs and failed jobs by the token limit they
  ran into. `reserve_usd_job` of a kind is the largest reservation of an open job, its measured need (D436), or the
  reservation of the whole limit while no job is open or one is not measured yet.
- `reextraction` counts versions an older profile extracted, `batches` the scope's batches (see the batch section).
- `groundnote extraction backfill sales --json` prints `{"scope":"sales","created":<number>,"secret_requeued":<number>}`:
  `secret_requeued` counts the open jobs of `created` a secret scan of another ruleset had rejected, also under a
  superseded prompt version (D411, D485). With `--cut` it prints `created` and
  `"cut":{"token_limit":<number>,"attachments_not_read":<number>,"token_limit_held":<number>}`.

## Check

1. Show the status. The command exits with 1 while any job is overdue (a stored version without a result after
   24 hours).

   ```sh
   docker exec groundnote groundnote extraction status sales
   ```

2. Run the doctor. These lines concern extraction: `extraction-overdue`, `extraction-failed` (jobs ended by a fault
   of the service or a lost lease) and `extraction-token-limit`.

   ```sh
   docker exec groundnote groundnote doctor
   ```

3. Open the approval page and look for new proposals ([Approval and autonomy](approval-and-autonomy.md)).

### When the doctor warns about stuck jobs

| Line | Cause | What to do |
|---|---|---|
| `extraction-overdue` (fail) | No runner is claiming, or it is slow. | Check the runner: schedule, token, usage limit. |
| `extraction-failed`, code `lease-expired` | The runner let the lease run out once more after the last retry delay, for example at its subscription usage limit, or `claim_seconds` is too short. | Fix the runner, then `extraction backfill <scope> --expired`. |
| `extraction-failed`, code `deliver-failed:<class>` | An unexpected error inside the service. `<class>` is the error class. | Read the service log line `extraction-deliver-failed`, fix the cause, then `extraction backfill <scope>`. |
| `extraction-job-limit` | A job was measured before its first call as larger than `max_tokens_per_job` or over 200 windows, and waits. | Raise the limit to the need it names; the jobs run on their own. |
| `extraction-token-limit` | A job hit `max_tokens_per_job` although its estimate fit. | Raise the limit; the line turns ok. Then `extraction backfill <scope> --cut` queues the old jobs again. |
| `extraction-estimate-exhausted` | A job granted its whole estimated need ran out of it below `max_tokens_per_job`. | Recalibrate the estimate (`EXTRACTION_CHARS_PER_TOKEN`, `EXTERNAL_INPUT_FACTOR`, log line `extraction-estimate`); once the estimate in force gives another mark (status `estimate_mark`), `extraction backfill <scope> --cut` queues the jobs again; a higher limit would not carry them (D451) |

```sh
docker exec groundnote groundnote extraction backfill sales --expired
```

`--expired` also queues the `lease-expired` jobs of the current profile, with attempts reset, and gives a version whose
`p3` or `p4` job ended so a new job (D476). Neither a start nor the
first claim does this on its own, because a runner that cannot finish within `claim_seconds` would hit the same
limit again.

### Queue again the mails read in part

Before prompt `p4` (D436) a mail was read in part in two ways: its attachments were cut (the result names
`attachments_not_read`), or the job ended as `failed(token-limit:<n>)`. Since `p4` every mail is read whole, but neither
its update nor that of `p5` (D476) extracts the stored versions again: a result of `p3` or `p4` stays the result of its
version. `--cut` queues the versions still read in part again under the current profile (D438), nothing else; one a
`p4` run read whole meanwhile is not among them.

`p5` is live with the update. If an eval set is set up (`GROUNDNOTE_EVAL_DIR`), you may first check that a quality
run after the update is green (`doctor` line `quality`; the new prompt changes the quality fingerprint, D347). That is
an operating check; the code does not enforce it.

1. If `extraction-token-limit` warns, raise `memory.extraction.max_tokens_per_job.<kind>` first, or the jobs end there
   again.
2. See what it would queue and cost, without queueing anything:

   ```sh
   docker exec groundnote groundnote extraction backfill sales --cut --dry-run --json
   ```

   `dry_run.need_tokens` and `dry_run.max_usd` are the tokens the claims would grant by the estimate and their upper
   bound in USD, every token at the dearest rate; `dry_run.estimate_usd` is what they are expected to cost, input and
   output each at its own rate (both at the batch price for jobs of the batch lane). With `--cut`, `dry_run.versions_without_job` counts only
   the new jobs of the versions read in part. The plain `extraction backfill sales --dry-run` shows the same for every
   version without a job of the current profile and the jobs a fault ended; `--cut` never queues those.
3. Queue them, once per scope:

   ```sh
   docker exec groundnote groundnote extraction backfill sales --cut --json
   ```

   The answer counts the queued jobs per reason, for example
   `{"scope":"sales","created":5,"cut":{"token_limit":3,"attachments_not_read":2,"token_limit_held":0}}`.
   `token_limit_held` counts the jobs at a limit no lower than the one of their kind today; they stay failed until you
   raise it and call again. The jobs run on the batch lane
   while batch is on for the scope, else on `live`, and spend tokens like any job.
4. Check with `extraction status sales` that the open jobs go down, then look at the approval page.

The old `p3` or `p4` job stays as the history of its version, with its entries and the proposals it made; the version
gets a new job of `p5`. Proposals of the new run may repeat what the partial run proposed already. A second call queues
nothing, and a scope you do not name stays untouched.

## Roll back

1. Stop new jobs: set `"enabled": false` under `memory.extraction`, then restart.

   ```sh
   docker restart groundnote
   ```

2. For an external runner, remove its schedule and disable its grant. Find the grant id with `grants list`
   (it looks like `service:3`).

   ```sh
   docker exec groundnote groundnote grants list --scope sales
   docker exec groundnote groundnote grants disable service:3
   ```

3. For an internal runner, remove the `GROUNDNOTE_EXTRACTION_API_KEY` line from the env file and recreate the
   container as in step 3 of Option A (`docker stop groundnote && docker rm groundnote`, then the `docker run` of
   [install-docker.md](install-docker.md) step 5). Do this after step 1, or the start fails on the missing key.

Proposals that extraction already filed stay. Reject them on the approval page, or let them expire after
`approval.proposal_ttl_days`. Jobs already waiting stay in the database and run again if you switch extraction on
with the same profile.

## What it costs

Groundnote does not publish a measured price per mail or meeting. What the code and docs support:

- The cap: 10 US dollars per scope and month unless you change it. Spending is visible in `extraction status`.
- Prices per million tokens in the code: `claude-fable-5-1` 10 input / 50 output, `claude-opus-5-5` 4 / 20,
  `claude-sonnet-5-5` 2 / 10. Both runners report how much input was read from or written to the cache, and
  it is booked at the cache rates: the model's list rates, or `price.cache_read_usd_per_mtok` and
  `cache_write_usd_per_mtok` (default: the input price for reads, twice the input price for writes). A batch costs half.
- Size: in practice test 3, one window took about 22,000 tokens. At the `claude-sonnet-5-5` list input price that
  is about 0.04 US dollars per window as an order of magnitude (arithmetic, not a measurement). A long meeting has
  several windows.
- With the `external` runner a subscription has no price per call, but the number booked against the cap is still
  computed, so the cap holds for every runner.

Start with a low cap, watch `spent_usd_month` for a week, then adjust.

## Known limits

- The `claude` tool is started with tools, MCP servers and settings switched off. Its flags were checked against one
  version of the tool (2026-11-07). A different version can behave differently.
- A model call that fails halfway books nothing for the windows that already ran, and the job is retried.
- Retries after a lost lease wait 1 minute, 10 minutes, 1 hour, 6 hours and 1 day, then the job fails.

Related: [Configuration reference](configuration-reference.md), [Operations](operations.md),
[Security checklist](security.md).
