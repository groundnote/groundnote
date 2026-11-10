# External extraction runner

`run.sh` starts the external runner (`dist/extraction/external-main.js`, built by `pnpm build`) of
[docs/memory.md](../../docs/memory.md) §2. It claims jobs with
`POST /v1/extraction/jobs/claim`, sends every window to `claude -p` with all tools, MCP servers and
settings switched off, and delivers one output per window with `POST /v1/extraction/jobs/:id/result`.
A refused first output comes back with a remedy; the runner tries once more with it, as the internal
runner does. A crash leaves the lease to run out; the server then counts a transient failure and hands
the job out again later.

- **Grant:** a service grant with the right `extract` and the scopes it serves, nothing else.
- **Cost:** a subscription has no price per call, so `cost_usd` is `null` and nothing counts against
  `extraction_usd_month`; the token limit of each claim still holds.
- **Data terms:** a subscription has other data terms than an API with zero data retention. Settle them
  before a scope is switched on (§11).
- **Schedule:** run it every few minutes, for example with `launchd.plist` in this directory
  (`launchctl load ~/Library/LaunchAgents/org.groundnote.runner.plist`). One run claims at most
  `GROUNDNOTE_LIMIT` jobs (default 2) and ends.

```sh
GROUNDNOTE_URL=https://groundnote.example.org GROUNDNOTE_TOKEN_FILE=/opt/groundnote/runner.token \
  GROUNDNOTE_HOME=/opt/groundnote sh examples/runner/run.sh acme beta
```
