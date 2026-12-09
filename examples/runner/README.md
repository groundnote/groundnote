# External extraction runner

## Installation

Groundnote is not published on npm (`npm install groundnote` answers `404`). The runners are in the release image on
ghcr.io, the one the service runs; that is the way on Linux. Either way, the runner's own user only reads and runs the
files: an administrator installs them, and that user never joins the group `docker`, which is as good as root, since
it hands `claude` text from other people's mails.

**Linux with Docker**, with Node.js 22.13 or newer and the `claude` command line tool, no checkout and no build. Run it
as an administrator with `sudo`; `<dir>` is a directory that only root may write, on a server `/opt/groundnote-runner`
as in [Install](#install). The same lines update the runner after the service moves to a new release: set
`GN_VERSION`, run them again.

```sh
set -o pipefail
GN_VERSION=0.3.0              # the version of your service: groundnote version
GN_DIGEST="$(curl -fsSL "https://github.com/groundnote/groundnote/releases/download/v$GN_VERSION/image-digest.txt")"
sudo install -d -o root -g root -m 0755 <dir> <dir>/bin
sudo rm -rf <dir>/app
sudo docker run --rm --entrypoint tar "ghcr.io/groundnote/groundnote@$GN_DIGEST" -C / -cf - app | sudo tar -xf - -C <dir>
sudo chmod 0755 <dir>/app/dist/extraction/external-main.js <dir>/app/dist/extraction/judge-external-main.js
sudo ln -sfn ../app/dist/extraction/external-main.js <dir>/bin/groundnote-runner
sudo ln -sfn ../app/dist/extraction/judge-external-main.js <dir>/bin/groundnote-judge-runner
<dir>/bin/groundnote-runner --help
<dir>/bin/groundnote-judge-runner --help
```

Each prints one line starting with `usage:` and exits 0. `<dir>/app` is the image's `/app`, owned by root: the programs
under `dist` and the image's `node_modules` (about 306 MB with the embedder for search stages b and c, which the runners
do not load). The image is pulled by the digest of the release, so the runner is the same build as the service. Way
back: `sudo rm -r <dir>`.

**Without Docker**, for example on macOS: a checkout of the release tag. First the version:

```sh
GN_VERSION=0.3.0              # the version of your service: groundnote version
```

Then build as in step 2 of [Install without Docker](../../docs/guide/install-bare-metal.md), but clone with
`git clone --branch "v$GN_VERSION" …` instead of `main`. `pnpm build` writes the programs with mode 0644, so make them
executable and put them into a `bin` of the checkout:

```sh
cd /opt/groundnote
chmod 0755 dist/extraction/external-main.js dist/extraction/judge-external-main.js
mkdir -p bin
ln -sfn ../dist/extraction/external-main.js bin/groundnote-runner
ln -sfn ../dist/extraction/judge-external-main.js bin/groundnote-judge-runner
bin/groundnote-runner --help
```

`run.sh` and `judge.sh` in this directory start the same programs from `GROUNDNOTE_HOME` (default `/opt/groundnote`),
as does `launchd.plist`. This way was not run on macOS.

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

Both runners on a Linux server, each as a `Type=oneshot` unit with a timer and its own system user without a login
shell: `groundnote-runner` for extraction, `groundnote-judge` for the sample judge, both separate from the service user
`groundnote`. Each user reads only its own grant token; both read the subscription token through the group
`groundnote-claude`.

