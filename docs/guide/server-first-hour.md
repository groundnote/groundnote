# First hit on a Linux server

This guide takes you from an SSH login on a fresh Linux server to the first approved rule that `search` finds, with no
Microsoft 365 anywhere on the way. A technically versed person who has never seen Groundnote can follow it. It chains
the other guides in the order that works and states the commands in full; where a step is long, it links the guide that
explains it. The last section sends you on to [Connect your channels](connect-channels.md).

The path: an encrypted data disk, the container image behind a Cloudflare Tunnel that no host port leads to, the files
and grants from `groundnote setup`, a first backup, the extraction runner as a systemd timer, a test mail, the approval
page, `search`.

> [!NOTE]
> The path ran once on 2026-12-09 on a fresh Hetzner Cloud server (Ubuntu 24.04, systemd 255, Docker Engine 29.10.1,
> release 0.3.0) from step 1 to step 10 and across a reboot, without a Cloudflare account and without a Claude token:
> steps 3 and 6, the Cloudflare side of 9.4, 9.3, the extraction by `claude` and the approval in the browser did not
> run (see [Not checked](#not-checked)). Release 0.3.0 is not published on npm; step 9.2 takes the runner out of the
> release image instead, which was checked the same day in a fresh Ubuntu 24.04 container against the same image. The
> rest of this guide states the outputs of that run.
> Steps 4 and 7 need `groundnote setup`
> ([CLI](../cli.md)) and step 9.4 the Access login of the runners
> ([#538](https://github.com/groundnote/groundnote/issues/538), [runner README](../../examples/runner/README.md#behind-cloudflare-access)).
> If `setup files` answers with an unknown command, your release is older: write the files by hand as in
> [Install with Docker](install-docker.md), and the runner then cannot reach the service behind Access.

## What you need

- A server with Debian or Ubuntu and systemd 250 or newer, root through SSH or `sudo`, 2 vCPU and 4 GB of memory, and a
  second empty disk or volume for the data (everything below that touches it erases it). The repository states no
  minimum; the figures come from [Install without Docker, Hardware](install-bare-metal.md#hardware).
- A domain whose DNS is at Cloudflare, and a Cloudflare account with Zero Trust. The hostname below is
  `groundnote.example.org`, the person is `anna@example.org`, the scope is `sales`. Without a Cloudflare account the
  path does not reach a first hit: the service starts with made-up values for `--team-domain` and the three audiences,
  and steps 5, 7, 8 and the import and `search` of step 10 work over the container's loopback, but nobody can sign in
  to the approval page, so no rule gets approved. To try Groundnote without Cloudflare, use the
  [Quickstart](quickstart.md) on your own machine.
- An HTTPS ping URL from a dead-man switch service. `backup nightly` calls it only after a successful backup.
- A Claude subscription and a machine with a browser where you run `claude setup-token`. Read the note on the
  subscription terms in the [runner README](../../examples/runner/README.md#linux-with-systemd) before you rely on an
  unattended timer.
- A second place outside the server for the backups and for the key identities, and [`age`](https://age-encryption.org)
  on the machine where your vault is (step 7 encrypts the key identities with it).

Every command runs as root: start with `sudo -i`.

## 1. Encrypt the data disk and install Docker

Groundnote does not encrypt its SQLite files; the disk under them must be encrypted and `at_rest` must say so
([Install without Docker, Encrypt the disk](install-bare-metal.md#encrypt-the-disk)). Docker keeps its named volumes
in `/var/lib/docker`. With the containerd image store, the default on fresh installations of Docker Engine 29 and
later, the image contents and the writable container layers lie in `/var/lib/containerd`
([Docker: daemon, data directory](https://docs.docker.com/engine/daemon/) and
[containerd image store](https://docs.docker.com/engine/storage/containerd/), retrieved 2026-12-04). Both directories go
on the encrypted disk, before Docker is installed, so that a file copied into a container with `docker cp` is
encrypted too.

```sh
apt-get update && apt-get install -y cryptsetup curl openssl
cryptsetup luksFormat /dev/<device>
cryptsetup open /dev/<device> groundnote-data
mkfs.ext4 /dev/mapper/groundnote-data
mkdir -p /mnt/groundnote-data /var/lib/docker /var/lib/containerd /etc/groundnote /srv/groundnote
mount /dev/mapper/groundnote-data /mnt/groundnote-data
mkdir -p /mnt/groundnote-data/docker /mnt/groundnote-data/containerd
install -d -o root -g root -m 0755 /mnt/groundnote-data/etc-groundnote /mnt/groundnote-data/srv-groundnote
mount --bind /mnt/groundnote-data/docker /var/lib/docker
mount --bind /mnt/groundnote-data/containerd /var/lib/containerd
mount --bind /mnt/groundnote-data/etc-groundnote /etc/groundnote
mount --bind /mnt/groundnote-data/srv-groundnote /srv/groundnote
```

`/etc/groundnote` holds the secrets of the runner later in this guide: the subscription token, the Access service token
of the runner and the test grant's token. It is on the encrypted disk from the start, so nothing is ever written under
it on the system disk; write nothing there before this step. `/srv/groundnote` holds the environment file with the secrets of the service itself, the configuration and the image
digest; it is on the encrypted disk for the same reason, and nothing is written there before this step. For the runner,
the runner README makes the same point in step 1 of
[Behind Cloudflare Access](../../examples/runner/README.md#behind-cloudflare-access), with the same source
`/mnt/groundnote-data/etc-groundnote`: the source of a bind mount onto `/etc/groundnote` must sit in directories only
root can write, never under a directory the service user owns.

`<device>` is the empty disk (`lsblk` lists it); `luksFormat` asks for a passphrase and erases the disk. Then install
Docker Engine as Docker describes for your distribution ([Docker: install Engine](https://docs.docker.com/engine/install/)).
A package update could start Docker while the disk is locked and write to the unencrypted system disk, and a timer
could start the runner without its secrets, so give the three services a condition that they start only on a mount
point (`ConditionPathIsMountPoint=`,
`systemd.unit(5)`; a failed condition skips the start without an error):

```sh
for u in docker containerd; do
  install -d "/etc/systemd/system/$u.service.d"
  printf '[Unit]\nConditionPathIsMountPoint=/var/lib/docker\nConditionPathIsMountPoint=/var/lib/containerd\nConditionPathIsMountPoint=/srv/groundnote\n' \
    > "/etc/systemd/system/$u.service.d/10-encrypted-disk.conf"
done
install -d /etc/systemd/system/groundnote-runner.service.d
printf '[Unit]\nConditionPathIsMountPoint=/etc/groundnote\n' \
  > /etc/systemd/system/groundnote-runner.service.d/10-encrypted-disk.conf
systemctl daemon-reload
```

Check:

```sh
lsblk -o NAME,TYPE,MOUNTPOINT
findmnt /var/lib/docker
findmnt /var/lib/containerd
findmnt /etc/groundnote
findmnt /srv/groundnote
swapon --show
docker info --format '{{.DockerRootDir}}'
```

Expected: a `crypt` line, each `findmnt` call printing one line whose source is `/dev/mapper/groundnote-data[/docker]`, `…[/containerd]`, `…[/etc-groundnote]` or `…[/srv-groundnote]`
(exit 1 and no output means the directory is not a mount), no output from `swapon --show`, and `/var/lib/docker`
from `docker info`. The condition itself is proven after the first reboot: before unlocking,
`systemctl start docker` returns and `systemctl is-active docker` prints `inactive`.

After every reboot the service is off until you unlock the disk over SSH:

```sh
cryptsetup open /dev/<device> groundnote-data && mount /dev/mapper/groundnote-data /mnt/groundnote-data
mount --bind /mnt/groundnote-data/docker /var/lib/docker
mount --bind /mnt/groundnote-data/containerd /var/lib/containerd
mount --bind /mnt/groundnote-data/etc-groundnote /etc/groundnote
mount --bind /mnt/groundnote-data/srv-groundnote /srv/groundnote
systemctl start docker
```

Swap: a node cannot lock its memory against swap, so a released value that waits in memory could reach the
system disk ([Install with Docker, step 5](install-docker.md)). `swapon --show` must print nothing, or only a device
that is itself encrypted. If it lists a device or file, switch swap off for good: `swapoff -a`, then comment out every
swap line in `/etc/fstab` (the Ubuntu Server installer creates `/swap.img`, cloud images usually have none) and check `swapon --show` again after a reboot. The
service container needs no `--memory-swap` here: this guide sets no `--memory` and the host has no swap; if you add
`--memory` later (stage b, [Install with Docker](install-docker.md)), set `--memory-swap` to the same value, which
gives the container no swap ([Docker: resource constraints](https://docs.docker.com/engine/containers/resource_constraints/),
retrieved 2026-12-04).

Docker then restarts the containers of steps 5 and 6 by itself (`--restart unless-stopped`). No backup ping arrives
while the service is off, which is what the dead-man switch is for ([Operations](operations.md)). The `mount` lines
are not persistent; do not add them to `/etc/fstab`, a boot would wait for the passphrase.

Way back: `systemctl stop docker containerd`, `umount /var/lib/docker /var/lib/containerd /mnt/groundnote-data`,
`cryptsetup close groundnote-data`, and remove the two drop-in files; the disk stays encrypted until you wipe it.

## 2. Pull the image by its digest

[Install with Docker, step 1](install-docker.md) explains why. Replace the tag by the release you use:

```sh
mkdir -p /srv/groundnote && cd /srv/groundnote
curl -fsSLO https://github.com/groundnote/groundnote/releases/download/v0.4.0/image-digest.txt
docker pull "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)"
```

Expected: `Status: Downloaded newer image …` or `Image is up to date`, exit 0. Keep `image-digest.txt`, steps 4 and 5 use it.
Way back: `docker rmi "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)"`.

## 3. Cloudflare: Access applications and the tunnel

This part happens in the Cloudflare console. What Cloudflare documents itself is linked, not repeated.

1. Create the three Access applications with separate audiences and Managed OAuth on the MCP application, as in
   [Install with Docker, step 2](install-docker.md). Write down the team domain and the three audience tags; step 4
   needs them. Background: [Configuration, Cloudflare Access](../configuration.md#production-cloudflare-access).
2. Create a remote tunnel ([Cloudflare: create a remote tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/),
   retrieved 2026-12-04). Choose Docker as the environment and keep the token that the console shows; do not run the
   command it prints, step 6 does that in the right network. Add a published application route: hostname
   `groundnote.example.org`, **Service URL `http://groundnote:8794`**. `groundnote` is the name of the container from
   step 5, not an address on the host.

Why not `http://127.0.0.1:8794`: a tunnel that forwards to a host port lets any local user who takes that port while the
service restarts receive every request, including the bearer tokens of the runners. The service listens on TCP only
(`src/main.ts`, `listen(app.fetch, env.host, env.port)`; the Unix socket there is the ops listener of the CLI, not the
public one), so a Unix socket origin, which Cloudflare supports ([protocols for published applications](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/),
retrieved 2026-12-04), is not available. Without a published port there is no host port to take: nobody can claim
the service's port, because it is not on the host's addresses. The container's own address on the Docker bridge stays
reachable for local processes of the host, and for the containers on that network, which is only `cloudflared`
(user-defined bridge networks resolve container names:
[Docker: bridge networks](https://docs.docker.com/engine/network/drivers/bridge/), retrieved 2026-12-04). What protects
a request there is what protected it before: the service accepts only a valid Access JWT or a grant bearer on its API
channel (`src/auth/credentials.ts`), and `cloudflared` adds nothing to that.

Check: the tunnel shows as inactive until step 6; nothing else to check yet. Way back: delete the tunnel and the
applications in the console.

## 4. Write the files

`groundnote setup files` writes `groundnote.json` and the environment file once, with two new random secrets that it
never prints ([CLI, `setup files`](../cli.md)). It runs in a throwaway container as root, so that the files are
root-owned like those of [Install with Docker](install-docker.md). `<team>` is your Cloudflare team name, the three
`<aud …>` values are the audience tags of step 3, the dead-man ping URL from the prerequisites is not a flag here: at a terminal (`-it`) the command asks for it, so it
stays out of the shell history and the process list. Without a terminal (a script, or `ssh` without `-t`) it does not
ask and ends with `usage: --deadman-url is required`, exit 2. `--at-rest attested`
with today's date is your statement that you checked the encrypted disk of step 1, for the case that `doctor` cannot
see the encryption itself ([Install with Docker, step 3](install-docker.md)); renew it at least yearly.

```sh
cd /srv/groundnote
docker run --rm -it --user 0:0 -v /srv/groundnote:/srv/groundnote \
  "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)" setup files \
  --config /srv/groundnote/groundnote.json --ops-env /srv/groundnote/groundnote.env \
  --instance example --zone Europe/Berlin --public-url https://groundnote.example.org \
  --team-domain https://<team>.cloudflareaccess.com \
  --aud-mcp <aud mcp> --aud-approval <aud approval> --aud-api <aud api> \
  --scope sales --at-rest attested --attested-at "$(date -u +%F)" \
  --data-dir /data --key-dir /keys --backup-directory /backups --retention-days 30
chown 0:10001 /srv/groundnote/groundnote.json && chmod 0640 /srv/groundnote/groundnote.json
```

The last line closes the file to other local users: the service runs as uid and gid 10001 in the image
(`Dockerfile`), and `setup files` writes the file readable for everyone.

Expected: standard error names the two paths and the next step, exit 0, no secret on screen. Check:

```sh
ls -l /srv/groundnote/groundnote.json /srv/groundnote/groundnote.env
```

`groundnote.json` is `-rw-r-----` (root, group 10001), `groundnote.env` is `-rw-------` and owned by root. `target-exists` means a file is
already there from an earlier try. Way back: `rm /srv/groundnote/groundnote.json /srv/groundnote/groundnote.env` and run
the step again. The command sets no `approval` block: every proposal waits for a person
([Approval and autonomy](approval-and-autonomy.md)).

## 5. Start the service on its own network

A Docker network of its own, and the service **without** `-p`:

```sh
cd /srv/groundnote
docker network create groundnote-net
docker run -d --name groundnote --network groundnote-net --restart unless-stopped --ulimit core=0 \
  -v groundnote-data:/data -v groundnote-backups:/backups -v groundnote-keys:/keys \
  -v /srv/groundnote/groundnote.json:/srv/groundnote/groundnote.json:ro \
  --env-file /srv/groundnote/groundnote.env \
  "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)"
```

`groundnote.env` carries `GROUNDNOTE_CONFIG`, the two directories and the auth mode, so no `-e` is needed. Do not set
any `GROUNDNOTE_DEV_*` variable. `--ulimit core=0` and the swap advice are explained in
[Install with Docker, step 5](install-docker.md).

Check:

```sh
docker inspect --format '{{.State.Health.Status}}' groundnote
docker port groundnote
```

Expected after about 20 seconds: `healthy`, and `docker port` prints nothing. `unhealthy` or an exit: `docker logs groundnote`
names the cause; a `*-invalid` or `at-rest` code names the key of the config. Way back: `docker rm -f groundnote`; the
volumes stay.

## 6. Start the tunnel

Paste the tunnel token of step 3 when it asks; it does not enter the shell history or the process list:

```sh
read -rs TUNNEL_TOKEN; export TUNNEL_TOKEN
docker run -d --name cloudflared --network groundnote-net --restart unless-stopped -e TUNNEL_TOKEN \
  cloudflare/cloudflared:2026.12.0@sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254 tunnel --no-autoupdate run
unset TUNNEL_TOKEN
```

Check:

```sh
curl -sf https://groundnote.example.org/health
```

Expected: exit 0 without a login (`/health` is open). A `502` from Cloudflare means the service URL of step 3 is not
`http://groundnote:8794` or the two containers are not on `groundnote-net` (`docker network inspect groundnote-net`).
Way back: `docker rm -f cloudflared`.

## 7. Scope, keys and the first grants

`setup service` runs against the started service. It creates the scope, the instance key, the scope key and the grant of
the person with `read`, `propose` and `decide` ([CLI, `setup service`](../cli.md)). It is run without `--runner` on
purpose: its runner grants are bearer grants, which Cloudflare Access stops; step 9 makes the grants that work behind
Access.

```sh
docker exec groundnote groundnote setup service --person-email anna@example.org
```

Expected on standard error: the scope, the key ids with their identity files, the grant id. Check:

```sh
docker exec groundnote groundnote grants list --scope sales
```

Copy each key identity to your vault now, as in [Install with Docker, step 7](install-docker.md): a lost key volume
without a second copy makes every backup unreadable. `key list` names the keys and says `identity present`, but prints
no identity. Fetch the identity files from the machine where your vault is, so that no copy is written to the server's
unencrypted system disk, and encrypt them there with a passphrase before they touch a disk (`age` asks for it twice):

```sh
ssh root@<server> 'docker cp groundnote:/keys -' | age -p -o groundnote-keys.tar.age
age -d groundnote-keys.tar.age | tar -tvf -
```

Expected: `keys/instance/<key id>.key` and `keys/scopes/sales/<key id>.key`. Put `groundnote-keys.tar.age` and its
passphrase into your vault. If you are root only through `sudo`, write `ssh <user>@<server> 'sudo -n docker cp
groundnote:/keys -'`, without `-t`: a terminal would change the bytes of the tar stream, and without one `sudo` cannot
ask for a password, so `-n` needs a `sudo` rule without password for that command.
Way back: no command removes a scope; on an instance without data, start over as in the way back of
[CLI, `setup service`](../cli.md).

## 8. First backup and `doctor`

```sh
docker exec groundnote groundnote backup run
docker exec groundnote groundnote backup probe
docker exec groundnote groundnote doctor
```

Expected: `backup run` and `backup probe` exit 0; `doctor` exits 0 with no `fail`. The `at-rest` line is `ok` with
`/data lies on dm-crypt (block device …)`: the volume lies in `/var/lib/docker` on the LUKS disk of step 1, and `doctor`
sees that from inside the container. It is `warn` with your attestation date only where `doctor` cannot see the
encryption. Exit 3 names the failed line in
[Operations](operations.md#doctor-lines). Then set up the nightly timer on the host
([Install with Docker, step 8](install-docker.md)) and a copy of `/backups` outside the server (step 9 there): only
ciphertext lies in it, and the key identities from step 7 are what opens it. Way back: [Backup, restore, upgrade](backup-restore-upgrade.md).

## 9. The extraction runner

The runner reads new sources, asks `claude -p`, and delivers proposals. It runs on the host as a systemd timer with its
own user.

**9.1 Switch extraction on** in `/srv/groundnote/groundnote.json`: add the block below (the scope already allows
`anthropic`), then restart ([Extraction, option B](extraction.md)).

```json
"memory": { "extraction": { "enabled": true, "runner": "external", "provider": "anthropic", "model": "claude-sonnet-5-5" } }
```

```sh
docker restart groundnote
docker exec groundnote groundnote doctor
```

Expected: `doctor` still exits 0. Way back: remove the `memory` block again and `docker restart groundnote`; sources
that arrive later are then not extracted.

**9.2 Install the runner**, without a checkout and without npm: Groundnote is not published on npm, so the runner
comes out of the image of step 2, the same digest as the service. Needs Node.js 22.13 or newer from the distribution or
NodeSource, not from nvm ([runner README, Install](../../examples/runner/README.md#install), steps 1 to 3 in full). Ubuntu 24.04 and
Debian 12 ship Node.js 18 (`apt-cache policy nodejs`), which is too old; take NodeSource there
([NodeSource distributions](https://github.com/nodesource/distributions), retrieved 2026-12-09) and read the script
before you run it:

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x -o nodesource_setup.sh
bash nodesource_setup.sh
apt-get install -y nodejs
node --version
```

Expected: `v22.` and a minor version of 13 or more. Then:

```sh
GN_VERSION=0.4.0              # the version of your service
CLAUDE_VERSION=2.1.336        # the version of claude the units were checked with
cd "$(mktemp -d)"
for f in examples/systemd/groundnote-runner.service examples/systemd/groundnote-runner.timer \
  examples/runner/claude-with-token.sh; do
  curl -fsSLO "https://raw.githubusercontent.com/groundnote/groundnote/v$GN_VERSION/$f"
done
set -o pipefail
install -d -o root -g root -m 0755 /opt/groundnote-runner /opt/groundnote-runner/bin
rm -rf /opt/groundnote-runner/app
docker run --rm --entrypoint tar "ghcr.io/groundnote/groundnote@$(cat /srv/groundnote/image-digest.txt)" -C / -cf - app \
  | tar -xf - -C /opt/groundnote-runner
chmod 0755 /opt/groundnote-runner/app/dist/extraction/external-main.js \
  /opt/groundnote-runner/app/dist/extraction/judge-external-main.js
ln -sfn ../app/dist/extraction/external-main.js /opt/groundnote-runner/bin/groundnote-runner
ln -sfn ../app/dist/extraction/judge-external-main.js /opt/groundnote-runner/bin/groundnote-judge-runner
ln -sfn ../app/dist/ops/cli.js /opt/groundnote-runner/bin/groundnote
npm install --global --prefix /opt/groundnote-runner "@anthropic-ai/claude-code@$CLAUDE_VERSION"
groupadd --system groundnote-claude
useradd --system --no-create-home --home-dir /var/lib/groundnote-runner --shell /usr/sbin/nologin \
  --groups groundnote-claude groundnote-runner
install -d -o root -g root -m 0755 /usr/local/lib/groundnote /etc/groundnote
install -o root -g root -m 0755 claude-with-token.sh /usr/local/lib/groundnote/claude-with-token
ls /opt/groundnote-runner/bin
```

Expected: `claude`, `groundnote`, `groundnote-judge-runner`, `groundnote-runner`. The copy under
`/opt/groundnote-runner/app` is the image's `/app` (about 306 MB with the embedder, which the runners do not load),
owned by root; `npm` installs only `claude`. After the service moves to a new release, run the lines again with the
new `GN_VERSION` ([runner README, Install](../../examples/runner/README.md#install), step 2). A `404` from `curl` means that release lacks the files; take the first that
has them. Read the downloaded files before you install them.

**9.3 The subscription token**, by hand only. Run `claude setup-token` on a machine with a browser; it prints the token
once. Paste it on the server, then Enter and Ctrl-D:

```sh
sh -c 'umask 077; cat > /etc/groundnote/claude-token'
chown root:groundnote-claude /etc/groundnote/claude-token && chmod 0440 /etc/groundnote/claude-token
ls -l /etc/groundnote/claude-token
```

Expected: `-r--r----- 1 root groundnote-claude`, a size above 0. Do not print the file. Way back: `rm /etc/groundnote/claude-token`.

**9.4 Access for the runner.** Behind Cloudflare Access the runner logs in with a service token of its own, not with a
grant token. Create a service token named `groundnote-runner` in Cloudflare Zero Trust, write its Client ID and Client
Secret on the server, admit it on the Access application of the API (policy action **Service Auth**), and put the two
file lines into the unit. The exact clicks, the warning about mTLS rules and the unit edit are steps 2 to 4 of
[Behind Cloudflare Access](../../examples/runner/README.md#behind-cloudflare-access); follow them for the runner only.
Skip step 1 there: step 1 of this guide already put `/etc/groundnote` on the encrypted disk. Run again, its `cp` fails
with `are the same file`, and its `find /etc/groundnote -mindepth 1 -delete` would erase the files you already wrote
there, the subscription token of 9.3 among them, on the encrypted disk itself. Skip the judge: it has nothing to do
until a scope runs a sample. Then the grant on the Client ID (step 5 there, with Docker in front):

```sh
docker exec groundnote groundnote grants add --kind service --scope sales --rights extract \
  --label "extraction runner" --access-common-name "$(cat /etc/groundnote/runner-access-id)"
```

Expected: `created grant service:<n>` on standard error, nothing on standard output.

**9.5 Units and check.** Put `https://groundnote.example.org` into `GROUNDNOTE_URL=` and `sales` into `ExecStart=` of
`groundnote-runner.service` (in the directory of 9.2), then:

```sh
install -m 0644 groundnote-runner.service groundnote-runner.timer /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/groundnote-runner.service
systemctl daemon-reload && systemctl enable --now groundnote-runner.timer
systemctl list-timers 'groundnote-runner*'
systemctl start groundnote-runner.service
systemctl show -p Result -p ExecMainStatus groundnote-runner.service
```

Expected: `verify` prints nothing, `list-timers` shows the timer with the next run within 5 minutes, `Result=success`
and `ExecMainStatus=0`. The runner's own checks, including that the token stands only in the `claude` process, are in
[Check](../../examples/runner/README.md#check). Way back: [runner README, Way back](../../examples/runner/README.md#way-back),
and the way back of [Behind Cloudflare Access](../../examples/runner/README.md#behind-cloudflare-access) without the
way back of its step 1: `/etc/groundnote` stays on the encrypted disk, as step 1 of this guide put it there.

## 10. The first rule

No channel is connected yet, so you send one mail yourself. A service grant with `read` and `propose` stores it and
reads the result back; its token goes straight into a file.

```sh
docker exec groundnote groundnote grants add --kind service --scope sales --rights read,propose \
  --label "first hit" | install -m 0600 -o root -g root /dev/stdin /etc/groundnote/first-hit.token
d="$(mktemp -d)"
cat > "$d/first-mail.eml" <<'EOF'
From: Anna <anna@example.org>
To: team@example.org
Subject: Delivery times
Date: Thu, 03 Dec 2026 09:00:00 +0000
Message-ID: <first-hit.2026-12-03@example.org>
Content-Type: text/plain; charset=utf-8

From 1 December 2026 an order for the Berlin site is delivered in 5 working days.
EOF
docker cp "$d/first-mail.eml" groundnote:/tmp/first-mail.eml
rm -r "$d"
GROUNDNOTE_API_TOKEN="$(cat /etc/groundnote/first-hit.token)" docker exec \
  -e GROUNDNOTE_API_TOKEN -e GROUNDNOTE_URL=http://127.0.0.1:8794 \
  groundnote groundnote sources import /tmp/first-mail.eml --scope sales --json
```

The CLI inside the container talks to the service over the container's own loopback, so neither Cloudflare nor a
host port is involved, and the token is passed as a variable, not on a command line. Expected: `created` is 1 and
`failed` is empty ([CLI, `sources import`](../cli.md)). A mail from a file counts as external, so every proposal from it
waits for a person.

**Extraction.** The timer picks the job up within 5 minutes; start it at once:

```sh
systemctl start groundnote-runner.service
docker exec groundnote groundnote extraction status sales
```

Expected: the job count under `states` moves to `done`. With nothing there, `journalctl -u groundnote-runner -n 20 --no-pager`
names the failure. The runner logs only the class of the error, since its message may carry the address or a header
value. `extraction-runner-tick-failed` with `"error":"Error"` means the service or Access answered other than 200:
Access or the grant of step 9.4. `"error":"TypeError"` means the runner did not reach the address in `GROUNDNOTE_URL=`
(name, TLS or network) or got a redirect, which it refuses, for example to the Access login page for a refused service
token ([runner README, Behind Cloudflare Access](../../examples/runner/README.md#behind-cloudflare-access), step 6).

**Approve.** Print the link, open it in a browser, sign in through Cloudflare Access as `anna@example.org`, and approve
the proposal about the delivery time:

```sh
docker exec -e GROUNDNOTE_URL=https://groundnote.example.org groundnote groundnote approvals open
```

`approvals open` only prints a link and needs `GROUNDNOTE_URL`, the public address, since the link is for your browser
(`src/ops/cli-credentials.ts`, `baseUrl`). The other `docker exec` commands of this guide use the ops socket in the
container and need no address; `search` and `sources import` get the loopback address and a token.

Expected: one open proposal with the sentence of the mail as its quote. If the page shows none, the model proposed
nothing from this mail: send a mail with one plain, checkable sentence and run the extraction again.

**Search.**

```sh
GROUNDNOTE_API_TOKEN="$(cat /etc/groundnote/first-hit.token)" docker exec \
  -e GROUNDNOTE_API_TOKEN -e GROUNDNOTE_URL=http://127.0.0.1:8794 \
  groundnote groundnote search "delivery time Berlin" --scope sales
```

Expected: one bundle with the approved rule, its quote and its source, the mail of 3 December 2026. That is the first
hit.

**End the test grant.** Its token stays valid until you disable the grant:

```sh
docker exec groundnote groundnote grants list --scope sales
docker exec groundnote groundnote grants disable <id of the grant first hit>
rm /etc/groundnote/first-hit.token
docker exec -u 0 groundnote rm /tmp/first-mail.eml
```

Expected: the grant is no longer in `grants list` without `--all`. Way back for the whole step: the same commands; the
approved rule stays in the scope. On an instance without data worth keeping, start over as in the way back of
[CLI, `setup service`](../cli.md).

## Connect your channels

The test mail was one source by hand. Mail and chats come in through a Claude connector and a scheduled routine, an MCP
server of your own, a script or a feeder: [Connect your channels](connect-channels.md). It starts where this guide ends
(a person grant, a scope that accepts sources from outside) and covers Microsoft 365 on two ways. The other sources are
in the [sources overview](connectors/README.md); connect Claude, Cursor or VS Code in [Connect MCP clients](mcp-clients.md).

## Not checked

- The container name `http://groundnote:8794` as the service URL of the tunnel follows Docker's and Cloudflare's
  documentation (linked in step 3), not a run of this guide.
- A host without Docker cannot hand the tunnel a socket or a closed port: the service has no Unix socket for its public
  listener, so [Install without Docker](install-bare-metal.md) leaves the host-port gap that step 3 describes open.
  Use the Docker path for a tunnel until the service can listen on a socket.
- The runner from the image in 9.2 (in place of the npm package of the run) was checked in a fresh Ubuntu 24.04
  container, not on the server: `--help` of both runners, `groundnote version` and one tick that claimed a job. The
  units of 9.5 with this layout have not run under systemd; their paths are the same as in the run.
- The run of 2026-12-09 had no Cloudflare account and no Claude token. Not run: steps 3 and 6, the Access login of the
  runner in 9.4 (its files held made-up values, the unit pointed at an address that does not resolve), 9.3, the
  extraction by `claude` (the job stayed `queued`), the approval page and with it the bundle that `search` should
  return. Their expected outputs follow the CLI reference and the code, not a run.
- The start condition of step 1 (`ConditionPathIsMountPoint=` on `docker`, `containerd` and `groundnote-runner`) held
  across one reboot on 2026-12-09: before unlocking, `systemctl start docker` returned 0, `docker` stayed `inactive`
  with `ConditionResult=no`, the runner unit was skipped the same way, and nothing lay under the four mount points;
  after the unlock lines the container came back `healthy`. It was not tried across a package update. Before the first reboot check that no file lies under the
  unmounted `/etc/groundnote` or `/srv/groundnote` (`cd /`, `umount` the directory, `ls -A` it, mount it again with the `mount --bind` line of
  step 1; it prints nothing).
- `cloudflared` is pinned to the tag `2026.12.0`, the newest version tag on the
  [Docker Hub page](https://hub.docker.com/r/cloudflare/cloudflared/tags) on 2026-12-04, and to the digest of its
  multi-platform index (`docker buildx imagetools inspect cloudflare/cloudflared:2026.12.0`, same day). Look for a
  newer tag before you start; then take its index digest the same way.
- Whether `claude -p` with the runner's flags signs in with the token of `claude setup-token`
  ([runner README, Open checks](../../examples/runner/README.md#open-checks)).
