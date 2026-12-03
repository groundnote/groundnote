# External extraction runner

`run.sh` starts the external runner (`dist/extraction/external-main.js`, built by `pnpm build`) of
[docs/memory.md](../../docs/memory.md) §2. It claims jobs with
`POST /v1/extraction/jobs/claim`, sends every window to `claude -p` with all tools, MCP servers and
settings switched off, and delivers one output per window with `POST /v1/extraction/jobs/:id/result`.
A refused first output comes back with a remedy; the runner tries once more with it, as the internal
runner does. A crash leaves the lease to run out; the server then counts a transient failure and hands
the job out again later.

- **Grant:** a service grant with the right `extract` and the scopes it serves, nothing else.
- **Cost:** a subscription has no price per call, so the runner reports `cost_usd: null` and the server books the
  configured or built-in list price of the model against `extraction_usd_month` (`src/extraction/service.ts`); the
  token limit of each claim holds as well. The list price is a measure for the cap, not what the subscription is billed.
- **Data terms:** a subscription has other data terms than an API with zero data retention. Settle them
  before a scope is switched on (§11).
- **Schedule:** run it every few minutes, for example with `launchd.plist` in this directory
  (`launchctl load ~/Library/LaunchAgents/org.groundnote.runner.plist`). One run claims at most
  `GROUNDNOTE_LIMIT` jobs (default 2) and ends.

```sh
GROUNDNOTE_URL=https://groundnote.example.org GROUNDNOTE_TOKEN_FILE=/opt/groundnote/runner.token \
  GROUNDNOTE_HOME=/opt/groundnote sh examples/runner/run.sh acme beta
```

## External sample judge

`judge.sh` starts the runner of the external sample judge (`dist/extraction/judge-external-main.js`,
[docs/approval-modes.md](../../docs/approval-modes.md) §2, D491). Per scope it fetches one open item of the weekly sample
with `POST /v1/approval/:scope/sample/pending`, sends the prompt the server rendered to `claude -p` with the model the
server names and all tools, MCP servers and settings switched off, and delivers the raw answer with
`POST /v1/approval/:scope/sample/judgements`; the server checks it and stores the class. It goes on until nothing is left.

- **Grant:** a service grant with the right `judge` and the scopes it serves, nothing else. The token never reaches the
  `claude` process.
- **Limits:** at most `GROUNDNOTE_LIMIT` model calls a run (default 60, at most 100). Two calls in a row without an answer
  end the run with exit 3, a refused grant with exit 4, a network or server error with exit 1.
- **Dry run:** `GROUNDNOTE_DRY_RUN=1` fetches once per scope and reports what is left; it asks no model and delivers nothing.
- **Output:** nothing on stdout, one JSON line with counts on stderr (`judge-runner-run`); never a statement, a window or an
  answer. `GROUNDNOTE_RUNNER` (letters, digits, `_`, `-`) prefixes the run id.
- **Schedule:** once a day is enough; an empty fetch costs no model call.

```sh
GROUNDNOTE_URL=https://groundnote.example.org GROUNDNOTE_TOKEN_FILE=/opt/groundnote/judge.token \
  GROUNDNOTE_HOME=/opt/groundnote sh examples/runner/judge.sh acme beta
```