| File on the server | Owner, mode | From |
|---|---|---|
| `/opt/groundnote-runner` | root, 0755 | the runners from the release image under `app/` with links in `bin/`, and `claude` from npm with a fixed version; nothing else is installed there |
| `/etc/systemd/system/groundnote-runner.service`, `.timer` | root, 0644 | [`groundnote-runner.service`](../systemd/groundnote-runner.service), [`.timer`](../systemd/groundnote-runner.timer): a tick every 5 minutes |
| `/etc/systemd/system/groundnote-judge.service`, `.timer` | root, 0644 | [`groundnote-judge.service`](../systemd/groundnote-judge.service), [`.timer`](../systemd/groundnote-judge.timer): daily at 04:30 Europe/Berlin |
| `/usr/local/lib/groundnote/claude-with-token` | root, 0755 | [`claude-with-token.sh`](claude-with-token.sh), unchanged |
| `/etc/groundnote/claude-token` | root:`groundnote-claude`, 0440 | the token of `claude setup-token`, written by you, by hand |
| `/etc/groundnote/runner.token`, `judge.token` | root:root, 0600 | `groundnote grants add`, rights `extract` and `judge`; systemd hands each to its unit alone (`LoadCredential=`) |
| `/var/lib/groundnote-runner`, `/var/lib/groundnote-judge` | the unit's user, 0700 | created by systemd (`StateDirectory=`); `HOME` of `claude` |

**How the subscription token reaches `claude`.** Both units set `GROUNDNOTE_CLAUDE` to the start script. The runner calls
it in place of `claude`; the script checks that the token file belongs to root and the group `groundnote-claude` with
mode 0440, reads it, exports `CLAUDE_CODE_OAUTH_TOKEN` and replaces itself with `/opt/groundnote-runner/bin/claude`. The
token stands neither in a unit nor in the environment of the runner process, only in that of `claude`. Groundnote never
reads or stores it. The runner user can read the file, so this keeps the token out of the runner's memory, not out of
reach of its user.

