# External extraction runner

## Installation

Both runners come with the npm package `groundnote`, published with provenance by the release workflow
([docs/releasing.md](../../docs/releasing.md)). On the runner machine, with Node.js 22.13 or newer and the `claude`
command line tool, no checkout and no build:

```sh
npm install --global groundnote
groundnote-runner --help
groundnote-judge-runner --help
```

Each prints one line starting with `usage:` and exits 0. `npm error code EACCES` means the global prefix is `/usr`
(Node.js from the distribution or from NodeSource): instead of `sudo`, run `npm config set prefix ~/.local`, put
`$HOME/.local/bin` on `PATH` (also in `~/.profile` and the scheduler's `PATH`) and install again; a Node.js from nvm
installs into the home already. `npx --package groundnote groundnote-runner …` runs a runner without a global install.
Way back: `npm uninstall --global groundnote`.

For development from a checkout, `pnpm build` writes the same programs to `dist/extraction/external-main.js` and
`dist/extraction/judge-external-main.js`; `run.sh` and `judge.sh` in this directory start them from
`GROUNDNOTE_HOME` (default `/opt/groundnote`), as does `launchd.plist`.

## Extraction runner

`groundnote-runner` is the external runner of [docs/memory.md](../../docs/memory.md) §2. It claims jobs with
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
- **Schedule:** run it every few minutes: on Linux with the systemd units of [Linux with systemd](#linux-with-systemd),
  on macOS with `launchd.plist` in this directory on a checkout
  (`launchctl load ~/Library/LaunchAgents/org.groundnote.runner.plist`). One run claims at most
  `GROUNDNOTE_LIMIT` jobs (default 2) and ends.

```sh
GROUNDNOTE_URL=https://groundnote.example.org GROUNDNOTE_TOKEN_FILE=/opt/groundnote/runner.token \
  groundnote-runner acme beta
```

From a checkout: `GROUNDNOTE_HOME=/opt/groundnote sh examples/runner/run.sh acme beta`.

## External sample judge

`groundnote-judge-runner` is the runner of the external sample judge
([docs/approval-modes.md](../../docs/approval-modes.md) §2, D491). Per scope it fetches one open item of the weekly sample
with `POST /v1/approval/:scope/sample/pending`, sends the prompt the server rendered to `claude -p` with the model the
server names and all tools, MCP servers and settings switched off, and delivers the raw answer with
`POST /v1/approval/:scope/sample/judgements`; the server checks it and stores the class. It goes on until nothing is left.

- **Grant:** a service grant with the right `judge` and the scopes it serves, nothing else. The token never reaches the
  `claude` process.
- **Limits:** at most `GROUNDNOTE_LIMIT` model calls a run (default 60, at most 100). Two calls in a row without an answer
  end the run with exit 3, a refused grant with exit 4, a network or server error with exit 1.
- **Dry run:** `GROUNDNOTE_DRY_RUN=1` fetches once per scope and reports what is left; it asks no model and delivers nothing.
- **Output:** a run writes nothing on stdout (only `--help` does), one JSON line with counts on stderr (`judge-runner-run`); never a statement, a window or an
  answer. `GROUNDNOTE_RUNNER` (letters, digits, `_`, `-`) prefixes the run id.
- **Schedule:** once a day is enough; an empty fetch costs no model call.

```sh
GROUNDNOTE_URL=https://groundnote.example.org GROUNDNOTE_TOKEN_FILE=/opt/groundnote/judge.token \
  groundnote-judge-runner acme beta
```

From a checkout: `GROUNDNOTE_HOME=/opt/groundnote sh examples/runner/judge.sh acme beta`.

## Linux with systemd

Both runners on the server of the service, each as a `Type=oneshot` unit with a timer, under their own system user
`groundnote-runner` without a login shell, separate from the service user `groundnote`. The units and the start script
are in [`../systemd`](../systemd) and in this directory:

| File on the server | Owner, mode | From |
|---|---|---|
| `/etc/systemd/system/groundnote-runner.service`, `.timer` | root, 0644 | [`groundnote-runner.service`](../systemd/groundnote-runner.service), [`.timer`](../systemd/groundnote-runner.timer): a tick every 5 minutes |
| `/etc/systemd/system/groundnote-judge.service`, `.timer` | root, 0644 | [`groundnote-judge.service`](../systemd/groundnote-judge.service), [`.timer`](../systemd/groundnote-judge.timer): daily at 04:30 Europe/Berlin |
| `/usr/local/lib/groundnote/claude-with-token` | root, 0755 | [`claude-with-token.sh`](claude-with-token.sh), unchanged |
| `/etc/groundnote/claude-token` | `groundnote-runner`, 0400 | the token of `claude setup-token`, written by you, by hand |
| `/etc/groundnote/runner.token`, `judge.token` | `groundnote-runner`, 0600 | `groundnote grants add`, rights `extract` and `judge` |
| `/var/lib/groundnote-runner` | `groundnote-runner`, 0700 | created by systemd (`StateDirectory=`); `HOME` of `claude` |

**How the subscription token reaches `claude`.** Both units set `GROUNDNOTE_CLAUDE` to the start script. The runner calls
it in place of `claude`; the script checks that the token file belongs to the runner user and has no rights for group or
others, reads it, exports `CLAUDE_CODE_OAUTH_TOKEN` and replaces itself with `claude`. The token stands neither in a
unit nor in the environment of the runner process, only in that of `claude`. Groundnote never reads or stores it. The
same user can read the file, so this keeps the token out of the runner's memory, not out of reach of its user.

> [!IMPORTANT]
> A token from `claude setup-token` is meant for scripts and pipelines and lasts one year. Whether the subscription
> terms allow an unattended timer is not stated explicitly in what Anthropic publishes. The Consumer Terms § 3 No. 7
> forbid access "through automated or non-human means … except via an Anthropic API Key or where we otherwise
> explicitly permit it" ([Anthropic Consumer Terms](https://www.anthropic.com/legal/consumer-terms), retrieved
> 2026-12-03). Read them before you rely on a timer; with an API key, use the internal runner instead
> ([Extraction](../../docs/guide/extraction.md), option A).

### Install

The commands run on a Debian or Ubuntu server where the service runs bare metal
([Install without Docker](../../docs/guide/install-bare-metal.md)), as a user with `sudo`. Replace `sales` by your scopes.

1. Node.js 22.13 or newer, the runners and `claude`, all outside `/home` and `/root`: the units hide both
   (`ProtectHome=yes`). A Node.js from nvm lives in a home and does not work here; use the distribution's or NodeSource's.

   ```sh
   sudo npm install --global --prefix /usr/local groundnote @anthropic-ai/claude-code
   command -v groundnote-runner groundnote-judge-runner claude
   ```

   Expected: `/usr/local/bin/groundnote-runner`, `/usr/local/bin/groundnote-judge-runner`, `/usr/local/bin/claude`.

2. The user and the start script:

   ```sh
   sudo useradd --system --no-create-home --home-dir /var/lib/groundnote-runner --shell /usr/sbin/nologin groundnote-runner
   sudo install -d -o root -g root -m 0755 /usr/local/lib/groundnote
   sudo install -o root -g root -m 0755 examples/runner/claude-with-token.sh /usr/local/lib/groundnote/claude-with-token
   ```

   Without a checkout, take the file from the repository at the tag of your version. `/etc/groundnote` must stay
   `root:root 0755` (as in the install guide), so that the runner user reaches its files there.

3. The subscription token, only by hand. Run `claude setup-token` where you can sign in with a browser; it prints the
   token once and stores it nowhere. Paste it on the server, then press Enter and Ctrl-D; it never enters the shell
   history:

   ```sh
   sudo sh -c 'umask 077; cat > /etc/groundnote/claude-token'
   sudo chown groundnote-runner:groundnote-runner /etc/groundnote/claude-token
   sudo chmod 0400 /etc/groundnote/claude-token
   ```

4. The grant tokens. Each grant has only its right and the scopes its runner serves; the token is printed once and goes
   straight into its file:

   ```sh
   sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
     groundnote grants add --kind service --scope sales --rights extract --label "extraction runner"' \
     | sudo install -m 0600 -o groundnote-runner -g groundnote-runner /dev/stdin /etc/groundnote/runner.token
   sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
     groundnote grants add --kind service --scope sales --rights judge --label "sample judge"' \
     | sudo install -m 0600 -o groundnote-runner -g groundnote-runner /dev/stdin /etc/groundnote/judge.token
   ```

   The extraction runner needs `"runner": "external"` in `memory.extraction` ([Extraction](../../docs/guide/extraction.md),
   option B), the judge the external sample judge of the scope ([docs/approval-modes.md](../../docs/approval-modes.md) §2).
   Both units reach the service at `GROUNDNOTE_URL=http://127.0.0.1:8794`; change it in the unit if yours listens elsewhere.

5. The units. Put your scopes into `ExecStart=` of both services, then:

   ```sh
   sudo install -m 0644 examples/systemd/groundnote-runner.service examples/systemd/groundnote-runner.timer \
     examples/systemd/groundnote-judge.service examples/systemd/groundnote-judge.timer /etc/systemd/system/
   sudo systemd-analyze verify /etc/systemd/system/groundnote-runner.service /etc/systemd/system/groundnote-judge.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now groundnote-runner.timer groundnote-judge.timer
   ```

   `systemd-analyze verify` prints nothing when the units are fine.

### Check

Run these on the server after the install; together they are the check of a fresh server.

```sh
systemctl list-timers 'groundnote-*'
sudo systemctl start groundnote-runner.service
systemctl show -p Result -p ExecMainStatus groundnote-runner.service
journalctl -u groundnote-runner -n 20 --no-pager
sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a; groundnote extraction status sales'
sudo ls -A /var/lib/groundnote-runner
```

1. `list-timers` shows both timers with their next run; the runner's is at most 5 minutes away.
2. The start returns after the tick; `Result=success` and `ExecMainStatus=0`. The journal holds the runner's line of
   counts, never a window, an answer or a token.
3. `extraction status`: after a tick with open work, `states.done` (or `empty`) has grown by the claimed jobs and
   `overdue` is 0. With nothing queued, the tick claims nothing and the counts stay.
4. `/var/lib/groundnote-runner` holds what `claude` wrote into its `HOME`.
5. The token stands only in the `claude` process. While a tick runs (start it and run this within a few seconds), the
   lines print only variable names, never a value:

   ```sh
   for pid in $(pgrep -u groundnote-runner); do
     printf '%s %s: ' "$pid" "$(ps -o comm= -p "$pid")"
     sudo cat "/proc/$pid/environ" | tr '\0' '\n' | cut -d= -f1 | grep -x CLAUDE_CODE_OAUTH_TOKEN || echo none
   done
   ```

   Expected: `none` for the `node` process of the runner, `CLAUDE_CODE_OAUTH_TOKEN` for the `claude` process.

A failing tick names its cause in the journal: `claude-with-token: … must belong to …` or `… has mode …` means the token
file of step 3; `Permission denied` on an executable means a program in `/home` or `/root`.

### Way back

```sh
sudo systemctl disable --now groundnote-runner.timer groundnote-judge.timer
sudo rm /etc/systemd/system/groundnote-runner.service /etc/systemd/system/groundnote-runner.timer \
  /etc/systemd/system/groundnote-judge.service /etc/systemd/system/groundnote-judge.timer
sudo systemctl daemon-reload
sudo rm /etc/groundnote/claude-token /etc/groundnote/runner.token /etc/groundnote/judge.token \
  /usr/local/lib/groundnote/claude-with-token
sudo userdel groundnote-runner
sudo rm -r /var/lib/groundnote-runner
sudo npm uninstall --global --prefix /usr/local groundnote @anthropic-ai/claude-code
```

Then disable both grants (`groundnote grants disable <grant-id>`, as in step 4). The token of `claude setup-token` stays
valid until it expires; deleting the file only takes it off the server. Open jobs that a tick claimed run out with
their lease and go back into the queue.