**How the runners reach the service.** `GROUNDNOTE_URL` is the public HTTPS address of your instance, as for a runner
on another machine, never a port on `127.0.0.1`: while the service restarts, any local user could take that port, receive
the grant token and hand the runner prompts of their own. TLS proves only the endpoint that terminates it for your
address (an edge or a proxy), not the service behind it. Behind Cloudflare Access each runner logs in with a service
token of its own in place of the grant token ([Behind Cloudflare Access](#behind-cloudflare-access)).

> [!IMPORTANT]
> A token from `claude setup-token` is meant for scripts and pipelines and lasts one year. Whether the subscription
> terms allow an unattended timer is not stated explicitly in what Anthropic publishes. The Consumer Terms § 3 No. 7
> forbid access "through automated or non-human means … except via an Anthropic API Key or where we otherwise
> explicitly permit it" ([Anthropic Consumer Terms](https://www.anthropic.com/legal/consumer-terms), retrieved
> 2026-12-03). Read them before you rely on a timer; with an API key, use the internal runner instead
> ([Extraction](../../docs/guide/extraction.md), option A).

### Install

Debian or Ubuntu with systemd 250 or newer (`LoadCredential=` needs 247, `ProcSubset=pid` together with
`ProtectKernelTunables=yes` and `ProtectKernelLogs=yes` 250,
[systemd NEWS](https://github.com/systemd/systemd/blob/main/NEWS), retrieved 2026-12-04) and Node.js 22.13 or newer from the distribution or NodeSource (not from nvm:
the units hide `/home` and `/root`), as a user with `sudo`, without a checkout, with Docker and the release image of the
service on the same host (step 2 reads the runners out of it). Replace `sales` by your scopes and
`https://groundnote.example.org` by your address.

1. Versions and the files of the units, from the release tag of your service. Release tags `v*` cannot be moved or
   deleted ([docs/releasing.md](../../docs/releasing.md)); there are no separate checksums for these files, so read
   them before you install them (step 5 checks them with systemd).

   ```sh
   GN_VERSION=0.3.0              # the version of your service: groundnote version
   CLAUDE_VERSION=2.1.336        # the version of claude these units were checked with
   cd "$(mktemp -d)"
   for f in examples/systemd/groundnote-runner.service examples/systemd/groundnote-runner.timer \
     examples/systemd/groundnote-judge.service examples/systemd/groundnote-judge.timer examples/runner/claude-with-token.sh; do
     curl -fsSLO "https://raw.githubusercontent.com/groundnote/groundnote/v$GN_VERSION/$f"
   done
   ls
   ```

   Expected: the five files. `curl: (22) … 404` means that tag does not have them yet; take the first release that does.

2. The runners and `claude` in their own prefix, so that their `groundnote` command never shadows the CLI of
   the service in `/usr/local/bin`. Groundnote is not on npm: the runners come out of the release image of the
   service (`image-digest.txt` of the release, as in [Install with Docker](../../docs/guide/install-docker.md) step 1),
   `claude` from npm:

   ```sh
   set -o pipefail
   GN_DIGEST="$(curl -fsSL "https://github.com/groundnote/groundnote/releases/download/v$GN_VERSION/image-digest.txt")"
   sudo install -d -o root -g root -m 0755 /opt/groundnote-runner /opt/groundnote-runner/bin
   sudo rm -rf /opt/groundnote-runner/app
   sudo docker run --rm --entrypoint tar "ghcr.io/groundnote/groundnote@$GN_DIGEST" -C / -cf - app \
     | sudo tar -xf - -C /opt/groundnote-runner
   sudo chmod 0755 /opt/groundnote-runner/app/dist/extraction/external-main.js \
     /opt/groundnote-runner/app/dist/extraction/judge-external-main.js
   sudo ln -sfn ../app/dist/extraction/external-main.js /opt/groundnote-runner/bin/groundnote-runner
   sudo ln -sfn ../app/dist/extraction/judge-external-main.js /opt/groundnote-runner/bin/groundnote-judge-runner
   sudo ln -sfn ../app/dist/ops/cli.js /opt/groundnote-runner/bin/groundnote
   sudo npm install --global --prefix /opt/groundnote-runner "@anthropic-ai/claude-code@$CLAUDE_VERSION"
   ls /opt/groundnote-runner/bin
   ```

   Expected: `claude`, `groundnote`, `groundnote-judge-runner`, `groundnote-runner`. After the service moves to a new
   release, run step 1 and this step again with the new `GN_VERSION`. A server without Docker builds the runners from a
   checkout of the tag instead and links its `bin/groundnote-runner` and `bin/groundnote-judge-runner`
   ([Installation](#installation)) into `/opt/groundnote-runner/bin`.

3. The group, the users and the start script, in the directory of step 1:

   ```sh
   sudo groupadd --system groundnote-claude
   sudo useradd --system --no-create-home --home-dir /var/lib/groundnote-runner --shell /usr/sbin/nologin \
     --groups groundnote-claude groundnote-runner
   sudo useradd --system --no-create-home --home-dir /var/lib/groundnote-judge --shell /usr/sbin/nologin \
     --groups groundnote-claude groundnote-judge
   sudo install -d -o root -g root -m 0755 /usr/local/lib/groundnote
   sudo install -o root -g root -m 0755 claude-with-token.sh /usr/local/lib/groundnote/claude-with-token
   ```

   `/etc/groundnote` must stay `root:root 0755`, as in [Install without Docker](../../docs/guide/install-bare-metal.md).

4. The tokens. The subscription token only by hand: run `claude setup-token` where you can sign in with a browser; it
   prints the token once and stores it nowhere. Paste it on the server, then press Enter and Ctrl-D; it never enters the
   shell history. The grant tokens go straight from `grants add` into their files (on a bare-metal service as below; with
   Docker, `docker exec groundnote groundnote grants add …`):

   ```sh
   sudo sh -c 'umask 077; cat > /etc/groundnote/claude-token'
   sudo chown root:groundnote-claude /etc/groundnote/claude-token
   sudo chmod 0440 /etc/groundnote/claude-token
   sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
     groundnote grants add --kind service --scope sales --rights extract --label "extraction runner"' \
     | sudo install -m 0600 -o root -g root /dev/stdin /etc/groundnote/runner.token
   sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
     groundnote grants add --kind service --scope sales --rights judge --label "sample judge"' \
     | sudo install -m 0600 -o root -g root /dev/stdin /etc/groundnote/judge.token
   ```

   The extraction runner needs `"runner": "external"` in `memory.extraction` ([Extraction](../../docs/guide/extraction.md),
   option B), the judge the external sample judge of the scope ([docs/approval-modes.md](../../docs/approval-modes.md) §2).
   Behind Cloudflare Access the grants name a service token instead; take step 5 of
   [Behind Cloudflare Access](#behind-cloudflare-access) in place of the two `grants add` here.

5. The units. Put your address into `GROUNDNOTE_URL=` and your scopes into `ExecStart=` of both services (in the
   directory of step 1), then:

   ```sh
   sudo install -m 0644 groundnote-runner.service groundnote-runner.timer groundnote-judge.service groundnote-judge.timer \
     /etc/systemd/system/
   sudo systemd-analyze verify /etc/systemd/system/groundnote-runner.service /etc/systemd/system/groundnote-judge.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now groundnote-runner.timer groundnote-judge.timer
   ```

   `systemd-analyze verify` prints nothing when the units are fine.

### Behind Cloudflare Access

Access lets a request through only with a login, so each runner sends a Cloudflare service token of its own:
`CF-Access-Client-Id` and `CF-Access-Client-Secret` on every request. Access admits the token and hands the service a
`Cf-Access-Jwt-Assertion` whose `common_name` is the token's Client ID; the service grant names that Client ID. The
service refuses a JWT and a bearer on one request (`src/auth/credentials.ts`), so a runner with a service token sends no
grant token. Each runner reads the two values from the files that `GROUNDNOTE_ACCESS_CLIENT_ID_FILE` and
`GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE` name, never from a variable that holds them, and keeps them out of the `claude`
process. With only one of the two variables, or with `GROUNDNOTE_TOKEN` or `GROUNDNOTE_TOKEN_FILE` beside them, a runner
does not start and exits 2 with a message that names the variables, never a value. A bypass policy on the runners'
paths is no way out: the grant token would be the only protection left on authenticated paths.

1. **`/etc/groundnote` on the encrypted volume.** Client ID and Client Secret take anyone who holds them through Access
   to your public address, and with the right `extract` they fetch jobs with their source text. A bearer alone could
   not do that, since Access refuses it. So the two files lie where the data of the instance lies: on its encrypted
   volume. A bind mount puts all of `/etc/groundnote` there, so the paths in the units stay as they are.

   The source of the bind mount must lie in directories that only root owns, all the way up. It must **not** lie under
   `/var/lib/groundnote`: that directory belongs to the service user (`groundnote:groundnote 0700`,
   [Install without Docker](../../docs/guide/install-bare-metal.md) step 1), and the owner of a directory may rename a
   root-owned directory in it and put one of its own in its place (no sticky bit helps the owner's own directory). The
   next `mount /etc/groundnote` would then hand root, through `EnvironmentFile=` and `LoadCredential=`, files or
   symlinks of the service user. This step therefore needs the volume mounted at a point that root owns, here
   `/mnt/groundnote-data` (root, 0755), with the data of the instance in a subdirectory of it, mounted on
   `/var/lib/groundnote` by a bind mount of its own. Install without Docker mounts the volume on `/var/lib/groundnote`
   itself; that layout does not meet this condition, and this guide does not move it.

   ```sh
   findmnt /mnt/groundnote-data
   sudo stat -c '%U:%G %a %n' /mnt/groundnote-data
   sudo install -d -o root -g root -m 0755 /mnt/groundnote-data/etc-groundnote
   sudo cp -a /etc/groundnote/. /mnt/groundnote-data/etc-groundnote/
   sudo find /etc/groundnote -mindepth 1 -delete
   echo '/mnt/groundnote-data/etc-groundnote /etc/groundnote none bind,noauto 0 0' | sudo tee -a /etc/fstab
   sudo mount /etc/groundnote
   findmnt /etc/groundnote
   sudo ls -A /etc/groundnote
   ```

   Expected: the first `findmnt` shows the device of the volume (with LUKS `/dev/mapper/<name>`) on
   `/mnt/groundnote-data`; if it prints nothing, stop there, since `cp` would write to the system disk. `stat` prints
   `root:root 755 /mnt/groundnote-data`. The second `findmnt` shows the same device with `[/etc-groundnote]` as source of
   `/etc/groundnote`, `ls` the files from before. With `noauto` nothing mounts at boot: after a restart, unlock the
   volume, mount it on `/mnt/groundnote-data`, then the data on `/var/lib/groundnote` and `sudo mount /etc/groundnote`,
   then start the service. Until then the runner units do not start (the two `ConditionPathIsMountPoint=` lines of
   step 4). Write the files of step 2 only after this step:
   what was once written to the system disk stays readable on a copy of it, also after `rm`. That holds for what lay in
   `/etc/groundnote` before as well (grant tokens, `claude-token`): from now on the volume protects them too, the old
   blocks on the system disk it does not.

   Way back of this step: `sudo umount /etc/groundnote`, delete the line in `/etc/fstab`, then
   `sudo cp -a /mnt/groundnote-data/etc-groundnote/. /etc/groundnote/` and
   `sudo rm -r /mnt/groundnote-data/etc-groundnote`; do it only after
   the way back below, so that no Access file comes back to the system disk.

2. **One service token per runner.** In Cloudflare Zero Trust, under Access controls → Service credentials → Service
   Tokens, create `groundnote-runner` and `groundnote-judge`. Cloudflare shows each **Client Secret** once. Write the
   four values on the server, each by pasting it, then Enter and Ctrl-D; none enters the shell history:

   ```sh
   for f in runner-access-id runner-access-secret judge-access-id judge-access-secret; do
     echo "$f:"; sudo sh -c "umask 077; cat > /etc/groundnote/$f"
   done
   sudo ls -l /etc/groundnote/runner-access-id /etc/groundnote/runner-access-secret \
     /etc/groundnote/judge-access-id /etc/groundnote/judge-access-secret
   ```

   Expected: four files `-rw------- 1 root root`. A blank or a line end at the end is fine, the runners trim it.

3. **Admit exactly these two tokens on the API application.** Open the Access application in front of `/v1` (the one
   whose audience is `access.aud_api`) and add a policy with the action **Service Auth** that includes only these two
   service tokens. The runners call only `POST /v1/extraction/jobs/claim`, `POST /v1/extraction/jobs/:id/result`,
   `POST /v1/approval/:scope/sample/pending` and `POST /v1/approval/:scope/sample/judgements`
   (`src/extraction/http-jobs.ts`, `src/extraction/judge-runner.ts`). Narrow by the grant, not by a second Access
   application on these paths: Groundnote checks every JWT on `/v1` against `access.aud_api`, so an application with its
   own audience would make every runner request `401`. A grant with only `extract` or only `judge` reaches nothing else
   (`403`). Harden the policy with a **Require** rule, selector **IP ranges**, with the outgoing addresses of the server
   (IPv4 and IPv6, if it has both): a copy of the token used from elsewhere then does not pass. Access checks this
   selector on every request, also for a Service Auth policy
   ([Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/), retrieved 2026-12-04).

   > [!WARNING]
   > Groundnote tells a service token by its `common_name`, and a `common_name` from a client certificate (mTLS)
   > looks the same. Put no mTLS rule and no other rule that yields a `common_name` on this application.

4. **The units.** In both services, put a `#` before `LoadCredential=…token` and `Environment=GROUNDNOTE_TOKEN_FILE=…`
   and remove the `#` before the two `LoadCredential=` and the two `Environment=GROUNDNOTE_ACCESS_…` lines below them,
   and before the two `ConditionPathIsMountPoint=` lines (`/mnt/groundnote-data`, `/etc/groundnote`) under `[Unit]`:
   while the volume or the bind mount of step 1 is missing,
   systemd skips the run instead of starting it ([systemd.unit(5)](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html#ConditionPathIsMountPoint=),
   retrieved 2026-12-04). Then, in the directory of step 1 of [Install](#install), as in step 5 there:

   ```sh
   sudo install -m 0644 groundnote-runner.service groundnote-judge.service /etc/systemd/system/
   sudo systemd-analyze verify /etc/systemd/system/groundnote-runner.service /etc/systemd/system/groundnote-judge.service
   sudo systemctl daemon-reload
   ```

5. **The grants** on the Client IDs, in place of the bearer grants of step 4 of [Install](#install) (a bearer grant
   from there: `groundnote grants disable service:<n>`, and delete its token file):

   ```sh
   sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
     groundnote grants add --kind service --scope sales --rights extract --label "extraction runner" \
       --access-common-name "$1"' sh "$(sudo cat /etc/groundnote/runner-access-id)"
   sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
     groundnote grants add --kind service --scope sales --rights judge --label "sample judge" \
       --access-common-name "$1"' sh "$(sudo cat /etc/groundnote/judge-access-id)"
   ```

   Expected, for each: `created grant service:<n>` on the error stream and nothing on standard output.

   Skip this step for a runner whose grant `groundnote setup service --runner-access-common-name` already created with
   these Client IDs ([docs/cli.md](../../docs/cli.md) §5, `setup service`): a second grant on the same Client ID is
   refused with `grant-exists`.

6. **Check** as in [Check](#check) 3: `Result=success` and `ExecMainStatus=0`; `ConditionResult=no` in
   `systemctl show -p ConditionResult groundnote-runner.service` means the volume or the bind mount of step 1 is missing. In the
   journal, `GROUNDNOTE_ACCESS_CLIENT_ID_FILE and GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE go together` means one of the lines
   of step 4 is still commented out, `with an Access service token the runner sends no grant token` that a grant token line
   is still active, `… names an empty file or one with a character a header cannot carry` that a file holds more than
   the one value (both values in one file, a line break inside). A refused token shows, depending on the settings of the
   Access application, as `401` or `403` or as a redirect to the login page (with the organization setting **Strict
   service token authentication** always `401` or `403`,
   [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/),
   retrieved 2026-12-04). The runners follow no redirect, so that the
   headers never reach another host: the extraction runner then logs `extraction-runner-tick-failed` and exits 1, the
   judge logs `judge-runner-failed` and exits 1; a `401` or `403` ends the judge with exit 4 and the extraction runner
   with `extraction-runner-tick-failed`. Then the Client ID of the grant, the file and the token in Cloudflare must be
   the same, and the policy of step 3 must include that token (and the server's address, with the Require rule).

**Way back:** put the `#` back before the six lines of step 4, remove it before the two grant token lines, create the
bearer grants of step 4 of [Install](#install), install the units and `daemon-reload` as in step 4; then
`groundnote grants disable service:<n>` for the two grants of step 5 here, remove the Service Auth policy of step 3 and
the two service tokens in Cloudflare, and
`sudo rm /etc/groundnote/runner-access-id /etc/groundnote/runner-access-secret /etc/groundnote/judge-access-id /etc/groundnote/judge-access-secret`.

### Check

Run these on the server after the install; together they are the check of a fresh server.

```sh
sudo systemd-run --wait --pipe --quiet -p User=groundnote-runner -p SupplementaryGroups=groundnote-claude \
  -p StateDirectory=groundnote-runner -p StateDirectoryMode=0700 -p NoNewPrivileges=yes -p LimitCORE=0 \
  -E HOME=/var/lib/groundnote-runner \
  /usr/local/lib/groundnote/claude-with-token --version
sudo systemd-run --wait --pipe --quiet -p User=groundnote-judge -p SupplementaryGroups=groundnote-claude \
  -p StateDirectory=groundnote-judge -p StateDirectoryMode=0700 -p NoNewPrivileges=yes -p LimitCORE=0 \
  -E HOME=/var/lib/groundnote-judge \
  /usr/local/lib/groundnote/claude-with-token --version
systemctl list-timers 'groundnote-*'
sudo systemctl start groundnote-runner.service
systemctl show -p Result -p ExecMainStatus groundnote-runner.service
journalctl -u groundnote-runner -n 20 --no-pager
sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a; groundnote extraction status sales'
sudo ls -A /var/lib/groundnote-runner
```

1. The start script prints the version of `claude`, once as each runner user, with the user, group, state directory and
   `HOME` of its unit. Before the first tick `/var/lib/groundnote-runner` does not exist yet: `useradd` in step 3 creates
   no home, and systemd creates the `StateDirectory=` only when a unit starts (`systemd.exec(5)`); `systemd-run` with the
   same settings creates it, `sudo -u` would not. This is the only place where the script's messages show: the runners
   discard the stderr of `claude` and so of the script (`src/extraction/claude-cli.ts`), and in the journal a wrong token
   file shows only as a failed call. `claude-with-token: … must belong to root`, `… must have the group …` or `… has
   mode …` names the fix of step 4; `cannot read … is groundnote-runner in the group groundnote-claude?` the group of
   step 3.
2. `list-timers` shows both timers with their next run; the runner's is at most 5 minutes away.
3. The start returns after the tick; `Result=success` and `ExecMainStatus=0`. The journal holds the runner's line of
   counts, never a window, an answer or a token.
4. `extraction status`: after a tick with open work, `states.done` (or `empty`) has grown by the claimed jobs and
   `overdue` is 0. With nothing queued, the tick claims nothing and the counts stay.
5. `/var/lib/groundnote-runner` holds what `claude` wrote into its `HOME` (`.claude.json`, `.claude/`).
6. The token stands only in the `claude` process. While a tick runs (start it and run this within a few seconds), the
   lines print only variable names, never a value:

   ```sh
   for pid in $(pgrep -u groundnote-runner); do
     printf '%s %s: ' "$pid" "$(ps -o comm= -p "$pid")"
     sudo cat "/proc/$pid/environ" | tr '\0' '\n' | cut -d= -f1 | grep -x CLAUDE_CODE_OAUTH_TOKEN || echo none
   done
   ```

   Expected: `none` for the `node` process of the runner, `CLAUDE_CODE_OAUTH_TOKEN` for the process `claude`.

`Permission denied` on an executable in the journal means a program in `/home` or `/root`.

### Open checks

- Not yet checked with a real `claude setup-token`: that `claude -p` with the runner's flags (`--safe-mode` among them)
  signs in with `CLAUDE_CODE_OAUTH_TOKEN`, and what it then keeps in its `HOME`. The units were checked in a Debian 13
  container with systemd 257 and `claude` 2.1.336 up to an answer `401` of the API with an invalid token.
- `LoadCredential=` could not run in that container (the credentials directory stayed missing); it follows the systemd
  documentation (`systemd.exec(5)`, Credentials: for a system service the directory is
  `/run/credentials/<unit name>`). Step 3 of the check proves it on the server: without the grant token the tick ends
  with an error, not with `Result=success`.
- Not yet checked against a real Cloudflare Access: the service token behind the API application. The tests put a
  stand-in for the edge in front of the service that admits the token and hands on a JWT
  (`test/memory/extraction/judge-runner.test.ts`). Nor checked on a real server: the bind mount of `/etc/groundnote` and
  `ConditionPathIsMountPoint=` of step 1 and 4 there.

### Way back

```sh
sudo systemctl disable --now groundnote-runner.timer groundnote-judge.timer
sudo rm /etc/systemd/system/groundnote-runner.service /etc/systemd/system/groundnote-runner.timer \
  /etc/systemd/system/groundnote-judge.service /etc/systemd/system/groundnote-judge.timer
sudo systemctl daemon-reload
sudo rm /etc/groundnote/claude-token /etc/groundnote/runner.token /etc/groundnote/judge.token \
  /usr/local/lib/groundnote/claude-with-token
sudo userdel groundnote-runner
sudo userdel groundnote-judge
sudo groupdel groundnote-claude
sudo rm -r /var/lib/groundnote-runner /var/lib/groundnote-judge /opt/groundnote-runner
```

Behind Cloudflare Access, the four files, the policy, the service tokens and the bind mount go as in the way back of
[Behind Cloudflare Access](#behind-cloudflare-access) and of its step 1; leave `runner.token` and `judge.token` out of the `rm`, they do
not exist there.

`/opt/groundnote-runner` holds only what step 2 installed; the CLI of the service in `/usr/local/bin` stays. Then
disable both grants (`groundnote grants disable <grant-id>`, as in step 4). The token of `claude setup-token` stays valid
until it expires; deleting the file only takes it off the server. Jobs that a tick claimed run out with their lease and
go back into the queue.
